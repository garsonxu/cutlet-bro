"""「等授权」信号链的回归守卫 —— 从 hook 落标记，到看板把它提升成 AWAIT_PERM。

## 为什么这套必须有测试，而且必须跑子进程

这条链是**唯一**能把「卡在权限等你点 Yes」跟「正在跑工具」分开的东西：两者 transcript
末条完全一样（权限 prompt 不产生新行）。链断了没有任何症状 —— 会话安静地显示成绿色 RUN，
人以为不用管。2026-09-06 用户就是这么被误导的：屏幕上明明摆着 `Allow write to …? 1 Yes / 2 No`，
看板那一行是绿点。

**为什么不 in-process 调函数**：`PERM_FLAG_DIR` 是模块级常量（`expanduser` 在 import 时求值），
in-process monkeypatch `HOME` 改不动它，那样写出来的用例是假的 —— 它会写进**真实** HOME，
既污染开发机、又让断言永远绿。跑子进程 + `env={"HOME": tmp}` 才真的隔离：子进程里 import
发生在 env 生效之后，`expanduser` 读的是新 HOME（已实测），且 session_state 模块级没有任何
makedirs / IO。这跟 `test_no_bill_verdict.py` 那条「只重定向 `_USAGE_CACHE` 一个点」是同一类纪律。
"""
import json
import os
import subprocess
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "session_toast_hook.py")
sys.path.insert(0, HERE)


@pytest.fixture()
def home(tmp_path):
    """一次性 HOME。顺手把 toast 关掉。

    关 toast 不是洁癖：CI 的 ubuntu 没有 `/mnt/c`，`_fire_toast` 立刻 FileNotFoundError
    被吞掉、无所谓；但 **WSL2 的贡献者本地跑这套用例会真的弹 Windows toast**，
    还可能吃到 `subprocess.run(timeout=10)`。
    """
    cfg = tmp_path / ".config" / "session-board"
    cfg.mkdir(parents=True)
    (cfg / "config.json").write_text(
        json.dumps({"stop": False, "notification": False}), encoding="utf-8")
    return tmp_path


def _fire(home, payload: dict) -> None:
    """把一条 hook 事件喂给真脚本（子进程，HOME 隔离）。"""
    r = subprocess.run(
        [sys.executable, HOOK],
        input=json.dumps(payload),
        text=True,                     # 漏了它就是 str vs bytes 的 TypeError
        capture_output=True,
        # HOME 与 CLAUDE_CONFIG_DIR 要一起钉：后者认得上就【优先于】HOME，
        # 只改 HOME 的话，开发机上设了它的环境会让子进程读回真实 transcript 树。
        env={**os.environ, "HOME": str(home),
             "CLAUDE_CONFIG_DIR": str(home / ".claude")},
        timeout=30,
    )
    assert r.returncode == 0, f"hook 非零退出 {r.returncode}: {r.stderr[:400]}"


def _flag(home, sid: str):
    return home / ".config" / "session-board" / "await-perm" / f"{sid}.json"


def _notify(sid: str, ntype=...) -> dict:
    d = {"hook_event_name": "Notification", "session_id": sid,
         "cwd": "/w/repo", "message": "m"}
    if ntype is not ...:
        d["notification_type"] = ntype
    return d


# ——————————————————————————————— hook 侧：谁有资格落标记 ———————————————————————————————

def test_权限提示才落标记(home):
    _fire(home, _notify("sid-perm", "permission_prompt"))
    assert _flag(home, "sid-perm").exists(), \
        "permission_prompt 没落标记 —— 整条「等授权」信号链是哑的"


def test_闲置提醒不许落标记(home):
    """这条是本次改动的**主要目的**，别当成边角。

    `idle_prompt` 是「你 60 秒没回话」就发一次的通知。若它也落标记，你回话之后 Claude
    正常跑工具的那段会被染成紫色「等授权」，最长骗 15 分钟 —— 比它要修的假绿更坏：
    AWAIT_PERM 排序第 2，会把一行谎话顶到最前面。
    """
    _fire(home, _notify("sid-idle", "idle_prompt"))
    assert not _flag(home, "sid-idle").exists(), \
        "idle_prompt 落了标记 —— 晾 60 秒就会假紫"


