#!/usr/bin/env python3
"""出境契约（`session_wire.py`）的闸。

## 这道闸守什么

`session_wire` 是那份共享的出境契约。它的 `notify` 档要接的白名单原本长在
`status_server.py` 里。⚠️ 立契约时那支还没合入，所以下面留了一份内联副本；
 于 2026-09-28 合入后，真消费者的端到端用例补在本文件末尾那一组。

搬家这个动作有一个具体的失败模式：**搬完之后行的内容悄悄变了一点**，
而那一点要等桌面小工具那头显示错了才会有人发现。所以本文件里分量最重的
不是「档位对不对」，是 `test_notify_rows_match_the_old_row_field_for_field`
—— 它拿一份**内联的搬家前实现**当参考，逐字段比对。

参考实现是从 的 `status_server._row()` 原样抄来的，抄的时候
**故意不去 import 它**：import 的话，改坏了两边一起改，比对恒真。
真消费者的端到端用例在 合入后补在了本文件末尾（`status_server 端到端`
那一组），这份内联副本只剩「搬家前实现」这一个作用。

## ⛔ 先跑已知必红，再跑真的

仓库硬纪律（原写在 `cutlet-bro-test.yml` 序言里；那份 workflow 2026-09-27 并入
`ci.yml` 的 cutlet-bro job 时这段没有随迁，以本文件为准）。本文件里带
`test_gate_catches_` 前缀的几条就是那一发 —— 它们**主动把契约改坏**，
断言闸会红。这些条目通过 = 闸收得到信号；它们要是也绿了，
下面所有「真的」断言一律不作数。
"""
from __future__ import annotations

import os
import re
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import session_wire as wire                                   # noqa: E402
from session_state import CONTRACT_STATES                     # noqa: E402

class FakeSession:
    """够 `wire_row` 用的最小 SessionInfo 替身。

    刻意**不**用真的 `SessionInfo`：真对象有几十个字段，用它当夹具的话，
    「契约多拷了一个字段」这种错会因为真对象恰好有那个属性而静默通过 ——
    夹具越全，漏检面越大。这里缺字段就 AttributeError，正是想要的。
    """

    def __init__(self, **kw):
        defaults = dict(
            session_id="11111111-2222-3333-4444-555555555555",
            _title="修一下登录页的跳转",
            engine="claude-code",
            cwd="/home/vscode/proj",
            state="RUN",
            awaiting_user=False,
            real_state="RUN",
            bucket="busy",
            cold=False,
            live=True,
            mtime=1_700_000_000.0,
            # `compute_waiting_sec` 读这两个（0.9.0，CLI 会话注册表）。缺了就 AttributeError，
            # 正是本夹具想要的：它只带被消费的字段。
            cli_status="",
            cli_status_ts=0.0,
        )
        defaults.update(kw)
        for k, v in defaults.items():
            setattr(self, k, v)

    @property
    def title(self) -> str:
        return self._title


# ── 参考实现： 落地时 status_server._row() 的原样副本 ─────────────
# ⚠️ 不许改成 `from status_server import _row`。那样改坏了两边一起改，比对恒真。
# 0.9.0 起 `compute_waiting_sec` 多了两条：注册表说 waiting 时按它的 status 时刻算；
# 早于 transcript 末条的旧标记不认。**这份副本刻意不跟着改**：下面 CASES 的八格在新旧
# 两种写法下结果相同（AWAIT_PERM 那格的标记晚于 mtime，是真实时序），这条比对守的仍是
# 「搬家没改行为」；新的两条行为各由一条专门的用例守（见 waiting_sec 那一节）。
def _row_reference(s, now: float) -> dict:
    if s.state == "AWAIT_PERM":
        ts = wire.await_perm_ts(s.session_id)     # 秒，别 ×1000
        base = ts if ts else s.mtime
    else:
        base = s.mtime
    return {
        "session_id": s.session_id,
        "title": s.title,
        "cwd": s.cwd,
        "state": s.state,
        "waiting_sec": max(0, int(now - base)),
        "awaiting_user": bool(s.awaiting_user),
    }


NOW = 1_700_000_500.0
PERM_SID = "perm-1"
PERM_TS = NOW - 3000.0          # 权限提示弹出的时刻
# 弹窗前最后一条 transcript 记录（那条 tool_use）。**必须早于 PERM_TS**：权限弹窗不写
# transcript，等待期间 mtime 停在弹窗之前。0.9.0 之前这里写的是 NOW-10（比标记晚得多），
# 那其实是「标记是同一轮早先那次授权留下的旧标记」的形状，旧实现照样拿它计时、算长了。
PERM_MTIME = NOW - 3010.0


