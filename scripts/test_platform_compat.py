"""平台探针：Linux真进程对照旧读法，macOS命令替身，Python下限的可识别输出。"""
from __future__ import annotations

import ast
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading

import pytest

import platform_compat as pc

LINUX = pytest.mark.skipif(sys.platform != "linux", reason="Linux真进程与/proc对照")
START = "Fri Nov  6 03:32:08 2026"
LOCAL_START = "ven.  6 nov. 2026 03:32:08"


def _child_env(home):
    return {**os.environ, "HOME": str(home), "CLAUDE_CONFIG_DIR": str(home / ".claude")}


@pytest.fixture
def children(tmp_path):
    """主线程和另一个仍存活的线程各起一个进程，覆盖只读主线程会漏的孩子。"""
    processes = []
    ready, release = threading.Event(), threading.Event()

    def spawn():
        p = subprocess.Popen([sys.executable, "-c",
                              "import sys; print('ready', flush=True); sys.stdin.read()",
                              "_run", "worker-key"],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=_child_env(tmp_path))
        processes.append(p)
        assert p.stdout.readline() == "ready\n"

    def in_thread():
        try:
            spawn()
        finally:
            ready.set()
        release.wait(10)

    thread = threading.Thread(target=in_thread)
    try:
        spawn()
        thread.start()
        assert ready.wait(5)
        assert len(processes) == 2 and all(p.poll() is None for p in processes)
        yield processes
    finally:
        release.set()
        if thread.ident is not None:
            thread.join(timeout=5)
        for p in processes:
            if p.poll() is None:
                p.kill()
            p.wait(timeout=5)
            p.stdin.close()
            p.stdout.close()


@LINUX
def test_linux_process_fields_match_legacy_readers(children, monkeypatch):
    for pid in [os.getpid(), *(p.pid for p in children)]:
        data = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        fields = data[data.rfind(")") + 2:].split()
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        # stat里的缺页/CPU计数随时增长，全字段解析须对照同一份真实快照。
        # 下面的启动时刻、ppid和argv仍分别读取活进程。
        def same_stat(path, **kwargs):
            assert path == f"/proc/{pid}/stat"
            return io.StringIO(data)

        with monkeypatch.context() as snapshot:
            snapshot.setattr(pc, "open", same_stat, raising=False)
            assert pc.proc_stat_fields(pid) == fields
        assert pc.proc_starttime(pid) == fields[19]
        assert pc.proc_start_matches(pid, fields[19]) is True
        assert pc.proc_start_matches(pid, "different-start") is False
        assert pc.proc_ppid(pid) == int(fields[1])
        assert pc.proc_argv(pid) == args
        assert pc.proc_alive(pid) is True
        assert pc.proc_is_zombie(pid) is (fields[0] == "Z")
        assert pc.proc_cwd(pid) == os.readlink(f"/proc/{pid}/cwd")
    assert pc.proc_ppid(children[0].pid) == os.getpid()
    assert pc.registry_checkable() is True


@LINUX
def test_linux_all_argv_matches_legacy_snapshot(children, monkeypatch):
    # 独立按旧读法取快照，再固定目录和文件，避免采样期间进程退出使两次全表不同。
    entries = list(Path("/proc").iterdir())
    snapshot = {}
    for entry in entries:
        if entry.name.isdigit():
            try:
                snapshot[entry.name] = (entry / "cmdline").read_bytes()
            except OSError:
                pass
    for child in children:
        assert snapshot[str(child.pid)].split(b"\0") == pc.proc_argv(child.pid)
    original = Path.read_bytes

    def read(path):
        if path.parent.parent == Path("/proc"):
            if path.parent.name not in snapshot:
                raise FileNotFoundError(path)
            return snapshot[path.parent.name]
        return original(path)

    monkeypatch.setattr(Path, "iterdir", lambda path: iter(entries))
    monkeypatch.setattr(Path, "read_bytes", read)
    assert pc.all_argv() == [raw.split(b"\0") for raw in snapshot.values()]


