"""流水线会话退出即了结（0.63.0）。

消息监视判读、Codex评审、会议纪要、回放与连通测试这类一次性 `claude -p`：结论由起它的程序读走，没人会去打开。
这里钉住：认法（启动方的「流水线·」会话名优先；改不了启动方时按适配配置的首句前缀，只认程序起的；接力子会话不算）、
进无头组、进程退出才了结、自动归档不因挂在线下就跳过、自动归档扫全部会话而不是最新 SEARCH_CAP 个。
"""

import json
import os
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

import adapter
import session_board as sb
import session_state as ss

DAY = 86400
PARENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
PROMPTS = ["读 /home/vscode/.local/state/cutletbro/inbox-watch/work/", "只回复"]


@pytest.fixture
def cfg(tmp_path):
    p = tmp_path / "cutlet-bro.config.json"
    p.write_text(json.dumps({"version": 1, "pipelinePrompts": PROMPTS}, ensure_ascii=False), encoding="utf-8")
    adapter.set_path(str(p))
    yield p
    adapter.set_path(None)


def _s(**kw):
    base = dict(custom_title="", handoff_parent_hint="", cwd="/workspaces/x", entrypoint="sdk-cli",
                first_turn_origin="sdk", first_prompt="", state=ss.TAKEOVER, live=False, pipeline=False)
    return SimpleNamespace(**{**base, **kw})


# —— 认法 ——

def test_启动方给的会话名优先_不看首句与入口(cfg):
    assert ss.is_pipeline(_s(custom_title="流水线·消息监视判读", entrypoint="claude-vscode", first_turn_origin="human"))
    assert ss.is_pipeline(_s(custom_title="流水线·Codex评审 #3514", handoff_parent_hint=PARENT))
    assert not ss.is_pipeline(_s(custom_title="消息监视判读"))


def test_首句前缀只认程序起的(cfg):
    p = "读 /home/vscode/.local/state/cutletbro/inbox-watch/work/20261115/context.md，判断"
    assert ss.is_pipeline(_s(first_prompt=p))
    assert ss.is_pipeline(_s(first_prompt="只回复ok", entrypoint="claude-vscode", first_turn_origin="sdk"))
    assert not ss.is_pipeline(_s(first_prompt="只回复ok", entrypoint="claude-vscode", first_turn_origin="human")), \
        "人在面板里敲同一句不算"
    assert not ss.is_pipeline(_s(first_prompt="只回复ok", entrypoint="claude-vscode", first_turn_origin="")), \
        "老CLI不写turnOrigin，按人开的处理"
    assert not ss.is_pipeline(_s(first_prompt="帮我看下这个PR"))


def test_接力子会话不是流水线(cfg):
    assert not ss.is_pipeline(_s(first_prompt="只回复ok", handoff_parent_hint=PARENT))
    assert not ss.is_pipeline(_s(cwd="/tmp/codex-line-1234abcd-rv", handoff_parent_hint=PARENT))


def test_Codex评审按cwd认(cfg):
    assert ss.is_pipeline(_s(cwd="/tmp/codex-line-1234abcd-rv", first_prompt="你是hub的维护者，评审 PR #3157。"))


def test_没配首句前缀时只认会话名与Codex评审(tmp_path):
    p = tmp_path / "plain.json"
    p.write_text(json.dumps({"version": 1}), encoding="utf-8")
    adapter.set_path(str(p))
    try:
        assert not ss.is_pipeline(_s(first_prompt="只回复ok"))
        assert ss.is_pipeline(_s(custom_title="流水线·x"))
    finally:
        adapter.set_path(None)


@pytest.mark.parametrize("bad", [["ok", ""], ["  "], "只回复", [1], None])
def test_首句前缀写错算配置错(tmp_path, bad):
    _, err = adapter._check({"version": 1, "pipelinePrompts": bad})
    assert err == "pipelinePrompts 要是非空字符串的列表"


# —— 了结 ——

@pytest.mark.parametrize("state,live,want", [
    (ss.TAKEOVER, False, True), (ss.INTERRUPTED, False, True),
    (ss.TAKEOVER, True, False), (ss.RUN, False, False)])
def test_进程退出才了结(state, live, want):
    s = _s(pipeline=True, state=state, live=live)
    assert ss.closed_by_pipeline(s) is want


def test_不是流水线的不因此了结():
    assert not ss.closed_by_pipeline(_s(pipeline=False))


