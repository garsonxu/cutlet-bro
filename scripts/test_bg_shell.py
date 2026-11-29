"""后台（0.11.23）：说完一轮、run_in_background 的命令还在跑。

三段各测各的：进程树那一半（`proc_map` 的 `bg_shells`，起真进程）、transcript 那一半（扫描的
`last_human_ts`）、改判回填（`pick_bg` 与 `_reclassify_with_proc`）。

Bash 工具命令的认法取自 CLI 2.1.304：命令行末尾无条件接 ` && pwd -P >| <cwd 文件>`。
"""
import datetime as _dt
import json
import os
import signal
import socket
import subprocess
import sys
import time

import pytest

import eeg
import session_state as st
import system_metrics as sm

_SID = "88888888-0000-0000-0000-000000000001"


def _iso_env() -> dict:
    """替身进程只是 sleep / http.server，不读会话数据；照本目录的规矩照样钉死 HOME 与
    CLAUDE_CONFIG_DIR（`test_subprocess_isolation` 按语法查）。"""
    home = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".no-such-home")
    return {**os.environ, "HOME": home, "CLAUDE_CONFIG_DIR": os.path.join(home, ".claude")}


# ── 进程树：起一个替身 claude，它下面挂各种子进程 ──

# 替身 claude 的脚本。标记串经环境变量传给中间层，免得中间层自己的命令行也带上它。
# 真解释器路径也经环境变量传：argv[0] 改成了 `/x/native-binary/claude`，替身里的 `sys.executable`
# 跟着变成这个不存在的路径，拿它起子进程会直接失败 —— 服务那条用例就会因为服务根本没起来而假绿。
_FAKE_CLAUDE = r"""
import os, subprocess, sys, time
mode, cwd_file = sys.argv[1], sys.argv[2]
py = os.environ["REAL_PY"]
tail = " && pwd -P >| " + cwd_file
if "bg" in mode:
    subprocess.Popen(["/bin/bash", "-c", "sleep 300" + tail])
if "server" in mode:
    subprocess.Popen(["/bin/bash", "-c",
                      py + " -m http.server " + os.environ["SERVER_PORT"] + " --bind 127.0.0.1" + tail])
if "plain" in mode:
    subprocess.Popen(["/bin/bash", "-c", "sleep 300"])
if "nested" in mode:
    os.environ["NESTED_CMD"] = "sleep 300" + tail
    subprocess.Popen([py, "-c",
                      "import os, subprocess, time; "
                      "subprocess.Popen(['/bin/bash', '-c', os.environ['NESTED_CMD']]); "
                      "time.sleep(300)"])
print("ready", flush=True)
time.sleep(300)
"""


@pytest.fixture()
def fake_claude(tmp_path):
    if sys.platform == "darwin":
        pytest.skip("macOS上不支持：后台Shell进程树与监听端口探测（本期不移植）")
    procs = []

    def spawn(mode: str, port: int = 0) -> subprocess.Popen:
        p = subprocess.Popen(
            ["/x/native-binary/claude", "-c", _FAKE_CLAUDE, mode, str(tmp_path / "cwd"),
             "--resume", _SID],
            executable=sys.executable,
            env={**_iso_env(), "REAL_PY": sys.executable, "SERVER_PORT": str(port)},
            stdout=subprocess.PIPE, text=True,
            start_new_session=True)
        procs.append(p)
        assert p.stdout.readline().strip() == "ready"
        return p

    yield spawn
    for p in procs:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()


def _settle(want, timeout: float = 8.0):
    """反复取 `proc_map`，直到这个会话的 `bg_shells` 条数等于 want（子进程 exec、服务绑端口要时间）。"""
    got = None
    end = time.time() + timeout
    while time.time() < end:
        got = sm.proc_map().get(_SID, {}).get("bg_shells")
        if got is not None and len(got) == want:
            return got
        time.sleep(0.2)
    return got


def test_带标记的直接子进程算一条后台命令(fake_claude):
    fake_claude("bg")
    got = _settle(1)
    assert got is not None and len(got) == 1, f"直接子进程是 Bash 工具命令，应计 1 条，实际 {got}"
    assert 0 <= got[0] < 60


