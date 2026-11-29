"""「无头」虚拟组收 `claude -p` 开的测试会话（0.11.13）。

主会话在 VS Code 里用 Bash 跑 `claude -p` 开探针，子进程继承父会话的
CLAUDE_CODE_ENTRYPOINT=claude-vscode，只认 entrypoint == sdk-cli 的老判据认不出它，
探针就混进了未分组。首条人话的 turnOrigin 分得开（人敲的 human，`claude -p` 的 sdk）。
这里钉住五件事：探针进无头；auto-handoff 接手的会话不进（它在接着干一件长活）；
没有 turnOrigin 的老会话不进；手动归过组的不进（虚拟组的逃生门）；
首条是斜杠命令、之后再没有人话的探针也进无头（0.11.19）。
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

PROBE = "p" * 8 + "-1111-2222-3333-444444444444"
RELAY = "r" * 8 + "-1111-2222-3333-444444444444"
HUMAN = "h" * 8 + "-1111-2222-3333-444444444444"
OLD = "o" * 8 + "-1111-2222-3333-444444444444"
SLASH_PROBE = "s" * 8 + "-1111-2222-3333-444444444444"
SLASH_HUMAN = "c" * 8 + "-1111-2222-3333-444444444444"
PARENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


def _session(proj: Path, sid: str, text: str, origin: "str | None") -> None:
    user = {"type": "user", "timestamp": "2026-10-10T01:00:00Z", "entrypoint": "claude-vscode",
            "message": {"role": "user", "content": text}}
    if origin is not None:
        user["turnOrigin"] = origin
    reply = {"type": "assistant", "timestamp": "2026-10-10T01:01:00Z", "entrypoint": "claude-vscode",
             "message": {"role": "assistant", "content": [{"type": "text", "text": "好"}]}}
    (proj / f"{sid}.jsonl").write_text(
        json.dumps(user, ensure_ascii=False) + "\n" + json.dumps(reply, ensure_ascii=False) + "\n",
        encoding="utf-8")


def _slash_session(proj: Path, sid: str, origin: str) -> None:
    """首条是斜杠命令的会话，形状照 2026-10-18 那个 `claude -p '/story'` 探针（f5911bed）：
    命令记录带 turnOrigin，skill 正文是 meta、不带；跑一轮工具；之后没有人话。"""
    def rec(i, role, content, **kw):
        return {"type": role, "timestamp": f"2026-10-18T14:09:0{i}Z", "entrypoint": "claude-vscode",
                "message": {"role": role, "content": content}, **kw}
    lines = [
        rec(0, "user", "<command-message>oh-story:story</command-message>\n"
                       "<command-name>/oh-story:story</command-name>", turnOrigin=origin),
        rec(1, "user", [{"type": "text", "text": "Base directory for this skill: /x\n\n# story"}], isMeta=True),
        rec(2, "assistant", [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]),
        rec(3, "user", [{"type": "tool_result", "tool_use_id": "t1", "content": "total 0"}]),
        rec(4, "assistant", [{"type": "text", "text": "这个目录还没部署过写作环境"}]),
    ]
    (proj / f"{sid}.jsonl").write_text(
        "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), encoding="utf-8")


def _rows(tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    proj.mkdir()
    _session(proj, PROBE, "You are a probe. Run each as a separate Bash call", "sdk")
    _session(proj, RELAY, f"（自动交接，上一棒会话 {PARENT}。并行的其他会话可能正在改同一个仓库）", "sdk")
    _session(proj, HUMAN, "帮我看下这个PR", "human")
    _session(proj, OLD, "老版本CLI开的会话，没有 turnOrigin", None)
    _slash_session(proj, SLASH_PROBE, "sdk")
    _slash_session(proj, SLASH_HUMAN, "human")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    return {s.session_id: s for s in ss.iter_sessions(window_min=0, top=50, write_back=False)}


def test_claude_p开的探针进无头组(tmp_path, monkeypatch):
    rows = _rows(tmp_path, monkeypatch)
    assert rows[PROBE].first_turn_origin == "sdk"
    assert rows[PROBE].virtual_group == ss.VG_HEADLESS


def test_auto_handoff接手的会话不进无头组(tmp_path, monkeypatch):
    rows = _rows(tmp_path, monkeypatch)
    assert rows[RELAY].handoff_parent_hint == PARENT
    assert rows[RELAY].virtual_group == "", "它在接着干一件长活，得留在主列表里跟着接力链走"


def test_人开的和没有turnOrigin的老会话不进(tmp_path, monkeypatch):
    rows = _rows(tmp_path, monkeypatch)
    assert rows[HUMAN].virtual_group == ""
    assert rows[OLD].first_turn_origin == "" and rows[OLD].virtual_group == "", "缺字段按人开的处理"


def test_手动归过组的探针不进虚拟组(tmp_path, monkeypatch):
    gid = ss.create_group("测试")
    ss.set_group_id(PROBE, gid)
    rows = _rows(tmp_path, monkeypatch)
    assert rows[PROBE].group_id == gid and rows[PROBE].virtual_group == ""


def test_斜杠命令开场的探针也进无头组(tmp_path, monkeypatch):
    """`_human_text` 跳过斜杠命令，之后又没有人话，turnOrigin 曾一直取不到、落进未分组。"""
    rows = _rows(tmp_path, monkeypatch)
    assert rows[SLASH_PROBE].first_turn_origin == "sdk"
    assert rows[SLASH_PROBE].virtual_group == ss.VG_HEADLESS
    assert rows[SLASH_PROBE].first_user_ts is None, "首条人话的时刻照旧只认人话，斜杠命令不顶替"


def test_人敲斜杠命令开场的会话不进无头组(tmp_path, monkeypatch):
    rows = _rows(tmp_path, monkeypatch)
    assert rows[SLASH_HUMAN].first_turn_origin == "human"
    assert rows[SLASH_HUMAN].virtual_group == ""


def test_sdk_cli起的接力棒仍在无头组(tmp_path, monkeypatch):
    """「上一棒会话」只在 `claude -p` 那一支上排除；sdk-cli 的棒照样进无头（扩展的
    handedOffHeadless 认的就是它们）。自动归档的接力排除（`auto_archive_skip`）为它而设。"""
    proj = tmp_path / "proj"
    proj.mkdir()
    sid = "k" * 8 + "-1111-2222-3333-444444444444"
    user = {"type": "user", "timestamp": "2026-10-10T01:00:00Z", "entrypoint": "sdk-cli",
            "turnOrigin": "sdk", "message": {"role": "user", "content": f"（自动交接，上一棒会话 {PARENT}。）"}}
    (proj / f"{sid}.jsonl").write_text(json.dumps(user, ensure_ascii=False) + "\n", encoding="utf-8")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    row = {s.session_id: s for s in ss.iter_sessions(window_min=0, top=50, write_back=False)}[sid]
    assert row.handoff_parent_hint == PARENT and row.virtual_group == ss.VG_HEADLESS
