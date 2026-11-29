"""看板标题的回归守卫 —— 只守「看板显示的名字和 VSCode tab 一致」这一件事。

## 被守的契约（就两句）

**要么是会话首句提示词的截断，要么是用户重命名的标题。** 点开一行，tab 上不该
突然冒出一个完全不同的名字。

实现上靠的是「两边读同一个字段」，不是「猜对方读到了什么」：

| 会话 | 怎么一致的 |
|------|-----------|
| 有 customTitle / aiTitle | tab 也读这两个字段，天然一致。实测 123 个里 114 个 |
| 只发过一条 prompt | 首条即末条，两边怎么算都一样。4 个 |
| 无名 + 多轮 | `_pin_untitled_title` 写一行 custom-title 钉死，tab 随即跟上。5 个 |

## 为什么这段代码值得测

1. **错了会悄悄错**：标题算错不抛异常、不变红，只是看板某行和 tab 各叫各的名字。
2. **纯函数 + 一次 append**：`_scan_file` 只吃一个 transcript；钉名走既有的
   `rename_session()`，纯追加。
3. **SSOT 权重高**：`scripts/session_state.py` 同时喂看板与 hook，扩展那份是
   `npm run sync-scripts` 拷的（CI 有 drift 闸）。
4. **已经咬过人五次**，五次都是同一个错：**试图用文件复刻 tab 那个值**。
   - v0.7.3 取首条 → 被 restore 过的面板打回
   - v0.7.6 改回末条 → 被新开的面板打回
   - slug 排在 prompt 前面（官方链里根本没有 slug）
   - v0.7.8 给 lastPrompt 补窗口约束（越补越像在追一个降级行为）
   - v0.7.11/0.7.12 改去读 `window.tabGroups` 的真标签 + 候选池 + 约束传播
     —— 三层机制只为伺候 5 个会话，全删了

   根因：tab 名是官方面板内存里的会话摘要，只在「发第一条 prompt」和
   「面板 restore」两个时刻被赋值，**冻的是哪个值取决于面板经历，文件里读不出来**。
   所以不要再往标题链里加 prompt 槽位，也不要再拿 64 KiB 窗口卡显示。

跑法：`pytest demos/cutlet-bro/scripts/test_session_title.py`（无外部依赖，不需要凭据）
"""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SID = "11111111-2222-3333-4444-555555555555"


def _line(**kw) -> str:
    return json.dumps(kw, ensure_ascii=False) + "\n"


def _prompt(text: str) -> str:
    """一条 `type:"last-prompt"` 检查点记录（每轮写一条，内容是**当时的**末条输入）。"""
    return _line(type="last-prompt", lastPrompt=text)


def _user(text: str, **kw) -> str:
    """一条真实用户消息。首条提取器只认这种，不认上面那种检查点记录。"""
    return _line(type="user", message={"role": "user", "content": text}, **kw)


def _user_blocks(*blocks, **kw) -> str:
    return _line(type="user", message={"role": "user", "content": list(blocks)}, **kw)


def _text(s: str) -> dict:
    return {"type": "text", "text": s}


def _filler(nbytes: int) -> str:
    """一条不含任何标题字段的胖行，用来把前面的内容挤出官方窗口。

    模拟真实成因：一轮巨大的工具输出。`padding` 不含 `lastPrompt`/`Title`/`role`，
    确保它只贡献字节数、不参与标题链。
    """
    return _line(type="tool_result", padding="x" * nbytes)


def _write(tmp_path: Path, *chunks: str) -> str:
    p = tmp_path / f"{SID}.jsonl"
    p.write_text("".join(chunks), encoding="utf-8")
    return str(p)


def _row(path: str) -> ss.SessionInfo:
    """走真实构造路径，免得测试和实现各写一套优先级。"""
    s = ss._scan_file(path, SID)
    return ss.SessionInfo(
        session_id=SID, slug="",
        custom_title=s["custom_title"], custom_title_windowed=s["custom_title_windowed"],
        ai_title=s["ai_title"], ai_title_windowed=s["ai_title_windowed"],
        cwd="", git_branch="", last_ts=0.0, mtime=0.0, state="ready",
        project_dir=str(Path(path).parent.name),
        first_prompt=s["first_prompt"], prompt_count=s["prompt_count"],
        native_rename=s.get("native_rename", ""),
    )


def _title(path: str) -> str:
    return _row(path).title


# ------------------------------------------------------------------ 标题链