def test_类型字段缺失时不许落标记(home):
    """注册侧那个 `matcher: permission_prompt` **挡不住这一支**。

    CLI 的实现是：`notification_type` 为 undefined 时**整个 matcher 过滤被跳过、
    所有 hook 都跑**。老版本 CLI 不带这个字段，于是 Python 这层是唯一的守卫。
    口径 fail-closed：宁可退回漏报（绿），也别造误报（紫）。
    """
    _fire(home, _notify("sid-old"))          # 完全不带 notification_type
    assert not _flag(home, "sid-old").exists(), \
        "缺 notification_type 时落了标记 —— 老版本 CLI 上会全面假紫"


@pytest.mark.parametrize("ntype", ["agent_completed", "auth_success", ""])
def test_其余通知类型一律不落(home, ntype):
    _fire(home, _notify(f"sid-{ntype or 'empty'}", ntype))
    assert not _flag(home, f"sid-{ntype or 'empty'}").exists()


def test_Stop清掉标记(home):
    _fire(home, _notify("sid-clear", "permission_prompt"))
    assert _flag(home, "sid-clear").exists()
    _fire(home, {"hook_event_name": "Stop", "session_id": "sid-clear", "cwd": "/w/repo"})
    assert not _flag(home, "sid-clear").exists(), "Stop 没清标记"


# ——————————————————————————— 看板侧：标记什么时候才算数 ———————————————————————————
#
# 这几条 in-process 跑：只调 `await_perm_ts()` 并直接给它 PERM_FLAG_DIR 下的路径，
# 通过 monkeypatch 模块常量隔离（不牵扯 hook 子进程，也就不受模块级 expanduser 的限制）。

@pytest.fixture()
def perm_dir(tmp_path, monkeypatch):
    import session_state as st
    d = tmp_path / "await-perm"
    d.mkdir()
    monkeypatch.setattr(st, "PERM_FLAG_DIR", str(d))
    return d


def _put(perm_dir, sid: str, ts) -> None:
    (perm_dir / f"{sid}.json").write_text(
        json.dumps({"session_id": sid, "ts": ts}), encoding="utf-8")


def test_新鲜标记交出落标时刻(perm_dir):
    import time

    import session_state as st
    now = time.time()
    _put(perm_dir, "a", now)
    assert st.await_perm_ts("a") == pytest.approx(now)
    assert st.await_perm_fresh("a") is True


def test_过期标记返回None并顺手删掉(perm_dir):
    import time

    import session_state as st
    _put(perm_dir, "b", time.time() - st.PERM_FLAG_TTL - 1)
    assert st.await_perm_ts("b") is None
    assert not (perm_dir / "b.json").exists(), \
        "过期标记没被清掉 —— 只加不删会让它永远堆在目录里"


@pytest.mark.parametrize("bad", [None, "1757000000", True, {"nested": 1}])
def test_ts坏掉时fail_closed(perm_dir, bad):
    """坏值一律不提升，不是「当成 0」也不是「当成现在」。

    当成 0 → 恒小于 mtime → 永不提升（漏报，可接受但不如明说）；
    当成现在 → 恒大于 mtime → **永远紫**。fail-closed 把两者都变成确定的漏报。
    """
    import session_state as st
    _put(perm_dir, "c", bad)
    assert st.await_perm_ts("c") is None


def test_没有标记时返回None(perm_dir):
    import session_state as st
    assert st.await_perm_ts("nope") is None


def _sess(sid: str, *, state, mtime, pid=4242):
    """造一个够 `_reclassify_with_proc` 用的 SessionInfo。

    ⚠️ **必填字段全列出来、不要用 `**{}` 之类的偷懒写法**：`SessionInfo` 的形状改过好几次
    （`custom_title_full` → `custom_title_windowed`/`ai_title_windowed`），每次都把
    `session_board.py` 里的构造点撞崩过，而崩在第一条断言之前 = 整组测试静默不跑。
    列全了才会在下次改形状时当场 TypeError。
    """
    import session_state as st
    s = st.SessionInfo(
        session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
        ai_title="", ai_title_windowed=False, cwd="/w/repo", git_branch="main",
        last_ts="", mtime=mtime, state=state, project_dir="-w-repo",
    )
    s.pid = pid
    return s


