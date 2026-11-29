"""删除守卫第二道（transcript 新鲜度）在注册表之后的收窄（0.11.28）。

## 这套守的是哪个 bug

2026-10-24 维护者关掉一个会话的标签页，回看板点删除，连点几次都被拒：守卫对所有会话一律
「transcript 2 分钟内写过就当还活着」。中间又点开看了一眼再关上，关闭时 CLI 补写的
cost-state / mode 让 2 分钟重新计起。这道判据写在 CLI 会话注册表之前，那时新开的会话
argv 里没有会话 ID，认不出进程；现在会写注册表的 CLI 活着就一定有记录，不在表里 = 已退出。

## 两头都要守

- 刚关掉的、会写注册表的 CLI 写的：马上能删（本次修的）。
- 老 CLI 写的、注册表里有记录的、注册表不可用的：照旧等 2 分钟（原来那道守卫防的是删掉活
  会话后进程在原路径重建文件、把历史切成碎片，别为修这个把它拆了）。
"""
import json
import os
import subprocess
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
BOARD = os.path.join(HERE, "session_board.py")
sys.path.insert(0, HERE)

import session_state as st  # noqa: E402
import system_metrics as sm  # noqa: E402

PROJ = "-w-repo"


# 删除走真 CLI（扩展调的就是 `session_board.py --trash`），HOME 与 CLAUDE_CONFIG_DIR 指进 tmp；
# 进程内的断言（registry_trace / looks_live）把同样两处目录 monkeypatch 过去，两边看的是同一份盘。
@pytest.fixture()
def home(tmp_path):
    return tmp_path / "home"


@pytest.fixture()
def projects(home, monkeypatch):
    d = home / ".claude" / "projects"
    (d / PROJ).mkdir(parents=True)
    monkeypatch.setattr(st, "PROJECTS_DIR", str(d))
    return d / PROJ


@pytest.fixture()
def reg(home, monkeypatch):
    d = home / ".claude" / "sessions"
    d.mkdir(parents=True)
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(d))
    return d


def _transcript(proj, sid: str, version: "str | None", tail_meta: bool = True) -> str:
    """刚写过的 transcript：一条带 version 的 user 记录，末尾跟着关闭时补写的、不带 version 的几条。"""
    rec = {"type": "user", "message": {"role": "user", "content": "x"}, "sessionId": sid}
    if version is not None:
        rec["version"] = version
    lines = [json.dumps(rec)]
    if tail_meta:
        lines += [json.dumps({"type": "last-prompt", "lastPrompt": "x", "sessionId": sid}),
                  json.dumps({"type": "cost-state", "sessionId": sid, "totalCostUSD": 0.5}),
                  json.dumps({"type": "mode", "mode": "normal", "sessionId": sid})]
    p = proj / f"{sid}.jsonl"
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return str(p)


def _trash(home, sid: str) -> dict:
    env = {**os.environ, "HOME": str(home), "CLAUDE_CONFIG_DIR": str(home / ".claude"),
           "PYTHONDONTWRITEBYTECODE": "1"}
    r = subprocess.run([sys.executable, BOARD, f"--trash={sid}", f"--project={PROJ}"],
                       cwd=HERE, env=env, capture_output=True, text=True, timeout=60)
    return json.loads(r.stdout)


def test_刚关掉的新CLI会话_马上能删(home, projects, reg):
    _transcript(projects, "s-new", "2.1.309")
    assert st.looks_live("s-new", PROJ), "没给注册表信息时应照旧按新鲜度判"
    r = _trash(home, "s-new")
    assert r["ok"], f"注册表里没有、写它的是会写注册表的 CLI，却被拒了：{r}"


@pytest.mark.parametrize("version", ["2.1.200", None, "nightly"])
def test_老CLI或认不出版本_照旧等两分钟(home, projects, reg, version):
    _transcript(projects, "s-old", version)
    r = _trash(home, "s-old")
    assert not r["ok"] and "2 min" in r["error"], f"老 CLI 的新鲜会话被删了：{r}"


def test_注册表里有认不出的记录_照旧等两分钟(home, projects, reg):
    _transcript(projects, "s-odd", "2.1.309")
    # 文件名用本进程的 pid（得是活进程，否则判成崩溃留下的旧文件），记录里的 pid 对不上 → 认不出
    (reg / f"{os.getpid()}.json").write_text(json.dumps({"sessionId": "s-odd", "pid": 1}),
                                             encoding="utf-8")
    assert sm.registry_trace("s-odd") is True
    r = _trash(home, "s-odd")
    assert not r["ok"], f"注册表里留着这个会话的记录却被删了：{r}"


def test_注册表目录不在_照旧等两分钟(home, projects, monkeypatch):
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(home / ".claude" / "sessions"))
    _transcript(projects, "s-noreg", "2.1.309")
    assert sm.registry_trace("s-noreg") is None
    assert not _trash(home, "s-noreg")["ok"]


def test_工具输出里的version不算CLI版本(home, projects, reg):
    sid = "s-pkg"
    old = {"type": "user", "version": "2.1.200", "sessionId": sid,
           "message": {"role": "user", "content": [{"type": "tool_result",
                                                    "content": '{"version":"9.9.9"}'}]}}
    (projects / f"{sid}.jsonl").write_text(json.dumps(old) + "\n", encoding="utf-8")
    assert st.looks_live(sid, PROJ, registry_seen=False), "message 里的 version 被当成了 CLI 版本"


def test_两分钟前的会话_不看版本也能删(home, projects, reg):
    p = _transcript(projects, "s-cold", None)
    os.utime(p, (0, 0))
    assert not st.looks_live("s-cold", PROJ)
    assert _trash(home, "s-cold")["ok"]
