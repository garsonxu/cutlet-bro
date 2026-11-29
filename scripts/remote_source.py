"""远端线：spawn-session的外派占位记录 → 中立会话事实；各对端环境文件里的本周花费。

只用标准库、只读本机：占位记录在 `HANDOFF_STATE_DIR`，对端环境文件在工作数据目录的 `refs/remotes/origin/orch-bus`
（fetch由领单服务与编排会话的等待做，这里不联网）。回报落回、占位改结束状态由 spawn-session 的 `peer-tick` 做，
这里只读。没配 `CC_AUTO_HANDOFF_PEERS` / `CC_AUTO_HANDOFF_ACCEPT_PEERS`、没有占位时什么都不返回。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

from ona_env_policy import expires_at

BUS_REF = "refs/remotes/origin/orch-bus"
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
WEEK_SKEW_SEC = 3600   # 两台的周起点差不过一小时算同一周（各自按 CUTLET_WEEK_TZ 算）
# 按周控速的已过时间下限（半天）：刚过周界或刚换池时，花几美元不会算出好几倍。本文件是它的唯一定义处：
# `system_metrics.week_pace` 与宿主仓库 `spawn-session.py` 按池算进度（`pool_totals`）都从这里取。
PACE_MIN_SEC = 12 * 3600


def _state_dir(state_dir=None) -> Path:
    if state_dir is not None:
        return Path(state_dir)
    import session_state as ss
    return Path(os.environ.get("CUTLET_REMOTE_STATE_DIR") or ss.HANDOFF_STATE_DIR)


def is_placeholder(rec) -> bool:
    """外派占位的判据（记录里有 `offer`），`remote_facts` 与 `placeholder_keys` 共用这一处。"""
    return isinstance(rec, dict) and isinstance(rec.get("offer"), dict)


def placeholder_keys(prefix: str, state_dir=None) -> set:
    """键以 `prefix` 开头的外派占位，不按时间窗：`session_state.resolve_session_id` 拿它让 `--done` / `--pin` 认远端线。
    `prefix` 由调用方校验成会话ID的字符集，不当glob用。"""
    out = set()
    try:
        paths = list(_state_dir(state_dir).glob(prefix + "*.json"))
    except OSError:
        return out
    for path in paths:
        try:
            rec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if is_placeholder(rec):
            out.add(path.stem)
    return out


def remote_facts(state_dir=None, now=None, window_min=1440) -> list[dict]:
    """扫外派占位（记录里有 `offer`）：行的 `id` 终身等于占位键（`attach_reports` 按 `<键>.json` 找记录、
    `session_board --done` 按它记已读），对端会话ID只作属性。对端在跑（`status: remote`）记running。"""
    sd = _state_dir(state_dir)
    now = time.time() if now is None else now
    try:
        paths = sorted(sd.glob("*.json"))
    except OSError:
        return []
    out = []
    for path in paths:
        try:
            rec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not is_placeholder(rec):
            continue
        try:
            mtime = path.stat().st_mtime
        except OSError:
            mtime = 0.0
        last = max(x for x in (rec.get("peer_seen"), rec.get("ended"), rec.get("started"), mtime)
                   if isinstance(x, (int, float)))
        if window_min > 0 and now - last > window_min * 60:
            continue
        running = rec.get("status") == "remote"
        off = rec["offer"]
        out.append(dict(id=path.stem, name=rec.get("title") or "", running=running, pending="", last_active=last,
                        last_role="tool" if running else "assistant", first_message=rec.get("opening") or "",
                        started=rec.get("started"), cwd=rec.get("cwd") or "", cancelled=False,
                        cost_usd=rec.get("peer_cost_usd"), peer_env=rec.get("peer_env") or off.get("to") or "",
                        peer_session=rec.get("peer_tail") or rec.get("peer_session") or "",
                        attempt=off.get("attempt") or 1, status=rec.get("status") or ""))
    return out


def remote_infos(now=None, idle_min=30, window_min=1440) -> list:
    """并进 `session_state` 的会话行（在去重与 `attach_reports` 之前）；状态交给中立会话事实判。"""
    from session_source import info_from_facts
    now = time.time() if now is None else now
    rows = []
    for fact in remote_facts(now=now, window_min=window_min):
        row = info_from_facts(fact, now, idle_min)
        row.source = "remote"
        row.cost_usd = fact["cost_usd"]
        # 「在哪」一列写「远端@<环境前8位>·a<attempt>」（与 spawn-session.py status 同写法），悬停给对端会话ID
        row.peer = {"env": fact["peer_env"], "session": fact["peer_session"], "attempt": fact["attempt"]}
        rows.append(row)
    return rows


# —— 环境文件 ——

def peer_ids(environ=None) -> list:
    """两个白名单里的环境ID（去重、小写）；形状不对的跳过。"""
    env = os.environ if environ is None else environ
    raw = f"{env.get('CC_AUTO_HANDOFF_PEERS', '')} {env.get('CC_AUTO_HANDOFF_ACCEPT_PEERS', '')}".lower()
    return list(dict.fromkeys(x for x in re.split(r"[\s,]+", raw) if UUID_RE.fullmatch(x)))


def latest_env(repo: str, env: str) -> dict | None:
    """对端环境文件的最后一行快照（本机已fetch的 `origin/orch-bus`）；没有或读不了返回None。"""
    try:
        r = subprocess.run(["git", "-C", repo, "show", f"{BUS_REF}:envs/{env}.jsonl"], capture_output=True,
                           text=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    for line in reversed((r.stdout or "").splitlines() if r.returncode == 0 else []):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            return row
    return None


def env_rows(repo: str, env: str) -> list:
    """对端环境文件的全部行（本机已fetch的 `origin/orch-bus`，旧行在前）；没有或读不了返回空列表。"""
    try:
        r = subprocess.run(["git", "-C", repo, "show", f"{BUS_REF}:envs/{env}.jsonl"], capture_output=True,
                           text=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return []
    out = []
    for line in (r.stdout or "").splitlines() if r.returncode == 0 else []:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            out.append(row)
    return out


# 本人账号的周额度池。账号池的原始标识是网关ALB的区名（`宿主账单插件.pool_id()`），
# 2026-11-20起US与EU两区合用每周一份额度（「现在eu和us的预算合并了，就是每周一共两千」，记忆
# 内部备忘）；此前 `us-east-1` 与 `us-west-2` 本来就是同一本账。
ACCOUNT_POOL = "account"


def budget_pool(pool):
    """原始池名 → 共用同一份周额度的池，「哪些池合用额度」只在这里定义。
    空、None、`?` 原样（未知不归池，调用方照旧走不分池合计）；带命名空间的出口池（`route:<出口>`，额度在路由
    策略里）原样；其余都是账号池的区名，归到 `ACCOUNT_POOL`。不枚举区名：区由平台给，枚举会漏掉长尾区。"""
    if not isinstance(pool, str) or not pool or pool == "?" or ":" in pool:
        return pool
    return ACCOUNT_POOL


def pool_label(pool) -> str:
    """计费池短名：账号池写「账号」；区名第一段大写（`eu-central-1` → `EU`，显示所在区时用），不写死三个区；
    带命名空间的出口池原样；认不出写 `?`。"""
    if not isinstance(pool, str) or not pool or pool == "?":
        return "?"
    if pool == ACCOUNT_POOL:
        return "账号"
    return pool if ":" in pool else pool.split("-", 1)[0].upper()


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _pool_of(week: dict):
    """一行写的计费池，过 `budget_pool` 归一（老版本对端写的是区名）；没写为None。"""
    p = week.get("pool")
    return budget_pool(p) if isinstance(p, str) and p else None


def _week_rows(rows: list, week_start: float, billing: bool = False) -> list:
    """一台环境文件里参与本周合计的 `week` 块：本周的估算行；只留与最新一行同口径
    （`basis` 相同，老行没写 `basis` 算同一种）的；这台只要有一行写了认得出的池，就丢掉没写池的行。
    `billing=True`（只有计费视图传）时规则3不丢带 `billing_by_pool` 的行：那是新版本在认不出账号池时写的，不是
    升级前的老行，`_bill_pools` 读得出它的池。派线的 `pool_totals` 不传，读数不变。"""
    ok = []
    for r in rows:
        w = r.get("week") if isinstance(r, dict) else None
        if (isinstance(w, dict) and w.get("estimated") and _num(w.get("cost_usd")) is not None
                and _num(w.get("week_start")) is not None and abs(w["week_start"] - week_start) <= WEEK_SKEW_SEC):
            ok.append(w)
    if not ok:
        return []
    basis = ok[-1].get("basis")
    if basis is not None:
        ok = [w for w in ok if w.get("basis") in (None, basis)]
    if any(_pool_of(w) for w in ok):
        ok = [w for w in ok if _pool_of(w) or (billing and _has_bill_pools(w))]
    return ok


def _has_bill_pools(w: dict) -> bool:
    """这行的 `billing_by_pool` 能拆出至少一个池（判法与 `_bill_pools` 一致）。"""
    bp = w.get("billing_by_pool")
    return isinstance(bp, dict) and any(isinstance(p, str) and p and isinstance(v, dict) and _num(v.get("cost_usd"))
                                        is not None for p, v in bp.items())


def _row_pools(w: dict) -> dict:
    """一行 → `{池或None: (美元, since)}`：有 `by_pool` 用它（池名过 `budget_pool`，归到同一池的相加），没有就是
    `{pool: cost_usd}`。"""
    bp = w.get("by_pool")
    if isinstance(bp, dict):
        out = {}
        for p, v in bp.items():
            if isinstance(p, str) and p and isinstance(v, dict) and _num(v.get("cost_usd")) is not None:
                _add(out, budget_pool(p), float(v["cost_usd"]), _num(v.get("since")))
        if out:
            return out
    return {_pool_of(w): (float(w["cost_usd"]), _num(w.get("since")))}


def _bill_pools(w: dict) -> dict:
    """计费视图用的一行拆分：行里有 `billing_by_pool`（本机认不出账号池时 `week_pace(local=True)`
    写的，`?` 是认不出的账号那一支）先用它，没有同 `_row_pools`。键 `"?"`（对端自己认不出账号池）与 `None`（快照没写池，
    老版本）都不并进别的池、进未归属，但原因不同，`_billing_view` 据键分开写。"""
    bp = w.get("billing_by_pool")
    if isinstance(bp, dict):
        out = {}
        for p, v in bp.items():
            if isinstance(p, str) and p and isinstance(v, dict) and _num(v.get("cost_usd")) is not None:
                _add(out, budget_pool(p), float(v["cost_usd"]), _num(v.get("since")))
        if out:
            return out
    return _row_pools(w)


def _add(acc: dict, pool, usd: float, since) -> None:
    """同一行里归到同一池的几项相加、`since` 取最早；跨行取大是 `_merge`。"""
    old = acc.get(pool)
    s = [x for x in ((old[1] if old else None), since) if x is not None]
    acc[pool] = ((old[0] if old else 0.0) + usd, min(s) if s else None)


def _side_pools(bp) -> dict:
    """`by_pool` → `{池: (美元, since, 额度或None)}`，只留池名与花费合法的项。
    池名过 `budget_pool`，归到同一池的相加（同 `_row_pools`）、额度取第一个写了的。"""
    out = {}
    for p, v in (bp.items() if isinstance(bp, dict) else ()):
        if isinstance(p, str) and p and isinstance(v, dict) and _num(v.get("cost_usd")) is not None:
            k, old = budget_pool(p), out.get(budget_pool(p))
            s = [x for x in ((old[1] if old else None), _num(v.get("since"))) if x is not None]
            out[k] = ((old[0] if old else 0.0) + float(v["cost_usd"]), min(s) if s else None,
                      (old[2] if old and old[2] else None) or _num(v.get("budget_usd")))
    return out


def _merge(acc: dict, pool, usd: float, since) -> None:
    """同一台同一池取最大值（规则4）、`since` 取最早。"""
    old = acc.get(pool)
    if old is None:
        acc[pool] = (usd, since)
        return
    s = [x for x in (old[1], since) if x is not None]
    acc[pool] = (max(old[0], usd), min(s) if s else None)


def _env_reason(rows: list, week_start: float, env: str) -> str:
    """这台一行都没进合计时的原因（看最后一行）。"""
    week = (rows[-1] if rows else {}).get("week")
    if not isinstance(week, dict) or _num(week.get("cost_usd")) is None:
        return f"{env[:8]}没有本周花费"
    if not week.get("estimated"):
        return f"{env[:8]}是账单口径"
    return f"{env[:8]}的快照不是本周的"


def pool_totals(rows_by_env: dict, week_start: float, me: str = "", live=None, budget=None, now=None,
                min_sec: float = PACE_MIN_SEC, billing: bool = False, billing_budget=None) -> dict:
    """按计费池合计本周花费，是按池合计的唯一实现：鸡排哥 `week_pace`、`env_board` 与宿主仓库
    `spawn-session.py` 都调它。`rows_by_env` 是 `{环境ID: 它环境文件的全部行}`（含本机自己的，`me`）；
    `live` 是本机此刻的读数 `{pool, cost_usd, since}`（`usage_snapshot()`，没有就None：本机当前池只用总线上的
    本机快照），可带 `by_pool`（本机此刻在出口池的花费，与当前池一样跟总线上的本机快照取大）；`budget` 是本机
    配置的周额度（对端没写本池额度时用它）。各池额度取各行主池写的 `budget_usd`，没有再取 `by_pool` 里该池写的。

    每台的取数：本周、估算口径、与最新一行同口径的行（`_week_rows`），每池取最大值；本机当前池再与 `live` 取大。
    没写池的老行并进本机池，记在该池 `unknown_usd`（多报方向）。本机认不出池（`live` 与本机快照都没有池）时
    退回不分池相加，只出一个 `"?"` 池。

    → `{pool: 本机池或None, pools: {池: {cost_usd, budget_usd, pct, pace, since, unknown_usd, peer_usd, envs}},
    why: [没算进去的原因]}`。`pace` 只在给了 `now` 时算：已花比例 ÷ 从 `since` 到下周一已过的比例
    （已过时间至少 `min_sec`）。"""
    me = (me or "").lower()
    per, why, budgets, side = {}, [], {}, {}
    for env, rows in rows_by_env.items():
        acc = {}
        kept = _week_rows(rows or [], week_start)
        for w in kept:
            for p, (usd, since) in _row_pools(w).items():
                _merge(acc, p, usd, since)
            if _pool_of(w) and _num(w.get("budget_usd")):
                budgets[_pool_of(w)] = float(w["budget_usd"])
            for p, (_, _, b) in _side_pools(w.get("by_pool")).items():
                if b:
                    side.setdefault(p, float(b))
        if not kept and env != me:
            why.append(_env_reason(rows or [], week_start, env))
        per[env] = acc
    mine = _pool_of(live) if isinstance(live, dict) else None
    if mine is None and not live:
        own = _week_rows(rows_by_env.get(me) or [], week_start)
        mine = _pool_of(own[-1]) if own else None
    if isinstance(live, dict) and _num(live.get("cost_usd")) is not None:
        _merge(per.setdefault(me, {}), mine, float(live["cost_usd"]), _num(live.get("since")))
    for p, (usd, since, b) in _side_pools((live or {}).get("by_pool") if isinstance(live, dict) else None).items():
        _merge(per.setdefault(me, {}), p, usd, since)
        if b:
            side.setdefault(p, float(b))
    for p, b in side.items():
        budgets.setdefault(p, b)
    if mine is None:
        flat = {e: max(v[0] for v in acc.values()) for e, acc in per.items() if acc}
        if any(e != me for e in flat):
            why.append("本机认不出计费池，按不分池合计（可能多算）")
        sinces = [s for acc in per.values() for _, s in acc.values() if s is not None]
        buckets = {"?": {"envs": flat, "unknown": {}, "since": sinces}}
    else:
        buckets = {}
        for env, acc in per.items():
            for p, (usd, since) in acc.items():
                b = buckets.setdefault(p or mine, {"envs": {}, "unknown": {}, "since": []})
                if p is None:
                    b["unknown"][env] = b["unknown"].get(env, 0.0) + usd
                    if env != me:
                        why.append(f"{env[:8]}没写计费池，按同池算（可能多算）")
                b["envs"][env] = b["envs"].get(env, 0.0) + usd
                if since is not None:
                    b["since"].append(since)
    pools = _finish(buckets, lambda p: budget if p in (mine, "?") and _num(budget) else budgets.get(p, budget),
                    me, week_start, now, min_sec)
    out = {"pool": mine, "pools": pools, "why": why}
    if billing:   # 只有 `week_pace` 要；宿主仓库派线不传，返回值与改前逐字节相同
        try:
            out["billing"] = _billing_view(rows_by_env, me, live, billing_budget if _num(billing_budget) else budget,
                                            budgets, week_start, now, min_sec)
        except Exception as e:  # noqa: BLE001 —— 计费视图出错不连累 `pools`，界面退回现状
            out["billing"] = {"error": f"{type(e).__name__}: {e}"}
    return out


def _finish(buckets: dict, budget_of, me: str, week_start: float, now, min_sec: float) -> dict:
    """桶 → 各池读数（金额只在池内逐台相加）；`pool_totals` 的 `pools` 与计费视图 `billing.pools` 共用。"""
    end = week_start + 7 * 86400
    pools = {}
    for p, b in buckets.items():
        cost = round(sum(b["envs"].values()), 2)
        bud = budget_of(p)
        bud = float(bud) if _num(bud) else None
        since = max([week_start] + ([min(b["since"])] if b["since"] else []))
        pct = round(cost / bud * 100, 1) if bud else None
        pace = None
        if pct is not None and now is not None and end > since:
            frac = min(1.0, max(min_sec, now - since) / (end - since))
            pace = round(pct / 100 / frac, 3)
        pools[p] = {"cost_usd": cost, "budget_usd": bud, "pct": pct, "pace": pace, "since": round(since),
                    "unknown_usd": round(sum(b["unknown"].values()), 2),
                    "peer_usd": round(sum(v for e, v in b["envs"].items() if e != me), 2),
                    "envs": {e: round(v, 2) for e, v in b["envs"].items()}}
    return pools


def _billing_view(rows_by_env: dict, me: str, live, budget, budgets: dict, week_start: float,
             now, min_sec: float) -> dict:
    """计费视图：`{pools: {池: …同 pools 一项}, unattributed: {cost_usd, envs, why},
    unregistered: {cost_usd, envs, why},
    missing: [{env, why, ts}]}`。

    与 `pools` 同一批行，规矩不同：没有不分池合计；没写池的钱（老版本对端、认不出账号池）进未归属，不并进本机池；
    尾行没写池但带 `billing_by_pool` 的不丢（`_week_rows(billing=True)`）。各台的 `unattributed`（台账没登记、判不了
    走没走出口的会话）是本人账号的钱，留在它的账号池里，另记进 `unregistered: {cost_usd, envs, why}` 供界面注明
    ；`unattributed` 只剩快照没写池与对端记「?」两类。本机给了此刻读数（`live`）
    就只用它、不读本机自己的总线行（`pools` 是两者取大）；账号那一支的池取 `live.pool`，没有再取
    `budget_pool(live.account_pool)`。出口池（名字带 `:`）额度只认写了的，不拿账号池的额度顶。没有本周快照的对端
    进 `missing`，界面写「未知」，不按0算。"""
    buckets, un, why, bill, row_un, missing = {}, {}, [], {}, {}, []
    reg, reg_why = {}, []
    budgets = dict(budgets)  # 计费视图的预算补充不回写派线结果
    for env, rows in rows_by_env.items():
        if env == me and isinstance(live, dict) and _num(live.get("cost_usd")) is not None:
            continue
        kept = _week_rows(rows or [], week_start, billing=True)
        acc = {}
        for w in kept:
            for p, (usd, since) in _bill_pools(w).items():
                _merge(acc, p, usd, since)
            for p, (_, _, b) in _side_pools(w.get("billing_by_pool") or w.get("by_pool")).items():
                if b:
                    budgets.setdefault(p, b)
            u = w.get("unattributed")
            if isinstance(u, dict) and _num(u.get("cost_usd")) and u["cost_usd"] > 0:
                old = row_un.get(env)
                row_un[env] = (max(old[0] if old else 0, float(u["cost_usd"])), u.get("why") or "")
        if not kept and env != me:
            last = (rows or [{}])[-1]
            missing.append({"env": env, "why": _env_reason(rows or [], week_start, env),
                            "ts": last.get("ts") if isinstance(last, dict) else None})
        bill[env] = acc

    def add(env, p, usd, since):
        b = buckets.setdefault(p, {"envs": {}, "unknown": {}, "since": []})
        b["envs"][env] = b["envs"].get(env, 0.0) + usd
        if since is not None:
            b["since"].append(since)

    def lost(env, usd, reason):
        if usd > 0:
            un[env] = un.get(env, 0.0) + usd
            why.append(reason)

    def place(env, pools, unatt, unknown_reason):
        """一台：账号那一支（不带 `:` 的池）照记，其中 `unattributed` 那份另记进未登记（钱仍在账号池）；没写池的整笔
        进未归属（已含它的 `unattributed`）。"""
        acct = next((p for p in pools if p and ":" not in p), None)
        for p, (usd, since) in pools.items():
            if p is None:
                lost(env, usd, unknown_reason)
                continue
            if p == acct and unatt:
                take = min(usd, unatt[0])
                if take > 0:
                    reg[env] = reg.get(env, 0.0) + take
                    reg_why.append(unatt[1])
            add(env, p, usd, since)
    have_live = isinstance(live, dict) and _num(live.get("cost_usd")) is not None
    for env, pools in bill.items():
        if env == me and have_live:
            continue
        u = row_un.get(env)
        pools = dict(pools)
        q = pools.pop("?", None)   # 对端快照记了「认不出账号池」：不是版本旧，单独写原因
        if q:
            lost(env, q[0], f"{env[:8] or '本机'}认不出自己的账号池（快照里账号那一支记为「?」）")
        place(env, pools, (u[0], u[1] or f"{env[:8]}有判不了走哪个出口的花费") if u else None,
              f"{env[:8] or '本机'}的快照没写计费池（版本旧）")
    acct = None
    if have_live:
        acct = _pool_of(live) or budget_pool(live.get("account_pool")) or None
        mine = {acct: (float(live["cost_usd"]), _num(live.get("since")))}
        mine.update({p: (usd, since) for p, (usd, since, _) in _side_pools(live.get("by_pool")).items()
                     if p.startswith("route:")})
        u = live.get("unattributed") if isinstance(live.get("unattributed"), dict) else {}
        place(me, mine, (float(u["cost_usd"]), u.get("why") or "本机有判不了走哪个出口的花费")
              if _num(u.get("cost_usd")) else None, "本机认不出账号池（网关地址不是区名、也没有池台账）")

    def budget_of(p):
        if p == acct and _num(budget):
            return budget
        return budgets.get(p) if ":" in p else budgets.get(p, budget)
    return {"pools": _finish(buckets, budget_of, me, week_start, now, min_sec),
            "unattributed": {"cost_usd": round(sum(un.values()), 2), "envs": {e: round(v, 2) for e, v in un.items()},
                             "why": list(dict.fromkeys(why))},
            "unregistered": {"cost_usd": round(sum(reg.values()), 2), "envs": {e: round(v, 2) for e, v in reg.items()},
                             "why": list(dict.fromkeys(reg_why))},
            "missing": missing}


def pool_week(week_start, live, repo=None, environ=None, me=None, extra=(), now=None, budget=None,
              min_sec: float = PACE_MIN_SEC, read=None, billing: bool = False, billing_budget=None) -> tuple:
    """读总线上白名单各台（∪ `extra`，如 `--on` 指定的目标）与本机的环境文件，按池合计 → `(pool_totals的结果或None,
    没算进去的原因)`。没配白名单返回 `(None, "")`；本机是账单口径（`live.estimated` 为假）一个都不加（`billing=True` 时仍出只含本机的计费视图，`pools` 为空）。
    `week_start` 为None时取各台最新一行里最新的周起点（宿主仓库 `spawn-session` 拿不到 `--pace` 时）。
    `read(repo, 环境ID)` 读一台的全部行，默认 `env_rows`（宿主仓库 `spawn-session` 传按它已fetch的提交读的那个）。"""
    env = os.environ if environ is None else environ
    me = (me if me is not None else env.get("CC_AUTO_HANDOFF_ENV_ID", "")).strip().lower()
    ids = [e for e in dict.fromkeys([*peer_ids(env), *(str(x).lower() for x in extra if x)]) if e != me]
    if not ids:
        return None, ""
    if isinstance(live, dict) and live.get("estimated") is False:
        why = "本机是账单口径，对端是目录价估算，口径不同不相加"
        if not billing or week_start is None:
            return None, why
        # 计费视图仍要给顶栏逐池画条：账号池取本机实报账单（本账号各环境的花费都在里面，不加对端估算），出口池取本机分出去
        # 的那份。不返回按池合计（`pools` 留空），派线与本池合计照旧一个都不加。
        view = pool_totals({}, week_start, me, live, budget, now, min_sec, billing=True,
                           billing_budget=billing_budget)["billing"]
        return {"pool": None, "pools": {}, "why": [why], "billing": view}, why
    repo = repo or env.get("CUTLET_BRO_WORK_ROOT") or ""
    if not repo:
        return None, "找不到工作数据目录（CUTLET_BRO_WORK_ROOT）"
    read = read or env_rows
    rows = {e: read(repo, e) for e in ([me] if me else []) + ids}
    if week_start is None:
        starts = [r[-1]["week"]["week_start"] for r in rows.values()
                  if r and isinstance(r[-1].get("week"), dict) and _num(r[-1]["week"].get("week_start"))]
        if now is not None:   # 停着的对端最后一行是上周的：早于此刻一周以上的周起点不可能是本周
            starts = [x for x in starts if x > now - 7 * 86400 - WEEK_SKEW_SEC]
        if not starts:
            return None, "各台都没有本周花费"
        week_start = max(starts)
    res = pool_totals(rows, week_start, me, live, budget, now, min_sec, billing=billing, billing_budget=billing_budget)
    return res, "；".join(dict.fromkeys(res["why"]))


# —— 看板的「各环境」一行——

ENV_STALE_FACTOR = 3        # 快照超过它自己 `every` 的这么多倍没更新算过期
ENV_EVERY_DEFAULT = 600     # 行里没写 `every` 时按10分钟算
_PEER_KEYS = ("CC_AUTO_HANDOFF_PEERS", "CC_AUTO_HANDOFF_ACCEPT_PEERS")


def _settings_env(path: Path) -> dict:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    env = doc.get("env") if isinstance(doc, dict) else None
    return {str(k): str(v) for k, v in env.items()} if isinstance(env, dict) else {}


def _hub_settings(environ, cwd) -> list:
    """可能是宿主仓库的 `.claude/settings.local.json`：从cwd（扩展宿主的cwd是工作区根）与工作数据目录的上一级各自往上，
    取第一份。工作数据目录自己那份 `.claude/` 不算：从它的上一级开始找。"""
    starts = [Path(cwd or os.getcwd())]
    wd = environ.get("CUTLET_BRO_WORK_ROOT") or ""
    if wd:
        starts.append(Path(wd).resolve().parent)
    out = []
    for d in starts:
        for cand in [d, *d.parents]:
            f = cand / ".claude" / "settings.local.json"
            if f.is_file():
                if f not in out:
                    out.append(f)
                break
    return out


def board_environ(environ=None, cwd=None, settings=None) -> dict:
    """扩展进程读不到Claude Code注入的env：进程环境与宿主仓库 `settings.local.json` 的env块合起来。两个白名单取并集，
    其余键进程环境优先。`settings` 给单测注入文件列表。"""
    env = dict(os.environ if environ is None else environ)
    files = _hub_settings(env, cwd) if settings is None else [Path(x) for x in settings]
    merged = {}
    for f in files:
        merged.update(_settings_env(f))
    out = {**merged, **env}
    for k in _PEER_KEYS:
        out[k] = " ".join(x for x in (merged.get(k, ""), env.get(k, "")) if x)
    return out


ENV_CAP_KEYS = ("MAX_LIVE", "MAX_TOTAL", "CODEX_MAX_LIVE")   # 环境文件 `caps` 里看板画线槽要的三项


def pool_provenance(value, *, reason="legacy_snapshot_no_provenance", observed_at=None) -> dict:
    """Copy only the public diagnostic fields; never infer a peer's provider or time."""
    import math
    fallback = {"provider": None, "source": None, "status": "unknown",
                "reason": reason, "observed_at": observed_at}
    if value is None:
        return fallback
    reasons = {"billing_provider_unavailable", "billing_source_missing", "billing_source_unsupported",
               "legacy_snapshot_no_provenance", "diagnostic_failed"}
    if isinstance(value, dict):
        provider, source = value.get("provider"), value.get("source")
        status, why, at = value.get("status"), value.get("reason"), value.get("observed_at")
        try:
            valid_at = at is None or (isinstance(at, (int, float)) and not isinstance(at, bool)
                                      and math.isfinite(at) and at >= 0)
        except OverflowError:  # JSON integers can exceed the float range used by isfinite.
            valid_at = False
        if (provider in (None, "billing") and source in (None, "ANTHROPIC_BASE_URL")
                and ((status == "known" and why is None and provider == "billing"
                      and source == "ANTHROPIC_BASE_URL") or (status == "unknown" and isinstance(why, str) and why in reasons))
                and valid_at):
            return {"provider": provider, "source": source, "status": status, "reason": why, "observed_at": at}
    return {**fallback, "reason": "diagnostic_failed"}


