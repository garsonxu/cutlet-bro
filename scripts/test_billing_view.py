"""本周计费视图：relay逐笔归池，池间不相加，派线仍读原契约。全部使用临时日志与合成快照。"""
import json
from pathlib import Path

import pytest

import remote_source as rs
import system_metrics as sm
from test_route_pools import env, _rec, _write, _ledger


def relay(env, scope="container", sessions=None, head=True):
    root = env["ledger"].parent
    policy = root / "routes.json"
    doc = json.loads(policy.read_text())
    doc["routes"][0].update(relay_config="relay.json", scope=scope)
    if sessions:
        doc["routes"][0]["session_ids"] = sessions
    policy.write_text(json.dumps(doc))
    (root / "relay.json").write_text(json.dumps({"log": "requests.jsonl", "peer": "exit-env",
                                                "route_key": "fixture-secret", "base_url": "secret-url"}))
    rows = ([{"event": "started", "at": env["ts"]}] if head else [])
    rows += [{"at": env["ts"] + 1, "request-id": "routed"}]
    log = root / "requests.jsonl"
    log.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return log


def test_relay_id_precedes_ledger_unmatched_stays_in_primary(env):
    relay(env)
    _write(env["proj"], "plain", _rec("before", "2026-09-02T23:00:00Z"), _rec("routed"), _rec("lost"))
    _write(env["proj"], "fallback", _rec("ledger-only"))
    _ledger(env["ledger"], (env["ts"] - 1, "fallback", "route:test"))   # plain没登记：relay启动后判不了（显式账号池行见test_pool_day.py）
    got = sm.estimate_week_usage(None)
    assert got["tokens"] == 2_000_000, "日志对上的与台账后备都必须离开账号主数"
    assert got["unattributed"]["cost_usd"] == pytest.approx(got["cost_usd"] / 2, abs=.01)
    assert got["route_pools"]["route:test"]["since"] == round(env["ts"] - 1)
    assert got["session_pool"] == {"plain": "?", "fallback": "route:test"}


def test_grafted_request_keeps_first_bucket_and_is_charged_once(env, monkeypatch):
    relay(env, scope="session", sessions=["original"])
    _write(env["proj"], "original", _rec("one"))
    records = list(sm.iter_usage_records(0, stats={"files": 0}))
    original = records[0]
    copy = dict(original, session="copy")
    monkeypatch.setattr(sm, "iter_usage_records", lambda *a, **k: iter([original, copy]))
    got = sm.estimate_week_usage(None)
    assert got["tokens"] == 1_000_000
    assert got["unattributed"]["cost_usd"] == got["cost_usd"]
    assert got["session_pool"] == {"original": "?", "copy": "?"}


def test_session_route_does_not_capture_other_sessions(env):
    relay(env, scope="session", sessions=["scoped"])
    _write(env["proj"], "other", _rec("plain"))
    got = sm.estimate_week_usage(None)
    assert got["unattributed"]["cost_usd"] == 0
    assert got["session_pool"] == {"other": "account"}


def test_unreadable_log_falls_back_to_ledger_and_warns(env):
    log = relay(env)
    log.unlink()
    _ledger(env["ledger"], (env["ts"] - 1, "fallback", "route:test"))
    _write(env["proj"], "fallback", _rec("a"))
    _write(env["proj"], "other", _rec("b"))
    got = sm.estimate_week_usage(None)
    assert got["tokens"] == 1_000_000
    assert got["route_pools"]["route:test"]["cost_usd"] == got["cost_usd"]
    assert "relay" in got["route_why"] and got["unattributed"]["cost_usd"] == 0


def test_log_truncation_and_cache_basis(env):
    log = relay(env, head=False)
    _write(env["proj"], "plain", _rec("routed"))
    est = sm.estimate_week_usage(None)
    assert "可能被截断" in est["route_why"]
    snap = sm.usage_snapshot(force=True)
    assert sm.week_pace(snapshot=snap, local=True)["basis"].endswith("|route|relay")
    caches = list((env["ledger"].parent.parent / "cache").glob("usage-est-*.json"))
    assert any(str(log) in f.read_text() for f in caches), "缓存口径必须包含relay日志路径"


def row(cost, pool="account", **kw):
    return {"ts": 86400, "week": {"estimated": True, "cost_usd": cost, "week_start": 0,
                                  "pool": pool, "budget_usd": 2000, "since": 0, **kw}}


def inputs():
    rows = {"me": [row(999)], "us": [row(40)], "eu": [row(20)]}
    live = {"pool": None, "account_pool": "account", "cost_usd": 100, "since": 0, "estimated": True,
            "by_pool": {"route:test": {"cost_usd": 75, "since": 10, "budget_usd": 1000}},
            "unattributed": {"cost_usd": 2, "why": "unmatched"}}
    return rows, live