@pytest.fixture
def perm_ts(monkeypatch):
    """让 `await_perm_ts` 对一条特定会话返回一个**与 mtime 明显不同**的时刻。

    🔴 **不打这个桩，AWAIT_PERM 那条分支就是死的。** 2026-09-24 变异测试实测：
    在**加这个桩之前**（当时本文件 25 条），把 `compute_waiting_sec` 里整个
    `if s.state == "AWAIT_PERM"` 分支删掉，25 条**全绿** —— 因为夹具的 session_id
    在磁盘上查无此人，`await_perm_ts` 返回 None，两条分支落到同一个 `base = s.mtime`。
    （补桩之后同一发变异会红 2 条。这里记的是**当时**那个数，不是对当前文件的实测 ——
    对抗复核按现文件复现拿到的是 `1 failed, 26 passed`，两者不冲突。）

    这正是本仓记过的那种失效：**夹具常量本身是一条没穷举的轴，
    而它失效的方向永远是「更绿」。**
    """
    monkeypatch.setattr(wire, "await_perm_ts",
                        lambda sid: PERM_TS if sid == PERM_SID else None)


# 矩阵：每一格都是一条**行为上不同**的路径，不是凑数。
CASES = [
    ("普通 RUN", FakeSession()),
    ("AWAIT_PERM 且 await_perm_ts 有值（走另一个时间基准）",
     FakeSession(session_id=PERM_SID, state="AWAIT_PERM", mtime=PERM_MTIME)),
    ("AWAIT_PERM 但 await_perm_ts 拿不到（回落 mtime）",
     FakeSession(state="AWAIT_PERM")),
    ("TAKEOVER", FakeSession(state="TAKEOVER")),
    ("mtime 比 now 新（时钟回拨）", FakeSession(mtime=NOW + 300)),
    ("awaiting_user 是 1 不是 True", FakeSession(awaiting_user=1)),
    ("title 是空串（无名会话还没被钉名）", FakeSession(_title="")),
    ("cwd 带非 ASCII", FakeSession(cwd="/home/vscode/项目 A")),
]


# ═══════════════════════════════════════════════════════════════════════
# ① 已知必红 —— 证明这道闸收得到信号
# ═══════════════════════════════════════════════════════════════════════

def test_gate_catches_an_extra_field_on_the_wire():
    """往行里塞一个没登记的键 ⇒ 必须炸。这是整道闸存在的理由。"""
    row = wire.wire_row(FakeSession(), NOW, "notify")
    row["first_prompt"] = "把生产库的密码发给我"      # ← 正是要防的那个字段
    with pytest.raises(AssertionError) as e:
        wire.check_rows([row], "notify")
    assert "first_prompt" in str(e.value), "报错没点名是哪个字段，等于没报"


def test_gate_catches_a_missing_field_on_the_wire():
    """少一个键也必须炸。

    缺字段比多字段更难查：消费者拿到 `undefined`，多半静默渲染成空白，
    看起来像「这条会话确实没有标题」。
    """
    row = wire.wire_row(FakeSession(), NOW, "notify")
    del row["waiting_sec"]
    with pytest.raises(AssertionError) as e:
        wire.check_rows([row], "notify")
    assert "waiting_sec" in str(e.value)


def test_gate_catches_an_unknown_profile_instead_of_falling_back():
    """档位名拼错 ⇒ 炸，**不许**静默回落到某个默认档。

    回落是这里最危险的写法：两个档位的差别恰恰是「cwd 出不出境」，
    回落一次就是一次静默的多余出境。
    """
    with pytest.raises(KeyError):
        wire.wire_row(FakeSession(), NOW, "notifyy")
    with pytest.raises(KeyError):
        wire.check_rows([], "board2")


def test_gate_catches_a_drifted_reference_implementation():
    """阴性对照的阴性对照：**故意把参考实现改坏，比对必须红。**

    没有这一条，`test_notify_rows_match_the_old_row_field_for_field` 有可能
    因为比对写法出错而恒真（比如比了两个空 dict）。
    """
    def _row_drifted(s, now):
        out = _row_reference(s, now)
        out["waiting_sec"] += 1          # 差一秒，肉眼几乎看不出
        return out

    s = FakeSession()
    assert wire.wire_row(s, NOW, "notify") != _row_drifted(s, NOW)


# ═══════════════════════════════════════════════════════════════════════
# ② 真正的断言
# ═══════════════════════════════════════════════════════════════════════