def env_cell(env_id: str, snap, now: float, me: bool) -> dict:
    """一格：`{env, self, ts, every, stale, cpu_pct, mem_pct, live_claude, live_codex, caps, codex, stop_eta,
    created_at, lockdown_at, expires_at, week_cost_usd, estimated, pool, budget_usd, models}`。没有快照时 `ts` 为None、算过期。显示线数取快照
    `running_lines`，老快照缺它时为None，不用派线闸的live_*代替。其余数照快照原样，
    仅`expires_at`复用本机到期政策计算，其余不在这里重算；`env_board` 算出按池合计后把 `week_cost_usd` 换成这台在本周池数据里的数。
    `pool` 是快照写的计费池（老版本没写为None）。`caps` 只留 ENV_CAP_KEYS 里是数的项（没有或老版本为 `{}`）；
    `codex` 是对端能不能接Codex线（没写为None）；`stop_eta` / `lockdown_at` 是预计闲置停机与锁定的时刻
    ；`models` 是快照里按模型拆的本周读数（`_models`），加起来是快照的 `week.cost_usd`。"""
    snap = snap if isinstance(snap, dict) else {}
    num = lambda v: v if isinstance(v, (int, float)) and not isinstance(v, bool) else None  # noqa: E731
    ts, every = num(snap.get("ts")), num(snap.get("every")) or ENV_EVERY_DEFAULT
    week = snap.get("week") if isinstance(snap.get("week"), dict) else {}
    caps = snap.get("caps") if isinstance(snap.get("caps"), dict) else {}
    running = snap.get("running_lines") if isinstance(snap.get("running_lines"), dict) else {}
    created, lockdown = num(snap.get("created_at")), num(snap.get("lockdown_at"))
    return {"env": env_id, "self": me, "ts": ts, "every": every,
            "stale": ts is None or now - ts > ENV_STALE_FACTOR * every,
            "cpu_pct": num(snap.get("cpu_pct")), "mem_pct": num(snap.get("mem_pct")),
            "live_claude": num(running.get("claude")), "live_codex": num(running.get("codex")),
            "caps": {k: caps[k] for k in ENV_CAP_KEYS if num(caps.get(k)) is not None},
            "codex": snap["codex"] if isinstance(snap.get("codex"), bool) else None,
            "stop_eta": num(snap.get("stop_eta")), "lockdown_at": lockdown,
            "created_at": created, "expires_at": expires_at(created, lockdown),
            "week_cost_usd": num(week.get("cost_usd")), "estimated": bool(week.get("estimated")),
            "pool": _pool_of(week), "budget_usd": num(week.get("budget_usd")), "models": _models(week),
            "pool_provenance": pool_provenance(week.get("pool_provenance")),
            "run": snap.get("run") if isinstance(snap.get("run"), dict) else {},
            "route": snap.get("model_route") if isinstance(snap.get("model_route"), dict) else None,
            "unattributed": week.get("unattributed") if isinstance(week.get("unattributed"), dict) else None}


