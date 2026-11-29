"""显示的在跑派线数：真实_run、标签页接管与编排身份；不改变派线名额判据。"""
import json
import os
import subprocess
import sys
import time

import pytest

from conftest import process_start

import orch_store
import remote_source as rs
import session_state as ss
import system_metrics as sm

PROC_MAP = sm.proc_map


@pytest.fixture
def lines(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    root = tmp_path / "work"
    (root / "plans").mkdir(parents=True)
    (root / "handoffs").mkdir()
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", str(root))
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(state))
    # `_last_work` 是模块级的上一帧归属摘要：mock掉iter_sessions的用例不会重算它，全量顺序下会读到前序用例残留的别的工作数据目录根。
    monkeypatch.setattr(ss, "_last_work", {"root": "", "items": [], "orch_chain": [], "orch_former": []})
    processes = {}
    monkeypatch.setattr(sm, "proc_map", lambda **kw: processes)
    children = []

    def record(sid, **values):
        (state / f"{sid}.json").write_text(json.dumps(values), encoding="utf-8")

    def runner(key):
        env = {**os.environ, "HOME": str(tmp_path), "CLAUDE_CONFIG_DIR": str(tmp_path / ".claude")}
        child = subprocess.Popen([sys.executable, "-c",
                                  "import time; print('ready', flush=True); time.sleep(60)", "_run", key],
                                 env=env, stdout=subprocess.PIPE, text=True)
        children.append(child)
        # 由子进程确认exec已完成，避免测试替身依赖/proc；被测代码仍自行核验_run身份。
        assert child.stdout.readline() == "ready\n"
        return child.pid

    def claim(sid, at="2026-11-01T00:00:00+0000"):
        with (root / "handoffs" / "claims.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"session": sid, "work": "编排会话", "at": at}, ensure_ascii=False) + "\n")

    yield state, processes, record, runner, claim
    for child in children:
        child.terminate()
        child.wait()


def test_orchestrator_relay_with_parent_is_excluded(lines):
    state, processes, record, runner, claim = lines
    claim("desk")
    record("desk-next", parent="desk", kind="relay", status="running", pid=runner("desk-next"), started=100)
    processes["desk-next"] = {"pid": 12}
    assert rs.local_live(state) == {"claude": 0, "codex": 0}


@pytest.mark.parametrize("cli_status", ["busy", "waiting", "idle"])
def test_dispatched_line_taken_over_in_a_tab_counts_even_after_run_finishes(lines, cli_status):
    state, processes, record, _runner, _claim = lines
    record("tab", parent="desk", kind="branch", status="done", started=100)
    processes["tab"] = {"pid": 12, "cli_status": cli_status, "cli_holder": "vscode"}
    assert rs.local_live(state) == {"claude": 1, "codex": 0}


def test_headless_lines_count_by_engine(lines):
    state, _processes, record, runner, _claim = lines
    record("headless", parent="desk", kind="branch", status="running", pid=runner("headless"))
    record("codex", parent="desk", kind="branch", status="running", pid=runner("codex"), engine="codex")
    assert rs.local_live(state) == {"claude": 1, "codex": 1}


def test_non_dispatched_process_and_starting_without_process_do_not_count(lines):
    state, processes, record, _runner, _claim = lines
    processes["manual"] = {"pid": 12}
    record("starting", parent="desk", status="starting", started=time.time())
    assert rs.local_live(state) == {"claude": 0, "codex": 0}
    assert orch_store.is_live("starting", {"status": "starting", "started": time.time()}), "名额闸仍保留starting宽限"


def test_continue_records_count_one_session_and_remote_placeholder_is_excluded(lines):
    state, processes, record, runner, _claim = lines
    record("line", parent="desk", status="running", pid=runner("line"))
    record("line.c100", parent="desk", kind="continue", session="line", status="running", pid=runner("line.c100"))
    record("remote", parent="desk", status="remote")
    processes.update({"line": {"pid": 12}, "remote": {"pid": 13}})
    assert rs.local_live(state) == {"claude": 1, "codex": 0}


def test_former_desk_chain_stops_at_handover_and_at_forks(lines):
    state, processes, record, _runner, claim = lines
    claim("former", "2026-11-01T00:00:00+0000")
    claim("current", "2026-11-02T00:00:00+0000")
    cutoff = 1793577600  # 2026-11-02 00:00:00 UTC
    record("former-next", parent="former", kind="relay", status="done", started=cutoff - 10)
    record("after", parent="former-next", kind="relay", status="done", started=cutoff + 10)
    record("fork-a", parent="current", kind="relay", status="done", started=cutoff + 20)
    record("fork-b", parent="current", kind="relay", status="done", started=cutoff + 20)
    processes.update({sid: {"pid": i + 10} for i, sid in enumerate(["former-next", "after", "fork-a", "fork-b"])})
    assert rs.local_live(state) == {"claude": 3, "codex": 0}


def test_verified_tab_process_with_real_registry_and_stale_pid_rejection(lines, tmp_path, monkeypatch):
    state, _processes, record, runner, _claim = lines
    monkeypatch.setattr(sm, "proc_map", PROC_MAP)
    registry = tmp_path / "sessions"
    registry.mkdir()
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(registry))
    pid = runner("unrelated-wrapper")
    start = process_start(pid)
    entry = {"pid": pid, "sessionId": "tab", "procStart": start, "pidDomain": sm.own_pid_domain(),
             "kind": "interactive", "entrypoint": "claude-vscode", "status": "busy"}
    path = registry / f"{pid}.json"
    path.write_text(json.dumps(entry))
    record("tab", parent="desk", kind="branch", status="done")
    assert rs.local_live(state) == {"claude": 1, "codex": 0}
    path.write_text(json.dumps(dict(entry, procStart="0")))
    assert rs.local_live(state) == {"claude": 0, "codex": 0}


