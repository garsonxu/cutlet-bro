"""接力链：交接边的原料采集与 `derive_chains` 的派生规则。

边只从 transcript 推：上一棒用 Write/Edit/Bash 写过 `handoff-*.md`，下一棒的首条人话提到它；
auto-handoff 的子会话首条消息里还带「上一棒会话 <uuid>」。这里钉住三件事：

- 采集：写入只认写文件的工具与 Bash 重定向（提到不算写）、sidechain 不算、首条人话不受
  64 KiB 窗口与 200 字截断限制、新采集出错不连带丢掉别的字段；
- 派生：按写入时刻选父、排除自己、文件名回退只在唯一写入者时生效、分叉处断开、帧外截断、
  环保护；
- 边界：后端不动 `virtual_group`（无头组的计数与提醒按它判），`as_dict` 不带写入清单；
- 已交接（0.11.13）：下一棒开场后自己没再干活才算，分叉按最晚开场的下一棒，只在停着时了结；
- 交接类型：第一行声明从哪几种写入里取、工具成功才算、只改声明行不算写入；
  声明为分支的边不进链、不算交接完、取最晚一次声明（事后补标也算）、按过滤前的全部会话认。
- 分支开场白：交接文件没有声明时，首条消息以「（分支交接：」开头、且前缀里的上一棒
  就是认出的上一棒，按分支；有声明只认声明；只认开头。
"""

import json
import os
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SID = "11111111-2222-3333-4444-555555555555"
PARENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
HF = "/work/docs/handoff-demo-topic.md"


def _line(**kw) -> str:
    return json.dumps(kw, ensure_ascii=False) + "\n"


def _user(content, ts="2026-10-02T01:00:00Z", **kw) -> str:
    return _line(type="user", timestamp=ts, message={"role": "user", "content": content}, **kw)


def _tool(name, inp, tid="t1", ts="2026-10-02T01:05:00Z", **kw) -> str:
    return _line(type="assistant", timestamp=ts, message={
        "role": "assistant", "content": [{"type": "tool_use", "id": tid, "name": name, "input": inp}]}, **kw)


def _result(tid="t1", ts="2026-10-02T01:06:00Z") -> str:
    return _line(type="user", timestamp=ts, message={
        "role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": "ok"}]})


def _ts(iso: str) -> float:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def _scan(tmp_path: Path, *chunks: str) -> dict:
    """走公开的 `scan_session`（整条构造路径），取回接力链相关字段。"""
    p = tmp_path / f"{SID}.jsonl"
    p.write_text("".join(chunks), encoding="utf-8")
    s = ss.scan_session(str(p))
    return {"handoff_writes": s.handoff_writes, "handoff_kinds": s.handoff_kinds, "handoff_ref": s.handoff_ref,
            "handoff_parent_hint": s.handoff_parent_hint, "first_user_ts": s.first_user_ts,
            "pending_tool": s.pending_tool, "custom_title": s.custom_title,
            "first_prompt": s.first_prompt}


# ------------------------------------------------------------------ 采集

def test_Write与Edit写交接文件_记下路径和时刻(tmp_path):
    out = _scan(tmp_path, _user("开始"), _tool("Write", {"file_path": HF, "content": "x"}),
                _tool("Edit", {"file_path": "/w/handoff-b.md"}, tid="t2", ts="2026-10-02T01:07:00Z"))
    paths = [p for p, _ in out["handoff_writes"]]
    assert paths == [HF, "/w/handoff-b.md"]
    assert out["handoff_writes"][0][1] == _ts("2026-10-02T01:05:00Z")


def test_Bash只认重定向与tee_提到不算写(tmp_path):
    out = _scan(tmp_path, _user("开始"),
                _tool("Bash", {"command": f"cat > {HF} <<'EOF'\n# 交接\nEOF"}),
                _tool("Bash", {"command": "echo y | tee -a /w/handoff-tee.md"}, tid="t2"),
                _tool("Bash", {"command": "git add -- /w/handoff-added.md && cat /w/handoff-read.md"}, tid="t3"))
    paths = {p for p, _ in out["handoff_writes"]}
    assert paths == {HF, "/w/handoff-tee.md"}


def test_不守命名约定的文件不算交接(tmp_path):
    out = _scan(tmp_path, _user("开始"), _tool("Write", {"file_path": "/w/notes-handoff.md"}))
    assert out["handoff_writes"] == []