# —— 端到端：真 transcript 走 iter_sessions ——

def _write(root: Path, sid: str, text: str, origin: str, age_days: float, entrypoint: str = "sdk-cli",
           title: str = "", proj: str = "-tmp-probe") -> Path:
    t = time.time() - age_days * DAY
    iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
    recs = [{"type": "user", "timestamp": iso, "entrypoint": entrypoint, "turnOrigin": origin,
             "message": {"role": "user", "content": text}},
            {"type": "assistant", "timestamp": iso, "entrypoint": entrypoint,
             "message": {"role": "assistant", "content": [{"type": "text", "text": "好"}]}}]
    if title:      # `claude -p --name` 写的那条（2.1.322 实测落在首条用户消息之前）
        recs.insert(0, {"type": "custom-title", "customTitle": title, "sessionId": sid})
    path = root / proj / f"{sid}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs), encoding="utf-8")
    os.utime(path, (t, t))
    return path


NAMED = "n" * 8 + "-1111-2222-3333-444444444444"
PING = "q" * 8 + "-1111-2222-3333-444444444444"
HUMAN_PING = "h" * 8 + "-1111-2222-3333-444444444444"
RELAY = "r" * 8 + "-1111-2222-3333-444444444444"


@pytest.fixture
def env(tmp_path, monkeypatch, cfg):
    root = tmp_path / "projects"
    (root / "-tmp-probe").mkdir(parents=True)
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(root))
    monkeypatch.setattr(ss, "TRASH_DIR", str(root / ".trash"))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(root / "*" / "*.jsonl"))
    monkeypatch.setattr(sb, "AUTO_ARCHIVE_DIR", str(tmp_path / "cfgdir"))
    monkeypatch.setattr(sb, "proc_map", lambda: {})
    return root


def test_认出的流水线会话进无头组_接力与人敲的不算(env):
    _write(env, NAMED, "读 /tmp/x/context.md，判断标了【待回复】的消息怎么处理。", "sdk", 1,
           entrypoint="claude-vscode", title="流水线·消息监视判读")
    _write(env, PING, "只回复ok", "sdk", 1, entrypoint="claude-vscode")
    _write(env, HUMAN_PING, "只回复ok", "human", 1, entrypoint="claude-vscode")
    _write(env, RELAY, f"（自动交接，上一棒会话 {PARENT}。）只回复ok", "sdk", 1)
    rows = {s.session_id: s for s in ss.iter_sessions(window_min=0, top=0, write_back=False)}
    assert rows[NAMED].pipeline and rows[NAMED].virtual_group == ss.VG_HEADLESS
    assert rows[PING].pipeline and rows[PING].virtual_group == ss.VG_HEADLESS
    assert not rows[HUMAN_PING].pipeline and rows[HUMAN_PING].virtual_group == ""
    assert not rows[RELAY].pipeline
    assert rows[NAMED].as_dict()["pipeline"] is True, "扩展靠行上的 pipeline 字段不记未读"


def test_挂在线下的流水线会话也能自动归档():
    s = SimpleNamespace(session_id=NAMED, project_dir="-tmp-probe", virtual_group=ss.VG_HEADLESS,
                        handoff_parent_hint="", handoff_ref="", handoff_writes=[], chain_parent=PARENT,
                        chain_id=PARENT, prompt_count=1, scanned_size=300_000, pid=0,
                        mtime=time.time() - 10 * DAY, pipeline=True)
    assert sb.auto_archive_skip(s, time.time(), 7, set(), set()) == ""
    s.pipeline = False
    assert sb.auto_archive_skip(s, time.time(), 7, set(), set()) == "handoff"


def test_自动归档扫全部会话_不止最新SEARCH_CAP个(env, monkeypatch):
    """原来 `iter_sessions(top=SEARCH_CAP)`：一周600多个会话的机器上，超过天数的一个都扫不到。"""
    monkeypatch.setattr(ss, "SEARCH_CAP", 1)
    monkeypatch.setattr(sb, "SEARCH_CAP", 1, raising=False)
    _write(env, PING, "只回复ok", "sdk", 10)
    _write(env, NAMED, "只回复ok", "sdk", 20, title="流水线·连通测试")
    r = sb.archive_headless(7)
    assert r["ran"] and sorted(t["session_id"] for t in r["trashed"]) == sorted([PING, NAMED])
