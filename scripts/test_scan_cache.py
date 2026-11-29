"""扫描缓存的闸 —— 这份缓存**坏掉的样子跟正常一模一样**，所以闸不是可选项。

## 为什么非有不可

`_scan_file` 的结果记忆化把看板从 6.7 秒压到 1.4 秒。收益是真的，但它的三种失效
**在任何普通对拍里都是绿的**：

| 失效形态 | 普通测试看到的 | 用户看到的 |
|---|---|---|
| 文件变了还给旧值（always-hit） | 语义"对"（跟上一拍一样） | 一行状态永远不更新 |
| 缓存根本没启用 | 语义完全正确 | 一点没变快，而我们以为修好了 |
| 缓存坏了静默回落全量扫描 | 语义完全正确 | 慢回去了，没有任何痕迹 |

三者的共同点：**没有异常、没有红、结果"看起来对"**。所以这三道闸分别是
①正对照 ②命中对照 ③降级可见 —— 对应上表三行，缺一行就有一种失效永远逮不到。

## 两条实现纪律

1. **只用公开名。** `scan_cache_file` / `scan_cache_reset` / `scan_cache_stats` /
   `scan_cache_flush` / `SCAN_CACHE_BASE` / `SCAN_CACHE_ENABLED` 都是有意做成公开的
   —— `test_eeg_boundary_gate` 的白名单棘轮按「测试模块 → 模块.私名」登记，
   用例去摸私名等于平白给棘轮加一条债。本模块**一条都不加**。
2. **每条注入型断言都配阴性对照。** 「往缓存里塞假数据，断言它没被采信」这种测试
   有个致命失败模式：**塞的方式本来就不生效**，于是断言恒绿而什么都没验。
   所以凡是注入，都先证明同一份注入在该生效的地方**真的生效**
   （见 `test_跨版本的缓存文件互不干扰` 里那半）。

跑法：`pytest demos/cutlet-bro/scripts/test_scan_cache.py`（无外部依赖，不需要凭据）
"""

import json
import os
import re
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


# ------------------------------------------------------------------ 夹具

def _line(**kw) -> str:
    return json.dumps(kw, ensure_ascii=False) + "\n"


def _user(text: str, **kw) -> str:
    return _line(type="user", message={"role": "user", "content": text},
                 timestamp="2026-09-16T02:00:00.000Z", **kw)


def _assistant(*blocks, **kw) -> str:
    return _line(type="assistant", message={"role": "assistant", "content": list(blocks)},
                 timestamp="2026-09-16T02:00:10.000Z", **kw)


def _write(tmp_path: Path, *chunks: str) -> str:
    d = tmp_path / "proj"
    d.mkdir(exist_ok=True)
    p = d / f"{SID}.jsonl"
    p.write_text("".join(chunks), encoding="utf-8")
    return str(p)


def _append(path: str, *chunks: str) -> None:
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("".join(chunks))


@pytest.fixture
def cache_env(tmp_path, monkeypatch):
    """把缓存基准常量重定向进 `tmp_path`，并把本进程那张表归位。

    **不重定向就是本仓踩过的那个坑**：`宿主账单插件._no_bill_verdict_path` 的口供是
    「开发者真实 HOME 里只要存在这个文件，101 条自测里就有 3 条走错分支，
    而 CI 用空 HOME 跑恰恰是唯一看不见它的配置」。缓存比它更容易中招 —— 用例之间
    也会互相污染（上一条用例写的条目被下一条命中）。
    """
    monkeypatch.setattr(ss, "SCAN_CACHE_BASE", str(tmp_path / "cache" / "scan-cache.json"))
    monkeypatch.setattr(ss, "SCAN_CACHE_ENABLED", True)
    ss.scan_cache_reset()
    yield tmp_path
    ss.scan_cache_reset()


def _snap(s) -> dict:
    """语义快照：拿来做「带缓存 vs 不带缓存」的对拍。"""
    return s.as_dict()