def test_没改过名就显示首句提示词(tmp_path):
    """**契约的前半句。** 末条是什么都不影响 —— 追着末条走正是历次漂移的根源。"""
    path = _write(tmp_path, _user("帮我查内网部署链为什么断了"), _prompt("继续吧"))
    assert _title(path) == "帮我查内网部署链为什么断了"


def test_改过名就显示我起的名字(tmp_path):
    """**契约的后半句。** customTitle 是官方链最高优先级，tab 也读它。"""
    path = _write(
        tmp_path,
        _user("首条问题"),
        _line(type="custom-title", sessionId=SID, customTitle="我起的名字"),
        _prompt("末条问题"),
    )
    assert _title(path) == "我起的名字"


def test_aiTitle_排在首句之前(tmp_path):
    """有 AI 标题时 tab 显示的就是它，看板必须跟着 —— 别拿首句去盖。"""
    path = _write(tmp_path, _user("首条问题"),
                  _line(type="ai-title", sessionId=SID, aiTitle="AI 起的名"))
    assert _title(path) == "AI 起的名"


def test_标题扫全文_不受64KiB窗口影响(tmp_path):
    """**别再拿窗口卡显示。**

    tab 平时用的是内存里的 summary，标题写进去就一直在，跟窗口无关；窗口只在
    restore 那一刻起作用，而那种情况由 `_heal_scrolled_title` 补写解决。
    v0.7.6 起拿窗口卡显示，等于追着一个降级行为对齐，反而更不准。
    """
    win = ss.TAB_WINDOW_BYTES
    path = _write(
        tmp_path,
        _user("首条问题"),
        _filler(win * 2),
        _line(type="custom-title", sessionId=SID, customTitle="埋在中间的名字"),
        _filler(win * 2),
        _prompt("末条问题"),
    )
    row = _row(path)
    assert row.title == "埋在中间的名字", "窗口不该影响显示"
    assert row.custom_title_windowed is False, "但要记住它滑出去了，好触发补写"


def test_别的会话的标题不许串进来(tmp_path):
    """title 行带 sessionId，必须匹配才采，否则 /clear 后的同目录会话会互相污染。"""
    path = _write(
        tmp_path,
        _user("本会话的问题"),
        _line(type="custom-title", sessionId="99999999-0000-0000-0000-000000000000",
              customTitle="别人的名字"),
    )
    assert _title(path) == "本会话的问题"


# -------------------------------------------------- 首句提取器（_first_prompt_from）

def test_首句认真实用户消息_不只认检查点记录(tmp_path):
    """**覆盖面之差实测 18%**（141 个 transcript 里 26 个）。

    `type:"last-prompt"` 检查点每轮才写一条，首轮输出一超过 64 KiB 就整条被挤出
    head 窗口 —— 而那句人话明明躺在文件第 0 字节。只认检查点就白丢这 18%。
    """
    win = ss.TAB_WINDOW_BYTES
    path = _write(tmp_path, _user("躺在第0字节的那句人话"), _filler(win * 2), _prompt("末条"))
    assert ss._scan_file(path, SID)["first_prompt"] == "躺在第0字节的那句人话"


def test_首句跳过注入块只取人话(tmp_path):
    """system-reminder 这类以 `<tag` 开头的块是注入的上下文，不是用户打的字。"""
    path = _write(tmp_path, _user_blocks(
        _text("<system-reminder>一大坨背景</system-reminder>"),
        _text("这才是我问的问题"),
    ))
    assert ss._scan_file(path, SID)["first_prompt"] == "这才是我问的问题"


def test_首句跳过工具回填与meta(tmp_path):
    """带 tool_result 块的记录整条作废；isMeta 记录同样跳过。"""
    path = _write(
        tmp_path,
        _user_blocks({"type": "tool_result", "content": "x"}, _text("工具回填里的字不算")),
        _user("我是 meta", isMeta=True),
        _user("真正的首条"),
    )
    assert ss._scan_file(path, SID)["first_prompt"] == "真正的首条"


def test_首句_bash与slash命令(tmp_path):
    """`!cmd` 直出 `! cmd`；整段只有 slash command 时用命令名兜底。"""
    for sub, src, want in (("a", "<bash-input>git status</bash-input>", "! git status"),
                           ("b", "<command-name>merge-main</command-name>", "merge-main")):
        d = tmp_path / sub
        d.mkdir()
        assert ss._scan_file(_write(d, _user(src)), SID)["first_prompt"] == want


# ------------------------------------------------------------- 旁挂标题（0.10.0）

