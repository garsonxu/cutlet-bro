"""事务组：`事务组：<slug>` 行与组认领、`derive_groups`、巡检摘要的 `groups`、拍板清单的 `group`。

- 归编排会话的线：声明 > 继承（接力从上一棒、分支从派它的会话）；组认领盖过声明，`组 -` 清掉；
- 编排会话链本身、不归编排会话的会话没有组；
- 组文件frontmatter读法、配置错（缺键、slug与文件名不符）；
- 旧`leader`字段忽略；组名指向不存在的组按直管、标`group_bad`；
- 拍板清单 `group`：写法错拒、不存在的组降级为直管；
- 与 `tools/spawn-session.py` 对账：`事务组：` 行的正则字面量、组认领的读法；组认领不带 `work` 键，不换届。
"""

import importlib.util
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402
from test_work_item import _hf, _s, root  # noqa: E402,F401

SPAWN = Path(__file__).resolve().parents[3] / "tools" / "spawn-session.py"


def _claims(root, *recs):
    (root / "handoffs" / "claims.jsonl").write_text(
        "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs), encoding="utf-8")


def _group_file(root, fname, **meta):
    d = root / "handoffs" / "groups"
    d.mkdir(parents=True, exist_ok=True)
    fm = "".join(f"{k}: {v}\n" for k, v in meta.items())
    (d / f"{fname}.md").write_text(f"---\n{fm}---\n\n## 范围\n\n无\n", encoding="utf-8")


def _with_group(root, topic, kind, group, work="编排会话"):
    p = Path(_hf(root, topic, "做事", kind=kind, work=work))
    lines = p.read_text(encoding="utf-8").splitlines(keepends=True)
    lines.insert(2, f"事务组：{group}\n")
    p.write_text("".join(lines), encoding="utf-8")
    return str(p)


def _frame(root):
    """编排会话desk；组内接力lead → lead2 → 分支sub；直管线plain；组认领清掉的cleared；plan里的p。"""
    h = lambda *a, **k: _hf(root, *a, **k)  # noqa: E731
    by = {s.session_id: s for s in [
        _s("desk", 1),
        _s("lead", 2, _with_group(root, "lead", "分支", "product"), "desk", True),
        _s("lead2", 3, h("lead2", "接着做", kind="接力", work="编排会话"), "lead"),
        _s("sub", 4, h("sub", "组里的小件", work="编排会话"), "lead2", True),
        _s("plain", 5, h("plain", "直管的事", work="编排会话"), "desk", True),
        _s("cleared", 6, _with_group(root, "cleared", "分支", "product"), "desk", True),
        _s("moved", 7, h("moved", "后来认领进组", work="编排会话"), "desk", True),
        _s("p", 8, h("p", "做plan", work="plan 284"), "lead", True),
    ]}
    _claims(root, {"session": "desk", "work": "编排会话", "at": "t"},
            {"session": "cleared", "group": "", "at": "t"},
            {"session": "moved", "group": "community", "at": "t"})
    w = ss.derive_work(list(by.values()), str(root))
    ss.derive_groups(list(by.values()))
    return by, w


def test_组的判定_声明继承认领(root):
    by, w = _frame(root)
    assert {k: s.orch_group for k, s in by.items()} == {
        "desk": "", "lead": "product", "lead2": "product", "sub": "product",
        "plain": "", "cleared": "", "moved": "community", "p": ""}
    assert by["desk"].work_item == "编排会话" and by["moved"].work_item == "编排会话", "组认领不改归属"
    assert w["orch_chain"] == ["desk"], "组认领不带 work 键，不换届"


def _plan_world(root):
    """四个plan：281 两条线写product、一条写community；283 各一条打平；284 一条都没写；286 交接写product但认领改成community。
    288 一条三棒的长接力写product、两条短线写community（每条线一票，不是每个会话一票）。"""
    h = lambda *a, **k: _hf(root, *a, **k)  # noqa: E731
    pg = lambda topic, grp, work: _with_group(root, topic, "分支", grp, work=work)  # noqa: E731
    by = {s.session_id: s for s in [
        _s("desk", 1),
        _s("a1", 2, pg("a1", "product", "plan 281"), "desk", True),
        _s("a2", 3, pg("a2", "product", "plan 281"), "desk", True),
        _s("a3", 4, pg("a3", "community", "plan 281"), "desk", True),
        _s("b1", 5, pg("b1", "product", "plan 283"), "desk", True),
        _s("b2", 6, pg("b2", "community", "plan 283"), "desk", True),
        _s("c1", 7, h("c1", "没写事务组", work="plan 284"), "desk", True),
        _s("d1", 8, pg("d1", "product", "plan 286"), "desk", True),
        _s("e1", 9, pg("e1", "product", "plan 288"), "desk", True),
        _s("e2", 10, h("e2", "接力", kind="接力", work="plan 288"), "e1"),
        _s("e3", 11, h("e3", "接力", kind="接力", work="plan 288"), "e2"),
        _s("e4", 12, pg("e4", "community", "plan 288"), "desk", True),
        _s("e5", 13, pg("e5", "community", "plan 288"), "desk", True),
    ]}
    _claims(root, {"session": "desk", "work": "编排会话", "at": "t"}, {"session": "d1", "group": "community", "at": "t"})
    ss.derive_work(list(by.values()), str(root))
    ss.derive_groups(list(by.values()))
    return by, {i["id"]: i for i in ss.work_summary()["items"]}


def test_plan归组_多数票_并列与无票得空(root):
    by, items = _plan_world(root)
    assert (items["plan 281"]["group"], items["plan 281"]["group_votes"]) == ("product", {"product": 2, "community": 1})
    assert items["plan 283"]["group"] == "" and items["plan 283"]["group_votes"] == {"product": 1, "community": 1}, "并列第一得空"
    assert items["plan 284"]["group"] == "" and items["plan 284"]["group_votes"] == {}, "一票没有得空"


def test_plan归组_认领盖过交接头_每条线一票(root):
    by, items = _plan_world(root)
    assert items["plan 286"]["group"] == "community", "认领记录里最新一条带group键的盖过交接头"
    assert (items["plan 288"]["group"], items["plan 288"]["group_votes"]) == ("community", {"product": 1, "community": 2}), \
        "三棒的长接力只算一票，两条短线两票"


def test_plan归组_不动其余口径(root):
    by, items = _plan_world(root)
    assert all(s.orch_group == "" for k, s in by.items() if s.work_item.startswith("plan ")), "plan里的会话仍无 orch_group"
    assert "group" not in items.get("编排会话", {}) and "group_votes" not in items.get("编排会话", {}), "编排会话项不加字段"
    rows = [_row("desk")] + [_row(k, branch_of="desk", mtime=1000.0 + i, work_item=by[k].work_item)
                             for i, k in enumerate(by) if k != "desk"]
    work = {"root": str(root), "orch_chain": ["desk"], "orch_former": [], "items": list(items.values())}
    dg = sb.orch_digest(rows, work)
    plans = [x for x in dg["lines"] if x.get("kind") == "plan"]
    assert plans and all(x.get("group", "") == "" for x in plans), "摘要里plan项的group保持空"


def test_组认领不改归属的判法(root):
    _claims(root, {"session": "desk", "work": "编排会话", "at": "t"}, {"session": "x", "group": "product", "at": "t"})
    orch, claims = ss.load_work_claims(str(root / "handoffs" / "claims.jsonl"))
    assert orch == "desk" and "x" not in claims


def test_组文件_读法与配置错(root):
    _group_file(root, "product", slug="product", name="官网与产品", status="pilot")
    _group_file(root, "ops", name="平台运维", status="active")                    # 缺slug
    _group_file(root, "gone", slug="gone", name="旧组", status="retired")
    _group_file(root, "wrong", slug="other", name="错名")
    (root / "handoffs" / "groups" / "product.log.md").write_text("日志\n", encoding="utf-8")
    got = {g["slug"]: g for g in sb.orch_groups(str(root))}
    assert set(got) == {"ops", "product", "wrong"}
    assert got["product"]["bad"] == []
    assert got["ops"]["bad"] == ["slug"] and got["wrong"]["bad"] == ["slug≠文件名"]
    assert sb.orch_groups(str(root / "nowhere")) == [], "没有 groups/ 目录 = 没配置"


def _row(sid, **kw):
    r = {"session_id": sid, "title": sid, "work_item": "编排会话", "branch_of": "", "chain_parent": "",
         "bucket": "ready", "pid": 0, "mtime": 1000.0, "first_user_ts": 1000.0,
         "report_path": "", "report_state": "", "report_status": "", "orch_group": "", "ctx_tokens": 0}
    r.update(kw)
    if r["branch_of"] and not kw.get("chain_parent"):
        r["chain_parent"] = r["branch_of"]
    return r


@pytest.mark.parametrize("leader", [None, "", "总台", "aaaa0000", "旧值"])
@pytest.mark.parametrize("partial", [False, True])
def test_旧leader字段忽略且成员前缀不改变归组(root, leader, partial):
    meta = {} if leader is None else {"leader": leader}
    _group_file(root, "product", slug="product", name="官网与产品", status="active", **meta)
    rows = [_row("D"),
            _row("aaaa0000", branch_of="D", orch_group="product", mtime=1001.0),
            _row("aaaa0001", chain_parent="aaaa0000", bucket="busy", mtime=1002.0),
            _row("sub", branch_of="D", orch_group="product", mtime=1003.0),
            _row("aaaa0000-direct", branch_of="D", mtime=1004.0)]
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    dg = sb.orch_digest(rows, work, partial=partial)
    assert sb.orch_groups(str(root)) == [
        {"slug": "product", "name": "官网与产品", "status": "active", "bad": []}]
    assert dg["groups"] == [
        {"slug": "product", "name": "官网与产品", "status": "active", "bad": [],
         "lines": 2, "asks": 0, "decide": 0}]
    assert all("leader_of" not in line for line in dg["lines"])
    assert next(line for line in dg["lines"] if line["head"] == "aaaa0000-direct")["group"] == ""


def test_摘要_按声明汇总且旧leader不兜底(root):
    _group_file(root, "product", slug="product", name="官网与产品", status="pilot", leader="aaaa0000")
    _group_file(root, "community", slug="community", name="社区运营与外发", status="pilot", leader="bbbb0000")
    (root / "handoffs" / "orch-asks.json").write_text(json.dumps({"asks": [
        {"id": "a1", "title": "官网那件", "group": "product"}, {"id": "a2", "title": "直管那件"},
        {"id": "a3", "title": "删掉的组", "group": "legacy"}], "seen": []}, ensure_ascii=False), encoding="utf-8")
    rows = [_row("D"),
            _row("aaaa0000", branch_of="D", mtime=1001.0),                         # 交接没写组：保持直管
            _row("aaaa0001", chain_parent="aaaa0000", bucket="busy", mtime=1002.0, ctx_tokens=150000),
            _row("sub", branch_of="D", orch_group="product", mtime=1003.0),
            _row("typo", branch_of="D", orch_group="prodcut", mtime=1004.0),
            _row("plain", branch_of="D", mtime=1005.0)]
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    dg = sb.orch_digest(rows, work)
    lines = {x["head"]: x for x in dg["lines"]}
    assert lines["aaaa0000"]["group"] == "" and "leader_of" not in lines["aaaa0000"]
    assert lines["aaaa0000"]["ctx_tokens"] == 150000, "末棒的上下文规模"
    assert lines["sub"]["group"] == "product" and lines["plain"]["group"] == ""
    assert lines["typo"]["group"] == "" and lines["typo"]["group_bad"] == "prodcut"
    g = {x["slug"]: x for x in dg["groups"]}
    assert (g["product"]["lines"], g["product"]["asks"], g["product"]["bad"]) == (1, 1, [])
    assert g["community"]["lines"] == 0 and g["community"]["bad"] == []
    asks = {a["id"]: a for a in dg["asks"]["asks"]}
    assert asks["a1"]["group"] == "product" and "group" not in asks["a2"] and "group" not in asks["a3"], "删掉的组降级为直管"
    assert g["product"]["decide"] == 1 and g["community"]["decide"] == 0, "没有等拍板的线：本组的等你拍板 = 本组清单件数"


@pytest.mark.parametrize("partial", [False, True])
def test_摘要_总台直管保留组内线且不记配置错(root, partial):
    _group_file(root, "site", slug="site", name="官网", status="active", leader="总台")
    _group_file(root, "empty", slug="empty", name="空组", status="active")
    metas = {g["slug"]: g for g in sb.orch_groups(str(root))}
    assert metas["site"]["bad"] == [] and "leader" not in metas["site"]
    rows = [_row("D"), _row("aaaa0000", branch_of="D", orch_group="site", mtime=1001.0)]
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    dg = sb.orch_digest(rows, work, partial=partial)
    groups = {g["slug"]: g for g in dg["groups"]}
    g = groups["site"]
    assert (g["bad"], g["lines"]) == ([], 1)
    assert set(g) == {"slug", "name", "status", "lines", "asks", "decide", "bad"}
    assert dg["lines"][0]["group"] == "site" and "leader_of" not in dg["lines"][0]
    assert groups["empty"]["lines"] == 0 and groups["empty"]["bad"] == []


@pytest.mark.parametrize("partial", [False, True])
def test_摘要_总台直管不掩盖组文件其他配置错(root, partial):
    _group_file(root, "site", slug="site", name="", status="active", leader="总台")
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    g = sb.orch_digest([_row("D")], work, partial=partial)["groups"][0]
    assert g["bad"] == ["name"]


def test_摘要_取数截断不改变组配置判定(root):
    _group_file(root, "product", slug="product", name="官网与产品", status="pilot", leader="aaaa0000")
    _group_file(root, "site", slug="site", name="", status="pilot")
    rows = [_row("D"), _row("plain", branch_of="D", mtime=1005.0)]
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    full = {x["slug"]: x for x in sb.orch_digest(rows, work)["groups"]}
    assert full["product"]["bad"] == []
    cut = {x["slug"]: x for x in sb.orch_digest(rows, work, partial=True)["groups"]}
    assert cut == full
    assert cut["site"]["bad"] == ["name"], "组文件自己写错照判"


def test_摘要_截断时组内接力只算一条线(root):
    _group_file(root, "product", slug="product", name="官网与产品", status="pilot", leader="aaaa0000")
    rows = [_row("D"), _row("aaaa0000", branch_of="D", orch_group="product", mtime=1001.0, bucket="busy"),
            _row("aaaa0001", chain_parent="aaaa0000", bucket="busy", mtime=1002.0)]
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    g = sb.orch_digest(rows, work, partial=True)["groups"][0]
    assert (g["lines"], g["bad"]) == (1, [])
    assert set(g) == {"slug", "name", "status", "lines", "asks", "decide", "bad"}


@pytest.mark.parametrize("window,top,n,partial", [
    (1440, 30, 42, True),     # 看板命令行的默认值：按时间窗口切过
    (0, 0, 1620, False),      # `--orch-digest`：不限
    (0, 500, 544, True),      # 扩展：不限窗口、top 500，行数到顶就是被切过
    (0, 500, 300, False),
    (60, 0, 3, True),
])
def test_取数帧是否被截断(window, top, n, partial):
    assert sb.frame_partial(window, top, n) is partial


def _decide_world(root):
    """组内接力末棒与另一条线等拍板，直管一条等拍板。"""
    _group_file(root, "product", slug="product", name="官网与产品", status="pilot")
    h = root / "handoffs"
    for n in ("lead", "sub", "plain"):
        (h / f"report-{n}.md").write_text(f"回报：/x/handoff-{n}.md\n状态：等拍板\n", encoding="utf-8")
    rep = lambda n: {"report_path": str(h / f"report-{n}.md"), "report_state": "unread", "report_status": "等拍板"}  # noqa: E731
    return [_row("D"),
            _row("aaaa0000", branch_of="D", orch_group="product", mtime=1001.0),
            _row("aaaa0001", chain_parent="aaaa0000", mtime=1002.0, **rep("lead")),
            _row("sub", branch_of="D", orch_group="product", mtime=1003.0, **rep("sub")),
            _row("plain", branch_of="D", mtime=1005.0, **rep("plain"))]


def test_摘要_本组的等你拍板_同段头的算法只数本组(root):
    rows = _decide_world(root)
    work = {"root": str(root), "orch_chain": ["D"], "orch_former": [], "items": []}
    dg = sb.orch_digest(rows, work)
    g = dg["groups"][0]
    assert (g["lines"], g["decide"], dg["counts"]["decide"]) == (2, 2, 3), "没有清单：本组等拍板的线都算，直管那条不算"
    (root / "handoffs" / "orch-asks.json").write_text(json.dumps({"asks": [
        {"id": "a1", "title": "接力那件", "group": "product", "sids": ["aaaa0001"]}], "seen": []}, ensure_ascii=False),
        encoding="utf-8")
    dg = sb.orch_digest(rows, work)
    g = dg["groups"][0]
    assert (g["asks"], g["decide"], dg["counts"]["decide"]) == (1, 2, 3), "接力那条进了清单只算一次，sub还没进清单照算"


def test_拍板清单_组名写法错就拒():
    doc, err = sb.orch_asks_check({"asks": [{"id": "x", "title": "t", "group": "Bad Name"}], "seen": []})
    assert doc is None and "group" in err
    doc, _ = sb.orch_asks_check({"asks": [{"id": "x", "title": "t", "group": "ops"}], "seen": []})
    assert doc["asks"][0]["group"] == "ops", "不给组名单时只核写法"


def _spawn():
    if not SPAWN.exists():
        pytest.skip("找不到 tools/spawn-session.py")
    spec = importlib.util.spec_from_file_location("spawn_session_groups", SPAWN)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_对账_事务组行正则与组认领读法():
    sp = _spawn()
    assert sp.GROUP_RE.pattern == ss.GROUP_LINE_RE.pattern
    assert sp.GROUP_SLUG_RE.pattern == ss.GROUP_SLUG_RE.pattern
    text = "\n".join(json.dumps(r, ensure_ascii=False) for r in [
        {"session": "a", "group": "product", "at": "t"}, {"session": "a", "work": "plan 284", "at": "t"},
        {"session": "b", "group": "x", "at": "t"}, {"session": "b", "group": "", "at": "t"},
        {"session": "c", "group": "Bad", "at": "t"}, "坏行"])
    assert sp.parse_claim_groups(text) == ss.parse_group_claims_text(text) == {"a": "product", "b": ""}
    rec = json.loads(sp.claim_record("s1", "", "product"))
    assert "work" not in rec and rec["group"] == "product"
    assert sp._parse_claims_text(sp.claim_record("s1", "编排会话") + "\n" + sp.claim_record("s2", "", "product"))[0] == "s1"


@pytest.mark.parametrize("head,want", [
    ("交接类型：接力\n归属：编排会话\n\n# 交接：x\n", "交接类型：接力\n归属：编排会话\n事务组：product\n\n# 交接：x\n"),
    ("交接类型：分支\n\n# 交接：x\n", "交接类型：分支\n事务组：product\n\n# 交接：x\n"),
    ("# 交接：x\n", "事务组：product\n# 交接：x\n"),
])
def test_spawn插事务组行的位置(tmp_path, head, want):
    sp = _spawn()
    p = tmp_path / "handoff-x.md"
    p.write_text(head, encoding="utf-8")
    sp.insert_group_line(str(p), "product")
    assert p.read_text(encoding="utf-8") == want
    assert sp.handoff_group(str(p)) == "product"
    assert ss.handoff_group_fact(want) == "product"


def test_spawn本组规则行_组文件在才加(tmp_path):
    sp = _spawn()
    h = tmp_path / "handoffs"
    (h / "groups").mkdir(parents=True)
    hf = h / "handoff-x.md"
    hf.write_text("交接类型：分支\n", encoding="utf-8")
    assert sp.group_rule_line(str(hf), "product") is None, "组文件不在 = 配置错，不加也不挡"
    (h / "groups" / "product.md").write_text("---\nslug: product\n---\n", encoding="utf-8")
    line = sp.group_rule_line(str(hf), "product")
    assert line == f"本组规则：{h / 'groups' / 'product.md'}，动手前先读。"
    prompt = sp.build_prompt(None, str(hf), "p" * 36, sp.BRANCH, None, None, line)
    assert line in prompt and not sp.HANDOFF_FILE_RE.search(line), "组文件路径不会被认成交接文件"