def _models(week: dict) -> "dict | None":
    """快照 `week.models`（按模型拆的本周读数，0.63.2起）：只留金额是数的行，原样不重算；老版本没写或形状不对为None。"""
    m = week.get("models")
    if not isinstance(m, dict):
        return None
    out = {k: v for k, v in m.items() if isinstance(k, str) and isinstance(v, dict) and _num(v.get("cost_usd")) is not None}
    return out or None


def local_live(state_dir=None, root=None, processes=None) -> dict:
    """显示计数SSOT：有派线parent、此刻有_run或已核验CLI进程的唯一会话数，按引擎分开。

    标签页接管后原_run的记录可已done，CLI进程仍计入（等待输入也算进程存活）。编排各任与接力链、
    非派线、外派占位不计；无PID的starting不计。读取完整状态与认领事实，不受看板搜索/top裁剪影响。
    环境快照的running_lines与看板共用；旧live_claude/live_codex仍属派线闸，语义不变。
    目录不存在为0；状态或进程采集失败为None，不把未知充当0。传入processes时复用完整进程快照，
    包括成功空表与失败元数据；只有None才自行采样。单条注册表认不出只影响候选Claude派线。
    """
    try:
        import orch_store
        import session_state as ss
        from system_metrics import proc_map

        d = _state_dir(state_dir)
        try:
            paths = sorted(d.iterdir())
        except FileNotFoundError:
            return {"claude": 0, "codex": 0}
        records = {}
        for path in paths:
            if path.suffix != ".json":
                continue
            try:
                st = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                continue  # 本帧读取期间被正常清理
            if not isinstance(st, dict):
                raise ValueError("dispatch state is not an object")
            records[path.stem] = st
        guard = records.get("orch-guard", {})
        root = root or guard.get("root") or ss.work_root([])
        orch, former = "", {}
        if root:
            claims = orch_store.claims_path(root)
            try:
                claims.read_text(encoding="utf-8")  # 公共解析器把读取失败吞成空表，这里先区分不存在与读不了
            except FileNotFoundError:
                pass
            else:
                orch = ss.load_work_claims(str(claims))[0]
                former = ss.load_work_former(str(claims))

        # continue记录不是新的会话/接力边；链节点取原始派出记录，没有原始记录时用续跑记录补身份。
        grouped = {}
        for key, st in records.items():
            if st.get("parent"):
                sid = st.get("session") or re.sub(r"\.c\d+$", "", key)
                grouped.setdefault(sid, []).append((key, st))
        if not grouped:
            return {"claude": 0, "codex": 0}
        nodes = {}
        for sid, items in grouped.items():
            original = next((st for key, st in items if key == sid), items[0][1])
            parent = original.get("parent") or ""
            relay = original.get("kind") == "relay"
            nodes[sid] = SimpleNamespace(session_id=sid, chain_parent=parent if relay else "",
                                         branch_of="" if relay else parent,
                                         first_user_ts=original.get("started"), mtime=0.0)
        orch = orch or guard.get("orch") or ""
        for sid in [orch, *former]:
            if sid and sid not in nodes:
                nodes[sid] = SimpleNamespace(session_id=sid, chain_parent="", branch_of="", first_user_ts=None, mtime=0.0)
        chains = ss.orchestrator_chains(list(nodes.values()), orch, former)
        excluded = set(chains["orch_chain"]) | {sid for seg in chains["orch_former"] for sid in seg["chain"]}
        excluded.update(sid for sid in (guard.get("orch"), guard.get("holder")) if sid)
        candidates = []
        for sid, items in grouped.items():
            latest = max(items, key=lambda item: item[1].get("started") or 0)[1]
            if sid in excluded or latest.get("status") == "remote":
                continue
            engine = "codex" if latest.get("engine") == "codex" else "claude"
            candidates.append((sid, items, engine))
        claude = {sid for sid, _, engine in candidates if engine == "claude"}
        if claude:
            if processes is None:
                processes = proc_map(strict=True)
            if getattr(processes, "unavailable", False):
                raise OSError("session process sample unavailable")
            if claude.intersection(getattr(processes, "unreadable", {})):
                raise ValueError("candidate dispatch process cannot be verified")
        counts = {"claude": 0, "codex": 0}
        for sid, items, engine in candidates:
            cli = engine == "claude" and bool((processes.get(sid) or {}).get("pid"))
            wrapper = any(st.get("status") in orch_store.LIVE_STATUSES and st.get("pid")
                          and orch_store.run_alive(st["pid"], key) for key, st in items)
            if cli or wrapper:
                counts[engine] += 1
        return counts
    except Exception:  # noqa: BLE001 —— 数不出来时格子写「—」，这一行照画
        return {"claude": None, "codex": None}