def test_three_envs_two_billing_pools_live_replaces_own_bus_and_legacy_unchanged():
    rows, live = inputs()
    old = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, now=86400)
    got = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, now=86400, billing=True)
    billing = got.pop("billing")
    assert got == old and old["pools"]["?"]["cost_usd"] == 1059
    assert set(billing["pools"]) == {"account", "route:test"}
    assert billing["pools"]["account"]["envs"] == {"me": 100, "us": 40, "eu": 20}
    assert billing["pools"]["account"]["cost_usd"] == 160, "未登记会话是本人账号的钱，留在账号池"
    assert billing["pools"]["route:test"]["cost_usd"] == 75
    assert billing["unregistered"] == {"cost_usd": 2, "envs": {"me": 2}, "why": ["unmatched"]}
    assert billing["unattributed"] == {"cost_usd": 0, "envs": {}, "why": []}
    assert not {"cost_usd", "total", "week_cost_usd"}.intersection(billing)


def _ea87_rows():
    """01a1ea87那样：先有写池的行，之后的行只写 `billing_by_pool`。"""
    return [row(90, "account", by_pool={"account": {"cost_usd": 90, "since": 0}}),
            row(375, None, billing_by_pool={"account": {"cost_usd": 375, "since": 0}})]


def test_tail_rows_without_pool_but_with_billing_by_pool_count_in_billing_view():
    rows = {"peer": _ea87_rows()}
    live = {"pool": "account", "cost_usd": 10, "since": 0, "estimated": True}
    bill = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)["billing"]
    assert bill["pools"]["account"]["envs"] == {"me": 10, "peer": 375}
    assert bill["unattributed"]["cost_usd"] == 0 and bill["unregistered"]["cost_usd"] == 0


def test_same_tail_rows_still_dropped_in_dispatch_pools():
    """派线读数不变：`pool_totals.pools` 照旧按规则3丢尾行（改它会动预算闸输入，交本人拍板）。"""
    rows = {"peer": _ea87_rows()}
    live = {"pool": "account", "cost_usd": 10, "since": 0, "estimated": True}
    got = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)
    plain = rs.pool_totals(rows, 0, me="me", live=live, budget=2000)
    got.pop("billing")
    assert got == plain and plain["pools"]["account"]["envs"]["peer"] == 90


def test_old_peer_unknown_account_and_missing_are_not_zero_or_counted_in_account():
    rows, live = inputs()
    rows.update(old=[row(30, None)], absent=[])
    live.pop("account_pool")
    bill = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)["billing"]
    assert bill["pools"]["account"]["cost_usd"] == 60
    assert bill["unattributed"]["cost_usd"] == 130
    assert bill["unattributed"]["envs"] == {"old": 30, "me": 100}
    assert bill["missing"] == [{"env": "absent", "why": "absent没有本周花费", "ts": None}]


def test_billing_by_pool_is_display_only_and_does_not_double_subtract_unknown():
    rows = {"peer": [row(100, None, billing_by_pool={"?": {"cost_usd": 100},
                             "route:test": {"cost_usd": 70, "budget_usd": 900}},
                         unattributed={"cost_usd": 2, "why": "unmatched"})]}
    live = {"pool": "account", "cost_usd": 10}
    got = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)
    assert got["pools"]["account"]["cost_usd"] == 110
    assert got["billing"]["pools"]["account"]["cost_usd"] == 10
    assert got["billing"]["pools"]["route:test"]["cost_usd"] == 70
    assert got["billing"]["pools"]["route:test"]["budget_usd"] == 900
    assert got["billing"]["unattributed"]["cost_usd"] == 100


def test_peer_that_cannot_tell_its_account_pool_is_not_called_old_version():
    """对端自己写了 `?`（认不出账号池）是新版本的结果，不能记成「版本旧」；真没写池的老快照仍记版本旧。两种钱都进未归属。"""
    rows = {"peer-a": [row(100, None, billing_by_pool={"?": {"cost_usd": 100},
                                                      "route:test": {"cost_usd": 70, "budget_usd": 900}})],
            "peer-b": [row(30, "?")],
            "old": [row(25, None)]}
    live = {"pool": "account", "cost_usd": 10}
    bill = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)["billing"]
    why = bill["unattributed"]["why"]
    assert bill["unattributed"]["envs"] == {"peer-a": 100, "peer-b": 30, "old": 25}
    assert bill["pools"]["route:test"]["cost_usd"] == 70
    for env in ("peer-a", "peer-b"):
        assert any(w.startswith(env) and "认不出自己的账号池" in w for w in why)
    assert not any("版本旧" in w for w in why if w.startswith("peer-"))
    assert any(w.startswith("old") and "版本旧" in w for w in why)


def test_billing_failure_cannot_break_dispatch_or_run_when_not_requested(monkeypatch):
    rows, live = inputs()
    old = rs.pool_totals(rows, 0, me="me", live=live, budget=2000)
    def boom(*a, **kw):
        raise ValueError("fixture failure")
    monkeypatch.setattr(rs, "_billing_view", boom, raising=False)
    assert rs.pool_totals(rows, 0, me="me", live=live, budget=2000) == old
    got = rs.pool_totals(rows, 0, me="me", live=live, budget=2000, billing=True)
    assert got.pop("billing") == {"error": "ValueError: fixture failure"}
    assert got == old


