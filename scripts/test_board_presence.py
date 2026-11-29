"""需要你在场：真实中立会话事实、回报读取与完整看板展示标记。"""
import json
import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb
import session_source as source
import session_state as ss


def transcript(tmp_path, contents, cache=False):
    path = tmp_path / "a1000000-0000-4000-8000-000000000099.jsonl"
    records = [dict(type="user", sessionId=path.stem, cwd="/w", timestamp="2026-11-17T13:00:00Z",
                    message=dict(role="user", content=text)) for text in contents]
    records.append(dict(type="assistant", sessionId=path.stem, cwd="/w", timestamp="2026-11-17T13:00:01Z",
                        message=dict(role="assistant", content=[dict(type="text", text="正在跟读。")])))
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
    s = ss.scan_session(str(path), cache=cache)
    s.live, s.bucket = True, ss.BUCKET_READY
    return s


@pytest.mark.parametrize("command", ["/meeting-live", "meeting-live"])
def test_real_jsonl_keeps_meeting_after_user_speaks(tmp_path, command):
    s = transcript(tmp_path, [f"<command-name>{command}</command-name><command-args>跟读</command-args>",
                              "这一段请记录行动项。"])
    assert s.first_prompt == "这一段请记录行动项。"
    assert sb.board_rows([s])[0].get("presence") == "meeting"
    assert s.first_command == command
    assert "first_command" not in s.as_dict(), "命令名是内部扫描事实，不扩展对外契约"


def test_first_meeting_command_is_kept_after_head_window(tmp_path):
    s = transcript(tmp_path, ["先核对音频。", "x" * (ss.TAB_WINDOW_BYTES + 100),
                              "<command-name>/meeting-live</command-name>", "开始记录。"])
    assert s.first_prompt == "先核对音频。"
    assert sb.board_rows([s])[0].get("presence") == "meeting"


@pytest.mark.parametrize("text,expected", [
    ("# 团队同步\n\n## 下一步\n\n执行/meeting-live，记录行动项。", True),
    ("# 团队同步\n\n- /meeting-live", True),
    ("# 团队同步\n\nRun the command `/meeting-live`.", True),
    ("# 团队同步\n\n调用已有的/meeting-live。", True),
    ("# 跟会\n\n记录行动项。", True),
    ("模式：会中陪同\n\n# 团队同步", True),
    ("# 实时会议\n\n记录行动项。", True),
    ("# 团队同步\n\n不要执行/meeting-live。", False),
    ("# 团队同步\n\nDo not run /meeting-live.", False),
    ("# 团队同步\n\n说明：/meeting-live用于跟读。", False),
    ("# 团队同步\n\n读.claude/commands/meeting-live.md。", False),
    ("# 团队同步\n\n执行/meeting-live-helper。", False),
    ("# 团队同步\n\n执行/meeting-live.md。", False),
])
@__import__("pytest").mark.skipif(not any((_p / "tools/spawn-session.py").is_file() for _p in Path(__file__).resolve().parents),
                                     reason="需要宿主仓库的 tools/spawn-session.py")
def test_normal_handoff_name_with_meeting_body_matches_spawn(tmp_path, text, expected):
    handoff = tmp_path / "handoff-team-sync.md"
    handoff.write_text("交接类型：分支\n" + text + "\n", encoding="utf-8")
    spawn_path = next(p / "tools/spawn-session.py" for p in Path(__file__).resolve().parents
                      if (p / "tools/spawn-session.py").is_file())
    spec = importlib.util.spec_from_file_location("spawn_presence_regression", spawn_path)
    spawn = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(spawn)
    assert spawn.handoff_tab(str(handoff)) is expected
    s = transcript(tmp_path, [f"读 {handoff}，按下一步执行。"])
    assert (sb.board_rows([s])[0].get("presence") == "meeting") is expected