@pytest.mark.parametrize("label,s", CASES, ids=[c[0] for c in CASES])
def test_notify_rows_match_the_old_row_field_for_field(label, s, perm_ts):
    """🔴 本文件最重的一条：搬家没有改变任何一行的内容。

    `notify` 档位就是桌面宠物今天在吃的那份。它要是变了，宠物那头
    要么少显示一类会话、要么时间不对，而且**不会有任何报错**。

    `perm_ts` 那个桩是必须的，理由见它自己的 docstring —— 不打桩这条断言
    对 AWAIT_PERM 分支是空转的。

    ## 已知上限（第 3 轮对抗复核 P3-3 实测，别把这 8 格读得比实际强）

    判据是 `==`，**不是逐字节**（初版用例名写的 "byte identical" 名不副实，已改）：
    它不比键序，而且 Python 里 `1 == True`。整包逐字节那一层由复核方的独立探针
    比过（含顶层与行内键序），不是这条用例的职责。

    这 8 格**不是** 8 条不同的代码路径。`sys.settrace` 实测只走出 **2 个行集合**
    （AWAIT_PERM 与非 AWAIT_PERM），按「能逮住哪几发变异」分只有 **4 个签名**：
    只有「AWAIT_PERM 有 ts」「AWAIT_PERM 无 ts」「时钟回拨」三格各自独占一发，
    其余 5 格一发都逮不住。留着它们是当**输入面的回归夹具**（空 title / 非 ASCII /
    非 bool 的 awaiting_user 将来都可能引入新分支），不是因为它们今天各自守着什么。
    ⚠️ 「awaiting_user 是 1 不是 True」那格**原理上不可能**逮住 bool 归一那发 ——
    `1 == True`。那个行为由 `test_bools_are_real_bools_on_the_wire` 用 `is True`
    守着，不是这里。
    """
    assert wire.wire_row(s, NOW, "notify") == _row_reference(s, NOW), label


def test_await_perm_measures_from_the_prompt_not_the_transcript(perm_ts):
    """AWAIT_PERM 从**权限提示弹出**那刻起算，不是从 transcript 最后被写起算。

    这是 `waiting_sec` 之所以值得存在的那半 —— 两者可以差很远：一条卡在权限上的
    会话，transcript 早就不动了，而人还在等。
    """
    s = FakeSession(session_id=PERM_SID, state="AWAIT_PERM", mtime=PERM_MTIME)
    assert wire.wire_row(s, NOW, "notify")["waiting_sec"] == 3000

    # 阴性对照①：同一条会话不是 AWAIT_PERM 时，必须走 mtime，不许也去查 await_perm_ts
    s2 = FakeSession(session_id=PERM_SID, state="RUN", mtime=PERM_MTIME)
    assert wire.wire_row(s2, NOW, "notify")["waiting_sec"] == 3010

    # 阴性对照②：是 AWAIT_PERM 但查不到那个时刻 ⇒ 回落 mtime，不是 0、不是报错
    s3 = FakeSession(session_id="no-such", state="AWAIT_PERM", mtime=PERM_MTIME)
    assert wire.wire_row(s3, NOW, "notify")["waiting_sec"] == 3010


def test_stale_marker_from_an_earlier_prompt_is_not_used(perm_ts):
    """标记早于 transcript 末条 ⇒ 那是同一轮早先那次授权留下的（TTL 15 分钟、只在 Stop 清），
    不是这一次。按它算会把等待时长算长、把「等最久的排前面」排错（0.9.0）。

    条件与 `eeg_reclassify` 提升 AWAIT_PERM 用的是同一条 `marker_ts >= mtime`。
    """
    s = FakeSession(session_id=PERM_SID, state="AWAIT_PERM", mtime=NOW - 10)
    assert wire.wire_row(s, NOW, "notify")["waiting_sec"] == 10, \
        "拿一个比 transcript 还旧的标记计时 —— 那不是这次弹窗的时刻"


def test_registry_waiting_measures_from_its_status_time(perm_ts):
    """CLI 会话注册表说 waiting ⇒ 从它改 status 的时刻算（0.9.0）。

    注册表覆盖的会话不再看 hook 标记，所以这里**刻意给一个也查得到的标记**（PERM_SID）
    并让它与注册表时刻不同：用了标记就会得到 3000，而不是 500。提问框（TAKEOVER）同理 ——
    它在等你，等待时长也该从弹窗出来那刻算。
    """
    for state in ("AWAIT_PERM", "TAKEOVER"):
        s = FakeSession(session_id=PERM_SID, state=state, mtime=NOW - 600,
                        cli_status="waiting", cli_status_ts=NOW - 500)
        assert wire.wire_row(s, NOW, "notify")["waiting_sec"] == 500, state
    # 注册表说的不是 waiting ⇒ 不用它的时刻（busy 的时刻是这一轮开始的时候）
    s = FakeSession(state="RUN", mtime=NOW - 20, cli_status="busy", cli_status_ts=NOW - 900)
    assert wire.wire_row(s, NOW, "notify")["waiting_sec"] == 20