def _sidecar(tmp_path: Path, payload) -> None:
    """`<project 目录>/<会话ID>/custom-title.json`。"""
    d = tmp_path / SID
    d.mkdir(exist_ok=True)
    (d / "custom-title.json").write_text(
        payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False),
        encoding="utf-8")


def _scan(path: str) -> ss.SessionInfo:
    """走 scan_session：旁挂是在那里接进标题链的（不在扫描缓存里）。"""
    s = ss.scan_session(path)
    assert s is not None
    return s


def test_旁挂标题_transcript里没有customTitle时才用(tmp_path):
    """官方会话列表的 customTitle 链里有这个文件；transcript 里没有 customTitle 时它就是名字。"""
    path = _write(tmp_path, _user("首条问题"),
                  _line(type="ai-title", sessionId=SID, aiTitle="AI 起的名"))
    _sidecar(tmp_path, {"customTitle": "旁挂里的名字"})
    s = _scan(path)
    assert s.title == "旁挂里的名字", "旁挂排在 aiTitle 之前（官方：customTitle 链先于 aiTitle）"
    assert s.custom_title_windowed, "旁挂来的名字不进补写：它本来就不在 transcript 里"


def test_旁挂标题_transcript里有customTitle时让位(tmp_path):
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="transcript 里的名字"))
    _sidecar(tmp_path, {"customTitle": "旁挂里的名字"})
    assert _scan(path).title == "transcript 里的名字"


def test_旁挂标题_清洗规则(tmp_path):
    """连续的控制/格式字符压成一个空格，按码点截 200，首尾去空白。"""
    assert ss.clean_official_title("  前\n\t后\u200b\u2028尾  ") == "前 后 尾"
    assert ss.clean_official_title("字" * 300) == "字" * 200
    path = _write(tmp_path, _user("首条"))
    _sidecar(tmp_path, {"customTitle": "多行\n名字"})
    assert _scan(path).title == "多行 名字"


@pytest.mark.parametrize("payload", [
    "{坏的",                                   # JSON 读不出
    {"customTitle": 3},                         # 类型不对
    {"title": "不是这个键"},                      # 没有 customTitle
    ["customTitle"],                            # 不是对象
    {"customTitle": "\n\t  "},                # 清洗后为空
])
def test_旁挂标题_读不出就当没有(tmp_path, payload):
    path = _write(tmp_path, _user("首条问题"))
    _sidecar(tmp_path, payload)
    assert _scan(path).title == "首条问题"


def test_旁挂有名时不钉名(tmp_path, monkeypatch):
    """钉名只给「两边都没名字」的会话；旁挂有名，官方列表已经显示它了，再写一行 customTitle
    会让看板和 tab 都换成首句。"""
    path = _write(tmp_path, _user("首条"), _prompt("一"), _prompt("二"))
    _sidecar(tmp_path, {"customTitle": "旁挂里的名字"})
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda sid, pd, t, **kw: calls.append(t) or True)
    ss._pin_untitled_title(_scan(path))
    assert calls == []


def test_explain说得出名字来自旁挂(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*.jsonl"))
    path = _write(tmp_path, _user("首条"))
    _sidecar(tmp_path, {"customTitle": "旁挂里的名字"})
    info = ss.explain_session(SID)
    assert info is not None
    assert (info["title"]["won"], info["title"]["sidecar_title"]) == ("sidecar", "旁挂里的名字")
    assert "custom_title_src" not in info["classify"], "标题来源不该混进状态判定的 trace 里"


# ---------------------------------------------------------------- 钉名 / 补写

def _pin(path: str, monkeypatch) -> list:
    """跑一次钉名，返回它发起的 rename 调用（不真写文件）。"""
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda sid, pd, t, **kw: calls.append(t) or True)
    ss._pin_untitled_title(_row(path))
    return calls


def test_无名多轮会话会被钉名(tmp_path, monkeypatch):
    """**这就是让两边一致的那个动作。**

    首句**故意超过 25 字符**：钉进去的必须是截断后的名字。钉原文的话看板显示全文、
    tab 显示前 24 字，还是差一点点 —— 拿短名字测等于这条守卫是空的（实测过：
    把 `_pin_name(...)` 换成 `s.first_prompt` 全绿）。
    """
    first = "看下teammate@example.com的chat dm，帮他批pr"
    assert len(first) > 25, "样本必须够长，否则截不截都一样，守卫失效"
    path = _write(tmp_path, _user(first), _prompt(first), _prompt("继续吧"))
    assert _pin(path, monkeypatch) == ["看下teammate@example.com的c…"]


