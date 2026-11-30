"""✓与暂停认本机transcript或Codex记录，前缀在两类来源中唯一时换成完整ID。

2026-10-30编排会话照巡检摘要的缩写传8位前缀调 `--done`，脚本把前缀原样存进了结名单、回ok；看板拿完整ID查不到，
13个了结全没生效、照样白着。这里钉住：前缀唯一时存完整ID；对不上、对上多个时回失败、一个都不写；批量的把对不上的
列进 skipped（扩展的「跳过k个」提示早就认这个键）；撤销照原样也认，好删掉早先存进去的前缀。
DONE_PATH 由 conftest 的 autouse 夹具指进 tmp，PROJECTS_DIR 这里指进 tmp。
0.65.0删 ⏸「稍后再说」整套：`--pin` / `--pin-many` 与对应断言一并移除，只剩 ✓。
"""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402

A = "36c4986e-0000-4000-8000-000000000001"
B1 = "bc6735a4-0000-4000-8000-000000000002"
B2 = "bc6735a4-1111-4000-8000-000000000003"   # 与B1同前缀
C = "8d9f1e88-0000-4000-8000-000000000004"


@pytest.fixture
def projects(tmp_path, monkeypatch):
    for proj, sid in (("-ws-a", A), ("-ws-a", B1), ("-ws-b", B2), ("-ws-b", C)):
        d = tmp_path / proj
        d.mkdir(exist_ok=True)
        (d / f"{sid}.jsonl").write_text("{}\n")
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(tmp_path))
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setenv("CUTLET_CODEX_STATE_DIR", str(state))
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(state))
    return tmp_path


def _run(monkeypatch, capsys, *argv) -> dict:
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", ss.SCAN_CACHE_FLUSH_EVERY_S)   # main() 会改它，测完还原
    monkeypatch.setattr(sys, "argv", ["session_board.py", *argv])
    sb.main()
    return json.loads(capsys.readouterr().out)


def test_完整ID与唯一前缀对得上_重名前缀与不存在的对不上(projects):
    assert ss.resolve_session_id(A) == A
    assert ss.resolve_session_id("36c4986e") == A
    assert ss.resolve_session_id("bc6735a4") == ""          # 对上两个
    assert ss.resolve_session_id(B2[:13]) == B2           # 前缀长到只对上一个
    assert ss.resolve_session_id("deadbeef") == ""
    assert ss.resolve_session_id("*") == ""                  # 不当glob用


@pytest.mark.parametrize("use_prefix", [False, True])
def test_codex完整ID与唯一前缀能批量了结(projects, monkeypatch, capsys, use_prefix):
    sid = "abcdef12-0000-4000-8000-000000000005"
    (projects / "state" / f"{sid}.json").write_text('{"engine": "codex"}')
    arg = sid[:8].upper() if use_prefix else sid
    assert ss.resolve_session_id(arg) == sid
    out = _run(monkeypatch, capsys, f"--done-many={arg},{A[:8]}")
    assert out["ok"] and out["matched"] == 2 and out["count"] == 2
    assert out["already"] == 0 and out["skipped"] == []
    assert ss.is_done(sid) and ss.is_done(A)


@pytest.mark.parametrize("other", [A, "abcdef12-1111-4000-8000-000000000006"])
def test_codex与两类来源合起来前缀必须唯一(projects, monkeypatch, capsys, other):
    sid = other[:8] + "-2222-4000-8000-000000000007"
    for item in (sid, other):
        (projects / "state" / f"{item}.json").write_text('{"engine": "codex"}')
    assert ss.resolve_session_id(sid[:8]) == ""
    assert ss.resolve_session_id(sid) == sid
    assert ss.resolve_session_id(other) == other
    out = _run(monkeypatch, capsys, f"--done-many={sid[:8]}")
    assert not out["ok"] and out["count"] == 0 and out["skipped"] == [sid[:8]]
    assert not ss.is_done(sid) and not ss.is_done(other)


@pytest.mark.parametrize("record", ['{"engine": "claude-code"}', '{}', '[]', '{'])
def test_非Codex或坏记录不能了结也不制造前缀冲突(projects, record):
    sid = A[:8] + "-3333-4000-8000-000000000008"
    (projects / "state" / f"{sid}.json").write_text(record)
    assert ss.resolve_session_id(sid) == ""
    assert ss.resolve_session_id(A[:8]) == A