def test_sidechain里的写入不算(tmp_path):
    out = _scan(tmp_path, _user("开始"), _tool("Write", {"file_path": HF}, isSidechain=True))
    assert out["handoff_writes"] == []


def test_首条人话里的交接引用_不受200字截断与64KiB窗口限制(tmp_path):
    filler = _line(type="progress", padding="x" * (70 * 1024))   # 不带 role，只把首条挤出 head 窗口
    long_prompt = "背景：" + "很长的铺垫。" * 60 + f"读 {HF}，按「下一步」接着做。"
    out = _scan(tmp_path, filler, _user(long_prompt, ts="2026-10-02T02:00:00Z"))
    assert out["handoff_ref"] == HF
    assert out["first_user_ts"] == _ts("2026-10-02T02:00:00Z")


def test_注入块不算首条人话_路径不吃进汉字(tmp_path):
    out = _scan(tmp_path,
                _user([{"type": "text", "text": "<system-reminder>handoff-fake.md</system-reminder>"}]),
                _user(f"读{HF}接着做", ts="2026-10-02T03:00:00Z"))
    assert out["handoff_ref"] == HF
    assert out["first_user_ts"] == _ts("2026-10-02T03:00:00Z")


def test_只认首条_后面的消息提到交接文件不算(tmp_path):
    out = _scan(tmp_path, _user("先聊点别的"), _user(f"顺便看下 {HF}"))
    assert out["handoff_ref"] == ""


def test_auto_handoff前缀里的上一棒(tmp_path):
    prompt = f"（自动交接第2棒，上一棒会话 {PARENT}。并行会话提示里列出的 aaaaaaaa 就是上一棒）\n\n读 {HF}"
    out = _scan(tmp_path, _user(prompt))
    assert out["handoff_parent_hint"] == PARENT
    assert out["handoff_ref"] == HF


def test_分支开场白_只认开头(tmp_path):
    """`tools/spawn-session.py` 的 `build_prompt` 给分支的开场白以「（分支交接：」开头。"""
    p = tmp_path / f"{SID}.jsonl"
    p.write_text(_user(f"  （分支交接：这是从上一棒会话 {PARENT} 分出来的另一件事。）\n\n读 {HF}"), encoding="utf-8")
    s = ss.scan_session(str(p))
    assert s.handoff_branch_prefix and s.handoff_parent_hint == PARENT
    p.write_text(_user(f"讨论一下「（分支交接：」这个前缀，上一棒会话 {PARENT}，读 {HF}"), encoding="utf-8")
    assert not ss.scan_session(str(p)).handoff_branch_prefix
    p.write_text(_user(f"（自动交接，上一棒会话 {PARENT}。）\n\n读 {HF}"), encoding="utf-8")
    assert not ss.scan_session(str(p)).handoff_branch_prefix


def test_pending_tool_没回结果的最后一个工具(tmp_path):
    out = _scan(tmp_path, _user("跑一下"),
                _tool("Bash", {"command": "date > when.txt\necho done"}))
    assert out["pending_tool"] == {"name": "Bash", "brief": "date > when.txt"}


def test_pending_tool_回了结果或你又说话就清掉(tmp_path):
    assert _scan(tmp_path, _user("跑"), _tool("Bash", {"command": "ls"}), _result())["pending_tool"] == {}
    assert _scan(tmp_path, _user("跑"), _tool("Read", {"file_path": "/a/b.py"}),
                 _user("算了"))["pending_tool"] == {}


def test_pending_tool_文件类给文件名_交互式工具不算(tmp_path):
    assert _scan(tmp_path, _user("改"), _tool("Edit", {"file_path": "/a/b/c.py"}))["pending_tool"] \
        == {"name": "Edit", "brief": "c.py"}
    assert _scan(tmp_path, _user("问"), _tool("AskUserQuestion", {"questions": []}))["pending_tool"] == {}


def test_新采集出错不连带丢掉别的字段(tmp_path, monkeypatch):
    class Boom:
        def fullmatch(self, *a):
            raise RuntimeError("采集炸了")
        search = fullmatch
    monkeypatch.setattr(ss, "HANDOFF_FILE_RE", Boom())
    out = _scan(tmp_path, _user("第一句"), _line(type="custom-title", sessionId=SID, customTitle="我起的名"),
                _tool("Write", {"file_path": HF}))
    assert out["custom_title"] == "我起的名"
    assert out["first_prompt"] == "第一句"
    assert out["handoff_writes"] == []


# ------------------------------------------------------------------ 派生

