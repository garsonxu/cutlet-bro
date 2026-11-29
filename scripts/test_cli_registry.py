"""CLI 会话注册表（0.9.0）的回归守卫：读法与校验 → 认进程 → 改判 → 退化看得见 → 端到端。

## 这套守的是哪个 bug

2026-10-01 截图：一个会话卡在 Bash 权限弹窗上，官方扩展的 tab 与侧边栏都是蓝点，看板却是
绿色「运行」。hook 标记其实落了，但提升成「等授权」的代码只对认得出进程的会话生效，而认进程
只看 argv 里的 `--resume` —— VSCode 新开的会话命令行里没有会话 ID，7 个活会话认出 1 个。
CLI 自己写的 `~/.claude/sessions/<pid>.json` 直接给出 `status: waiting` +
`waitingFor: permission prompt`，官方扩展判别处的会话读的就是它。

## 为什么要起真进程

注册表校验的核心是 `procStart` 与 `/proc/<pid>/stat` 第 22 列逐字相等 —— 假 pid 一律被判
「进程已不在」，别的分支一个都测不到。所以这里起 `sleep` 当被认的进程：它不是 claude 进程，
记录写在临时目录，同机别人的看板读的是真实 `~/.claude/sessions`，看不到它们。
0.10.0 起 procStart 缺失时只剩「那个 pid 得是 claude 进程」一道护栏，测它要一个**名字**是
claude 的进程：`Popen(["claude", …], executable=sleep)` 让 argv[0] 叫 claude，干的还是 sleep。

## 只用公开接口

`test_eeg_boundary_gate` 的棘轮把测试对别的模块私名的取用记成债（只减不增）。进程启动
时刻由测试夹具**独立地**读取：Linux读/proc，macOS读UTC的ps lstart，作为被测实现的对照。
"""
import json
import os
import subprocess
import sys
import time
import uuid

import pytest

from conftest import process_start

HERE = os.path.dirname(os.path.abspath(__file__))
BOARD = os.path.join(HERE, "session_board.py")
sys.path.insert(0, HERE)

import eeg  # noqa: E402
import platform_compat
import session_state as st  # noqa: E402
import session_wire as wire  # noqa: E402
import system_metrics as sm  # noqa: E402

_DROP = object()


def _starttime(pid: int) -> str:
    """独立于被测实现读取本平台的CLI启动标识。"""
    return process_start(pid)


@pytest.fixture()
def reg(tmp_path, monkeypatch):
    """一个空的注册表目录（conftest 默认已经指向空目录，这里换成用例自己能写的那个）。"""
    d = tmp_path / "sessions"
    d.mkdir()
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(d))
    return d


@pytest.fixture()
def sleeper():
    procs = []

    def spawn() -> int:
        p = subprocess.Popen(["sleep", "300"])
        procs.append(p)
        return p.pid

    yield spawn
    for p in procs:
        p.kill()
        p.wait()


def _record(proc: int, sid: str, **over) -> dict:
    """真实形状的一条记录（字段取自 CLI 2.1.286 实测）。`over` 里给 `_DROP` 表示删掉这个键。
    位置参数不叫 `pid`：`over` 里要能覆盖记录自己的 `pid` 字段。"""
    rec = {"pid": proc, "sessionId": sid, "cwd": "/w/repo", "startedAt": 1,
           "procStart": _starttime(proc), "version": "2.1.286", "kind": "interactive",
           "entrypoint": "claude-vscode", "pidDomain": sm.own_pid_domain(),
           "status": "busy", "waitingFor": None,
           "updatedAt": int(time.time() * 1000), "statusUpdatedAt": int(time.time() * 1000)}
    for k, v in over.items():
        if v is _DROP:
            rec.pop(k, None)
        else:
            rec[k] = v
    return rec


def _write(d, proc: int, sid: str, name: "str | None" = None, **over):
    p = d / (name or f"{proc}.json")
    p.write_text(json.dumps(_record(proc, sid, **over)), encoding="utf-8")
    return p


# ════════════════════════ 一、读法与校验：采用 / 进程已不在 / 认不出 ════════════════════════

def test_采用一条真实形状的记录(reg, sleeper):
    pid = sleeper()
    ts_ms = int(time.time() * 1000) - 4000
    _write(reg, pid, "s-wait", status="waiting", waitingFor="permission prompt",
           statusUpdatedAt=ts_ms)
    adopted, unreadable = sm.cli_registry()
    a = adopted["s-wait"]
    assert (a["pid"], a["status"], a["waiting_for"]) == (pid, "waiting", "permission prompt")
    assert a["status_ts"] == pytest.approx(ts_ms / 1000.0), "statusUpdatedAt 是毫秒，没换算成秒"
    assert unreadable == {}


def test_非等待态的waitingFor是null_照常采用(reg, sleeper):
    """CLI 在 busy / idle 时写的是 `"waitingFor": null` —— 「必须是字符串」的校验会把
    所有不在等的记录全丢掉，等于整张注册表只剩等待态那几条。"""
    pid = sleeper()
    _write(reg, pid, "s-busy", status="busy", waitingFor=None)
    adopted, _ = sm.cli_registry()
    assert adopted["s-busy"]["status"] == "busy"
    assert adopted["s-busy"]["waiting_for"] == ""


def test_不认识的状态名只用来认进程(reg, sleeper):
    """哪天 CLI 把 waiting 改名成 requires_action：记录仍可认进程，但不参与改判 —— 行为退回
    「argv 认得出」那一档，而不是全体被「覆盖」却没人改判（那会让 Bash 弹窗显示成绿色）。"""
    pid = sleeper()
    _write(reg, pid, "s-new", status="requires_action")
    a = sm.cli_registry()[0]["s-new"]
    assert a["status"] == "" and a["status_raw"] == "requires_action"


def test_procStart对不上_是崩溃留下的旧文件(reg, sleeper):
    pid = sleeper()
    p = _write(reg, pid, "s-reused", procStart="0")
    assert sm.cli_record_verdict(str(p))[0] == "gone"
    adopted, unreadable = sm.cli_registry()
    assert "s-reused" not in adopted and "s-reused" not in unreadable, \
        "pid 被复用的旧文件不是「格式认不出」，不该让那一行挂问号"


def test_pid不在了_不管文件长什么样都是旧文件(reg):
    p = subprocess.Popen(["sleep", "300"])
    rec = _record(p.pid, "s-dead")
    p.kill()
    p.wait()
    rec["procStart"] = 12345                    # 连格式都不对 —— 进程不在了就不追究格式
    path = reg / f"{p.pid}.json"
    path.write_text(json.dumps(rec), encoding="utf-8")
    assert sm.cli_record_verdict(str(path))[0] == "gone"
    assert sm.cli_registry() == ({}, {})