@pytest.mark.parametrize("engine", ["codex", "claude"])
@pytest.mark.parametrize("flag", ["--done", "--done-many"])
def test_续跑记录键能单独了结与撤销(projects, monkeypatch, capsys, engine, flag):
    key = A + ".c1234567890"
    (projects / "state" / f"{key}.json").write_text(json.dumps(
        {"engine": engine, "kind": "continue", "session": A, "parent": C}))
    assert ss.resolve_session_id(key) == key
    assert ss.resolve_session_id(A) == A  # 完整基础ID仍然优先。
    out = _run(monkeypatch, capsys, f"{flag}={key}")
    assert out["ok"] and ss.is_done(key) and not ss.is_done(A)
    out = _run(monkeypatch, capsys, f"--undone={key}")
    assert out["ok"] and not ss.is_done(key)


def test_codex默认读HANDOFF_STATE_DIR(projects, monkeypatch):
    monkeypatch.delenv("CUTLET_CODEX_STATE_DIR")
    (projects / "state" / f"{A}.json").write_text('{"engine": "codex"}')
    # 去掉transcript后仍能按生产默认目录找到同一个ID。
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(projects / "absent"))
    assert ss.resolve_session_id(A) == A


def _native(sid, *, metadata_id=None):
    path = Path(os.environ["CODEX_HOME"]) / "sessions/2020/01/01" / f"rollout-2020-01-01-{sid}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('\n'.join(json.dumps(row) for row in (
        {"type": "session_meta", "payload": {"id": metadata_id or sid, "cwd": "/fixture"}},
        {"type": "event_msg", "payload": {"type": "turn_aborted"}},
    )) + '\n')
    os.utime(path, (1, 1))  # Manual cleanup is not limited to the board's recent window.
    return path


@pytest.mark.parametrize("prefix", [False, True])
def test_native_done_resolves_old_identity_and_preserves_interrupted_state(projects, monkeypatch, capsys, prefix):
    import codex_source
    sid = "01a1f001-0a5d-70f0-b929-e4558b7852f7"
    path = _native(sid)
    original = path.read_bytes()
    arg = sid[:8].upper() if prefix else sid
    out = _run(monkeypatch, capsys, f"--done-many={arg}")
    assert out["ok"] and out["matched"] == 1 and out["count"] == 1
    assert ss.is_done(sid) and not ss.is_done(sid[:8])
    info, = codex_source.codex_infos(window_min=0)
    assert info.session_id == sid and info.state == ss.INTERRUPTED
    assert path.read_bytes() == original
    out = _run(monkeypatch, capsys, f"--undone={arg}")
    assert out["ok"] and not ss.is_done(sid)


def test_native_prefix_ambiguity_includes_existing_sources(projects, monkeypatch, capsys):
    sid = A[:8] + "-9999-4000-8000-000000000009"
    _native(sid)
    assert ss.resolve_session_id(A[:8]) == ""
    assert ss.resolve_session_id(A) == A and ss.resolve_session_id(sid) == sid
    out = _run(monkeypatch, capsys, f"--done-many={A[:8]}")
    assert not out["ok"] and out["count"] == 0
    assert not ss.is_done(A) and not ss.is_done(sid)


def test_native_bad_metadata_does_not_create_an_identity(projects):
    sid = "01a1f001-0a5d-70f0-b929-e4558b7852f7"
    path = _native(sid, metadata_id=C)
    assert ss.resolve_session_id(sid) == ""
    path.write_text('{"type":"session_meta"')
    assert ss.resolve_session_id(sid) == ""


def test_done传前缀存的是完整ID_对不上回失败不写(projects, monkeypatch, capsys):
    out = _run(monkeypatch, capsys, "--done=36c4986e")
    assert out["ok"] is True and out["session_id"] == A
    assert ss.is_done(A) and not ss.is_done("36c4986e")
    out = _run(monkeypatch, capsys, "--done=bc6735a4")
    assert out["ok"] is False and not ss.is_done(B1) and not ss.is_done(B2)
    assert not ss.is_done("bc6735a4")