def _s(sid, ref="", hint="", writes=(), start=0.0, vg="", group="", kinds=()):
    s = ss.SessionInfo(session_id=sid, slug="", custom_title="", custom_title_windowed=False,
                       ai_title="", ai_title_windowed=False, cwd="", git_branch="",
                       last_ts="", mtime=start, state="TAKEOVER", project_dir="p")
    s.handoff_ref, s.handoff_parent_hint = ref, hint
    s.handoff_writes = [list(w) for w in writes]
    s.handoff_kinds = [list(k) for k in kinds]
    s.first_user_ts = start
    s.virtual_group, s.group = vg, group
    return s


def _by(infos):
    return {s.session_id: s for s in infos}


def test_直链_棒次与链根():
    a = _s("A", writes=[("/w/handoff-1.md", 5)], start=1)
    b = _s("B", ref="/w/handoff-1.md", writes=[("/w/handoff-2.md", 15)], start=10)
    c = _s("C", ref="/w/handoff-2.md", start=20)
    ss.derive_chains([c, a, b])
    assert [(x.chain_id, x.chain_pos, x.chain_len, x.chain_parent) for x in (a, b, c)] == [
        ("A", 1, 3, ""), ("A", 2, 3, "A"), ("A", 3, 3, "B")]
    assert not a.chain_truncated


def test_同一文件被几棒改过_取写在开场之前的最后一个():
    a = _s("A", writes=[(HF, 10)], start=1)
    b = _s("B", writes=[(HF, 30)], start=2)
    c = _s("C", ref=HF, start=20)
    d = _s("D", ref=HF, start=40)
    ss.derive_chains([a, b, c, d])
    assert c.chain_parent == "A" and d.chain_parent == "B"


def test_自己写自己读不算自己的上一棒():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _s("B", ref=HF, writes=[(HF, 50)], start=10)
    ss.derive_chains([a, b])
    assert b.chain_parent == "A"


def test_文件名回退_只在唯一写入者时生效():
    a = _s("A", writes=[("/w/handoff-x.md", 5)], start=1)
    b = _s("B", ref="handoff-x.md", start=10)
    ss.derive_chains([a, b])
    assert b.chain_parent == "A"

    a2 = _s("A", writes=[("/w1/handoff-x.md", 5)], start=1)
    z2 = _s("Z", writes=[("/w2/handoff-x.md", 6)], start=2)
    b2 = _s("B", ref="handoff-x.md", start=10)
    ss.derive_chains([a2, z2, b2])
    assert b2.chain_parent == "" and b2.chain_id == ""

    # 回退也要守时刻：写在开场之后的不算
    a3 = _s("A", writes=[("/w/handoff-x.md", 50)], start=1)
    b3 = _s("B", ref="handoff-x.md", start=10)
    ss.derive_chains([a3, b3])
    assert b3.chain_parent == ""


def test_分叉处断开_每个下一棒各起一条链():
    a = _s("A", writes=[("/w/handoff-1.md", 5), ("/w/handoff-2.md", 6)], start=1)
    b = _s("B", ref="/w/handoff-1.md", writes=[("/w/handoff-3.md", 15)], start=10)
    c = _s("C", ref="/w/handoff-2.md", start=11)
    d = _s("D", ref="/w/handoff-3.md", start=20)
    ss.derive_chains([a, b, c, d])
    m = _by([a, b, c, d])
    assert m["A"].chain_id == "" and m["C"].chain_id == ""          # 单棒不成链
    assert (m["B"].chain_id, m["D"].chain_id) == ("B", "B")
    assert m["B"].chain_parent == "A" and m["C"].chain_parent == "A"  # 上一棒照旧记着
    assert not m["B"].chain_truncated                                # 上一棒在帧里，不算截断
    assert m["B"].branch_of == m["C"].branch_of == "", "一棒交出好几件接力活是交接完了，不是扇出"


def test_上一棒不在本帧_标截断():
    b = _s("B", ref="/w/handoff-gone.md", writes=[("/w/handoff-2.md", 15)], start=10)
    c = _s("C", ref="/w/handoff-2.md", start=20)
    ss.derive_chains([b, c])
    assert b.chain_id == "B" and b.chain_truncated and c.chain_truncated