def test_handoff_changes_are_seen_without_transcript_change(tmp_path):
    handoff = tmp_path / "handoff-team-sync.md"
    handoff.write_text("# 团队同步\n\n执行/meeting-live。", encoding="utf-8")
    s = transcript(tmp_path, [f"读 {handoff}，按下一步执行。"])
    assert sb.board_rows([s])[0].get("presence") == "meeting"
    handoff.write_text("# 团队同步\n\n无需执行/meeting-live，只整理已有纪要。", encoding="utf-8")
    assert "presence" not in sb.board_rows([s])[0]


def test_foreground_setting_alone_is_not_a_meeting(tmp_path):
    handoff = tmp_path / "handoff-team-sync.md"
    handoff.write_text("前台：是\n\n# 核对截图\n\n补齐截图。", encoding="utf-8")
    s = transcript(tmp_path, [f"读 {handoff}。"])
    assert "presence" not in sb.board_rows([s])[0]


@pytest.mark.parametrize("flags", [dict(isMeta=True), dict(isCompactSummary=True),
                                  dict(isSidechain=True), dict(type="api-request-blob")])
def test_nonhuman_command_records_do_not_classify_a_meeting(tmp_path, flags):
    transcript(tmp_path, ["<command-name>/meeting-live</command-name>", "整理会议资料。"])
    path = next(tmp_path.glob("*.jsonl"))
    records = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    records[0].update(flags)
    path.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")
    s = ss.scan_session(str(path))
    s.live, s.bucket = True, ss.BUCKET_READY
    assert s.first_command == ""
    assert "presence" not in sb.board_rows([s])[0]


def test_first_command_survives_disk_cache_without_public_field(tmp_path, monkeypatch):
    monkeypatch.setattr(ss, "SCAN_CACHE_BASE", str(tmp_path / "scan-cache.json"))
    monkeypatch.setattr(ss, "SCAN_CACHE_ENABLED", True)
    ss.scan_cache_reset()
    try:
        transcript(tmp_path, ["<command-name>/meeting-live</command-name>", "记录行动项。"], cache=True)
        ss.scan_cache_flush()
        ss.scan_cache_reset()
        s = ss.scan_session(str(next(tmp_path.glob("*.jsonl"))), cache=True)
        assert s.first_command == "/meeting-live"
        assert "first_command" not in s.as_dict()
        assert ss.scan_cache_stats()["hit"] == 1
    finally:
        ss.scan_cache_reset()


def session(**overrides):
    facts = dict(id="a1000000-0000-4000-8000-000000000001", name="测试会话",
                 running=False, last_active=1000, last_role="assistant")
    facts.update(overrides)
    s = source.info_from_facts(facts, now=1001)
    s.bucket = ss.bucket_of(s.state, False)
    s.live = facts["running"]  # 进程富化层提供的事实；info_from_facts只负责状态与消息。
    return s


@pytest.mark.parametrize("first_message", ["/meeting-live", "/meeting-live 跟读",
    "读 /w/handoffs/handoff-meeting-live-demo.md", "读 /w/handoffs/handoff-meeting-live.md"])
def test_live_meeting_is_derived_from_task_marker(first_message):
    s = session(first_message=first_message, running=True, last_role="tool")
    assert sb.board_rows([s])[0]["presence"] == "meeting"
    assert s.state == ss.RUN and s.bucket == ss.BUCKET_BUSY


@pytest.mark.parametrize("facts", [dict(name="meeting-live跟会", running=True),
    dict(first_message="修改meeting-live文档", running=True),
    dict(first_message="/meeting-live-old", running=True),
    dict(first_message="/meeting-live", last_active=1)])
def test_title_mentions_unrelated_commands_and_ended_meetings_do_not_pin(facts):
    assert "presence" not in sb.board_rows([session(**facts)])[0]


def report(tmp_path, s, blocker, status=ss.REPORT_WAITING):
    p = tmp_path / "report.md"
    p.write_text(f"回报：handoff-example.md\n状态：{status}\n\n## 没做完与阻塞\n\n{blocker}\n", encoding="utf-8")
    (tmp_path / f"{s.session_id}.json").write_text(json.dumps(dict(parent="desk", report=str(p))), encoding="utf-8")
    ss.attach_reports([s], str(tmp_path))