def test_夹具真的重定向到了_tmp(cache_env):
    """量具体检：基准常量没被改到时，下面每一条注入都会打进真实 HOME 且恒绿。"""
    assert str(cache_env) in ss.scan_cache_file()
    assert "/.cache/session-board/" not in ss.scan_cache_file()


# ══════════════════ 闸① 正对照：文件变了，取到的数必须跟着变 ══════════════════

def test_闸1_文件追加之后取到的是新值(cache_env):
    """逮 **always-hit**。

    这是三种失效里最毒的一种：缓存永远命中，看板从此定格在第一拍。
    而它在「语义对拍」里完全看不出来 —— 两拍的值本来就该一样。
    """
    path = _write(cache_env, _user("第一句问题"))
    first = ss.scan_session(path, cache=True)
    assert first.title == "第一句问题"
    assert first.custom_title == ""

    _append(path, _line(type="custom-title", sessionId=SID, customTitle="我改的名字"))
    second = ss.scan_session(path, cache=True)
    assert second.custom_title == "我改的名字", (
        "文件追加了一行 custom-title，缓存却还给旧值 —— always-hit。"
        "签名（size / mtime_ns / sid）没起作用。")
    assert second.title == "我改的名字"


def test_闸1_scanned_size_跟着文件走(cache_env):
    """`scanned_size` 是**写前复核**的起点偏移，命中时也必须是本轮的真实大小。

    它取自缓存条目里那个 `size` 校验位。漏了它（或给成 0），`_new_title_since_scan`
    会从 offset 0 重读整份文件 —— 本机语料 828 MB，**比不缓存还慢**，而且不报错。
    """
    path = _write(cache_env, _user("第一句问题"))
    assert ss.scan_session(path, cache=True).scanned_size == os.path.getsize(path)

    _append(path, _user("第二句问题"))
    hot = ss.scan_session(path, cache=True)          # 这一拍 miss（size 变了）
    assert hot.scanned_size == os.path.getsize(path)
    again = ss.scan_session(path, cache=True)        # 这一拍必然 hit
    assert ss.scan_cache_stats()["hit"] > 0
    assert again.scanned_size == os.path.getsize(path)


# ══════════════════ 闸② 命中对照：缓存必须真的在用 ══════════════════

def test_闸2_第二拍命中且语义不变(cache_env):
    path = _write(cache_env, _user("第一句问题"),
                  _assistant({"type": "text", "text": "回答"}))

    cold = _snap(ss.scan_session(path, cache=True))
    assert ss.scan_cache_stats() == {"hit": 0, "miss": 1, "degraded": ""}

    hot = _snap(ss.scan_session(path, cache=True))
    assert ss.scan_cache_stats()["hit"] == 1
    assert hot == cold, "命中与未命中返回的东西必须逐字段相同（替身是一律返回的）"


def test_闸2_关掉缓存语义一样但一次都不记账(cache_env, monkeypatch):
    """**这条才是「缓存根本没启用」的唯一闸。**

    只做「带 / 不带对拍语义相同」是不够的 —— 缓存压根没接线时两边也相同。
    分水岭是计数：接线了就必然有 hit，没接线就一条记账都不会有。
    """
    path = _write(cache_env, _user("第一句问题"))
    with_cache = _snap(ss.scan_session(path, cache=True))
    ss.scan_session(path, cache=True)
    assert ss.scan_cache_stats()["hit"] > 0

    ss.scan_cache_reset()
    monkeypatch.setattr(ss, "SCAN_CACHE_ENABLED", False)     # `--no-cache` 走的就是它
    without = _snap(ss.scan_session(path, cache=True))
    ss.scan_session(path, cache=True)

    assert without == with_cache, "关掉缓存后语义变了 —— 缓存里存的东西跟现算的不等价"
    assert ss.scan_cache_stats() == {"hit": 0, "miss": 0, "degraded": ""}, (
        "`--no-cache` 应该一条记账都不产生；有记账说明总开关没通到 `_scan_file`")