def test_钉的名字短到tab不会再截一次():
    """**逐字相同的最后一公里。**

    tab 标签超过 25 个字符时取前 24 个加「…」，**按字符数、CJK 不算两列**。
    钉原文的话看板显示全文、tab 显示前 24 字，还是差一点点；用 `_short_prompt`
    （宽度 26、CJK 算 2）也不行 —— 中文名正好越过 25 字符，被 tab 再截一次。
    """
    cjk = "一二三四五六七八九十" * 3            # 30 个字符
    assert ss._pin_name(cjk) == cjk[:24] + "…"
    assert ss._pin_name("x" * 25) == "x" * 25, "正好 25 不截"
    assert ss._pin_name("x" * 26) == "x" * 24 + "…"
    assert ss._pin_name("换行\n压成\n空格") == "换行 压成 空格"
    assert len(ss._pin_name("很长的首句" * 20)) <= 25, "钉出来的名字必须 <= 25 字符"


def test_只发过一条prompt的不钉名(tmp_path, monkeypatch):
    """**AI 标题只为第一条 prompt 生成。**

    这时候抢着写 customTitle，官方起 AI 标题时见到已有 customTitle 就会跳过，
    **那个会话就永远拿不到 AI 起的名字了**。而且此时首条即末条，两边本来就一致，
    没有任何理由去写。
    """
    path = _write(tmp_path, _user("唯一那条"), _prompt("唯一那条"))
    assert _pin(path, monkeypatch) == []


def test_已有名字的不钉名(tmp_path, monkeypatch):
    """有 customTitle / aiTitle 的两边本来就一致 —— 123 个会话里 114 个，一个都别碰。"""
    for sub, title_line in (("a", _line(type="ai-title", sessionId=SID, aiTitle="AI 名")),
                            ("b", _line(type="custom-title", sessionId=SID, customTitle="我的名"))):
        d = tmp_path / sub
        d.mkdir()
        path = _write(d, _user("首条"), title_line, _prompt("一"), _prompt("二"))
        assert _pin(path, monkeypatch) == []


def test_抽不到首句就不编(tmp_path, monkeypatch):
    """宁可留「(无标题 xxxxxxxx)」，也不往用户的 transcript 里写我们发明的名字。"""
    path = _write(tmp_path, _filler(200), _filler(200))
    assert _pin(path, monkeypatch) == []


def test_标题滑出窗口要补写_custom与ai都算(tmp_path, monkeypatch):
    """restore 时官方按窗口重读，滑出去 tab 就丢名 —— 补写一行救回 tail。

    v0.7.12 之前只补 customTitle，aiTitle 漏了；摘掉显示侧窗口之后这个漏就会变成
    「看板有名字、tab 没有」的新一类对不上，所以两个一起补。
    """
    win = ss.TAB_WINDOW_BYTES
    for sub, line, want in (
        ("a", _line(type="custom-title", sessionId=SID, customTitle="我起的名"), "我起的名"),
        ("b", _line(type="ai-title", sessionId=SID, aiTitle="AI 起的名"), "AI 起的名"),
    ):
        d = tmp_path / sub
        d.mkdir()
        path = _write(d, _user("首条"), _filler(win * 2), line, _filler(win * 2))
        calls = []
        monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)
        ss._heal_scrolled_title(_row(path))
        assert calls == [want]


def test_搜索路径一行都不许写(tmp_path, monkeypatch):
    """**按一次回车不该往几百个陈年 transcript 里追加行。**

    搜索会绕过 window/top 全扫（上限 `SEARCH_CAP`=500）。而搜出来的古老会话根本没显示
    在看板上，不存在「和 tab 对不上」的问题 —— 本来就没有写的理由。
    """
    proj = tmp_path / "-fake-project"
    proj.mkdir()
    (proj / f"{SID}.jsonl").write_text(
        _user("首条问题") + _prompt("首条问题") + _prompt("第二条"), encoding="utf-8")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    # 注：本用例名义上只读，实际会顺带读一次分组，而 `_load_groups_doc` 已经从
    # 「只读，绝不写盘」变成了「JSON 解析不了就 os.replace 成 .bad」。
    # 这一层由 conftest.py 的 autouse 夹具统一兜住（GROUPS_PATH / _GROUPS_BAK 等
    # 会写盘的派生常量都在那儿重定向），**这里不再逐点补** —— 理由见那个夹具的 docstring。
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)

    ss.iter_sessions(window_min=0, top=50, grep="首条")
    assert calls == [], "搜索路径必须只读"

    ss.iter_sessions(window_min=0, top=50)
    assert calls == ["首条问题"], "常规视图照常钉名"


