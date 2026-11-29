"""断线三态与看板归位（0.57.0）。

钉住的几件事：
- 派线队列：只认id以 `spawn-queue` 开头、还没办的定时器；title、prompt、sids 里的ID前缀都算，前缀在本帧唯一才算；
- 覆盖层：已中断里被接替（之后没再动过）的、排队续跑的覆盖成 TAKEOVER，`real_state` 存 INTERRUPTED；手点 ✓ 的、
  不是已中断的不动；被接替的随后收进已了结，排队的不收；
- 巡检摘要的断线无人接：只收覆盖层之后仍是已中断、不在线里、没了结、不在无头与实验组、`BROKEN_DAYS` 天内的；
- Codex评审会话按 cwd 挂成线的分支；/tmp 下认 plan 号；认不出的进「实验与临时」，有归属、在链上、已归组的不进。
"""

import json
import sys
from pathlib import Path
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402
from test_handoff_chain import _s  # noqa: E402

Q = "d37abdef-0000-4000-8000-000000000001"
S = "5ea24afe-0000-4000-8000-000000000002"
N = "75d94d8b-0000-4000-8000-000000000003"
X = "09d17dd4-0000-4000-8000-000000000004"


def _timers(tmp_path, timers):
    p = tmp_path / ss.ORCH_TIMERS_NAME
    p.write_text(json.dumps({"at": 0, "timers": timers}), encoding="utf-8")
    return p.read_text(encoding="utf-8")


def test_派线队列只认未办的spawn_queue定时器(tmp_path):
    text = _timers(tmp_path, [
        {"id": "spawn-queue-1111-pm9", "title": "续 d37abdef", "prompt": "还有 cca4b15c", "sids": ["8087c943"], "done": 0},
        {"id": "spawn-queue-1110", "title": "早就办完的 5a478a3b", "prompt": "", "sids": [], "done": 1794000000},
        {"id": "patrol-weekday", "title": "巡检", "prompt": "看 58529dce", "sids": [], "cron": "41 1 * * 1-5", "done": 0},
    ])
    toks = dict(ss.queued_tokens(text))
    assert set(toks) == {"d37abdef", "cca4b15c", "8087c943"}
    assert toks["d37abdef"] == "spawn-queue-1111-pm9"
    assert ss.queued_tokens("不是JSON") == ()


def test_attach_queued_前缀唯一才算(tmp_path):
    (tmp_path / "handoffs").mkdir()
    (tmp_path / "handoffs" / ss.ORCH_TIMERS_NAME).write_text(json.dumps({"timers": [
        {"id": "spawn-queue-a", "title": "d37abdef 与 0660", "prompt": "", "sids": [], "done": 0}]}), encoding="utf-8")
    a, b = NS(session_id=Q, queued_by="旧"), NS(session_id=S, queued_by="旧")
    ss.attach_queued([a, b], root=str(tmp_path))
    assert (a.queued_by, b.queued_by) == ("spawn-queue-a", "")


def _row(sid, state=ss.INTERRUPTED, **kw):
    base = dict(session_id=sid, state=state, real_state="", manual_done=False, superseded_by="", superseded_at=0.0,
                queued_by="", mtime=1000.0, awaiting_user=False, live=False, pickup="")
    base.update(kw)
    return NS(**base)


def test_覆盖层分三态():
    sup = _row(S, superseded_by=N, superseded_at=1000.0)
    que = _row(Q, queued_by="spawn-queue-a")
    moved = _row(X, superseded_by=N, superseded_at=1000.0, mtime=1000.0 + ss.LIVE_MTIME_SEC + 5)
    done = _row(N, state=ss.DONE, real_state=ss.INTERRUPTED, manual_done=True, queued_by="spawn-queue-a")
    run = _row("aaaaaaaa", state=ss.RUN, queued_by="spawn-queue-a")
    ss.apply_pickup([sup, que, moved, done, run])
    assert (sup.state, sup.real_state, sup.pickup) == (ss.TAKEOVER, ss.INTERRUPTED, "superseded")
    assert (que.state, que.real_state, que.pickup) == (ss.TAKEOVER, ss.INTERRUPTED, "queued")
    assert (moved.state, moved.pickup) == (ss.INTERRUPTED, "")          # 被接替之后又动过：回到正常判法
    assert (done.state, done.pickup) == (ss.DONE, "")
    assert (run.state, run.pickup) == (ss.RUN, "")
    assert ss.closed_by_superseded(sup) and not ss.closed_by_superseded(que)


