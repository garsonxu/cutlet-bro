"""接替即了结。

分支型交接头部的 `接替：<会话ID或前缀>` 说「这份交接接着做的是哪几个停下的会话手上的事」，被接替、之后没再动过的
会话自动了结；编排会话的 dispatched 行同一个口径。钉住的几件事：
- 只认分支型交接、只看头部、遇空行不停、加粗的类型行也认；
- 前缀在本帧里唯一才算；接替者 `first_user_ts` 为空这次不记；
- 同一个被接替会话只认最早的点名，落 SUPERSEDED_PATH 先到先得：照抄头部的后来者在原点名者掉出帧之后也收不了它；
- 了结要「之后没再动过」且停在等你；你回头聊过就回到正常判法，也重新算游离会话；
- ledger的 dispatched 行：接替者在帧取它的 `first_user_ts`、为空不记，不在帧取行的 `at`；
- 只读消费者（`save=False`）不写盘。
SUPERSEDED_PATH、LIFECYCLE_LEDGER 由 conftest 的 autouse 夹具指进 tmp。
"""

import json
import sys
from pathlib import Path
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402

A = "06601560-c16a-48c0-bfc9-82407c100ec9"
A2 = "06601561-0000-4000-8000-000000000000"
B = "b320d692-83d3-45fa-b58d-ef6eef9f29d5"
N1 = "11111111-0000-4000-8000-000000000001"
N2 = "22222222-0000-4000-8000-000000000002"


def _ses(sid, first=None, ref="", mtime=1000.0, **kw):
    base = dict(session_id=sid, handoff_ref=ref, first_user_ts=first, mtime=mtime, state=ss.TAKEOVER,
                awaiting_user=False, live=False, handed_off=False)
    base.update(kw)
    return NS(**base)


def _handoff(tmp_path, name, head):
    p = tmp_path / f"handoff-{name}.md"
    p.write_text(head + "\n\n# 交接\n\n## 下一步\n接替：ffffffff（正文里的不算）\n", encoding="utf-8")
    return str(p)


def _attach(monkeypatch, infos, save=True):
    monkeypatch.setattr(ss, "_last_work", {"root": "", "items": [], "orch_chain": [], "orch_former": []})
    ss.attach_superseded(infos, save=save)
    return {s.session_id: s for s in infos}


def test_只认分支型交接的头部_遇空行不停_加粗也认():
    f = ss.handoff_supersedes
    assert f(f"交接类型：分支\n归属：plan 284\n接替：06601560，{B}\n\n# x\n接替：deadbeef") == ("06601560", B)
    assert f("**交接类型：分支**\n\n归属：plan 1\n\n**接替：** 06601560、B320D692") == ("06601560", "b320d692")
    assert f("交接类型：接力\n接替：06601560") == (), "接力是整份接过去，有 handed_off 管"
    assert f("接替：06601560\n交接类型：分支") == (), "第一个非空行不是类型行，按没声明"
    assert f("交接类型：分支\n接替：见上一棒") == ()


def test_前缀唯一才算_接替者没开场时刻这次不记(tmp_path, monkeypatch):
    h = _handoff(tmp_path, "a", "交接类型：分支\n接替：06601560，0660156")
    got = _attach(monkeypatch, [_ses(A), _ses(A2), _ses(N1, first=None, ref=h)])
    assert got[A].superseded_by == "" and not Path(ss.SUPERSEDED_PATH).exists()
    got = _attach(monkeypatch, [_ses(A), _ses(A2), _ses(N1, first=2000.0, ref=h)])
    assert (got[A].superseded_by, got[A].superseded_at) == (N1, 2000.0)
    assert got[A2].superseded_by == "", "0660156 同时对上A与A2，不算"
    assert got[N1].superseded_by == ""