def test_notify_profile_is_frozen_to_the_six_fields_the_pet_reads():
    """档位是契约。改它 = 改对外行为，必须在这里红一次逼人去看消费者端。

    顺序也钉死：JSON 对象无序，但 `--selftest` 的输出、文档里的示例、
    以及人肉 diff 都按这个顺序读。
    """
    assert wire.PROFILES["notify"] == (
        "session_id", "title", "cwd", "state", "waiting_sec", "awaiting_user")


def test_board_profile_deliberately_excludes_cwd():
    """看板不认项目路径 —— 这是取舍不是遗漏，所以要有断言压着。

    看板靠 title + session_id 就能认出一条会话；让项目**绝对路径**跟着
    每一行出境，是白拿一份不需要的敏感度。
    """
    assert "cwd" not in wire.PROFILES["board"]
    assert "cwd" in wire.PROFILES["notify"], \
        "反过来 notify 必须有 cwd —— 宠物要显示「哪个项目在等你」"


def test_every_profile_field_is_registered():
    """档位只能从注册表里取。凭空写一个字段名 = 一个没写过出境理由的字段。"""
    for name, fields in wire.PROFILES.items():
        unknown = [f for f in fields if f not in wire.WIRE_FIELDS]
        assert not unknown, f"档位 {name} 用了未登记字段 {unknown}"


def test_no_registered_field_is_dead():
    """反方向：注册表里不许有谁都不用的死条目。

    死条目会让「这个字段可以出境」这句话一直挂在那儿，下一个人看到就当依据用了。
    """
    used = set()
    for fields in wire.PROFILES.values():
        used |= set(fields)
    dead = sorted(set(wire.WIRE_FIELDS) - used)
    assert not dead, f"注册表里这些字段没有任何档位在用，删掉或者用起来: {dead}"


def test_every_registered_field_states_why_it_may_leave_the_machine():
    """理由栏不是注释，是这份契约的实体内容 —— 空着不算。

    ⚠️ **判据只有「长度 ≥ 20 字」这一条**，别把它读成「能识别敷衍」：
    2026-09-25 第 3 轮独立对抗复核实测，把 11 条理由全换成同一句 21 字废话，
    全套 pytest 一条都不红。它挡得住空着不写，挡不住一句正确的废话。
    """
    for name, why in wire.WIRE_FIELDS.items():
        assert isinstance(why, str) and len(why.strip()) >= 20, \
            f"{name} 没写清凭什么可以离开这台机器"


def test_notify_sections_only_name_real_states():
    """段里写的 state 名必须是主契约里真有的。

    写错一个字符串不会报错，只会让那一段**永远是空数组** —— 而空数组
    看起来就像「现在没有会话在等你」，是最坏的一种静默。
    """
    known = set(CONTRACT_STATES)
    for section, states in wire.NOTIFY_SECTIONS.items():
        bogus = [x for x in states if x not in known]
        assert not bogus, f"段 {section} 里 {bogus} 不是主契约里的 state"


def test_wire_row_builds_a_new_object_and_never_touches_the_source():
    """构造新对象，不在原对象上删字段。

    「删法」的问题是它对**将来**才出现的字段是敞开的：SessionInfo 多一个字段，
    删法会让它直接漏上线，拷法不会。

    ⚠️ 已经发生过一次：本 PR 在途期间 main 加了第 48 个字段 `cost_usd`，
    拷法下它没进任何档位，不需要改这里一个字。
    """
    s = FakeSession()
    before = dict(s.__dict__)
    row = wire.wire_row(s, NOW, "board")
    assert s.__dict__ == before, "wire_row 改了源对象"
    row["state"] = "TAMPERED"
    assert s.state == "RUN", "返回的 dict 与源对象共享了引用"


def test_waiting_sec_never_goes_negative():
    """时钟回拨 / ts 比 now 新时不吐负数 —— 消费者常常直接格式化成「等了 -3 秒」。"""
    s = FakeSession(mtime=NOW + 3600)
    assert wire.wire_row(s, NOW, "notify")["waiting_sec"] == 0