def test_等待授权时看板必须提升成AWAIT_PERM(perm_dir):
    """跑**真的** `_reclassify_with_proc`，不是自己重演一遍比较式。

    自己写 `assert marker >= mtime` 那种是惰性断言：把 session_board 里的判据整个删掉，
    它照样绿。（本会话已经写出过一次惰性断言，不再重犯。）
    """
    import time

    import eeg
    import session_state as st
    now = time.time()
    _put(perm_dir, "e", now)
    # 权限 prompt 不产生 transcript 行 → 最后一条消息停在落标记之前
    s = _sess("e", state=st.RUN, mtime=now - 5)
    eeg._reclassify_with_proc([s])
    assert s.state == st.AWAIT_PERM, \
        "卡在权限等你点 Yes，看板却没标「等授权」—— 那就是显示成绿色 RUN 的原 bug"


def test_批准之后不许继续紫(perm_dir):
    """`tool_result` 一落盘，mtime 越过标记 → 不再提升。

    少了这条比较，标记会一路把会话染紫到本轮 Stop 或 15 分钟 TTL —— 一个跑五分钟的
    turn 就紫五分钟，而 AWAIT_PERM 排序第 2，会把一行谎话顶到最前面。
    """
    import time

    import eeg
    import session_state as st
    now = time.time()
    _put(perm_dir, "f", now)
    s = _sess("f", state=st.RUN, mtime=now + 5)   # 你点过 Yes，工具已经返回
    eeg._reclassify_with_proc([s])
    assert s.state == st.RUN, \
        "批准后仍标「等授权」—— 整个工具执行期间都在说谎"


def test_没有标记时不动状态(perm_dir):
    import time

    import eeg
    import session_state as st
    s = _sess("g", state=st.RUN, mtime=time.time())
    eeg._reclassify_with_proc([s])
    assert s.state == st.RUN


# ══════════ 第二个信号源：权限交互被 AbortError 打断（0.7.29）══════════
#
# hook 标记那条链（上面整套）救不了这一类：AbortError 命中后 CLI **立刻写一条
# `is_error` 的 `tool_result`**，末条变成 `user + tool_result` ⇒ 判 RUN；
# 而 `await_perm_ts()` 要求 `marker_ts >= s.mtime`，那条假 tool_result 把 mtime
# 推过了标记 ⇒ 提升被拒。**两个机制互相抵消**，屏幕上的框还活着、还能答。
#
# 所以判据改成直接读末条。它**依赖 CLI 的英文文案**，脆性方向写在
# `_is_perm_abort` 的 docstring 里：CLI 改文案 ⇒ 退回今天的行为，不造误报。
#
# 下面四条「长得像但不是」全部取自真实语料（本机 127 文件）：真 abort 34 条、
# 用户点 No 48 条、hook 拒绝、Bash traceback 各若干。**少一个条件就会多收它们**，
# 而多收的代价是造假紫 —— 那些会话 CLI 都会继续跑。

_ABORT = ("Tool permission request failed: AbortError: Tool permission stream "
          "closed before response received")
_USER_NO = ("The user doesn't want to proceed with this tool use. The tool use was "
            "rejected (eg. if it was a file edit, the new_string was not written).")
_HOOK_DENY = ("Permission for this action was denied by the Claude Code auto mode "
              "classifier. Reason: [Self Modification] The command edits settings.")
_BASH_TB = ("Exit code 1\nTraceback (most recent call last):\n  File \"<stdin>\", line 4\n"
            "  那条 AbortError 是我 grep 语料时自己打印出来的\n")

_PSID = "77777777-8888-9999-aaaa-bbbbbbbbbbbb"


def _jsonl(tmp_path, *records) -> str:
    d = tmp_path / "-w-repo"
    d.mkdir(exist_ok=True)
    p = d / f"{_PSID}.jsonl"
    p.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records),
                 encoding="utf-8")
    return str(p)


def _now_iso(offset_sec: int = 0) -> str:
    """**时间戳必须是「刚刚」**：判据只提升 RUN（新鲜那一档），写死的旧时间会让
    `_classify` 先判成 STALLED，整批用例断在一个跟判据无关的地方。"""
    import datetime as _dt
    t = _dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(seconds=offset_sec)
    return t.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _user_text(text: str, offset: int = -10) -> dict:
    return {"type": "user", "timestamp": _now_iso(offset),
            "message": {"role": "user", "content": text}}


def _tool_result(body: str, *, is_error: bool = True) -> dict:
    """末条 = user + tool_result。这是「在跑」和「被打断」共用的形状。"""
    return {"type": "user", "timestamp": _now_iso(-5),
            "message": {"role": "user", "content": [
                {"type": "tool_result", "is_error": is_error, "content": body}]}}


