"""会话来源接口：Claude Code与中立会话事实两个来源吃同一份样例 `golden/session_facts.json`。

- 中立会话事实那一路：九个状态按 `judge` 判、接力链与分支经 `derive_all` 派生，逐条对样例的 `expect`。
- Claude Code那一路：把样例里每个会话的首条消息写成transcript，走 `scan_session` 加 `derive_all`，
  派生出的接力链与分支要和上一条一致（状态靠本机进程，这里不比）。
- `session_board --facts` 的命令行入口与坏输入。
- 写操作（`orch_store`）的记录格式与 `tools/spawn-session.py` 调它之后的一致性。
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import orch_store  # noqa: E402
from conftest import PEER_ENV_BLANK  # noqa: E402
import session_source as src  # noqa: E402
import session_state as ss  # noqa: E402

CASES = json.loads((HERE / "golden" / "session_facts.json").read_text(encoding="utf-8"))


def test_中立事实_九态与接力链对得上样例():
    infos = src.infos_from_facts(CASES["sessions"], now=CASES["now"])
    got = {s.session_id: {"state": s.state, "chain_parent": s.chain_parent, "branch_of": s.branch_of} for s in infos}
    assert got == CASES["expect"]
    assert {s.session_id: s.bucket for s in infos}[CASES["sessions"][0]["id"]] == ss.BUCKET_BUSY


def _iso(t: float) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def test_两个来源派生出同样的接力链(tmp_path):
    """Claude Code来源：首条人话写进transcript，`scan_session` 认交接用的是同一个 `first_message_facts`。"""
    infos = []
    for f in CASES["sessions"]:
        start = f.get("started") or f["last_active"] - 60
        lines = [{"type": "user", "timestamp": _iso(start), "sessionId": f["id"], "cwd": "/w",
                  "message": {"role": "user", "content": f.get("first_message") or "开始"}},
                 {"type": "assistant", "timestamp": _iso(f["last_active"]), "sessionId": f["id"], "cwd": "/w",
                  "message": {"role": "assistant", "content": [{"type": "text", "text": "好"}]}}]
        p = tmp_path / f"{f['id']}.jsonl"
        p.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), encoding="utf-8")
        infos.append(ss.scan_session(str(p)))
    ss.derive_all(infos, write_back=False)
    cc = {s.session_id: {"chain_parent": s.chain_parent, "branch_of": s.branch_of} for s in infos}
    want = {k: {"chain_parent": v["chain_parent"], "branch_of": v["branch_of"]} for k, v in CASES["expect"].items()}
    assert cc == want
    # 折回中立事实：交接引用原样带上，再走一遍中立那一路，链不变
    facts = [src.cc_facts(s) for s in infos]
    assert all(not src.check_facts(f) for f in facts)
    again = src.infos_from_facts(facts, now=CASES["now"])
    assert {s.session_id: {"chain_parent": s.chain_parent, "branch_of": s.branch_of} for s in again} == want


def test_判定的失败方向():
    now = CASES["now"]
    assert src.judge({"id": "x"}, now) == ss.UNKNOWN                      # 什么都不知道
    assert src.judge({"id": "x", "pending": "别的"}, now) == ss.AWAIT_PERM   # 不认识的等待种类照样算在等
    assert src.judge({"id": "x", "running": True, "last_role": "tool"}, now) == ss.RUN   # 没给时刻不判卡住
    assert src.check_facts({"id": "x", "running": "yes"}) == "running 要是true或false"
    assert src.check_facts({"id": ""}) == "缺 id"


def _board(tmp_path, *args, stdin=None):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(tmp_path / "home"),
           "CLAUDE_CONFIG_DIR": str(tmp_path / "claude"), "CUTLET_BRO_WORK_ROOT": str(tmp_path / "none"),
           **PEER_ENV_BLANK}   # 从头拼的环境：`--orch-digest` 的peer_tick不读宿主仓库的真实白名单
    return subprocess.run([sys.executable, str(HERE / "session_board.py"), *args], env=env, input=stdin,
                          capture_output=True, text=True, timeout=120)


def test_命令行_facts入口(tmp_path):
    snap = tmp_path / "facts.json"
    snap.write_text(json.dumps({"version": 1, "sessions": CASES["sessions"] + [{"name": "缺id"}]}, ensure_ascii=False),
                    encoding="utf-8")
    r = _board(tmp_path, "--facts", str(snap), "--json")
    assert r.returncode == 0, r.stderr
    rows = {x["session_id"]: x for x in json.loads(r.stdout)}
    assert set(rows) == set(CASES["expect"])
    assert "第9条缺 id" in r.stderr
    assert rows[CASES["sessions"][2]["id"]]["branch_of"] == CASES["sessions"][0]["id"]


# ── 写操作 ────────────────────────────────────────────────────────────────

def _spawn():
    spec = importlib.util.spec_from_file_location("spawn_session_core_t", HERE.parents[2] / "tools" / "spawn-session.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_认领记录格式不变():
    rec = json.loads(orch_store.claim_record("s1", "plan 379"))
    assert list(rec) == ["session", "work", "at"] and rec["work"] == "plan 379"
    rec = json.loads(orch_store.claim_record("s1", "", "product"))
    assert list(rec) == ["session", "group", "at"]
    assert orch_store.append_line("a", "b") == "a\nb\n" and orch_store.append_line("", "b") == "b\n"


@__import__("pytest").mark.skipif(not any((_p / "tools/spawn-session.py").is_file() for _p in Path(__file__).resolve().parents),
                                     reason="需要宿主仓库的 tools/spawn-session.py")
def test_已读与上一棒经核心落盘_spawn_session读得回(tmp_path, monkeypatch):
    m = _spawn()
    sd = tmp_path / "st"
    monkeypatch.setattr(m, "STATE_DIR", sd)
    monkeypatch.setattr(m, "READS_DIR", sd / "reads")
    rep = tmp_path / "report-x.md"
    rep.write_text("回报：x\n状态：完成\n", encoding="utf-8")
    m.save("child-1", {"parent": "p-1", "report": str(rep), "handoff": "h", "report_of": "h", "started": 1})
    assert orch_store.load_state("child-1", sd)["parent"] == "p-1"
    assert orch_store.load_state("child-1", sd)["v"] == orch_store.STATE_FORMAT
    assert m.mark_read(str(rep)) == "child-1"
    rd = orch_store.load_read("child-1", sd / "reads")
    assert rd["sha"] == orch_store.file_sha(rep) and rd["report"] == str(rep)
    assert [r[2] for r in m.report_rows()] == ["read"]
    root = tmp_path / "root"
    (root / "handoffs").mkdir(parents=True)
    ok, _, text = m.append_claim_local(str(root), "child-1", "plan 379")
    assert ok and json.loads(text.splitlines()[-1])["work"] == "plan 379"
    assert (root / "handoffs" / "claims.jsonl").read_text(encoding="utf-8") == text


def test_unsampled_resources_remain_unknown_in_neutral_facts_and_cli():
    import session_board as board
    row = src.info_from_facts({"id": "neutral", "running": True}, CASES["now"])
    assert row.rss_mb is None and row.cpu_pct is None
    row.pid = 42  # Local liveness can be known independently of resource sampling.
    text = board.build_parts([row], color=False, term_width=120)[1][0]
    assert "?" in text and "…" in text
    assert "0MB" not in text and "0.0%" not in text
    row.rss_mb = row.cpu_pct = 0.0
    text = board.build_parts([row], color=False, term_width=120)[1][0]
    assert "0MB" in text and "0.0%" in text
    row.pid = 0
    text = board.build_parts([row], color=False, term_width=120)[1][0]
    assert text.count("—") >= 2 and "0MB" not in text and "0.0%" not in text