def test_undone对不上时照原样删_早先存进去的前缀删得掉(projects, monkeypatch, capsys):
    ss.set_done("36c4986e", True)                          # 修之前存进去的那种
    out = _run(monkeypatch, capsys, "--undone=36c4986e")   # 前缀对得上A，删的是A
    assert out["ok"] is True and out["session_id"] == A
    out = _run(monkeypatch, capsys, "--undone=deadbeef")
    assert out["ok"] is True
    ss.set_done("deadbeef", True)
    _run(monkeypatch, capsys, "--undone=deadbeef")
    assert not ss.is_done("deadbeef")


def test_done_many对不上的列进skipped_全对不上回失败(projects, monkeypatch, capsys):
    out = _run(monkeypatch, capsys, f"--done-many=36c4986e,{C[:8]},bc6735a4,deadbeef,{A}")
    assert out["ok"] is True and out["count"] == 2 and out["requested"] == 5
    assert out["skipped"] == ["bc6735a4", "deadbeef"]
    assert ss.is_done(A) and ss.is_done(C)
    import orch_decisions as od
    rows = [json.loads(x) for x in Path(od.PATH).read_text(encoding="utf-8").splitlines()]
    assert sorted((r["kind"], r["target"]) for r in rows) == sorted([("done", A), ("done", C)]), "--done-many落决定账"
    out = _run(monkeypatch, capsys, "--done-many=bc6735a4,deadbeef")
    assert out["ok"] is False and out["count"] == 0


def test_批量了结_大写前缀也认_分开报原已了结与认得出几个(projects, monkeypatch, capsys):
    """：count 只数新改的，早已了结的不计，编排会话读成「没了结」；大写前缀原来glob不到。
    ok、count、skipped 的意思不变（扩展的多选打勾靠它们），另给 matched 与 already。"""
    r = _run(monkeypatch, capsys, f"--done-many={A[:8]}")
    assert r["ok"] and r["count"] == 1 and r["matched"] == 1 and r["already"] == 0
    r = _run(monkeypatch, capsys, f"--done-many={A[:8].upper()},{C[:8]},ffffffff")
    assert r["ok"] and r["count"] == 1 and r["matched"] == 2 and r["already"] == 1 and r["skipped"] == ["ffffffff"]


PEER_KEY = "11c63eaa-fdec-4bec-9154-7c351f4e7008"


def _placeholder(projects, key=PEER_KEY, **extra):
    rec = dict(parent="p", status="done", via="peer", peer_env="01a1d0a2-0000-4000-8000-000000000009",
               offer=dict(id="o1", to="01a1d0a2-0000-4000-8000-000000000009", attempt=1), **extra)
    (projects / "state" / f"{key}.json").write_text(json.dumps(rec))


@pytest.mark.parametrize("use_prefix", [False, True])
def test_派到对端的线按本机占位键能了结(projects, monkeypatch, capsys, use_prefix):
    """2026-11-15：线派到US僚机后本机没有transcript，`--done-many` / `--done`（当时还有 `--pin`，0.65.0 已删）一律回「no local session matches」，
    `--orch-wait` 每轮把它们列成「still unhandled」。看板行ID就是占位键（`remote_source.remote_facts`），这里钉住按它认。"""
    _placeholder(projects)
    arg = PEER_KEY[:8] if use_prefix else PEER_KEY
    assert ss.resolve_session_id(arg) == PEER_KEY
    out = _run(monkeypatch, capsys, f"--done-many={arg},{A}")
    assert out["ok"] and out["matched"] == 2 and out["count"] == 2 and out["skipped"] == []
    assert ss.is_done(PEER_KEY) and ss.is_done(A)
    out = _run(monkeypatch, capsys, f"--done={arg}")
    assert out["ok"] and out["session_id"] == PEER_KEY


def test_对端占位与本机transcript合起来前缀必须唯一_对端会话ID不认(projects):
    _placeholder(projects, key=A[:8] + "-4444-4000-8000-000000000010", peer_session="cccccccc-0000-4000-8000-00000000000b")
    assert ss.resolve_session_id(A[:8]) == ""
    assert ss.resolve_session_id(A) == A
    assert ss.resolve_session_id("cccccccc") == ""     # 对端会话ID只作属性，本机了结按占位键


@pytest.mark.parametrize("record", ['{"offer": "x"}', '{"via": "peer"}', '{"offer": null}'])
def test_offer不是对象的记录不当外派占位(projects, record):
    (projects / "state" / f"{PEER_KEY}.json").write_text(record)
    assert ss.resolve_session_id(PEER_KEY) == ""