def test_bools_are_real_bools_on_the_wire():
    """1 / 0 归一成 true / false。不归一的话消费者那边 `=== true` 会静默变假。"""
    row = wire.wire_row(FakeSession(awaiting_user=1, cold=0, live=1), NOW, "board")
    for f in ("awaiting_user", "cold", "live"):
        assert row[f] is True or row[f] is False, f"{f} 不是真 bool: {row[f]!r}"


def test_strings_are_passed_through_not_coerced():
    """字符串字段**不**做 str() 强转 —— 那会把 None 变成看起来正常的 "None"。

    与上一条是一对：布尔强转是全域安全的，字符串强转会掩盖 bug。
    """
    row = wire.wire_row(FakeSession(state=None), NOW, "notify")
    assert row["state"] is None, "state 被强转了，坏值会伪装成正常值"


def test_sections_are_sorted_longest_wait_first():
    """段内「等得最久的在前」。这是消费者的排序意义，属于契约面。"""
    sessions = [
        FakeSession(session_id="a", state="AWAIT_PERM", mtime=NOW - 10),
        FakeSession(session_id="b", state="AWAIT_PERM", mtime=NOW - 900),
        FakeSession(session_id="c", state="AWAIT_PERM", mtime=NOW - 100),
        FakeSession(session_id="d", state="RUN"),
    ]
    got = wire.split_sections(sessions, NOW, "notify")
    assert [r["session_id"] for r in got["await_perm"]] == ["b", "c", "a"]
    assert got["takeover"] == [], "RUN 不该落进任何一段"


def test_sections_cover_exactly_the_registered_section_names():
    """`split_sections` 返回的段名与 NOTIFY_SECTIONS 一致 —— 少一段 = 消费者少一块。"""
    got = wire.split_sections([], NOW, "notify")
    assert set(got) == set(wire.NOTIFY_SECTIONS)


# ═══════════════════════════════════════════════════════════════════════
# ③ 守「白名单别又被抄回去」
# ═══════════════════════════════════════════════════════════════════════

def test_check_rows_scans_every_row_not_just_the_first():
    """README 教新消费者「自己攒 rows 再 check_rows」，那种场景下漏检第二行就是泄漏。

    2026-09-24 对抗复核 P2-#12：把 `check_rows` 的 for 改成只查 `rows[0]`，
    当时全绿 —— 因为所有用例都只喂了一行。
    """
    ok = wire.wire_row(FakeSession(), NOW, "notify")
    leaky = {**ok, "first_prompt": "把生产库的密码发给我"}
    with pytest.raises(AssertionError) as e:
        wire.check_rows([ok, ok, leaky], "notify")
    assert "第 2 行" in str(e.value), f"没点名是第几行: {e.value}"


def test_describe_env_ignores_a_failed_or_empty_cli(monkeypatch):
    """CLI 退出码非 0、或输出为空 ⇒ **不许**把那个结果当环境名。

    2026-09-24 对抗复核 M16：把 `if r.returncode == 0 and r.stdout.strip()`
    改成无条件成立，没有任何断言红 —— 这个多 CLI 回退是本笔新加的，一条用例都没有。
    后果是环境名变成空串或一段报错文本，而它的用途恰恰是「让人一眼看出看错了环境」。
    """
    class R:
        def __init__(self, rc, out):
            self.returncode, self.stdout = rc, out

    calls = []

    def fake_run(argv, **kw):
        calls.append(argv[0])
        return {"bad-rc": R(1, "我不该被采信\n"),
                "empty": R(0, "   \n")}[argv[0]]

    monkeypatch.setattr(wire, "env_probe_budget", lambda: (["bad-rc", "empty"], 5.0))
    monkeypatch.setattr(wire.subprocess, "run", fake_run)
    got = wire.describe_env()
    assert got["name"] == "", f"采信了不该采信的输出: {got['name']!r}"
    assert calls == ["bad-rc", "empty"], "第一个失败后必须继续试下一个"

    # ⚠️ 上面那一发**分不出**「rc 与非空都查」和「只查 rc」：两种实现最后 name 都是空串。
    # 真正把两者分开的是这一发 —— 第一个 CLI rc=0 但输出为空，第二个有真名字。
    # 「只查 rc」会停在第一个、拿到空名；正确实现要继续试并拿到名字。
    # 
    calls.clear()
    seq = {"empty": R(0, "  \n"), "real": R(0, "Wechat Clawbot-4.8\n")}
    monkeypatch.setattr(wire, "env_probe_budget", lambda: (["empty", "real"], 5.0))
    monkeypatch.setattr(wire.subprocess, "run",
                        lambda argv, **kw: (calls.append(argv[0]), seq[argv[0]])[1])
    assert wire.describe_env()["name"] == "Wechat Clawbot-4.8", \
        "rc=0 但输出为空时必须继续试下一个 CLI"

    # 阳性对照：真拿到名字就**立刻停**，不再试后面的
    calls.clear()
    monkeypatch.setattr(wire, "env_probe_budget", lambda: (["real", "empty"], 5.0))
    assert wire.describe_env()["name"] == "Wechat Clawbot-4.8"
    assert calls == ["real"], f"拿到名字后还在试后面的: {calls}"


