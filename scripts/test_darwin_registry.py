"""macOS 上的 CLI 会话注册表（`~/.claude/sessions/<pid>.json`）。

以前 macOS 没有 /proc、校验不了 procStart，整张注册表不用，状态全靠 transcript 推断（分不清
「在跑工具」与「卡在授权框」）。现在用 `ps` 校验：进程在不在、UTC 下的 lstart 与 procStart 逐字相等、
pidDomain 是 `darwin`。

只走公开面（`cli_registry` / `registry_trace` / `proc_map`）。`sys.platform` 钉成 darwin，`ps` 换成按进程表
作答的桩，所以在 Linux CI 上也跑。记录格式照 2026-11-06 一台 Mac 上 CLI 2.1.318 写的真文件。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import system_metrics as sm  # noqa: E402

CLAUDE = "/Users/u/.vscode/extensions/anthropic.claude-code-2.1.318-darwin-arm64/resources/native-binary/claude"
HOST = 87651
SID_A = "0bc3ee86-0000-4000-8000-00000000000a"
SID_B = "da42d5e6-0000-4000-8000-00000000000b"


def _proc(utc: str, local: str, ppid: int = HOST, comm: str = CLAUDE, args: "str | None" = None) -> dict:
    return {"utc": utc, "local": local, "ppid": ppid, "comm": comm,
            "args": args if args is not None else f"{comm} --output-format stream-json --verbose"}


class _Ps:
    """`ps` 的桩：按进程表作答。`lstart` 只有带 TZ=UTC 才给 UTC，否则给本地时间（东八区）。
    `broken=True` 时 ps 本身跑不起来。"""

    def __init__(self, procs: dict, broken: bool = False):
        self.procs, self.broken = procs, broken

    def __call__(self, argv, env=None, **_kw):
        if self.broken:
            raise OSError("ps: not found")
        if argv[:2] == ["ps", "-eo"]:                      # proc_map 的进程总表
            lines = ["  PID    RSS ELAPSED ARGS"]
            lines += [f"{pid} 400000 01:00:00 {p['args']}" for pid, p in self.procs.items()]
            return subprocess.CompletedProcess(argv, 0, "\n".join(lines) + "\n", "")
        pid = int(argv[-1])
        field = argv[argv.index("-o") + 1].rstrip("=")
        if pid == os.getpid() and field == "pid":
            return subprocess.CompletedProcess(argv, 0, f"{pid}\n", "")
        p = self.procs.get(pid)
        if p is None:
            return subprocess.CompletedProcess(argv, 1, "", "")
        val = {"pid": str(pid), "ppid": str(p["ppid"]), "comm": p["comm"], "args": p["args"],
               "time": "0:01.00",
               "lstart": p["utc"] if (env or {}).get("TZ") == "UTC" else p["local"]}[field]
        return subprocess.CompletedProcess(argv, 0, f"{val}    \n", "")


@pytest.fixture
def reg(monkeypatch, tmp_path):
    d = tmp_path / "sessions"
    d.mkdir()
    monkeypatch.setattr(sm.sys, "platform", "darwin")
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(d))
    monkeypatch.delenv("CUTLET_HOST_PID", raising=False)

    def setup(procs: dict, records: list, broken: bool = False):
        for r in records:
            rec = {"pid": r["pid"], "sessionId": r["sid"], "status": r.get("status", "idle"),
                   "statusUpdatedAt": r.get("ts", 1793932037956), "kind": "interactive",
                   "entrypoint": "claude-vscode", "pidDomain": r.get("dom", "darwin")}
            if "start" in r:
                rec["procStart"] = r["start"]
            (d / f"{r['pid']}.json").write_text(json.dumps(rec), encoding="utf-8")
        monkeypatch.setattr(sm.subprocess, "run", _Ps(procs, broken))
    return setup


PROCS = {52979: _proc("Fri Nov  6 03:32:08 2026", "Fri Nov  6 11:32:08 2026")}


def test_procStart按UTC对上就采用(reg):
    reg(PROCS, [{"pid": 52979, "sid": SID_A, "start": "Fri Nov  6 03:32:08 2026", "status": "waiting"}])
    adopted, unreadable = sm.cli_registry()
    assert adopted[SID_A]["pid"] == 52979
    assert adopted[SID_A]["status"] == "waiting" and adopted[SID_A]["holder"] == "vscode"
    assert unreadable == {}
    assert sm.registry_trace(SID_A) is True


def test_procStart对不上_pid被复用_当作没有记录(reg):
    reg(PROCS, [{"pid": 52979, "sid": SID_A, "start": "Thu Nov  5 01:00:00 2026"}])
    assert sm.cli_registry() == ({}, {})
    assert sm.registry_trace(SID_A) is False


def test_进程已不在_当作没有记录(reg):
    reg({}, [{"pid": 52979, "sid": SID_A, "start": "Fri Nov  6 03:32:08 2026"}])
    assert sm.cli_registry() == ({}, {})


def test_pidDomain不是darwin_认不出(reg):
    reg(PROCS, [{"pid": 52979, "sid": SID_A, "start": "Fri Nov  6 03:32:08 2026", "dom": "linux:abc:pid:[1]"}])
    assert sm.cli_registry() == ({}, {SID_A: "pidDomain不符"})


@pytest.mark.parametrize("comm,args,ok", [
    (CLAUDE, None, True),
    (CLAUDE, "claude-wrapper --resume x", True),               # argv[0] 被包装器改了，comm 照样认得出
    ("/opt/homebrew/bin/node", "node /x/claude-code/cli.js", True),  # npm 装法
    ("/usr/bin/python3", None, False),                          # pid 被别的程序复用了
])
def test_没有procStart时_那个pid得是claude进程(reg, comm, args, ok):
    reg({52979: _proc("x", "x", comm=comm, args=args)}, [{"pid": 52979, "sid": SID_A}])
    assert (SID_A in sm.cli_registry()[0]) is ok


def test_ps跑不起来_整张表不用_删除守卫退回只看新鲜度(reg):
    reg(PROCS, [{"pid": 52979, "sid": SID_A, "start": "Fri Nov  6 03:32:08 2026"}], broken=True)
    assert sm.cli_registry() == ({}, {})
    assert sm.registry_trace(SID_A) is None        # 不是 False：False 会让守卫放过活会话


def test_同一会话两条_取进程启动晚的(reg):
    procs = {100: _proc("Thu Nov  5 03:00:00 2026", "Thu Nov  5 11:00:00 2026"),
             200: _proc("Fri Nov  6 03:00:00 2026", "Fri Nov  6 11:00:00 2026")}
    # 旧进程的状态反而改得更晚：只比状态时刻会挑中它
    reg(procs, [{"pid": 100, "sid": SID_B, "start": "Thu Nov  5 03:00:00 2026", "status": "waiting", "ts": 9e12},
                {"pid": 200, "sid": SID_B, "start": "Fri Nov  6 03:00:00 2026", "status": "busy", "ts": 1e12}])
    got = sm.cli_registry()[0][SID_B]
    assert (got["pid"], got["status"], got["dup_pids"]) == (200, "busy", [100])


def test_proc_map认出进程_带状态与本窗口归属(reg, monkeypatch):
    reg(PROCS, [{"pid": 52979, "sid": SID_A, "start": "Fri Nov  6 03:32:08 2026", "status": "busy"}])
    monkeypatch.setenv("CUTLET_HOST_PID", str(HOST))
    m = sm.proc_map()[SID_A]
    assert (m["pid"], m["cli_status"], m["in_host"], m["cli_holder"]) == (52979, "busy", True, "vscode")
    monkeypatch.setenv("CUTLET_HOST_PID", "4242")
    assert sm.proc_map()[SID_A]["in_host"] is False


@pytest.mark.skipif(sys.platform != "darwin", reason="只在 macOS 上能读真注册表")
def test_真机macOS_本会话进程在注册表里():
    sid = os.environ.get("CLAUDE_CODE_SESSION_ID")
    if not sid:
        pytest.skip("不在 Claude Code 会话里跑")
    old = sm.CLI_SESSIONS_DIR
    try:
        sm.CLI_SESSIONS_DIR = None          # 按 CLAUDE_CONFIG_DIR / 默认配置根现解析（conftest 默认指向空目录）
        assert sid in sm.cli_registry()[0]
    finally:
        sm.CLI_SESSIONS_DIR = old