def test_write_back_False一行都不许写(tmp_path, monkeypatch):
    """`write_back=False` = 纯只读 —— **高频轮询的消费者不该每拍改用户的会话标题**。

    闸是 `iter_sessions` 里那行 `may_write = (not searching) and write_back`。
    搜索那半由上面那条用例守着，`write_back` 这半在 2026-09-28 之前**一个用例都没有**，
    而 `status_server.py` 每 10 秒被轮一次、合规台账的 cutlet-bro 行又拿「只读」当依据。

    ⚠️ **阳性对照不能省，否则这条是恒真的**：夹具里凑不出「该写的会话」时，
    `write_back=False` 下 `calls` 当然是空的 —— 空得没有信息量。所以同一份夹具
    必须先证明 `write_back=True` 真的会写。实测：把 `may_write`
    改回 `if not searching:`，本用例红在第二段；**只留第一段的话它不红**。
    """
    proj = tmp_path / "-fake-project"
    proj.mkdir()
    (proj / f"{SID}.jsonl").write_text(
        _user("首条问题") + _prompt("首条问题") + _prompt("第二条"), encoding="utf-8")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)

    ss.iter_sessions(window_min=0, top=50, write_back=False)
    assert calls == [], "write_back=False 必须一行都不写"

    # 【阳性对照】同一份夹具、同样的参数，只把 write_back 翻过来 —— 必须真的写。
    ss.iter_sessions(window_min=0, top=50, write_back=True)
    assert calls == ["首条问题"], "阳性对照失效：这份夹具本来就不触发写盘，上面那条断言等于恒真"


def test_write_back_默认是写(tmp_path, monkeypatch):
    """默认值必须是 `True` —— 翻转它会让看板**静默**停止钉名，两张脸的名字从此对不上。

    这条守的是参数默认值本身，与上面那条互补：上面证明「显式传 False 不写」，
    这条证明「不传就照旧写」。少了它，把签名改成 `write_back: bool = False`
    可以全绿通过（看板不再钉名，但没有任何断言会说话）。
    """
    import inspect
    sig = inspect.signature(ss.iter_sessions)
    assert sig.parameters["write_back"].default is True, \
        "iter_sessions(write_back=) 的默认值必须是 True，否则看板会静默停止钉名"

    proj = tmp_path / "-fake-project"
    proj.mkdir()
    (proj / f"{SID}.jsonl").write_text(
        _user("首条问题") + _prompt("首条问题") + _prompt("第二条"), encoding="utf-8")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)

    ss.iter_sessions(window_min=0, top=50)          # 不传 write_back
    assert calls == ["首条问题"], "不传 write_back 时必须照旧钉名"


def test_标题还在窗口里就别补写(tmp_path, monkeypatch):
    """幂等的另一半：补过一次它就在 tail 里了，下一轮不该再写，否则每帧追加一行。"""
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="我起的名"))
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)
    ss._heal_scrolled_title(_row(path))
    assert calls == []


# ── 守名（defend_rename）：CLI 把用户改的名字盖回去，我们要再写一遍 ──────────────
#
# 这一组钉的是 2026-09-15 那轮设计里被逮到的死代码：原方案「末位相等就把 tries 清零」，
# 于是计数在 1↔0 之间摆动、永远到不了上限，`RENAME_DEFEND_MAX` 与 `rename_lost` 都不会触发。
# ⚠️ **测法必须是交错形**（追写轮与 no-op 轮相间）。写成「连写 20 次旧名再看」是无效断言 ——
# 那样每轮扫到的末位永远是旧名，**一次相等轮都不会出现**，坏实现照样全绿。


def _defend_row(path: str) -> ss.SessionInfo:
    s = _row(path)
    s.scanned_size = os.path.getsize(path)
    return s


def _renames_redirect(tmp_path, monkeypatch):
    """台账 + PROJECTS_DIR 一起重定向。

    这几条用的是**真的** `rename_session`（不是 monkeypatch 的桩）—— 守名的价值就在
    「真的往文件里追加了一行」，用桩测等于什么都没测。而 `rename_session` 走
    `_transcript_path()` = `PROJECTS_DIR/<project_dir>/<sid>.jsonl`，
    所以 `PROJECTS_DIR` 必须指到 tmp_path 的父目录，否则找不到文件、静默返回 False。
    """
    monkeypatch.setattr(ss, "RENAMES_PATH", str(tmp_path / "renames.json"))
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(tmp_path.parent))


