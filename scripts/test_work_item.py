"""归属：`derive_work` 按对象模型v2把会话归到plan或编排会话。

夹具就是 §归属「用真数据推一遍」那张表（会话ID换成可读的名字，时刻按真实先后排）：
- 编排会话链上的会话归编排会话，链上声明的plan记成兼做；派出去没归到别的plan的继承编排会话；
- 声明（`归属：` 行）先于继承；缺这一行时按第一个plan路径（文件名带中文）或提了两次以上的编号推断；
- 没有交接的链头从下一棒反向继承；中途分叉就停；
- 归属的当前这一棒、接手边、摆不摆在编排会话里；
- 认领：同一会话取最新一条，编排会话只有一个；认领先于声明；
- 找工作数据目录根：先看交接文件路径，再看 工作根环境变量；都没有时归属为空。
- 编排会话任期：前任在任那一段归编排会话，卸任后从它链上起的会话改继承兼做的plan；
  同链换任不画接手；前任被认领进plan按认领走。
另对账两处与 `tools/spawn-session.py` 的副本：`归属：` 行的正则字面量、认领记录与任期的读法（找不到那份脚本就 skip）。
"""

import importlib.util
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SPAWN = Path(__file__).resolve().parents[3] / "tools" / "spawn-session.py"


def _s(sid, t, ref="", parent="", branch=False, mtime=None):
    s = ss.SessionInfo(session_id=sid, slug="", custom_title="", custom_title_windowed=False,
                       ai_title="", ai_title_windowed=False, cwd="", git_branch="",
                       last_ts="", mtime=t + 0.5 if mtime is None else mtime, state="TAKEOVER", project_dir="p")
    s.first_user_ts = t
    s.handoff_ref = ref
    s.chain_parent = parent
    s.branch_of = parent if branch else ""
    return s


@pytest.fixture
def root(tmp_path):
    r = tmp_path / "priv"
    (r / "handoffs").mkdir(parents=True)
    (r / "plans").mkdir()
    for name, h1 in (("281_incubator_孵化器接住星辰AI_Hackathon.md", "281 · 孵化器接住星辰"),
                     ("283_x.md", "283 · 随时派生"), ("284_arch_session_graph.md", "284 · 会话图"),
                     ("286_glance.md", "286 · 初见Glance"), ("288_compliance.md", "288 · 合规框架"),
                     ("290_cleanup.md", "290 · 社区内容整理")):
        (r / "plans" / name).write_text(f"# {h1}\n\n正文\n", encoding="utf-8")
    return r


def _hf(root, topic, body, kind="分支", work=""):
    p = root / "handoffs" / f"handoff-{topic}.md"
    head = f"交接类型：{kind}\n" + (f"归属：{work}\n" if work else "")
    p.write_text(f"{head}\n# 交接：{topic}\n\n## 下一步\n\n{body}\n", encoding="utf-8")
    return str(p)


def _claims(root, *rows):
    """一行一次认领：`(会话, 归属)` 或 `(会话, 归属, at)`；不给 at 写 "t"（解析不了，不记任期）。"""
    (root / "handoffs" / "claims.jsonl").write_text(
        "".join(json.dumps({"session": r[0], "work": r[1], "at": r[2] if len(r) > 2 else "t"}, ensure_ascii=False) + "\n"
                for r in rows), encoding="utf-8")