def test_环_不死循环():
    # 有时刻时环推不出来（见 derive_chains 的 root_of 注释），所以这里故意不给时刻。
    a = _s("A", ref="/w/handoff-b.md", writes=[("/w/handoff-a.md", None)], start=1)
    b = _s("B", ref="/w/handoff-a.md", writes=[("/w/handoff-b.md", None)], start=2)
    ss.derive_chains([a, b])
    assert a.chain_id and a.chain_id == b.chain_id and a.chain_len == 2


def test_前缀提示优先_不需要文件():
    a = _s(PARENT, start=1)
    b = _s("B", hint=PARENT, ref="/w/handoff-other.md", start=10)
    ss.derive_chains([a, b])
    assert b.chain_parent == PARENT and b.chain_id == PARENT


def test_后端不动虚拟组():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _s("B", ref=HF, start=10, vg=ss.VG_HEADLESS)
    ss.derive_chains([a, b])
    assert b.chain_id == "A" and b.virtual_group == ss.VG_HEADLESS


def test_as_dict不带写入清单_带链字段():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    d = a.as_dict()
    assert "handoff_writes" not in d
    assert d["chain_id"] == "A" and d["chain_len"] == 2 and d["pending_tool"] == {}


# ------------------------------------------------------------------ 已交接（0.11.13）

def test_干净交接_老会话标已交接():
    a = _s("A", writes=[(HF, 5)], start=1)          # mtime = start = 1，下一棒 10 开场后没再动
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    assert a.handed_off and not b.handed_off, "最新一棒没有下一棒，永远不算交接完"


def test_交接后又干了超过余量_不算交接完():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _s("B", ref=HF, start=1000)
    a.mtime = 1000 + ss.LIVE_MTIME_SEC + 1           # 下一棒开场后又写了两分钟以上
    ss.derive_chains([a, b])
    assert not a.handed_off
    a.mtime = 1000 + ss.LIVE_MTIME_SEC               # 余量以内（交接那一刻两边同时写的几条）照算
    ss.derive_chains([a, b])
    assert a.handed_off


def test_分叉_按最晚开场的下一棒算():
    # 实测那个反例的形状：交出一件支线活后自己接着干，后来又交出一件、这才停下
    a = _s("A", writes=[("/w/handoff-1.md", 5), ("/w/handoff-2.md", 900)], start=1)
    b = _s("B", ref="/w/handoff-1.md", start=10)
    c = _s("C", ref="/w/handoff-2.md", start=1000)
    a.mtime = 990
    ss.derive_chains([a, b, c])
    assert a.handed_off, "最后一件交出去之后没再干活，就是交接完了"
    a.mtime = 1000 + ss.LIVE_MTIME_SEC + 1
    ss.derive_chains([a, b, c])
    assert not a.handed_off, "交完最后一件还在干，就不算"


def test_下一棒缺开场时刻_不拿活动时间凑():
    a = _s("A", writes=[("/w/handoff-1.md", 5), ("/w/handoff-2.md", 6)], start=1)
    b = _s("B", ref="/w/handoff-1.md", start=10)
    c = _s("C", ref="/w/handoff-2.md", start=2000)
    c.first_user_ts = None                           # 缺：start_of 会退到它的活动时间 2000
    a.mtime = 500
    ss.derive_chains([a, b, c])
    assert not a.handed_off, "只按有开场时刻的 B（10）算，A 在那之后还干到 500"
    b.first_user_ts = None
    a.mtime = 1
    ss.derive_chains([a, b, c])
    assert not a.handed_off, "下一棒都缺开场时刻，就不判交接完"


def test_交接完只在停着时了结():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    a.awaiting_user, a.live = False, False
    assert ss.closed_by_handoff(a)
    for state in (ss.RUN, ss.AWAIT_PERM, ss.INTERRUPTED, ss.STALLED):
        a.state = state
        assert not ss.closed_by_handoff(a), f"{state} 是要你处理的，进 done 就吞掉提醒"
    a.state = ss.TAKEOVER
    a.awaiting_user, a.live = True, True
    assert not ss.closed_by_handoff(a), "活着、开着提问框在等你"
    a.live = False
    assert ss.closed_by_handoff(a), "进程没了，停在提问框上的照样了结"
    assert ss.bucket_of(a.state, a.manual_done or ss.closed_by_handoff(a)) == ss.BUCKET_DONE


# ------------------------------------------------------------------ 整条路径