@pytest.mark.parametrize("label,over,reason", [
    ("procStart 是数字", {"procStart": 12345}, "procStart"),
    ("procStart 是空串", {"procStart": ""}, "procStart"),
    ("pidDomain 不符", {"pidDomain": "linux:另一台机器:pid:[1]"}, "pidDomain"),
    ("文件名与 pid 不一致", {"pid": 1}, "pid"),
    ("waitingFor 不是字符串", {"status": "waiting", "waitingFor": 3}, "waitingFor"),
])
def test_格式认不出_会被挂到那一行上(reg, sleeper, label, over, reason):
    pid = sleeper()
    _write(reg, pid, "s-odd", **over)
    adopted, unreadable = sm.cli_registry()
    assert "s-odd" not in adopted, label
    assert reason in unreadable.get("s-odd", ""), \
        f"{label}：格式认不出却没记下原因 —— 那一行会被当成「没有记录」，退回自信的绿色"


def test_连会话ID都拿不到的文件对应不上任何行(reg, sleeper):
    pid = sleeper()
    (reg / f"{pid}.json").write_text("{坏的", encoding="utf-8")
    assert sm.cli_record_verdict(str(reg / f"{pid}.json"))[0].startswith("unreadable:JSON")
    pid2 = sleeper()
    (reg / f"{pid2}.json").write_text("x" * (256 * 1024 + 1), encoding="utf-8")
    assert sm.cli_record_verdict(str(reg / f"{pid2}.json"))[0] == "unreadable:文件超过256KB"
    assert sm.cli_registry() == ({}, {})


def test_非记录文件被跳过(reg, sleeper):
    pid = sleeper()
    _write(reg, pid, "s-ok")
    (reg / f"{pid}.deadbeef.key").write_text("k", encoding="utf-8")
    (reg / "abc.json").write_text("{}", encoding="utf-8")
    adopted, unreadable = sm.cli_registry()
    assert list(adopted) == ["s-ok"] and unreadable == {}
    assert sm.cli_record_verdict(str(reg / "abc.json"))[0] == "unreadable:文件名不是pid"


def _spawn_later(spawn, after: int) -> int:
    """新进程的启动标识须晚于after；macOS的lstart只有秒级精度。"""
    before = _starttime(after)
    while True:
        pid = spawn()
        if _starttime(pid) != before:
            return pid
        time.sleep(1.01 if sys.platform == "darwin" else 0.02)


def test_同一会话多条记录_取最晚启动的_不取最急的(reg, sleeper, monkeypatch):
    """2026-10-23：VS Code server 升级后旧 server 没退，旧 CLI 进程停在当时开着的提问框上
    （waiting），新进程在忙。按「waiting 优先」挑会挑中旧的，看板画成蓝色提问框。"""
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)
    now_ms = int(time.time() * 1000)
    old = sleeper()
    new = _spawn_later(sleeper, old)
    _write(reg, old, "s-dup", status="waiting", waitingFor="input needed",
           statusUpdatedAt=now_ms + 5000)
    _write(reg, new, "s-dup", status="busy", statusUpdatedAt=now_ms)
    a = sm.cli_registry()[0]["s-dup"]
    assert (a["pid"], a["dup_pids"]) == (new, [old]), "落选的 pid 记在 dup_pids 里，--explain 靠它说有几条"
    _write(reg, new, "s-dup", status="idle", statusUpdatedAt=now_ms)
    assert sm.cli_registry()[0]["s-dup"]["pid"] == new, "新进程停着也取它，不看状态急不急"
    assert sm.cli_registry()[0]["s-dup"]["dup_pids"] == [old]


def test_同一会话多条记录_缺procStart的不靠复用来的启动时刻赢(reg, sleeper, monkeypatch):
    """缺 procStart 的记录只验过「那个 pid 此刻是 claude 进程」。pid 被复用时读到的启动时刻是新进程的，
    比真正的现役进程还晚，按启动时刻比会一直赢。"""
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)
    real = sleeper()
    procs = []

    def named() -> int:
        procs.append(_spawn_named("claude", "300"))
        return procs[-1].pid
    try:
        ghost = _spawn_later(named, real)
        _write(reg, real, "s-ghost", status="busy")
        _write(reg, ghost, "s-ghost", status="waiting", waitingFor="input needed", procStart=_DROP)
        assert sm.cli_registry()[0]["s-ghost"]["pid"] == real
    finally:
        for p in procs:
            p.kill()
            p.wait()


def test_同一会话多条记录_本窗口起的压过别处后起的(reg, sleeper, spawned, monkeypatch):
    """本窗口起的那条压过别处后起的：本窗口面板显示的就是它的状态。"""
    mine = sleeper()                                     # 本测试进程的直接子进程 ≈ 扩展宿主起的
    other = _spawn_later(lambda: _nested_sleep(spawned, 4), mine)   # 隔 4 层，不算本窗口
    _write(reg, mine, "s-two", status="idle")
    _write(reg, other, "s-two", status="busy")
    monkeypatch.setenv("CUTLET_HOST_PID", str(os.getpid()))
    assert sm.cli_registry()[0]["s-two"]["pid"] == mine
    monkeypatch.delenv("CUTLET_HOST_PID")
    assert sm.cli_registry()[0]["s-two"]["pid"] == other, "不知道宿主时只比启动时刻"


def _twin_sleeps(spawned) -> "tuple[int, int]":
    """同一个 tick 里起的两个 sleep。Popen 连起两次实测 20 次 0 次同 tick，sh 连发两个 `&` 是 20/20。"""
    for _ in range(20):
        sh = spawned(subprocess.Popen(["sh", "-c", "sleep 300 & echo $!; sleep 300 & echo $!; wait"],
                                      start_new_session=True, stdout=subprocess.PIPE, text=True))
        a, b = int(sh.stdout.readline()), int(sh.stdout.readline())
        if _starttime(a) == _starttime(b):
            return a, b
    pytest.fail("20 次都没让两个进程落在同一个 tick 上")


def test_同一会话多条记录_启动时刻相同取状态更新晚的(reg, spawned, monkeypatch):
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)
    now_ms = int(time.time() * 1000)
    a, b = _twin_sleeps(spawned)
    _write(reg, a, "s-tie", status="idle", statusUpdatedAt=now_ms)
    _write(reg, b, "s-tie", status="idle", statusUpdatedAt=now_ms - 5000)
    assert sm.cli_registry()[0]["s-tie"]["pid"] == a