def test_闸2_调用方不开缓存时不碰盘(cache_env):
    """默认 `cache=False`：hook 那条路（扫刚变过的那一个文件）必然 miss、零收益，
    不该 load 整表、更不该写盘。"""
    path = _write(cache_env, _user("第一句问题"))
    ss.scan_session(path)
    ss.scan_session(path)
    assert ss.scan_cache_stats() == {"hit": 0, "miss": 0, "degraded": ""}
    ss.scan_cache_flush()
    assert not os.path.exists(ss.scan_cache_file())


# ══════════════════ 闸③ 降级可见 + 旧 schema 负对照 ══════════════════

def test_闸3_坏缓存回落全量扫描且说得出原因(cache_env):
    """回落是对的，**静默**回落不是 —— 那跟"一切正常"长得一模一样。"""
    os.makedirs(os.path.dirname(ss.scan_cache_file()), exist_ok=True)
    Path(ss.scan_cache_file()).write_text("这不是 JSON{{{", encoding="utf-8")
    ss.scan_cache_reset()

    path = _write(cache_env, _user("第一句问题"))
    s = ss.scan_session(path, cache=True)
    assert s.title == "第一句问题", "坏缓存必须回落到全量扫描，而不是把会话搞丢"
    assert ss.scan_cache_stats()["degraded"], (
        "回落了却没在 meta.cache.degraded 留下痕迹 —— 降级和正常分不开")
    assert "cache-unreadable" in ss.scan_cache_stats()["degraded"]


def _poison(entry_out: dict, path: str) -> dict:
    """造一条**签名对得上**的缓存条目，内容是假的。签名对得上才证明拦它的不是签名。"""
    st = os.stat(path)
    return {path: {"sig": [st.st_size, st.st_mtime_ns, SID],
                   "seen": time.time(), "out": entry_out}}


def _fake_out(title: str) -> dict:
    return {"last_msg": {"slug": "", "cwd": "", "gitBranch": "", "timestamp": "",
                         "entrypoint": "", "message": {"role": "user", "content": ""}},
            "last_msg_ts": 1.0, "custom_title": title, "custom_title_windowed": False,
            "ai_title": "", "ai_title_windowed": False, "first_prompt": "",
            "prompt_count": 0, "total_tokens": 0, "ctx_tokens": 0,
            "worktree_seen": "", "size": 0}


def test_闸3_跨版本的缓存文件互不干扰(cache_env):
    """**装机副本与源码树是两份独立产物，还会分批升级。**

    两边共用一个缓存文件时，只要 schema 对不上，双方每一拍都「丢弃整表 → 全量重扫 →
    写回自己的版本」——**比不做缓存更慢，而 CI 只有一份副本、一道闸都逮不到**。
    版本号进文件名就是为了这个。

    两半缺一不可：先证明这份毒药在**当前版本**的文件里真的会被吃下去（阴性对照），
    再证明同一份毒药放进**另一个版本**的文件里不起作用。
    少了前半，后半就是一句"塞的方式本来就不生效"的恒绿断言。
    """
    path = _write(cache_env, _user("第一句问题"))
    cur = ss.scan_cache_file()
    assert re.search(r"-v\d+\.json$", cur), "版本号必须在文件名里，不能只在文件内字段"
    other = re.sub(r"-v(\d+)\.json$", lambda m: f"-v{int(m.group(1)) + 1}.json", cur)
    assert other != cur

    # 阴性对照：当前版本的文件 —— 毒药**应该**被吃下去
    os.makedirs(os.path.dirname(cur), exist_ok=True)
    Path(cur).write_text(json.dumps(_poison(_fake_out("当前版本写的"), path)), encoding="utf-8")
    ss.scan_cache_reset()
    assert ss.scan_session(path, cache=True).custom_title == "当前版本写的", (
        "本用例的注入方式没生效 —— 下面那条跨版本断言会因此恒绿")

    # 真闸：另一个版本的文件 —— 同一份毒药必须够不着
    os.remove(cur)
    Path(other).write_text(json.dumps(_poison(_fake_out("别的版本写的"), path)), encoding="utf-8")
    ss.scan_cache_reset()
    s = ss.scan_session(path, cache=True)
    assert s.custom_title != "别的版本写的"
    assert s.title == "第一句问题"