def _state(tmp_path, *records, cache=False):
    import session_state as st
    s = st.scan_session(_jsonl(tmp_path, *records), cache=cache)
    assert s is not None
    return s


def test_权限被AbortError打断时判等授权(tmp_path):
    import session_state as st
    s = _state(tmp_path, _user_text("跑一下"), _tool_result(_ABORT))
    assert s.state == st.AWAIT_PERM, (
        "屏幕上那个框还活着、还能答，看板却显示绿色在跑 —— 这就是那个 bug")
    assert s.awaiting_user is True, "`--explain` 会因此说「没人在等你」，而这行正紫着"


@pytest.mark.parametrize("name,body,is_error", [
    ("用户点No", _USER_NO, True),
    ("§11hook拒绝", _HOOK_DENY, True),
    ("Bash里打印出AbortError", _BASH_TB, True),
    # 维护者 grep 语料时那句原文会**原样出现在 Bash 的 stdout 里**，两个短语都齐。
    # 只判「文本里有这两句」会连它一起收 —— 块级 `is_error` 才是分水岭。
    ("正常输出里含那两句", f"$ grep …\n  content: {_ABORT}\n", False),
])
def test_长得像但不是的一律不许变紫(tmp_path, name, body, is_error):
    """三个条件**各自独立必要**。这批全部命中就是造假紫 —— 它们 CLI 都会继续跑。"""
    import session_state as st
    s = _state(tmp_path, _user_text("跑一下"), _tool_result(body, is_error=is_error))
    assert s.state != st.AWAIT_PERM, f"{name} 被误判成等授权了"
    assert s.state == st.RUN


def test_回答之后自清(tmp_path):
    """用户一回答，新记录落盘、mtime 前进 ⇒ 回常规判定，不需要额外的退出条件。"""
    import session_state as st
    s = _state(tmp_path, _user_text("跑一下"), _tool_result(_ABORT),
               {"type": "assistant", "timestamp": _now_iso(-1),
                "message": {"role": "assistant", "content": [{"type": "text"}]}})
    assert s.state == st.TAKEOVER


def test_判据要能穿过缓存替身(tmp_path):
    """**PR2 × PR3 的接缝。**

    判据要 tool_result 正文，而正文**不进缓存** —— 所以结论是写缓存时算好存下的
    （`perm_abort` 布尔）。第二拍走命中路径，拿不到正文；它要是判不出来，
    症状就是「第一拍紫、第二拍绿」这种诡异闪烁，而两拍单看都"合理"。
    """
    import session_state as st
    path = _jsonl(tmp_path, _user_text("跑一下"), _tool_result(_ABORT))
    cold = st.scan_session(path, cache=True)
    hot = st.scan_session(path, cache=True)
    assert st.scan_cache_stats()["hit"] > 0, "第二拍没走命中路径，这条用例什么都没验"
    assert cold.state == st.AWAIT_PERM
    assert hot.state == st.AWAIT_PERM, "命中缓存后判不出来了 —— perm_abort 没被存下或没被读"


# 【0.65.0删「进程没了之后不许永远停在紫色」那条用例】它断言的是 `eeg._reclassify_with_proc`
# 把「进程没了 + 一个月没动」的 AWAIT_PERM 打上 `s.cold`，好让它折叠沉底；「冷」标记整个删除，
# 折叠由扩展侧的「久未动」段（`foldInactiveDays`）接管，后端不再有可断言的 `cold`。


# ══════════ 压缩完不是「在跑」（0.7.29）══════════

def test_压缩完不该显示成在跑(tmp_path):
    """`/compact` 落的最后一条带 role 的记录是 `user` + 纯文本
    `<local-command-stdout>Compacted …</local-command-stdout>` ——
    **和你手打一句话在盘上逐字节同形**，于是判 PENDING，进程还活着时再被提成 RUN。

    实测本机 74 次 `/compact`：压缩完到下一次开口中位 1.7 分钟，
    **26% 超过 10 分钟**（那批还会从绿翻成橙色「疑似中断」，第二句谎）。
    """
    import time

    import eeg
    import session_state as st
    s = _state(tmp_path, _user_text("上一句"),
               _user_text("<local-command-stdout>Compacted </local-command-stdout>"))
    assert s.state == st.TAKEOVER, "压缩完在等你开口，不是在跑"

    # 真正把它染绿的是这一步（PENDING + 进程活着 → RUN）。判成 TAKEOVER 之后它不再命中。
    s.pid, s.mtime = 4242, time.time()
    eeg._reclassify_with_proc([s])
    assert s.state == st.TAKEOVER
    assert s.state != st.RUN


