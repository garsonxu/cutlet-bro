"""批量归组一次写盘。

扩展把归组改成写整个单位（一个plan、或一棵会话树，含不在当前列表里的成员），调 `--group-many`。
这里钉住三件事：回 count 与 requested 给扩展核对；组 id 不存在时一个都不写、回失败
（别的窗口刚删了组，不能像 set_group_id 那样当成移出分组还报成功）；留空 = 整批移出分组。
GROUPS_PATH 由 conftest 的 autouse 夹具指进 tmp。
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402

A, B, C = "a" * 8, "b" * 8, "c" * 8


def _members() -> dict:
    return {sid: g for sid in (A, B, C) if (g := ss.get_group_id(sid))}


def test_写齐并回写了几个_重复的只算一次():
    gid = ss.create_group("项目X")
    assert ss.set_group_id_many([A, B, C, A], gid) == (3, "")
    assert _members() == {A: gid, B: gid, C: gid}


def test_组不存在时一个都不写():
    gid = ss.create_group("项目X")
    ss.set_group_id(A, gid)
    assert ss.set_group_id_many([A, B], "g-deleted") == (0, "unknown group id")
    assert _members() == {A: gid}


def test_留空就整批移出分组():
    gid = ss.create_group("项目X")
    ss.set_group_id_many([A, B, C], gid)
    assert ss.set_group_id_many([A, B], "") == (2, "")
    assert _members() == {C: gid}


def test_命令行回count与requested_组不存在回失败(monkeypatch, capsys):
    gid = ss.create_group("项目X")
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", ss.SCAN_CACHE_FLUSH_EVERY_S)
    monkeypatch.setattr(sys, "argv", ["session_board.py", f"--group-many={A},{B},{A}", f"--group-id={gid}"])
    sb.main()
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True and out["count"] == 2 and out["requested"] == 2
    monkeypatch.setattr(sys, "argv", ["session_board.py", f"--group-many={C}", "--group-id=g-deleted"])
    sb.main()
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and out["count"] == 0 and "unknown group id" in out["error"]
    assert C not in _members()