def test_iter_sessions_派生链_搜索时只数命中的(tmp_path, monkeypatch):
    proj = tmp_path / "proj"
    proj.mkdir()
    pa, pb = "a" * 8 + "-1111-2222-3333-444444444444", "b" * 8 + "-1111-2222-3333-444444444444"
    (proj / f"{pa}.jsonl").write_text(
        _user("先做第一件事", ts="2026-10-02T01:00:00Z")
        + _tool("Write", {"file_path": HF}, ts="2026-10-02T01:10:00Z")
        + _result(ts="2026-10-02T01:11:00Z"), encoding="utf-8")
    (proj / f"{pb}.jsonl").write_text(
        _user(f"读 {HF}，接着做", ts="2026-10-02T02:00:00Z")
        + _line(type="custom-title", sessionId=pb, customTitle="接着做那件事")
        + _line(type="assistant", timestamp="2026-10-02T02:01:00Z",
                message={"role": "assistant", "content": [{"type": "text", "text": "好"}]}),
        encoding="utf-8")
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(tmp_path / "*" / "*.jsonl"))
    rows = _by(ss.iter_sessions(window_min=0, top=50, write_back=False))
    assert rows[pb].chain_id == pa and rows[pb].chain_pos == 2 and rows[pa].chain_len == 2
    assert rows[pa].handed_off and not rows[pb].handed_off   # A 最后一条 01:11，B 02:00 才开场
    hit = ss.iter_sessions(window_min=0, top=50, grep="接着做")
    assert [s.session_id for s in hit] == [pb] and hit[0].chain_id == ""


# ------------------------------------------------------------------ 交接类型

DECL_B = "交接类型：分支\n\n# 交接：一件别的事\n"


def _err(tid="t1", ts="2026-10-02T01:06:00Z") -> str:
    return _line(type="user", timestamp=ts, message={"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": tid, "content": "The user doesn't want to proceed", "is_error": True}]})


def test_交接类型_Write第一行声明_工具成功才记(tmp_path):
    out = _scan(tmp_path, _user("交接"), _tool("Write", {"file_path": HF, "content": DECL_B}), _result())
    assert out["handoff_kinds"] == [[HF, _ts("2026-10-02T01:05:00Z"), "branch"]]
    out = _scan(tmp_path, _user("交接"), _tool("Write", {"file_path": HF, "content": DECL_B}))
    assert out["handoff_kinds"] == [], "还没回结果：文件里不一定有这一行"


def test_交接类型_被拒的工具不记声明_写入照旧(tmp_path):
    out = _scan(tmp_path, _user("交接"), _tool("Write", {"file_path": HF, "content": DECL_B}), _err())
    assert out["handoff_kinds"] == []
    assert [p for p, _ in out["handoff_writes"]] == [HF]