def test_同一会话既有采用又有认不出_以采用为准(reg, sleeper):
    a, b = sleeper(), sleeper()
    _write(reg, a, "s-mix")
    _write(reg, b, "s-mix", pidDomain="linux:x:y")
    adopted, unreadable = sm.cli_registry()
    assert "s-mix" in adopted and "s-mix" not in unreadable


def test_目录不存在(tmp_path, monkeypatch):
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(tmp_path / "没有这个目录"))
    assert sm.cli_registry() == ({}, {})


def test_pidDomain与CLI写法一致():
    """`linux:${machine-id}:${readlink /proc/self/ns/pid}`，读不到的部分当空串。
    只按某一台机器（比如 machine-id 读不到的容器）调出来的写法，到 WSL2 上会把每条记录都
    判成认不出。"""
    if sys.platform == "darwin":
        assert sm.own_pid_domain() == "darwin"
        return
    try:
        with open("/etc/machine-id", encoding="utf-8") as fh:
            mid = fh.read().strip()
    except OSError:
        mid = ""
    try:
        ns = os.readlink("/proc/self/ns/pid")
    except OSError:
        ns = ""
    assert sm.own_pid_domain() == f"linux:{mid}:{ns}"


@pytest.mark.parametrize("dom,own,ok", [
    ("linux:m1:pid:[77]", "linux:m1:pid:[77]", True),
    # 2026-10-02 实测：容器里中途装上 systemd、/etc/machine-id 才出现，之前启动的 CLI
    # 写的是空机器ID。命名空间相同就是同一台机器上的进程。
    ("linux::pid:[77]", "linux:m1:pid:[77]", True),
    ("linux:m1:pid:[77]", "linux::pid:[77]", True),
    ("linux::pid:[77]", "linux:m1:pid:[1]", False),     # 机器ID为空，但命名空间不同
    ("linux:m2:pid:[77]", "linux:m1:pid:[77]", False),  # 两边都有机器ID且不同
    ("linux::", "linux:m1:", False),                    # 命名空间都读不到：空串相等不算数
    ("darwin::pid:[77]", "linux:m1:pid:[77]", False),
    ("linux:x:y", "linux::pid:[77]", False),
    ("pid:[77]", "linux::pid:[77]", False),             # 拆不成三段
    (123, "linux::pid:[77]", False),                    # 磁盘上的 JSON，类型不可信
    (["linux::pid:[77]"], "linux::pid:[77]", False),
])
def test_pidDomain只在机器ID缺一侧时放宽(dom, own, ok):
    assert sm.pid_domain_matches(dom, own) is ok


def test_机器ID后来才有_之前启动的会话照样采用(reg, sleeper, monkeypatch):
    pid = sleeper()
    monkeypatch.setattr(sm, "own_pid_domain", lambda: "linux:d044f45e:pid:[4026532368]")
    _write(reg, pid, "s-early", pidDomain="linux::pid:[4026532368]")
    adopted, unreadable = sm.cli_registry()
    assert "s-early" in adopted, "空机器ID的老记录又被判成认不出 —— 那一行会挂 ? 直到会话重启"
    assert unreadable == {}


# ════════════════════════ 一·五、procStart 缺失、是不是 claude 进程、开在哪（0.10.0） ════════════════════════

def _iso_env() -> dict:
    """这些辅助进程只是 sleep / 嵌套包装，不读任何会话数据；照本目录的规矩照样钉死 HOME 与
    CLAUDE_CONFIG_DIR（`test_subprocess_isolation` 按语法查，不认「它反正不读」）。"""
    home = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".no-such-home")
    return {**os.environ, "HOME": home, "CLAUDE_CONFIG_DIR": os.path.join(home, ".claude")}


def _spawn_named(argv0: str, *args: str, executable: str = "sleep") -> subprocess.Popen:
    """起一个 argv[0] 叫 `argv0`、实际跑 `executable` 的进程（comm 仍是可执行文件名）。"""
    return subprocess.Popen([argv0, *args], executable=executable, env=_iso_env())


@pytest.fixture()
def spawned():
    """收尸：嵌套包装是 `start_new_session=True` 起的，整组杀掉，免得里层的 sleep 变孤儿再活 5 分钟。"""
    procs = []

    def track(p):
        procs.append(p)
        return p

    yield track
    for p in procs:
        try:
            if os.getpgid(p.pid) == p.pid:
                os.killpg(p.pid, 9)
        except OSError:
            pass
        p.kill()
        p.wait()


def test_procStart缺失_是claude进程就照常采用(reg, spawned):
    """procStart 缺失视为一致。只剩「那个 pid 得是 claude 进程」一道护栏。"""
    p = spawned(_spawn_named("claude", "300"))
    _write(reg, p.pid, "s-nostart", procStart=_DROP)
    assert sm.cli_record_verdict(str(reg / f"{p.pid}.json"))[0] == "adopted"
    assert "s-nostart" in sm.cli_registry()[0]


def test_procStart缺失_pid已被别的进程复用_当旧文件(reg, sleeper):
    pid = sleeper()                                      # sleep 不是 claude 进程
    _write(reg, pid, "s-reused2", procStart=_DROP)
    assert sm.cli_record_verdict(str(reg / f"{pid}.json"))[0] == "gone"
    adopted, unreadable = sm.cli_registry()
    assert "s-reused2" not in adopted and "s-reused2" not in unreadable, \
        "pid 被复用的旧文件不是「格式认不出」，不该让那一行挂问号"


def test_是不是claude进程按词判_不做子串匹配(spawned):
    """本机就有 `python -m pytest … --rootdir=/home/vscode/.claude` 这种命令行含 claude 的进程；
    子串一碰就中，procStart 缺失那道护栏就形同虚设。"""
    named = spawned(_spawn_named("claude", "300"))
    npm = spawned(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(300)",
                                    "/x/node_modules/@anthropic-ai/claude-code/cli.js"],
                                   env=_iso_env()))
    py = spawned(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(300)",
                                   "--rootdir=/home/vscode/.claude", "claude"], env=_iso_env()))
    time.sleep(0.2)                                      # 等 exec 完，cmdline 才是新的
    assert sm.is_claude_proc(named.pid), "argv[0] 的 basename 是 claude"
    assert sm.is_claude_proc(npm.pid), "npm 装法：node …/claude-code/cli.js"
    assert not sm.is_claude_proc(py.pid), "命令行里出现 claude 字样不等于它是 claude 进程"
    assert not sm.is_claude_proc(os.getpid())