def test_process_sampling_failure_and_bad_state_are_unknown(lines, monkeypatch):
    state, _processes, record, _runner, _claim = lines
    monkeypatch.setattr(sm, "proc_map", PROC_MAP)

    def fail(*args, **kwargs):
        raise OSError("ps unavailable")

    monkeypatch.setattr(sm.subprocess, "run", fail)
    record("tab", parent="desk", status="done")
    assert rs.local_live(state) == {"claude": None, "codex": None}
    monkeypatch.setattr(sm, "proc_map", lambda **kw: {})
    (state / "broken.json").write_text("{")
    assert rs.local_live(state) == {"claude": None, "codex": None}


def test_old_snapshot_does_not_reuse_admission_count_as_display_count():
    now = time.time()
    old = rs.env_cell("peer", {"ts": now, "live_claude": 5, "live_codex": 1}, now, False)
    assert old["live_claude"] is None and old["live_codex"] is None
    new = rs.env_cell("peer", {"ts": now, "live_claude": 5, "live_codex": 1,
                               "running_lines": {"claude": 2, "codex": 1}}, now, False)
    assert (new["live_claude"], new["live_codex"]) == (2, 1)


def test_ps_error_and_unreadable_state_are_unknown_but_missing_state_is_zero(lines, monkeypatch):
    state, _processes, record, _runner, _claim = lines
    record("line", parent="desk", status="done")
    monkeypatch.setattr(sm, "proc_map", PROC_MAP)
    monkeypatch.setattr(sm.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess(a, 1, "", "ps failed"))
    assert rs.local_live(state) == {"claude": None, "codex": None}
    assert PROC_MAP() == {}, "其他调用方默认保持采集失败回空表的行为"
    assert rs.local_live(state / "missing") == {"claude": 0, "codex": 0}
    monkeypatch.setattr(sm, "proc_map", lambda **kw: {})
    if os.geteuid() != 0:
        state.chmod(0)
        try:
            assert rs.local_live(state) == {"claude": None, "codex": None}
        finally:
            state.chmod(0o700)


@pytest.mark.parametrize("from_facts", [False, True])
@pytest.mark.parametrize("sampling_failed", [False, True])
def test_json_full_reuses_one_count_even_when_no_sessions_match(lines, tmp_path, monkeypatch, capsys,
                                                              from_facts, sampling_failed):
    import session_board as sb
    import eeg_enrich

    state, processes, record, _runner, claim = lines
    claim("desk")
    record("desk-next", parent="desk", kind="relay", status="done", started=100)
    record("tab", parent="desk-next", kind="branch", status="done", started=200)
    processes.update({"desk-next": {"pid": 12}, "tab": {"pid": 13}})
    facts = tmp_path / "facts.json"
    facts.write_text(json.dumps({"version": 1, "sessions": []}))
    argv = ["session_board.py", "--json-full", "--read-only"]
    argv += ["--facts", str(facts)] if from_facts else ["--grep", "never-match", "--top", "1"]
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setattr(sb, "iter_sessions", lambda **kwargs: [])
    process_calls = []

    class Unavailable(dict):
        unavailable = True
        unreadable = {}

    def sample_processes(**kwargs):
        process_calls.append(1)
        if sampling_failed:
            if kwargs.get("strict"):
                raise OSError("process sample failed")
            return Unavailable()
        return processes

    monkeypatch.setattr(sm, "proc_map", sample_processes)
    monkeypatch.setattr(eeg_enrich, "proc_map", sample_processes)
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", ss.SCAN_CACHE_FLUSH_EVERY_S)
    for name in ("usage_snapshot", "wsl_stats", "ona_env_lifetime", "ona_pat_expiry"):
        monkeypatch.setattr(sb, name, lambda: None)
    monkeypatch.setattr(sb, "weekly_engine_usage", lambda usage: {})
    me = "11111111-1111-4111-8111-111111111111"
    peer = "22222222-2222-4222-8222-222222222222"
    monkeypatch.setenv("CC_AUTO_HANDOFF_ENV_ID", me)
    monkeypatch.setenv("CC_AUTO_HANDOFF_PEERS", peer)
    monkeypatch.setattr(rs, "latest_env", lambda *a: None)
    monkeypatch.setattr(sm, "week_pace", lambda **kw: {})
    local_live = rs.local_live
    calls = []

    def sample(*args, **kwargs):
        calls.append(1)
        return local_live(*args, **kwargs)

    monkeypatch.setattr(rs, "local_live", sample)
    assert sb.main() == 0
    output = json.loads(capsys.readouterr().out)
    assert output["sessions"] == []
    expected = {"claude": None, "codex": None} if sampling_failed else {"claude": 1, "codex": 0}
    assert output["running_lines"] == expected
    cell = output["envs"]["cells"][0]
    assert (cell["live_claude"], cell["live_codex"]) == (expected["claude"], expected["codex"])
    assert calls == [1], "顶栏与底部消费同一次计数，空搜索/截断帧也不漏派线"
    assert process_calls == [1], "复用回填会话指标时采集的完整进程表；facts路径也只采一次"