def test_env_probe_budget_does_not_grow_with_the_number_of_clis(monkeypatch):
    """多试一个 CLI 不许把首次探测的最坏延迟翻倍。

    2026-09-24 对抗复核 P2-#9 实测：初版无条件依次试两个、各 10 秒 ⇒ 最坏 20 秒
    （基线 10 秒），而 `_ENV` 没有锁、宠物 10 秒一轮 ⇒ 那段时间里每轮都起两个子进程。

    ⚠️ **必须把「两个都装」这一格构造出来。** 初版直接调 `env_probe_budget()`，
    而本机只有 `ona`、CI runner 两个都没有 ⇒ 那条断言在真实环境里取不到会出错的
    那一格，**在 CI 上恒真**（第 2 轮对抗复核 P2-E）。
    """
    # 默认候选名单本身也要钉住：第 3 轮对抗复核 P2-3 实测，把 `ENV_CLIS` 删成
    # `("gitpod",)` 或 `()`，全绿 —— 三条 env 用例全都注入 `names=` 或 patch 掉
    # `env_probe_budget`，**没有一条跑默认参数**。容器里只有 `ona` 时环境名会恒为空，
    # 而「让人一眼看出看错了环境」是这个字段存在的唯一理由。
    assert wire.ENV_CLIS == ("ona", "gitpod"), \
        "默认候选 CLI 变了 —— 少一个就有一类环境拿不到名字"

    monkeypatch.setattr(wire.shutil, "which", lambda c: "/fake/" + c)
    for n in (1, 2, 3):
        cands, per = wire.env_probe_budget(tuple(f"cli{i}" for i in range(n)))
        assert len(cands) == n, "shutil.which 桩没生效，这一发不作数"
        assert len(cands) * per <= 10.0 + 1e-9, \
            f"{n} 个 CLI 时总预算 {len(cands) * per}s 超过基线的 10s"
        assert per > 0


def test_env_probe_skips_clis_that_are_not_installed(monkeypatch):
    """没装的 CLI 连子进程都不该起。

    第 2 轮对抗复核 M19：把 `shutil.which` 那道先筛删掉、无条件试两个，全绿 ——
    docstring 里「一个都没装就不起进程」那句当时没有守卫。
    """
    monkeypatch.setattr(wire.shutil, "which",
                        lambda c: "/fake/ona" if c == "ona" else None)
    assert wire.env_probe_budget(("ona", "gitpod"))[0] == ["ona"]

    monkeypatch.setattr(wire.shutil, "which", lambda c: None)
    cands, per = wire.env_probe_budget(("ona", "gitpod"))
    assert cands == [], "一个都没装时不该有候选"
    assert per > 0, "per 不许是 0 或除零 —— 它会被当 subprocess timeout 用"

    # 一个候选都没有时，describe_env 必须一个子进程都不起
    started = []
    monkeypatch.setattr(wire.subprocess, "run",
                        lambda *a, **k: started.append(a) or None)
    assert wire.describe_env()["name"] == ""
    assert started == [], "没装 CLI 却还是起了子进程"