def test_闸3_条目形状对不上就丢掉不当真(cache_env):
    """缺 `sig`（老条目）/ `out` 不是 dict —— 一律当 miss 重扫，不能半信半疑地用。"""
    path = _write(cache_env, _user("第一句问题"))
    os.makedirs(os.path.dirname(ss.scan_cache_file()), exist_ok=True)
    for bad in ({path: {"seen": time.time(), "out": _fake_out("没有签名")}},
                {path: {"sig": os.stat(path).st_size, "out": _fake_out("签名形状变了")}},
                {path: "整条不是 dict"}):
        Path(ss.scan_cache_file()).write_text(json.dumps(bad), encoding="utf-8")
        ss.scan_cache_reset()
        s = ss.scan_session(path, cache=True)
        assert s.title == "第一句问题"
        assert s.custom_title == ""
        assert ss.scan_cache_stats()["hit"] == 0


# ══════════════════ 替身：缓存里不许有任何消息正文 ══════════════════

def test_落盘的缓存里没有任何消息正文(cache_env):
    """README 与 manifest 现在写的是「缓存派生元数据（标题 / 首句 / cwd / 计数），
    不含任何消息正文」。

    **这条就是那句话的闸。** 它一旦失守，我们在两份 README + 一份 宿主仓库 级清单里
    对所有人说的话就成了假的，而没有任何别的东西会红。

    注意口径：**首句是如实声明过的**（看板要拿它当标题），所以首条 prompt 不在
    本条的禁项里；禁的是首句之外的一切正文 —— 后续消息、thinking、工具入参。
    """
    path = _write(
        cache_env,
        _user("第一句问题"),                                    # 首句：声明过会存
        _user("服务器密码是 hunter2"),                          # 后续消息：不许存
        _assistant({"type": "thinking", "thinking": "我在想一件很私密的事"},
                   {"type": "tool_use", "name": "Bash",
                    "input": {"command": "cat ~/.aws/credentials"}}),
    )
    ss.scan_session(path, cache=True)
    assert ss.scan_cache_flush() is True
    raw = Path(ss.scan_cache_file()).read_text(encoding="utf-8")
    for leaked in ("hunter2", "很私密的事", "credentials"):
        assert leaked not in raw, f"消息正文漏进缓存了：{leaked!r}"
    assert '"Bash"' in raw, "替身该留的标量（工具名）也没留下 —— 那是另一种坏法"
    assert "第一句问题" in raw       # 首句照旧要存，否则标题就没了


def test_替身保留_perm_abort_布尔(cache_env):
    """权限被 AbortError 打断的那条判据要正文才算得出来，而正文不进缓存 ⇒
    **写缓存时就把结论算好存下**。丢了它，下一步「打断不再显示成在跑」就没了输入。"""
    path = _write(
        cache_env, _user("第一句问题"),
        _line(type="user", timestamp="2026-09-16T02:00:20.000Z",
              message={"role": "user", "content": [
                  {"type": "tool_result", "is_error": True,
                   "content": "Tool permission request failed: AbortError"}]}),
    )
    ss.scan_session(path, cache=True)
    ss.scan_cache_flush()
    tbl = json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))
    block = tbl[path]["out"]["last_msg"]["message"]["content"][-1]
    assert block == {"type": "tool_result", "is_error": True, "perm_abort": True}


def test_content_是裸字符串时替身保持字符串(cache_env):
    """转成 list 不改 `_classify` 的返回值，但会让 `--explain` 把「content 形状」
    印成 `list` —— 那是一句诊断谎话。命中与未命中两条路都要对。"""
    path = _write(cache_env, _user("第一句问题"))
    for expect_hit in (False, True):
        tr: dict = {}
        ss.scan_session(path, trace=tr, cache=True)
        assert tr["content_shape"] == "str"
        assert (ss.scan_cache_stats()["hit"] > 0) is expect_hit