def test_最早的点名先到先得_照抄的后来者收不了(tmp_path, monkeypatch):
    h = _handoff(tmp_path, "x", f"交接类型：分支\n接替：{A[:8]}")
    _attach(monkeypatch, [_ses(A), _ses(N1, first=2000.0, ref=h)])
    # N1 掉出帧之后，照抄了头部的 N2（更晚开场）不替换
    got = _attach(monkeypatch, [_ses(A, mtime=2500.0), _ses(N2, first=3000.0, ref=h)])
    assert (got[A].superseded_by, got[A].superseded_at) == (N1, 2000.0)
    assert not ss.closed_by_superseded(got[A]), "你在被接替之后又聊过：回到没了结"
    # 更早的点名会替换（例如ledger里更早的派出）
    got = _attach(monkeypatch, [_ses(A), _ses(N2, first=1500.0, ref=h)])
    assert got[A].superseded_by == N2
    assert json.loads(Path(ss.SUPERSEDED_PATH).read_text())[A] == {"by": N2, "at": 1500.0}


def test_了结条件_没再动过且停在等你():
    s = _ses(A, mtime=1000.0, superseded_by=N1, superseded_at=1000.0)
    assert ss.closed_by_superseded(s) and ss.auto_closed(s)
    assert ss.closed_by_superseded(_ses(A, mtime=1000.0 + ss.LIVE_MTIME_SEC, superseded_by=N1, superseded_at=1000.0))
    for kw in ({"mtime": 1000.0 + ss.LIVE_MTIME_SEC + 1}, {"state": ss.RUN}, {"awaiting_user": True, "live": True},
               {"superseded_by": ""}):
        assert not ss.closed_by_superseded(_ses(A, **{"mtime": 1000.0, "superseded_by": N1, "superseded_at": 1000.0,
                                                     **kw})), kw


def test_ledger的派出行同一口径(tmp_path, monkeypatch):
    led = tmp_path / "lifecycle.jsonl"
    led.write_text("\n".join(json.dumps(r) for r in (
        {"kind": "dispatched", "sid": A, "to": N1, "at": 1800.0},
        {"kind": "dispatched", "sid": B, "to": N2, "at": 1900.0})) + "\n")
    monkeypatch.setattr(ss, "LIFECYCLE_LEDGER", str(led))
    got = _attach(monkeypatch, [_ses(A), _ses(B), _ses(N1, first=2000.0)], save=False)
    assert (got[A].superseded_by, got[A].superseded_at) == (N1, 2000.0), "接替者在帧：取它的开场时刻"
    assert (got[B].superseded_by, got[B].superseded_at) == (N2, 1900.0), "不在帧：取行的 at"
    assert not Path(ss.SUPERSEDED_PATH).exists(), "只读消费者不写盘"
    got = _attach(monkeypatch, [_ses(A), _ses(N1, first=None)], save=False)
    assert got[A].superseded_by == "", "接替者在帧但没开场时刻：不记"


def _stray(sid, **kw):
    r = {"session_id": sid, "title": sid, "work_item": "", "branch_of": "", "chain_parent": "", "bucket": "ready",
         "pid": 0, "mtime": 1000.0, "first_user_ts": 900.0, "report_path": "", "report_state": "",
         "report_status": "", "verdict": "等拍板", "verdict_reason": "r", "verdict_pending": "p", "verdict_at": 5000,
         "verdict_dispatched": "", "handed_off": False, "verdict_governs": True, "verdict_upto": 1000.0,
         "superseded_by": "", "superseded_at": 0.0}
    r.update(kw)
    return r


def test_被接替没再动过的不算游离_回头聊过的照算():
    rows = [_stray("S1"), _stray("x-sup", superseded_by=N1, superseded_at=1000.0, awaiting_user=True, live=True),
            _stray("S2", superseded_by=N1, superseded_at=500.0)]
    got = [x["sid"] for x in sb.stray_sessions(rows, set())]
    assert sorted(got) == ["S1", "S2"], "x-sup 提问框开着进不了已了结，照样不算游离；S2 被接替之后又动过，照算"
