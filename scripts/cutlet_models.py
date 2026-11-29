"""Pure values and state projections. Policy constants remain in session_state."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class ReadResult:
    value: Any
    read_only: bool
    reasons: tuple[str, ...] = ()


def bucket_for(state, manual_done, *, run, busy, ready, done):
    if manual_done:
        return done
    return busy if state == run else ready


def apply_session_buckets(sessions, *, bucket_of, auto_closed):
    for s in sessions:
        s.bucket = bucket_of(s.state, s.manual_done or auto_closed(s))


def sort_values(infos, sort, *, sort_tier):
    if sort == "state":
        infos.sort(key=lambda s: (sort_tier(s), -s.mtime))
    else:  # mtime 倒序
        infos.sort(key=lambda s: s.mtime, reverse=True)

def _num(v) -> "float | None":
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

def judge_facts(f: dict, now: float, idle_min: int, *, states, roles, think_stall_min) -> str:
    """中立会话事实 → 九个状态之一。阈值同 `session_state`：你发话后在跑却超 `THINK_STALL_MIN` 分钟没返回是
    THINKING_STALL，一轮中间在跑却超 `idle_min` 分钟没动静是 STALLED。末条角色不认识、或什么都不知道时落 UNKNOWN，不丢行。"""
    role = f.get("last_role") or ""
    if f.get("pending"):
        return states["AWAIT_PERM"]
    if role not in roles:
        return states["UNKNOWN"]
    last = _num(f.get("last_active"))
    age_min = (now - last) / 60 if last is not None else 0.0
    if f.get("running"):
        if role == "user" and age_min > think_stall_min:
            return states["THINKING_STALL"]
        if role == "tool" and age_min > idle_min:
            return states["STALLED"]
        return states["RUN"]
    if f.get("cancelled") or role == "tool":
        return states["INTERRUPTED"]       # 一轮没跑完就停了：被取消，或宿主那边进程没了
    if role == "assistant":
        return states["TAKEOVER"]
    return states["PENDING"]               # 末条是你的话、没有在跑


def finalize_values(sessions, sort, *, sort_sessions):
    sort_sessions(sessions, sort)
    return sessions