def test_守名_CLI盖回旧名就再写一遍(tmp_path, monkeypatch):
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="旧名"))
    proj = str(Path(path).parent.name)
    ss.record_rename(SID, proj, "我要的名")
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is True
    assert _title(path) == "我要的名", "文件末位应已是用户要的名字"


def test_守名_末位已是用户的名字就一次都不写(tmp_path, monkeypatch):
    """no-op 轮**必须零盘写** —— 这是 tries 敢放进台账（而不另立文件）的全部依据。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="我要的名"))
    proj = str(Path(path).parent.name)
    ss.record_rename(SID, proj, "我要的名")
    before = os.path.getsize(path)
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == before


def test_守名_没改过名的会话一次都不写(tmp_path, monkeypatch):
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="随便什么名"))
    before = os.path.getsize(path)
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == before


def test_守名_打满上限就认输并亮rename_lost(tmp_path, monkeypatch):
    """**交错形**：追写轮 / no-op 轮相间跑满 RENAME_DEFEND_MAX。

    no-op 轮同时断言台账**内容与 mtime 都没变** —— 那是「no-op 零盘写」的唯一闸。
    """
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"))
    proj = str(Path(path).parent.name)
    ss.record_rename(SID, proj, "我要的名")

    def cli_writes_old():
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(_line(type="custom-title", sessionId=SID, customTitle="旧名"))

    for i in range(ss.RENAME_DEFEND_MAX):
        cli_writes_old()
        assert ss.defend_rename(_defend_row(path), ss.load_renames()) is True, \
            f"第 {i + 1} 次争夺该追写"
        entry = ss.load_renames()[f"{SID}|{proj}"]
        assert entry["tries"] == i + 1, f"tries 应为 {i + 1}，实为 {entry['tries']}"

        # —— no-op 轮：文件不动，再跑一次 ——
        led_before = Path(ss.RENAMES_PATH).read_bytes()
        mt_before = os.path.getmtime(ss.RENAMES_PATH)
        size_before = os.path.getsize(path)
        assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
        assert os.path.getsize(path) == size_before, "no-op 轮不该追写 transcript"
        assert Path(ss.RENAMES_PATH).read_bytes() == led_before, "no-op 轮不该写台账"
        assert os.path.getmtime(ss.RENAMES_PATH) == mt_before, "no-op 轮台账 mtime 不该变"

    cli_writes_old()
    row = _defend_row(path)
    assert ss.defend_rename(row, ss.load_renames()) is False, "触顶之后不许再追写"
    assert row.rename_lost == "我要的名", "守不住了要亮给用户看，不能静默放弃"


def test_守名_当帧就生效不等下一轮(tmp_path, monkeypatch):
    """只 append 不改内存 = 这一帧看板仍显示 CLI 那个错名字，而链路可落后 10~18 秒。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="旧名"))
    proj = str(Path(path).parent.name)
    ss.record_rename(SID, proj, "我要的名")
    row = _defend_row(path)
    ss.defend_rename(row, ss.load_renames())
    assert row.custom_title == "我要的名"
    assert row.custom_title_windowed is True, \
        "置 True 才能让同帧的 heal 判 no-op，不追加第二行"


def test_守名_台账TTL在读的时候就拦(tmp_path, monkeypatch):
    """照已删的读延续归属函数的做法，而不是 _load_clear_links —— 后者只在写路径清，读得出过期条目。"""
    _renames_redirect(tmp_path, monkeypatch)
    Path(ss.RENAMES_PATH).write_text(json.dumps({
        f"{SID}|p": {"title": "陈年旧梦", "ts": 0, "tries": 0},
    }), encoding="utf-8")
    assert ss.load_renames() == {}


# ── 守名改认面板改名：用户在官方面板 / `/rename` 里改的名字是新意图，不是 CLI 回写 ──
#
# 三种写入者靠行首分（见 session_state 台账说明「面板改名怎么认」）。下面的夹具照真实写法造：
# 原生改名先写一行紧凑、sessionId 在前的行，随后一行 customTitle 在前的同名行；
# CLI 回写摘要是紧凑、customTitle 在前；我们自己的行由真的 `rename_session` 写（带空格）。


