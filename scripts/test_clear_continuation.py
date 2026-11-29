#!/usr/bin/env python3
"""`/clear` 延续链的回归：新会话继承旧会话的名字与分组。

0.65.0删了事项归属（work index），延续链里原来搭车的 `wid`/`wtitle`
一起删掉；本文件原名 `test_work_inherit.py`，归属那批用例随之删除，只留名字与分组。
老的 `clear-links.json` 里留着的 `wid` 键不读、不迁移。
"""
from __future__ import annotations

import os
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session_state as st   # noqa: E402


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    """把所有落盘路径指到 tmp（`_GROUPS_BAK` 跟着 `GROUPS_PATH` 一起换，理由见 `test_sessions_by_key.py`）。"""
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    for attr, name in [
        ("CLEAR_PENDING_PATH", "clear-pending.json"),
        ("CLEAR_LINKS_PATH", "clear-links.json"),
        ("GROUPS_PATH", "session-groups.json"),
        ("_GROUPS_BAK", "session-groups.json.bak"),
        ("DONE_PATH", "done.json"),
    ]:
        monkeypatch.setattr(st, attr, str(cfg / name))
    return cfg


def test_名字跨clear延续():
    assert st.clear_mark_pending("/w/repo", "old-sid", "老名字", "")
    assert st.clear_claim("/w/repo", "new-sid") is True
    assert st._load_clear_links().get("new-sid") == "老名字"


def test_分组跨clear延续(monkeypatch):
    got = []
    monkeypatch.setattr(st, "set_group_id", lambda sid, gid: got.append((sid, gid)) or True)
    st.clear_mark_pending("/w/repo", "old-sid", "", "g-1")
    st.clear_claim("/w/repo", "new-sid")
    assert got == [("new-sid", "g-1")]


def test_pending与链条目只存名字和分组():
    """`clear-links.json` 原来多存 `wid`/`wtitle` 两个字段，0.65.0起只存名字与时刻。"""
    st.clear_mark_pending("/w/repo", "old-sid", "老名字", "g-1")
    ent = st._load_json_dict(st.CLEAR_PENDING_PATH)["/w/repo"]
    assert set(ent) == {"sid", "title", "gid", "ts"}
    st.clear_claim("/w/repo", "new-sid")
    assert set(st._load_json_dict(st.CLEAR_LINKS_PATH)["new-sid"]) == {"title", "ts"}


def test_老链文件里的wid键不读也不报错():
    st._save_json_dict(st.CLEAR_LINKS_PATH, {
        "a": {"title": "甲", "wid": "w-1", "wtitle": "旧事项", "ts": time.time()},
        "b": {"wid": "w-2", "ts": time.time()},
    })
    assert st._load_clear_links() == {"a": "甲"}


def test_无名会话clear之后不落链条目():
    st.clear_mark_pending("/w/repo", "old-sid", "", "")
    assert st.clear_claim("/w/repo", "new-sid") is True
    assert st._load_json_dict(st.CLEAR_LINKS_PATH) == {}


def test_超窗的pending标记不继承():
    """`_CLEAR_LINK_WINDOW` = 120 秒。陈旧标记会被消费掉但不继承(防误链)。"""
    st.clear_mark_pending("/w/repo", "old-sid", "老名字", "")
    d = st._load_json_dict(st.CLEAR_PENDING_PATH)
    d["/w/repo"]["ts"] = time.time() - 999
    st._save_json_dict(st.CLEAR_PENDING_PATH, d)
    assert st.clear_claim("/w/repo", "new-sid") is False
    assert st._load_clear_links().get("new-sid") is None


def test_认领即消费_同一标记不许被二次认领():
    st.clear_mark_pending("/w/repo", "old-sid", "老名字", "")
    assert st.clear_claim("/w/repo", "new-1") is True
    assert st.clear_claim("/w/repo", "new-2") is False
    links = st._load_clear_links()
    assert links.get("new-1") == "老名字" and "new-2" not in links


def test_不同cwd互不串号():
    st.clear_mark_pending("/w/a", "a-old", "甲", "")
    st.clear_mark_pending("/w/b", "b-old", "乙", "")
    st.clear_claim("/w/b", "b-new")
    st.clear_claim("/w/a", "a-new")
    assert st._load_clear_links() == {"a-new": "甲", "b-new": "乙"}


def test_会话被删时链条目跟着清():
    st.clear_mark_pending("/w/repo", "old-sid", "老名字", "")
    st.clear_claim("/w/repo", "new-sid")
    st.clear_forget("new-sid")
    assert st._load_clear_links().get("new-sid") is None