# 起一串嵌套的包装进程，最里层是 sleep，把 sleep 的 pid 一路传回来。
_NEST = (
    "import subprocess, sys\n"
    "n = int(sys.argv[1])\n"
    "if n == 0:\n"
    "    p = subprocess.Popen(['sleep', '300'])\n"
    "else:\n"
    "    p = subprocess.Popen([sys.executable, '-c', sys.argv[2], str(n - 1), sys.argv[2]],\n"
    "                         stdout=subprocess.PIPE, text=True)\n"
    "    print(p.stdout.readline().strip(), flush=True)\n"
    "if n == 0:\n"
    "    print(p.pid, flush=True)\n"
    "p.wait()\n"
)


def _nested_sleep(spawned, depth: int, argv0: "str | None" = None) -> int:
    """depth 层包装（python）+ 最里层 sleep。argv0 给了就让**最外层**包装叫这个名字。"""
    args = [argv0 or sys.executable, "-c", _NEST, str(depth - 1), _NEST]
    p = spawned(subprocess.Popen(args, executable=sys.executable, start_new_session=True,
                                 stdout=subprocess.PIPE, text=True, env=_iso_env()))
    return int(p.stdout.readline().strip())


def test_in_host_直接子进程与隔几层包装(sleeper, spawned):
    me = os.getpid()
    assert sm.in_host(sleeper(), me) is True, "官方扩展起的 CLI 是扩展宿主的直接子进程"
    assert sm.in_host(_nested_sleep(spawned, 1), me) is True, \
        "claudeProcessWrapper 配了不 exec 的包装器时隔一层，仍算本窗口"
    assert sm.in_host(_nested_sleep(spawned, 3), me) is True, "隔三层仍在 4 层之内"
    assert sm.in_host(_nested_sleep(spawned, 4), me) is False, "超过 4 层就不像同一个窗口起的了"


def test_in_host_中途遇到claude祖先就判假(spawned, monkeypatch):
    """会话的 Bash 工具里又起了一个 claude：祖先链 claude → bash → 宿主 CLI → 扩展宿主，在 4 层
    之内。官方给它画环，这里遇到本身是 claude 的祖先就判不在本窗口。"""
    inner = _nested_sleep(spawned, 1, argv0="claude")
    if sys.platform == "darwin":
        # Homebrew框架版Python可能重新exec并丢掉伪造的argv[0]；仅固定包装层的身份，祖先链仍是真进程。
        wrapper = platform_compat.proc_ppid(inner)
        original = platform_compat.proc_argv
        monkeypatch.setattr(platform_compat, "proc_argv", lambda pid: [b"claude"] if pid == wrapper else original(pid))
    assert sm.in_host(inner, os.getpid()) is False


def test_in_host_不知道宿主时是None(sleeper):
    assert sm.in_host(sleeper(), None) is None


def test_宿主pid从环境变量来(monkeypatch):
    monkeypatch.setenv("CUTLET_HOST_PID", "907929")
    assert sm.host_pid_from_env() == 907929
    for bad in ("", "abc", "1", "0", "-5"):
        monkeypatch.setenv("CUTLET_HOST_PID", bad)
        assert sm.host_pid_from_env() is None, bad
    monkeypatch.delenv("CUTLET_HOST_PID")
    assert sm.host_pid_from_env() is None


@pytest.mark.parametrize("rec,want", [
    ({"kind": "interactive", "entrypoint": "cli"}, "terminal"),
    ({"kind": "interactive", "entrypoint": "claude-vscode"}, "vscode"),
    ({"entrypoint": "claude-desktop"}, "desktop"),
    ({"entrypoint": "claude-desktop-3p"}, "desktop"),
    ({"entrypoint": "sdk-ts"}, "other"),
    ({"entrypoint": "sdk-cli"}, "other"),
    ({"kind": "bg", "entrypoint": "cli"}, "other"),
    ({"kind": "daemon", "entrypoint": "claude-vscode"}, "other"),
    ({"kind": "daemon-worker", "entrypoint": "cli"}, "other"),
    ({"kind": "将来的新kind", "entrypoint": "claude-vscode"}, "vscode"),   # 未知 kind 当缺省（interactive）
    ({}, "other"),
    ({"entrypoint": ["cli"]}, "other"),
])
def test_holder映射(rec, want):
    assert sm.cli_holder(rec) == want


def _stub_proc_table(monkeypatch, lines):
    """只替换整张进程表；macOS注册表校验的单进程ps查询仍读取真实进程。"""
    real_run = subprocess.run

    def run(argv, *args, **kwargs):
        if argv[:2] == ["ps", "-eo"]:
            return _PS(lines)
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(sm.subprocess, "run", run)


def test_proc_map_设了宿主pid时认出本窗口的进程(reg, sleeper, monkeypatch):
    pid = sleeper()                                      # 本测试进程的直接子进程 ≈ 扩展宿主起的 CLI
    _write(reg, pid, "s-mine")
    monkeypatch.setenv("CUTLET_HOST_PID", str(os.getpid()))
    _stub_proc_table(monkeypatch, [f"{pid} 1024 00:10 sleep 300"])
    assert sm.proc_map()["s-mine"]["in_host"] is True
    monkeypatch.setenv("CUTLET_HOST_PID", "999999")
    assert sm.proc_map()["s-mine"]["in_host"] is False


def test_explain说得出宿主与开在哪(reg, sleeper, monkeypatch):
    pid = sleeper()
    _write(reg, pid, "s-ex", entrypoint="cli")
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)
    r = sm.explain_registry("s-ex")
    assert (r["adopted"]["holder"], r["host_pid"], r["in_host"]) == ("terminal", None, None)
    monkeypatch.setenv("CUTLET_HOST_PID", str(os.getpid()))
    r = sm.explain_registry("s-ex")
    assert (r["host_pid"], r["in_host"]) == (os.getpid(), True)


# ════════════════════════ 二、proc_map：注册表优先，argv 兜底 ════════════════════════

class _PS:
    def __init__(self, lines):
        self.stdout = "  PID   RSS     ELAPSED COMMAND\n" + "\n".join(lines) + "\n"