def _tree(pid: int) -> set:
    """pid 与全部子孙，按 `ps` 的 ppid 列现算（独立于实现里走 /proc children 的那份）。"""
    out = subprocess.run(["ps", "-eo", "pid=,ppid="], capture_output=True, text=True,
                         check=False).stdout
    kids: dict = {}
    for ln in out.splitlines():
        a, b = ln.split()
        kids.setdefault(int(b), []).append(int(a))
    seen, todo = {pid}, [pid]
    while todo:
        for k in kids.get(todo.pop(), []):
            seen.add(k)
            todo.append(k)
    return seen


def _free_port() -> int:
    with socket.socket() as so:
        so.bind(("127.0.0.1", 0))
        return so.getsockname()[1]


def _wait_listening(port: int, timeout: float = 8.0) -> bool:
    """服务真的绑上了端口（独立于实现的读法：连一下。CI 的 runner 上没有 `ss`）。
    没有这道前提，服务没起来时「不计」也会成立，用例是假绿。"""
    end = time.time() + timeout
    while time.time() < end:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.2)
    return False


def test_监听端口的不算(fake_claude):
    port = _free_port()
    fake_claude("server", port)
    assert _wait_listening(port), "前提：http.server 真的绑上了端口"
    assert sm.proc_map()[_SID]["bg_shells"] == [], "后台挂着预览服务器的会话是在等你看，不能算后台命令"


def test_服务与普通命令混着只数普通的(fake_claude):
    port = _free_port()
    fake_claude("bg+server", port)
    assert _wait_listening(port), "前提：http.server 真的绑上了端口"
    got = sm.proc_map()[_SID]["bg_shells"]
    assert len(got) == 1, f"服务那条不该算，sleep 那条该算，实际 {got}"


def test_没标记的与孙进程不算(fake_claude):
    p = fake_claude("plain+nested")
    time.sleep(1.0)
    tree = _tree(p.pid)
    assert len(tree) >= 5, f"前提：替身、两个 bash、中间层、孙 bash 都起来了，实际 {tree}"
    assert sm.proc_map()[_SID]["bg_shells"] == [], \
        "没带标记的直接子进程、带标记却不是直接子进程（管道里 fork 的子 shell 就是这样）都不算"


# ── transcript：你最后一句话的时刻 ──

def _iso(t: float) -> str:
    return _dt.datetime.fromtimestamp(t, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _user(content, t: float, **extra) -> dict:
    return {"type": "user", "timestamp": _iso(t), "sessionId": _SID,
            "message": {"role": "user", "content": content}, **extra}


def _say(text: str, t: float) -> dict:
    return {"type": "assistant", "timestamp": _iso(t), "sessionId": _SID,
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}}


def _scan(tmp_path, *records):
    d = tmp_path / "-w-repo"
    d.mkdir(exist_ok=True)
    p = d / f"{_SID}.jsonl"
    p.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
    s = st.scan_session(str(p))
    assert s is not None
    return s


T0 = 1_790_000_000.0


def test_人话按origin认_任务通知与工具结果不算(tmp_path):
    s = _scan(tmp_path,
              _user("合一下PR", T0, origin={"kind": "human"}),
              _say("在等CI", T0 + 5),
              _user([{"type": "tool_result", "tool_use_id": "x", "content": "ok"}], T0 + 10),
              _user("<task-notification>\n<status>completed</status>", T0 + 20,
                    origin={"kind": "task-notification"}),
              _say("合好了", T0 + 30))
    assert s.last_human_ts == pytest.approx(T0)


def test_没有origin的_压缩摘要与compact不算_SDK提示算(tmp_path):
    """当前 CLI 仍在写大量不带 origin 的 user 记录。压缩摘要当成人话的话，一次自动压缩就会把
    压缩前起的后台命令全筛掉。"""
    s = _scan(tmp_path,
              _user("跑一下评测", T0),                    # SDK / 老 CLI 的提示：没有 origin
              _say("起了后台任务", T0 + 5),
              _user("<command-name>/compact</command-name>", T0 + 50),
              _user("This session is being continued from a previous conversation…", T0 + 60,
                    isCompactSummary=True),
              _say("继续", T0 + 70))
    assert s.last_human_ts == pytest.approx(T0)


