"""了结即读过回报（0.54.9）：`--done` / `--done-many` 把会话交回的回报记成已读。

2026-11-10 总台压缩上下文之后改用 `cat` 读回报，不再跑 `spawn-session.py read`，此后一份已读都没记上；它照常 `--done`
了结看过的线，看板却因「回报没读」把了结的会话全摊开（总台段153行里99行）。这里钉住：
- `--done` 之后看板（`attach_reports`）认已读，输出 `reports_read`；再跑一次不重写；
- 记下之后回报又改了，照样「读后又改」；回报文件还不在的不记，写出来之后照样未读；
- `--done-many` 对原已了结的也记（重跑一次就补上早先漏记的）；
- 接力几棒共用一份回报时，已读记在 `orch_store.report_owners` 选的那一棒上（spawn-session 的 `report_rows` 按这个键读）；
- 续跑记录 `<sid>.c<秒>.json` 上的回报也认。
HANDOFF_STATE_DIR 这里指进 tmp（conftest 默认指向不存在的目录）。
"""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import orch_store  # noqa: E402
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402

ORCH = "0a0a0a0a-1111-2222-3333-444444444444"
A = "a1a1a1a1-0000-4000-8000-000000000001"
B = "b2b2b2b2-0000-4000-8000-000000000002"      # A 的下一棒，抄同一份回报
C = "c3c3c3c3-0000-4000-8000-000000000003"      # 只有续跑记录带回报


@pytest.fixture
def env(tmp_path, monkeypatch):
    proj = tmp_path / "projects" / "-ws"
    proj.mkdir(parents=True)
    for sid in (A, B, C):
        (proj / f"{sid}.jsonl").write_text("{}\n")
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(tmp_path / "projects"))
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(state))
    monkeypatch.setenv("CUTLET_CODEX_STATE_DIR", str(state))
    reps = tmp_path / "handoffs"
    reps.mkdir()
    return {"state": state, "reps": reps}


def _record(state, key, report, **kw):
    (state / f"{key}.json").write_text(json.dumps({"parent": ORCH, "report": str(report), "kind": "branch", **kw}),
                                       encoding="utf-8")


def _run(monkeypatch, capsys, *argv) -> dict:
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", ss.SCAN_CACHE_FLUSH_EVERY_S)
    monkeypatch.setattr(sys, "argv", ["session_board.py", *argv])
    sb.main()
    return json.loads(capsys.readouterr().out)


def _board_state(state, sid) -> str:
    s = ss.SessionInfo(session_id=sid, slug="", custom_title="", custom_title_windowed=False, ai_title="",
                       ai_title_windowed=False, cwd="", git_branch="", last_ts="", mtime=1.0, state="DONE",
                       project_dir="-ws")
    ss.report_facts_cache_reset()
    ss.attach_reports([s], str(state))
    return s.report_state


def test_了结之后看板认已读_再了结一次不重写(env, monkeypatch, capsys):
    rep = env["reps"] / "report-a.md"
    rep.write_text("回报：x\n状态：完成\n", encoding="utf-8")
    _record(env["state"], A, rep)
    assert _board_state(env["state"], A) == "unread"
    out = _run(monkeypatch, capsys, "--done", A[:8])
    assert out["ok"] and out["reports_read"] == 1
    assert _board_state(env["state"], A) == "read"
    first = orch_store.load_read(A, env["state"] / "reads")["read_at"]
    assert _run(monkeypatch, capsys, "--done", A)["reports_read"] == 0
    assert orch_store.load_read(A, env["state"] / "reads")["read_at"] == first
    rep.write_text("回报：x\n状态：未完成\n", encoding="utf-8")
    assert _board_state(env["state"], A) == "changed", "了结之后回报又改了，照样读后又改"


def test_撤销了结不记已读_没回报的会话不报错(env, monkeypatch, capsys):
    rep = env["reps"] / "report-a.md"
    rep.write_text("状态：完成\n", encoding="utf-8")
    _record(env["state"], A, rep)
    out = _run(monkeypatch, capsys, "--undone", A)
    assert out["ok"] and "reports_read" not in out
    assert _board_state(env["state"], A) == "unread"
    out = _run(monkeypatch, capsys, "--done", C)        # C 没有任何状态记录
    assert out["ok"] and out["reports_read"] == 0


def test_回报还没写出来不记_写出来之后照样未读(env, monkeypatch, capsys):
    rep = env["reps"] / "report-a.md"
    _record(env["state"], A, rep)
    assert _run(monkeypatch, capsys, "--done", A)["reports_read"] == 0
    rep.write_text("状态：完成\n", encoding="utf-8")
    assert _board_state(env["state"], A) == "unread"


def test_批量了结对原已了结的也记已读(env, monkeypatch, capsys):
    ra, rc = env["reps"] / "report-a.md", env["reps"] / "report-c.md"
    ra.write_text("状态：完成\n", encoding="utf-8")
    rc.write_text("状态：完成\n", encoding="utf-8")
    _record(env["state"], A, ra)
    (env["state"] / f"{C}.json").write_text(json.dumps({"parent": ORCH, "report": ""}), encoding="utf-8")
    _record(env["state"], f"{C}.c1000", env["reps"] / "old.md")
    _record(env["state"], f"{C}.c2000", rc)              # 续跑记录新的在前
    ss.set_done(A, True)                                  # 早先了结、没记已读（0.54.8的样子）
    out = _run(monkeypatch, capsys, "--done-many", f"{A},{C}")
    assert out["ok"] and out["already"] == 1 and out["reports_read"] == 2
    assert _board_state(env["state"], A) == "read"
    assert _board_state(env["state"], C) == "read"


def test_接力共用一份回报时记在report_owners选的那一棒上(env, monkeypatch, capsys):
    rep = env["reps"] / "report-line.md"
    rep.write_text("状态：完成\n", encoding="utf-8")
    h = str(env["reps"] / "handoff-line.md")
    _record(env["state"], A, rep, handoff=h, report_of=h)                       # 最初派出的那一棒
    _record(env["state"], B, rep, handoff=str(env["reps"] / "handoff-relay.md"), report_of=h)
    owners = orch_store.report_owners(orch_store._states(env["state"]))
    assert owners[str(rep)][0] == A
    assert _run(monkeypatch, capsys, "--done", B)["reports_read"] == 1
    assert orch_store.load_read(A, env["state"] / "reads").get("sha"), "已读记在线头那一棒的键上"
    assert not (env["state"] / "reads" / f"{B}.json").exists()
    assert _board_state(env["state"], A) == _board_state(env["state"], B) == "read"