def _at(h, m=0):
    """2026-10-25 h:m UTC → (append_claim 写的 at 串, epoch秒)。"""
    t = datetime(2026, 10, 25, h, m, tzinfo=timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S%z"), t.timestamp()


def _walkthrough(root):
    """ §归属的推演表。返回 {名字: SessionInfo}。"""
    h = lambda *a, **k: _hf(root, *a, **k)  # noqa: E731
    ss_ = [
        _s("desk-alex", 1),                                                             # 479422f4 认领为编排会话
        _s("star-pledge", 1.5, h("star", "读 plans/281_incubator_孵化器接住星辰AI_Hackathon.md"), "desk-alex", True),
        _s("star-sia", 1.6, h("sia", "按 plans/281_incubator_孵化器接住星辰AI_Hackathon.md 做"), "desk-alex", True),
        _s("desk-288", 2, h("p288", "执行plan 288：见 plans/288_compliance.md", kind="接力"), "desk-alex"),
        _s("p290", 3, h("r2", "按 plans/290_cleanup.md 第二轮"), "desk-288", True),          # 087cfcdc
        _s("contrib", 4, h("contrib", "盘点社区贡献"), "desk-288", True),                     # dbce0933
        _s("orphans", 5, h("orphans", "清孤儿进程"), "desk-288", True),                       # b62e2512
        _s("graph-1", 6, h("g1", "先读 plans/284_arch_session_graph.md，再看 plans/283_x.md", kind="接力"),
           "orphans", mtime=9.0),                                                          # f98e674e
        _s("probe-a", 7, h("pa", "验收完成的线"), "graph-1", True),
        _s("probe-b", 8, h("pb", "验收等拍板的线"), "graph-1", True),
        _s("graph-4", 10),                                                                # a222d9c8 人直接开的
        _s("graph-4b", 11, h("g4b", "接着做第四期", kind="接力", work="plan 284"), "graph-4"),  # de845736
        _s("glance-1", 20, h("gl1", "做Glance", kind="接力", work="plan 286")),
        _s("glance-2", 21, h("gl2", "接着做Glance", kind="接力"), "glance-1"),
    ]
    _claims(root, ("desk-alex", "编排会话"))
    return {s.session_id: s for s in ss_}


def test_真数据推演表(root):
    by = _walkthrough(root)
    w = ss.derive_work(list(by.values()), str(root))
    got = {k: (s.work_item, s.also_on) for k, s in by.items()}
    assert got == {
        "desk-alex": ("编排会话", ""), "desk-288": ("编排会话", "plan 288"),
        "star-pledge": ("plan 281", ""), "star-sia": ("plan 281", ""), "p290": ("plan 290", ""),
        "contrib": ("编排会话", ""), "orphans": ("编排会话", ""),
        "graph-1": ("plan 284", ""), "probe-a": ("plan 284", ""), "probe-b": ("plan 284", ""),
        "graph-4": ("plan 284", ""), "graph-4b": ("plan 284", ""),
        "glance-1": ("plan 286", ""), "glance-2": ("plan 286", ""),
    }
    assert w["root"] == str(root) and w["orch_chain"] == ["desk-alex", "desk-288"] and w["orch_former"] == []
    items = {it["id"]: it for it in w["items"]}
    assert items["编排会话"]["takeovers"] == []                  # 只有一任：没有接手边
    assert w["items"][0]["id"] == "编排会话"
    # 当前这一棒：编排会话是编排会话链末棒；284有两条主线、取最近有动静那条的末棒；281、290没有主线，取派出者所在链的当前那一棒
    assert {k: it["current"] for k, it in items.items()} == {
        "编排会话": "desk-288", "plan 284": "graph-4b", "plan 281": "desk-288", "plan 290": "desk-288",
        "plan 286": "glance-2"}
    assert items["plan 284"]["takeovers"] == [["graph-1", "graph-4"]]
    assert {k: it["under_orch"] for k, it in items.items()} == {
        "编排会话": False, "plan 284": True, "plan 281": True, "plan 290": True, "plan 286": False}
    assert items["plan 281"]["title"] == "281 · 孵化器接住星辰" and items["编排会话"]["title"] == ""
    assert items["plan 284"]["members"] == ["graph-1", "probe-a", "probe-b", "graph-4", "graph-4b"]
    assert ss.work_summary() is w


def test_认领先于声明_编排会话换人后原链不再归编排会话(root):
    by = _walkthrough(root)
    _claims(root, ("desk-alex", "编排会话"), ("graph-1", "plan 286"), ("glance-1", "编排会话"))
    ss.derive_work(list(by.values()), str(root))
    assert by["graph-1"].work_item == "plan 286"            # 认领先于它交接里的plan路径
    assert by["probe-a"].work_item == "plan 286"            # 派出去的跟着派出者
    assert by["desk-alex"].work_item == "plan 288"        # 不再是编排会话：没有交接，从下一棒（声明了288）反向继承
    assert by["glance-1"].work_item == "编排会话" and by["glance-2"].work_item == "编排会话"
    assert by["desk-288"].work_item == "plan 288"           # 原编排会话链：自己的plan路径


def test_链头反向继承_遇到分叉就停(root):
    a = _s("head", 1)
    b = _s("k1", 2, _hf(root, "k1", "x", kind="接力", work="plan 284"), "head")
    c = _s("k2", 3, _hf(root, "k2", "y", kind="接力"), "head")       # head 接力出去两个下家
    ss.derive_work([a, b, c], str(root))
    assert (a.work_item, b.work_item, c.work_item) == ("", "plan 284", "")
    d = _s("solo", 4)
    e = _s("mid", 5, _hf(root, "mid", "没有plan", kind="接力"), "solo")
    f = _s("tail", 6, _hf(root, "tail", "z", kind="接力", work="plan 286"), "mid")
    ss.derive_work([d, e, f], str(root))
    # solo 往后走过 mid（没有plan）找到 tail 的286；mid 接力自 solo，跟着继承
    assert (d.work_item, e.work_item, f.work_item) == ("plan 286", "plan 286", "plan 286")


@pytest.mark.parametrize("body,want", [
    ("先读 plans/290_cleanup.md，再读 plans/284_arch_session_graph.md", "plan 290"),   # 第一个路径
    ("执行plan 288，之后做plan 288的收尾", "plan 288"),                                # 中文后面紧贴也认
    ("顺带一提 plan 284", ""),                                                          # 只提一次不算
    ("plan-057a 和 Plan 057a", "plan 057a"),
    ("归属：plan 290 写在正文里不算声明，提一次也不算", ""),
])
def test_缺声明时推断(body, want):
    decl, infer = ss.handoff_work_facts(f"交接类型：接力\n\n# 交接\n\n{body}\n")
    assert (decl, infer) == ("", want)


def test_声明行在类型行之后_不限第二行():
    assert ss.handoff_work_facts("交接类型：分支\n等待：x\n**归属：plan 284**\n\n# 交接\n") == ("plan 284", "")
    assert ss.handoff_work_facts("交接类型：分支\n归属：编排会话\n\n# 交接\nplans/290_a.md\n") == ("编排会话", "")


def test_老写法照读_工作项行与总台认领(root):
    """0.16.0 前交接文件写 `工作项：`、认领记录写 `总台`：照读，读出来是新写法。"""
    assert ss.handoff_work_facts("交接类型：接力\n工作项：总台\n\n# 交接\n") == ("编排会话", "")
    assert ss.handoff_work_facts("交接类型：分支\n工作项：plan 284\n\n# 交接\n") == ("plan 284", "")
    by = {x.session_id: x for x in (_s("A", 1), _s("B", 2, parent="A"))}
    _claims(root, ("A", "总台"))
    w = ss.derive_work(list(by.values()), str(root))
    assert w["orch_chain"] == ["A", "B"] and by["B"].work_item == "编排会话"
    if SPAWN.is_file():
        m = _spawn_module()
        assert m.norm_work("总台") == "编排会话" and m.ORCH == ss.WORK_ORCH
        assert m.REPORT_SENDER_RE.search("## 回报\n\n- 编排者：abc-1\n").group(1) == "abc-1"
        assert m.REPORT_SENDER_RE.search("## 回报\n\n- 派出者：abc-2\n").group(1) == "abc-2"


def test_工作数据目录根_先看交接文件路径再看环境变量(root, tmp_path, monkeypatch):
    other = tmp_path / "other" / "handoffs"
    other.mkdir(parents=True)                                  # 没有 plans/：不是工作数据目录
    monkeypatch.delenv("CUTLET_BRO_WORK_ROOT", raising=False)
    old = _s("old", 1, str(root / "handoffs" / "handoff-a.md"))
    new = _s("new", 2, str(other / "handoff-b.md"))
    rel = _s("rel", 3, "handoffs/handoff-c.md")
    assert ss.work_root([old, new, rel]) == str(root)
    assert ss.work_root([new, rel]) == ""
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", str(root))
    assert ss.work_root([new]) == str(root)


def test_交接文件挪进handoffs之前的旧绝对路径_按文件名回退到handoffs再找(root, monkeypatch):
    """10-23 把工作数据目录交接文件从根目录挪进 handoffs/，之前的会话 handoff_ref 记的是旧绝对路径。"""
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", str(root))
    _hf(root, "moved", "接着做", kind="接力", work="plan 286")
    gone = str(root / "handoff-moved.md")                       # 旧位置：文件已经不在
    a = _s("a", 1, gone)
    b = _s("b", 2, str(root / "handoff-nowhere.md"))             # 两处都没有：照旧不推断
    ss.derive_work([a, b], str(root))
    assert (a.work_item, b.work_item) == ("plan 286", "")


def test_找不到工作数据目录_归属为空且字段复位(tmp_path, monkeypatch):
    """工作数据目录在、只是推不出来（交接文件落在不像工作数据目录的 handoffs/ 下）：照旧报「没找到工作数据目录」，不落本机根。"""
    monkeypatch.delenv("CUTLET_BRO_WORK_ROOT", raising=False)
    (tmp_path / "other" / "handoffs").mkdir(parents=True)
    s = _s("x", 1, str(tmp_path / "other" / "handoffs" / "handoff-x.md"))
    s.work_item, s.also_on = "plan 284", "plan 288"           # 上一帧留下的（扫描缓存会复用 SessionInfo）
    w = ss.derive_work([s])
    assert w == {"root": "", "items": [], "orch_chain": [], "orch_former": []} and (s.work_item, s.also_on) == ("", "")


def test_没有工作数据目录时落本机根_目录没建也返回(tmp_path, monkeypatch):
    """：变量没设、本帧也没有落在别处 handoffs/ 下的交接文件，就是没有工作数据目录的成员，归属读本机根。"""
    monkeypatch.delenv("CUTLET_BRO_WORK_ROOT", raising=False)
    home = tmp_path / "home" / ".config" / "session-board" / "workroot"
    monkeypatch.setattr(ss, "DEFAULT_WORK_ROOT", str(home))
    rel = _s("rel", 1, "handoffs/handoff-c.md")               # 相对路径不算工作数据目录在别处的证据
    assert ss.work_root([rel]) == str(home)
    assert ss.work_root([]) == str(home)
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", "")                  # 设成空串 = 明说没有工作数据目录
    assert ss.work_root([]) == str(home)
    monkeypatch.setenv("CUTLET_BRO_WORK_ROOT", str(tmp_path / "nope"))   # 设了但不是工作数据目录根：照旧报，不落本机根
    assert ss.work_root([]) == ""


def test_本机根是软链_还没有plans也认得出(tmp_path, monkeypatch):
    """Ona上 ~/.config/session-board 软链进 /workspaces/.claude-home；交接文件记的可能是解析后的路径。
    成员先敲 /handoff、后认领时 plans/ 还没建，第一支照样认出本机根（复核2）。"""
    monkeypatch.delenv("CUTLET_BRO_WORK_ROOT", raising=False)
    real = tmp_path / "persist" / "session-board"
    (real / "workroot" / "handoffs").mkdir(parents=True)
    (tmp_path / "home" / ".config").mkdir(parents=True)
    (tmp_path / "home" / ".config" / "session-board").symlink_to(real)
    monkeypatch.setattr(ss, "DEFAULT_WORK_ROOT", str(tmp_path / "home" / ".config" / "session-board" / "workroot"))
    s = _s("m", 1, str(real / "workroot" / "handoffs" / "handoff-m.md"))
    assert ss.work_root([s]) == str(real / "workroot")
    assert not (real / "workroot" / "plans").exists()


def _spawn_module():
    if not SPAWN.is_file():
        pytest.skip("找不到 tools/spawn-session.py（vscode-extension 副本、上游同步）")
    spec = importlib.util.spec_from_file_location("spawn_session", SPAWN)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_归属行正则与spawn_session字面量一致():
    if not SPAWN.is_file():
        pytest.skip("找不到 tools/spawn-session.py")
    lit = lambda path, name: re.search(rf'^{name} = re\.compile\(r"(.*)"\)$', path.read_text(encoding="utf-8"), re.M).group(1)  # noqa: E731
    assert lit(SPAWN, "WORK_RE") == lit(Path(ss.__file__), "WORK_LINE_RE")


def test_认领记录读法与spawn_session一致(tmp_path):
    m = _spawn_module()
    f = tmp_path / "claims.jsonl"
    for rows in ([("A", "编排会话"), ("B", "plan 284"), ("A", "plan-057a"), ("C", "编排会话"), ("B", "编排会话")],
                 [("B", "编排会话"), ("B", "plan 290")], [("A", "编排会话"), ("A", "bogus")], []):
        f.write_text("".join(json.dumps({"session": s, "work": w}) + "\n" for s, w in rows) + "bad\n", encoding="utf-8")
        desk, claims = ss.load_work_claims(str(f))
        d2, c2 = m.load_claims(str(f))
        assert (desk or None, claims) == (d2, c2), rows


def _tenure_world(root):
    """前任 FD（08:00设为编排会话，10:00卸任）与现任 ND（10:00设为编排会话）。时刻是 epoch 秒。
    FD → FR1→ FR2（卸任后接力，交接里照抄了「编排会话」）；FD 在任时派 FB，FB 卸任后接力到 FBr；
    FR1 卸任后派 FL；ND → NR1。"""
    a8, t8 = _at(8)
    a10, t10 = _at(10)
    h = lambda *a, **k: _hf(root, *a, **k)  # noqa: E731
    xs = [
        _s("FD", t8 - 600),
        _s("FR1", t10 - 3000, h("fr1", "x", kind="接力", work="plan 290"), "FD"),
        _s("FB", t10 - 2500, h("fb", "y", work="编排会话"), "FD", True),
        _s("FR2", t10 + 600, h("fr2", "z", kind="接力", work="编排会话"), "FR1"),
        _s("FBr", t10 + 700, h("fbr", "w", kind="接力"), "FB"),
        _s("FL", t10 + 800, h("fl", "v"), "FR1", True),
        _s("ND", t10 - 60),
        _s("NR1", t10 + 500, h("nr1", "u", kind="接力", work="编排会话"), "ND"),
    ]
    _claims(root, ("FD", "编排会话", a8), ("ND", "编排会话", a10))
    return {x.session_id: x for x in xs}, t10


def test_编排会话任期_前任在任那一段归编排会话_卸任后起的改继承兼做的plan(root):
    by, t10 = _tenure_world(root)
    w = ss.derive_work(list(by.values()), str(root))
    got = {k: (x.work_item, x.also_on) for k, x in by.items()}
    assert got == {
        "FD": ("编排会话", ""), "FR1": ("编排会话", "plan 290"),        # 前任在任那一段，链上声明的plan记兼做
        "FB": ("编排会话", ""), "FBr": ("编排会话", ""),               # 在任时派出的线连同它后来的接力照旧归编排会话
        "FR2": ("plan 290", ""), "FL": ("plan 290", ""),       # 卸任后起的：照抄的「编排会话」不算，继承FR1兼做的plan
        "ND": ("编排会话", ""), "NR1": ("编排会话", ""),
    }
    assert w["orch_chain"] == ["ND", "NR1"]
    assert w["orch_former"] == [{"chain": ["FD", "FR1"], "until": t10}]
    desk = next(it for it in w["items"] if it["id"] == "编排会话")
    assert desk["takeovers"] == [["FR1", "ND"]] and desk["current"] == "NR1"


def test_编排会话任期_同链换任不画接手_前任段截在现任链头之前(root):
    a8, _ = _at(8)
    a10, t10 = _at(10)
    h = lambda *a, **k: _hf(root, *a, **k)  # noqa: E731
    xs = [_s("S0", t10 - 7200), _s("S1", t10 - 3600, h("s1", "a", kind="接力"), "S0"),
          _s("S2", t10 - 600, h("s2", "b", kind="接力"), "S1"), _s("S3", t10 + 600, h("s3", "c", kind="接力"), "S2")]
    _claims(root, ("S0", "编排会话", a8), ("S2", "编排会话", a10))
    w = ss.derive_work(xs, str(root))
    assert [x.work_item for x in xs] == ["编排会话"] * 4
    assert w["orch_chain"] == ["S2", "S3"] and w["orch_former"] == [{"chain": ["S0", "S1"], "until": t10}]
    assert next(it for it in w["items"] if it["id"] == "编排会话")["takeovers"] == []


def test_编排会话任期_前任后来被认领进plan按认领走_at解析不了不记前任(root):
    by, t10 = _tenure_world(root)
    a8, _ = _at(8)
    a10, _ = _at(10)
    a11, _ = _at(11)
    _claims(root, ("FD", "编排会话", a8), ("ND", "编排会话", a10), ("FD", "plan 288", a11))
    w = ss.derive_work(list(by.values()), str(root))
    assert by["FD"].work_item == "plan 288" and by["FR1"].work_item == "编排会话"
    assert w["orch_former"] == [{"chain": ["FD", "FR1"], "until": t10}]
    # 换任那一条的 at 坏了：不记前任，退回没有任期时的判法（FD 不再是编排会话，从下一棒反向继承）
    _claims(root, ("FD", "编排会话", a8), ("ND", "编排会话", "坏"))
    w = ss.derive_work(list(by.values()), str(root))
    assert w["orch_former"] == [] and by["FD"].work_item == "plan 290" and by["FR2"].work_item == "编排会话"


def test_任期解析与spawn_session一致(tmp_path):
    m = _spawn_module()
    f = tmp_path / "claims.jsonl"
    a8, a9, a930, a10, a11 = _at(8)[0], _at(9)[0], _at(9, 30)[0], _at(10)[0], _at(11)[0]
    for rows in ([("A", "编排会话", a8), ("B", "编排会话", a9), ("A", "plan 290", a930), ("C", "编排会话", a10), ("B", "编排会话", a11)],
                 [("A", "编排会话", a8), ("A", "plan 284", a9)],
                 [("A", "编排会话", a8), ("B", "编排会话", None), ("C", "编排会话", "坏")],
                 [("A", "编排会话", a8), ("A", "编排会话", a9), ("B", "plan 284", a10)], []):
        f.write_text("".join(json.dumps({"session": r[0], "work": r[1], **({"at": r[2]} if r[2] else {})}) + "\n"
                             for r in rows) + "bad\n", encoding="utf-8")
        desk, claims = ss.load_work_claims(str(f))
        assert (desk or None, claims, ss.load_work_former(str(f))) == m._parse_claims(str(f)), rows
        assert m.load_former(str(f)) == ss.load_work_former(str(f))