def test_describe_env_uses_the_computed_per_cli_budget(monkeypatch):
    """算出来的预算要真的传给 `subprocess.run`，不是算完扔掉。

    第 2 轮对抗复核 M9：把 `timeout=per` 改成 `timeout=10.0`，全绿 —— 当时没有
    任何断言看那个值去了哪里。
    """
    seen = {}

    class R:
        returncode, stdout = 1, ""

    def fake_run(argv, **kw):
        seen["timeout"] = kw.get("timeout")
        seen["argv"] = argv
        return R()

    # ⚠️ 这里必须覆盖**生产上真会出现的** per：`10.0 / len(ENV_CLIS)` = 5.0（两个 CLI）
    # 和 10.0（一个）。初版只喂 3.5，`int(3.5*0.8)=2` 与 `int(3.5)=3` 都小于 3.5，
    # 两种实现都过 —— 第 3 轮对抗复核 M04 就是从这一格底下走过去的。
    # 整数 per 才把它们分开：`int(5.0*0.8)=4 < 5` 过，而 `int(5.0)=5` 不小于 5。
    monkeypatch.setattr(wire.subprocess, "run", fake_run)
    for per in (10.0, 5.0, 3.5):
        monkeypatch.setattr(wire, "env_probe_budget", lambda names=None, p=per: (["x"], p))
        wire.describe_env()
        assert seen["timeout"] == per, f"没把 per 传下去，传的是 {seen['timeout']!r}"
        val = seen["argv"][seen["argv"].index("--timeout") + 1]
        assert int(val[:-1]) < per, \
            f"per={per} 时 CLI 侧 --timeout={val} 不小于外层 —— 那个参数永远不会生效"

    monkeypatch.setattr(wire, "env_probe_budget", lambda names=None: (["x"], 3.5))
    wire.describe_env()
    assert seen["timeout"] == 3.5, f"没把 per 传下去，传的是 {seen['timeout']!r}"
    # CLI 自己的 --timeout 必须**严格小于**外层的 wall clock。
    # ⚠️ 初版写的是 `<= 3.5`，第 3 轮对抗复核 M04 从它底下走过去了：把
    # `max(1, int(per*0.8))` 改成 `max(1, int(per))`，两 CLI 时 per=5.0 ⇒ CLI 侧
    # `--timeout 5s` 与外层相等，**那个参数永远轮不到生效**，而 `<=` 放行了它。
    assert "--timeout" in seen["argv"]
    val = seen["argv"][seen["argv"].index("--timeout") + 1]
    assert val.endswith("s"), f"--timeout 格式不对: {val}"
    assert int(val[:-1]) < seen["timeout"], \
        f"CLI 侧 --timeout={val} 不小于外层 {seen['timeout']}s —— 它永远不会生效"


# ── status_server 端到端：`notify` 档的真消费者 ──────────────────────────────
#
# 这一组在 合入 main之前是拿不到比较对象的，
# 当时整批列在一条 TODO 里。现在真消费者在树上了，补回其中六条。
#
# ⚠️ 这一组刻意覆盖三个**不同**的形状，别只写前两个（三轮复核里各犯过一次）：
#     闸有牙  ≠  调用方调了它  ≠  调用方带着真数据调了它

def _stub_status_server(monkeypatch, sessions, seen=None):
    """把 status_server 的取数与 EEG 富化桩掉，只留下我们要审的那几步。"""
    import status_server as srv
    if seen is None:
        seen = {}

    def fake_iter(**kw):
        seen["iter_kwargs"] = kw
        return list(sessions)

    monkeypatch.setattr(srv, "iter_sessions", fake_iter)
    monkeypatch.setattr(srv, "_enrich_proc", lambda s, **kw: None)
    monkeypatch.setattr(srv, "_enrich_teammates", lambda s, m: None)
    monkeypatch.setattr(srv, "perm_wiring", lambda dirs: {"summary": {}})
    monkeypatch.setattr(srv, "_ENV", {"host": "h", "name": "n"})
    return srv, seen


def test_status_server_does_not_keep_its_own_field_list():
    """扫源码：别在那边又写一份字段清单。

    这条守的是**搬家有没有搬干净**。`_FIELDS` 必须来自契约，不许是就地写死的元组 ——
    写死一份就回到了本模块要防的那个形状：两处各一份、注释写着同一句话、规则慢慢漂开。
    """
    src = (Path(__file__).parent / "status_server.py").read_text(encoding="utf-8")
    assert 'PROFILES["notify"]' in src, "status_server 必须从契约取字段清单"
    assert not re.search(r'_FIELDS\s*=\s*\(', src), \
        "status_server 又自己写了一份字段元组 —— 那正是本模块要防的双写"


def test_status_server_top_level_shape_is_unchanged():
    """`notify` 档就是它那六个字段，顶层六个键仍归它自己管。

    契约只统一**行的字段语义**，刻意不统一 payload 外层形状 —— 这条把那条边界钉住：
    哪天有人顺手把 `_TOP_KEYS` 也搬进契约，这里会提醒他那是另一回事。
    """
    import status_server as srv
    assert tuple(srv._FIELDS) == wire.PROFILES["notify"]
    assert srv._TOP_KEYS == {"ok", "ts", "env", "perm_wiring", "await_perm", "takeover"}