def env_board(snapshot=None, me=None, environ=None, now=None, repo=None, cwd=None, settings=None, pace=None,
              state_dir=None, running_lines=None):
    """`--json-full` 的 `envs`：没配白名单为None（看板不画这一行）。配了时 `{me, cells, week}`：
    `cells` 本机一格在前、对端各一格，取各环境文件最后一行（本机已fetch的 `origin/orch-bus`，不联网）；
    本机那格的 `live_claude`/`live_codex` 换成此刻的显示数（`local_live`，与环境文件running_lines同源），
    传入running_lines时直接使用本帧已算好的结果，其余照快照；
    扩展画本机格时CPU与花费取看板此刻的读数（环境文件是给对端看的快照），只拿快照的 `ts` 写悬停；
    `week` 是 `system_metrics.week_pace` 用合并后的白名单算的本池合计（`week_cost_usd` 已含同池的 `peer_cost_usd`，
    `peer_why` 是没加进去的原因；`pools` 是各池的合计，`pool` 是本机池，宿主仓库 ）。格子的 `week_cost_usd`
    换成这台在它那个池里的本周数（`pools[池].envs`），上周的快照不再显示成本周的钱；这台没进任何池时为None。
    `me` 是本环境ID，空串时本机那格没有快照。"""
    env = board_environ(environ, cwd, settings)
    ids = peer_ids(env)
    if not ids:
        return None
    now = time.time() if now is None else now
    me = (me if me is not None else env.get("CC_AUTO_HANDOFF_ENV_ID", "")).strip().lower()
    repo = repo if repo is not None else env.get("CUTLET_BRO_WORK_ROOT") or ""
    snap_of = (lambda e: latest_env(repo, e)) if repo else (lambda e: None)
    cells = [env_cell(me, snap_of(me) if me else None, now, True)]
    live = running_lines if running_lines is not None else local_live(state_dir)
    cells[0].update(live_claude=live["claude"], live_codex=live["codex"])
    cells += [env_cell(e, snap_of(e), now, False) for e in ids if e != me]
    if pace is None:
        from system_metrics import week_pace as pace
    try:
        week = pace(snapshot=snapshot, peers=lambda ws, live: pool_week(ws, live, repo=repo, environ=env, me=me,
                                                                    billing=True, billing_budget=(snapshot or {}).get("budget_usd")))
    except Exception as e:  # noqa: BLE001 —— 合计算不出来时这一行照画，顶栏退回本机数
        week = {"pace": None, "why": f"算不出合计：{type(e).__name__}"}
    billing = week.get("billing") if isinstance(week, dict) else None
    display = isinstance(billing, dict) and not billing.get("error") and isinstance(billing.get("pools"), dict)
    pools = billing["pools"] if display else week.get("pools") if isinstance(week, dict) else None
    if display:
        # 出口环境与快照年龄只供界面；不进入pool_totals，也不改变派线读数。
        exits = {}
        try:
            from system_metrics import model_route
            mr = model_route()
            for route in mr.route_meta() or [] if mr is not None else []:
                if route.get("peer"):
                    exits[route["pool_id"]] = route["peer"]
                if route.get("scope") == "container":
                    cells[0]["route"] = {**(cells[0].get("route") or {}),
                                         "pool_id": route["pool_id"], "peer": route.get("peer")}
        except Exception:  # noqa: BLE001 —— 元数据读不了不影响金额
            pass
        for c in cells:
            route = c.get("route") or {}
            if route.get("pool_id") and route.get("peer"):
                exits.setdefault(route["pool_id"], route["peer"])
        for p, v in pools.items():
            v["exit_env"] = exits.get(p)
            v["stale"] = [{"env": c["env"], "ts": c["ts"]} for c in cells
                          if not c["self"] and c["stale"] and c["env"] in (v.get("envs") or {})]
    if isinstance(pools, dict) and (pools or display):
        for c in cells:
            mine = {p: v["envs"][c["env"]] for p, v in pools.items()
                    if isinstance(v, dict) and c["env"] in (v.get("envs") or {})}
            c["by_pool"] = mine
            if display:
                # 末列只显示当前计费池的数，本周其他池的金额在by_pool悬停；不造跨池总额。
                current = (c.get("route") or {}).get("pool_id") or c["pool"]
                c["week_cost_usd"] = mine.get(current)
                u = billing.get("unattributed") or {}
                c["unattributed"] = {"cost_usd": (u.get("envs") or {}).get(c["env"], 0), "why": u.get("why") or []}
                r = billing.get("unregistered") or {}
                c["unregistered"] = {"cost_usd": (r.get("envs") or {}).get(c["env"], 0), "why": r.get("why") or []}
            else:
                c["week_cost_usd"] = round(mine.get(c["pool"], sum(mine.values())), 2) if mine else None
    return {"me": me, "cells": cells, "week": week}


if __name__ == "__main__":
    # 宿主仓库写环境快照时通过独立进程调用，不把通用模块名adapter等注入宿主仓库工具的sys.path。
    import argparse
    parser = argparse.ArgumentParser(description="Read display-only counts of dispatched processes")
    parser.add_argument("--running-lines", action="store_true", required=True)
    parser.add_argument("--state-dir")
    parser.add_argument("--root")
    args = parser.parse_args()
    print(json.dumps(local_live(args.state_dir, root=args.root)))
