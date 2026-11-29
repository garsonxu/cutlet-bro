"""接手者由后端每帧派生；真实状态记录与回报文件经过derive_all。"""
import json
import os

import pytest
import session_state as ss


def session(sid="child", **kw):
    s = ss.SessionInfo(session_id=sid, slug="", custom_title="", custom_title_windowed=False,
                       ai_title="", ai_title_windowed=False, cwd="", git_branch="",
                       last_ts="", mtime=1000.0, state="TAKEOVER", project_dir="p")
    for k, v in kw.items():
        setattr(s, k, v)
    return s


@pytest.fixture
def frame(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(state))
    work = {"orch_chain": [], "orch_former": []}
    monkeypatch.setattr(ss, "derive_work", lambda _: monkeypatch.setattr(ss, "_last_work", work))
    def derive(s):
        ss.derive_all([s], write_back=False)
        return s.as_dict().get("handler", "human")
    def record(s, written=False, continued=False):
        rep = tmp_path / "report.md"
        name = f"{s.session_id}.c100.json" if continued else f"{s.session_id}.json"
        (state / name).write_text(json.dumps({"parent": "parent", "report": str(rep), "kind": "branch"}))
        if written:
            rep.write_text("回报：h\n状态：完成\n")
            os.utime(rep, (900, 900))
        return rep
    return derive, record, work


@pytest.mark.parametrize("kw,report,written,want", [
    ({"virtual_group": ss.VG_HEADLESS}, False, False, "agent"),
    ({"pipeline": True}, False, False, "agent"),
    ({}, True, False, "agent"),
    ({"last_human_ts": 800}, True, True, "agent"),
    ({"last_human_ts": 900}, True, True, "agent"),
    ({"last_human_ts": 950}, True, True, "human"),
    ({"branch_of": "parent", "last_human_ts": 800}, False, False, "human"),
    ({}, False, False, "human"),
])
def test_handler_cases(frame, kw, report, written, want):
    derive, record, _ = frame
    s = session(**kw)
    if report:
        record(s, written)
    assert derive(s) == want
    assert s.as_dict()["handler"] == want
    assert "last_human_ts" not in s.as_dict()


def test_continue_changes_handler_on_new_report_and_reused_frame(frame):
    derive, record, _ = frame
    s = session(last_human_ts=800, last_sdk_ts=1000)
    rep = record(s, continued=True)
    assert derive(s) == "human", "新回报写出前，历史人话晚于mtime=0"
    rep.write_text("回报：h\n状态：完成\n")
    os.utime(rep, (900, 900))
    assert derive(s) == "agent", "SDK续跑不算人话；回报写出后交回派出者"
    s.last_human_ts = 950
    assert derive(s) == "human", "复用对象也须每帧重判"


def test_orch_current_and_former_chains_always_human(frame):
    derive, record, work = frame
    work.update(orch_chain=["current", "relay"], orch_former=[{"chain": ["former", "older"]}])
    for sid in ["current", "relay", "former", "older"]:
        s = session(sid, virtual_group=ss.VG_HEADLESS, pipeline=True)
        record(s, written=True)
        assert derive(s) == "human"
    s = session("child", chain_parent="current", branch_of="current")
    record(s)
    assert derive(s) == "agent", "不沿接力或分支继承接手者"