def test_proc_map_注册表优先_argv兜底_已被认领的进程不再给旧会话(reg, sleeper, monkeypatch):
    pid = sleeper()
    _write(reg, pid, "s-new", status="waiting", waitingFor="permission prompt")
    lines = [
        # 同一个进程：注册表说它现在是 s-new，argv 还写着 resume 时的 s-old（之后 /clear 过）
        f"{pid} 102400 00:10 /x/native-binary/claude --resume=s-old --verbose",
        # 老 CLI：注册表里没有，只能靠 argv
        "999991 204800 01:00 /x/native-binary/claude --output-format stream-json --resume s-argv",
        # 不是 claude 进程，argv 里也没 --resume：不该被认
        "999992 1024 01:00 sleep 300",
    ]
    _stub_proc_table(monkeypatch, lines)
    pm = sm.proc_map()
    assert set(pm) == {"s-new", "s-argv"}, "进程已被注册表认领给新会话，argv 不该再把旧会话映射上去"
    assert pm["s-new"]["pid"] == pid and pm["s-new"]["rss_mb"] == 100
    assert (pm["s-new"]["cli_status"], pm["s-new"]["cli_waiting_for"]) == \
        ("waiting", "permission prompt")
    assert pm["s-argv"]["pid"] == 999991 and pm["s-argv"]["cli_status"] == ""
    assert (pm["s-new"]["cli_holder"], pm["s-argv"]["cli_holder"]) == ("vscode", ""), \
        "注册表认的带 holder，argv 认的没有记录可映射，只能是空串"
    for m in pm.values():
        assert set(m) == {"pid", "rss_mb", "cpu_pct", "etime", "cli_status",
                          "cli_waiting_for", "cli_status_ts", "in_host", "cli_holder",
                          "bg_shells"}, \
            "条目没带齐十个键 —— 调用方下标直取会 KeyError"
        assert m["in_host"] is None, "没设 CUTLET_HOST_PID 时是「不知道」，不是「不在本窗口」"


def test_proc_map_落选的旧进程也算认领过_argv不再拿它认会话(reg, sleeper, monkeypatch):
    """旧进程在旧窗口里 /clear 过：注册表写的是 s-cur，argv 还写着 s-before。它在 s-cur 上落选给新进程，
    但仍是注册表认领过的进程，argv 那条路不该把 s-before 也认成活着。"""
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)
    old = sleeper()
    new = _spawn_later(sleeper, old)
    _write(reg, old, "s-cur", status="waiting", waitingFor="input needed")
    _write(reg, new, "s-cur", status="busy")
    lines = [f"{old} 1024 01:00 /x/native-binary/claude --resume=s-before --verbose",
             f"{new} 1024 00:10 /x/native-binary/claude --verbose"]
    _stub_proc_table(monkeypatch, lines)
    pm = sm.proc_map()
    assert set(pm) == {"s-cur"} and pm["s-cur"]["pid"] == new


def test_proc_map_注册表说活着但ps没看见的不认(reg, sleeper, monkeypatch):
    pid = sleeper()
    _write(reg, pid, "s-race")
    _stub_proc_table(monkeypatch, [])
    assert sm.proc_map() == {}


def test_proc_map_把认不出的留给回填(reg, sleeper, monkeypatch):
    pid = sleeper()
    _write(reg, pid, "s-odd", pidDomain="linux:x:y")
    _stub_proc_table(monkeypatch, [f"{pid} 1 0:01 sleep 300"])
    assert sm.proc_map() == {}, "认不出的记录不能进返回值 —— 那个 dict 里有就等于「它活着」"
    assert sm.last_registry_unreadable() == {"s-odd": "pidDomain不符"}


# ════════════════════════ 三、改判表（纯函数） ════════════════════════

NOW = 1_800_000_000.0
FRESH = NOW - 30          # transcript 末条：30 秒前
OLD_TS = FRESH - 60       # 注册表改 status：比 transcript 早 60 秒


@pytest.mark.parametrize("label,state,ask,status,why,want", [
    ("计划审批框：注册表记成 permission prompt，末条是 ExitPlanMode",
     st.TAKEOVER, True, "waiting", "permission prompt", (st.TAKEOVER, True)),
    ("Bash 权限弹窗", st.RUN, False, "waiting", "permission prompt", (st.AWAIT_PERM, False)),
    ("沙箱请求", st.RUN, False, "waiting", "sandbox request", (st.AWAIT_PERM, False)),
    ("卡太久已判 STALLED 的权限弹窗", st.STALLED, False, "waiting", "permission prompt",
     (st.AWAIT_PERM, False)),
    ("提问框", st.RUN, False, "waiting", "input needed", (st.TAKEOVER, True)),
    ("对话框", st.TAKEOVER, False, "waiting", "dialog open", (st.TAKEOVER, True)),
    ("将来新增的原因：落蓝不落绿", st.RUN, False, "waiting", "某个新原因", (st.TAKEOVER, True)),
    ("在跑", st.RUN, False, "busy", "", (st.RUN, False)),
    ("在忙但很久没动静", st.STALLED, False, "busy", "", (st.STALLED, False)),
    ("你刚发话", st.PENDING, False, "busy", "", (st.PENDING, False)),
    ("压缩中 / 后台队友在跑：末条是 assistant 文字", st.TAKEOVER, False, "busy", "", (st.RUN, False)),
    ("busy 时提问框标记一律清掉", st.TAKEOVER, True, "busy", "", (st.RUN, False)),
    ("AbortError 路径判的等授权，注册表说在忙", st.AWAIT_PERM, True, "busy", "", (st.RUN, False)),
    ("Esc 打断后：末条 tool_result", st.RUN, False, "idle", "", (st.TAKEOVER, False)),
    ("很久没动的 tool_use 其实已停", st.STALLED, False, "idle", "", (st.TAKEOVER, False)),
    ("API 报错后：末条是你的话", st.PENDING, False, "idle", "", (st.TAKEOVER, False)),
    ("弹窗已经不在了", st.AWAIT_PERM, True, "idle", "", (st.TAKEOVER, False)),
    ("末条是没答的提问、注册表却是 idle：框已经不在", st.TAKEOVER, True, "idle", "",
     (st.TAKEOVER, False)),
    ("shell 同 idle", st.RUN, False, "shell", "", (st.TAKEOVER, False)),
    ("idle + 未知", st.UNKNOWN, False, "idle", "", (st.UNKNOWN, False)),
])
def test_改判表(label, state, ask, status, why, want):
    assert st.cli_override(state, ask, FRESH, status, why, NOW - 1, now=NOW) == want, label


def test_调用方给了不认识的状态_原样返回():
    assert st.cli_override(st.RUN, True, FRESH, "requires_action", "", 0.0, now=NOW) == \
        (st.RUN, True)