def test_linux_all_argv_skips_unreadable_and_keeps_bytes(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(Path, "is_dir", lambda path: True)
    monkeypatch.setattr(Path, "iterdir", lambda path: iter([Path("/proc/42"), Path("/proc/self"), Path("/proc/43")]))

    def read(path):
        if path.parent.name == "43":
            raise PermissionError(path)
        assert path == Path("/proc/42/cmdline")
        return b"python\0routed-space name-\xff.json\0"

    monkeypatch.setattr(Path, "read_bytes", read)
    assert pc.all_argv() == [[b"python", b"routed-space name-\xff.json", b""]]


@pytest.mark.parametrize("missing", [False, True])
def test_linux_all_argv_unreadable_directory(monkeypatch, missing):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(Path, "is_dir", lambda path: not missing)

    def denied(path):
        raise PermissionError(path)

    monkeypatch.setattr(Path, "iterdir", denied)
    assert pc.all_argv() is None


@pytest.mark.parametrize("state,expected", [("Z", True), ("S", False), ("", None)])
def test_linux_zombie_stat_state(monkeypatch, state, expected):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(pc, "open", lambda *a, **kw: io.StringIO("42 (name (with) spaces) " + state), raising=False)
    assert pc.proc_is_zombie(42) is expected


@LINUX
def test_linux_children_match_all_thread_legacy_reader(children):
    pid = os.getpid()
    old = []
    for task in os.listdir(f"/proc/{pid}/task"):
        old += [int(x) for x in Path(f"/proc/{pid}/task/{task}/children").read_text().split()]
    actual = pc.proc_children(pid)
    assert actual == sorted(set(old))
    assert {p.pid for p in children} <= set(actual)
    assert pc.proc_children(children[0].pid) == []


@LINUX
def test_linux_host_fields_match_legacy_readers():
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    start = Path("/proc/1/stat").read_text().rsplit(")", 1)[1].split()[19]
    assert pc.host_epoch() == f"{boot}:{start}"
    old_boot = next(int(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines()
                    if line.startswith("btime "))
    assert pc.boot_time() == old_boot
    mid = Path("/etc/machine-id").read_text().strip()
    assert pc.own_pid_domain() == f"linux:{mid}:{os.readlink('/proc/self/ns/pid')}"
    load = pc.loadavg()
    assert isinstance(load, list) and len(load) == 3
    assert all(value >= 0 for value in load)


@LINUX
def test_linux_missing_process_is_unreadable():
    pid = 2 ** 30
    assert pc.proc_alive(pid) is False
    assert pc.proc_stat_fields(pid) is None
    assert pc.proc_starttime(pid) is None
    assert pc.proc_start_matches(pid, "1") is None
    assert pc.proc_ppid(pid) == 0
    assert pc.proc_argv(pid) is None
    assert pc.proc_is_zombie(pid) is None
    assert pc.proc_children(pid) is None
    assert pc.proc_cwd(pid) is None


def test_linux_stat_comm_with_spaces_parentheses_and_raw_argv(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    fields = ["S", "7", *("0" for _ in range(17)), "000123", "tail"]
    stat = "42 (worker (a) b)) " + " ".join(fields)
    args = b"python\0_run\0worker key\0bad-\xff\0"

    def read(path, mode="r", **kwargs):
        return io.BytesIO(args) if mode == "rb" else io.StringIO(stat)

    monkeypatch.setattr(pc, "open", read, raising=False)
    assert pc.proc_stat_fields(42) == fields
    assert pc.proc_starttime(42) == "000123"
    assert pc.proc_ppid(42) == 7
    assert pc.proc_argv(42) == args.split(b"\0")


def bsd_ps_table(opts, keys, table):
    """按BSD ps解析-o：最后一个关键字的=之后到参数结尾都是表头（可含逗号与空格）。
    所以-o pid=,ppid=只出pid一列并带表头行「,ppid=」；全部表头为空串时才不打表头行。"""
    cols = []
    for flag, spec in zip(opts[::2], opts[1::2]):
        assert flag == "-o", opts
        names, eq, text = spec.partition("=")
        words = [w for w in re.split(r"[\s,]+", names) if w]
        cols += [(w, None) for w in words[:-1]] + [(words[-1], text if eq else None)]
    rows = [dict(zip(keys, line.split())) for line in table.splitlines() if line.strip()]
    lines = [] if all(h == "" for _, h in cols) else [" ".join(k.upper() if h is None else h for k, h in cols)]
    return "\n".join(lines + [" ".join(r.get(k, "") for k, _ in cols) for r in rows])


class DarwinCommands:
    """固定ps/sysctl/lsof输出；两种locale的lstart分别可设为不可读。"""
    def __init__(self):
        self.calls = []
        self.starts = {"C": START, "current": LOCAL_START}
        self.ppid = "1"
        self.args = "/usr/bin/python3 spawn-session.py _run worker-key"
        self.table = "1 0\n42 1\n43 42\n45 42\n88 7\n"
        self.boot = "boot-session-uuid"
        self.boottime = "{ sec = 1793900000, usec = 12345 } Thu Nov  5 19:46:40 2026\n"
        self.cwd = "/Users/u/Work Folder  "
        self.pid1 = True

    def __call__(self, argv, *, env=None, timeout=None, **kwargs):
        assert timeout is not None and 0 < timeout <= 3
        assert kwargs == {"capture_output": True, "text": True, "check": False}
        self.calls.append((argv, env))
        if argv[:2] == ["ps", "-A"]:
            output = bsd_ps_table(argv[2:], ("pid", "ppid"), self.table)
        elif argv == ["sysctl", "-n", "kern.bootsessionuuid"]:
            output = self.boot
        elif argv == ["sysctl", "-n", "kern.boottime"]:
            output = self.boottime
        elif argv == ["lsof", "-a", "-d", "cwd", "-Fpn", "-p", "42"]:
            output = "p42\nn" + self.cwd + "\n" if self.cwd is not None else "p42\n"
        else:
            assert argv[:3] == ["ps", "-ww", "-o"] and argv[-2] == "-p"
            field, pid = argv[3].rstrip("="), int(argv[-1])
            if pid not in {1, 42, os.getpid()} or (pid == 1 and not self.pid1):
                return subprocess.CompletedProcess(argv, 1, "", "")
            if field == "lstart":
                assert env["TZ"] == "UTC"
                output = self.starts["C" if env.get("LC_ALL") == "C" else "current"]
            else:
                output = {"pid": str(pid), "ppid": self.ppid, "args": self.args,
                          "comm": "/opt/homebrew/bin/python3"}[field]
        return subprocess.CompletedProcess(argv, int(output is None),
                                           "" if output is None else output + "\n", "")


@pytest.fixture
def darwin(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setenv("LC_ALL", "fr_FR.UTF-8")
    monkeypatch.setenv("TZ", "Asia/Shanghai")
    commands = DarwinCommands()
    monkeypatch.setattr(subprocess, "run", commands)
    return commands


def test_darwin_process_fields(darwin):
    assert pc.registry_checkable() is True
    assert pc.proc_alive(42) is True
    assert pc.proc_alive(999999) is False
    assert pc.proc_stat_fields(42) is None
    assert pc.proc_starttime(42) == START
    assert pc.proc_ppid(42) == 1
    assert pc.proc_argv(42) == [b"/usr/bin/python3", b"spawn-session.py", b"_run", b"worker-key"]
    assert pc.own_pid_domain() == "darwin"
    darwin.ppid = "invalid"
    assert pc.proc_ppid(42) == 0


@pytest.mark.parametrize("recorded,expected", [(START, True), (LOCAL_START, True), ("old", False)])
def test_darwin_cli_start_matches_both_locales(darwin, recorded, expected):
    assert pc.proc_start_matches(42, recorded) is expected
    assert len(darwin.calls) == 2
    assert [env["LC_ALL"] for _, env in darwin.calls] == ["C", "fr_FR.UTF-8"]
    assert all(env["TZ"] == "UTC" for _, env in darwin.calls)
    assert os.environ["LC_ALL"] == "fr_FR.UTF-8" and os.environ["TZ"] == "Asia/Shanghai"


@pytest.mark.parametrize("canonical,local,recorded,expected", [
    (None, None, START, None), (None, LOCAL_START, LOCAL_START, True),
    (START, None, START, True), (None, LOCAL_START, START, False),
    ("", "", START, None),
])
def test_darwin_cli_start_partial_reads(darwin, canonical, local, recorded, expected):
    darwin.starts = {"C": canonical, "current": local}
    assert pc.proc_start_matches(42, recorded) is expected


@pytest.mark.parametrize("recorded", [START, LOCAL_START])
def test_darwin_registry_adopts_either_locale(darwin, tmp_path, monkeypatch, recorded):
    import system_metrics
    monkeypatch.setattr(system_metrics, "CLI_SESSIONS_DIR", str(tmp_path))
    (tmp_path / "42.json").write_text(json.dumps({
        "pid": 42, "sessionId": "locale-session", "status": "waiting",
        "procStart": recorded, "pidDomain": "darwin",
    }))
    adopted, unreadable = system_metrics.cli_registry()
    assert adopted["locale-session"]["pid"] == 42
    assert unreadable == {}


def test_darwin_all_argv_uses_one_snapshot(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    calls = []

    def ps(argv, **kwargs):
        calls.append(argv)
        assert kwargs == {"capture_output": True, "text": True, "timeout": 2, "check": False, "env": None}
        return subprocess.CompletedProcess(argv, 0, "  /bin/worker --settings /tmp/routed-one.json  \n/bin/other\targ\n", "")

    monkeypatch.setattr(subprocess, "run", ps)
    assert pc.all_argv() == [[b"/bin/worker", b"--settings", b"/tmp/routed-one.json"], [b"/bin/other", b"arg"]]
    assert calls == [["ps", "-A", "-ww", "-o", "args="]]


@pytest.mark.parametrize("state,expected", [("Z", True), ("Z+", True), ("S+", False), ("", None)])
def test_darwin_zombie_state(monkeypatch, state, expected):
    monkeypatch.setattr(sys, "platform", "darwin")

    def ps(argv, **kwargs):
        assert argv == ["ps", "-ww", "-o", "stat=", "-p", "42"]
        assert kwargs["timeout"] == 2
        return subprocess.CompletedProcess(argv, 0, "  " + state + "\n", "")

    monkeypatch.setattr(subprocess, "run", ps)
    assert pc.proc_is_zombie(42) is expected


def test_darwin_children_use_one_snapshot(darwin):
    assert pc.proc_children(42) == [43, 45]
    assert darwin.calls == [(["ps", "-A", "-o", "pid=", "-o", "ppid="], None)]
    assert pc.proc_children(88) == []
    darwin.table = "bad row\n"
    assert pc.proc_children(42) is None


@pytest.mark.skipif(sys.platform not in ("linux", "darwin"), reason="只支持Linux与macOS的进程表")
def test_real_children_include_spawned_child(tmp_path):
    # 替身只核argv；本机真ps（macOS为BSD ps）须真能列出刚起的子进程，stop与围栏靠它找子孙。
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], env=_child_env(tmp_path))
    try:
        assert child.pid in (pc.proc_children(os.getpid()) or [])
    finally:
        child.kill()
        child.wait(timeout=5)


def test_darwin_host_epoch_and_boot_time(darwin):
    assert pc.host_epoch() == "boot-session-uuid:" + START
    assert darwin.calls[-1][1]["LC_ALL"] == "C"
    assert pc.boot_time() == 1793900000
    darwin.boottime = "{ usec = 12345 }"
    assert pc.boot_time() == 0
    darwin.boot = ""
    assert pc.host_epoch() is None
    darwin.boot, darwin.pid1 = "boot-session-uuid", False
    assert pc.host_epoch() is None


def test_darwin_cwd_preserves_path_spaces(darwin):
    assert pc.proc_cwd(42) == darwin.cwd
    darwin.cwd = None
    assert pc.proc_cwd(42) is None


@pytest.mark.parametrize("platform", ["linux", "darwin"])
def test_loadavg_uses_os_and_keeps_list_shape(monkeypatch, platform):
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setattr(os, "getloadavg", lambda: (0.125, 2.25, 3.5))
    assert pc.loadavg() == [0.125, 2.25, 3.5]

    def unavailable():
        raise OSError("load unavailable")

    monkeypatch.setattr(os, "getloadavg", unavailable)
    assert pc.loadavg() is None


@pytest.mark.parametrize("failure", ["missing", "timeout", "exit-code"])
def test_darwin_command_failures_are_unreadable(monkeypatch, failure):
    monkeypatch.setattr(sys, "platform", "darwin")
    commands = set()

    def unavailable(argv, *, timeout=None, **kwargs):
        assert timeout is not None and timeout > 0
        commands.add(argv[0])
        if failure == "timeout":
            raise subprocess.TimeoutExpired(argv, timeout)
        if failure == "missing":
            raise FileNotFoundError(argv[0])
        return subprocess.CompletedProcess(argv, 1, "misleading output", "failed")

    monkeypatch.setattr(subprocess, "run", unavailable)
    assert pc.darwin_ps(42, "pid") is None
    assert pc.registry_checkable() is False
    assert pc.proc_alive(42) is False
    assert pc.proc_starttime(42) is None
    assert pc.proc_start_matches(42, START) is None
    assert pc.proc_ppid(42) == 0
    assert pc.proc_argv(42) is None
    assert pc.all_argv() is None
    assert pc.proc_is_zombie(42) is None
    assert pc.proc_children(42) is None
    assert pc.host_epoch() is None
    assert pc.boot_time() == 0
    assert pc.proc_cwd(42) is None
    assert commands == {"ps", "sysctl", "lsof"}


@pytest.mark.parametrize("platform", ["freebsd", "win32", "linux2"])
def test_unknown_platform_does_not_probe_linux_or_darwin(monkeypatch, platform):
    monkeypatch.setattr(sys, "platform", platform)

    def unexpected(*args, **kwargs):
        pytest.fail("未知平台不应执行系统探针")

    monkeypatch.setattr(subprocess, "run", unexpected)
    monkeypatch.setattr(pc, "open", unexpected, raising=False)
    monkeypatch.setattr(os, "getloadavg", unexpected)
    assert pc.darwin_ps(42, "pid") is None
    assert pc.registry_checkable() is False
    assert pc.proc_alive(42) is False
    assert pc.proc_stat_fields(42) is None
    assert pc.proc_starttime(42) is None
    assert pc.proc_start_matches(42, "x") is None
    assert pc.proc_ppid(42) == 0
    assert pc.proc_argv(42) is None
    assert pc.all_argv() is None
    assert pc.proc_is_zombie(42) is None
    assert pc.proc_children(42) is None
    assert pc.own_pid_domain() is None
    assert pc.host_epoch() is None
    assert pc.boot_time() == 0
    assert pc.loadavg() is None
    assert pc.proc_cwd(42) is None


def test_darwin_running_callers_keep_their_fallbacks(darwin, monkeypatch):
    import codex_source
    import orch_store
    monkeypatch.setattr(os, "kill", lambda *args: None)
    assert orch_store.run_alive(42, "worker-key") is True
    assert codex_source._running(42, "worker-key") is True
    assert orch_store.run_alive(42, "other-key") is False
    assert codex_source._running(42, "other-key") is False
    darwin.args = "python3 _runner worker-key"
    assert orch_store.run_alive(42, "worker-key") is False
    assert orch_store.run_alive(999999, "worker-key") is True
    assert codex_source._running(999999, "worker-key") is False


@pytest.mark.parametrize("version", [(3, 9), (3, 10), (3, 12), (4, 0)])
def test_check_python_marker_and_exit(monkeypatch, capsys, version):
    monkeypatch.setattr(sys, "version_info", (*version, 0))
    current = "%d.%d" % version
    if version < pc.PY_MIN:
        with pytest.raises(SystemExit) as exc:
            pc.main(["--check-python"])
        assert exc.value.code == 2
        out, err = capsys.readouterr()
        assert out == f"cutlet-python too-old {current} need 3.10\n"
        assert err == f"需要Python 3.10或更新，当前为{current}；macOS可用Homebrew装：brew install python\n"
    else:
        assert pc.main(["--check-python"]) == 0
        assert capsys.readouterr() == (f"cutlet-python ok {current}\n", "")


def test_require_python_can_be_called_without_cli(monkeypatch, capsys):
    monkeypatch.setattr(sys, "version_info", (3, 9, 18))
    with pytest.raises(SystemExit) as exc:
        pc.require_python()
    assert exc.value.code == 2
    out, err = capsys.readouterr()
    assert out == "" and err.count("brew install python") == 1


def test_cli_marker_distinguishes_argument_errors_and_parses_as_python39(tmp_path):
    script = Path(pc.__file__)
    ast.parse(script.read_text(), feature_version=(3, 9))
    valid = subprocess.run([sys.executable, str(script), "--check-python"],
                           capture_output=True, text=True, timeout=5, env=_child_env(tmp_path))
    assert valid.returncode == 0 and valid.stderr == ""
    assert valid.stdout == "cutlet-python ok %d.%d\n" % sys.version_info[:2]
    invalid = subprocess.run([sys.executable, str(script), "--wrong-option"],
                             capture_output=True, text=True, timeout=5, env=_child_env(tmp_path))
    assert invalid.returncode == 2 and invalid.stdout == ""


def test_real_python39_reports_too_old(tmp_path):
    candidates = [shutil.which("python3.9"), "/usr/bin/python3"]
    for interpreter in dict.fromkeys(path for path in candidates if path and Path(path).is_file()):
        version = subprocess.run([interpreter, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"],
                                 capture_output=True, text=True, timeout=5, env=_child_env(tmp_path))
        if version.returncode == 0 and version.stdout.strip() == "3.9":
            result = subprocess.run([interpreter, pc.__file__, "--check-python"],
                                    capture_output=True, text=True, timeout=5, env=_child_env(tmp_path))
            assert result.returncode == 2
            assert result.stdout == "cutlet-python too-old 3.9 need 3.10\n"
            assert "brew install python" in result.stderr
            return
    pytest.skip("PATH中没有python3.9，/usr/bin/python3也不是3.9，无法实跑旧解释器")