def _compact(**kw) -> str:
    return json.dumps(kw, ensure_ascii=False, separators=(",", ":")) + "\n"


def _native(title: str, sid: str = SID) -> str:
    """官方面板 / `/rename` 改名写进 transcript 的两行。"""
    return (_compact(type="custom-title", sessionId=sid, customTitle=title)
            + _compact(type="custom-title", customTitle=title, sessionId=sid))


def _cli_writeback(title: str) -> str:
    """CLI 平时回写摘要的那一行。"""
    return _compact(type="custom-title", customTitle=title, sessionId=SID)


def _append(path: str, *chunks: str) -> None:
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("".join(chunks))


def _ledger_key(path: str) -> str:
    return f"{SID}|{Path(path).parent.name}"


def test_改认_三种写入者的行首指纹(tmp_path, monkeypatch):
    """指纹一变，改认就悄悄失效（退回面板改名被盖回）。夹具与产线写法都钉在这里。"""
    _renames_redirect(tmp_path, monkeypatch)
    assert _native("名").startswith(ss.NATIVE_RENAME_PREFIX)
    assert not _cli_writeback("名").startswith(ss.NATIVE_RENAME_PREFIX)
    assert not _cli_writeback("名").startswith(ss.OURS_TITLE_PREFIX)
    path = _write(tmp_path, _user("首条"))
    assert ss.rename_session(SID, Path(path).parent.name, "我们写的", source="heal")
    last = Path(path).read_text(encoding="utf-8").splitlines()[-1]
    assert last.startswith(ss.OURS_TITLE_PREFIX), "rename_session 的写法变了，扫描就认不出我们的行"


def test_改认_扫描只认最后一条原生行且我们之后没写过(tmp_path, monkeypatch):
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"), _native("面板改的"), _cli_writeback("面板改的"))
    assert _row(path).native_rename == "面板改的", "CLI 回写行不清掉原生改名"
    ss.rename_session(SID, Path(path).parent.name, "看板改的")
    assert _row(path).native_rename == "", "我们之后写过，原生改名就不算新意图"
    _append(path, _native("别人的", sid="99999999-0000-0000-0000-000000000000"))
    assert _row(path).native_rename == "", "别的会话混进来的原生行不算"
    assert "native_rename" not in _row(path).as_dict(), "内部工序，不进 --json"


def test_守名_面板改名就改认不盖回(tmp_path, monkeypatch):
    """总台标签页被改回旧名那回事：工具经 --rename 起的名进了台账，用户在面板改名几秒后被盖回。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"))
    ss.rename_session(SID, Path(path).parent.name, "工具起的名")   # source=user，记进台账
    _append(path, _cli_writeback("工具起的名"), _native("我在面板改的"))
    size = os.path.getsize(path)
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == size, "面板改的名字不该被追写盖回"
    entry = ss.load_renames()[_ledger_key(path)]
    assert entry["title"] == "我在面板改的" and entry["tries"] == 0

    # —— 交错：改认只写一次台账，下一轮回到零盘写 ——
    led_before = Path(ss.RENAMES_PATH).read_bytes()
    mt_before = os.path.getmtime(ss.RENAMES_PATH)
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == size
    assert Path(ss.RENAMES_PATH).read_bytes() == led_before, "改认之后的 no-op 轮不该写台账"
    assert os.path.getmtime(ss.RENAMES_PATH) == mt_before


def test_守名_改认之后CLI回写旧名就守新名(tmp_path, monkeypatch):
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"))
    ss.rename_session(SID, Path(path).parent.name, "工具起的名")
    _append(path, _native("我在面板改的"))
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False   # 改认轮

    _append(path, _cli_writeback("工具起的名"))
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is True
    assert _title(path) == "我在面板改的", "守的是改认后的新名"
    assert ss.load_renames()[_ledger_key(path)]["tries"] == 1

    # —— 交错：追写之后的 no-op 轮 ——
    size = os.path.getsize(path)
    led_before = Path(ss.RENAMES_PATH).read_bytes()
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == size
    assert Path(ss.RENAMES_PATH).read_bytes() == led_before


def test_守名_原生改名在我们最后一次写入之前就不改认(tmp_path, monkeypatch):
    """面板改过名，之后用户又在看板改名：看板那次更新，照守看板的名字。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"), _native("早先面板改的"))
    ss.rename_session(SID, Path(path).parent.name, "后来看板改的")
    _append(path, _cli_writeback("早先面板改的"))
    row = _defend_row(path)
    assert row.native_rename == ""
    assert ss.defend_rename(row, ss.load_renames()) is True
    assert _title(path) == "后来看板改的"
    assert ss.load_renames()[_ledger_key(path)]["title"] == "后来看板改的"


