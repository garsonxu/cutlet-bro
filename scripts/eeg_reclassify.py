#!/usr/bin/env python3
"""脑电图 · 状态精确化 —— 拿到进程死活之后，把粗判的状态改成准的。

从 `session_board.py` 原样搬来（E2 纯搬运，语法树与源文本逐字符未变）。

**只量不判**：这里出的是"进程没了 + 这么久没动 = 冷"这类**事实**，
不是"你该干什么"。换一张脸（TUI / 扩展 / 前额叶），这些答案都不该变 ——
那正是它们该住在 EEG 而不是住在某一张脸里的判据。
"""
from __future__ import annotations

import os

from session_state import bucket_of, auto_closed
from cutlet_models import apply_session_buckets


# 「冷」标记（`cold`、`CUTLET_COLD_MIN`）0.65.0删除，与「久未动」段管同一件事，
# 并入后者（扩展 `foldInactiveDays`）。小屏协议 `session_wire` 的 `cold` 保留，恒为false。

# 标「说不准」的宽限期（秒）：干活形态的会话静默这么久之后，才给它挂问号。
#
# 为什么要有宽限期而不是见 RUN 就标：真在跑的 agent 会不断落 tool_result，行一直在动；
# 给每一行正常跑着的会话都挂问号，这个记号就一文不值了。静默超过宽限期，才是
# 「它到底在跑、还是卡在权限等你点」真正成为问题的那一刻 —— 而没接线、或者连进程都
# 认不出的时候，我们确实答不上来。被 CLI 会话注册表覆盖的会话从不挂（注册表直接说了）。
#
# 60s 的取舍：长命令（npm ci / 构建）也会静默超过它，那些行同样会挂问号。这**不算误报**
# —— 问号声明的是「不确定」，而那种情况下我们确实不确定。宁可诚实地说不知道，
# 也别继续渲染一个自信的绿色。可配 CUTLET_PERM_BLIND_GRACE_SEC。
_PERM_BLIND_GRACE_SEC = int(os.environ.get("CUTLET_PERM_BLIND_GRACE_SEC") or 60)