def test_week_pace_preserves_unknown_pool_dispatch_keys_and_forwards_billing(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    snap = {"estimated": True, "week_pct": 5, "week_cost_usd": 100, "budget_usd": 2000, "pool": None,
            "est_account_pool": "account", "est_unattributed": {"cost_usd": 2, "why": "x"},
            "est_route_pools": {"route:test": {"cost_usd": 75, "since": 0}}}
    local = sm.week_pace(now=86400, snapshot=snap, local=True)
    assert local["pool"] is None and "by_pool" not in local
    assert set(local["billing_by_pool"]) == {"account", "route:test"}
    assert local["unattributed"] == snap["est_unattributed"]
    seen = {}
    def peers(ws, live):
        seen.update(live)
        return {"billing": {"pools": {"fixture": {}}}}, ""
    got = sm.week_pace(now=86400, snapshot=snap, peers=peers)
    assert got["billing"] == {"pools": {"fixture": {}}}
    assert seen["account_pool"] == "account" and seen["unattributed"] == snap["est_unattributed"]


@pytest.mark.parametrize("pool,parser,hint,expected", [("account", True, "account", None),
    (None, True, "account", "account"), (None, False, "account", None), (None, True, None, None)])
def test_account_hint_requires_unknown_pool_parser_and_nonempty_ledger(env, monkeypatch, pool, parser, hint, expected):
    from types import SimpleNamespace
    _write(env["proj"], "plain", _rec("plain"))
    monkeypatch.setattr(sm, "model_route", lambda: object() if parser else None)
    monkeypatch.setattr(sm, "_billing", lambda: SimpleNamespace(account_pool_hint=lambda: hint))
    monkeypatch.setattr(sm, "_billing_scope", lambda: {"pool": pool})
    assert sm.usage_snapshot(force=True).get("est_account_pool") == expected


def test_cwd_parser_lookup_requires_trust_and_both_hub_files(tmp_path, monkeypatch):
    fake = tmp_path / "hub"
    (fake / "tools").mkdir(parents=True)
    (fake / "demos/cutlet-bro/scripts").mkdir(parents=True)
    (fake / "tools/model_route.py").write_text("MARKER = 'trusted-fixture'\n")
    (fake / "demos/cutlet-bro/scripts/system_metrics.py").touch()
    monkeypatch.setattr(sm, "__file__", str(tmp_path / "extension/scripts/system_metrics.py"))
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    monkeypatch.delenv("CUTLET_BRO_WORK_ROOT", raising=False)
    monkeypatch.setattr(sm, "_MODEL_ROUTE", [])
    monkeypatch.chdir(fake)
    monkeypatch.delenv("CUTLET_WORKSPACE_TRUSTED", raising=False)
    assert sm.model_route() is None
    monkeypatch.setattr(sm, "_MODEL_ROUTE", [])
    monkeypatch.setenv("CUTLET_WORKSPACE_TRUSTED", "1")
    assert sm.model_route().MARKER == "trusted-fixture"


def test_relay_basis_excludes_previous_pre_split_high_water_row():
    rows = {"peer": [row(900, basis="k|route"), row(100, basis="k|route|relay")]}
    out = rs.pool_totals(rows, 0, me="me", live={"pool": "account", "cost_usd": 10}, billing=True)
    assert out["pools"]["account"]["cost_usd"] == 110
    assert out["billing"]["pools"]["account"]["cost_usd"] == 110


def test_env_board_uses_display_pools_and_keeps_unreported_and_missing_distinct(monkeypatch):
    me, peer, absent = ("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222",
                        "33333333-3333-4333-8333-333333333333")
    snap = {"ts": 0, "every": 10, "run": {"region": "us2", "account": "fixture-user"},
            "model_route": {"pool_id": "route:test", "peer": "exit-env"}, "week": row(100)["week"]}
    monkeypatch.setattr(rs, "latest_env", lambda repo, env: snap if env == me else row(40, None) if env == peer else None)
    monkeypatch.setattr(sm, "model_route", lambda: None)
    billing = {"pools": {"route:test": {"cost_usd": 75, "envs": {me: 75}}},
               "unattributed": {"cost_usd": 40, "envs": {peer: 40}, "why": ["old snapshot"]},
               "missing": [{"env": absent, "why": "no week", "ts": None}]}
    out = rs.env_board(me=me, environ={"CC_AUTO_HANDOFF_PEERS": f"{peer},{absent}"}, repo="fixture", now=100,
                       pace=lambda **kw: {"billing": billing}, running_lines={"claude": 1, "codex": 0})
    cells = {c["env"]: c for c in out["cells"]}
    assert cells[me]["run"] == snap["run"]
    assert cells[me]["route"]["peer"] == "exit-env"
    assert cells[me]["by_pool"] == {"route:test": 75}
    assert cells[me]["week_cost_usd"] == 75
    assert cells[peer]["pool"] is None and cells[peer]["unattributed"]["cost_usd"] == 40
    assert cells[absent]["week_cost_usd"] is None
    assert billing["pools"]["route:test"]["exit_env"] == "exit-env"


def test_session_pool_is_display_only_and_remote_placeholder_is_unreported(monkeypatch):
    from types import SimpleNamespace
    import session_board as sb
    monkeypatch.setattr(sb, "presence_reason", lambda *a: "")
    local = SimpleNamespace(session_id="s", as_dict=lambda: {"session_id": "s"})
    remote = SimpleNamespace(session_id="p", as_dict=lambda: {"session_id": "p", "peer": {"env": "peer"}})
    got = sb.board_rows([local, remote], {"s": "route:test", "p": "account"})
    assert got[0]["billing_pool"] == "route:test"
    assert "billing_pool" not in got[1]


def test_week_pace_passes_current_allowance_to_display_view(env, monkeypatch):
    seen = {}
    def peers(ws, live, **kw):
        seen.update(kw)
        return None, ""
    monkeypatch.setattr(rs, "pool_week", peers)
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    snap = {"week_pct": 10, "week_cost_usd": 200, "budget_usd": 2000, "pool": None, "estimated": True}
    sm.week_pace(snapshot=snap)
    assert seen == {"billing": True, "billing_budget": 2000}


def test_display_allowance_does_not_change_legacy_pool_allowance():
    live = {"pool": None, "account_pool": "account", "cost_usd": 100}
    old = rs.pool_totals({}, 0, me="me", live=live)
    got = rs.pool_totals({}, 0, me="me", live=live, billing=True, billing_budget=2000)
    bill = got.pop("billing")
    assert old == got and old["pools"]["?"]["budget_usd"] is None
    assert bill["pools"]["account"]["budget_usd"] == 2000


def test_synthetic_title_record_does_not_replace_last_request_pool(env):
    relay(env)
    synthetic = _rec("title", "2026-09-03T01:00:00Z")
    synthetic["message"]["model"] = "<synthetic>"
    _write(env["proj"], "session", _rec("routed"), synthetic)
    got = sm.estimate_week_usage(None)
    assert got["session_pool"] == {"session": "route:test"}
    assert got["unattributed"]["cost_usd"] == 0


def test_non_utf8_relay_line_is_skipped_and_rest_of_log_still_indexed(env):
    """relay正写一行中文时被读到，文件里会有半个UTF-8字符；只丢那一行，不能让整次估算抛异常、派线读数跟着丢。"""
    log = relay(env)
    with open(log, "ab") as fh:
        fh.write(b'{"at": 1, "note": "\xe5\x86"}\n')
        fh.write((json.dumps({"at": env["ts"] + 2, "request-id": "after-bad"}) + "\n").encode())
    _write(env["proj"], "plain", _rec("routed"), _rec("after-bad"))
    got = sm.estimate_week_usage(None)
    assert got["tokens"] == 0, "坏行之后对上的请求也必须离开账号主数"
    assert got["session_pool"] == {"plain": "route:test"}


def _old_hub_parser(monkeypatch):
    """宿主仓库的 `tools/model_route.py` 早于a（没有 `route_meta`）：PR版扩展装上了、宿主仓库的checkout还在main时就是这样。"""
    from types import SimpleNamespace
    real = sm.model_route()
    old = SimpleNamespace(**{k: getattr(real, k) for k in dir(real) if not k.startswith("__") and k != "route_meta"})
    monkeypatch.setattr(sm, "model_route", lambda: old)


def test_old_hub_parser_without_route_meta_says_relay_split_is_off(env, monkeypatch):
    # 2026-11-22顶栏「账号≥$2477 · 出口$693」：扩展副本读到main上的旧解析器，relay逐笔分账静默没生效，只剩台账登记过的
    # 会话分进出口池，其余经出口的钱算进了账号池（多了约$500），界面上一个字的原因都没有
    relay(env)
    _old_hub_parser(monkeypatch)
    _write(env["proj"], "plain", _rec("routed"))
    got = sm.estimate_week_usage(None)
    assert "route_meta" in got["route_why"] and "账号池" in got["route_why"]
    assert "unattributed" not in got, "分账没生效时不出未归属，免得看着像分过了"


def test_old_hub_parser_without_routes_stays_silent(env, monkeypatch):
    monkeypatch.setenv("CUTLET_MODEL_ROUTE", str(env["ledger"].parent / "absent.json"))
    _old_hub_parser(monkeypatch)
    _write(env["proj"], "plain", _rec("a"))
    assert "route_meta" not in (sm.estimate_week_usage(None).get("route_why") or "")


def test_billing_view_carries_local_route_why_for_the_hover(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    snap = {"estimated": True, "week_pct": 5, "week_cost_usd": 100, "budget_usd": 2000, "pool": None,
            "est_account_pool": "account", "est_route_why": "甲原因；乙原因",
            "est_route_pools": {"route:test": {"cost_usd": 75, "since": 0}}}
    got = sm.week_pace(now=86400, snapshot=snap, peers=lambda ws, live: ({"billing": {"pools": {}}}, ""))
    assert got["billing"]["why"] == ["甲原因", "乙原因"]
    got = sm.week_pace(now=86400, snapshot=snap, peers=lambda ws, live: ({"billing": {"error": "x"}}, ""))
    assert "why" not in got["billing"], "出错的计费视图界面整段不用，不往里加东西"
    snap.pop("est_route_why")
    got = sm.week_pace(now=86400, snapshot=snap, peers=lambda ws, live: ({"billing": {"pools": {}}}, ""))
    assert "why" not in got["billing"]


def test_real_bill_local_still_gets_account_and_exit_bars_without_adding_peers(monkeypatch):
    """本机是实报账单（外部账单插件或门户读数）时，对端估算不相加，但计费视图仍要给顶栏：账号池取实报账单、出口池取本机分出去的那份
    。"""
    ME, PEER, WEEK = ("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222",
                      1_000_000.0)
    peer_row = {"ts": WEEK + 60, "week": {"week_start": WEEK, "cost_usd": 575.93, "estimated": True, "pool": "account"}}
    monkeypatch.setattr(rs, "env_rows", lambda repo, e: [peer_row] if e == PEER else [])
    environ = {"CC_AUTO_HANDOFF_PEERS": f"{PEER} {ME}", "CC_AUTO_HANDOFF_ENV_ID": ME, "CUTLET_BRO_WORK_ROOT": "/r"}
    live = {"pool": None, "account_pool": "account", "cost_usd": 1869.33, "since": WEEK + 10, "estimated": False,
            "by_pool": {"route:exit": {"cost_usd": 1319.1, "since": WEEK + 20, "budget_usd": 2000}}}
    res, why = rs.pool_week(WEEK, live, environ=environ, billing=True, billing_budget=2000)
    pools = res["billing"]["pools"]
    assert set(pools) == {"account", "route:exit"}
    assert pools["account"]["cost_usd"] == 1869.33 and pools["account"]["budget_usd"] == 2000
    assert pools["account"]["peer_usd"] == 0, "对端是估算口径，不能加进实报账单"
    assert pools["route:exit"]["cost_usd"] == 1319.1 and pools["route:exit"]["budget_usd"] == 2000
    assert res["pools"] == {} and "口径不同不相加" in why
    # 派线不要计费视图：返回值仍是 None，与改前一致
    assert rs.pool_week(WEEK, live, environ=environ)[0] is None


def test_week_pace_real_bill_snapshot_forwards_account_pool_to_display_view(monkeypatch):
    monkeypatch.setenv("CUTLET_MODEL_ROUTE", "")
    seen = {}
    def peers(ws, live):
        seen.update(live)
        return None, ""
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    snap = {"estimated": False, "week_pct": 93.5, "week_cost_usd": 1869.33, "budget_usd": 2000, "pool": None,
            "budget_source": "billing", "est_account_pool": "account",
            "est_route_pools": {"route:exit": {"cost_usd": 1319.1, "since": 0}}}
    got = sm.week_pace(now=86400, snapshot=snap, peers=peers)
    assert seen["account_pool"] == "account" and seen["by_pool"]["route:exit"]["cost_usd"] == 1319.1
    assert got["route_pools"]["route:exit"]["cost_usd"] == 1319.1


@pytest.fixture()
def registry_case(env, monkeypatch):
    """登记表、读数和时钟均为合成输入；保留真实model_route校验。"""
    base = 1795392000.0
    now = base + 6 * 86400 + 3.75 * 3600
    monkeypatch.setattr(sm, "week_window", lambda: (base, "Asia/Shanghai"))
    policy = env["ledger"].parent / "routes.json"
    doc = json.loads(policy.read_text())
    first = doc["routes"][0]
    first.update(id="lines", pool_id="route:one", weekly_budget_usd=2000)
    second = {**first, "id": "orch", "scope": "session", "session_ids": ["orchestrator"], "pool_id": "route:two"}
    third = {**first, "id": "reserve", "scope": "standby", "pool_id": "route:three", "weekly_budget_usd": 200}
    doc.update(pools={"account": {"label": "本人"}, "route:one": {"budget_usd": 2000},
                      "route:two": {"budget_usd": 2000}, "route:three": {"budget_usd": 200, "shared": True}},
               routes=[first, second, third], balance={"overflow": ["reserve"]})
    policy.write_text(json.dumps(doc))
    snap = {"estimated": False, "week_pct": 100.4, "week_cost_usd": 2008.01, "budget_usd": 2000,
            "est_account_pool": "account", "est_route_pools": {"route:one": {"cost_usd": 1570, "since": base},
            "route:two": {"cost_usd": 8.85, "since": now - 2640}}}
    def peers(ws, live):
        pools = {"account": {"cost_usd": 2008.01, "budget_usd": 2000, "pct": 100.4, "envs": {"me": 2008.01}, "since": base}}
        pools.update({p: {**v, "budget_usd": 2000, "pct": v["cost_usd"]/20, "envs": {"me": v["cost_usd"]}}
                      for p, v in snap["est_route_pools"].items()})
        return {"billing": {"pools": pools}}, ""
    day = {"day_start": base + 6 * 86400, "at": now, "pools": {
        "account": {"day_usd": 0}, "route:one": {"day_usd": 163.95}, "route:two": {"day_usd": 8.85}}}
    monkeypatch.setattr(sm, "pool_day", lambda **kw: day)
    _ledger(env["ledger"], (now-1200, "s1", "route:one"), (now-600, "s1", "route:one"),
            (now-400, "s2", "route:one"), (now-7200, "s3", "route:one"))
    return now, snap, peers, policy, day


def test_registry_all_pools_metadata_and_runway(registry_case):
    now, snap, peers, _, _ = registry_case
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert list(b["pools"]) == ["account", "route:one", "route:two", "route:three"]
    assert [v["order"] for v in b["pools"].values()] == [0, 1, 2, 3]
    assert b["pools"]["account"]["label"] == "本人"
    assert b["pools"]["route:three"]["registered_only"] is True
    assert b["pools"]["route:three"]["day_usd"] is None
    assert b["pools"]["route:one"]["who"] == {"kind": "container", "sessions_1h": 2, "overflow_rank": None}
    assert b["pools"]["route:two"]["who"]["kind"] == "orchestrator"
    assert b["pools"]["route:three"]["who"]["overflow_rank"] == 1
    assert b["runway"]["order"] == ["account", "route:one", "route:three"]
    rate = 163.95 / 3.75 * 24 + 200 / 7
    assert b["runway"]["basis"] == "rate"
    assert b["runway"]["exhaust_at"] == pytest.approx(now + 630 / rate * 86400, abs=1)
    assert b["pools"]["route:two"]["forecast"] == "enough"
    assert not {"total", "remaining_usd", "budget_usd"}.intersection(b["runway"])


@pytest.mark.parametrize("change,reason", [({"status": "paused"}, "已暂停"), ({"status": "retired"}, "已停用"),
    ({"from": "2099-01-01T08:00+08:00"}, "未到可用时间窗"), ({"until": "2020-01-01T08:00+08:00"}, "已过可用时间窗")])
def test_registry_skips_off_pools_without_renumbering(registry_case, change, reason):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"].update(change)
    policy.write_text(json.dumps(doc))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert b["runway"]["order"] == ["account", "route:three"]
    assert {"pool_id": "route:one", "why": reason} in b["runway"]["skipped"]
    assert b["pools"]["route:three"]["order"] == 3


def test_registry_error_is_explicit(registry_case):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"]["status"] = "broken"
    policy.write_text(json.dumps(doc))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert "status" in b["registry_error"]


def test_registry_unknown_budget_makes_runway_insufficient(registry_case):
    now, snap, peers, _, _ = registry_case
    snap["budget_usd"] = None
    snap["week_pct"] = None
    def unknown(ws, live):
        res, why = peers(ws, live)
        res["billing"]["pools"]["account"]["budget_usd"] = None
        return res, why
    b = sm.week_pace(now=now, snapshot=snap, peers=unknown)["billing"]
    assert b["runway"]["basis"] == "insufficient" and b["runway"]["exhaust_at"] is None


def test_no_registry_preserves_exact_legacy_json(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    monkeypatch.setattr(sm, "week_window", lambda: (1795392000, "Asia/Shanghai"))
    monkeypatch.setattr(rs, "pool_provenance", lambda *a, **kw: {})
    snap = {'estimated': False, 'week_pct': 5, 'week_cost_usd': 100, 'budget_usd': 2000, 'est_account_pool': 'account'}
    billing = {'pools': {'account': {'cost_usd': 100, 'budget_usd': 2000, 'pct': 5, 'envs': {'me': 100}}}}
    got = sm.week_pace(now=1795478400, snapshot=snap, peers=lambda ws, live: ({"billing": billing}, ""))
    assert json.dumps(got, ensure_ascii=False) == '{"pace": 0.35, "week_pct": 5, "frac": 0.143, "since": 1795392000, "week_start": 1795392000, "week_cost_usd": 100, "budget_usd": 2000, "budget_source": null, "estimated": false, "pool": null, "pool_provenance": {}, "billing": {"pools": {"account": {"cost_usd": 100, "budget_usd": 2000, "pct": 5, "envs": {"me": 100}}}}}'


def test_registry_forecast_uses_fastest_rate_for_short_history(monkeypatch):
    wk = 1795392000.0
    monkeypatch.setattr(sm, "week_window", lambda: (wk, "Asia/Shanghai"))
    now = wk + 6 * 86400 + 3 * 3600
    fresh = {"budget_usd": 2000, "cost_usd": 8.85, "day_usd": 8.85, "since": now - 2640}
    sm.pool_forecast(fresh, wk, now)
    assert fresh["forecast"] == "enough" and fresh["rate_usd_day"] == pytest.approx(8.85 / 2640 * 86400)
    fast = {"budget_usd": 200, "cost_usd": 100, "day_usd": 100, "since": now - 1800}
    sm.pool_forecast(fast, wk, now)
    assert fast["forecast"] == "starting" and fast["rate_usd_day"] == 4800
    fast["since"] = wk
    sm.pool_forecast(fast, wk, now)
    assert fast["forecast"] == "runs_out" and fast["rate_usd_day"] == 800
    fast["until"] = now + 60
    sm.pool_forecast(fast, wk, now)
    assert fast["forecast"] == "runs_out", "until不改变剩余/速率公式，到期状态独立判断"


def test_registry_missing_ledger_and_day_are_null(registry_case, monkeypatch):
    now, snap, peers, policy, _ = registry_case
    policy.with_name("sessions.jsonl").unlink()
    monkeypatch.setattr(sm, "pool_day", lambda **kw: (_ for _ in ()).throw(OSError("synthetic unavailable")))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert all(v["who"]["sessions_1h"] is None and v["day_usd"] is None for v in b["pools"].values())
    assert b["pools"]["route:one"]["rate_usd_day"] == pytest.approx(2000 / 7), "已知上限仍能补速率"
    assert b["runway"]["basis"] == "insufficient", "台账不可读时未接入池的已用未知，不能假设完整余额"


def test_registry_billing_window_filters_week_and_day_spend(env, monkeypatch):
    ts = env["ts"]
    monkeypatch.setattr(sm, "week_window", lambda: (ts-86400, "Asia/Shanghai"))
    policy = env["ledger"].parent / "routes.json"
    doc = json.loads(policy.read_text())
    doc["pools"] = {"account": {}, "route:test": {"budget_usd": 1000, "from": "2026-09-03T00:00:00+00:00"}}
    policy.write_text(json.dumps(doc))
    _ledger(env["ledger"], (ts-3600, "routed", "route:test"))
    _write(env["proj"], "routed", _rec("before", "2026-09-02T23:59:00Z"), _rec("after"))
    est = sm.estimate_week_usage(None)
    day = sm.day_pools(ts+3600)
    assert est["route_pools"]["route:test"]["cost_usd"] == day["usd"]["route:test"] > 0
    assert est["route_pools"]["route:test"]["since"] == ts  # 起算点进估算缓存口径的断言在test_pool_ledger.py
    doc["pools"]["route:test"].pop("from")
    policy.write_text(json.dumps(doc))
    full = sm.estimate_week_usage(None)
    assert full["route_pools"]["route:test"]["cost_usd"] == pytest.approx(2 * est["route_pools"]["route:test"]["cost_usd"], abs=.02)
    assert est["by_session"] == full["by_session"], "池起算时间不能截掉会话本周金额"



def test_registry_session_route_uses_local_display_name(registry_case, env):
    now, snap, peers, _, _ = registry_case
    _write(env["proj"], "orchestrator", {"type": "custom-title", "sessionId": "orchestrator", "customTitle": "Synthetic named session"},
           {"type": "user", "timestamp": "2026-11-29T03:00:00Z", "message": {"role": "user", "content": "Synthetic task"}})
    got = sm.week_pace(now=now, snapshot=snap, peers=peers)
    assert got["billing"]["pools"]["route:two"]["who"]["kind"] == "Synthetic named session"



def test_registry_unknown_account_spend_does_not_invent_runway(registry_case):
    now, snap, peers, _, _ = registry_case
    snap.pop("est_account_pool")
    def unknown(ws, live):
        res, why = peers(ws, live)
        res["billing"]["pools"].pop("account")
        res["billing"]["unattributed"] = {"cost_usd": 2008.01, "envs": {"me": 2008.01}, "why": ["Synthetic unknown account"]}
        return res, why
    b = sm.week_pace(now=now, snapshot=snap, peers=unknown)["billing"]
    assert b["pools"]["account"]["registered_only"] is True
    assert b["runway"]["basis"] == "insufficient" and b["runway"]["exhaust_at"] is None


def test_registry_error_without_usage_snapshot_still_surfaces(registry_case, monkeypatch):
    now, _, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"]["status"] = "broken"
    policy.write_text(json.dumps(doc))
    monkeypatch.setattr(sm, "_pool_diagnostics", lambda: {})
    got = sm.week_pace(now=now, snapshot={}, peers=peers)
    assert "status" in got["billing"]["registry_error"]



def test_registry_metadata_keeps_budget_merged_by_routes(registry_case):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"].pop("budget_usd")
    policy.write_text(json.dumps(doc))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert b["pools"]["route:one"]["budget_usd"] == 2000
    assert b["runway"]["basis"] == "rate"


def test_review_registry_period_ignores_legacy_midnight(registry_case, monkeypatch):
    now, snap, peers, _, day = registry_case
    wk = day["day_start"] - 6 * 86400
    monkeypatch.setattr(sm, "week_window", lambda: (wk - 8 * 3600, "Asia/Shanghai"))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert b["week_start"] == wk
    # 北京时间周一04:00耗尽，仍然早于08:00重置；不能按00:00判够用。
    clock = wk + 6 * 86400 + 18 * 3600
    v = {"budget_usd": 2000, "cost_usd": 1800, "day_usd": 1800, "since": wk}
    sm.pool_forecast(v, b["week_start"], clock)
    assert v["forecast"] == "runs_out"
    assert v["exhaust_at"] == clock + 2 * 3600


def test_review_shifted_week_real_bill_is_unknown_not_relabelled(registry_case, monkeypatch):
    """实报账单只有接口自己的weekly周期：周界不同时核不了是否等于固定周期，账号池记未知、停预测，不改标成固定周期。"""
    now, snap, peers, _, day = registry_case
    wk = day["day_start"] - 6 * 86400
    monkeypatch.setattr(sm, "week_window", lambda: (wk - 8 * 3600, "Asia/Shanghai"))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    account = b["pools"]["account"]
    assert account["cost_known"] is False and account["pct"] is None
    assert account["forecast"] == "insufficient" and account["exhaust_at"] is None
    assert b["account_week_pct"] is None
    assert b["runway"]["basis"] == "insufficient" and b["runway"]["exhaust_at"] is None


def test_review_shifted_week_real_bill_without_pool_is_not_unattributed(registry_case, monkeypatch):
    """复核4172：账号池没识别出来时，周期核不了的实报金额也不当本周期花费进未归属。"""
    now, snap, peers, _, day = registry_case
    wk = day["day_start"] - 6 * 86400
    monkeypatch.setattr(sm, "week_window", lambda: (wk - 8 * 3600, "Asia/Shanghai"))
    snap = {k: v for k, v in snap.items() if k not in ("pool", "est_account_pool")}
    snap.update(estimated=False, week_cost_usd=123.0)
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert not (b.get("unattributed") or {}).get("cost_usd")
    assert any("未计入本周期" in w for w in b.get("why") or [])
    assert b["account_week_pct"] is None and b["runway"]["basis"] == "insufficient"


def test_review_missing_billing_uses_known_local_spend(registry_case):
    now, snap, _, _, _ = registry_case
    b = sm.week_pace(now=now, snapshot=snap, peers=lambda *a: (None, ""))["billing"]
    assert b["pools"]["account"]["cost_usd"] == 2008.01
    assert b["pools"]["route:one"]["cost_usd"] == 1570
    assert not b["pools"]["route:one"].get("registered_only")


def test_review_account_need_not_be_registered(registry_case):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"].pop("account")
    policy.write_text(json.dumps(doc))
    b = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert b["pools"]["account"]["order"] == 0
    assert b["pools"]["account"]["day_usd"] == 0
    assert b["pools"]["account"]["forecast"] != "insufficient"
    assert b["runway"]["basis"] == "rate"


def test_review_unreadable_local_cost_cannot_forecast_full_budget(registry_case):
    now, snap, _, _, _ = registry_case
    snap.pop("est_route_pools")
    snap.pop("est_account_pool")
    b = sm.week_pace(now=now, snapshot=snap, peers=lambda *a: (None, ""))["billing"]
    assert b["runway"]["basis"] == "insufficient"
    assert b["runway"]["exhaust_at"] is None
    assert b["unattributed"]["cost_usd"] == 2008.01


def test_review_retired_without_until_remembers_first_observation(registry_case):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"]["status"] = "retired"
    policy.write_text(json.dumps(doc))
    first = sm.week_pace(now=now, snapshot=snap, peers=peers)["billing"]
    assert first["pools"]["route:one"]["retired_at"] == now
    next_week = first["week_start"] + 7 * 86400
    later = sm.week_pace(now=next_week + 60, snapshot=snap, peers=peers)["billing"]
    assert later["pools"]["route:one"]["retired_at"] == now
    assert later["pools"]["route:one"]["retired_at"] < later["week_start"]
    doc["pools"]["route:one"]["status"] = "active"
    policy.write_text(json.dumps(doc))
    assert sm.week_pace(now=next_week+120, snapshot=snap, peers=peers)["billing"]["pools"]["route:one"].get("retired_at") is None



def test_review_corrupt_retirement_history_is_not_reset(registry_case):
    now, snap, peers, policy, _ = registry_case
    doc = json.loads(policy.read_text())
    doc["pools"]["route:one"]["status"] = "retired"
    policy.write_text(json.dumps(doc))
    sm.week_pace(now=now, snapshot=snap, peers=peers)
    state = policy.with_name("pool-lifecycle.json")
    assert state.is_file()
    state.write_text("broken history")
    b = sm.week_pace(now=now+60, snapshot=snap, peers=peers)["billing"]
    assert "停用时间记录不可用" in b["error"]
    assert state.read_text() == "broken history", "损坏状态不能覆盖成新的停用时间"



def test_review_pool_day_account_pct_uses_known_peer_total(registry_case):
    now, snap, peers, _, _ = registry_case
    def with_peer(ws, live):
        res, why = peers(ws, live)
        res["billing"]["pools"]["account"]["cost_usd"] += 40
        res["billing"]["pools"]["account"]["envs"]["peer"] = 40
        return res, why
    b = sm.week_pace(now=now, snapshot=snap, peers=with_peer)["billing"]
    assert b["account_week_pct"] == round((2008.01 + 40) / 2000 * 100, 1)


def test_review_from_keeps_pool_window_before_request_merge(env):
    ts = env["ts"]
    policy = env["ledger"].with_name("routes.json")
    doc = json.loads(policy.read_text())
    doc["pools"] = {"route:test": {"budget_usd": 1000, "from": "2026-09-03T00:00:00+00:00"}}
    policy.write_text(json.dumps(doc))
    _ledger(env["ledger"], (ts-3600, "routed", "route:test"))
    _write(env["proj"], "routed", _rec("same", "2026-09-02T23:59:59Z"), _rec("same", "2026-09-03T00:00:01Z", tokens=2_000_000))
    restricted = sm.estimate_week_usage(None)
    doc["pools"]["route:test"].pop("from")
    policy.write_text(json.dumps(doc))
    full = sm.estimate_week_usage(None)
    assert restricted["route_pools"]["route:test"]["cost_usd"] == full["route_pools"]["route:test"]["cost_usd"]
    assert restricted["by_session"] == full["by_session"]