def test_替身保留_entrypoint(cache_env):
    """漏 `entrypoint` → 无头会话（SDK 拉起的）判不出来，会全跑进主列表**且不报错**。"""
    path = _write(cache_env, _user("第一句问题", entrypoint="sdk-py"))
    assert ss.scan_session(path, cache=True).entrypoint == "sdk-py"
    assert ss.scan_session(path, cache=True).entrypoint == "sdk-py"   # 命中这一拍


def test_替身保留_worktree_seen(cache_env):
    """漏 `worktree_seen` → ⑂ 徽章全消失**且不报错**。

    它还有一层特殊：这个字段是 `_scan_file` 扫**全文**攒出来的「粘性」值，
    不是从末条记录读的 —— 替身只留末条，所以它必须走缓存的 `out` 那条路。
    """
    path = _write(cache_env, _user("第一句问题",
                                   cwd="/repo/.claude/worktrees/wt-p2/demos"),
                  _user("第二句", cwd="/repo/demos"))     # 末条已回主树：粘性才看得见
    cold = ss.scan_session(path, cache=True).worktree_seen
    hot = ss.scan_session(path, cache=True).worktree_seen
    assert cold == "wt-p2"
    assert hot == cold
    assert ss.scan_cache_stats()["hit"] > 0


# ══════════════════ 增长封顶：这张表不许无限长 ══════════════════

def _seed_disk(entries: dict) -> None:
    os.makedirs(os.path.dirname(ss.scan_cache_file()), exist_ok=True)
    Path(ss.scan_cache_file()).write_text(json.dumps(entries), encoding="utf-8")
    ss.scan_cache_reset()


def test_搜索也走缓存_第二次不再重解析(cache_env, monkeypatch):
    """搜索态原先关着缓存，每按一次回车把全部 transcript 从头解析一遍（2026-10-02 本机
    172 个文件、16 秒，扩展的取数超时是 15 秒）。0.11.5 起搜索也开。

    改回 `cache=not searching`，本用例红在第一条断言（条目根本没进表）。
    """
    path = _write(cache_env, _user("首条问题"))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(cache_env / "proj" / "*.jsonl"))

    assert [s.title for s in ss.iter_sessions(window_min=0, top=50, grep="首条")] == ["首条问题"]
    assert ss.scan_cache_stats()["miss"] == 1, "搜索没走缓存：条目根本没进表"
    ss.scan_cache_flush()
    ss.scan_cache_reset()

    assert [s.title for s in ss.iter_sessions(window_min=0, top=50, grep="首条")] == ["首条问题"]
    assert ss.scan_cache_stats() == {"hit": 1, "miss": 0, "degraded": ""}
    assert path in json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))


def test_搜索按会话ID前缀命中_ID中间的子串不算(cache_env, monkeypatch):
    """0.11.26：找不到改过名的会话，敲8位UUID搜不到——grep原来只比标题、cwd、项目目录。"""
    _write(cache_env, _user("改过名的会话"))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(cache_env / "proj" / "*.jsonl"))
    assert [s.session_id for s in ss.iter_sessions(window_min=0, top=50, grep=SID[:8].upper())] == [SID]
    assert ss.iter_sessions(window_min=0, top=50, grep=SID[9:13]) == [], "ID中间的子串不该命中"


def test_落盘时按上限淘汰_留最近看见的(cache_env, monkeypatch):
    """搜索模式一次能灌几百条陈年条目进来（`SEARCH_CAP=500`），必须有硬顶。"""
    monkeypatch.setattr(ss, "SCAN_CACHE_MAX", 5)
    path = _write(cache_env, _user("第一句问题"))
    old = time.time() - 3600           # 比本轮那条旧，淘汰时该先出局
    _seed_disk({f"/dead/{i}.jsonl": {"sig": [0, 0, ""], "seen": old, "out": _fake_out("")}
                for i in range(20)})

    ss.scan_session(path, cache=True)   # 本轮真访问的那一条
    ss.scan_cache_flush()

    disk = json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))
    assert len(disk) == 5
    assert path in disk, "本轮真访问过的那条不该被淘汰 —— 淘汰要按 seen 从旧到新"