def test_claude_p的提示另记_不算人话_后台仍从它算起(tmp_path):
    """0.15.0：`claude -p` 的提示带 `turnOrigin: "sdk"`、没有 `origin`。编排会话续跑一次不该刷新
    「回报后没人话」；但无头会话这一轮起的后台命令仍要认，所以另记一个键，`pick_bg` 取两者晚的那个。"""
    s = _scan(tmp_path,
              _user("合一下PR", T0, origin={"kind": "human"}, turnOrigin="human"),
              _say("合好了", T0 + 5),
              _user("（编排会话续跑：会话 x 让你在后台接着做）", T0 + 100, turnOrigin="sdk", promptSource="sdk"),
              _say("起了后台任务", T0 + 105))
    assert (s.last_human_ts, s.last_sdk_ts) == (pytest.approx(T0), pytest.approx(T0 + 100))
    assert "last_sdk_ts" not in s.as_dict()
    k = _sess("k", state=st.TAKEOVER, elapsed=[60], said=0.0)
    k.last_sdk_ts = time.time() - 120
    eeg._reclassify_with_proc([k])
    assert k.bg_cmds == 1, "spawn起的子会话只有sdk提示：这一轮起的后台命令照样认"


def test_没有人话就是0(tmp_path):
    s = _scan(tmp_path, _say("hi", T0))
    assert s.last_human_ts == 0.0


def test_后台原料不出境(tmp_path):
    s = _scan(tmp_path, _user("hi", T0, origin={"kind": "human"}), _say("ok", T0 + 1))
    s.bg_elapsed = [30]
    d = s.as_dict()
    assert "bg_elapsed" not in d and "last_human_ts" not in d
    assert d["bg_cmds"] == 0 and d["bg_since"] == 0.0


# ── 改判：pick_bg 与回填 ──

def test_pick_bg各种情况():
    now = 1_800_000_000.0
    said = now - 600                                     # 你 10 分钟前说的话
    assert st.pick_bg([120], said, now) == (1, now - 120)
    assert st.pick_bg([900], said, now) == (0, 0.0), "你说话之前就起的命令不算"
    assert st.pick_bg([601], said, now) == (1, now - 601), "留 1 秒给 etime 取整"
    assert st.pick_bg([120], 0.0, now) == (0, 0.0), "不知道你最后一句话的时刻就一律不认"
    assert st.pick_bg([], said, now) == (0, 0.0)
    old = st.BG_MAX_SEC + 10
    assert st.pick_bg([old], now - old - 60, now) == (0, 0.0), "跑满 3 小时的不算"
    # 混合：一条过筛、一条早于你最后一句话的旧 watcher —— 条数与时刻都只按过筛那条
    assert st.pick_bg([120, 5 * 3600], said, now) == (1, now - 120)
    assert st.pick_bg([120, 300], said, now) == (2, now - 300), "两条都算时取最早那条"


def _sess(sid, *, state, elapsed, pid=4242, awaiting=False, said=None):
    s = st.SessionInfo(
        session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
        ai_title="", ai_title_windowed=False, cwd="/w/repo", git_branch="main",
        last_ts="", mtime=time.time() - 30, state=state, project_dir="-w-repo",
    )
    s.pid = pid
    s.bg_elapsed = elapsed
    s.awaiting_user = awaiting
    s.last_human_ts = time.time() - 600 if said is None else said
    return s


def test_改判只填标记不改状态():
    s = _sess("a", state=st.TAKEOVER, elapsed=[120])
    eeg._reclassify_with_proc([s])
    assert s.state == st.TAKEOVER and s.bg_cmds == 1
    assert s.bg_since == pytest.approx(time.time() - 120, abs=2)
    assert s.bucket == st.bucket_of(st.TAKEOVER, False)


def test_提问框开着_进程没了_在跑的_都不填():
    for s in (_sess("b", state=st.TAKEOVER, elapsed=[120], awaiting=True),
              _sess("c", state=st.TAKEOVER, elapsed=[120], pid=0),
              _sess("d", state=st.RUN, elapsed=[120])):
        eeg._reclassify_with_proc([s])
        assert s.bg_cmds == 0 and s.bg_since == 0.0, s.session_id


def test_早于最后一句话的不填():
    s = _sess("e", state=st.TAKEOVER, elapsed=[1200])
    eeg._reclassify_with_proc([s])
    assert s.bg_cmds == 0