def test_交接类型_加粗写法认得_不在第一行不认(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": "**交接类型**：接力\n# 交接"}), _result())
    assert out["handoff_kinds"][0][2] == "relay"
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": "# 交接\n\n交接类型：分支\n"}), _result())
    assert out["handoff_kinds"] == [], "正文里引用这个约定的行不算声明"
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": "Handoff type: branch\n# x"}), _result())
    assert out["handoff_kinds"] == []


def test_只改声明行的Edit_只记声明不刷新写入时刻(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": "# 交接：x\n"}), _result(),
                _tool("Edit", {"file_path": HF, "old_string": "# 交接：x", "new_string": "交接类型：分支\n\n# 交接：x"},
                      tid="t2", ts="2026-10-02T03:00:00Z"), _result("t2", ts="2026-10-02T03:00:01Z"))
    assert out["handoff_writes"] == [[HF, _ts("2026-10-02T01:05:00Z")]]
    assert out["handoff_kinds"] == [[HF, _ts("2026-10-02T03:00:00Z"), "branch"]]


def test_只改声明行的Edit_没写过这份文件的会话也不成写入者(tmp_path):
    out = _scan(tmp_path, _user("帮我把那份交接标成分支"),
                _tool("Edit", {"file_path": HF, "old_string": "交接类型：接力", "new_string": "交接类型：分支"}),
                _result())
    assert out["handoff_writes"] == []
    assert out["handoff_kinds"][0][2] == "branch"


def test_改了正文又带声明的Edit_写入与声明都记(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Edit", {"file_path": HF, "old_string": "# 交接：x\n旧", "new_string": "交接类型：分支\n# 交接：x\n新"}),
                _result())
    assert [p for p, _ in out["handoff_writes"]] == [HF]
    assert out["handoff_kinds"][0][2] == "branch"


def test_Edit不碰声明不清掉已有声明_删掉声明行回到没写(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": DECL_B}), _result(),
                _tool("Edit", {"file_path": HF, "old_string": "一件别的事", "new_string": "另一件事"}, tid="t2"),
                _result("t2"))
    assert out["handoff_kinds"][0][2] == "branch"
    out = _scan(tmp_path, _user("交接"),
                _tool("Write", {"file_path": HF, "content": DECL_B}), _result(),
                _tool("Edit", {"file_path": HF, "old_string": "交接类型：分支\n\n# 交接", "new_string": "# 交接"},
                      tid="t2", ts="2026-10-02T04:00:00Z"), _result("t2"))
    assert out["handoff_kinds"] == [[HF, _ts("2026-10-02T04:00:00Z"), ""]]
    assert out["handoff_writes"] == [[HF, _ts("2026-10-02T01:05:00Z")]], "删声明行也只算改声明"


def test_只改空白的Edit照常算写入(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Edit", {"file_path": HF, "old_string": "a", "new_string": " a "}), _result())
    assert [p for p, _ in out["handoff_writes"]] == [HF] and out["handoff_kinds"] == []


def test_MultiEdit逐条看_有一条改了正文就算写入(tmp_path):
    only_decl = {"old_string": "# x", "new_string": "交接类型：分支\n# x"}
    body = {"old_string": "旧", "new_string": "新"}
    out = _scan(tmp_path, _user("交接"),
                _tool("MultiEdit", {"file_path": HF, "edits": [only_decl, body]}), _result())
    assert [p for p, _ in out["handoff_writes"]] == [HF] and out["handoff_kinds"][0][2] == "branch"
    out = _scan(tmp_path, _user("交接"),
                _tool("MultiEdit", {"file_path": HF, "edits": [only_decl]}), _result())
    assert out["handoff_writes"] == [] and out["handoff_kinds"][0][2] == "branch"
    out = _scan(tmp_path, _user("交接"), _tool("MultiEdit", {"file_path": HF, "edits": ["坏的", None, body]}))
    assert [p for p, _ in out["handoff_writes"]] == [HF], "edits 里混进非 dict 不炸"
    assert out["pending_tool"] == {"name": "MultiEdit", "brief": os.path.basename(HF)}


def test_只改声明的Edit没回结果时_pending_tool照样有值(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Edit", {"file_path": HF, "old_string": "# x", "new_string": "交接类型：分支\n# x"}))
    assert out["pending_tool"] == {"name": "Edit", "brief": os.path.basename(HF)}


def test_Bash_heredoc第一行声明_一条命令写两份不认(tmp_path):
    out = _scan(tmp_path, _user("交接"),
                _tool("Bash", {"command": f"cat > {HF} <<'EOF'\n交接类型：分支\n# 交接\nEOF"}), _result())
    assert out["handoff_kinds"][0][2] == "branch"
    two = f"cat > /w/handoff-a.md <<'EOF'\n交接类型：分支\nEOF\ncat > /w/handoff-b.md <<'EOF'\n# b\nEOF"
    out = _scan(tmp_path, _user("交接"), _tool("Bash", {"command": two}), _result())
    assert out["handoff_kinds"] == []
    out = _scan(tmp_path, _user("交接"),
                _tool("Bash", {"command": f"cat > {HF} <<'EOF'\n# 交接\n\n交接类型：分支\nEOF"}), _result())
    assert out["handoff_kinds"] == [], "heredoc 正文里第一行之后的不算"


def _blob(line: str) -> str:
    """照 2.1.310 的 `api-request-blob` 把一条对话记录重放一遍：只剩 role 与 content，没有 timestamp、cwd。"""
    return _line(type="api-request-blob", sessionId=SID, hash="0" * 64, message=json.loads(line)["message"])


def test_api_request_blob重放的写入_不改声明与写入的时刻(tmp_path):
    """11-01 编排会话：一次 Edit 被重放后声明时刻成了空值，另一个会话更早写的接力声明反而赢了。"""
    w = _tool("Write", {"file_path": HF, "content": "交接类型：接力\n# 交接：x\n"})
    e = _tool("Edit", {"file_path": HF, "old_string": "交接类型：接力", "new_string": "交接类型：分支"},
              tid="t2", ts="2026-10-02T03:00:00Z")
    r1, r2 = _result(), _result("t2", ts="2026-10-02T03:00:01Z")
    out = _scan(tmp_path, _user("交接"), w, r1, e, r2, _blob(w), _blob(r1), _blob(e), _blob(r2))
    assert out["handoff_kinds"] == [[HF, _ts("2026-10-02T03:00:00Z"), "branch"]]
    assert out["handoff_writes"] == [[HF, _ts("2026-10-02T01:05:00Z")]]


def test_api_request_blob重放的人话_不清掉没回结果的工具_也不顶替末条(tmp_path):
    ask = _user("跑一下", cwd="/work/repo")
    p = tmp_path / f"{SID}.jsonl"
    p.write_text(ask + _tool("Bash", {"command": "ls"}, cwd="/work/repo") + _blob(ask), encoding="utf-8")
    s = ss.scan_session(str(p))
    assert s.pending_tool == {"name": "Bash", "brief": "ls"}
    assert s.cwd == "/work/repo", "末条若是重放记录，cwd、分支、末条时刻全是空的"


def test_api_request_blob开头的会话_首条人话照样从真记录取(tmp_path):
    ask = _user("先读交接 /w/handoff-x.md", ts="2026-10-02T02:00:00Z")
    out = _scan(tmp_path, _blob(ask), ask)
    assert out["first_user_ts"] == _ts("2026-10-02T02:00:00Z")
    assert out["handoff_ref"] == "/w/handoff-x.md"


def _kind(path, ts, kind):
    return (path, ts, kind)


def test_标了分支的单条边_不成链但留着上一棒():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 5, "branch")], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    assert (a.chain_id, b.chain_id) == ("", "")
    assert b.chain_parent == "A"
    assert not a.handed_off, "交出去的是另一件事，老会话自己的活没交出去"
    assert (a.branch_of, b.branch_of) == ("", "A"), "扇出组（0.11.29）按 branch_of 把 B 挂在 A 下面"


def _pre(s):
    s.handoff_branch_prefix = True
    return s


def test_没声明但开场白是分支_按分支():
    """2026-10-23 一个会话用Bash写了6份分支交接（声明认不到），子会话开场白都是「（分支交接：」，
    它自己却被判成交接完、收进了已了结。"""
    a = _s(PARENT, writes=[(HF, 5)], start=1)
    b = _pre(_s("B", hint=PARENT, ref=HF, start=10))
    c = _pre(_s("C", hint=PARENT, ref="/w/handoff-other.md", start=11))
    ss.derive_chains([a, b, c])
    assert (b.chain_id, c.chain_id) == ("", "") and b.chain_parent == c.chain_parent == PARENT
    assert not a.handed_off
    assert b.branch_of == c.branch_of == PARENT


def test_有声明只认声明_开场白不取或():
    a = _s(PARENT, writes=[(HF, 5)], kinds=[_kind(HF, 15, "relay")], start=1)
    b = _pre(_s("B", hint=PARENT, ref=HF, start=10))
    ss.derive_chains([a, b])
    assert b.chain_id == PARENT and a.handed_off, "补标成接力就接回去"
    assert b.branch_of == "", "接力边不是扇出"


def test_开场前的旧接力声明_不压过分支前缀():
    """11-01 编排会话P把W写成接力的交接用 `sed -i` 改成分支、spawn出B；P后来那次Edit声明被它写的20份新交接
    挤出了 `HANDOFF_WRITES_CAP`，只剩W的旧接力声明。B被接成P的接力，编排会话链走到了B（0.34.2）。"""
    w = _s("W", writes=[(HF, 5)], kinds=[_kind(HF, 5, "relay")], start=1)
    p = _s(PARENT, start=2)
    b = _pre(_s("B", hint=PARENT, ref=HF, start=10))
    ss.derive_chains([w, p, b])
    assert b.chain_parent == PARENT and b.branch_of == PARENT
    assert b.chain_id == "" and not p.handed_off, "spawn只在文件声明为分支时起会话，前缀就是开场那一刻的声明"


def test_旧接力声明碰上前缀点名别的会话_仍按声明():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 5, "relay")], start=1)
    b = _pre(_s("B", ref=HF, start=10))          # 前缀里的上一棒不在本帧，上一棒按路径认成A
    ss.derive_chains([a, b])
    assert b.chain_parent == "A" and b.chain_id == "A" and b.branch_of == ""


