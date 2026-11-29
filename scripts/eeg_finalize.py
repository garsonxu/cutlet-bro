#!/usr/bin/env python3
"""脑电图 · 定稿 —— 状态全部算完之后的收尾：按最终状态重排。

从 `session_board.py` 原样搬来（E2 纯搬运，语法树与源文本逐字符未变）。

这是整条流水线的**最后一步**，入口清单闸拿它当基准序列的末项：
任何产出会话列表的路径，要么走完这一步，要么用 `@eeg_bypass` 登记为什么不走。
"""
from __future__ import annotations

from session_state import sort_sessions
from cutlet_models import finalize_values

# 【「关 tab 忽略名单」那道过滤已删除，别加回来】它按「被忽略 + 进程已死」整行丢弃会话，
# 而 `INTERRUPTED` 的判据恰恰也是「进程没了 + 活干一半」—— 同一个事实，一边说
# 「红灯排最顶」，一边说「删掉」，而删除跑在后面所以赢。完整墓碑与判例写在
# `session_state.py` 上方（搜「已删除，别加回来」）。
#
# ⇒ **定稿这一步从此不许再有任何「让会话从快照里消失」的过滤。** 要弱化用 ✓，
#   它只改分段与催促强度，不删行 —— 一行看不见的会话，等于看板没有它。


def finalize_snapshot(sessions: list, sort: str) -> list:
    """状态定稿之后的收尾：**按最终状态重排**（事项归属回填0.65.0随 work index 删除）。

    为什么重排不能省：`iter_sessions` 里那次排的是**粗判**状态，而 `_enrich_proc`
    （精确化 DONE）和 `_enrich_teammates`（有活跃队友的 TAKEOVER 上卷成 RUN）
    都在它之后才跑。不重排的话 `--sort state` 按的是过时状态 —— 实测正在跑的会话
    排在 51 条里的第 50、51 位，比 DONE 还靠后，而默认排序恰好就是 state。

    **提成独立函数是为了可测**：写在 `snap()` 闭包里的话，删掉那行重排不会让任何
    测试变红（自测只能直接调 `sort_sessions`，而那证明不了调用方真的调了）。
    """
    return finalize_values(sessions, sort, sort_sessions=sort_sessions)