def test_真发话照旧判待应答(tmp_path):
    """反向对照：判据不能宽到把**真的**用户提问也吞掉 —— 那会把「你发话了、agent
    在 thinking」整类误判成「等你开口」，正好是反着的谎。"""
    import session_state as st
    s = _state(tmp_path, _user_text("上一句"), _user_text("帮我看下部署链为什么断了"))
    assert s.state == st.PENDING


def test_压缩标记也要能穿过缓存替身(tmp_path):
    """同 `perm_abort`：替身把裸 str 正文丢成空串，判据必须提前算好存在顶层。
    不存的话命中那一拍会退回读正文 ⇒ 空串 ⇒ 恒判 False ⇒ **第二拍又绿回去**。"""
    import session_state as st
    path = _jsonl(tmp_path, _user_text("上一句"),
                  _user_text("<local-command-stdout>Compacted </local-command-stdout>"))
    cold = st.scan_session(path, cache=True)
    hot = st.scan_session(path, cache=True)
    assert st.scan_cache_stats()["hit"] > 0
    assert cold.state == st.TAKEOVER
    assert hot.state == st.TAKEOVER, "命中缓存后又绿回去了 —— local_echo 没被存下或没被读"


# ══════════ 有框开着的那一行与「等授权」同档（0.7.30 → 0.9.0）══════════

def test_提问框与等授权同档_排在运行之前(tmp_path):
    """0.7.30 起提问框只在接管档（第 6）里排第一，于是排在所有绿色「运行」之后。
    0.9.0 起它与等授权同色同义（官方扩展的 waiting，优先级高于 running），就该同档。

    不给它单开状态是有意的：新增状态要连带动 CONTRACT、cc-display 固件的状态表、
    语音播报口径和四份状态表副本 —— 这里要的只是「它排在哪一档」。
    """
    import session_state as st

    def row(sid, state, mtime, asking=False):
        s = st.SessionInfo(
            session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
            ai_title="", ai_title_windowed=False, cwd="", git_branch="",
            last_ts="", mtime=mtime, state=state, project_dir="-w-repo")
        s.awaiting_user = asking
        return s

    # 刻意让「有框的」时间最旧 —— 只按 mtime 排的话它会垫底
    rows = [row("接管", st.TAKEOVER, 600),
            row("运行", st.RUN, 500),
            row("待答", st.PENDING, 400),
            row("无响应", st.THINKING_STALL, 300),
            row("有框", st.TAKEOVER, 100, asking=True)]
    st.sort_sessions(rows, "state")
    assert [r.session_id for r in rows] == ["无响应", "有框", "待答", "运行", "接管"], (
        "提问框没排进等授权那一档 —— 它在等你答，却排在绿色运行后面")

    # 档内按最近活动排：**较新的等授权排在较旧的提问框之前**。旧规则在档内让提问框优先，
    # 留着它的话这一条会红（提问框一律插到等授权前面）。
    rows = [row("有框·旧", st.TAKEOVER, 100, asking=True), row("等授权·新", st.AWAIT_PERM, 200)]
    st.sort_sessions(rows, "state")
    assert [r.session_id for r in rows] == ["等授权·新", "有框·旧"], \
        "档内还在让提问框插队 —— 0.9.0 起两者同档、按时间排"
    # 档位跟着等授权那一档走，不是另写一个数字：两者必须恒等，普通接管则不等
    perm_tier = st.sort_tier(row("p", st.AWAIT_PERM, 1))
    assert st.sort_tier(row("x", st.TAKEOVER, 1, asking=True)) == perm_tier
    assert st.sort_tier(row("y", st.TAKEOVER, 1)) != perm_tier

    # --sort mtime 不受影响（那一档的规矩是「按时间」，别在这儿夹带）
    rows = [row("a", st.TAKEOVER, 100, asking=True), row("b", st.RUN, 300)]
    st.sort_sessions(rows, "mtime")
    assert [r.session_id for r in rows] == ["b", "a"]
