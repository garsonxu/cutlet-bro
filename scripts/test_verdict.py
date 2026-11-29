"""生命周期判定：`lifecycle_verdicts` 读 ledger，`closed_by_verdict` 判自动了结。

钉住的几件事：
- ledger 只认 result 与 dispatched 两种行；失败行不盖掉上一次成功的判定，失败到顶（final）记成「判定失败」；
  坏行跳过；按 (mtime, size) 缓存，文件变了重读；
- 每帧复位（扫描缓存会复用 SessionInfo）；
- 了结的条件：判定完成、覆盖到最后一条消息、判定不压过回报（有回报且之后没人话由回报说了算）、停在等你；
- 键名与覆盖点的口径和 `tools/session-lifecycle.py` 一致：它写的行这里读得出，它算的 `upto` 等于这里的 `mtime`
  （找不到那份脚本就 skip：vscode-extension 副本、上游同步）；
- 经 `iter_sessions` 进分桶的整条路径。
"""

import importlib.util
import json
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SID = "d0d0d0d0-1111-2222-3333-444444444444"


def _s(sid=SID, mtime=1000.0, state="TAKEOVER", **kw):
    s = ss.SessionInfo(session_id=sid, slug="", custom_title="", custom_title_windowed=False,
                       ai_title="", ai_title_windowed=False, cwd="", git_branch="",
                       last_ts="", mtime=mtime, state=state, project_dir="p")
    for k, v in kw.items():
        setattr(s, k, v)
    return s


def _w(path: Path, *rows):
    with open(path, "a", encoding="utf-8") as fh:
        for r in rows:
            fh.write((r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)) + "\n")


def test_读ledger_失败不盖成功_到顶记判定失败_派出(tmp_path):
    led = tmp_path / "l.jsonl"
    _w(led, {"kind": "start", "sid": "A", "upto": 1.0},
       {"kind": "result", "sid": "A", "upto": 100.0, "ok": True, "verdict": "未完成", "reason": "r", "pending": "p",
        "mem_n": 2, "at": 200},
       {"kind": "result", "sid": "A", "upto": 300.0, "ok": False, "error": "x"},
       {"kind": "result", "sid": "B", "upto": 50.0, "ok": False, "final": True},
       {"kind": "dispatched", "sid": "A", "to": "N"},
       "坏的一行{",
       {"kind": "push", "sid": "A", "ok": True})
    got = ss.lifecycle_verdicts(str(led))
    assert got["A"] == {"verdict": "未完成", "reason": "r", "pending": "p", "upto": 100.0, "at": 200.0, "mem_n": 2,
                        "dispatched": "N", "dispatched_at": 0.0}
    assert got["B"]["verdict"] == ss.VERDICT_FAILED
    _w(led, {"kind": "result", "sid": "A", "upto": 300.0, "ok": True, "verdict": "完成"})
    assert ss.lifecycle_verdicts(str(led))["A"]["verdict"] == "完成", "文件变了要重读"
    assert ss.lifecycle_verdicts(str(tmp_path / "none.jsonl")) == {}


def test_每帧复位(tmp_path):
    led = tmp_path / "l.jsonl"
    _w(led, {"kind": "result", "sid": SID, "upto": 1000.0, "ok": True, "verdict": "完成", "mem_n": 1})
    s = _s()
    ss.attach_verdicts([s], str(led))
    assert (s.verdict, s.verdict_mem_n) == ("完成", 1)
    ss.attach_verdicts([s], str(tmp_path / "none.jsonl"))
    assert (s.verdict, s.verdict_upto, s.verdict_mem_n, s.verdict_dispatched) == ("", 0.0, 0, "")


@pytest.mark.parametrize("kw, closed", [
    ({}, True),
    ({"verdict_upto": 999.5}, True),                       # 差1秒内算覆盖
    ({"verdict_upto": 990.0}, False),                      # 判定之后又有消息
    ({"verdict": "未完成"}, False), ({"verdict": "等拍板"}, False), ({"verdict": ss.VERDICT_FAILED}, False),
    ({"state": "RUN"}, False), ({"state": "INTERRUPTED"}, False),
    ({"awaiting_user": True, "live": True}, False),
    ({"awaiting_user": True, "live": False}, True),        # 进程没了、停在提问框上，同交接
    # 有回报、之后没人话：回报说了算（等拍板的回报不能被判定盖成已了结）
    ({"report_path": "/r.md", "report_mtime": 900.0, "last_human_ts": 800.0}, False),
    # 回报之后你又跟它聊过（9ddc6f40）：归判定
    ({"report_path": "/r.md", "report_mtime": 900.0, "last_human_ts": 950.0}, True),
])
def test_判定了结的条件(kw, closed):
    s = _s(**{"verdict": "完成", "verdict_upto": 1000.0, **kw})
    assert ss.closed_by_verdict(s) is closed
    assert ss.auto_closed(s) is closed