@pytest.mark.parametrize("status,state,want_after", [
    ("waiting", st.RUN, st.AWAIT_PERM),
    ("idle", st.PENDING, st.TAKEOVER),
])
def test_注册表还没跟上_让步有时限(status, state, want_after):
    """注册表比 transcript 旧：transcript 刚动过（5 秒内）就保留 transcript 的判定；
    超过 5 秒注册表为准。**没有时限的话**，并行工具（一个停在权限弹窗、另一个的结果晚于
    弹窗落盘）会让整行在等待期间一直退回 transcript 的绿色 —— 原 bug 换个形态回来。"""
    why = "permission prompt" if status == "waiting" else ""
    recent = st.cli_override(state, False, NOW - 2, status, why, NOW - 60, now=NOW)
    assert recent == (state, False), "transcript 刚动过、注册表还是旧值时应先让一拍"
    later = st.cli_override(state, False, NOW - 6, status, why, NOW - 60, now=NOW)
    assert later[0] == want_after, "让步超过 5 秒还在让 —— 并行工具时会一直显示成绿色"


def test_busy不比新旧_status时刻缺失也不比():
    assert st.cli_override(st.TAKEOVER, False, NOW - 1, "busy", "", NOW - 900, now=NOW)[0] == st.RUN
    assert st.cli_override(st.RUN, False, NOW - 1, "waiting", "permission prompt", 0.0,
                           now=NOW)[0] == st.AWAIT_PERM


# ════════════════════════ 四、接进流水线：改判、?、已中断、冷 ════════════════════════

def _sess(sid, *, state, mtime, pid=0, cli="", why="", ts=0.0, unreadable="",
          cwd="/w/never-wired"):
    s = st.SessionInfo(
        session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
        ai_title="", ai_title_windowed=False, cwd=cwd, git_branch="main",
        last_ts="", mtime=mtime, state=state, project_dir="-w-repo",
    )
    s.pid, s.cli_status, s.cli_waiting_for, s.cli_status_ts = pid, cli, why, ts
    s.cli_unreadable = unreadable
    return s


def test_被注册表覆盖的会话按注册表改判_不看hook标记_不挂问号():
    now = time.time()
    st.mark_await_perm("cov-busy")              # 一个新鲜的旧标记：注册表说在忙，不该提升
    rows = [
        _sess("cov-wait", state=st.RUN, mtime=now - 120, pid=11, cli="waiting",
              why="permission prompt", ts=now - 110),
        _sess("cov-busy", state=st.RUN, mtime=now - 120, pid=12, cli="busy", ts=now - 900),
        _sess("cov-think", state=st.PENDING, mtime=now - 11 * 60, pid=13, cli="busy", ts=now),
        _sess("cov-fresh", state=st.PENDING, mtime=now - 5, pid=14, cli="busy", ts=now),
    ]
    eeg._reclassify_with_proc(rows)
    got = {s.session_id: s.state for s in rows}
    assert got == {"cov-wait": st.AWAIT_PERM, "cov-busy": st.RUN,
                   "cov-think": st.THINKING_STALL, "cov-fresh": st.RUN}
    assert not any(s.perm_blind for s in rows), "注册表已经给了确定答案，不许再挂「说不准」"
    assert all(s.bucket for s in rows)


def test_没被覆盖_认得出进程_项目没接线才挂问号():
    """刻画 0.9.0 之前就有的那一支（它原来没有任何 pytest 覆盖）。"""
    now = time.time()
    unwired = _sess("u", state=st.RUN, mtime=now - 120, pid=21)
    fresh = _sess("f", state=st.RUN, mtime=now - 5, pid=22)
    st.mark_hook_alive("/w/wired")
    wired = _sess("w", state=st.RUN, mtime=now - 120, pid=23, cwd="/w/wired")
    eeg._reclassify_with_proc([unwired, fresh, wired])
    assert (unwired.perm_blind, fresh.perm_blind, wired.perm_blind) == (True, False, False)


def test_认不出进程的干活行也挂问号():
    """0.9.0 之前这一格（pid=0 + 运行）没有问号 —— 标记写在 pid>0 那支里，于是截图里
    那行连「说不准」都没有，显示成自信的绿色。"""
    now = time.time()
    quiet = _sess("q", state=st.RUN, mtime=now - 120)
    fresh = _sess("r", state=st.RUN, mtime=now - 5)
    eeg._reclassify_with_proc([quiet, fresh])
    assert (quiet.state, quiet.perm_blind) == (st.RUN, True)
    assert fresh.perm_blind is False, "刚动过的行不挂：宽限期就是为了不给每一行正常跑着的会话都挂"


def test_认不出进程_超30分钟没动静_仍判已中断且不挂问号():
    s = _sess("dead", state=st.STALLED, mtime=time.time() - 40 * 60)
    eeg._reclassify_with_proc([s])
    assert (s.state, s.perm_blind) == (st.INTERRUPTED, False)


def test_注册表记录认不出时_不判已中断():
    """格式变了 ≠ 进程没了。红灯是言之凿凿的事实，这时候说不出口。
    （原来还有「冷」标记，0.65.0删除，`idle` 行改断言它的 state 不被动。）"""
    now = time.time()
    stuck = _sess("odd1", state=st.STALLED, mtime=now - 40 * 60, unreadable="pidDomain不符")
    idle = _sess("odd2", state=st.TAKEOVER, mtime=now - 9 * 24 * 3600, unreadable="pidDomain不符")
    eeg._reclassify_with_proc([stuck, idle])
    assert (stuck.state, stuck.perm_blind) == (st.STALLED, True)
    assert idle.state == st.TAKEOVER


def test_横幅口径排除被覆盖的会话():
    now = time.time()
    rows = [_sess("a", state=st.RUN, mtime=now, pid=1, cli="busy", cwd="/w/a"),
            _sess("b", state=st.RUN, mtime=now, cwd="/w/b")]
    assert st.at_risk_cwds_of(rows) == {"/w/b"}


# ════════════════════════ 五、队友上卷与 bucket ════════════════════════

@pytest.fixture()
def projects(tmp_path, monkeypatch):
    d = tmp_path / "projects"
    d.mkdir()
    monkeypatch.setattr(st, "PROJECTS_DIR", str(d))
    return d


def _running_teammate(projects, sid):
    sub = projects / "-w-repo" / sid / "subagents"
    sub.mkdir(parents=True)
    ts = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 5))
    (sub / "agent-a1.jsonl").write_text(json.dumps({
        "type": "assistant", "timestamp": ts, "sessionId": sid, "isSidechain": True,
        "message": {"role": "assistant",
                    "content": [{"type": "tool_use", "name": "Bash", "input": {}}]}}) + "\n",
        encoding="utf-8")