def test_过期条目在落盘时出局(cache_env):
    """死 path（已 trash / 已删 / 用例 tmp 目录）不会再被访问 ⇒ `seen` 停住 ⇒ TTL 带走。

    这是 `trash_session` 那条淘汰口径对 agent 边车失效的兜底 —— 它只 `os.replace`
    主 transcript，边车目录原地不动，「path 不存在就淘汰」对边车永不触发。
    """
    path = _write(cache_env, _user("第一句问题"))
    expired = time.time() - (ss.SCAN_CACHE_TTL_DAYS + 1) * 86400
    _seed_disk({"/早就删了.jsonl": {"sig": [0, 0, ""], "seen": expired, "out": _fake_out("")}})

    ss.scan_session(path, cache=True)
    ss.scan_cache_flush()

    disk = json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))
    assert "/早就删了.jsonl" not in disk
    assert path in disk


# ══════════════════ 冷扫中途写盘：被超时掐掉也留下进度 ══════════════════
#
# 扩展给取数进程 15 秒超时，Node 超时发 SIGTERM，Python 收到 SIGTERM 不跑 atexit。
# 缓存只在退出时写的话，冷扫超过 15 秒就每拍从 0 扫、每拍被掐，看板一直是空的
# （本机 165 个会话冷扫 25 秒）。下面几条守的是「周期写」这条修法本身。

_TINY = 1e-9   # 「每次未命中都写」：间隔取极小正数，0 是「关」


def test_周期写盘_一次未命中之后盘上已有这一条(cache_env, monkeypatch):
    path = _write(cache_env, _user("第一句问题"))
    # 阴性对照：默认 0 = 不周期写，只扫不 flush，盘上什么都没有
    assert ss.SCAN_CACHE_FLUSH_EVERY_S == 0
    ss.scan_session(path, cache=True)
    assert not os.path.exists(ss.scan_cache_file()), "默认应当只在退出时写盘"

    ss.scan_cache_reset()
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", _TINY)
    ss.scan_session(path, cache=True)
    disk = json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))
    assert path in disk, "打开周期写之后，未命中那一刻就该落盘，不等退出"


def test_周期写盘_全是命中时不改写盘上文件(cache_env, monkeypatch):
    path = _write(cache_env, _user("第一句问题"))
    ss.scan_session(path, cache=True)
    ss.scan_cache_flush()
    before = Path(ss.scan_cache_file()).read_text(encoding="utf-8")

    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", _TINY)
    time.sleep(0.01)                     # 让 seen 的值一定不同，改写了就看得出来
    ss.scan_session(path, cache=True)
    assert ss.scan_cache_stats()["hit"] >= 1
    assert Path(ss.scan_cache_file()).read_text(encoding="utf-8") == before, (
        "命中不该触发周期写 —— 缓存热的时候每拍只在退出时写一次")
    ss.scan_cache_flush()
    assert Path(ss.scan_cache_file()).read_text(encoding="utf-8") != before, (
        "阳性对照：显式 flush 要把新的 seen 写下去，否则上面那条断言什么都没验")


_KILL_SCRIPT = r"""
import json, os, signal, sys
sys.path.insert(0, sys.argv[1])
import session_state as ss
ss.SCAN_CACHE_BASE = sys.argv[2]
ss.SCAN_CACHE_FLUSH_EVERY_S = float(sys.argv[3])
files = json.loads(sys.argv[4])
kill_after = int(sys.argv[5])
for i, f in enumerate(files):
    ss.scan_session(f, cache=True)
    if i + 1 == kill_after:
        os.kill(os.getpid(), signal.SIGTERM)   # 同 Node 超时发的信号：不跑 atexit
print(json.dumps(ss.scan_cache_stats()))
"""


