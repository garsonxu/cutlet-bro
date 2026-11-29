#!/usr/bin/env python3
"""脑电图（EEG）· 公开面 —— 每一张脸都只准从这里取内核。

## 名字为什么叫脑电图

它**只量不判**：出的是「进程没了」「这个会话派过 5 个 agent」「最后一条消息是 user」
这类**读数**，不是「你该先处理哪个」这类**诊断**。技师出图、医生写诊断。
划边界只问一句：**「换一张脸，这个答案会不会变？」** 不会 ⇒ EEG；会 ⇒ 脸。

## 为什么是「平铺前缀 + 一个公开面」，不是一个包、也不是一个大文件

- **不用包**：`npm run sync-scripts` 是 `cp ../scripts/*.py scripts/`（平铺），
  CI 的逐字节一致闸、`.vscodeignore` 也都按平铺 `*.py` 写。改成 `eeg/` 子目录
  要同时动打包链五处，而**打包链一动，E2「纯搬运」那份 diff 证据就废了**。
  平铺前缀下这五处**一处都不用改**。
- **不用单文件**：单文件里 `__all__` 只是君子协定。拆成
  `eeg_enrich` / `eeg_reclassify` / `eeg_finalize` 之后，「脸只许 `from eeg import ...`、
  不许 `from eeg_enrich import ...`」就变成一条可机器执行的断言（第 ⑦ 步的边界闸）。
  **包与前缀在可执行性上等价，代价差一整条打包链。**

## `__all__` 是**手工策展**的，不是把内核里所有名字都摆出来

内核一共 12 个符号，这里只列**脸真的需要**的那几个 —— 逐个查过调用点，不是照搬。
另外几个（`_PERM_BLIND_GRACE_SEC` · `_teammate_dir_of` ·
`_finished_agent_ids` · `_count_running_teammates`）只被内核自己调用，**刻意不外露**：
外露一个就多一条将来要维护的契约。

⚠️ **下划线开头不代表"私有到不能用"。** 这些名字是从 `session_board.py` 原样搬来的，
E2 那一步**不许改名**（改名会让「纯搬运」的 `ast.dump` 判据当场失效，而那是
整步唯一的验收证据）。什么时候去掉下划线，是第 ⑧ 步「契约当数据」的事。
"""
from __future__ import annotations

from eeg_enrich import (
    _count_teammate_files, _enrich_cost, _enrich_proc, _enrich_teammates,
    _teammate_dir,
)
from eeg_finalize import finalize_snapshot
from eeg_reclassify import _reclassify_with_proc

__all__ = [
    # —— 主流水线的四步，`main()` 按这个顺序调，入口清单闸拿它当基准序列 ——
    "_enrich_proc",              # 回填 pid/rss/cpu，并顺手触发状态精确化
    "_enrich_teammates",         # 回填队友计数，必要时把 TAKEOVER 上卷成 RUN
    "_enrich_cost",              # 回填每会话本周目录价（by_session 为 None 时整个跳过）
    "finalize_snapshot",         # 收尾：按最终状态重排
    # —— 单独被消费的三个 ——
    "_reclassify_with_proc",     # test_await_perm_signal.py 直接跑它验 AWAIT_PERM
    "_count_teammate_files",     # 角标「派过几个」
    "_teammate_dir",             # 边车目录路径的唯一来源
]