def test_被注册表覆盖的会话不上卷_没被覆盖的上卷并重算bucket(projects):
    """按了 Esc、子 agent 的 transcript 还新鲜：注册表说 idle，上卷却会把它顶回绿色。
    后台队友真在跑时注册表本来就是 busy（`PF(tasks)`），上卷对被覆盖的会话是多余的。"""
    now = time.time()
    covered = _sess("cov", state=st.TAKEOVER, mtime=now - 60, pid=1, cli="idle")
    legacy = _sess("old", state=st.TAKEOVER, mtime=now - 60)
    for s in (covered, legacy):
        _running_teammate(projects, s.session_id)
    eeg._reclassify_with_proc([covered, legacy])
    eeg._enrich_teammates([covered, legacy], idle_min=30)
    assert covered.teammates_running == 1 and legacy.teammates_running == 1
    assert covered.state == st.TAKEOVER, "注册表说 idle，上卷不该把它顶成运行"
    assert (legacy.state, legacy.real_state) == (st.RUN, st.TAKEOVER)
    assert legacy.bucket == st.BUCKET_BUSY, "上卷成运行之后 bucket 还停在 ready —— 落错了栏"


# ════════════════════════ 六、你按了 Esc：打断标记判接管 ════════════════════════

def _transcript(tmp_path, *records):
    d = tmp_path / "-w-repo"
    d.mkdir(exist_ok=True)
    p = d / f"{uuid.uuid4()}.jsonl"
    p.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records),
                 encoding="utf-8")
    return str(p)


def _now_iso(offset=-5):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + offset))


@pytest.mark.parametrize("content,want", [
    ([{"type": "text", "text": "[Request interrupted by user for tool use]"}], st.TAKEOVER),
    ([{"type": "text", "text": "[Request interrupted by user]"}], st.TAKEOVER),
    ("[Request interrupted by user]", st.TAKEOVER),
    ("随便一句话", st.PENDING),
    ("[Request interrupted by user] 然后我又补了一句", st.PENDING),
    ([{"type": "tool_result", "content": "x"},
      {"type": "text", "text": "[Request interrupted by user]"}], st.RUN),
])
@pytest.mark.parametrize("cache", [False, True])
def test_打断标记结尾判接管_也要穿过缓存替身(tmp_path, content, want, cache):
    path = _transcript(tmp_path,
                       {"type": "assistant", "timestamp": _now_iso(-20),
                        "message": {"role": "assistant", "content": [{"type": "text", "text": "x"}]}},
                       {"type": "user", "timestamp": _now_iso(),
                        "message": {"role": "user", "content": content}})
    cold = st.scan_session(path, cache=cache)
    hot = st.scan_session(path, cache=cache)
    assert cold.state == want and hot.state == want, (
        f"{content!r}：命中缓存前后判成 {cold.state}/{hot.state}，应为 {want}")


_SO = "Structured output provided successfully"


