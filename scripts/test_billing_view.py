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