def test_守名_触顶认输之后面板改名照样改认(tmp_path, monkeypatch):
    import time
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"), _cli_writeback("旧摘要"))
    Path(ss.RENAMES_PATH).write_text(json.dumps({
        _ledger_key(path): {"title": "守不住的名", "ts": time.time(), "tries": ss.RENAME_DEFEND_MAX},
    }), encoding="utf-8")
    row = _defend_row(path)
    assert ss.defend_rename(row, ss.load_renames()) is False
    assert row.rename_lost == "守不住的名"

    _append(path, _native("新起的名"))
    row = _defend_row(path)
    assert ss.defend_rename(row, ss.load_renames()) is False, "末位已是新名，不用写"
    assert row.rename_lost == "", "改认之后不该再亮「守不住了」"
    entry = ss.load_renames()[_ledger_key(path)]
    assert entry["title"] == "新起的名" and entry["tries"] == 0


def test_守名_扫描后用户又在面板改名就本轮不写(tmp_path, monkeypatch):
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"), _cli_writeback("旧摘要"))
    ss.record_rename(SID, Path(path).parent.name, "我要的名")
    row = _defend_row(path)                       # 扫到的末位是旧摘要，本该追写
    _append(path, _native("刚在面板改的"))         # 扫完之后用户改了名
    size = os.path.getsize(path)
    assert ss.defend_rename(row, ss.load_renames()) is False
    assert os.path.getsize(path) == size, "把旧名压在用户刚改的名字上面，下一轮就认不出了"
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False   # 下一轮改认
    assert ss.load_renames()[_ledger_key(path)]["title"] == "刚在面板改的"


def test_守名_扫描后只冒出CLI回写行照样追写(tmp_path, monkeypatch):
    """复核只认原生改名行：CLI 每轮都写标题行，按任意标题行停手会让守名一直让路。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"), _cli_writeback("旧摘要"))
    ss.record_rename(SID, Path(path).parent.name, "我要的名")
    row = _defend_row(path)
    _append(path, _cli_writeback("旧摘要"))
    assert ss.defend_rename(row, ss.load_renames()) is True
    assert _title(path) == "我要的名"


def test_守名_改认时台账写失败就本轮什么都不写(tmp_path, monkeypatch):
    """台账没写上还照样追写：原生改名被我们的行清掉，台账却还是旧名，下一轮写回旧名。"""
    _renames_redirect(tmp_path, monkeypatch)
    path = _write(tmp_path, _user("首条"))
    ss.rename_session(SID, Path(path).parent.name, "工具起的名")   # 先用真的 record_rename 记好台账
    # 面板改名之后 CLI 又回写了旧名：改认成功的话这一轮要追写，所以台账写失败时停不停手看得出来
    _append(path, _native("我在面板改的"), _cli_writeback("工具起的名"))
    led_before = Path(ss.RENAMES_PATH).read_bytes()
    monkeypatch.setattr(ss, "record_rename", lambda *a, **kw: False)
    size = os.path.getsize(path)
    assert ss.defend_rename(_defend_row(path), ss.load_renames()) is False
    assert os.path.getsize(path) == size, "台账没写上就不许追写"
    assert Path(ss.RENAMES_PATH).read_bytes() == led_before


def test_写前复核_扫描后又有人写过title行就本轮不补(tmp_path, monkeypatch):
    """一轮扫描 5~7 秒，用户在这期间改名，补写会把旧名压在新名上面。"""
    path = _write(tmp_path, _user("首条"),
                  _line(type="custom-title", sessionId=SID, customTitle="我起的名"),
                  _filler(70000))
    row = _row(path)
    row.scanned_size = os.path.getsize(path)
    # 扫完之后用户改了名（扩展那一侧写进来一行）
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(_line(type="custom-title", sessionId=SID, customTitle="用户刚改的"))
    calls = []
    monkeypatch.setattr(ss, "rename_session", lambda s, p, t, **kw: calls.append(t) or True)
    ss._heal_scrolled_title(row)
    assert calls == [], "复核到新 title 行就该本轮不写，否则把用户刚改的名字盖掉"


if __name__ == "__main__":  # 也支持 `python3 test_session_title.py`
    sys.exit(pytest.main([__file__, "-v"]))