def test_判定说了算_与了结同一句():
    s = _s(verdict="等拍板", verdict_upto=1000.0)
    assert ss.verdict_governs(s)
    assert not ss.verdict_governs(_s(verdict="等拍板", verdict_upto=900.0)), "之后又说过话"
    assert not ss.verdict_governs(_s(verdict="等拍板", verdict_upto=1000.0, report_path="/r.md", report_mtime=900.0,
                                     last_human_ts=800.0)), "回报压着"
    assert ss.verdict_governs(_s(verdict="等拍板", verdict_upto=1000.0, report_path="/r.md", report_mtime=900.0,
                                 last_human_ts=950.0)), "回报之后又聊过"
    led_s = _s(verdict="", verdict_upto=0.0)
    assert not ss.verdict_governs(led_s)


def _lifecycle():
    p = Path(__file__).resolve().parents[3] / "tools" / "session-lifecycle.py"
    if not p.is_file():
        pytest.skip("找不到 tools/session-lifecycle.py（vscode-extension 副本或上游同步）")
    spec = importlib.util.spec_from_file_location("session_lifecycle", p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _tp(projects: Path, sid: str, ts: float):
    d = projects / "-w-proj"
    d.mkdir(parents=True, exist_ok=True)
    iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts))
    late = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts + 60))
    lines = [{"type": "user", "timestamp": iso, "cwd": "/w/proj", "sessionId": sid, "uuid": "u1",
              "message": {"role": "user", "content": "看下这个问题"}},
             {"type": "assistant", "timestamp": iso, "cwd": "/w/proj", "sessionId": sid, "uuid": "u2",
              "message": {"role": "assistant", "content": [{"type": "text", "text": "答完了"}]}},
             {"type": "custom-title", "customTitle": "改名不算活动", "sessionId": sid, "timestamp": late}]
    p = d / f"{sid}.jsonl"
    p.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), encoding="utf-8")
    os.utime(p, (ts + 60, ts + 60))
    return p


def test_与session_lifecycle对账_键名与覆盖点(tmp_path, monkeypatch):
    L = _lifecycle()
    assert (ss.REPORT_DONE, ss.REPORT_UNFINISHED, ss.REPORT_DECIDE) == L.VERDICTS
    # conftest 把 LIFECYCLE_LEDGER 指进了临时目录，对源码里的默认值
    import re
    src = Path(ss.__file__).read_text(encoding="utf-8")
    default = re.search(r'^LIFECYCLE_LEDGER = os\.path\.expanduser\("([^"]+)"\)', src, re.M).group(1)
    assert os.path.expanduser(default) == str(L.LEDGER)
    hb = re.search(r'^LIFECYCLE_HEARTBEAT = os\.path\.expanduser\("([^"]+)"\)', src, re.M).group(1)
    assert os.path.expanduser(hb) == str(L.HEARTBEAT)
    projects = tmp_path / "projects"
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(projects))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(projects / "*" / "*.jsonl"))
    led = tmp_path / "lifecycle.jsonl"
    monkeypatch.setattr(ss, "LIFECYCLE_LEDGER", str(led))
    tp = _tp(projects, SID, time.time() - 3 * 3600)
    upto, uuid, _ = L.last_point(str(tp))
    L.ledger_append({"kind": "result", "sid": SID, "upto": upto, "upto_uuid": uuid, "ok": True, "final": False,
                     "verdict": "完成", "reason": "问答答完了", "pending": "", "mem_n": 1}, led)
    L.ledger_append({"kind": "dispatched", "sid": SID, "to": "N"}, led)
    import eeg
    sessions = ss.iter_sessions(window_min=0, top=50, write_back=False)
    eeg._reclassify_with_proc(sessions)
    s = {x.session_id: x for x in sessions}[SID]
    assert s.mtime == upto, "覆盖点与看板的 mtime 同一口径：改标题行不算活动"
    assert (s.verdict, s.verdict_reason, s.verdict_mem_n, s.verdict_dispatched) == ("完成", "问答答完了", 1, "N")
    assert s.bucket == ss.BUCKET_DONE
    d = s.as_dict()
    assert d["verdict"] == "完成" and "verdict_reason" in d