def test_开场白的上一棒不是认出的上一棒_不按分支():
    a = _s("A", writes=[(HF, 5)], start=1)
    b = _pre(_s("B", hint="ffffffff-0000-0000-0000-000000000000", ref=HF, start=10))   # 提示的会话不在本帧
    ss.derive_chains([a, b])
    assert b.chain_parent == "A" and b.chain_id == "A"


def test_有上一棒提示的分支子会话_也不进链():
    """auto-handoff 起的分支子会话，开场白里同样写「上一棒会话 <sid>」（hint），上一棒靠它认；
    类型仍按交接文件的声明判：分支不进链、上一棒不被了结。`tools/spawn-session.py` 的
    `build_prompt` 依赖这一条。"""
    a = _s(PARENT, writes=[(HF, 5)], kinds=[_kind(HF, 5, "branch")], start=1)
    b = _s("B", hint=PARENT, ref=HF, start=10)
    ss.derive_chains([a, b])
    assert b.chain_id == "" and b.chain_parent == PARENT
    assert not a.handed_off


def test_一条接力一条分支_接力那条照常连上():
    a = _s("A", writes=[("/w/handoff-1.md", 5), ("/w/handoff-2.md", 6)],
           kinds=[_kind("/w/handoff-2.md", 6, "branch")], start=1)
    b = _s("B", ref="/w/handoff-1.md", start=10)
    c = _s("C", ref="/w/handoff-2.md", start=11)
    ss.derive_chains([a, b, c])
    assert (b.chain_id, b.chain_pos, b.chain_len) == ("A", 2, 2)
    assert c.chain_id == "" and c.chain_parent == "A"
    assert a.handed_off, "接力那条的下一棒开场后没再干活"