@pytest.mark.parametrize("bad_sid,good_tab", [("", True), ("foreign", True), ("tab", True), ("tab", False)])
def test_unreadable_registry_only_blocks_candidate_without_verified_record(lines, tmp_path, monkeypatch,
                                                                          bad_sid, good_tab):
    state, _processes, record, runner, _claim = lines
    monkeypatch.setattr(sm, "proc_map", PROC_MAP)
    registry = tmp_path / "sessions"
    registry.mkdir()
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(registry))
    record("tab", parent="desk", status="done")

    def entry(pid, sid, domain):
        start = process_start(pid)
        return {"pid": pid, "sessionId": sid, "procStart": start, "pidDomain": domain,
                "kind": "interactive", "entrypoint": "claude-vscode", "status": "idle"}

    if good_tab:
        pid = runner("accepted")
        (registry / f"{pid}.json").write_text(json.dumps(entry(pid, "tab", sm.own_pid_domain())))
    if bad_sid:
        pid = runner("foreign-domain")
        (registry / f"{pid}.json").write_text(json.dumps(entry(pid, bad_sid, "different-domain")))
    else:
        (registry / "not-a-pid.json").write_text("{}")
    expected = {"claude": 1, "codex": 0} if good_tab else {"claude": None, "codex": None}
    assert rs.local_live(state) == expected


def test_reusing_empty_process_sample_preserves_failure_and_does_not_resample(lines, monkeypatch):
    state, _processes, record, _runner, _claim = lines
    record("tab", parent="desk", status="done")

    def no_resample(**kwargs):
        pytest.fail("传入完整快照后不应再次采样")

    monkeypatch.setattr(sm, "proc_map", no_resample)
    assert rs.local_live(state, processes={}) == {"claude": 0, "codex": 0}
    failed = sm.ProcessMap()
    failed.unavailable = True
    assert rs.local_live(state, processes=failed) == {"claude": None, "codex": None}
    assert json.loads(json.dumps(failed)) == {}, "Python采样状态不能成为JSON映射中的会话键"


def test_excluded_orchestrator_remote_and_codex_are_not_cli_error_candidates(lines, monkeypatch):
    state, _processes, record, runner, claim = lines
    claim("desk")
    record("desk-next", parent="desk", kind="relay", status="done")
    record("remote", parent="desk", status="remote")
    record("codex", parent="desk", engine="codex", status="running", pid=runner("codex"))
    record("tab", parent="desk", status="done")
    processes = sm.ProcessMap()
    processes["tab"] = {"pid": 12}
    processes.unreadable = {sid: "foreign record" for sid in ("desk-next", "remote", "codex", "manual")}
    assert rs.local_live(state, processes=processes) == {"claude": 1, "codex": 1}


def test_registry_read_failure_preserves_default_argv_fallback(lines, tmp_path, monkeypatch):
    if os.geteuid() == 0:
        pytest.skip("权限用例要求非root用户")
    _state, _processes, _record, runner, _claim = lines
    registry = tmp_path / "blocked-sessions"
    registry.mkdir()
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(registry))
    pid = runner("argv-fallback")
    stdout = f"{pid} 1024 00:01 /x/native-binary/claude --resume tab\n"
    monkeypatch.setattr(sm.subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, stdout, ""))
    registry.chmod(0)
    try:
        processes = PROC_MAP()
        assert processes["tab"]["pid"] == pid
        assert processes.unavailable is True
    finally:
        registry.chmod(0o700)