def _many_transcripts(tmp_path: Path, n: int) -> list:
    d = tmp_path / "many"
    d.mkdir(exist_ok=True)
    out = []
    for i in range(n):
        sid = f"aaaaaaaa-bbbb-cccc-dddd-{i:012d}"
        p = d / f"{sid}.jsonl"
        p.write_text(_user(f"问题{i}") + _assistant({"type": "text", "text": f"回答{i}"}),
                     encoding="utf-8")
        out.append(str(p))
    return out


def _run_kill_script(cache_env, files, every: float, kill_after: int):
    import subprocess
    base = str(cache_env / "cache" / "scan-cache.json")
    env = {**os.environ, "HOME": str(cache_env),
           "CLAUDE_CONFIG_DIR": str(cache_env / ".claude")}
    return subprocess.run(
        [sys.executable, "-c", _KILL_SCRIPT, str(Path(__file__).parent), base,
         str(every), json.dumps(files), str(kill_after)],
        env=env, capture_output=True, text=True, timeout=60)


def test_周期写盘_进程被SIGTERM掐掉也留下进度_下一拍接着用(cache_env):
    files = _many_transcripts(cache_env, 20)

    # 阴性对照：不周期写时，扫到第 5 个被掐 ⇒ 盘上什么都没有（这就是要修的毛病）
    r = _run_kill_script(cache_env, files, 0.0, 5)
    assert r.returncode != 0, "子进程应当被 SIGTERM 掐掉"
    assert not os.path.exists(ss.scan_cache_file()), "退出时才写的话，被掐掉就一条都留不下"

    # 打开周期写：同样被掐，前 5 个已经在盘上
    r = _run_kill_script(cache_env, files, _TINY, 5)
    assert r.returncode != 0
    disk = json.loads(Path(ss.scan_cache_file()).read_text(encoding="utf-8"))
    assert set(files[:5]) <= set(disk), f"被掐之前扫过的 5 个都该落盘，实得 {len(disk)} 条"

    # 下一拍（正常跑完）：那 5 个直接命中，只扫剩下的 15 个
    r = _run_kill_script(cache_env, files, _TINY, 0)
    assert r.returncode == 0, r.stderr
    stats = json.loads(r.stdout.strip().splitlines()[-1])
    assert stats["hit"] == 5 and stats["miss"] == 15, stats


def test_session_board_一次性进程打开周期写_watch循环不开(cache_env, monkeypatch, capsys):
    import session_board as sb
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", "--toast=status"])   # 只读的轻路径
    sb.main()
    assert ss.SCAN_CACHE_FLUSH_EVERY_S == 2.0, "一次性进程要打开周期写"

    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", "--watch", "--toast=status"])
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    sb.main()
    assert ss.SCAN_CACHE_FLUSH_EVERY_S == 0.0, "进 watch 循环的长寿进程不该周期写"
    capsys.readouterr()


def test_残留的缓存tmp_超过10分钟的在load时删掉_别的文件不碰(cache_env):
    path = _write(cache_env, _user("第一句问题"))
    cache = ss.scan_cache_file()
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    old_tmp, fresh_tmp = cache + ".tmp.99999", cache + ".tmp.99998"
    other_tmp = os.path.join(os.path.dirname(cache), "usage-est-x.json.tmp.99997")
    for f in (old_tmp, fresh_tmp, other_tmp):
        Path(f).write_text("{}", encoding="utf-8")
    stale = time.time() - 1200
    os.utime(old_tmp, (stale, stale))
    os.utime(other_tmp, (stale, stale))

    ss.scan_session(path, cache=True)      # 第一次 load 缓存表

    assert not os.path.exists(old_tmp), "20 分钟前的扫描缓存 tmp 是死进程留下的，该删"
    assert os.path.exists(fresh_tmp), "刚写的 tmp 可能还有进程在用，不许删"
    assert os.path.exists(other_tmp), "同目录别的缓存的 tmp 不归这里管"