def _reclassify_with_proc(sessions) -> None:
    """回填 pid 后做两步精确化（_classify 阶段还不知道进程死活/权限标记，放这里）：

    #1 DONE：进程已退出（pid=0）且最后活动超长（≥ 死亡阈值）的会话，事实上收摊了——
       不该再标红 STALLED“卡住?”当狼来了。RUN/STALLED 这种“看起来在干活”的态尤其要降级，
       因为进程都没了不可能在跑。
    #2 AWAIT_PERM：有新鲜等授权标记（hook 落的）且会话仍“看起来在 tool_use”（RUN/STALLED）
       的，覆盖成精确的 AWAIT_PERM——把“在跑”和“卡在权限等你”彻底分开。
    #0 CLI 会话注册表（0.9.0）：被它覆盖的会话（`cli_status` 非空）先按 `cli_override()` 改判，
       不再看 hook 标记、也不挂 ?。上面两步只管没被覆盖的会话（老 CLI、记录认不出）。
    """
    import time as _t
    from session_state import (RUN, STALLED, DONE, UNKNOWN, AWAIT_PERM,
                               TAKEOVER, PENDING, INTERRUPTED, THINKING_STALL,
                               THINK_STALL_MIN, await_perm_ts,
                               _load_done, undone_if_active, perm_wiring_ok, cli_override,
                               pick_wake, pick_bg)
    now = _t.time()
    # RUN/STALLED 这两态来自“干活中”形态的末项（assistant+tool_use 非交互 / user+tool_result）；
    # 据此区分进程没了时是“被腰斩”还是“自然停下”。
    WORKING = (RUN, STALLED)
    for s in sessions:
        if s.source in ("codex", "remote"):
            continue  # 保留中立事实判定；末尾照常apply_marks与apply_buckets。
        if s.pid and s.cli_status:
            # #0 注册表说它此刻在不在等你、在不在忙；transcript 说等的是什么。
            # 「等的是什么」不能只看末条：模型常把 Write（写计划文件）与 ExitPlanMode 并行发出，
            # Write 的结果晚于 ExitPlanMode 落盘，审批框弹着时末条是 Write 的结果。
            s.state, s.awaiting_user = cli_override(
                s.state, s.awaiting_user or s.pending_interactive, s.mtime, s.cli_status,
                s.cli_waiting_for, s.cli_status_ts, now)
            if s.state == PENDING:       # busy + 你刚发话：同下面那条「无响应」规则
                s.state = THINKING_STALL if (now - s.mtime) > THINK_STALL_MIN * 60 else RUN
            continue
        if s.pid:
            # 进程还活着：
            # #2 权限精确化（确定信号盖过 mtime 近似的 RUN/STALLED）。
            #
            # ⚠️ 【必须比 mtime，不能只看「标记新鲜」】标记只有两条清除路径：Stop 分支的
            # `clear_await_perm()` 与 15 分钟 TTL。只判新鲜的话，**你点完 Yes、工具跑起来、
            # transcript 一直在推进，这一行仍然紫，直到本轮 Stop** —— 一个跑五分钟的 turn
            # 就紫五分钟。而 AWAIT_PERM 的语义是「确认在等授权」、`_STATE_ORDER` 里排第 2，
            # 它会把一行谎话顶到最前面。
            # 判据：`marker_ts >= s.mtime`。`s.mtime` 是最后一条 user/assistant 记录的
            # **timestamp**（`scan_session` 取 `last_msg_ts`，元数据行不进），而**权限 prompt
            # 不产生 transcript 行** → 等待期间必然 `marker_ts > mtime`，`tool_result`
            # 一落盘就翻转。
            #
            # 【已知残留，别写成"立刻"】`tool_result` 只在工具**跑完**才落盘，所以从你点 Yes
            # 到那个工具返回这一段仍然是紫的。实测同一份 transcript 1354 对：median 2.2s /
            # p90 14.3s，尾部上千秒 —— 需要授权的恰恰是长命令，这个残留不小。
            # 没有更便宜的信号（PreToolUse 在权限之前、PostToolUse 与 tool_result 同时），
            # 认了；它严格短于原来的「到本轮 Stop」。
            _perm_ts = await_perm_ts(s.session_id) if s.state in WORKING else None
            if _perm_ts is not None and _perm_ts >= s.mtime:
                s.state = AWAIT_PERM
            elif s.state in WORKING:
                # 没拿到标记，有两种可能，而**磁盘上没有任何区别**：
                #   (a) 真没人在等授权 —— 它就是在跑
                #   (b) 这个项目的 hook 根本没接线 —— 等授权这一态永远不会出现
                # 原来这里只有 (a) 一条路，于是 (b) 被静默渲染成一个自信的绿色 RUN，
                # 而用户屏幕上正摆着权限 prompt。**降级和真坏了必须分得开**：
                # 接线断了就把这行标成「说不准」，别替它背书。
                # 只标记、不改 state —— 盖掉真实态会把信息弄没，同 ⏸ 那条。
                if (now - s.mtime) > _PERM_BLIND_GRACE_SEC and not perm_wiring_ok(s.cwd):
                    s.perm_blind = True
            # PENDING（你刚发话）+ 进程活着：thinking 不落盘，这段“真空期”磁盘无信号。
            # 按沉默时长分档：短 → RUN（正常思考/启动）；超 THINK_STALL_MIN（默认10min）
            # 还没任何返回 → THINKING_STALL 疑似中断（多半卡在 thinking/API 没返回，该你留意）。
            elif s.state == PENDING:
                s.state = THINKING_STALL if (now - s.mtime) > THINK_STALL_MIN * 60 else RUN
            continue
        # —— 以下都是 pid=0（未匹配到进程）——
        # 注意：pid=0 有两种可能 ——(a) 进程真没了；(b) 进程在跑但映射没认出来
        # （CLI 2.1.x 的活会话都在注册表里，认不出多半是老 CLI 不写注册表、命令行又没有
        # `--resume <uuid>`，或者注册表里的记录认不出）。
        # INTERRUPTED 是言之凿凿的红灯，误报代价高，必须区分两者：
        # 真被腰斩的会话进程没了、transcript 也不再更新（→ _classify 已判 STALLED：干活形态+超idle）；
        # 活着没映射上的 transcript 还在动（→ _classify 判 RUN：干活形态+新鲜）。
        # 据此：只有 STALLED（已停更）+ pid=0 才算真中断；RUN（还新鲜）+ pid=0 维持 RUN。
        #
        # 【注册表里有它的记录、只是认不出】（`cli_unreadable` 非空，多半是 CLI 改了格式）：
        # 「认不出进程」不等于「进程没了」，红灯不判，干活形态照下面那条挂 ?。
        unsure = bool(s.cli_unreadable)
        if s.state == STALLED:
            if not unsure:
                s.state = INTERRUPTED  # 干活形态 + 活动也停了 + 进程没了 = 确实被腰斩，红灯。
        # s.state == RUN 且 pid=0：刚活动过，进程八成在跑只是没映射上 → 维持 RUN，不冤枉。
        # 停在该你动手姿态的（TAKEOVER/PENDING/UNKNOWN/AWAIT_PERM）：进程没了也不判「已结束」，
        # 「已结束」只有一个来源：你亲手点的 ✓（2026-08-25起）。原来这里记的「冷」标记0.65.0删除。
        # 还停在干活形态的（RUN，或记录认不出而没判已中断的 STALLED）：进程认不出，
        # 它在跑还是卡在权限等你点，我们答不上来。静默超宽限期就挂 ?，别替它背书 ——
        # 0.9.0 之前这一格没有 ?（标记写在上面 pid>0 那支里），于是显示成自信的绿色。
        if s.state in WORKING and (now - s.mtime) > _PERM_BLIND_GRACE_SEC:
            s.perm_blind = True

    apply_marks(sessions)

    # 定时（0.11.22）：/loop 在等下一次触发的会话，状态仍是 TAKEOVER，只回填两个标记字段，
    # 前端据此把「接管」换成「定时」、不算该你动手。**单独一个循环**：上面主循环里 pid>0 的
    # 两条路都 continue，写在主循环末尾永远轮不到。提问框开着（awaiting_user，已被 cli_override
    # 重算过）就是真在等你，不认定时。✓ 过的已经是 DONE，自然排除。
    #
    # 后台（0.11.23）同一个循环、同样的前提：说完一轮、run_in_background 的命令还在跑，跑完 CLI 会
    # 叫醒它。只认你最后一句话之后起的、跑了不到 3 小时的（见 `pick_bg`）。
    for s in sessions:
        if s.source in ("codex", "remote"):
            continue
        if not (s.pid and s.state == TAKEOVER and not s.awaiting_user):
            continue
        if s.timers:
            s.wake_next_ts, s.wake_every = pick_wake(s.timers, s.proc_started, now)
        if s.bg_elapsed:
            s.bg_cmds, s.bg_since = pick_bg(s.bg_elapsed, max(s.last_human_ts, s.last_sdk_ts), now)

    apply_pickup(sessions)   # 断线三态（0.57.0）：已接替、排队续跑的覆盖成 TAKEOVER，必须在分桶之前
    apply_buckets(sessions)


