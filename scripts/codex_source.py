"""本机Codex线：spawn-session状态记录与运行目录 → 中立会话事实。只用标准库。"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import time

from session_source import info_from_facts
import platform_compat
import session_state as ss
from codex_usage import TOKEN_FIELDS, USAGE_VERSION, token_usage

# OpenAI发布页搜索摘要：https://openai.com/index/introducing-gpt-6-1-sol/
# 交接查证日期2026-11-07；原页403，按摘要的标准价（输入、缓存输入、输出）。
# 长提示加价未建模；没有官方来源的模型不列价，不能按0美元处理。
CODEX_PRICE_USD_PER_M = {"gpt-6.1-sol": (2.00, 0.10, 10.00)}


def usage_cost(models: dict) -> float | None:
    """输入含缓存，输出含推理；不再叠加cache write或reasoning。"""
    if not models or any(model not in CODEX_PRICE_USD_PER_M for model in models):
        return None
    cost = 0.0
    try:
        for model, raw in models.items():
            usage = token_usage(raw)
            pi, pc, po = CODEX_PRICE_USD_PER_M[model]
            i, cached, output = (usage[k] for k in TOKEN_FIELDS)
            cost += ((i - cached) * pi + cached * pc + output * po) / 1e6
    except (ValueError, OverflowError):
        return None
    return cost if math.isfinite(cost) else None


def _state_dir(state_dir=None) -> Path:
    return Path(state_dir if state_dir is not None else
                os.environ.get("CUTLET_CODEX_STATE_DIR") or ss.HANDOFF_STATE_DIR)


# 运行根与宿主仓库 tools/codex_runs.py、tools/codex-iso/runs.sh同值，宿主仓库的codex_runs.test.py断言一致。
# 新根归vscode，codex换不掉每条运行的目录；旧根在codex家目录下，撤之前看板照读。
NEW_RUNS_ROOT = Path("/var/lib/codex-runs")
OLD_RUNS_ROOT = Path("/home/codex/runs")


def _runs_roots(runs_dir=None) -> list:
    """CUTLET_CODEX_RUNS_DIR或参数给了就只认这一个根，否则先新根、再旧根。"""
    override = runs_dir or os.environ.get("CUTLET_CODEX_RUNS_DIR")
    return [Path(override)] if override else [NEW_RUNS_ROOT, OLD_RUNS_ROOT]


def _run_dir(roots: list, run: str) -> Path:
    """按运行名在各根里找，与spawn-session写进用量文件的run_dir同一个取法；都没有时取第一个根。"""
    for root in roots:
        if os.path.lexists(root / run):
            return root / run
    return roots[0] / run


def _usage_snapshot(state_dir: Path, sid: str, record: dict, run_dir: str) -> dict | None:
    """只读同目录的小文件；未结束或续跑后身份不符时不显示上轮读数。"""
    if record.get("status") not in ("done", "failed"):
        return None
    try:
        data = json.loads((state_dir / f"{sid}.usage.json").read_text(encoding="utf-8"))
        if (data.get("version") != USAGE_VERSION or data.get("run_dir") != run_dir
                or data.get("started") != (record.get("started") or 0)
                or data.get("ended") != record.get("ended")):
            return None
        for usage in data["models"].values():
            token_usage(usage)
        if not isinstance(data["events"], list) or not isinstance(data["errors"], list):
            return None
        # 文件缺项、损坏或来自其他schema时留空，不能把缺失读成0。
        if type(data["rollout_files"]) is not int or data["rollout_files"] < 0:
            return None
        return data
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def codex_week_usage(since: float, now=None, state_dir=None, runs_dir=None) -> dict:
    """按事件时间归周，只读已结束线的物化文件；不受看板window/top/搜索过滤。"""
    state_dir = _state_dir(state_dir)
    roots = _runs_roots(runs_dir)
    now = time.time() if now is None else now
    models, rollouts, lines, running, missing = {}, 0, 0, 0, 0
    for path in state_dir.glob("*.json"):
        if path.name.endswith(".usage.json"):
            continue
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict) or record.get("engine") != "codex":
            continue
        if record.get("status") in ("starting", "running"):
            live = _running(record.get("pid"), path.stem)
            running += int(live)
            # 进程已消失却没有结束记录的线也没有可信的最终用量。
            missing += int(not live and max(_mtime(path), _mtime(state_dir / f"{path.stem}.line.json")) >= since)
            continue
        ended = record.get("ended")
        if type(ended) not in (int, float) or not math.isfinite(ended):
            missing += int(max(_mtime(path), _mtime(state_dir / f"{path.stem}.line.json")) >= since)
            continue
        if ended < since:
            continue
        run = record.get("run")
        data = _usage_snapshot(state_dir, path.stem, record, str(_run_dir(roots, run)) if isinstance(run, str) and run else "")
        if not data or not data["models"] or data["errors"]:
            missing += 1
            continue
        per_line = {}
        try:
            for at, model, i, cached, output in data["events"]:
                if not isinstance(model, str) or type(at) not in (int, float) or not math.isfinite(at):
                    raise ValueError("invalid usage event")
                usage = token_usage(dict(zip(TOKEN_FIELDS, (i, cached, output))))
                if since <= at <= now:
                    bucket = per_line.setdefault(model, dict.fromkeys(TOKEN_FIELDS, 0))
                    for key in TOKEN_FIELDS:
                        bucket[key] += usage[key]
        except (TypeError, ValueError):
            missing += 1
            continue
        if not per_line:
            continue
        lines += 1
        rollouts += data["rollout_files"]
        for model, usage in per_line.items():
            bucket = models.setdefault(model, dict.fromkeys(TOKEN_FIELDS, 0))
            for key in TOKEN_FIELDS:
                bucket[key] += usage[key]
    totals = {key: sum(v[key] for v in models.values()) for key in TOKEN_FIELDS}
    unknown = sorted(set(models) - CODEX_PRICE_USD_PER_M.keys())
    return dict(**totals, tokens=totals["input_tokens"] + totals["output_tokens"],
                cost_usd=None if missing or unknown else usage_cost(models) if models else 0.0,
                models=models, unknown_models=unknown, rollout_files=rollouts, lines=lines,
                excluded_running_lines=running, missing_lines=missing)


def _running(pid, session_id: str) -> bool:
    """活进程的argv必须仍是这条线的_run，避免复用的pid冒充在跑。"""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    args = platform_compat.proc_argv(pid)
    if args is None:
        return False
    cmdline = b"\0".join(args)
    return b"_run" in cmdline and session_id.encode() in cmdline


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _result_cost(path: Path) -> float | None:
    """spawn-session保存的stdout末行result；只读末64KiB，不扫完整运行日志。

    缺失、尚未写完或没有合法金额都留空；状态JSON与回报正文不作为金额来源。
    """
    try:
        with path.open("rb") as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - 64 * 1024))
            tail = stream.read(64 * 1024).decode("utf-8", errors="replace").strip()
        result = json.loads(tail.splitlines()[-1]) if tail else None
        if not isinstance(result, dict) or result.get("type") != "result":
            return None
        value = result.get("total_cost_usd")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            return None
        cost = float(value)
    except (OSError, ValueError, OverflowError):
        return None
    return cost if math.isfinite(cost) and cost >= 0 else None


def codex_facts(state_dir=None, runs_dir=None, now=None, window_min=1440) -> list[dict]:
    """扫Codex记录；读不到运行目录仍交事实，活动时刻退回心跳或记录mtime。

    CUTLET_CODEX_STATE_DIR只供测试隔离使用；生产状态目录须与spawn-session共用
    HANDOFF_STATE_DIR，回报关联attach_reports仍从该目录读取记录。
    """
    state_dir = _state_dir(state_dir)
    roots = _runs_roots(runs_dir)
    now = time.time() if now is None else now
    try:
        records = sorted(state_dir.glob("*.json"))
    except OSError:
        return []
    facts = []
    for path in records:
        if path.name.endswith(".usage.json"):
            continue
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict) or record.get("engine") != "codex":
            continue
        sid = path.stem
        last = max(_mtime(path), _mtime(state_dir / f"{sid}.line.json"))
        run = record.get("run")
        if isinstance(run, str) and run:
            try:
                for event in _run_dir(roots, run).glob("events*.jsonl"):
                    last = max(last, _mtime(event))
            except OSError:
                pass
        if window_min > 0 and now - last > window_min * 60:
            continue
        running = record.get("status") in ("starting", "running") and _running(record.get("pid"), sid)
        cost = _result_cost(state_dir / f"{sid}.out")
        # 本地适配器的附加值，不扩中立会话事实的必需字段。
        run_dir = str(_run_dir(roots, run)) if isinstance(run, str) and run else ""
        usage = None if running else _usage_snapshot(state_dir, sid, record, run_dir)
        own_cost = None if record.get("execution_capability") == "local_ops" else ""
        if usage:
            own_cost = None if usage["errors"] else usage_cost(usage["models"]) if usage["models"] else ""
        native = record.get("native_worker") if record.get("execution_capability") == "local_ops" else None
        native_id = native.get("id") if isinstance(native, dict) and native.get("harness") == "codex" else None
        facts.append(dict(cost_usd=cost, own_cost_usd=own_cost, engine_run_dir=run_dir, id=sid, name=record.get("title") or "", running=running,
                          pending="", last_active=last, last_role="tool" if running else "assistant",
                          first_message=record.get("opening") or "", started=record.get("started"),
                          cwd=record.get("cwd") or "", cancelled=False))
        if isinstance(native_id, str) and native_id.strip():
            facts[-1]["native_thread_id"] = native_id
            facts[-1]["native_environment"] = native.get("env")
        elif isinstance(native, dict) and native.get("harness") == "codex":
            # Preserve the formal worker even if its optional native alias is corrupt.
            facts[-1]["native_origin"] = dict(id="", parent_id="", kind="unknown", scope="",
                session_ref=None, parent_ref=None, reason="invalid_native_alias", managed=True)
        if running:
            facts[-1]["pid"] = record["pid"]  # 已核验本条_run；中立来源没有本机PID。
    return facts


def codex_infos(now=None, idle_min=30, window_min=1440, environment=None) -> list[ss.SessionInfo]:
    """状态交给会话事实接口判；保留已核验的本机PID与存活字段。"""
    now = time.time() if now is None else now
    infos = []
    import copy
    from native_rollouts import native_facts, session_ref
    if environment is None:
        environment = os.environ.get("CC_AUTO_HANDOFF_ENV_ID")
        if not environment:
            # Reuse the existing read-only runtime observation; missing env is
            # not fabricated, and non-Ona runtimes keep collection-local scope.
            import system_metrics
            life = system_metrics.ona_env_lifetime()
            environment = life.get("env_id") if life else None
    facts = codex_facts(now=now, window_min=window_min)
    workers = {}
    for fact in facts:
        native_id = fact.get("native_thread_id")
        if native_id:
            env = fact.get("native_environment")
            ref = session_ref(native_id, env, str(_state_dir() / (fact["id"] + ".json")))
            reason = "" if ref else "unknown_environment" if env is None else "invalid_native_environment"
            fact["native_origin"] = dict(id=native_id, parent_id="", kind="session", scope="",
                                         session_ref=ref, parent_ref=None, reason=reason, managed=True)
        workers.setdefault(native_id or fact["id"], []).append(fact)
    for native in native_facts(now=now, window_min=window_min, environment=environment):
        origin = native.get("native_origin")
        ref = (origin or {}).get("session_ref")
        matches = [f for f in workers.get(native["id"], ())
                   if not f.get("native_thread_id") or not origin
                   or ref and f.get("native_environment") == ref["env"]]
        if len(matches) == 1:
            # The formal worker owns lifecycle, title, report identity and costs.
            # Native provenance supplements it; it never replaces its business parent.
            if origin and (matches[0].get("native_origin") or {}).get("kind") != "unknown":
                matches[0]["native_origin"] = dict(copy.deepcopy(origin), managed=True)
        else:
            facts.append(native)
    for fact in facts:
        row = info_from_facts(fact, now, idle_min)
        row.source = "codex"
        row.cost_usd = fact["cost_usd"]
        row.own_cost_usd = fact["own_cost_usd"]
        row.engine_run_dir = fact["engine_run_dir"]
        row.pid = fact.get("pid", 0)
        row.live = bool(row.pid)
        infos.append(row)
    return infos
