"""模型路由按天平滑选池的读数：`system_metrics.py --pool-day` 给 `tools/model_route.py` 的今日分池花费。

分池规则只有 `pool_of` 一处（周估算与今日读数共用）；显式账号池行（台账里 `pool_id` 为null、前面没有出口池行）记账号池，
不落入未归属 `?`。隔离同 test_route_pools.py：`CUTLET_MODEL_ROUTE` 指到 tmp，`_USAGE_CACHE` 进 tmp。
"""
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import pytest

import session_state as st
import system_metrics as sm

MR = sm.model_route()
pytestmark = pytest.mark.skipif(MR is None, reason="不在hub里，找不到 tools/model_route.py")

DAY = 86400.0


def _iso(ts):
    return datetime.fromtimestamp(ts, tz=__import__("datetime").timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _rec(rid, ts, tokens=1_000_000):
    return {"timestamp": _iso(ts), "requestId": rid,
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
    base = datetime(2026, 11, 2, 0, 0, 0, tzinfo=__import__("datetime").timezone.utc).timestamp()   # 周窗起点
    monkeypatch.setattr(sm, "week_window", lambda: (base, ""))
    route_dir = tmp_path / "route"
    route_dir.mkdir()
    policy = route_dir / "routes.json"
    policy.write_text(json.dumps({"routes": [
        {"id": "lines", "scope": "container", "pool_id": "route:test", "weekly_budget_usd": 1000,
         "slots": 2, "port": 9, "pid_file": "relay.pid", "base_url": "http://127.0.0.1:9"}]}), encoding="utf-8")
    monkeypatch.setenv("CUTLET_MODEL_ROUTE", str(policy))
    return {"proj": proj, "ledger": route_dir / "sessions.jsonl", "base": base}


def _write(proj, name, *recs):
    (proj / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs), encoding="utf-8")


def _ledger(path, *rows):
    path.write_text("".join(json.dumps({"ts": t, "session_id": s, "route_id": "lines" if p else None,
                                        "pool_id": p}) + "\n" for t, s, p in rows), encoding="utf-8")


def _of(rec, rows, starts=(), rids=None):
    ledger = {"rows": rows, "bad": 0, "pool_at": MR.pool_at}
    return sm.pool_of(rec, rids or {}, rows, ledger, list(starts))


def test_显式账号池行记账号池_不落入未归属():
    rec = {"session": "s", "ts": 150.0, "request_id": "r"}
    starts = [(100.0, "route:test", None)]   # relay在100秒起记录，容器级路由管全部会话
    assert _of(rec, {}, starts) == "?", "没登记的会话在relay启动后判不了走没走出口"
    assert _of(rec, {"s": [(120.0, None)]}, starts) == "", "显式账号池行：它走的就是账号池"
    assert _of(rec, {"s": [(160.0, None)]}, starts) == "?", "行在这笔之后才登记，这笔照旧判不了"
    assert _of(rec, {"s": [(120.0, "route:test")]}, starts) == "route:test"
    assert _of(rec, {"s": [(110.0, "route:test"), (120.0, None)]}, starts) == "", "回到账号池之后也是账号池"
    assert _of(rec, {}, starts, rids={"r": "route:test"}) == "route:test", "relay日志对上requestId优先"
    assert _of(rec, {}, []) == ""


def test_周估算里显式账号池会话留在账号池_不进未归属(env):
    base = env["base"]
    _write(env["proj"], "acct", _rec("a", base + 100))
    _ledger(env["ledger"], (base + 50, "acct", None))
    est = sm.estimate_week_usage(None)
    assert est["cost_usd"] > 0
    assert est["route_pools"] == {}, "账号池会话不进任何出口池"


def test_days_left_周窗起点那天是7_周日是1(env):
    base = env["base"]
    assert [sm.days_left_of(base + i * DAY + 5) for i in range(7)] == [7, 6, 5, 4, 3, 2, 1]
    assert sm.days_left_of(base - 9) == 7 and sm.days_left_of(base + 9 * DAY) == 1


def test_day_start_按周窗起点每24小时对齐(env):
    base = env["base"]
    assert sm.day_start_of(base) == base
    assert sm.day_start_of(base + DAY - 1) == base
    assert sm.day_start_of(base + DAY) == base + DAY
    assert sm.day_start_of(base + 3.5 * DAY) == base + 3 * DAY
    assert sm.day_start_of(base - 5) == base, "时钟回拨到周窗之前不出负天数"


def test_day_pools_只算今日_按台账分池_未归属并进账号池(env):
    base = env["base"]
    t = base + 2 * DAY + 3600
    _write(env["proj"], "yesterday", _rec("y", base + 2 * DAY - 10))
    _write(env["proj"], "routed", _rec("r1", t), _rec("r2", t + 60))
    _write(env["proj"], "acct", _rec("a1", t + 5))
    _write(env["proj"], "plain", _rec("p1", t + 9))
    _ledger(env["ledger"], (t - 100, "routed", "route:test"), (t - 100, "acct", None))
    one = sm.day_pools(t + 100)["usd"]["account"] / 2
    day = sm.day_pools(t + 100)
    assert day["day_start"] == round(base + 2 * DAY)
    assert day["usd"]["route:test"] == pytest.approx(2 * one, abs=0.02)
    assert day["usd"]["account"] == pytest.approx(2 * one, abs=0.02), "显式账号池一笔加没登记的一笔；昨天那笔不算"


def test_day_pools_无记录时账号池为0_不是缺项(env):
    day = sm.day_pools(env["base"] + 10)
    assert day["usd"] == {"account": 0.0}


def test_day_pools_同一requestId只算一次(env):
    base = env["base"]
    t = base + 100
    _write(env["proj"], "one", _rec("same", t))
    _write(env["proj"], "two", _rec("same", t))   # 嫁接副本：同一笔出现在两个会话文件里
    single = sm.day_pools(t + 5)["usd"]["account"]
    _write(env["proj"], "two", _rec("other", t + 1))
    assert sm.day_pools(t + 5)["usd"]["account"] == pytest.approx(2 * single, abs=0.02)


def test_pool_day_形状_周占比取week_pace_缓存内同一天不重算(env, monkeypatch):
    base = env["base"]
    t = base + DAY + 600
    _write(env["proj"], "routed", _rec("r1", t - 100))
    _ledger(env["ledger"], (t - 200, "routed", "route:test"))
    calls = []

    def fake_pace(now=None, **kw):
        calls.append(now)
        return {"week_pct": 12.5, "budget_usd": 2000.0,
                "route_pools": {"route:test": {"pct": 40.0, "budget_usd": 1000}}}
    monkeypatch.setattr(sm, "week_pace", fake_pace)
    out = sm.pool_day(t)
    assert out["day_start"] == round(base + DAY) and out["days_left"] == 6
    assert out["pools"]["account"] == {"day_usd": 0.0, "week_pct": 12.5, "budget_usd": 2000.0}
    assert out["pools"]["route:test"]["week_pct"] == 40.0 and out["pools"]["route:test"]["budget_usd"] == 1000
    assert out["pools"]["route:test"]["day_usd"] > 0
    assert sm.pool_day(t + 30) == out and len(calls) == 1, "TTL内读缓存"
    assert sm.pool_day(t + sm.POOL_DAY_TTL + 1)["at"] > out["at"] and len(calls) == 2
    assert sm.pool_day(t + DAY)["day_start"] == round(base + 2 * DAY), "跨天缓存作废"


@pytest.mark.parametrize("source", ["request-id", "ledger"])
def test_standby_requests_are_attributed_to_each_pool_in_pool_day(env, monkeypatch, source):
    root, t = env["ledger"].parent, env["base"] + DAY + 600
    policy = root / "routes.json"
    doc = json.loads(policy.read_text())
    primary = doc["routes"][0]
    backups = [dict(primary, id=f"backup-{n}", scope="standby", pool_id=f"route:backup-{n}",
                    weekly_budget_usd=200 * n, relay_config=f"relay-{n}.json") for n in (1, 2)]
    doc.update(routes=[primary, *backups], balance={"overflow": [r["id"] for r in backups]})
    policy.write_text(json.dumps(doc))
    for n, route in enumerate(backups, 1):
        (root / route["relay_config"]).write_text(json.dumps({"log": f"requests-{n}.jsonl"}))
        log = [{"event": "started", "at": t - 300}]
        if source == "request-id":
            log.append({"at": t - 100, "request-id": f"request-{n}"})
        (root / f"requests-{n}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in log))
        _write(env["proj"], f"session-{n}", _rec(f"request-{n}", t - 100, tokens=n * 1_000_000))
        if source == "ledger":
            MR.record(f"session-{n}", route, now=t - 200)
    # 没登记、relay日志也没有的会话：standby不按会话集合捕获别的会话，记账号池，不落未归属
    _write(env["proj"], "session-unregistered", _rec("missing", t - 100, tokens=3_000_000))
    est = sm.estimate_week_usage(None)
    assert est["tokens"] == 3_000_000 and est["unattributed"]["cost_usd"] == 0, "备选池请求不落账号池或未归属"
    assert set(est["route_pools"]) == {r["pool_id"] for r in backups}
    snap = {"week_pct": 99, "week_cost_usd": 1980, "budget_usd": 2000, "pool": "eu-central-1",
            "estimated": True, "est_route_pools": est["route_pools"]}
    monkeypatch.setattr(sm, "_billing_call", lambda *a: None)
    pace = sm.week_pace(now=t, snapshot=snap, peers=lambda *a: (None, ""))
    monkeypatch.setattr(sm, "week_pace", lambda **kw: pace)
    out = sm.pool_day(t)
    assert out["pools"]["account"]["day_usd"] > 0, "未登记会话仍多报账号池"
    for n, route in enumerate(backups, 1):
        got = out["pools"][route["pool_id"]]
        assert got["day_usd"] == est["route_pools"][route["pool_id"]]["cost_usd"] > 0
        assert got["budget_usd"] == 200 * n and got["week_pct"] is not None


def test_pool_day_周窗刚切换时周占比记None_不拿上周末的旧数判满(env, monkeypatch):
    base = env["base"]
    stale = {"week_pct": 97.0, "budget_usd": 2000.0,
             "route_pools": {"route:test": {"pct": 99.0, "budget_usd": 1000}}}
    monkeypatch.setattr(sm, "week_pace", lambda now=None, **kw: dict(stale))
    out = sm.pool_day(base + 30)
    assert out["pools"]["account"]["week_pct"] is None and out["pools"]["route:test"]["week_pct"] is None
    assert "周窗刚切换" in out["why"]
    assert out["pools"]["account"]["day_usd"] == 0.0, "今日花费照常给"
    later = sm.pool_day(base + sm.WEEK_ROLL_STALE_SECONDS + 1)
    assert later["pools"]["account"]["week_pct"] == 97.0 and "why" not in later


def test_pool_day_出口池读数缺项时只给账号池_写明原因(env, monkeypatch):
    monkeypatch.setattr(sm, "week_pace", lambda now=None, **kw: {"week_pct": 1.0, "budget_usd": 2000.0,
                                                                  "route_why": "台账读不了"})
    out = sm.pool_day(env["base"] + 10)
    assert set(out["pools"]) == {"account"} and out["why"] == "台账读不了", "缺项交给调用方按读数不可用处理，不当0"


def test_cli_pool_day出错时也给一行可解析的JSON(env, monkeypatch, tmp_path):
    script = Path(sm.__file__)
    r = subprocess.run([sys.executable, str(script), "--pool-day"], capture_output=True, text=True,
                       env={"HOME": str(tmp_path), "CLAUDE_CONFIG_DIR": str(tmp_path / ".claude"),
                            "CUTLET_MODEL_ROUTE": "", "PATH": "/usr/bin:/bin"}, timeout=120)
    assert r.returncode == 0
    d = json.loads(r.stdout.strip().splitlines()[-1])
    assert isinstance(d.get("pools"), dict)