def apply_marks(sessions) -> None:
    """手点完成标记。"""
    from session_state import DONE, _load_done, undone_if_active
    # 最后一步：手动标记覆盖。在所有精确化之后做，real_state 才是“最终真实态”——这样
    # “又有动静”角标拿到的是 INTERRUPTED/TAKEOVER 这类最终判定。标记之后又跟它对话
    # （最后消息时间 > 标记时刻）→ 自动撤销，回真实状态。⏸稍后再说0.65.0删除，老的
    # pinned-sessions.json 不读不删。
    done = _load_done()
    if done:
        for s in sessions:
            if s.session_id in done:
                if undone_if_active(s.session_id, s.mtime):
                    continue
                s.real_state = s.state
                s.state = DONE
                s.manual_done = True     # 你亲手标的 → UI 打 ✓ 角标 + 归档走 60 天那条线


def apply_pickup(sessions) -> None:
    """断线三态，口径在 `session_state.apply_pickup`（这里只转一手，两条路径同一个入口）。"""
    from session_state import apply_pickup as _pickup
    _pickup(sessions)


def apply_buckets(sessions) -> None:
    """三档归属（同上，从 `_reclassify_with_proc` 抽出）。"""
    # 三档归属：manual_done / 注册表改判 / 权限精确化到这里都已尘埃落定。之后唯一还会改状态
    # 的是 `_enrich_teammates` 的队友上卷（TAKEOVER → RUN），它改完自己重算这一行的 bucket。
    # 口径（`bucket_of`）只此一处，前端直接消费 s.bucket 不要自己再推。
    apply_session_buckets(sessions, bucket_of=bucket_of, auto_closed=auto_closed)