def test_没声明的老交接照旧按接力():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 5, "relay")], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    assert b.chain_id == "A" and a.handed_off
    a2 = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 7, "")], start=1)   # 删掉了声明
    b2 = _s("B", ref=HF, start=10)
    ss.derive_chains([a2, b2])
    assert b2.chain_id == "A"


def test_写交接的会话自己在下一棒开场后补标_边保留且判成分支():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 50, "branch")], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    assert b.chain_parent == "A" and b.chain_id == ""


def test_第三个会话补标也算_它不成为上一棒():
    a = _s("A", writes=[(HF, 5)], start=1)
    z = _s("Z", kinds=[_kind(HF, 50, "branch")], start=40)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, z, b])
    assert b.chain_parent == "A" and b.chain_id == ""
    d = _s("D", ref=HF, start=60)                    # 补标之后又有人拿这份文件开场
    ss.derive_chains([a, z, d])
    assert d.chain_parent == "A", "只补了声明的会话不是这份文件的写入者"


def test_取最晚一次声明():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 5, "branch")], start=1)
    z = _s("Z", kinds=[_kind(HF, 50, "relay")], start=40)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, z, b])
    assert b.chain_id == "A", "后来改回了接力"


def test_路径写法混用照样认_两份不同的绝对路径不串():
    a = _s("A", writes=[("handoff-x.md", 5)], kinds=[_kind("handoff-x.md", 5, "relay")], start=1)
    z = _s("Z", kinds=[_kind("/w/handoff-x.md", 50, "branch")], start=40)
    b = _s("B", ref="/w/handoff-x.md", start=10)
    ss.derive_chains([a, z, b])
    assert b.chain_parent == "A" and b.chain_id == "", "相对路径写、绝对路径补标，是同一份"

    z2 = _s("Z", kinds=[_kind("/other/handoff-x.md", 50, "branch")], start=40)
    a2 = _s("A", writes=[("handoff-x.md", 5)], start=1)
    b2 = _s("B", ref="/w/handoff-x.md", start=10)
    ss.derive_chains([a2, z2, b2])
    assert b2.chain_id == "A", "另一个目录里的同名文件不算"


def test_声明按过滤前的全部会话认():
    a = _s("A", writes=[(HF, 5)], start=1)
    z = _s("Z", kinds=[_kind(HF, 50, "branch")], start=40)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b], decl_from=[a, z, b])
    assert b.chain_id == "" and b.chain_parent == "A"
    ss.derive_chains([a, b])
    assert b.chain_id == "A", "不传就只看本帧"


def test_声明条目形状不对不炸():
    a = _s("A", writes=[(HF, 5)], kinds=[(HF,), (HF, 5)], start=1)
    b = _s("B", ref=HF, start=10)
    ss.derive_chains([a, b])
    assert b.chain_id == "A"


def test_as_dict不带声明清单():
    a = _s("A", writes=[(HF, 5)], kinds=[_kind(HF, 5, "branch")], start=1)
    assert "handoff_kinds" not in a.as_dict()
