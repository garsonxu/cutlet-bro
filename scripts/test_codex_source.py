"""Codex本机记录接入同一快照；进程重判、接力与归档的回归。"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest

import eeg
import platform_compat
import eeg_enrich as enrich
import session_board as board
import session_source as source
import session_state as ss


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    state, runs = tmp_path / "state", tmp_path / "runs"
    state.mkdir()
    runs.mkdir()
    monkeypatch.setenv("CUTLET_CODEX_STATE_DIR", str(state))
    monkeypatch.setenv("CUTLET_CODEX_RUNS_DIR", str(runs))
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(state))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "projects" / "*" / "*.jsonl"))
    return state, runs


def record(dirs, sid="child", at=None, **changes):
    state, _ = dirs
    at = time.time() if at is None else at
    doc = dict(engine="codex", run="line-1a2b3c4d", thread_id="thread-other-id",
               parent="parent", title="Codex线", opening="完整开场白", cwd="/w/hub",
               started=at - 60, ended=None, pid=0, status="running", report="")
    doc.update(changes)
    path = state / f"{sid}.json"
    path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    os.utime(path, (at, at))
    return doc


def write_rollout(sessions, run_dir, name="a", model="gpt-6.1-sol", points=None):
    """纯合成rollout，不含正文、账号或凭据；含空info和重复累计通知。"""
    rows = [dict(type="session_meta", payload=dict(cwd=str(run_dir / "hub"))),
            dict(type="turn_context", payload=dict(model=model)),
            dict(type="event_msg", payload=dict(type="token_count", info=None))]
    for at, i, cached, output in points or [(time.time(), 1000, 800, 100)]:
        usage = dict(input_tokens=i, cached_input_tokens=cached, output_tokens=output,
                     reasoning_output_tokens=output, cache_write_input_tokens=123, total_tokens=i + output)
        rows.append(dict(type="event_msg", timestamp=datetime.fromtimestamp(at, timezone.utc).isoformat(),
                         payload=dict(type="token_count", info=dict(total_token_usage=usage))))
    rows.append(dict(type="event_msg", payload=dict(type="token_count", info=None)))
    path = sessions / "2026" / "11" / "09" / f"rollout-{name}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    return path


def finish_usage(dirs, tmp_path, monkeypatch, *, models=("gpt-6.1-sol",), points=None, sid="child", **changes):
    import codex_usage as cu
    now = time.time()
    doc = record(dirs, sid, status="done", ended=now, **changes)
    sessions = tmp_path / "sessions"
    for n, model in enumerate(models):
        write_rollout(sessions, dirs[1] / doc["run"], name=str(n), model=model, points=points)
    usage = cu.materialize(sessions, dirs[1] / doc["run"], dirs[0] / f"{sid}.usage.json", doc["started"], now)
    return usage


@pytest.mark.parametrize("state", [ss.RUN, ss.STALLED])
@pytest.mark.parametrize("entry", ["enrich", "reclassify"])
def test_codex_process_reclassification_is_skipped(dirs, monkeypatch, state, entry):
    row = source.info_from_facts({"id": "child"}, time.time())
    row.source = "codex"
    row.state, row.mtime = state, time.time() - 4000
    # Claude注册表即使碰巧有同ID，也不能回填或按它改判。
    monkeypatch.setattr(enrich, "proc_map", lambda **kw: {"child": {}})
    monkeypatch.setattr(enrich, "last_registry_unreadable", lambda: {"child": "wrong-engine"})
    monkeypatch.setattr(enrich, "looks_live", lambda *a, **kw: pytest.fail("读取了Claude transcript"))
    if entry == "enrich":
        eeg._enrich_proc([row])
    else:
        eeg._reclassify_with_proc([row])
    assert row.state == state
    assert not row.perm_blind and row.pid == 0 and not row.cli_unreadable
    assert row.bucket == (ss.BUCKET_BUSY if state == ss.RUN else ss.BUCKET_READY)


def test_record_fields_and_activity_sources(dirs):
    import codex_source as cx
    now = time.time()
    doc = record(dirs, at=now - 90)
    state, runs = dirs
    run = runs / doc["run"]
    run.mkdir()
    paths = [state / "child.line.json", run / "events.jsonl", run / "events.r1.jsonl"]
    for i, path in enumerate(paths):
        path.write_text("{}\n")
        os.utime(path, (now - 80 + i * 10,) * 2)
    facts = cx.codex_facts(now=now)
    assert facts == [dict(cost_usd=None, own_cost_usd="", engine_run_dir=str(run), id="child", name=doc["title"], running=False, pending="",
                          last_active=now - 60, last_role="assistant", first_message=doc["opening"],
                          cwd=doc["cwd"], started=doc["started"], cancelled=False)]
    # 三种mtime都可成为最新；续跑事件也算。
    for path in [*paths, state / "child.json"]:
        os.utime(path, (now,) * 2)
        assert cx.codex_facts(now=now)[0]["last_active"] == now
        os.utime(path, (now - 100,) * 2)
    infos = cx.codex_infos(now=now)
    assert infos[0].source == "codex" and infos[0].project_dir == "" and infos[0].pid == 0
    assert infos[0].state == ss.TAKEOVER
    assert not source.check_facts(facts[0])


def test_last_cumulative_usage_and_cache_subsets(tmp_path):
    import codex_source as cx
    import codex_usage as cu
    sessions, run = tmp_path / "sessions", tmp_path / "runs" / "line-12345678"
    write_rollout(sessions, run, points=[(10, 1000, 800, 100), (20, 2000, 1500, 200), (21, 2000, 1500, 200)])
    got = cu.collect_usage(sessions, run)
    assert got["models"] == {"gpt-6.1-sol": dict(input_tokens=2000, cached_input_tokens=1500, output_tokens=200)}
    assert got["rollout_files"] == 1 and got["read_at"] > 0
    assert len(got["events"]) == 2
    assert cx.usage_cost(got["models"]) == pytest.approx(0.00315)


def test_multiple_rollouts_include_review_but_not_neighbour(tmp_path):
    import codex_usage as cu
    sessions, run = tmp_path / "sessions", tmp_path / "runs" / "line-12345678"
    for n, name in enumerate((run.name, run.name, run.name + "-r1", run.name + "0", "line-other")):
        write_rollout(sessions, run.with_name(name), name=str(n))
    got = cu.collect_usage(sessions, run)
    assert got["rollout_files"] == 3
    assert got["models"]["gpt-6.1-sol"]["input_tokens"] == 3000



def test_collect_skips_fifo_and_symlinked_rollouts(tmp_path):
    """codex能在会话目录里放FIFO或链接：采集不能挂住，也不能跟着链接读别处的文件。"""
    import codex_usage as cu
    sessions, run = tmp_path / "sessions", tmp_path / "runs" / "line-12345678"
    real = write_rollout(sessions, run)
    elsewhere = write_rollout(tmp_path / "elsewhere", run, name="outside")
    os.symlink(elsewhere, real.with_name("rollout-link.jsonl"))
    os.mkfifo(real.with_name("rollout-fifo.jsonl"))
    got = cu.collect_usage(sessions, run)
    assert got["rollout_files"] == 1 and got["models"]["gpt-6.1-sol"]["input_tokens"] == 1000


def test_run_dir_prefers_new_root_then_old(tmp_path, monkeypatch):
    """双根：按运行名先找新根、再找旧根，都没有时取新根；CUTLET_CODEX_RUNS_DIR只认一个根。"""
    import codex_source as cx
    new, old = tmp_path / "new", tmp_path / "old"
    (new / "line-both").mkdir(parents=True)
    (old / "line-both").mkdir(parents=True)
    (old / "line-old").mkdir()
    monkeypatch.setattr(cx, "NEW_RUNS_ROOT", new)
    monkeypatch.setattr(cx, "OLD_RUNS_ROOT", old)
    monkeypatch.delenv("CUTLET_CODEX_RUNS_DIR", raising=False)
    roots = cx._runs_roots()
    assert cx._run_dir(roots, "line-both") == new / "line-both"
    assert cx._run_dir(roots, "line-old") == old / "line-old"
    assert cx._run_dir(roots, "line-none") == new / "line-none"
    monkeypatch.setenv("CUTLET_CODEX_RUNS_DIR", str(old))
    assert cx._run_dir(cx._runs_roots(), "line-both") == old / "line-both"
    assert cx._run_dir(cx._runs_roots(tmp_path / "x"), "line-both") == tmp_path / "x" / "line-both"

def test_unknown_model_makes_whole_line_unpriced(dirs, tmp_path, monkeypatch):
    import codex_source as cx
    usage = finish_usage(dirs, tmp_path, monkeypatch, models=("gpt-6.1-sol", "unpriced-model"))
    assert usage["unknown_models"] == ["unpriced-model"]
    assert cx.usage_cost(usage["models"]) is None
    assert cx.codex_infos()[0].own_cost_usd is None


def test_running_and_resumed_line_do_not_show_previous_usage(dirs, tmp_path, monkeypatch):
    import codex_source as cx
    finish_usage(dirs, tmp_path, monkeypatch)
    assert cx.codex_infos()[0].own_cost_usd == pytest.approx(0.00148)
    record(dirs, status="running", pid=4242)
    monkeypatch.setattr(cx, "_running", lambda *a: True)
    assert cx.codex_infos()[0].own_cost_usd == ""
    week = cx.codex_week_usage(0)
    assert week["tokens"] == 0 and week["excluded_running_lines"] == 1
    # 同一run续跑结束，新一轮ended与旧文件不符，必须等新物化。
    record(dirs, status="done", ended=time.time() + 10)
    monkeypatch.setattr(cx, "_running", lambda *a: False)
    assert cx.codex_infos()[0].own_cost_usd == ""


def test_week_splits_cumulative_counters_at_event_timestamp(dirs, tmp_path, monkeypatch):
    import codex_source as cx
    finish_usage(dirs, tmp_path, monkeypatch, points=[
        (99, 1000000, 600000, 1000), (100, 1400000, 800000, 2000),
        (101, 1400000, 800000, 2000), (201, 1500000, 800000, 2100)])
    week = cx.codex_week_usage(100, now=200)
    assert (week["input_tokens"], week["cached_input_tokens"], week["output_tokens"]) == (400000, 200000, 1000)
    assert week["cost_usd"] == pytest.approx(0.43)
    assert week["tokens"] == 401000
    assert week["lines"] == 1 and week["rollout_files"] == 1


def test_week_without_price_or_materialization_is_not_zero(dirs, tmp_path, monkeypatch):
    import codex_source as cx
    finish_usage(dirs, tmp_path, monkeypatch, models=("unpriced-model",))
    assert cx.codex_week_usage(0)["cost_usd"] is None
    assert cx.codex_week_usage(0)["unknown_models"] == ["unpriced-model"]
    record(dirs, "missing", status="failed", ended=time.time())
    assert cx.codex_week_usage(0)["missing_lines"] == 1


def test_unpriced_model_outside_week_does_not_hide_current_week_price(dirs, tmp_path):
    import codex_source as cx
    import codex_usage as cu
    doc = record(dirs, status="done", ended=time.time())
    sessions, run = tmp_path / "sessions", dirs[1] / doc["run"]
    write_rollout(sessions, run, "old", "unpriced-model", [(99, 1000, 800, 100)])
    write_rollout(sessions, run, "new", points=[(100, 1000, 800, 100)])
    cu.materialize(sessions, run, dirs[0] / "child.usage.json", doc["started"], doc["ended"])
    assert cx.codex_infos()[0].own_cost_usd is None
    week = cx.codex_week_usage(100, now=101)
    assert week["unknown_models"] == [] and week["cost_usd"] == pytest.approx(0.00148)


def test_rollout_without_usage_prevents_a_partial_line_estimate(dirs, tmp_path):
    import codex_source as cx
    import codex_usage as cu
    doc = record(dirs, status="done", ended=time.time())
    sessions, run = tmp_path / "sessions", dirs[1] / doc["run"]
    write_rollout(sessions, run, "complete")
    path = write_rollout(sessions, run, "incomplete", "unpriced-model")
    path.write_text("\n".join(path.read_text().splitlines()[:3]) + "\n")
    usage = cu.materialize(sessions, run, dirs[0] / "child.usage.json", doc["started"], doc["ended"])
    assert usage["unknown_models"] == ["unpriced-model"]
    assert usage["errors"] == ["missing_rollout_usage"]
    assert cx.codex_infos()[0].own_cost_usd is None
    assert cx.codex_week_usage(0)["cost_usd"] is None


def test_invalid_usage_is_not_a_partial_zero_or_a_partial_estimate(dirs, tmp_path):
    import codex_source as cx
    import codex_usage as cu
    doc = record(dirs, status="failed", ended=time.time())
    sessions, run = tmp_path / "sessions", dirs[1] / doc["run"]
    path = write_rollout(sessions, run)
    bad = dict(type="event_msg", timestamp="2026-11-09T00:00:00Z", payload=dict(type="token_count",
               info=dict(total_token_usage=dict(input_tokens=True, cached_input_tokens=0, output_tokens=0))))
    with path.open("a") as f:
        f.write(json.dumps(bad) + "\n")
    usage = cu.materialize(sessions, run, dirs[0] / "child.usage.json", doc["started"], doc["ended"])
    assert usage["errors"] == ["invalid_rollout_usage"]
    assert cx.codex_infos()[0].own_cost_usd is None
    week = cx.codex_week_usage(0)
    assert week["missing_lines"] == 1 and week["cost_usd"] is None


def test_bad_or_stale_state_does_not_break_weekly_snapshot(dirs):
    import codex_source as cx
    now = time.time()
    record(dirs, "bad", run=123, status="done", ended="invalid")
    record(dirs, "old", at=now - 10000, status="running")
    assert cx.codex_week_usage(now - 100)["missing_lines"] == 1
    assert all(row.own_cost_usd == "" for row in cx.codex_infos())


def test_readers_never_collect_or_sudo(dirs, tmp_path, monkeypatch):
    import codex_source as cx
    import codex_usage as cu
    finish_usage(dirs, tmp_path, monkeypatch)
    def forbidden(*a, **kw):
        pytest.fail("看板调用了采集或子进程")
    def readonly_probe(argv):
        # darwin上platform_compat只能经系统命令读进程与开机信息：ps、lsof，以及只读形式的sysctl -n <名字>。
        if sys.platform != "darwin" or not argv:
            return False
        if argv[0] in ("ps", "lsof"):
            return True
        return argv[0] == "sysctl" and len(argv) == 3 and argv[1] == "-n" and "=" not in argv[2]
    def readonly_ps(original):
        def guarded(argv, *args, **kwargs):
            if readonly_probe(argv):
                return original(argv, *args, **kwargs)
            return forbidden(argv, *args, **kwargs)
        return guarded
    monkeypatch.setattr(cu, "collect_usage", forbidden)
    monkeypatch.setattr(subprocess, "run", readonly_ps(subprocess.run))
    monkeypatch.setattr(subprocess, "Popen", readonly_ps(subprocess.Popen))
    assert cx.codex_infos()[0].own_cost_usd == pytest.approx(0.00148)
    assert cx.codex_week_usage(0)["input_tokens"] == 1000


def test_materialization_permission_fallback_is_once_and_readable(dirs, tmp_path, monkeypatch):
    import codex_usage as cu
    run = dirs[1] / "line-12345678"
    write_rollout(tmp_path / "sessions", run)
    usage = cu.collect_usage(tmp_path / "sessions", run)
    calls = []
    def denied(*a):
        raise PermissionError("synthetic")
    def privileged(argv, **kw):
        calls.append(argv)
        # ：以codex身份、经stdin交脚本，不以root去读codex的会话目录。
        assert argv[:6] == ["sudo", "-n", "runuser", "-u", "codex", "--"]
        assert argv[7:10] == ["-I", "-", "collect"] and "--output" not in argv
        assert kw["cwd"] == "/" and "def collect_usage" in kw["stdin"].read()
        return subprocess.CompletedProcess(argv, 0, json.dumps(usage), "")
    monkeypatch.setattr(cu, "collect_usage", denied)
    monkeypatch.setattr(subprocess, "run", privileged)
    output = dirs[0] / "child.usage.json"
    cu.materialize(tmp_path / "sessions", run, output, 1, 2)
    cu.materialize(tmp_path / "sessions", run, output, 1, 2)
    assert len(calls) == 1 and output.stat().st_mode & 0o777 == 0o644


@pytest.mark.parametrize("flag", ["--json", "--json-full"])
@pytest.mark.parametrize("case,expected", [("missing", ""), ("unknown", None), ("zero", 0.0)])
def test_json_distinguishes_unmaterialized_unpriced_and_zero(dirs, tmp_path, monkeypatch, capsys, flag, case, expected):
    if case == "missing":
        record(dirs)
    else:
        finish_usage(dirs, tmp_path, monkeypatch, models=("unpriced-model" if case == "unknown" else "gpt-6.1-sol",),
                     points=[(time.time(), 0, 0, 0)])
    monkeypatch.setattr(board, "usage_snapshot", lambda: None)
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", flag, "--read-only"])
    assert board.main() == 0
    data = json.loads(capsys.readouterr().out)
    rows = data if flag == "--json" else data["sessions"]
    assert rows[0]["own_cost_usd"] == expected
    assert type(rows[0]["own_cost_usd"]) is type(expected)


def test_weekly_engine_comparison_never_changes_claude_budget(dirs, tmp_path, monkeypatch, capsys):
    finish_usage(dirs, tmp_path, monkeypatch, points=[(time.time(), 1000000000, 0, 1000000)])
    usage = dict(budget_usd=2000, week_cost_usd=42, week_pct=2.1, today_usd=5,
                 cost_k=0.5, est_by_model={"claude-example": dict(i=100, cr=200, cw=300, o=400, usd=84)})
    monkeypatch.setattr(board, "usage_snapshot", lambda: usage)
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", "--json-full", "--read-only"])
    assert board.main() == 0
    data = json.loads(capsys.readouterr().out)
    assert data["usage"] == usage
    comparison = data["weekly_engine_usage"]
    assert comparison["claude-code"]["tokens"] == 1000
    assert comparison["claude-code"]["cost_usd"] == 84  # 完整目录价，不乘K
    assert comparison["codex"]["cost_usd"] == 2010
    import system_metrics as sm
    assert comparison["week_start_ts"] == sm.week_window()[0]
    assert data["usage"]["week_cost_usd"] == 42 and data["usage"]["week_pct"] == 2.1


def test_filters_defaults_and_unreadable_run(dirs, monkeypatch):
    import codex_source as cx
    now = time.time()
    record(dirs, "old", at=now - 7200)
    record(dirs, "cc", engine=None)
    cc = dirs[0] / "cc.json"
    cc.write_text('{"title": "Claude"}')  # 没有engine的旧记录不收
    doc = record(dirs)
    del doc["opening"]
    del doc["thread_id"]
    (dirs[0] / "child.json").write_text(json.dumps(doc))
    assert [f["id"] for f in cx.codex_facts(now=now, window_min=30)] == ["child"]
    assert len(cx.codex_facts(now=now, window_min=0)) == 2
    assert len(cx.codex_infos(now=now, window_min=30)) == 1
    assert [s.session_id for s in ss.iter_sessions(window_min=30, write_back=False)] == ["child"]
    # 运行目录不存在，或拒绝枚举，都保留记录mtime；显式参数优先于环境变量。
    assert cx.codex_facts(dirs[0], dirs[1] / "absent", now, 30)[0]["first_message"] == ""
    original = Path.glob
    def denied(path, pattern):
        if path.parent == dirs[1]:
            raise PermissionError("test")
        return original(path, pattern)
    monkeypatch.setattr(Path, "glob", denied)
    assert cx.codex_facts(now=now, window_min=30)[0]["id"] == "child"
    assert cx.codex_facts(dirs[0] / "absent", now=now) == []


def test_pid_identity_and_status(dirs):
    import codex_source as cx
    with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "_run", "child"],
                          env={**os.environ, "HOME": str(dirs[0].parent / "home"),
                               "CLAUDE_CONFIG_DIR": str(dirs[0].parent / "claude")}) as proc:
        try:
            # Popen返回时进程argv可能还是空的（内核在exec里先放掉vfork的父进程、后填参数区，实测约1%）：
            # 此刻 _running 读到空命令行会判进程不在，首轮 running 断言偶发红。
            # 与 test_running_lines.py 的 runner 同因同解：等参数区可读再进循环。
            deadline = time.monotonic() + 5
            while b"child" not in (platform_compat.proc_argv(proc.pid) or []) \
                    and time.monotonic() < deadline:
                time.sleep(0.005)
            for status, sid, expected in [("starting", "child", True), ("running", "child", True),
                                          ("done", "child", False), ("failed", "child", False),
                                          ("running", "different-child", False)]:
                record(dirs, pid=proc.pid, status=status)
                if sid != "child":
                    (dirs[0] / "child.json").rename(dirs[0] / f"{sid}.json")
                fact = cx.codex_facts()[0]
                assert fact["running"] is expected
                assert fact["last_role"] == ("tool" if expected else "assistant")
                if expected:
                    rows = cx.codex_infos()
                    eeg._enrich_proc(rows)
                    eeg._reclassify_with_proc(rows)
                    assert rows[0].state == ss.RUN and not rows[0].perm_blind
            # 活进程的argv缺_run也不能认成Codex运行器。
            record(dirs, "different-child", pid=os.getpid())
            assert not cx.codex_facts()[0]["running"]
        finally:
            proc.terminate()
            proc.wait()
    record(dirs, "different-child", pid=proc.pid)
    assert not cx.codex_facts()[0]["running"]


@__import__("pytest").mark.skipif(not any((_p / "tools/spawn-session.py").is_file() for _p in Path(__file__).resolve().parents),
                                     reason="需要宿主仓库的 tools/spawn-session.py")
def test_iter_sessions_branch_and_grep(dirs, tmp_path, monkeypatch):
    now = time.time()
    parent = "12345678-1234-1234-1234-123456789abc"
    child = "87654321-4321-4321-4321-cba987654321"
    handoff = str(tmp_path / "handoff-codex.md")
    spec = importlib.util.spec_from_file_location("spawn_codex_test", Path(__file__).resolve().parents[3] / "tools/spawn-session.py")
    spawn = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(spawn)
    monkeypatch.setattr(spawn, "claim_dispatch", lambda *a: None)
    opening = spawn.build_prompt(None, handoff, parent, spawn.BRANCH, str(tmp_path / "report-codex.md"))
    assert len(opening) > source.FIRST_PROMPT_MAX
    record(dirs, child, opening=opening, at=now)
    a = source.info_from_facts(dict(id=parent, last_role="assistant", last_active=now - 60), now)
    a.handoff_writes = [handoff]
    transcript = tmp_path / "claude.jsonl"
    transcript.write_text("")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(transcript))
    monkeypatch.setattr(ss, "scan_session", lambda *args, **kw: a)
    rows = ss.iter_sessions(window_min=30, write_back=False)
    by = {s.session_id: s for s in rows}
    b = by[child]
    assert b.handoff_ref == handoff and b.handoff_parent_hint == parent and b.handoff_branch_prefix
    assert b.branch_of == parent and b.chain_parent == parent
    assert not a.superseded_by and not ss.closed_by_handoff(a)
    assert a.source == "cc" and b.worktree == "" and b.virtual_group == ""
    monkeypatch.setattr(ss, "said_refresh", lambda *a: {})
    monkeypatch.setattr(ss, "said_search", lambda *a: [])
    assert [s.session_id for s in ss.iter_sessions(grep="Codex线", write_back=False)] == [child]
    ss.set_group(child, "测试组")
    assert next(s for s in ss.iter_sessions(write_back=False) if s.session_id == child).group == "测试组"


def test_trash_and_auto_archive_skip_codex(dirs, monkeypatch, capsys):
    old = time.time() - 100 * 86400
    rows = []
    for sid in ("cc", "codex"):
        row = source.info_from_facts(dict(id=sid, last_role="assistant", last_active=old), time.time())
        row.source = sid
        row.manual_done = True
        row.state, row.bucket = ss.DONE, ss.BUCKET_DONE
        row.virtual_group = ss.VG_HEADLESS
        rows.append(row)
    monkeypatch.setattr(board, "iter_sessions", lambda **kw: rows)
    monkeypatch.setattr(board, "looks_live", lambda *a, **kw: False)
    # main会打开周期写盘；测试结束时恢复，避免污染后续缓存用例。
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", "--trash-stale", "60"])
    assert board.main() == 0
    result = json.loads(capsys.readouterr().out)
    assert [r["session_id"] for r in result["candidates"]] == ["cc"]
    assert result["candidates_machine"] == []
    assert board.auto_archive_skip(rows[1], time.time(), 1, set(), set())
    assert not board.auto_archive_skip(rows[0], time.time(), 1, set(), set())


def test_codex_manual_done(dirs):
    import codex_source as cx
    record(dirs, status="done")
    ss.set_done("child", True)
    rows = cx.codex_infos()
    eeg._enrich_proc(rows)
    assert rows[0].manual_done and rows[0].state == ss.DONE and rows[0].bucket == ss.BUCKET_DONE


def test_codex_report_read_closes_line(dirs, tmp_path):
    import hashlib
    report = tmp_path / "report-codex.md"
    report.write_text("回报：h\n状态：完成\n", encoding="utf-8")
    record(dirs, status="done", report=str(report))
    reads = dirs[0] / "reads"
    reads.mkdir()
    (reads / "child.json").write_text(json.dumps(dict(
        report=str(report), sha=hashlib.sha256(report.read_bytes()).hexdigest()[:16], read_at=time.time())))
    rows = ss.iter_sessions(write_back=False)
    eeg._enrich_proc(rows)
    assert len(rows) == 1 and rows[0].source == "codex"
    assert rows[0].report_state == "read" and ss.closed_by_report(rows[0])
    assert rows[0].bucket == ss.BUCKET_DONE


@pytest.mark.parametrize("status,read,running,closed", [
    ("完成", True, False, True),
    ("等拍板", True, False, False),       # 要留在总台的拍板清单里
    ("未完成", True, False, False),
    ("阻塞", True, False, False),
    ("未完成（兜底）", True, False, False),
    ("", True, False, False),             # 没写状态行：读不出终态，不关
    ("完成", False, False, False),        # 派出者还没读：回报要留在未读里
    ("完成", True, True, False),          # 进程还活着
])
def test_codex_auto_close_only_on_finished_read_report_and_exited_process(
        dirs, tmp_path, monkeypatch, status, read, running, closed):
    """Codex线与Claude线同一口径（`closed_by_report`）：回报状态是「完成」、派出者读过、进程已退出才了结。
    其余一律不关，看板照常显示；「等拍板」尤其要留在拍板清单里。"""
    import hashlib
    report = tmp_path / "report-codex.md"
    report.write_text(f"回报：h\n状态：{status}\n" if status else "回报：h\n", encoding="utf-8")
    record(dirs, status="running" if running else "done", pid=4242 if running else 0, report=str(report))
    if running:
        import codex_source as cx
        monkeypatch.setattr(cx, "_running", lambda pid, sid: True)
    if read:
        reads = dirs[0] / "reads"
        reads.mkdir()
        (reads / "child.json").write_text(json.dumps(dict(
            report=str(report), sha=hashlib.sha256(report.read_bytes()).hexdigest()[:16], read_at=time.time())))
    rows = ss.iter_sessions(write_back=False)
    eeg._enrich_proc(rows)
    assert len(rows) == 1 and rows[0].source == "codex"
    assert ss.closed_by_report(rows[0]) is closed
    assert (rows[0].bucket == ss.BUCKET_DONE) is closed


@pytest.mark.parametrize("raw,expected", [(None, None), (0, 0.0), (3.125, 3.125),
    (-1, None), (True, None), ("3.2", None), (float("nan"), None), (float("inf"), None), (10 ** 400, None)])
def test_codex_engine_cost_and_run_dir(dirs, raw, expected):
    import codex_source as cx
    record(dirs)
    (dirs[0] / "child.out").write_text(json.dumps({"type": "result", "subtype": "success",
        "is_error": False, "num_turns": 2, "result": "完成", "total_cost_usd": raw}) + "\n")
    row = cx.codex_infos()[0]
    assert row.engine == "codex" and row.as_dict()["engine"] == "codex"
    assert row.cost_usd == expected
    assert row.as_dict()["engine_run_dir"] == str(dirs[1] / "line-1a2b3c4d")
    assert "source" not in row.as_dict()
    eeg._enrich_cost([row], {row.session_id: 999})
    assert row.cost_usd == expected, "不能用同ID的Claude transcript估算覆盖流水线累计成本"


@pytest.mark.parametrize("flag", ["--json", "--json-full"])
def test_cli_rows_export_engine_and_codex_cost(dirs, monkeypatch, capsys, flag):
    record(dirs)
    (dirs[0] / "child.out").write_text(json.dumps({"type": "result", "subtype": "success",
        "is_error": False, "num_turns": 2, "result": "完成", "total_cost_usd": 1.25}) + "\n")
    monkeypatch.setattr(board, "usage_snapshot", lambda: {"est_by_session": {"child": 999}})
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", flag, "--read-only"])
    assert board.main() == 0
    data = json.loads(capsys.readouterr().out)
    rows = data if flag == "--json" else data["sessions"]
    assert len(rows) == 1 and rows[0]["engine"] == "codex"
    assert rows[0]["cost_usd"] == 1.25


def test_engine_wire_profiles_preserve_legacy_consumers(dirs):
    import session_wire as wire
    row = source.info_from_facts({"id": "claude"}, time.time())
    assert row.as_dict()["engine"] == "claude-code"
    assert "engine" not in wire.wire_row(row, time.time(), "board")
    assert "engine" not in wire.wire_row(row, time.time(), "notify")
    doc = wire.wire_row(row, time.time(), "board-engine")
    wire.check_rows([doc], "board-engine")
    assert doc["engine"] == "claude-code"
    assert "engine_run_dir" not in doc and "cost_usd" not in doc


@pytest.mark.parametrize("flag", ["--json", "--json-full"])
@__import__("pytest").mark.skipif(not any((_p / "tools/spawn-session.py").is_file() for _p in Path(__file__).resolve().parents),
                                     reason="需要宿主仓库的 tools/spawn-session.py")
def test_real_producer_result_reaches_board(dirs, tmp_path, monkeypatch, capsys, flag):
    """执行真实的结果序列化与run_child落盘；只替换会外发、花钱的Line工作。"""
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("spawn_cost_producer", root / "tools/spawn-session.py")
    spawn = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(spawn)
    monkeypatch.setattr(spawn, "claim_dispatch", lambda *a: None)
    monkeypatch.setattr(spawn, "STATE_DIR", dirs[0])
    monkeypatch.setattr(spawn, "codex_finish", lambda *a: None)  # 不写回报、不唤醒或外发
    monkeypatch.setenv("CX_RUNS", str(dirs[1]))  # ：单根覆盖，codex_runs.roots()调用时读
    sessions = tmp_path / "sessions"
    sessions.mkdir()
    monkeypatch.setattr(spawn, "CODEX_SESSIONS", str(sessions))
    write_rollout(sessions, dirs[1] / "line-1a2b3c4d", points=[(time.time(), 1000, 800, 100)])
    program = f'''
import importlib.util
spec = importlib.util.spec_from_file_location("codex_result_producer", {str(root / "tools/codex-line.py")!r})
line = importlib.util.module_from_spec(spec)
spec.loader.exec_module(line)
class LocalWork:
    def __init__(self, sid):
        self.cost, self.turns, self.report = 1.25, 2, "synthetic-report"
        self.final_usage = []
        self._stop = line.threading.Event()
    def cleanup_rv(self): pass
    def beat(self, step): pass
    def _beat_loop(self): pass
    def run(self): return "完成"
    def finish(self, status, reason, remaining_reviews=()): return status
line.Line = LocalWork
raise SystemExit(line.main(["child"]))
'''
    record(dirs, argv=[sys.executable, "-c", program], cwd=str(tmp_path), status="starting")
    assert spawn.run_child("child") == 0
    state = json.loads((dirs[0] / "child.json").read_text())
    assert state["status"] == "done" and "total_cost_usd" not in state, state
    result = json.loads((dirs[0] / "child.out").read_text().splitlines()[-1])
    assert result["type"] == "result" and result["total_cost_usd"] == 1.25
    usage = json.loads((dirs[0] / "child.usage.json").read_text())
    assert usage["models"]["gpt-6.1-sol"]["input_tokens"] == 1000
    monkeypatch.setattr(board, "usage_snapshot", lambda: {"est_by_session": {"child": 999}})
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", 0.0)
    monkeypatch.setattr(sys, "argv", ["session_board.py", flag, "--read-only"])
    assert board.main() == 0
    data = json.loads(capsys.readouterr().out)
    rows = data if flag == "--json" else data["sessions"]
    assert len(rows) == 1 and rows[0]["engine"] == "codex"
    assert rows[0]["cost_usd"] == 1.25
    assert rows[0]["own_cost_usd"] == pytest.approx(0.00148)


@__import__("pytest").mark.skipif(not any((_p / "tools/spawn-session.py").is_file() for _p in Path(__file__).resolve().parents),
                                     reason="需要宿主仓库的 tools/spawn-session.py")
def test_collection_failure_does_not_interrupt_pipeline_finish(dirs, tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("spawn_usage_failure", Path(__file__).resolve().parents[3] / "tools/spawn-session.py")
    spawn = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(spawn)
    monkeypatch.setattr(spawn, "claim_dispatch", lambda *a: None)
    monkeypatch.setattr(spawn, "STATE_DIR", dirs[0])
    monkeypatch.setattr(spawn, "CODEX_SESSIONS", str(tmp_path / "not-configured"))
    finished = []
    monkeypatch.setattr(spawn, "codex_finish", lambda *a: finished.append(a[0]))
    result = json.dumps(dict(type="result", subtype="success", total_cost_usd=1.25))
    record(dirs, argv=[sys.executable, "-c", f"print({result!r})"], cwd=str(tmp_path))
    assert spawn.run_child("child") == 0
    state = json.loads((dirs[0] / "child.json").read_text())
    assert state["status"] == "done" and state["own_usage_error"]
    assert not (dirs[0] / "child.usage.json").exists()
    assert finished == ["child"]
    import codex_source as cx
    assert cx.codex_infos()[0].cost_usd == 1.25 and cx.codex_infos()[0].own_cost_usd == ""


@pytest.mark.parametrize("tail", ["", "{", "null\n", "[]\n", "log\n",
    '{"type":"assistant","total_cost_usd":1.25}\n',
    '{"type":"result","total_cost_usd":1.25}\n{"type":'])
def test_unfinished_or_non_result_output_has_no_cost(dirs, tail):
    import codex_source as cx
    record(dirs, total_cost_usd=999)  # 即使旧夹具带这个键，也不能充当stdout的兜底来源。
    (dirs[0] / "child.out").write_text(tail)
    assert cx.codex_infos()[0].cost_usd is None


def test_unreadable_output_has_no_cost(dirs):
    import codex_source as cx
    record(dirs)
    (dirs[0] / "child.out").mkdir()
    assert cx.codex_infos()[0].cost_usd is None


def test_result_after_large_log_and_blank_lines(dirs):
    import codex_source as cx
    record(dirs)
    (dirs[0] / "child.out").write_bytes(b"synthetic progress\n" * 100_000
        + b'{"type":"result","subtype":"success","total_cost_usd":1.25}\n\n')
    assert cx.codex_infos()[0].as_dict()["cost_usd"] == 1.25


def test_local_ops_native_mapping_deduplicates_only_its_native_thread(dirs, monkeypatch):
    import codex_source as cx
    import native_rollouts
    record(dirs, "logical-worker", run=None, execution_capability="local_ops",
           native_worker={"harness":"codex", "id":"native-worker", "env":"fixture"})
    base = cx.codex_facts()[0]
    native = {**base, "id":"native-worker", "name":"duplicate native"}
    other = {**base, "id":"unrelated-native", "name":"unrelated"}
    monkeypatch.setattr(native_rollouts, "native_facts", lambda **kw: [native, other])
    rows = cx.codex_infos()
    assert {row.session_id for row in rows} == {"logical-worker", "unrelated-native"}
    assert next(row for row in rows if row.session_id == "logical-worker").own_cost_usd is None


@pytest.mark.parametrize("capability", ["local_ops", "isolated"])
def test_verified_worker_liveness_reaches_board_and_line_digest(dirs, tmp_path, monkeypatch, capability):
    import codex_source as cx
    import native_rollouts
    import remote_source

    monkeypatch.setattr(native_rollouts, "native_facts", lambda **kw: [])
    monkeypatch.setattr(board.adapter, "hooks", lambda *a: [])
    root = tmp_path / "work"
    (root / "handoffs").mkdir(parents=True)
    (root / "plans").mkdir()
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", str(root))
    monkeypatch.setattr(ss, "_last_work", {"root": ""})
    work = {"root": str(root), "orch_chain": ["parent"], "orch_former": [], "items": []}
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "_run", "child"],
                            env={**os.environ, "HOME": str(tmp_path / "home"),
                                 "CLAUDE_CONFIG_DIR": str(tmp_path / "claude")})
    try:
        deadline = time.monotonic() + 5
        while b"child" not in (platform_compat.proc_argv(proc.pid) or []):
            assert time.monotonic() < deadline
            time.sleep(0.005)
        doc = record(dirs, pid=proc.pid, execution_capability=capability,
                     native_worker={"harness": "codex", "id": "native-child", "env": "fixture"})

        def snapshot(status, pid):
            record(dirs, **{**doc, "status": status, "pid": pid})
            rows = cx.codex_infos()
            rows[0].branch_of = rows[0].chain_parent = "parent"
            rows[0].work_item = "编排会话"
            eeg._enrich_proc(rows)
            return rows[0], board.orch_digest(board.board_rows(rows), work, tabs={"child"}, read_only=True)["lines"][0]

        row, line = snapshot("running", proc.pid)
        assert row.pid == proc.pid and row.live
        # Liveness is verified, but this source has no resource sampler.
        payload = board.board_rows([row])[0]
        assert payload["rss_mb"] is None and payload["cpu_pct"] is None
        text = board.build_parts([row], color=False, term_width=120)[1][0]
        assert "0MB" not in text and "0.0%" not in text
        assert "?" in text and "…" in text
        assert line["live"] and line["state"] == "running" and line["tab"]
        assert remote_source.local_live(dirs[0], root=str(root), processes={}) == {"claude": 0, "codex": 1}
        # A terminal record must not keep a cleanup wrapper live in the board.
        for status in ("done", "failed"):
            row, line = snapshot(status, proc.pid)
            assert row.pid == 0 and not row.live and not line["live"] and line["tab"]
            assert remote_source.local_live(dirs[0], root=str(root), processes={}) == {"claude": 0, "codex": 0}
        # A live unrelated PID cannot stand in for the worker.
        row, line = snapshot("running", os.getpid())
        assert row.pid == 0 and not row.live and not line["live"]
        proc.terminate()
        proc.wait()
        row, line = snapshot("running", proc.pid)
        assert row.pid == 0 and not row.live and not line["live"]
        assert remote_source.local_live(dirs[0], root=str(root), processes={}) == {"claude": 0, "codex": 0}
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait()