@pytest.mark.parametrize("content,want", [
    ([{"type": "tool_result", "tool_use_id": "t1", "content": _SO}], st.TAKEOVER),
    ([{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": _SO}]}], st.TAKEOVER),
    ([{"type": "tool_result", "tool_use_id": "t1", "content": _SO, "is_error": True}], st.RUN),
    ([{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}], st.RUN),
    ([{"type": "tool_result", "tool_use_id": "t1", "content": _SO},
      {"type": "tool_result", "tool_use_id": "t2", "content": "ok"}], st.RUN),
])
@pytest.mark.parametrize("cache", [False, True])
def test_结构化输出交完判接管_也要穿过缓存替身(tmp_path, content, want, cache):
    """`claude -p --json-schema` 交完结论就退出，末条是 StructuredOutput 的结果：是轮次结束，不是被腰斩（0.57.0）。"""
    path = _transcript(tmp_path,
                       {"type": "assistant", "timestamp": _now_iso(-20),
                        "message": {"role": "assistant", "content": [
                            {"type": "tool_use", "id": "t1", "name": "StructuredOutput", "input": {}}]}},
                       {"type": "user", "timestamp": _now_iso(),
                        "message": {"role": "user", "content": content}})
    cold = st.scan_session(path, cache=cache)
    hot = st.scan_session(path, cache=cache)
    assert cold.state == want and hot.state == want, (
        f"{content!r}：命中缓存前后判成 {cold.state}/{hot.state}，应为 {want}")


# ════════════════════════ 六·补、并行工具：审批框弹着，末条却是别的工具的结果 ════════════════════════
#
# 真 CLI 端到端逮到的：plan 模式里模型把 Write（写计划文件）与 ExitPlanMode 放在
# 同一条消息里并行发出，Write 先跑完、结果晚于 ExitPlanMode 落盘。审批框弹着的时候 transcript
# 末条是 Write 的 tool_result —— 只看末条的话「等的是什么」答不出来，计划审批框被判成等授权。

def _assistant(*blocks, offset=-8):
    return {"type": "assistant", "timestamp": _now_iso(offset),
            "message": {"role": "assistant", "content": list(blocks)}}


def _result(tool_use_id, body="ok", offset=-6):
    return {"type": "user", "timestamp": _now_iso(offset),
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": tool_use_id, "content": body}]}}


_PROMPT = {"type": "user", "timestamp": _now_iso(-30),
           "message": {"role": "user", "content": "做个计划"}}
_PARALLEL = _assistant({"type": "tool_use", "id": "t-write", "name": "Write", "input": {}},
                       {"type": "tool_use", "id": "t-plan", "name": "ExitPlanMode", "input": {}})


@pytest.mark.parametrize("cache", [False, True])
def test_并行工具时_还没回结果的交互式调用要记下来(tmp_path, cache):
    path = _transcript(tmp_path, _PROMPT, _PARALLEL, _result("t-write"))
    pending = st.scan_session(path, cache=cache)
    assert pending.state == st.RUN and pending.awaiting_user is False   # 末条确实是 Write 的结果
    assert pending.pending_interactive is True, "审批框还弹着，扫描却没记下那次 ExitPlanMode"
    if cache:
        hits = st.scan_cache_stats()["hit"]
        hot = st.scan_session(path, cache=True)
        assert st.scan_cache_stats()["hit"] == hits + 1, "第二次没命中缓存，这一半什么也没测"
        assert hot.pending_interactive is True, "命中缓存之后这一位丢了"
    answered = st.scan_session(_transcript(tmp_path, _PROMPT, _PARALLEL, _result("t-write"),
                                           _result("t-plan", "approved", offset=-2)), cache=cache)
    assert answered.pending_interactive is False, "审批框答完了还记着"
    later = st.scan_session(_transcript(tmp_path, _PROMPT, _PARALLEL, _result("t-write"),
                                        {"type": "user", "timestamp": _now_iso(-1),
                                         "message": {"role": "user", "content": "算了换个思路"}}),
                            cache=cache)
    assert later.pending_interactive is False, "你说了新的一句话，上一轮剩下的就不算数"


def test_并行工具时_注册表说在等_判成提问框而不是等授权():
    now = time.time()
    s = _sess("plan", state=st.RUN, mtime=now - 3, pid=1, cli="waiting",
              why="permission prompt", ts=now - 3)
    s.pending_interactive = True
    eeg._reclassify_with_proc([s])
    assert (s.state, s.awaiting_user) == (st.TAKEOVER, True), \
        "计划审批框（注册表里记成 permission prompt）被判成了等授权"
    bash = _sess("bash", state=st.RUN, mtime=now - 3, pid=2, cli="waiting",
                 why="permission prompt", ts=now - 3)
    eeg._reclassify_with_proc([bash])
    assert bash.state == st.AWAIT_PERM, "没有没回的交互式调用时，权限弹窗仍是等授权"


# ════════════════════════ 七、等待时长 ════════════════════════

def test_等待时长_注册表说waiting时用它的时刻():
    now = time.time()
    s = _sess("w", state=st.AWAIT_PERM, mtime=now - 600, pid=1, cli="waiting",
              why="permission prompt", ts=now - 500)
    assert wire.compute_waiting_sec(s, now) == 500


# ════════════════════════ 八、子进程端到端：不打 proc_map 的桩 ════════════════════════

def _iso(age_sec):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - age_sec))


def _board(tmp_path, sid, *, age_sec, reg_over=None, write_reg=True, pid=None):
    """临时 HOME 里放一个末条是 Bash tool_use 的会话 + 一条注册表记录，跑真的 `--json`。"""
    home = tmp_path / "home"
    proj = home / ".claude" / "projects" / "-w-repo"
    proj.mkdir(parents=True)
    (home / ".config" / "session-board").mkdir(parents=True)
    recs = [{"type": "user", "timestamp": _iso(age_sec + 30), "sessionId": sid, "cwd": "/w/repo",
             "message": {"role": "user", "content": "跑一下"}},
            {"type": "assistant", "timestamp": _iso(age_sec), "sessionId": sid, "cwd": "/w/repo",
             "message": {"role": "assistant",
                         "content": [{"type": "tool_use", "name": "Bash", "input": {}}]}}]
    (proj / f"{sid}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs),
                                       encoding="utf-8")
    if write_reg:
        d = home / ".claude" / "sessions"
        d.mkdir()
        rec = _record(pid, sid, status="waiting", waitingFor="permission prompt")
        for k, v in (reg_over or {}).items():
            if v is _DROP:
                rec.pop(k, None)
            else:
                rec[k] = v
        (d / f"{pid}.json").write_text(json.dumps(rec), encoding="utf-8")
    env = {**os.environ, "HOME": str(home), "CLAUDE_CONFIG_DIR": str(home / ".claude"),
           "PYTHONDONTWRITEBYTECODE": "1", "LANG": "en_US.UTF-8"}
    r = subprocess.run([sys.executable, BOARD, "--json", "--window", "0"], cwd=HERE, env=env,
                       capture_output=True, text=True, timeout=180)
    assert r.returncode == 0, r.stderr[-400:]
    rows = {s["session_id"]: s for s in json.loads(r.stdout)}
    return rows[sid], env


def test_端到端_注册表说在等授权_看板就判等授权(tmp_path, sleeper):
    pid = sleeper()
    sid = str(uuid.uuid4())
    s, env = _board(tmp_path, sid, age_sec=5, pid=pid)
    assert (s["state"], s["pid"], s["cli_status"]) == ("AWAIT_PERM", pid, "waiting"), (
        "截图里那个 bug：注册表明明写着 waiting / permission prompt，看板却不是等授权")
    assert s["perm_blind"] is False
    r = subprocess.run([sys.executable, BOARD, "--explain", sid, "--json"], cwd=HERE, env=env,
                       capture_output=True, text=True, timeout=120)
    ex = json.loads(r.stdout)["explain"]["cli_registry"]
    assert ex["adopted"]["status"] == "waiting" and ex["override_state"] == "AWAIT_PERM"


@pytest.mark.parametrize("label,age,over,write,want", [
    # 不认识的状态名：只用来认进程，退回「argv 认得出」那一档（照旧看 hook 标记、该挂 ? 就挂）
    ("status 改了名", 120, {"status": "requires_action"}, True,
     dict(state="RUN", pid=True, cli_status="", perm_blind=True)),
    # waitingFor 换了键名：等待原因读不到 ⇒ 按「等你回答」处理，落蓝不落绿
    ("waitingFor 换了键名", 5, {"waitingFor": _DROP, "waitingReason": "permission prompt"}, True,
     dict(state="TAKEOVER", pid=True, awaiting_user=True)),
    # 进程已不在（procStart 对不上）：当作没有记录；30 分钟没动静 ⇒ 已中断，同以前
    ("procStart 对不上", 40 * 60, {"procStart": "1"}, True,
     dict(state="INTERRUPTED", pid=False, perm_blind=False)),
    # 认不出（pidDomain 不符）：不判已中断，挂 ?
    ("pidDomain 不符", 40 * 60, {"pidDomain": "linux:另一台:pid:[1]"}, True,
     dict(state="STALLED", pid=False, perm_blind=True, cli_unreadable="pidDomain不符")),
    # 目录不存在（老 CLI）：认不出进程的干活行挂 ?
    ("注册表目录不存在", 120, None, False, dict(state="RUN", pid=False, perm_blind=True)),
])
def test_端到端_格式漂移时各自退到该退的那一档(tmp_path, sleeper, label, age, over, write, want):
    pid = sleeper()
    s, _ = _board(tmp_path, str(uuid.uuid4()), age_sec=age, reg_over=over, write_reg=write,
                  pid=pid)
    for k, v in want.items():
        if k == "pid":
            assert (s["pid"] == pid) is v, f"{label}：pid={s['pid']}"
        else:
            assert s[k] == v, f"{label}：{k}={s[k]!r}，应为 {v!r}"