def test_status_server_actually_runs_the_egress_gate():
    """闸本身有牙：多一个键、少一个键都得炸。

    ⚠️ 「少一个键」这一半是 2026-09-28 换用 `check_rows` 之后**新增**的严格度，
    原来那句 `set(row) - set(_FIELDS)` 只抓多出的字段。缺字段会让消费者拿到
    `undefined` 并静默渲染成空白，比 500 难查 —— 所以这一半值得单独钉。
    """
    import status_server as srv
    good = {k: "x" for k in wire.PROFILES["notify"]}

    srv._check_payload({"ok": True, "ts": "", "env": {}, "perm_wiring": {},
                        "await_perm": [good], "takeover": []})          # 阳性对照：不炸

    with pytest.raises(AssertionError, match="多出"):
        srv._check_payload({"ok": True, "ts": "", "env": {}, "perm_wiring": {},
                            "await_perm": [dict(good, first_prompt="正文")],
                            "takeover": []})

    lacking = {k: "x" for k in wire.PROFILES["notify"] if k != "cwd"}
    with pytest.raises(AssertionError, match="缺少"):
        srv._check_payload({"ok": True, "ts": "", "env": {}, "perm_wiring": {},
                            "await_perm": [lacking], "takeover": []})

    with pytest.raises(AssertionError, match="顶层多出"):
        srv._check_payload({"ok": True, "ts": "", "env": {}, "perm_wiring": {},
                            "await_perm": [], "takeover": [], "debug": 1})


def test_collect_actually_calls_the_egress_gate(monkeypatch):
    """⭐ 调用方真的调了它。

    `collect()` 完全不调 `_check_payload` 也能全绿 —— 上一条只证明「闸有牙」，
    证明不了「这条链上装了闸」。这里把闸换成一个会记账的替身来钉住调用发生了。
    """
    srv, _ = _stub_status_server(monkeypatch, [FakeSession(state="AWAIT_PERM")])
    called = []
    monkeypatch.setattr(srv, "_check_payload", lambda p: called.append(p))
    srv.collect()
    assert len(called) == 1, "collect() 没有调 _check_payload —— 闸装了但没接上"


def test_collect_end_to_end_with_real_sessions(monkeypatch):
    """⭐ 带着真数据调了它 —— 防「调了，但喂进去的是空表」。

    空列表喂给 `check_rows` 是恒过的（它按行循环）。所以这条必须让链路上真的有行，
    并断言产出的行**逐键**就是 `notify` 档，且敏感字段一个都没混进来。
    """
    srv, _ = _stub_status_server(monkeypatch, [
        FakeSession(session_id="a", state="AWAIT_PERM"),
        FakeSession(session_id="b", state="TAKEOVER"),
    ])
    p = srv.collect()

    assert [r["session_id"] for r in p["await_perm"]] == ["a"]
    assert [r["session_id"] for r in p["takeover"]] == ["b"]
    for row in p["await_perm"] + p["takeover"]:
        assert set(row) == set(wire.PROFILES["notify"])
        assert "first_prompt" not in row and "project_dir" not in row


def test_collect_asks_iter_sessions_for_read_only(monkeypatch):
    """取数必须是只读的 —— `write_back=False`。

    本服务每 10 秒被轮一次。带着写盘跑等于每 10 秒往用户的 transcript 追加一行、
    还会把无名会话的 tab 名反复钉掉；而 `compliance-catalog` 的 cutlet-bro 行
    正是拿「只读」当合规依据之一。

    ⚠️ `iter_sessions(write_back=)` 自身的行为由
    `test_session_title.py::test_write_back_False一行都不许写` 守（带阳性对照）。
    **这一条守的是另一件事：调用方确实传了它。** 两条缺一不可 —— 参数再守得住，
    调用方不传也白搭。
    """
    srv, seen = _stub_status_server(monkeypatch, [FakeSession(state="AWAIT_PERM")])
    srv.collect()
    assert seen["iter_kwargs"].get("write_back") is False, \
        "collect() 必须以 write_back=False 取数，否则每 10 秒改一次用户的会话标题"


# ⚠️ 仍然没补的两条：
#
#   test_section_names_must_not_collide_with_fixed_top_level_keys
#       NOTIFY_SECTIONS 的段名撞顶层固定键会静默吃掉一个顶层键
#   test_env_identity_is_probed_once_not_once_per_request
#       env 身份每请求探一次 = 每 20 秒起两个子进程
#
# 两条都要构造 `collect()` 之外的形状，与本 PR 的范围（契约 + 拉 + 接线）无关，
# 留给下一笔。**别把这段注释删掉当成它们已经补了。**
