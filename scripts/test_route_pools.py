"""出口池分账：宿主仓库 `tools/model_route.py` 的会话计费池台账把走路由的会话
从账号池分出去，`--pace` 按池汇总；台账读不了记未知、不记0。

隔离：`CUTLET_MODEL_ROUTE` 指到各用例的 tmp 目录（台账在策略文件同目录），`_USAGE_CACHE` 进 tmp。
"""
import json
from datetime import datetime

import pytest

import remote_source as rs
import session_state as st
import system_metrics as sm

MR = sm.model_route()
pytestmark = [pytest.mark.skipif(MR is None, reason="不在hub里，找不到 tools/model_route.py"),
              pytest.mark.usefixtures("regions_as_pools")]   # 区名当独立池验机制，合并后的判据见 test_budget_pool.py

TS = "2026-09-03T00:00:00Z"


def _rec(rid, ts=TS, tokens=1_000_000):
    return {"timestamp": ts, "requestId": rid,
            "message": {"model": "claude-opus-5",
                        "usage": {"input_tokens": tokens, "output_tokens": 0,
                                  "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}}}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(sm, "_USAGE_CACHE", str(tmp_path / "cache" / "usage.json"))
    proj = tmp_path / "projects" / "-w-repo"
    proj.mkdir(parents=True)
    monkeypatch.setattr(st, "PROJECTS_DIR", str(tmp_path / "projects"))
    monkeypatch.setattr(st, "PROJECTS_GLOB", str(tmp_path / "projects" / "*" / "*.jsonl"))
    monkeypatch.setattr(sm, "week_window", lambda: (0.0, ""))
    route_dir = tmp_path / "route"
    route_dir.mkdir()
    policy = route_dir / "routes.json"
    policy.write_text(json.dumps({"routes": [
        {"id": "lines", "scope": "container", "pool_id": "route:test", "weekly_budget_usd": 1000,
         "slots": 2, "port": 9, "pid_file": "relay.pid", "base_url": "http://127.0.0.1:9"}]}), encoding="utf-8")
    monkeypatch.setenv("CUTLET_MODEL_ROUTE", str(policy))
    ts = datetime.fromisoformat(TS.replace("Z", "+00:00")).timestamp()
    return {"proj": proj, "ledger": route_dir / "sessions.jsonl", "ts": ts}


def _write(proj, name, *recs):
    (proj / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs), encoding="utf-8")


def _ledger(path, *rows):
    path.write_text("".join(json.dumps({"ts": t, "session_id": s, "route_id": "lines" if p else None,
                                        "pool_id": p}) + "\n" for t, s, p in rows), encoding="utf-8")


def test_台账登记的会话计到出口池_账号池不再含它(env):
    ts = env["ts"]
    _write(env["proj"], "routed", _rec("a", "2026-09-02T23:59:00Z"), _rec("b"))
    _write(env["proj"], "plain", _rec("c"))
    one = sm.estimate_week_usage(None)["cost_usd"] / 3    # 没有台账：三笔都在账号池
    _ledger(env["ledger"], (ts - 10, "routed", "route:test"))
    est = sm.estimate_week_usage(None)
    assert est["cost_usd"] == pytest.approx(2 * one, abs=0.02), "登记之前那笔与没登记的会话留在账号池"
    assert est["route_pools"] == {"route:test": {"cost_usd": pytest.approx(one, abs=0.02), "since": round(ts - 10)}}
    assert set(est["by_session"]) == {"routed", "plain"}, "逐会话花费列不分池"
    assert est["tokens"] == 2_000_000, "token数与账号池金额同口径"


def test_出口池不受账号池时间窗过滤_回到账号池的行生效(env):
    ts = env["ts"]
    _write(env["proj"], "routed", _rec("a"), _rec("b", "2026-09-03T01:00:00Z"))
    _ledger(env["ledger"], (ts - 10, "routed", "route:test"), (ts + 1800, "routed", None))
    est = sm.estimate_week_usage([(ts + 3000, None)])   # 账号池窗只盖第二笔
    assert est["route_pools"]["route:test"]["cost_usd"] > 0, "出口池那笔被账号池的时间窗挡掉了"
    assert est["tokens"] == 1_000_000, "pool_id为null之后回到账号池"


def test_台账读不了_出口池记未知不记0_账号池照旧全算(env):
    _write(env["proj"], "routed", _rec("a"))
    env["ledger"].mkdir()
    est = sm.estimate_week_usage(None)
    assert est["route_pools"] is None and "台账" in est["route_why"]
    assert est["tokens"] == 1_000_000, "分不了池就按没有这功能时算（账号池多报）"


def test_没有台账或找不到解析器时与没有这功能时一致(env, monkeypatch):
    _write(env["proj"], "routed", _rec("a"))
    est = sm.estimate_week_usage(None)
    assert est["route_pools"] == {} and est["tokens"] == 1_000_000
    monkeypatch.setattr(sm, "model_route", lambda: None)
    est = sm.estimate_week_usage(None)
    assert "route_pools" not in est and "route_why" not in est


def _snap(**extra):
    return dict({"week_pct": 10.0, "estimated": True, "week_cost_usd": 200.0, "budget_usd": 2000.0,
                 "pool": "eu-central-1"}, **extra)


def test_week_pace_按池给出口池读数与预算(env, monkeypatch):
    wk = 1_000_000.0
    monkeypatch.setattr(sm, "week_window", lambda: (wk, "UTC"))
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    snap = _snap(est_route_pools={"route:test": {"cost_usd": 250.0, "since": wk + 86400}})
    now = wk + 2 * 86400
    local = sm.week_pace(now=now, snapshot=snap, local=True)
    assert local["by_pool"]["route:test"] == {"cost_usd": 250.0, "since": round(wk + 86400), "budget_usd": 1000}
    assert local["week_cost_usd"] == 200.0, "主数仍是账号池"
    got = sm.week_pace(now=now, snapshot=snap, peers=lambda w, live: (None, ""))
    rp = got["route_pools"]["route:test"]
    assert rp["cost_usd"] == 250.0 and rp["local_usd"] == 250.0 and rp["budget_usd"] == 1000
    assert rp["pct"] == 25.0 and rp["pace"] == round(0.25 / (86400 / (6 * 86400)), 3)
    snap0 = _snap(est_route_pools={})
    rp0 = sm.week_pace(now=now, snapshot=snap0, peers=lambda w, live: (None, ""))["route_pools"]["route:test"]
    assert rp0["cost_usd"] == 0.0 and rp0["pct"] == 0.0, "台账读得到、这池本周没花就是0"


def test_week_pace_出口池读数未知时不写0(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    got = sm.week_pace(snapshot=_snap(est_route_why="会话计费池台账不可读"), peers=lambda w, live: (None, ""))
    assert "route_pools" not in got and "台账" in got["route_why"]
    env["ledger"].parent.joinpath("routes.json").write_text("{}", encoding="utf-8")
    got = sm.week_pace(snapshot=_snap(est_route_pools={"route:test": {"cost_usd": 5.0, "since": 0}}),
                       peers=lambda w, live: (None, ""))
    assert got["route_pools"]["route:test"]["pace"] is None and "routes" in got["route_why"], "预算读不到不算进度"


def test_week_pace_出口池合上同池对端_本机份经live传过去(env, monkeypatch):
    wk = 1_000_000.0
    monkeypatch.setattr(sm, "week_window", lambda: (wk, "UTC"))
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    seen = {}

    def peers(week_start, live):
        seen.update(live)
        return {"pool": "eu-central-1", "pools": {
            "eu-central-1": {"cost_usd": 200.0, "peer_usd": 0.0, "since": wk},
            "route:test": {"cost_usd": 400.0, "peer_usd": 150.0, "since": wk}}}, ""
    snap = _snap(est_route_pools={"route:test": {"cost_usd": 250.0, "since": wk + 86400}})
    got = sm.week_pace(now=wk + 2 * 86400, snapshot=snap, peers=peers)
    assert seen["by_pool"] == {"route:test": {"cost_usd": 250.0, "since": round(wk + 86400), "budget_usd": 1000}}
    rp = got["route_pools"]["route:test"]
    assert rp["cost_usd"] == 400.0 and rp["local_usd"] == 250.0 and rp["peer_usd"] == 150.0 and rp["pct"] == 40.0


def test_pool_totals_出口池预算取by_pool里写的_live的by_pool并进本机():
    wk = 1_000_000.0
    w = {"estimated": True, "cost_usd": 10.0, "week_start": wk, "pool": "eu-central-1", "budget_usd": 2000.0,
         "by_pool": {"eu-central-1": {"cost_usd": 10.0, "since": wk},
                     "route:test": {"cost_usd": 30.0, "since": wk, "budget_usd": 1000}}}
    res = rs.pool_totals({"peer": [{"week": w}]}, wk, me="me",
                         live={"pool": "us-east-1", "cost_usd": 5.0, "since": wk, "estimated": True,
                               "by_pool": {"route:test": {"cost_usd": 20.0, "since": wk, "budget_usd": 1000}}},
                         budget=2000.0, now=wk + 86400)
    assert res["pools"]["route:test"]["cost_usd"] == 50.0 and res["pools"]["route:test"]["budget_usd"] == 1000
    assert res["pools"]["route:test"]["envs"] == {"peer": 30.0, "me": 20.0}
    assert res["pools"]["eu-central-1"]["budget_usd"] == 2000.0


def test_pool_label_出口池原样():
    assert rs.pool_label("route:01a1f946") == "route:01a1f946"
    assert rs.pool_label("eu-central-1") == "EU"


def test_台账坏行写进原因_读得懂的照样分池(env):
    ts = env["ts"]
    _write(env["proj"], "routed", _rec("a"))
    _ledger(env["ledger"], (ts - 10, "routed", "route:test"))
    with env["ledger"].open("a", encoding="utf-8") as f:
        f.write('{"ts": 1, "session_id": "cut\n')
    est = sm.estimate_week_usage(None)
    assert est["route_pools"]["route:test"]["cost_usd"] > 0
    assert "1行" in est["route_why"], "坏行涉及的会话按账号池算，要说出来"
    got = sm.week_pace(snapshot=_snap(est_route_pools=est["route_pools"], est_route_why=est["route_why"]),
                       peers=lambda w, live: (None, ""))
    assert "route:test" in got["route_pools"] and "1行" in got["route_why"]


def test_实报分支也给出口池读数(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    snap = _snap(estimated=False, est_route_pools={"route:test": {"cost_usd": 50.0, "since": 0}})
    got = sm.week_pace(snapshot=snap, peers=lambda w, live: (None, ""))
    assert got["route_pools"]["route:test"]["cost_usd"] == 50.0 and got["route_pools"]["route:test"]["budget_usd"] == 1000


def test_分池前后口径指纹不同_对端不把两种行取最大值(env, monkeypatch):
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    before = sm.week_pace(snapshot=_snap(), local=True)["basis"]
    after = sm.week_pace(snapshot=_snap(est_route_pools={}), local=True)["basis"]
    unknown = sm.week_pace(snapshot=_snap(est_route_why="会话计费池台账读不了"), local=True)["basis"]
    assert after != before and unknown == before, "分池后账号池不含出口池会话，与分池前的行不能同口径"
    rows = [{"week": {"estimated": True, "cost_usd": c, "week_start": 0.0, "pool": "eu-central-1", "basis": b}}
            for c, b in ((300.0, before), (120.0, after))]
    live = {"pool": "eu-central-1", "cost_usd": 0.0, "since": 0.0, "estimated": True}
    assert rs.pool_totals({"peer": rows}, 0.0, me="me", live=live, budget=2000.0, now=86400)["pools"][
        "eu-central-1"]["envs"]["peer"] == 120.0, "分池后的新行不与分池前的高值取最大"


@pytest.mark.parametrize("local", [False, True])
def test_账号上限未知仍保留分池花费与独立出口预算(env, monkeypatch, local):
    wk = 1_000_000.0
    monkeypatch.setattr(sm, "week_window", lambda: (wk, "UTC"))
    monkeypatch.setattr(sm, "_billing_call", lambda prov, name, *a: None)
    snap = _snap(week_pct=None, budget_usd=None,
                 est_route_pools={"route:test": {"cost_usd": 950.0, "since": wk}})
    billing = {"pools": {"route:test": {"cost_usd": 950.0, "budget_usd": 1000.0}}, "missing": []}
    got = sm.week_pace(now=wk + 86400, snapshot=snap, local=local,
                       peers=lambda w, live: ({"billing": billing}, ""))
    assert got["pace"] is None and got["week_pct"] is None
    assert got["why"] == "没有周额度"
    assert got["week_start"] == wk and got["week_cost_usd"] == 200.0
    if local:
        assert got["by_pool"]["route:test"]["cost_usd"] == 950.0
        assert got["by_pool"]["route:test"]["budget_usd"] == 1000.0
    else:
        assert got["route_pools"]["route:test"]["pct"] == 95.0
        assert got["billing"] == billing