@pytest.mark.parametrize("blocker", ["等待用户扫码登录。", "需要本人完成device code授权。",
    "请用户在浏览器登录。", "等待你扫描二维码。", "Waiting for you to sign in."])
def test_current_external_wait_requires_personal_auth(tmp_path, blocker):
    s = session()
    report(tmp_path, s, blocker)
    row = sb.board_rows([s])[0]
    assert row["presence"] == "auth"
    assert (row["state"], row["bucket"], row["report_status"]) == (ss.TAKEOVER, "ready", ss.REPORT_WAITING)


@pytest.mark.parametrize("blocker,status", [
    ("等待IT修复登录服务。", ss.REPORT_WAITING),
    ("等待用户决定两个方案。", ss.REPORT_WAITING),
    ("等待用户扫码登录。", ss.REPORT_DECIDE),
    ("等待用户扫码登录。", ss.REPORT_DONE),
    ("用户已扫码登录，等待IT处理。", ss.REPORT_WAITING),
    ("无需用户登录，等待外部工单。", ss.REPORT_WAITING),
])
def test_nonpersonal_or_resolved_dependencies_stay_in_tree(tmp_path, blocker, status):
    s = session()
    report(tmp_path, s, blocker, status)
    assert "presence" not in sb.board_rows([s])[0]


def test_report_is_not_current_after_user_resumes_or_session_runs(tmp_path):
    s = session()
    report(tmp_path, s, "等待用户扫码登录。")
    s.last_human_ts = s.report_mtime + 1
    assert "presence" not in sb.board_rows([s])[0]
    s.last_human_ts = 0
    s.bucket = ss.BUCKET_BUSY
    assert "presence" not in sb.board_rows([s])[0]
    s.bucket = ss.BUCKET_DONE
    assert "presence" not in sb.board_rows([s])[0]


def test_missing_report_and_done_live_meeting_do_not_pin(tmp_path):
    s = session(first_message="/meeting-live", running=True, last_role="tool")
    s.bucket = ss.BUCKET_DONE
    assert "presence" not in sb.board_rows([s])[0]
    s = session()
    s.report_status, s.report_path, s.report_mtime = ss.REPORT_WAITING, str(tmp_path / "missing.md"), 1
    assert "presence" not in sb.board_rows([s])[0]


def test_board_projection_does_not_mutate_session_or_export_raw_blocker(tmp_path):
    s = session()
    report(tmp_path, s, "等待用户完成device code授权，设备码保留在本机。")
    before = s.as_dict()
    row = sb.board_rows([s])[0]
    assert row == dict(before, presence="auth")
    assert s.as_dict() == before


def test_json_full_publishes_presence_from_actual_report_files(tmp_path):
    home = tmp_path / "home"
    state_dir = home / ".cache" / "claude-auto-handoff"
    state_dir.mkdir(parents=True)
    s = session()
    report(state_dir, s, "等待用户完成device code授权。")
    facts = tmp_path / "facts.json"
    facts.write_text(json.dumps(dict(version=1, sessions=[dict(id=s.session_id,
        name="授权测试", running=False, last_role="assistant", last_active=1000)])), encoding="utf-8")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(home),
           "CLAUDE_CONFIG_DIR": str(home / ".claude"), "CUTLET_BRO_WORK_ROOT": str(tmp_path / "none")}
    run = subprocess.run([sys.executable, str(Path(sb.__file__)), "--facts", str(facts), "--json-full"],
                         env=env, capture_output=True, text=True, timeout=30)
    assert run.returncode == 0, run.stderr
    rows = json.loads(run.stdout)["sessions"]
    assert len(rows) == 1 and rows[0]["presence"] == "auth"
    assert rows[0]["report_status"] == ss.REPORT_WAITING