def test_断线无人接进摘要():
    now = 1000.0 + 86400
    rows = [
        {"session_id": X, "state": ss.INTERRUPTED, "title": "无人接", "work_item": "plan 422", "mtime": 1000.0},
        {"session_id": Q, "state": ss.TAKEOVER, "pickup": "queued", "mtime": 1000.0},
        {"session_id": S, "state": ss.INTERRUPTED, "mtime": 1000.0},                       # 线管着
        {"session_id": N, "state": ss.INTERRUPTED, "virtual_group": "headless", "mtime": 1000.0},
        {"session_id": "bbbbbbbb", "state": ss.INTERRUPTED, "virtual_group": "scratch", "mtime": 1000.0},
        {"session_id": "dddddddd", "state": ss.INTERRUPTED, "mtime": now - (sb.BROKEN_DAYS + 1) * 86400},
    ]
    out = sb.broken_sessions(rows, {S}, {X}, now=now)
    assert out == [{"sid": X, "title": "无人接", "work": "plan 422", "last": 1000, "tab": True}]


def test_Codex评审挂成线的分支():
    line = _s("c93f6af9-0000-4000-8000-00000000000a", start=10.0)
    rv = _s("42d652fc-0000-4000-8000-00000000000b", ref="/x/handoff-codex-demo-217-decision-files-1110.md", start=20.0)
    rv.cwd = "/tmp/codex-line-c93f6af9-rv"
    lone = _s("17578b3c-0000-4000-8000-00000000000c", start=30.0)
    lone.cwd = "/tmp/codex-line-ffffffff-rv"          # 线不在本帧：不挂
    ss.derive_chains([line, rv, lone])
    assert (rv.branch_of, rv.chain_parent) == (line.session_id, line.session_id)
    assert lone.branch_of == "" and lone.chain_parent == ""


def test_tmp下认plan号_认不出进实验组():
    assert ss.tmp_plan(NS(cwd="/tmp/plan437-exp", first_prompt="hi")) == "plan 437"
    assert ss.tmp_plan(NS(cwd="/tmp/cesc-exp2", first_prompt="按 plan 437 第一期跑")) == "plan 437"
    assert ss.tmp_plan(NS(cwd="/tmp/cesc-exp2", first_prompt="你好")) == ""
    assert ss.tmp_plan(NS(cwd="/workspaces/x/plan437", first_prompt="")) == ""       # /tmp 以外不猜
    mk = lambda **kw: NS(**{**dict(cwd="/tmp/cesc-exp2", virtual_group="", group_id="", work_item="", chain_id=""), **kw})
    a, b, c, d, e = mk(), mk(work_item="plan 437"), mk(chain_id="x"), mk(virtual_group="headless"), mk(cwd="/workspaces/x")
    ss.assign_scratch([a, b, c, d, e])
    assert [x.virtual_group for x in (a, b, c, d, e)] == ["scratch", "", "", "headless", ""]


def test_Codex评审跑完自动了结():
    mk = lambda **kw: NS(**{**dict(cwd="/tmp/codex-line-c93f6af9-rv", branch_of="c93f6af9-x", state=ss.TAKEOVER, live=False), **kw})
    assert ss.closed_by_codex_review(mk())
    assert not ss.closed_by_codex_review(mk(live=True))                # 还在跑
    assert not ss.closed_by_codex_review(mk(state=ss.INTERRUPTED))     # 被杀的评审照样算断线
    assert not ss.closed_by_codex_review(mk(branch_of=""))             # 线不在本帧、没挂上
    assert not ss.closed_by_codex_review(mk(cwd="/tmp/cesc-exp2"))
