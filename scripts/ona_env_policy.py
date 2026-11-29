"""Ona环境到期政策；看板与日历提醒共用，随扩展同步分发。"""

from __future__ import annotations

POLICY_DAYS = 28


def expires_at(created_at: float | None, lockdown_at: float | None) -> float | None:
    """政策到期与平台锁定取较早者；缺创建时间时回退平台锁定，时刻均为epoch秒。"""
    if created_at is None:
        return lockdown_at
    policy = created_at + POLICY_DAYS * 86400
    return min(policy, lockdown_at) if lockdown_at is not None else policy
