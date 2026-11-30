#!/usr/bin/env python3
"""多会话状态看板 —— 扫 ~/.claude/projects 的 transcript，列出活跃会话 + 当前状态。

VSCode Claude Code 扩展并行跑多会话时，顶部 tab 卡片看不出哪个停了/在跑/卡住。
本看板按 transcript 实时判断每个会话状态，一眼定位"哪个该我接管"。

状态：运行中 RUN / 疑似卡住 STALLED / 等你接管 TAKEOVER / 待应答 PENDING
（判定逻辑与局限见 session_state.py）。

用法：
    python3 session_board.py # 表格：最近 24h、top30、按时间倒序
    python3 session_board.py --sort state # 按状态排（等接管/待应答 顶到最前）
    python3 session_board.py --watch # 5s 常驻刷新（滚轮/↑↓ 翻看超屏会话，q 退出）
    python3 session_board.py --watch 3 # 3s 刷新
    python3 session_board.py --json # JSON 输出（程序消费）。⚠️ 顶层是【裸数组】，
                                              # 契约版本不在这里；要版本看 --contract 或 --json-full
    python3 session_board.py --contract # 契约本身（状态名/bucket/版本号），不扫会话，很快
    python3 session_board.py --grep myrepo
    python3 session_board.py --window 0 --top 80 # 不限时间窗，看更多历史会话
"""
from __future__ import annotations

import argparse
import fcntl
import glob
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unicodedata

try:  # Unix-only；用于 --watch 关 tty 回显（根治滚轮乱码）。Windows 原生无，退化为不关回显
    import select
    import termios
except ImportError:  # pragma: no cover
    select = termios = None

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from session_state import (  # noqa: E402
    iter_sessions, sort_sessions, load_toast_config, save_toast_config, CONFIG_PATH,
    rename_session, trash_session, SEARCH_CAP,
    RUN, STALLED, TAKEOVER, PENDING, UNKNOWN, AWAIT_PERM, DONE, INTERRUPTED,
    THINKING_STALL, resolve_lang, tr, set_group,
    list_groups, create_group, rename_group, delete_group, set_group_id, set_group_id_many, reorder_groups,
    groups_ordered_by_user, graft_session, is_worktree_project, looks_live,
    set_done, set_done_many, resolve_session_id, explain_session, sessions_by_key,
    contract, perm_wiring, perm_wiring_cwds_of, at_risk_cwds_of, scan_cache_stats, BUCKET_DONE, VG_HEADLESS,
    work_summary, WORK_ORCH, HANDOFF_STATE_DIR, REPORT_DONE, REPORT_UNFINISHED, REPORT_DECIDE, VERDICT_FAILED,
    REPORT_WAITING, REPORT_DROPPED, CONTINUE_REC_RE,
    REPORT_BLOCKER_HEAD, OPEN_TABS_DIR, ORCH_ASKS_NAME, ORCH_TIMERS_NAME, WORK_GROUPS_DIR, GROUP_SLUG_RE,
    BUCKET_BUSY, lifecycle_health, superseded_unmoved,
    scan_session, said_refresh, said_search, said_stats, said_index_path, meeting_session,
)
from system_metrics import (  # noqa: E402
    proc_map, wsl_stats, usage_snapshot, resume_sid, estimate_sessions_usage,
    explain_registry, ona_env_lifetime, ona_pat_expiry, registry_trace, week_window_metadata,
)
import adapter  # noqa: E402 适配配置与插件：宿主专有的东西从这里接进来
import report_timers  # noqa: E402
import orch_store  # noqa: E402 编排核心：事务组的解析
# 内核（脑电图）。**只许从 `eeg` 这个公开面取，不许 `from eeg_enrich import ...`** ——
# 本文件从此是「一张脸」，脸与内核之间只有这一条缝，第 ⑦ 步会给它加一道机器闸。
from eeg import (  # noqa: E402
    _enrich_proc, _enrich_teammates, _enrich_cost,
    _count_teammate_files, _teammate_dir,
    finalize_snapshot,
)

# 一次性命令（json/table）的瞬时 CPU 采样窗。无跨调用基线，须显式双采样。
# 用 1.0s（≈top 默认档）而非更短：实测 0.25s 窗抖动剧烈（同进程 2% vs 27.9% 差一个数量级，
# 专逮短尖峰、读数失真误导），1.0s 明显更稳。代价是一次性命令多等 ~0.75s。
# watch 不用它——watch 走相邻帧差（interval 即采样窗，默认 5s），零额外等待。
_ONESHOT_CPU_SAMPLE_SEC = 1.0


def _dwidth(text: str) -> int:
    """字符串显示宽度：CJK / 全角字符占 2 列，其余占 1 列。"""
    w = 0
    for ch in text:
        w += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return w


_DEEP_LINK = "vscode://Anthropic.claude-code/open?session={sid}"


def _osc8(text: str, session_id: str) -> str:
    """把 text 包成 OSC 8 终端超链接，Ctrl+点击跳到对应 VSCode 会话。

    OSC 8 转义序列（ESC]8;;URL ESC\\ … ESC]8;; ESC\\）不占显示宽度，所以必须在
    _fit() 对齐/补空格【之后】再包裹——否则 _dwidth 会把转义字符算进宽度，对齐崩。
    session_id 为空（无标题会话拿不到）时不加链接，返回原文。
    """
    if not session_id:
        return text
    url = _DEEP_LINK.format(sid=session_id)
    return f"\033]8;;{url}\033\\{text}\033]8;;\033\\"


def _fit(text: str, width: int) -> str:
    """按显示宽度裁剪并右侧补空格到 width（CJK 占 2 列正确对齐）。超长截断加 ‹…›。"""
    if _dwidth(text) <= width:
        return text + " " * (width - _dwidth(text))
    # 截断：逐字符累加到 width-1，末尾留省略号位
    out, w = "", 0
    for ch in text:
        cw = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if w + cw > width - 1:
            break
        out += ch
        w += cw
    out += "…"
    return out + " " * (width - _dwidth(out))

# 状态 → ANSI 色码（语言无关）。绿=该你动手最显眼，黄=在跑，红=卡住，灰=空闲。
# 标签文案走 i18n（tr(lang, "state.X")），不再硬编码在这里。
_STATE_COLOR = {
    # “该你动手”的几类一律用暖色警示（红→橙→紫），绝不用绿——绿=完成/OK 的心理暗示
    # 与“需要你介入”相反。红留给最急的“已中断”，橙给“接管”，轻重分明且都醒目。
    INTERRUPTED: "\033[1;31m",      # 亮红（被腰斩，最该处理）
    THINKING_STALL: "\033[38;5;214m",  # 橙黄（疑似卡在 thinking，弱于红色已中断）
    TAKEOVER:   "\033[38;5;208m",  # 橙（该你动手/回答问题——警示，非“完成”）
    AWAIT_PERM: "\033[1;35m",  # 亮紫（等你授权——确定信号，区别于黄色“在跑”）
    PENDING:    "\033[36m",    # 青
    RUN:        "\033[33m",    # 黄
    STALLED:    "\033[1;31m",  # 亮红（疑似卡，mtime 近似）
    DONE:       "\033[90m",    # 灰（已结束，进程没了）
    UNKNOWN:    "\033[90m",
}
# 状态"红绿灯"圆点（仅终端视觉层，不进 SSOT _STR）：实心 ● = 有进程/活跃态，
# 空心 ○ = 沉寂（空闲/未知）——色盲也能靠形状分。配色复用 _STATE_COLOR。
# ●/○ 都是单宽字符（不像 emoji 🔴 双宽），不破列对齐。
_STATE_DOT = {
    INTERRUPTED: "●", THINKING_STALL: "◐", TAKEOVER: "●", AWAIT_PERM: "●", PENDING: "●", RUN: "●", STALLED: "●",
    DONE: "○", UNKNOWN: "○",
}
_RESET = "\033[0m"


def _ago(mtime: float) -> str:
    """相对时间：5s / 3m / 2h / 1d。"""
    if not mtime:
        return "?"
    d = int(time.time() - mtime)
    if d < 60:
        return f"{d}s"
    if d < 3600:
        return f"{d // 60}m"
    if d < 86400:
        return f"{d // 3600}h"
    return f"{d // 86400}d"


def _disp_title(s) -> str:
    """看板显示标题——用 SessionInfo.title（customTitle>aiTitle>slug>会话ID），对齐 VSCode tab。

    **派过 agent 就挂角标，不是只在还有人跑的时候挂**：原判据是
    `teammates_running`，于是扇出一结束角标就消失 —— 而「回看一次已完成的扇出」
    恰恰是最该看见的场景（社区实测：有人的会话被自动拉起 30 个 agent，跑完之后
    面板上一点痕迹都没有）。判据换成 has_teammates，与 webview 侧同源。

    两态，**不把 running 和 total 相加**（running ⊂ total）：
      · 还在跑 → `▸2/5`（在跑 / 派过）
      · 都结束 → `▸5`
      · 数不出来（有边车目录但 total=0）→ 光一个 `▸`，**不编 0**
        （0 会被读成「没派过」，与 has_teammates=True 自相矛盾）

    ▸ U+25B8 是窄字符 _dwidth=1，不破坏对齐。"""
    t = s.title
    if not getattr(s, "has_teammates", False):
        return t
    total = getattr(s, "teammates_total", 0)
    running = getattr(s, "teammates_running", 0)
    if not total:
        return t + " ▸"
    return t + (f" ▸{running}/{total}" if running else f" ▸{total}")


def _project_name(s) -> str:
    """项目名用 project_dir（transcript 目录名，不随 cwd 漂移）。

    project_dir 是会话起始 cwd 的路径编码（`/`→`-`），形如 外部账单插件 的
    `-home-<sam>-projects-宿主仓库` 或 Ona 的 `-workspaces-宿主仓库`。
    项目名本身含 `-`，无法靠 split 还原，故按已知前缀锚点取可读名（→ `宿主仓库`）；
    无锚点则取末段。cwd 会随会话操作切到子目录（如 .../scripts），basename 不稳，不优先用。
    """
    pd = s.project_dir or ""
    if "-projects-" in pd:                     # 外部账单插件：~/projects/<repo>
        return pd.split("-projects-", 1)[1] or pd
    if pd.startswith("-workspaces-"):          # Ona：/workspaces/<repo>
        return pd[len("-workspaces-"):] or pd
    if pd:
        return pd.lstrip("-").split("-")[-1]
    return (s.cwd.rstrip("/").split("/")[-1] or "?")


def _fmt_tokens(n) -> str:
    """token 人类可读：<1000 原值 / 427k / 129.5M。None/0 → '—'。"""
    try:
        n = int(n or 0)
    except Exception:
        return "—"
    if n <= 0:
        return "—"
    if n < 1000:
        return str(n)
    if n < 1_000_000:
        return f"{n / 1000:.1f}".rstrip("0").rstrip(".") + "k"
    return f"{n / 1_000_000:.1f}".rstrip("0").rstrip(".") + "M"


def _bar(pct: int, width: int = 14) -> str:
    """ASCII 进度条：█ 填充 + ░ 空。pct 限 0–100。"""
    pct = max(0, min(100, int(pct)))
    fill = round(width * pct / 100)
    return "█" * fill + "░" * (width - fill)


def _dim(text: str, color: bool) -> str:
    """暗色包裹（顶栏次要信息），非 tty 时原样。"""
    return f"\033[90m{text}{_RESET}" if color else text


def _clip(line: str, max_w: int) -> str:
    """把一行裁剪到【显示宽度】≤ max_w，转义序列（颜色 SGR / OSC 8 超链接）原样保留不计宽。

    alt screen 绝对行定位的铁律：1 逻辑行必须 = 1 物理行。任何行超终端宽就折行 →
    后续所有行错位（重复表头、残尾、bar 看似消失）。本函数是落屏前的硬兜底，保证永不折行。
    截断后补一个颜色 reset，防色码/链接态泄漏到行尾右侧。
    """
    out = []
    w = 0
    i = 0
    n = len(line)
    truncated = False
    while i < n:
        ch = line[i]
        if ch == "\033" and i + 1 < n:
            nxt = line[i + 1]
            if nxt == "]":  # OSC：复制到 ST(ESC\) 或 BEL
                j = i + 2
                while j < n and not (line[j] == "\033" and j + 1 < n and line[j + 1] == "\\") \
                        and line[j] != "\007":
                    j += 1
                if j < n and line[j] == "\033":
                    j += 2          # 吞掉 ESC \
                elif j < n:
                    j += 1           # 吞掉 BEL
                out.append(line[i:j]); i = j; continue
            if nxt == "[":  # CSI：复制到 final byte(0x40–0x7E)
                j = i + 2
                while j < n and not (0x40 <= ord(line[j]) <= 0x7E):
                    j += 1
                j = min(j + 1, n)
                out.append(line[i:j]); i = j; continue
        cw = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if w + cw > max_w:
            truncated = True
            break
        out.append(ch); w += cw; i += 1
    if truncated:
        out.append(_RESET)
    return "".join(out)


def top_bar(color: bool, term_width: int, lang: str = "zh") -> list[str]:
    """驾驶舱顶栏：预算条（账单来源的 usage，全局非 per-session）+ WSL 整体资源。

    usage 取不到（离线 / 估算也拿不出）→ 跳过预算行；没有预算（没有账单来源也没设 CUTLET_BUDGET_USD，
    0.36.0）→ 只显示本周花费、不画条与占比；wsl_stats 取不到（macOS）→
    跳过资源行。两者都没有时返回空列表（看板退化为纯会话表，照常可用）。
    """
    lines: list[str] = []
    u = usage_snapshot()
    if u and u.get("budget_usd") is None and u.get("week_cost_usd") is not None:
        est = bool(u.get("estimated"))
        out = f"{tr(lang, 'bar.spend')} {'≈' if est else ''}${u['week_cost_usd']:.2f}"
        out += f" · {tr(lang, 'bar.budgetUnknown')}"
        if est:
            out += _dim(f" [{tr(lang, 'bar.est')}]", color)
        lines.append(out)
    elif u and u.get("budget_usd") is not None:
        pct = u.get("week_pct") or 0
        est = bool(u.get("estimated"))
        # 占比越高越扎眼：>=90 红，>=70 黄，否则绿
        c = ("\033[1;31m" if pct >= 90 else "\033[33m" if pct >= 70 else "\033[32m") if color else ""

        def _budget_line(bar_w: int, long_tag: bool, with_extra: bool, colored: bool) -> str:
            bar = f"{c}{_bar(pct, bar_w)}{_RESET}" if colored else _bar(pct, bar_w)
            out = (f"{tr(lang, 'bar.budget')} {bar} "
                   f"{'≈' if est else ''}${u['week_cost_usd']:.2f}/${u['budget_usd']:.0f} ({pct}%)")
            if est:
                tag = (f"{tr(lang, 'bar.est')} K={u.get('cost_k', '?')}"
                       f" · {tr(lang, 'bar.priceTable')} {u.get('price_table_updated', '?')}"
                       if long_tag else tr(lang, "bar.est"))
                out += _dim(f" [{tag}]", colored)
            if with_extra:
                wk = "本周" if lang == "zh" else "wk"
                td = "今日" if lang == "zh" else "today"
                if est:
                    # 估算态这两个字段是 None，不能进 :.2f（会 TypeError 打崩整个看板）
                    extra = f"{wk} {_fmt_tokens(u.get('est_tokens'))} tok"
                else:
                    today = u.get("today_usd")
                    extra = (f"{wk} {u.get('week_requests', '?')} req · {td} ${today:.2f}"
                             if today is not None else f"{wk} {u.get('week_requests', '?')} req")
                out += f"  {_dim('· ' + extra, colored)}"
            return out

        # 【先拼后量，不猜阈值】。原来是「term_width >= 72 就追加」——门控常数写的是
        # “从多宽开始加”，而不是“加完有多宽”：长标签比短标签多 28 列、后缀再加 20 列、
        # 进度条 6→14 再加 8，于是 72–92 列（含最常见的 80 列）整段溢出。
        # 改成逐级降级：拼出来量一下真实显示宽度，放不下就砍掉最不重要的那部分。
        # 量宽必须用无色版本——ANSI 转义码不占显示宽度，但会被 _dwidth 数进去。
        for bar_w, long_tag, with_extra in ((14, True, True), (14, True, False),
                                            (14, False, True), (14, False, False),
                                            (6, False, False)):
            if _dwidth(_budget_line(bar_w, long_tag, with_extra, False)) <= term_width:
                break
        lines.append(_budget_line(bar_w, long_tag, with_extra, color))

    w = wsl_stats()
    if w:
        # 标签"开发环境"（WSL/本机 Linux 视角，非整机）。CPU 全机% + RAM/磁盘动态分母占比 + 可用值。
        # RAM/磁盘的 pct 已是【动态分母】口径（已用/min(自身上限,已用+宿主可借)），直接反映离真天花板多近。
        cpu = f"{w['cpu_pct']:.0f}%" if w.get("cpu_pct") is not None else "?"
        avail = w.get("mem_avail_gb", w["mem_total_gb"])

        def _env_line(with_disk: bool) -> str:
            out = (f"{tr(lang, 'bar.env')}  {tr(lang, 'bar.cpu')} {cpu}"
                   f"  · {tr(lang, 'bar.mem')} {w['mem_pct']}% · {tr(lang, 'bar.avail')} {avail:.1f}G")
            if with_disk:
                out += (f"  · {tr(lang, 'bar.disk')} {w['disk_pct']}%"
                        f" · {tr(lang, 'bar.avail')} {w.get('disk_ceil_gb', 0) - w['disk_used_gb']:.0f}G")
            return out

        # 同样先拼后量：原来 `term_width >= 60` 是拿【字符数】当【显示宽度】用，
        # 中文标签一个字占 2 列，60 列下这行实际 64–65 列，必折行。
        core = _env_line(w.get("disk_pct") is not None)
        if _dwidth(core) > term_width:
            core = _env_line(False)          # 磁盘次要，放不下就丢
        lines.append(_dim(core, color))
    return lines


def _alloc_widths(avail: int, cols: list[tuple[int, int]]) -> list[int]:
    """按优先级给若干列分配宽度。cols 是【优先级降序】的 (最小宽, 期望宽) 列表。

    规则：① 先发每列最小宽（avail 不够发最小宽时，仍按优先级尽量发、低优先列归 0 截断）；
    ② 富余宽度按优先级逐列从"最小"抬到"期望"，高优先列先吃饱再轮到下一列；
    ③ 全部到期望后还有剩余，全部加给第一列（标题），让它吸收所有空隙铺满整行。
    返回各列实际宽度（与 cols 同序）。
    """
    n = len(cols)
    widths = [0] * n
    # ① 发最小宽（按优先级，发到发不动为止）
    remain = avail
    for i, (mn, _want) in enumerate(cols):
        give = min(mn, max(0, remain))
        widths[i] = give
        remain -= give
    # ② 富余从最小抬到期望（高优先先吃饱）
    for i, (mn, want) in enumerate(cols):
        if remain <= 0:
            break
        bump = min(want - widths[i], remain)
        if bump > 0:
            widths[i] += bump
            remain -= bump
    # ③ 还有剩 → 全给第一列（标题吸收所有空隙）
    if remain > 0 and n:
        widths[0] += remain
    return widths


def build_parts(sessions, color: bool, term_width: int,
                link: bool = False, lang: str = "zh") -> tuple[list[str], list[str], list[str]]:
    """构建看板三段：(head, rows, foot)。

    - head：列头 + 分隔线（固定，watch 里不随滚动移动）
    - rows：每会话一行（watch 里放进可滚 viewport；一次性命令全列）
    - foot：分隔线 + "共 N 个" 状态汇总（固定）

    始终 7 列、每条恒一行（不炸行、不丢列）：状态 / 标题 / 分支 / 项目 / 内存 / CPU / 活动。
    标题/项目/分支三列按【优先级】分宽（标题 > 项目 > 分支，见 _alloc_widths）：空间紧时
    先压缩分支、再项目（截断带 …），标题受保护最后才动，且吸收所有富余宽度铺满整行。
    状态/内存/CPU/活动是定宽小列。link=True 把标题包成 OSC 8 超链接；只在 tty 输出开。
    """
    if not sessions:
        return [], [tr(lang, "board.empty")], []

    label_w = 8   # 状态列：圆点(1)+空格(1)+标签。最宽标签 = zh 3 全角(如"无响应""等授权""已中断")=6 列 / en 6 半角(如"quiet?""broken""stuck?")=6 列，+圆点空格=8，正好卡满。
                  # 新增标签须 ≤3 全角 / ≤6 半角，否则 _fit 会截断成 ‹…›（"疑似中断"4 全角曾溢出，已缩为"无响应"）——要更长就在这加宽 label_w。
    # 「说不准」的 ? 后缀会顶破上面那个"正好卡满"，照它自己的说明加宽一列。
    # 只在真有脏行时加，没接线的人才付这一列，接了线的看板宽度一如从前。
    _blind_any = any(getattr(s, "perm_blind", False) for s in sessions)
    if _blind_any:
        label_w += 1
    ago_w = 4     # 活动
    mem_w = 6     # 内存（"999MB"）
    cpu_w = 5     # CPU（"5.4%"）
    # —— 标题/项目/分支三列按【优先级】分配宽度（标题 > 项目 > 分支）——
    # 旧版让分支/项目先按内容吃满（"宿主仓库" 占 18 列），标题只拿剩下的 → 窄屏标题被挤没。
    # 现在反过来：每列先保底最小宽，再按优先级把富余宽往上抬（标题先抬满，再项目，再分支），
    # 剩余空隙全给标题。空间紧时分支/项目被压缩截断（带 …），标题受保护不塌。
    fixed = label_w + mem_w + cpu_w + ago_w + 6  # 6 = 7 列间的 6 个空格
    avail = term_width - fixed                    # 留给 标题+项目+分支 的总宽
    title_want = max(12, min(40, max((_dwidth(_disp_title(s)) for s in sessions), default=12)))
    proj_want = max(4, min(22, max((_dwidth(_project_name(s)) for s in sessions), default=4)))
    br_want = max(4, min(16, max((_dwidth(s.git_branch) for s in sessions), default=4)))
    # 优先级降序：(最小宽, 期望宽)。标题最小 10 护住不塌；分支/项目最小 4（截断也保留几字 + …）。
    title_w, proj_w, br_w = _alloc_widths(
        avail, [(10, title_want), (4, proj_want), (4, br_want)])

    header = (f"{_fit(tr(lang, 'col.state'), label_w)} {_fit(tr(lang, 'col.title'), title_w)} "
              f"{_fit(tr(lang, 'col.branch'), br_w)} {_fit(tr(lang, 'col.proj'), proj_w)} "
              f"{_fit(tr(lang, 'col.mem'), mem_w)} {_fit(tr(lang, 'col.cpu'), cpu_w)} {tr(lang, 'col.ago')}")
    sep = "─" * min(term_width, _dwidth(header) + 2)
    head = [header, sep]

    counts: dict[str, int] = {}
    rows = []
    for s in sessions:
        counts[s.state] = counts.get(s.state, 0) + 1
        ansi = _STATE_COLOR.get(s.state, "")
        dot = _STATE_DOT.get(s.state, "·")
        # ✓ 是【标记】不是状态——挂在标签前面，不替换状态名。
        mark = "✓" if s.manual_done else ""
        # perm_blind 的 ? 同样是【标记不是状态】——不换状态名、不换颜色，只声明
        # 「这一行我判不准」（该项目 hook 没接线，在跑 vs 卡权限分不出来）。
        label = mark + tr(lang, f"state.{s.state}") + ("?" if getattr(s, "perm_blind", False) else "")
        # "● 文字"整体补到 label_w（_fit 含圆点+空格一起算宽，对齐正确）
        label_cell = _fit(f"{dot} {label}", label_w)
        state_cell = f"{ansi}{label_cell}{_RESET}" if color else label_cell
        title_cell = _fit(_disp_title(s), title_w)  # 先按纯文本对齐
        if link:
            title_cell = _osc8(title_cell, s.session_id)  # 再包超链接（不占宽度）
        mem_cell = "—" if not s.pid else "?" if s.rss_mb is None else f"{s.rss_mb:.0f}MB"
        if not s.pid:
            cpu_cell = "—"
        elif s.cpu_pct is None:
            cpu_cell = "…"      # 未采集或首帧无基线
        else:
            cpu_cell = f"{s.cpu_pct:.1f}%"
        rows.append(f"{state_cell} {title_cell} {_fit(s.git_branch, br_w)} "
                    f"{_fit(_project_name(s), proj_w)} {_fit(mem_cell, mem_w)} "
                    f"{_fit(cpu_cell, cpu_w)} {_ago(s.mtime)}")

    order = [INTERRUPTED, THINKING_STALL, TAKEOVER, AWAIT_PERM, PENDING, RUN, STALLED, DONE, UNKNOWN]
    summary = [f"{tr(lang, f'state.{k}')} {counts[k]}" for k in order if counts.get(k)]
    sep_ch = "：" if lang == "zh" else ": "
    foot = [sep, tr(lang, "board.total", n=len(sessions)) + sep_ch + " / ".join(summary)]
    # 接线体检也进 foot，于是一次性表格和 --watch 两张脸都说得出口 ——
    # 只改 webview 等于给命令行留一个一模一样的假绿。
    #
    # 读 `active` 不读 `summary`：只对**现在可能被误读的项目**报警（判据见
    # `session_state.at_risk_cwds_of`）。两张脸同公式、但吃的是各自过滤后的会话集
    # （`--grep`/`--top`/`--window` 默认值两边不同），所以计数可能不一样，见 README 已知局限。
    _w = perm_wiring(perm_wiring_cwds_of(sessions), at_risk_cwds_of(sessions))["active"]
    if _w["unwired"]:
        foot.append(tr(lang, "wiring.unwired", n=_w["unwired"]))
    if _w["silent"]:
        foot.append(tr(lang, "wiring.silent", n=_w["silent"]))
    return head, rows, foot


def build_lines(sessions, color: bool, term_width: int, link: bool = False,
                lang: str = "zh") -> list[str]:
    """一次性命令用：三段拼平（列头 + 全部会话行 + 汇总）。"""
    head, rows, foot = build_parts(sessions, color, term_width, link, lang)
    return head + rows + foot


def render_table(sessions, color: bool, lang: str = "zh") -> None:
    """一次性打印（非 watch 模式用）。顶栏（预算 + WSL 资源）+ 会话表；
    tty 时标题带 OSC 8 超链接（Ctrl+点击跳转）。"""
    width = shutil.get_terminal_size((92, 24)).columns
    bar = top_bar(color, width, lang)
    body = build_lines(sessions, color, width, link=color, lang=lang)
    print("\n".join(bar + ([""] if bar else []) + body))


def _manage_toast(action: str) -> int:
    """管理 toast 开关配置（写 ~/.config/session-board/config.json）。"""
    cur = load_toast_config()
    if action == "status":
        pass  # 只读不改
    elif action == "on":
        cur = {"stop": True, "notification": True}
    elif action == "off":
        cur = {"stop": False, "notification": False}
    elif action == "stop-only":
        cur = {"stop": True, "notification": False}
    elif action == "notify-only":
        cur = {"stop": False, "notification": True}

    if action != "status":
        try:
            save_toast_config(cur["stop"], cur["notification"])
        except Exception as e:
            print(f"写配置失败：{e}", file=sys.stderr)
            return 1

    on = lambda b: "开" if b else "关"
    print(f"toast 通知开关（{CONFIG_PATH}）：")
    print(f"  Stop（会话跑完）       : {on(cur['stop'])}")
    print(f"  Notification（需介入） : {on(cur['notification'])}")
    if action == "status":
        print("\n改：--toast on / off / stop-only / notify-only")
    return 0


def _emit_json(ok: bool, error: "str | None" = None, **extra) -> int:
    """会话管理命令的统一 JSON 输出（VSCode 扩展消费）。返回退出码（ok→0/否→1）。"""
    print(json.dumps({"ok": ok, "error": error, **extra}, ensure_ascii=False))
    return 0 if ok else 1


def _log_done(ids: list) -> None:
    """`--done-many` 落编排决定账；那份文件不在就不记。"""
    try:
        import orch_decisions
    except ImportError:
        return
    for sid in ids:
        orch_decisions.append("done", sid)


def _mark_reports_read(ids: list) -> int:
    """了结即读过回报（0.54.9）：`--done` / `--done-many` 把这几个会话交回的回报记成已读，返回记了几份。
    已读原来只有 `spawn-session.py read` 一个写入口，派出者改用别的办法读回报（11-10总台压缩上下文后改用 `cat`）
    就一份也记不上，了结的会话全因「回报没读」露在车道图里（0.54.8，总台段153行里99行）。记账失败不影响了结本身，
    落进编排记账错误日志。"""
    import session_state as st          # 取模块属性：状态目录由用例重定向
    try:
        return len(orch_store.mark_sessions_read(ids, st.HANDOFF_STATE_DIR))
    except Exception as e:
        orch_store.bookkeeping_error("done-read", f"{type(e).__name__}: {e}", state_dir=st.HANDOFF_STATE_DIR)
        return 0


def _manage_rename(session_id: str, project_dir: str, new_title: str) -> int:
    """改名：往 transcript 追加 custom-title 行。改名安全（不动旧行），不查 live。"""
    ok = rename_session(session_id, project_dir, new_title)
    return _emit_json(ok, None if ok else "rename failed (empty title or transcript missing)")


# ⚠️ 【位置】它必须先于第一个 `@eeg_bypass` 使用点定义。 加 `--sessions` 时
# 这条旁路要登记，而那个函数在原来的定义点之上 —— 于是把定义整体上移到这儿，
# 函数体一个字未改（下面 `_manage_trash_stale` 那处登记照常生效）。
def eeg_bypass(omits: tuple = (), why: str = ""):
    """给「产出会话列表、但不走 `main()` 那条完整 EEG 序列」的旁路做登记。

    **运行期什么都不做。** 它存在的唯一理由是让 `test_eeg_entry_gate.py` 从 AST 读到
    `omits` / `why`,再拿 `omits` 跟**实算出来的差异集合**对账。

    ⚠️ `omits` **不是信息来源,是对账凭据。**「省略了哪几步」本来就是可算的
    (闸自己要从 AST 算出每条路径的实际序列)。让人再手写一份,孤立地看就是本仓被绕过
    五次的那个病:**两份手写的东西可以一起错**。它的价值不在被读,在**被比** ——
    声明对不上实算就红,于是差异一变,人被迫回来重写 `why`;而 `why` 是算不出来的、
    且是针对**当时那个差异**写的,差异变了它就会悄悄变成假话(假绿清单第 12 条)。

    这跟 `_selftest()` 里 groups 表第二列「声明条数 == `_ast_assert_counts()` 实算」
    是同一个形状 —— 那个形状是被五次绕过打磨出来的。

    为什么是装饰器不是单独的 yml/json:① AST 直接可见,不用解文本 ② 就长在旁路函数头上,
    改的人一定看得到 ③ **删函数登记自动消失**,不留死条目 ④ 它就在本文件里,
    不需要给 workflow 另加 `paths:` 条目。
    """
    def _deco(fn):
        fn._eeg_omits = tuple(omits)
        fn._eeg_why = why
        return fn
    return _deco


def _parse_key_spec(spec: str) -> tuple:
    """把 `"sid:proj,sid:proj,..."` 解析成 `[(sid, proj), ...]`,并回报解析不了的片段。

    格式**照抄 `--trash-many`,不新造**(那边先 `split(",")` 再 `partition(":")`)。
    `:` 从左切是安全的:session_id 是 UUID,永远不含 `:`。

    ## ⚠️⚠️ 这个格式表达不了含逗号的 `project_dir`,而那是合法值

    **上一版这里写着「逗号安全性由归属索引的入口校验保证」——
    那句话是错的**,`--sessions` 根本不经过那道校验(它接受任意键,不只是索引里有的)。
    独立对抗复核实测出了后果,而且比"取不到"严重得多:

        目录 `proj,with,comma` 与目录 `proj` 同时存在,两边都有会话 `target`
        --sessions="target:proj,with,comma"
          → 切成 ["target:proj", "with", "comma"]
          → **返回了 `proj` 目录里那条**(内容完全不同的另一个会话),`ok:true`

    调用方点了 A,拿回来一个长得很像的 B,**没有任何报错**。
    (project_dir 的 slug 规则只把 `/` 和 `.` 换成 `-`,逗号原样保留,所以这不是
    不可能发生的输入。)

    ## ⇒ 有任何一个片段切不出复合键,**整批拒绝**

    这与「找不到的进 `missing[]`、不整批失败」不冲突 —— 那条讲的是**数据状态**
    (会话被归档了、没找到),而片段切不出来是**调用方把参数拼坏了**,两回事。
    参数坏了还继续按残片取数,交出去的就是一份看着成功、其实答非所问的结果。
    `--trash-many` 那边对坏片段直接 `continue` 静默丢弃,是因为**删除少删一个是
    安全侧**;取数不是。同一个写法,两个场景里的安全方向相反。
    """
    keys, bad = [], []
    for part in (spec or "").split(","):
        part = part.strip()
        if not part:
            continue
        sid, sep, proj = part.partition(":")
        if not sep or not sid.strip() or not proj.strip():
            bad.append(part)
            continue
        keys.append((sid.strip(), proj.strip()))
    return keys, bad


@eeg_bypass(
    omits=("finalize_snapshot",),
    why="它【不能】要 —— finalize_snapshot 会按最终状态重排,而调用方是按名字点的单,"
        "给进来的顺序才是它要的顺序。两个回填照常调。"
        "(它原本还会按「关 tab 忽略名单」丢弃会话 —— 点名要的那条被静默丢掉、"
        "而且连报都不报,那是此处最初绕开它的头号理由;那整套 2026-09-15 已随"
        " v0.7.26 删掉,不再是理由,但重排这条一直都在。)")
def _manage_sessions(spec: str, idle_min: int) -> int:
    """`--sessions="sid:proj,..."`:按复合键精确取数,给协作层用。

    ## 与 `--json` 的三点差异,每一点都是有意的

    ① **不走 `--window` / `--top`**。那两个默认值(24 小时 / 30 条)是「绑着的会话
       凭空消失」那类事故的成因,而协作层一个事项底下的会话可能三周没动过。
       (⚠️ 这里说的是 **CLI flag 的默认值**;`iter_sessions()` 那个函数签名上的
       `top` 默认是 15,两个数不一样,别混。上一版这里写了 15 —— 独立复核逮到。)
    ② **不去重**。`iter_sessions` 会把 graft 出来的同一 sid 两份挑掉一份;调用方
       明确点名了是哪个目录的那一份,替它做主是错的。取数走 `sessions_by_key()`。
    ③ **⛔ 不按最终状态重排**。调用方是按名字点的单,给进来的顺序才是它要的顺序;
       finalize 会重排,把协作层已经排好的卡片顺序打乱。
       (⚠️【2026-09-23 改写,】本条原先写的是「不跑 `_drop_ignored`」——
       「你要的这条在忽略名单里所以不给你」确实是最典型的静默丢数据,也确实是
       当初绕开 finalize 的头号理由。但那个符号连同「关 tab 忽略名单」整套
       已随 (v0.7.26)删掉、全仓命中为 0。**理由少了一条,不是没有理由**。)

    找不到的进 `missing[]` **带 `reason`**,整批不失败:协作层要的是优雅降级,
    一个会话被归档不该让整个事项的卡片渲染不出来。
    """
    keys, bad = _parse_key_spec(spec)
    # ⚠️ 【坏片段 = 整批拒绝,不是记进 missing 继续取数】详见 `_parse_key_spec` 的
    # docstring:含逗号的 project_dir 会被切碎,而残片可能**恰好命中另一个真实目录**,
    # 于是调用方点了 A、拿回一个长得很像的 B 且 `ok:true`。参数坏了就该整批红。
    if bad:
        return _emit_json(
            False,
            f"--sessions 有 {len(bad)} 个片段切不出 <会话ID>:<目录名>:{bad!r}。"
            f"整批拒绝 —— 残片可能命中另一个真实目录,交出去的会是看着成功、"
            f"其实答非所问的结果。(注意:本格式表达不了含逗号的目录名)",
            missing=[{"session_id": p, "project_dir": "", "reason": "bad_key"}
                     for p in bad])
    if not keys:
        return _emit_json(False, '--sessions=<sid:proj,...> 解析后是空的')

    found, missing = sessions_by_key(keys, idle_min)

    # 回填得与 `--json` 同形,否则协作层拿到的是缺字段的半成品。
    # ⚠️ 这里【没有】走 `finalize_snapshot()`(它会按最终状态重排,见上面③)。
    _enrich_proc(found, cpu_sample_sec=_ONESHOT_CPU_SAMPLE_SEC)
    _enrich_teammates(found, idle_min)

    # 费用：**只对真正命中的会话算**。给 missing 的键也算一遍会得到一堆 $0，
    # 而「归档了所以没算」与「真的没花钱」在界面上是两句完全不同的话（见 §4.5：
    # 用户只是清理了一下已完成的会话，事项总花费就无声缩水）。
    est = estimate_sessions_usage([(s.session_id, s.project_dir) for s in found])
    rows = []
    for s in found:
        d = s.as_dict()
        d["cost_usd"] = est["per"][(s.session_id, s.project_dir)]["cost_usd"]
        rows.append(d)
    return _emit_json(True, None, sessions=rows, missing=missing,
                      total=est["total"], cost_meta=est["meta"])


# —— 巡检摘要——
# 编排会话下面每条线停在哪，给看板段头（「N条线 · K条没了结」「等你拍板N」）与编排会话的 `/orchestrate` 用。
# 口径只在这里：TS 不再自己数（`laneOrchChunk` 原来那段删了）。吃 `--json-full` 输出的同一份行与 `work` 块，
# 所以看板里的摘要是扩展传 `--top` 截过的那几行；`--orch-digest` 默认不限窗口与条数。
# 状态按先后取第一个命中（5b第2条，「已了结」挪到最前：人点过✓或静音的线就是拍过板了，
# 不该还列在「等你拍板」里）：
# 0.33.0：加 waiting（回报「等外部」）、dropped（回报「无事了结」）；0.34.0加 spinning（在跑却原地打转）
# 宿主仓库 ：加 env_stop（环境停机打断、还没被 `spawn-session.py revive` 处理），排在running之后：停机后要先续
ORCH_STATES = ("closed", "running", "dispatch_blocked", "env_stop", "spinning", "decide", "waiting", "unfinished", "no_report", "dropped",
               "done")
# 末棒的判定说了算时，判定 → 线的状态（判定失败不改，照回报与进程定）
_VERDICT_STATE = {"等拍板": "decide", "未完成": "unfinished", "完成": "done"}
_BLOCKER_HEAD = REPORT_BLOCKER_HEAD     # 编排数据的常量表在 session_state
_SENTENCE_END = "。！？!?"


def open_tab_sessions(state_dir: "str | None" = None) -> "set | None":
    """VS Code里开着标签页的会话ID：读鸡排哥扩展宿主写的 `open-tabs/*.json`（格式SSOT在 `tools/spawn-session.py`
    文件头）。一个文件都没有返回 None（看不到标签页）；读不了的那份跳过（这里只是显示，挡续跑的是 spawn-session）。"""
    d = os.path.join(state_dir or HANDOFF_STATE_DIR, OPEN_TABS_DIR)
    try:
        names = [n for n in os.listdir(d) if n.endswith(".json")]
    except OSError:
        return None
    if not names:
        return None
    out: set = set()
    for n in names:
        try:
            with open(os.path.join(d, n), encoding="utf-8") as fh:
                ss_ = json.load(fh).get("sessions")
            out.update(x for x in ss_ if isinstance(x, str))
        except Exception:
            continue
    return out


def report_blocker(path: str) -> str:
    """回报里「## 没做完与阻塞」一节的第一句（去掉列表符号，截到第一个句号或160字）；没有这一节返回空串。
    第一行以冒号结尾时把后面的列表项接上，用「；」连，同样截到160字。"""
    try:
        with open(path, encoding="utf-8", errors="ignore") as fh:
            lines = fh.read(64 * 1024).splitlines()
    except OSError:
        return ""
    try:
        i = next(k for k, ln in enumerate(lines) if ln.strip() == _BLOCKER_HEAD)
    except StopIteration:
        return ""
    got: list = []
    for ln in lines[i + 1:]:
        t = ln.strip()
        if t.startswith("#"):
            break
        t = re.sub(r"^(?:[-*+]|\d+[.、)])\s*", "", t).strip()
        if not t:
            continue
        cut = min((t.find(c) for c in _SENTENCE_END if c in t), default=-1)
        got.append(t[:cut + 1] if cut >= 0 else t)
        if not got[0].endswith(("：", ":")) or len("".join(got)) >= 160:
            break
    t = got[0] + "；".join(x.rstrip("。；;") for x in got[1:]) if got else ""
    t = t.replace("**", "")
    return t if len(t) <= 160 else t[:159] + "…"


# 只从任务标记和回报事实派生，不从会话标题猜测；前端只消费presence。
_PRESENCE_ACTOR_RE = re.compile(r"用户|本人|你|\byou(?:r)?\b", re.I)
_PRESENCE_ACTION_RE = re.compile(r"扫码|扫描二维码|登录|登陆|device[ _-]?code|设备(?:代码|码)|scan.{0,12}QR|\bsign[ -]?in\b|\blog[ -]?in\b", re.I)
_PRESENCE_WAIT_RE = re.compile(r"等待?|需要|请|须|待|\b(?:wait|need|require)\w*\b", re.I)
_PRESENCE_RESOLVED_RE = re.compile(r"无需|不需要|不必|已完成|已扫码|已登录|\b(?:already|no need)\b", re.I)


def presence_reason(s, row: dict) -> str:
    """需要本人在场的本机会话：实时跟会，或当前等外部回报明确要求本人扫码、登录、device code授权。
    不改状态或bucket；已了结、旧回报后又收到人话的会话不收。关键词判定可能漏掉未注明操作者的回报。
    """
    if row.get("bucket") == BUCKET_DONE:
        return ""
    if row.get("live") and meeting_session(s):
        return "meeting"
    if (row.get("bucket") != "ready" or s.report_status != REPORT_WAITING
            or not s.report_mtime or s.last_human_ts > s.report_mtime):
        return ""
    blocker = report_blocker(s.report_path)
    if (not _PRESENCE_RESOLVED_RE.search(blocker) and _PRESENCE_WAIT_RE.search(blocker)
            and _PRESENCE_ACTOR_RE.search(blocker) and _PRESENCE_ACTION_RE.search(blocker)):
        return "auth"
    return ""


def board_rows(sessions: list, billing_pools=None) -> list:
    """完整看板的可选展示标记；原始会话状态与传输白名单不变。"""
    rows = []
    for s in sessions:
        row = s.as_dict()
        reason = presence_reason(s, row)
        if reason:
            row["presence"] = reason
        if not row.get("peer") and isinstance(billing_pools, dict) and s.session_id in billing_pools:
            row["billing_pool"] = billing_pools[s.session_id]
        rows.append(row)
    return rows


# —— 拍板清单——
# 编排会话每轮Step 2把要事整份写进 `<根>/handoffs/orch-asks.json`（根同 `work_summary()["root"]`，没有工作数据目录时是本机根）：
#   {"at": 写入时刻, "orch": 写的那个编排会话, "asks": [{"id", "title", "ask", "options": [...], "recommend", "sids": [...], "pr"}],
#    "seen": [...]}
# `sids` 是这件事涉及的会话（PR那种可以为空），`seen` 是这一轮看过、有意没列进清单的会话（等名额下一轮派的、开着标签页不碰的、
# 核过不用你定的）。格式只在这里：写走 `--orch-asks-write`（stdin给JSON，校验不过当场报错、不落盘），读走 `orch_asks`。
# 段头「等你拍板N」= 清单件数 + 新冒出来的等拍板（既不在哪件的 sids 里、也不在 seen 里；线按 members，任一成员在就算看过）。
# 文件没有、坏了、格式不对：退回按会话数（多报不少报）。会话ID可以写前缀（至少8位），按前缀认。
# 每件可选 `group`：事务组slug；给了组名单（`orch_groups` 的slug）时不在名单里的降级为直管（去掉这个键），不报错。
_ASK_KEYS = ("id", "title", "ask", "options", "recommend", "sids", "pr", "group")


def orch_asks_path(root: str) -> str:
    return os.path.join(root, "handoffs", ORCH_ASKS_NAME) if root else ""


def orch_asks_check(doc, groups: "set | None" = None) -> "tuple[dict | None, str]":
    """校验一份拍板清单，返回 `(规整后的清单, "")` 或 `(None, 哪里不对)`。`at`、`orch` 由写入方补，这里不要求。
    `groups` 是现有事务组的slug集合；None 表示不核（`group` 只要写法对就留着）。"""
    if not isinstance(doc, dict) or not isinstance(doc.get("asks"), list):
        return None, "顶层要是 {\"asks\": [...], \"seen\": [...]}"
    asks, ids = [], set()
    for i, a in enumerate(doc["asks"]):
        if not isinstance(a, dict):
            return None, f"asks[{i}] 不是对象"
        if not str(a.get("id") or "").strip() or not str(a.get("title") or "").strip():
            return None, f"asks[{i}] 缺 id 或 title"
        if a["id"] in ids:
            return None, f"asks[{i}] 的 id 重复：{a['id']}"
        ids.add(a["id"])
        for k in ("options", "sids"):
            if not isinstance(a.get(k, []), list) or not all(isinstance(x, str) for x in a.get(k, [])):
                return None, f"asks[{i}].{k} 要是字符串数组"
        bad = [x for x in a.get("sids", []) if len(x.strip()) < 8]
        if bad:
            return None, f"asks[{i}].sids 里的会话ID至少写8位：{bad}"
        pr = a.get("pr")
        if pr not in (None, "") and not (isinstance(pr, int) or (isinstance(pr, str) and pr.lstrip("#").isdigit())):
            return None, f"asks[{i}].pr 要是PR号：{pr!r}"
        g = a.get("group")
        if g not in (None, "") and not (isinstance(g, str) and GROUP_SLUG_RE.fullmatch(g)):
            return None, f"asks[{i}].group 要是事务组slug（小写字母、数字、连字符）：{g!r}"
        asks.append({"id": str(a["id"]), "title": str(a["title"]), "ask": str(a.get("ask") or ""),
                     "options": [str(x) for x in a.get("options", [])], "recommend": str(a.get("recommend") or ""),
                     "sids": [x.strip().lower() for x in a.get("sids", [])],
                     "pr": int(str(pr).lstrip("#")) if pr not in (None, "") else None})
        if g and (groups is None or g in groups):
            asks[-1]["group"] = g
    seen = doc.get("seen", [])
    if not isinstance(seen, list) or not all(isinstance(x, str) and len(x.strip()) >= 8 for x in seen):
        return None, "seen 要是会话ID数组（每个至少8位）"
    return {"asks": asks, "seen": [x.strip().lower() for x in seen]}, ""


# —— 待决文件——
# 待你决定的事的SSOT：`<根>/handoffs/pending-decisions.md`（文件名可在 `<根>/handoffs/orch-brief.json` 的 `pending` 改）。
# 编排会话直接改文件；简报从字段拼三行，看板与日结沿用原始条目。
# 一个 `## ` 标题是一件，下一行注释为元数据；键以PENDING_META_KEYS为准，id必填。
# 正文为 `- **标签**：内容`，原必填标签见PENDING_REQUIRED，新字段见PENDING_BRIEF_REQUIRED，迁移期只提醒。
# 别的标签照留。`草稿块` 那一条的行内代码若是 `outbound-ledger.py block …`，简报出的时候当场重印（`orch_patrol.py`）。
# 有待决文件时 `orch_asks` 从它解析（键同 `orch_asks_check` 的输出），`orch-asks.json` 只读 `seen`；没有待决文件一切照旧。
ORCH_BRIEF_CONFIG = "orch-brief.json"
ORCH_DECIDED_NAME = orch_store.ORCH_DECIDED_NAME
ORCH_REMINDERS_NAME = orch_store.ORCH_REMINDERS_NAME
PENDING_DEFAULT = "pending-decisions.md"
ORCH_BRIEF_TZ = "Asia/Shanghai"
PENDING_REQUIRED = ("背景", "为什么要你定", "推荐", "怎么回")
PENDING_META_KEYS = ("id", "sids", "pr", "group", "since", "class", "impact", "gate", "who", "due", "snooze", "wait", "recheck")
PENDING_BRIEF_REQUIRED = ("一句话", "口令")


def brief_waiting(item: dict, now: float) -> bool:
    """等待卡：带wait、复查日未到。简报（orch_patrol）与看板段头的件数共用这一个判法，复查日前两边都不算进待决件数。"""
    return bool(item.get("wait") and (not item.get("recheck") or now < item["recheck"]))
# 要他本人动手的件（考试、登录、转发、签字、报名）：写了「动手」就必须同写全称、直达链接与一句「这是什么」，
# 按他第一次听说来写；简报里这一行不计入字数闸（`orch_patrol.brief_body_chars`）。
PENDING_ACTION_KEY = "动手"
PENDING_ACTION_REQUIRED = ("全称", "链接", "这是什么")
PENDING_ACTION_LINK_RE = re.compile(r"^https?://[^\s\u3000-\u303f\uff00-\uffef]+$")   # 尾部带中文标点的不算直达链接
PENDING_ACTION_LIMITS = {"动手": 10, "全称": 40, "这是什么": 60, "链接": 200}   # 该行不计字数闸，靠各项上限保持短
PENDING_BRIEF_STRICT = False
PENDING_GATES = ("redline", "solo", "direction", "identity", "person", "compliance")
# 简报表头下的总数行按gate数「要你本人」的四类（：只有登录与本人动手、合规流程与定级、§3红线、具体同事的去留
# 留给他本人，其余由总台代定、办掉或撤卡）；元组顺序即展示顺序。direction、identity与没写gate的不算本人件。
PENDING_GATE_TALLY = (("solo", "登录"), ("compliance", "合规"), ("redline", "红线"), ("person", "同事"))
BRIEF_BODY_MAX = 900
BRIEF_SHOWN_MAX = 7
BRIEF_AGING_SLOTS = 2
BRIEF_DRAFT_MAX = 2
BRIEF_BACKLOG_WARN = 14
BRIEF_PENDING_WARN = 8
BRIEF_FACT_MAX = 45
BRIEF_TALLY_FACT_MAX = 30   # 总数行下逐条列本人件的一句话上限；这几行不计入字数闸
BRIEF_RECOMMEND_MAX = 30
BRIEF_REPLY_MAX = 24
BRIEF_DECIDED_MAX = 100
BRIEF_DELIVERY_MAX = 36   # 待看清单每项目录名的上限；整节保留总数、至多7行与余数
BRIEF_ANOMALY_MAX = 60
BRIEF_ANOMALY_LINES = 2
BRIEF_PROMOTE_AFTER = 3
BRIEF_AGING_MISS = 2
BRIEF_DEDUP_SEC = 4 * 3600
BRIEF_NUMBER_RETENTION = 14 * 86400
BRIEF_NUMBER_MAX = orch_store.REMINDER_NUMBER_MAX
BRIEF_DUE_SEC = 24 * 3600
BRIEF_STANDING_WINDOW_SEC = 14 * 86400
BRIEF_STANDING_MIN = 3
PENDING_ITEM_WARN = 1500


def brief_first_sentence(value: str) -> str:
    return re.split(r"[。！？!?\n]", str(value or ""), maxsplit=1)[0].strip()


def orch_brief_classes(root: str) -> "tuple[list, str]":
    """分类独立软校验；坏classes不能让orch_state_files拒绝其他状态。"""
    try:
        with open(os.path.join(root, "handoffs", ORCH_BRIEF_CONFIG), encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return [], ""
    classes = raw.get("classes", []) if isinstance(raw, dict) else []
    seen = set()
    if isinstance(classes, list):
        for item in classes:
            if (not isinstance(item, dict) or not isinstance(item.get("slug"), str)
                    or not GROUP_SLUG_RE.fullmatch(item["slug"]) or item["slug"] in seen
                    or not isinstance(item.get("name"), str) or not item["name"].strip()
                    or any(not isinstance(item.get(k, []), list)
                           or any(not isinstance(v, str) or not v.strip() for v in item.get(k, []))
                           for k in ("groups", "keywords"))):
                break
            seen.add(item["slug"])
        else:
            return classes, ""
    return [], "classes格式错误：退回空分类表；每项需唯一slug、显示名name及groups/keywords字符串数组"

PENDING_STALE_DAYS = 3
_PENDING_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,47}")
_PENDING_HEAD_RE = re.compile(r"^##\s+(.+?)\s*$")
_PENDING_META_RE = re.compile(r"^\s*<!--(.*?)-->\s*$")
_PENDING_FIELD_RE = re.compile(r"^\s*[-*]\s+(?:\*\*)?([^*：:\n]{1,24}?)(?:\*\*)?\s*[：:]\s*(.*)$")
_PENDING_NUM_RE = re.compile(r"^\d+[a-z]?\s*[.、．]\s*")
PENDING_DRAFT_RE = re.compile(r"`([^`]*\boutbound-ledger\.py\s+block\b[^`]*)`")
# 提醒（不拦）：指回别处让人去翻、用内部编号指代事情
_PENDING_LINT = (
    (re.compile(r"见上一?条|同上|详见|见回报|见前面|如前所述"), "指回别处让人去翻"),
    (re.compile(r"(?<![A-Za-z])plan\s*\d{2,4}(?!\d)", re.I), "用plan编号指代事情"),
    (re.compile(r"§\s*\d"), "用章节号指代事情"),
)
# 向本人要资料要先查工作数据目录：身份证号、出生日期、党派这些他早给过，工作根 `contacts/` 的通讯录与以往填表材料里都有，
# 写卡的线不查就问，同一类事已经是第二次。只扫向他要东西的条目（标签含 PENDING_SELF_ASK_LABELS 之一），背景里交代、推荐里写明
# 拿哪份现成资料填都不算要。撞到词就要求同一件里有一条 `- **本人资料已查**：<查过的路径>，缺<项>`；都查到了就不该再问。
# 词只收本人登记项的窄说法：「地址」「电话」「邮箱」太宽（邮箱地址、电话会议、发到哪个邮箱），收住址、手机号、电话号码；
# 「党派」「党员」单用会撞上「以你的名义发给党派同志」（待决文件496个历史版本里的两次误拦），收党派身份、是否入党这类问身份的说法。
PENDING_SELF_INFO_WORDS = ("身份证", "证件号", "出生日期", "出身日期", "生日", "年薪", "月薪", "薪资", "薪酬", "工资",
                           "手机号", "电话号码", "住址", "家庭地址", "通讯地址", "学历", "毕业院校", "政治面貌",
                           "党派身份", "党员身份", "是否入党", "已入党", "民族", "婚姻", "护照", "银行卡")
PENDING_SELF_ASK_LABELS = ("要你定", "选项", "怎么回")
PENDING_SELF_CHECKED = "本人资料已查"
_PENDING_SELF_INFO_RE = re.compile("|".join(map(re.escape, PENDING_SELF_INFO_WORDS)))
_PENDING_PATH_RE = re.compile(r"[\w.-]+/")


def orch_brief_config(root: str) -> "tuple[dict, str]":
    """`<根>/handoffs/orch-brief.json` → `({pending, name, tz}, 错误)`。没有这个文件是缺省值、不算错；写坏了照缺省出并返回错误。"""
    cfg, _ = orch_brief_check({})
    if not root:
        return cfg, ""
    path = os.path.join(root, "handoffs", ORCH_BRIEF_CONFIG)
    try:
        with open(path, encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError:
        return cfg, ""
    except (OSError, ValueError) as e:
        return cfg, f"{ORCH_BRIEF_CONFIG} 读不了：{e}"
    return orch_brief_check(raw)


def orch_brief_check(raw) -> "tuple[dict, str]":
    """简报配置的内容校验；读文件与补推快照共用。"""
    cfg = {"pending": PENDING_DEFAULT, "name": "", "tz": ORCH_BRIEF_TZ}
    if not isinstance(raw, dict):
        return cfg, f"{ORCH_BRIEF_CONFIG} 顶层要是对象"
    errs = []
    pend = raw.get("pending", cfg["pending"])
    if isinstance(pend, str) and re.fullmatch(r"[^/\\]+\.md", pend.strip()):
        cfg["pending"] = pend.strip()
    else:
        errs.append(f"pending 要是 handoffs/ 下的一个 .md 文件名：{pend!r}")
    for k in ("name", "tz"):
        v = raw.get(k, cfg[k])
        if isinstance(v, str):
            cfg[k] = v.strip() or cfg[k]
        else:
            errs.append(f"{k} 要是字符串")
    try:
        from zoneinfo import ZoneInfo
        ZoneInfo(cfg["tz"])
    except Exception:
        errs.append(f"tz 认不出：{cfg['tz']!r}")
        cfg["tz"] = ORCH_BRIEF_TZ
    return cfg, "；".join(errs)


def orch_pending_path(root: str) -> str:
    return os.path.join(root, "handoffs", orch_brief_config(root)[0]["pending"]) if root else ""


def orch_state_files(root: str) -> list[str]:
    """要持久化的编排状态路径。配置写错就拒绝，不能悄悄改用缺省待决文件名。"""
    if not root:
        return []
    cfg, err = orch_brief_config(root)
    if err:
        raise ValueError(err)
    return [os.path.join(os.path.realpath(root), "handoffs", name) for name in
            (cfg["pending"], ORCH_TIMERS_NAME, ORCH_BRIEF_CONFIG, ORCH_ASKS_NAME, ORCH_DECIDED_NAME, ORCH_REMINDERS_NAME)]


def _pending_since(v: str, tz: str) -> "int | None":
    """`2026-11-06 09:10`（按 `tz`）或带时区的ISO → epoch秒；认不出 None。"""
    from datetime import datetime as _dt
    v = v.strip()
    try:
        d = _dt.fromisoformat(v.replace(" ", "T", 1) if re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?", v) else v)
    except ValueError:
        return None
    if d.tzinfo is None:
        try:
            from zoneinfo import ZoneInfo
            d = d.replace(tzinfo=ZoneInfo(tz))
        except Exception:
            return None
    return int(d.timestamp())


def orch_pending_parse(text: str, tz: str = ORCH_BRIEF_TZ, groups: "set | None" = None) -> dict:
    """解析待决文件 → `{"items": [...], "errors": [...], "warnings": [...], "intro": 第一件之前的行}`。
    每件：`id title line since sids pr group fields body drafts`；`line` 是标题的行号（从1起），`fields` 是 `{标签: 内容}`，
    `body` 是标题之后、下一件之前的原文行（不含元数据注释），`drafts` 是草稿块条目里的 `outbound-ledger.py block` 命令。
    错（缺id、id重复、元数据写法不对、缺必填标签）进 `errors`，提醒（指回别处、内部编号）进 `warnings`，每条带件的id或行号。
    出错的件照样列进 `items`：计数宁可多不可少。"""
    lines = str(text or "").splitlines()
    items, errors, warnings, intro = [], [], [], []
    cur = None
    for i, ln in enumerate(lines, 1):
        m = _PENDING_HEAD_RE.match(ln)
        if m:
            raw_title = m.group(1).strip()
            cur = {"id": "", "title": _PENDING_NUM_RE.sub("", raw_title) or raw_title, "line": i, "since": None,
                   "sids": [], "pr": None, "group": "", "class": "", "impact": "M", "gate": "", "who": "",
                   "due": None, "snooze": None, "wait": "", "recheck": None, "fields": {}, "body": [], "drafts": [], "_meta": False, "_last": None}
            items.append(cur)
            continue
        if cur is None:
            intro.append(ln)
            continue
        mm = _PENDING_META_RE.match(ln)
        if mm and not cur["_meta"] and not any(x.strip() for x in cur["body"]):
            cur["_meta"] = True
            for part in re.split(r"[·|;；]", mm.group(1)):
                if not part.strip():
                    continue
                k, sep, v = part.partition(":")
                if not sep:
                    k, sep, v = part.partition("：")
                k, v = k.strip().lower(), v.strip()
                if not sep or k not in PENDING_META_KEYS:
                    errors.append(f"第{i}行元数据「{part.strip()[:30]}」认不出：只认 {'、'.join(PENDING_META_KEYS)}，写成 键: 值，用 · 隔开")
                    continue
                if k == "id":
                    cur["id"] = v
                elif k == "sids":
                    cur["sids"] = [x.strip().lower() for x in re.split(r"[,，\s]+", v) if x.strip()]
                elif k == "pr" and v:
                    if v.lstrip("#").isdigit():
                        cur["pr"] = int(v.lstrip("#"))
                    else:
                        errors.append(f"第{i}行 pr 要是PR号：{v!r}")
                elif k == "group" and v:
                    if GROUP_SLUG_RE.fullmatch(v):
                        cur["group"] = v
                    else:
                        errors.append(f"第{i}行 group 要是事务组slug（小写字母、数字、连字符）：{v!r}")
                elif k in ("class", "impact", "gate", "who", "wait"):
                    cur[k] = v
                    if k == "impact" and v not in ("H", "M", "L"):
                        warnings.append(f"第{i}行impact只认H/M/L，按M处理")
                        cur[k] = "M"
                    if k == "gate" and v not in PENDING_GATES:
                        warnings.append(f"第{i}行gate取值认不出")
                elif k in ("due", "snooze", "recheck") and v:
                    pattern = r"\d{4}-\d\d-\d\d \d\d:\d\d" if k == "due" else r"\d{4}-\d\d-\d\d"
                    cur[k] = _pending_since(v, tz) if re.fullmatch(pattern, v) else None
                    if cur[k] is None:
                        warnings.append(f"第{i}行{k}日期认不出：{v!r}")
                elif k == "since" and v:
                    cur["since"] = _pending_since(v, tz)
                    if cur["since"] is None:
                        errors.append(f"第{i}行 since 认不出：{v!r}（写 2026-11-06 09:10 或带时区的ISO）")
            continue
        if mm and re.match(r"\s*id\s*[:：]", mm.group(1)):
            # id注释没被当元数据收：这一件的标题行漏了，注释和后面的条目会并进上一件，计数与记账都对不上
            warnings.append(f"第{i}行是id注释，但「{cur['title'][:20]}」（第{cur['line']}行）已有元数据或正文：id注释多于标题，"
                            "多半漏了这一件的 `## ` 标题行，补上，否则它并进上一件")
        cur["body"].append(ln)
        fm = _PENDING_FIELD_RE.match(ln)
        if fm:
            label = fm.group(1).strip()
            cur["fields"][label] = fm.group(2).strip()
            cur["_last"] = label
            if "草稿块" in label:
                cur["drafts"] += PENDING_DRAFT_RE.findall(fm.group(2))
        elif cur["_last"] and ln.strip() and (ln.startswith("  ") or ln.startswith("\t")):
            cur["fields"][cur["_last"]] += "\n" + ln.strip()     # 条目的续行
    seen_ids = set()
    for it in items:
        where = f"「{it['title'][:20]}」（第{it['line']}行）"
        if not it["id"]:
            errors.append(f"{where}缺id：标题下一行写 <!-- id: 短名 -->")
        elif not _PENDING_ID_RE.fullmatch(it["id"]):
            errors.append(f"{where}的id只能用字母、数字、点、下划线与连字符：{it['id']!r}")
        elif it["id"] in seen_ids:
            errors.append(f"{where}的id重复：{it['id']}")
        seen_ids.add(it["id"])
        if any(len(x) < 8 for x in it["sids"]):
            errors.append(f"{where}的sids每个至少写8位")
        if it["group"] and groups is not None and it["group"] not in groups:
            it["group"] = ""              # 组被删了降级为直管，同拍板清单
        labels = list(it["fields"])
        miss = [r for r in PENDING_REQUIRED
                if not any((r in lb) if r == "推荐" else (lb == r) for lb in labels)]
        if miss:
            errors.append(f"{where}缺必填条目：{'、'.join(miss)}（写成 - **标签**：内容）")
        asks = "\n".join(v for k, v in it["fields"].items() if any(x in k for x in PENDING_SELF_ASK_LABELS))
        ask_hits = list(dict.fromkeys(_PENDING_SELF_INFO_RE.findall(asks)))
        checked = it["fields"].get(PENDING_SELF_CHECKED)
        if ask_hits and checked is None:
            errors.append(f"{where}向本人要资料（{'、'.join(ask_hits)}）却没写「{PENDING_SELF_CHECKED}」：先查工作根 contacts/ 的通讯录"
                          f"与以往填表材料，查不到的才问，并加一条 - **{PENDING_SELF_CHECKED}**：<查过的路径>，缺<项>")
        elif checked is not None:
            if not _PENDING_PATH_RE.search(checked):
                errors.append(f"{where}的「{PENDING_SELF_CHECKED}」没写查过的路径（如 contacts/people.json）")
            if "缺" not in checked:
                errors.append(f"{where}的「{PENDING_SELF_CHECKED}」没写缺哪项（写成 <路径>，缺<项>）；都查到了就别问")
        extra = [r for r in PENDING_BRIEF_REQUIRED if not it["fields"].get(r)]
        if not it.get("gate"):
            extra.append("gate")
        if extra:
            (errors if PENDING_BRIEF_STRICT else warnings).append(f"{where}缺新字段：{'、'.join(extra)}，请补全；当前按存量卡退化显示")
        action_err = pending_action_problem(it["fields"])
        if action_err:
            warnings.append(f"{where}{action_err}")
        if not it.get("who") and not it.get("due"):
            warnings.append(f"{where}缺who与due：需写谁在等或截止时刻")
        rec = next((v for k, v in it["fields"].items() if "推荐" in k), "")
        for label, value, limit in (("一句话", it["fields"].get("一句话", ""), BRIEF_FACT_MAX),
                                     ("推荐首句", brief_first_sentence(rec), BRIEF_RECOMMEND_MAX),
                                     ("口令", it["fields"].get("口令", ""), BRIEF_REPLY_MAX)):
            if len(''.join(value.split())) > limit:
                warnings.append(f"{where}{label}超过{limit}字，简报会截断")
        if re.match(r"^(先放着|暂缓|等|暂不|维持)", rec):
            warnings.append(f"{where}推荐是等待，应写wait与recheck，保留为等待项")
        if it["fields"].get("交付物") and not os.path.isabs(it["fields"]["交付物"]):
            warnings.append(f"{where}交付物需写容器中的绝对路径")
        if bool(it.get("wait")) != bool(it.get("recheck")):
            warnings.append(f"{where}wait与recheck需同写")
        body = "\n".join(it["body"])
        if len(''.join(body.split())) > PENDING_ITEM_WARN:
            warnings.append(f"{where}正文超过{PENDING_ITEM_WARN}字，建议拆清单个决定")
        for rx, why in _PENDING_LINT:
            hit = rx.search(it["title"] + "\n" + body)
            if hit:
                warnings.append(f"{where}{why}：「{hit.group(0)}」，把那件事在这里写全")
        it.pop("_meta"), it.pop("_last")
    return {"items": items, "errors": errors, "warnings": warnings, "intro": intro}


def pending_action_problem(fields: dict, short: bool = False) -> str:
    """要他动手的件缺全称、直达链接或「这是什么」、或某项超长时返回原因，没写「动手」或合格返回空串。
    `short` 给简报「四、异常」用（那里每行只留约60字）；待决文件检查与 `--orch-pending-add` 用带做法的长句。"""
    if not (fields.get(PENDING_ACTION_KEY) or "").strip():
        return ""
    miss = [k for k in PENDING_ACTION_REQUIRED if not (fields.get(k) or "").strip()]
    if miss:
        return (f"要他动手却缺{'、'.join(miss)}" if short else
                f"要他动手（{fields[PENDING_ACTION_KEY].strip()}）却缺{'、'.join(miss)}：按他第一次听说来写，补全称、直达链接与一句「这是什么」")
    if not PENDING_ACTION_LINK_RE.match(fields["链接"].strip()):
        return "要他动手的链接不是直达链接" if short else "要他动手的「链接」要写成一个 http(s) 直达链接，不写入口描述，末尾不带标点"
    over = [f"{k}≤{n}字" for k, n in PENDING_ACTION_LIMITS.items() if len("".join(fields[k if k != "动手" else PENDING_ACTION_KEY].split())) > n]
    if over:
        return "要他动手的某项超长" if short else f"要他动手的各项要写短：{'、'.join(over)}"
    return ""


def orch_pending(root: str) -> "dict | None":
    """读待决文件：`{path, mtime, items, errors, warnings, config_error, tz, name}`；没有这个文件返回 None（一切照旧）。"""
    if not root:
        return None
    cfg, cerr = orch_brief_config(root)
    path = os.path.join(root, "handoffs", cfg["pending"])
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        mtime = os.path.getmtime(path)
    except OSError:
        return None
    doc = orch_pending_parse(text, cfg["tz"], {g["slug"] for g in orch_groups(root)})
    _, class_warning = orch_brief_classes(root)
    if class_warning:
        doc["warnings"].append(class_warning)
    return {"path": path, "mtime": int(mtime), "tz": cfg["tz"], "name": cfg["name"], "config_error": cerr, **doc}


def _pending_as_asks(pd: dict) -> list:
    """待决文件的件 → 拍板清单的件（键同 `orch_asks_check` 的输出，另多 line、since、why、reply）。"""
    out, now = [], time.time()
    for it in pd["items"]:
        f = it["fields"]
        rec = next((v for k, v in f.items() if "推荐" in k), "")
        opts = f.get("选项", "")
        a = {"id": it["id"] or f"line{it['line']}", "title": it["title"], "ask": f.get("背景", ""),
             "options": [opts] if opts else [], "recommend": rec, "sids": it["sids"], "pr": it["pr"],
             "line": it["line"], "since": it["since"], "why": f.get("为什么要你定", ""), "reply": f.get("怎么回", ""),
             "waiting": brief_waiting(it, now)}
        if it["group"]:
            a["group"] = it["group"]
        out.append(a)
    return out


def orch_asks(root: str) -> "dict | None":
    """读拍板清单：`{at, orch, asks, seen}`；没有、读不了、格式不对都是 None（计数退回按会话数）。
    有待决文件（0.47.0）时 `asks` 取自它、`at` 是它的改动时刻，`orch-asks.json` 只读 `seen` 与 `orch`。"""
    path = orch_asks_path(root)
    if not path:
        return None
    raw = None
    try:
        with open(path, encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        raw = None
    pd = orch_pending(root)
    if pd is not None:
        doc, _ = orch_asks_check(raw, None) if isinstance(raw, dict) else (None, "")
        return {"at": pd["mtime"], "orch": str((raw or {}).get("orch") or "") if isinstance(raw, dict) else "",
                "asks": _pending_as_asks(pd), "seen": doc["seen"] if doc else [], "pending": True}
    if raw is None:
        return None
    doc, _ = orch_asks_check(raw, {g["slug"] for g in orch_groups(root)})
    if doc is None:
        return None
    doc["at"] = raw.get("at") if isinstance(raw.get("at"), (int, float)) else 0
    doc["orch"] = str(raw.get("orch") or "")
    return doc




# —— 事务组——
# 组 = `<根>/handoffs/groups/<slug>.md`（`*.log.md`是只追加的组决策记录，不是组）。frontmatter是组的元数据SSOT：
#   slug（同文件名）、name、status（pilot / active / paused / retired）。
#   不设预算字段（每条线只有spawn-session的刹车）。retired 的不列。正文（范围、授权口径……）看板不读，由编排会话读。
# 缺slug或name、slug与文件名不符 = 配置错（`bad`列出缺什么）。
GROUP_STATUSES = ("pilot", "active", "paused", "retired")


def orch_groups(root: str) -> list:
    """现有事务组：`[{slug, name, status, bad}]`，按文件名排序；没有`groups/`目录是空表（= 没配置）。
    解析在编排核心`orch_store.work_groups`。"""
    return orch_store.work_groups(root, GROUP_SLUG_RE, WORK_GROUPS_DIR)


def frame_partial(window: int, top: int, n_rows: int) -> bool:
    """这一帧的会话是不是被 `--window` / `--top` 切过。窗口非0必是切过；`top` 非0时行数到顶也算（超出 top 的只有
    队友上卷与Codex行，它们在切完之后才并进来，所以是 `>=`）。不限窗口不限条数的巡检路（`--orch-digest`）恒为假。"""
    return window > 0 or (top > 0 and n_rows >= top)


def _digest_groups(lines: list, by: dict, asks, root: str) -> list:
    """给每条线标 `group`，返回摘要的 `groups`。线的组取线头那一行的 `orch_group`；plan块不进组（试点期）。
    组名指向不存在的组：按直管处理，线上记`group_bad`。组内全部线均计入`lines`。"""
    metas = orch_groups(root)
    known = {g["slug"] for g in metas}
    for x in lines:
        g = (by.get(x["head"]) or {}).get("orch_group") or "" if x["kind"] == "line" else ""
        if g and g not in known:
            x["group_bad"] = g
            g = ""
        x["group"] = g
    out = []
    for gm in metas:
        mine = [x for x in lines if x["group"] == gm["slug"]]
        n_asks = sum(a.get("group") == gm["slug"] and not a.get("waiting") for a in asks["asks"]) if asks else 0
        out.append({"slug": gm["slug"], "name": gm["name"], "status": gm["status"],
                    "lines": len(mine),
                    "asks": n_asks,
                    # 本组的「等你拍板」（0.41.0，看板组段头的小签）：同 counts.decide 的算法，只数本组：清单里带本组的件，
                    # 加本组等拍板、还没进清单的线（没有清单时线没有 asked，等拍板的线都算）
                    "decide": n_asks + sum(x["state"] == "decide" and not x.get("asked") for x in mine),
                    "bad": gm["bad"]})
        if asks and asks.get("pending"):    # 待决文件（0.47.0）：本组的件数与本组新冒出来的，扩展按等待在不在选
            out[-1]["pending"] = n_asks
            out[-1]["fresh"] = out[-1]["decide"] - n_asks
    return out


# —— 到点事项——
# 编排会话要隔一段时间回头看的事（有没有回信、CI跑完没有、工单有没有人接）原来挂成会话内的定时任务（CronCreate）：
# 只活在那个进程里，VS Code重连、换届就丢，内容本身又常是具体活。现在落成 `<根>/handoffs/orch-timers.json`（根同拍板清单），
# 每次经命令改写后推工作根的git仓库；没有工作数据目录时只落本机根：
#   {"at": 最后写入时刻, "timers": [{"id", "title", "prompt", "sids": [...], "at": 一次性的到点时刻（epoch秒）
#                                    或 "cron": "五段式（UTC）", "added": 加进来的时刻, "done": 周期性的上次办完时刻或0}]}
# 写走 `--orch-timer-add`（stdin给 {id,title,at或cron,prompt,sids}，校验不过当场报错、不落盘；同id整件替换）与
# `--orch-timer-done <id>`（一次性的删掉；周期性的记下办完时刻，下一次从这一刻往后排）。到点的由等待叫醒（`wait_items`），
# 编排会话按 `/orchestrate` Step 1d把事交给线。只带提示文字、不带可执行的命令：带了命令就成了绕过编排会话范围护栏的后门。
_CRON_FIELDS = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))     # 分 时 日 月 周（0与7都是周日）
_TIMER_KEYS = ("id", "title", "prompt", "sids", "at", "cron", "source")
CRON_SEARCH_DAYS = 366 * 4 + 1   # 往后找多少天：四年多一天，2月29日也找得到


def orch_timers_path(root: str) -> str:
    return os.path.join(root, "handoffs", ORCH_TIMERS_NAME) if root else ""


def cron_parse(expr: str) -> list:
    """五段式cron → 五个取值集合，只认 `*`、数、`a-b`、`/步长` 与逗号列表；周的7折成0。写错抛 ValueError（说清哪一段）。"""
    parts = str(expr or "").split()
    if len(parts) != 5:
        raise ValueError(f"cron要五段（分 时 日 月 周），收到{len(parts)}段：{expr!r}")
    out = []
    for name, part, (lo, hi) in zip(("分", "时", "日", "月", "周"), parts, _CRON_FIELDS):
        vals = set()
        for item in part.split(","):
            m = re.fullmatch(r"(\*|\d+(?:-\d+)?)(?:/(\d+))?", item)
            if not m:
                raise ValueError(f"cron的「{name}」段认不出：{item!r}（只认 * 数 a-b /步长 与逗号）")
            rng, step = m.group(1), int(m.group(2) or 1)
            a, b = (lo, hi) if rng == "*" else (int(rng.split("-")[0]), int(rng.split("-")[-1]))
            if m.group(2) and rng != "*" and "-" not in rng:
                b = hi                                   # `5/15` 同 `5-最大/15`
            if not (lo <= a <= b <= hi) or step < 1:
                raise ValueError(f"cron的「{name}」段超出范围 {lo}-{hi}：{item!r}")
            vals.update(range(a, b + 1, step))
        out.append(vals)
    out[4] = {0 if d == 7 else d for d in out[4]}
    out.append((parts[2] != "*", parts[4] != "*"))       # 日与周都限定时按「或」（同标准cron）
    return out


def cron_next(expr: str, after: float) -> "float | None":
    """严格晚于 `after` 的下一个命中时刻（UTC，整分）；`CRON_SEARCH_DAYS` 天内没有返回 None。"""
    mins, hours, doms, months, dows, (dom_set, dow_set) = cron_parse(expr)
    t = int(after) // 60 * 60 + 60
    end = t + CRON_SEARCH_DAYS * 86400
    while t < end:
        g = time.gmtime(t)
        dow = (g.tm_wday + 1) % 7                        # gmtime周一是0，cron周日是0
        day_ok = (g.tm_mday in doms or dow in dows) if dom_set and dow_set else (g.tm_mday in doms and dow in dows)
        if g.tm_mon not in months or not day_ok:
            t += 86400 - (t % 86400)                     # 跳到下一天0点
            continue
        if g.tm_hour not in hours:
            t += 3600 - (t % 3600)
            continue
        if g.tm_min in mins:
            return float(t)
        t += 60
    return None


def _timer_at(v) -> "int | None":
    """`at`：epoch秒，或带时区的ISO时刻（`2026-11-02T01:00:00Z`、`…+08:00`）。不带时区的不收，免得按谁的时区算说不清。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        try:
            return int(v)
        except (ValueError, OverflowError):
            return None
    if isinstance(v, str):
        s = v.strip().replace("Z", "+00:00")
        try:
            from datetime import datetime
            d = datetime.fromisoformat(s)
        except ValueError:
            return None
        return int(d.timestamp()) if d.tzinfo else None
    return None


TIMER_MISSED_SCAN = 200       # 周期性事项一次最多往回数多少个错过的时刻（每分钟一次的cron不至于数到天荒地老）
TIMER_MISSED_SHOW = 6         # `missed_at` 只带最近这么多个


def timer_missed(t: dict, now: float) -> list:
    """周期性到点事项在 `now` 之前已经过去、却一直没办的时刻（epoch秒，从早到晚），不含最近一次：最近一次正是这回要办的那次，
    更早的才算错过（编排会话中断期间到点的多次，简报头与看门狗用）。一次性的没有错过的说法，返回空表。"""
    if "cron" not in t:
        return []
    hits = []
    try:
        cur = cron_next(t["cron"], max(t.get("done") or 0, t.get("added") or 0))
        while cur is not None and cur <= now and len(hits) < TIMER_MISSED_SCAN:
            hits.append(cur)
            cur = cron_next(t["cron"], cur)
    except (ValueError, KeyError):
        return []
    return hits[:-1]


def orch_timer_check(t) -> "tuple[dict | None, str]":
    """校验一件到点事项，返回 `(规整后的事项, "")` 或 `(None, 哪里不对)`。`added`、`done` 由写入方补。"""
    if not isinstance(t, dict):
        return None, "要是一个对象 {id, title, at或cron, prompt, sids}"
    extra = sorted(k for k in t if k not in _TIMER_KEYS)
    if extra:
        return None, f"认不出的字段：{extra}（到点事项只带提示文字，不带命令）"
    tid, title, prompt = (str(t.get(k) or "").strip() for k in ("id", "title", "prompt"))
    if not tid or not title or not prompt:
        return None, "缺 id、title 或 prompt"
    if ("at" in t) == ("cron" in t):
        return None, "at（一次性）与 cron（周期性）要给且只给一个"
    sids = t.get("sids", [])
    if not isinstance(sids, list) or not all(isinstance(x, str) and len(x.strip()) >= 8 for x in sids):
        return None, "sids 要是会话ID数组（每个至少8位）"
    out = {"id": tid, "title": title, "prompt": prompt, "sids": [x.strip().lower() for x in sids]}
    if "source" in t:
        if t["source"] != "report":
            return None, "source 只认 report，编排会话自己写的事项不填 source"
        out["source"] = "report"
        out["title"] = report_timers.clean_title(title)
        if not out["title"]:
            return None, "缺 title"
        out["prompt"] = report_timers.REPORT_TIMER_PROMPT
    if "at" in t:
        at = _timer_at(t["at"])
        if at is None:
            return None, f"at 要是epoch秒或带时区的ISO时刻：{t['at']!r}"
        out["at"] = at
    else:
        try:
            cron_parse(t["cron"])
        except ValueError as e:
            return None, str(e)
        out["cron"] = " ".join(str(t["cron"]).split())
    return out, ""


def _timers_doc(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
        return doc if isinstance(doc, dict) and isinstance(doc.get("timers"), list) else {"timers": []}
    except (OSError, ValueError):
        return {"timers": []}


def timer_next(t: dict) -> "float | None":
    """这件下一次到点的时刻：一次性的是 `at`；周期性的是上次办完（没办过就是加进来）之后的下一个cron命中。"""
    if "at" in t:
        return float(t["at"])
    try:
        return cron_next(t["cron"], max(t.get("done") or 0, t.get("added") or 0))
    except (ValueError, KeyError):
        return None


def timer_is_brief(doc: dict) -> bool:
    """是不是定时简报：prompt里写着 `--orch-brief`（`--orch-brief-timer` 的配方和手写的简报定时都带它）。
    不按id认：线上的叫 `garson-brief-weekday`，id随起名人。简报头的「原定…没发出」与飞书桥看门狗的「其中简报k份」都读摘要里的 `brief`。"""
    return "--orch-brief" in str((doc or {}).get("prompt") or "")


def orch_timers(root: str, now: "float | None" = None) -> list:
    """到点事项 → `[{id, title, prompt, sids, kind, spec, next, due, done, brief, missed, missed_at}]`，按下一次到点的先后排。
    `next` 是最早一次没办的时刻；`done` 是上次办完的时刻（没办过是0）；周期性的到点后 `missed` 是在最近一次之前错过了几次，
    `missed_at` 是其中最近的几个时刻（总台中断时简报头写「原定…没发出」，飞书桥看门狗数件数都用它）。文件没有或坏了是空表。"""
    now = time.time() if now is None else now
    out = []
    raw = _timers_doc(orch_timers_path(root)).get("timers") if root else []
    states = None
    for t in raw or []:
        doc, err = orch_timer_check({k: t[k] for k in _TIMER_KEYS if isinstance(t, dict) and k in t})
        if doc is None:
            if isinstance(t, dict) and t.get("source") == "report":
                out.append({"id": str(t.get("id") or "report:?"),
                            "title": report_timers.clean_title(str(t.get("title") or "回报预约")),
                            "source": "report", "invalid": err, "report": "", "added": t.get("added") or 0,
                            "prompt": report_timers.REPORT_TIMER_PROMPT, "sids": [], "kind": "at", "spec": None,
                            "next": None, "due": False, "done": 0, "brief": False, "missed": 0, "missed_at": []})
            continue
        doc["added"], doc["done"] = t.get("added") or 0, t.get("done") or 0
        nxt = timer_next(doc)
        due = nxt is not None and nxt <= now
        miss = timer_missed(doc, now) if due else []
        out.append({"id": doc["id"], "title": doc["title"], "prompt": doc["prompt"], "sids": doc["sids"],
                    "kind": "at" if "at" in doc else "cron", "spec": doc.get("cron") or doc.get("at"),
                    "next": nxt, "due": due, "done": doc["done"], "brief": timer_is_brief(doc),
                    "missed": len(miss), "missed_at": miss[-TIMER_MISSED_SHOW:]})
        if doc.get("source") == "report":
            if states is None:
                import session_state as st
                from pathlib import Path
                states = orch_store._states(Path(st.HANDOFF_STATE_DIR))
            members = orch_store.relay_chain(doc["sids"][0], load=dict(states).get) if len(doc["sids"]) == 1 else []
            out[-1].update(report_timers.inspect(doc, states, orch_store.CONTINUE_ROUNDS_MAX, now, members))
            out[-1].setdefault("added", doc["added"])
            if out[-1]["invalid"]:
                out[-1]["due"] = False
    return sorted(out, key=lambda x: (x["next"] is None, x["next"] or 0))




def _asked(sid: str, covered: "list[str]") -> bool:
    """会话在不在清单里（某件的 sids 或 seen）：按前缀认，清单里可以只写8位。"""
    sid = (sid or "").lower()
    return bool(sid) and any(sid.startswith(p) for p in covered)


def orch_covered(root: str, subjects: list, asks=None, *, rows=()) -> set:
    """回合末与摘要共用的覆盖集合。subjects是摘要的lines+strays；待决sids、seen按前缀，代定按每条线的
    当前回报mtime过滤（无回报取判定时刻），rows是同帧会话原始行。返回清单前缀及命中事项的全部成员ID，
    旧代定不遮住新回报。"""
    asks = orch_asks(root) if asks is None else asks
    covered = {p for a in (asks or {}).get("asks", []) for p in a["sids"]} | set((asks or {}).get("seen", []))
    if not root:
        return covered
    import session_state as st
    by = {r["session_id"]: r for r in rows}
    decisions = orch_store.decided_rows(os.path.join(root, "handoffs", ORCH_DECIDED_NAME))
    decisions += orch_store.decided_rows(os.path.join(st.HANDOFF_STATE_DIR, orch_store.ORCH_BRIEF_NAME, "decided.jsonl"))
    for x in subjects:
        members = x.get("members") or [x.get("sid") or ""]
        if any(_asked(m, covered) for m in members):
            covered.update(members)
        raw = by.get(x.get("sid") or x.get("last"), {})
        after = ((raw.get("verdict_at") or x.get("judged_at") or 0)
                 if raw.get("verdict_governs") or x.get("source") == "verdict" else 0)
        report = x.get("report") or raw.get("report_path") or ""
        if report:
            try:
                after = max(after, os.path.getmtime(report))
            except OSError:
                continue   # 当前回报时刻读不了，保守地继续算新
        elif x.get("source") == "report":
            continue
        for row in decisions:
            if row["at"] > after and any(_asked(m, row.get("sids", [])) for m in members):
                covered.update(members)
    return covered


def orch_decide_cache(orch: str, sids: list, members: "dict | None" = None) -> None:
    """巡检摘要/等待写S2候选，Stop闸只读；仪表板的只读摘要不刷新此缓存。`members` 是 `{候选: 它所在线的全部成员}`
    ：待决文件点名的可能是同一条线的别的成员，Stop闸核覆盖要按全部成员认，只存末棒会误报没覆盖。"""
    if not orch:
        return
    import session_state as st
    try:
        path = os.path.join(st.HANDOFF_STATE_DIR, orch_store.ORCH_WAIT_NAME, orch_store.safe_id(orch) + ".decide.json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=os.path.dirname(path), encoding="utf-8", delete=False) as fh:
            json.dump({"at": time.time(), "sids": sorted(set(sids)),
                       "members": {k: v for k, v in sorted((members or {}).items()) if k in set(sids)}},
                      fh, ensure_ascii=False)
        try:
            os.replace(fh.name, path)
        finally:
            if os.path.exists(fh.name):
                os.unlink(fh.name)
    except Exception as e:
        orch_store.bookkeeping_error("decide-cache", f"{type(e).__name__}: {e}", state_dir=st.HANDOFF_STATE_DIR)


def orch_decide_sids(dg: dict) -> list:
    """摘要里尚未覆盖的等拍板项；--mark刷新缓存与摘要初算共用。"""
    return ([x["last"] for x in dg.get("lines", []) if x["state"] == "decide" and not x.get("asked")]
            + [x["sid"] for x in dg.get("strays", []) if x["verdict"] == REPORT_DECIDE and not x.get("asked")])


def orch_decide_members(dg: dict) -> dict:
    """`orch_decide_sids` 里每个候选所在线的全部成员（游离会话只有自己）。"""
    out = {x["last"]: list(x.get("members") or [x["last"]])
           for x in dg.get("lines", []) if x["state"] == "decide" and not x.get("asked")}
    out.update({x["sid"]: list(x.get("members") or [x["sid"]])
                for x in dg.get("strays", []) if x["verdict"] == REPORT_DECIDE and not x.get("asked")})
    return out






def continue_rounds(state_dir: "str | None" = None) -> dict:
    """续跑记录里spawn-session算好的轮数：`{目标会话ID: 最大round}`。只读 `round` 字段，不另算：
    闸（`spawn-session.py continue`）与摘要数的是同一个数。没有这个字段的老记录不计，读不了的跳过。"""
    import session_state as st          # 取模块属性：状态目录由用例重定向（同 `trash_session`）
    d = state_dir or st.HANDOFF_STATE_DIR
    out: dict = {}
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for n in names:
        if not CONTINUE_REC_RE.match(n):
            continue
        try:
            with open(os.path.join(d, n), encoding="utf-8") as fh:
                st_ = json.load(fh)
        except Exception:
            continue
        r, sid = st_.get("round"), st_.get("session")
        if isinstance(r, int) and isinstance(sid, str) and r > out.get(sid, 0):
            out[sid] = r
    return out


def line_placements(state_dir=None):
    """Latest local spawn/continue placement per session; no line-ledger reads."""
    from pathlib import Path
    import session_state as st
    from remote_source import is_placeholder
    latest = {}
    for key, rec in orch_store._states(Path(state_dir or st.HANDOFF_STATE_DIR)):
        if not rec.get("parent"):
            continue
        sid = key if is_placeholder(rec) else rec.get("session") or key
        started = rec.get("started")
        order = (started if type(started) in (int, float) else 0, key)
        if sid not in latest or order > latest[sid][0]:
            latest[sid] = (order, rec.get("placement"))
    return {sid: p for sid, (_, p) in latest.items() if isinstance(p, dict)}


def orch_digest(rows: list, work: dict, tabs: "set | None" = None, signals: bool = False,
                partial: bool = False, *, read_only: bool = False) -> dict:
    """编排会话下面的线 → `{"orch": 编排会话当前这一棒或"", "lines": [...], "counts": {"lines", "open", "decide"}}`。
    `rows` 是 `as_dict()` 的行。`orch` 给 `/orchestrate` 自检「我是不是编排会话」用。

    线头 = 归编排会话、被派出来（`branch_of` 非空）、派它的会话在编排会话链（现任或前任在任那一段）上或不归编排会话；
    线 = 线头连同它归编排会话的接力与再派出的会话；摆在编排会话里的plan（`under_orch`）整个算一条。
    每条：`kind`（line / plan）、`head`、`last`（末棒：沿接力走、分叉取最近有动静的）、`title`（线头的标题，plan取H1）、
    `last_title`、`work`、`from`（派它的会话）、`former`（是前任在任时派的）、`report` / `report_state` / `report_status`、
    `blocker`（等拍板与没做完时回报里「## 没做完与阻塞」的第一句；状态取自判定时是判定的待定事项）、`verdict`（0.19.0：
    状态取自末棒的判定时是那个判定，否则空）、`live`（有活进程）、`tab`（开着标签页；
    `tabs`为None时恒假）、`active`（最近动静）、`members`、`state`（`ORCH_STATES`之一）、
    `ended`（全部成员已结束；稍后再说不算）。
    `patrol`（0.17.0）：现任最后一棒的等待式巡检在不在等、开关开没开；0.37.0起由宿主仓库插件 `orch_patrol` 的 `digest_hook`
    补上（`patrol_state` 在插件里），没有插件时没有这个键。
    `asks`（0.26.0）：拍板清单 `orch_asks(work["root"])`，没有为 None。有清单时每条线、每个游离会话多一个 `asked`（在清单里或
    看过），`counts.decide` = 清单件数 + 没 `asked` 的等拍板线与游离会话，`counts.asks` = 件数；没有清单时 `counts.asks` 为 None、
    `counts.decide` 照旧按等拍板的线与游离会话数。
    `timers`（0.32.0）：到点事项 `orch_timers(work["root"])`，`counts.timers` = 件数、`counts.timers_due` = 已到点的件数。
    `groups`：事务组摘要`[{slug, name, status, lines, asks, decide, bad}]`（`_digest_groups`）；`lines`是组里全部线数，
    `decide`是本组的等你拍板（同`counts.decide`，只数本组）。有待决文件时另有`pending`、`fresh`。
    每条线多`group`（slug或空串）、`ctx_tokens`（末棒上下文规模），组名指向不存在的组时有`group_bad`。
    没有组文件时`groups`是空表，其余照旧。
    `rounds`：这条线主干（线头与它的接力，不含线里再派出去的分支）上为没做完续过几次，
    取续跑记录里的 `round`（`continue_rounds`）；到 `CONTINUE_ROUNDS_MAX` 时 `spawn-session.py continue` 不再续。
    `signals`：编排会话那几条路（`--orch-digest`、`--orch-wait`、`--orch-events-poll`）才开，
    看板刷新不开（要扫transcript）。0.37.0起核心不算任何信号，`signals` 只原样交给插件的两个钩子
    （`adapter.hooks("line_hook")` 每条线在判定覆盖之后、排序之前调，`digest_hook` 整份算完后调，`ctx["signals"]` 就是它）。
    宿主仓库插件 `orch_patrol` 开时每条线补 `prs`（线开出的本仓库PR）、`events`（挂在线上的外部事件）、`route`（照事件续它行不行、
    续哪一棒）、`spin`（在跑却原地打转的信号，命中时 state 改记 `spinning`），摘要补 `events_meta` 与 `free_events`；
    字段说明在 `orch_patrol.line_hook` / `digest_hook`。
    `partial`：`rows`被`--window` / `--top`切过（`frame_partial`），放进钩子上下文`hctx["partial"]`，
    插件据此跳过要整条链的核对（漏办检查）。
    `read_only`：保留信号计算，但不刷新S2候选与PR缓存，供只读待办命令使用。"""
    by = {r["session_id"]: r for r in rows if not r.get("__remote") and r.get("session_id")
          and not r.get("native_observation_only")}
    import session_state as st
    failures = st.dispatch_failures()
    placements = line_placements()
    # Codex续跑行可能以记录键显示；原会话与记录键均指向同一份失败证据。
    failures.update({key: (key, rec) for key, rec in list(failures.values())})
    rounds_by = continue_rounds()
    hctx = {"signals": signals, "work": work, "tabs": tabs, "partial": partial, "read_only": read_only}   # 一份摘要里各钩子共用，插件可以往里放缓存
    line_hooks, digest_hooks = adapter.hooks("line_hook"), adapter.hooks("digest_hook")
    chain = set(work.get("orch_chain") or [])
    former = {sid for seg in work.get("orch_former") or [] for sid in seg.get("chain") or []}
    on_chain = chain | former
    kids: dict = {}
    for r in by.values():
        p = r.get("chain_parent") or ""
        if p in by and p != r["session_id"]:
            kids.setdefault(p, []).append(r)
    is_orch = lambda r: (r or {}).get("work_item") == WORK_ORCH  # noqa: E731
    heads = [r for r in by.values() if is_orch(r) and r.get("branch_of") and r["session_id"] not in on_chain
             and (r["branch_of"] in on_chain or not is_orch(by.get(r["branch_of"])))]
    head_ids = {r["session_id"] for r in heads}

    def start(r) -> float:
        t = r.get("first_user_ts")
        return t if isinstance(t, (int, float)) else (r.get("mtime") or 0.0)

    def line_of(h) -> list:
        out, st, seen = [], [h], set()
        while st:
            x = st.pop()
            if x["session_id"] in seen:
                continue
            seen.add(x["session_id"])
            out.append(x)
            st.extend(k for k in kids.get(x["session_id"], ())
                      if is_orch(k) and k["session_id"] not in on_chain and k["session_id"] not in head_ids)
        return sorted(out, key=start)

    def last_of(h, ms) -> dict:
        mine = {m["session_id"] for m in ms}
        x, seen = h, {h["session_id"]}
        while True:
            nx = [k for k in kids.get(x["session_id"], ()) if k["session_id"] in mine and not k.get("branch_of")
                  and k["session_id"] not in seen]
            if not nx:
                return x
            x = max(nx, key=lambda k: k.get("mtime") or 0.0)
            seen.add(x["session_id"])

    def entry(kind, head, last, ms, title, w) -> dict:
        # 交给编排会话的回报：线头那份（接力下去共用一份），末棒没有就看线头；线里再派出去的会话的回报是交给线上那一棒的，不算
        rep = next((m for m in (last, head) if m.get("report_path")), {})
        rstate, status = rep.get("report_state") or "", rep.get("report_status") or ""
        has_rep = rstate in ("unread", "read", "changed")
        live = any((m.get("pid") or 0) > 0 for m in ms)
        failure = failures.get(last["session_id"])
        if all(m.get("bucket") == BUCKET_DONE for m in ms):
            state = "closed"
        elif any(m.get("bucket") == BUCKET_BUSY for m in ms) or (live and not has_rep):
            state = "running"
        elif failure:
            state = "dispatch_blocked"
        elif last.get("stop_cause") == orch_store.CAUSE_ENV_STOP:
            state = "env_stop"
        elif not has_rep:
            state = "no_report"
        elif status == REPORT_DECIDE:
            state = "decide"
        elif status == REPORT_DONE:
            state = "done"
        elif status == REPORT_WAITING:
            state = "waiting"
        elif status == REPORT_DROPPED:
            state = "dropped"
        else:                           # 未完成、兜底回报、没写状态行的老回报
            state = "unfinished"
        # 末棒的判定说了算时（0.19.0：没回报，或回报之后又跟它聊过），停在哪按判定：回报写「完成」、之后又聊出两件要拍板的
        # 事（7dc8fe4e），这条线是等拍板，不是「只差了结」。要拍的事与还差什么写进 blocker
        verdict = last.get("verdict") if last.get("verdict_governs") and state not in ("closed", "running", "env_stop", "dispatch_blocked") else ""
        state = _VERDICT_STATE.get(verdict, state)
        frm = head.get("branch_of") or head.get("chain_parent") or ""
        d = {"kind": kind, "head": head["session_id"], "last": last["session_id"], "title": title,
                "last_title": last.get("title") or "", "work": w, "from": frm, "former": frm in former,
                "report": rep.get("report_path") or "", "report_state": rstate, "report_status": status,
                "blocker": ((last.get("verdict_pending") or last.get("verdict_reason") or "") if verdict
                            else report_blocker(rep["report_path"]) if state in ("decide", "waiting", "unfinished") and rep
                            else ""),
                "verdict": verdict,
                "live": live, "tab": bool(tabs) and any(m["session_id"] in tabs for m in ms),
                "active": max((m.get("mtime") or 0.0) for m in ms),
                "members": [m["session_id"] for m in ms], "state": state,
                "ended": all(m.get("bucket") == BUCKET_DONE for m in ms),
                "ctx_tokens": last.get("ctx_tokens") or 0,       # 末棒的上下文规模
                "rounds": max([rounds_by.get(m["session_id"], 0) for m in ms
                               if m is head or not m.get("branch_of")] or [0])}
        placement = placements.get(last["session_id"]) or placements.get(head["session_id"])
        if placement:
            d["placement"] = placement
        if state == "dispatch_blocked":
            key, rec = failure
            err = rec.get("err_tail")
            first = (err.splitlines() or [""])[0].strip() if isinstance(err, str) else ""
            d["blocker"] = (first[:159] + "…" if len(first) > 160 else first) or "未记录派单失败原因"
            ended = rec.get("ended")
            d["dispatch_failure"] = {"record": key, "ended": ended if isinstance(ended, (int, float)) else 0}
        for hook in line_hooks:     # 判定覆盖之后、排序之前：插件可以改 state（原地打转改记 spinning）
            hook(d, ms, hctx)
        return d

    lines = []
    for h in heads:
        ms = line_of(h)
        lines.append(entry("line", h, last_of(h, ms), ms, h.get("title") or "", WORK_ORCH))
    for it in work.get("items") or []:
        if it.get("id") == WORK_ORCH or not it.get("under_orch"):
            continue
        ms = sorted((by[sid] for sid in it.get("members") or [] if sid in by), key=start)
        if not ms:
            continue
        last = by.get(it.get("current")) if it.get("current") in {m["session_id"] for m in ms} else ms[-1]
        lines.append(entry("plan", ms[0], last, ms, it.get("title") or it["id"], it["id"]))
    lines.sort(key=lambda x: (ORCH_STATES.index(x["state"]) if x["state"] != "closed" else len(ORCH_STATES),
                              -x["active"]))
    # 线管着的会话不算游离：派出去的线整条（线里再派出的分支向线上那一棒交回报）；plan块只有当前那一棒（编排会话续它），
    # plan里别的没了结的会话（1b74e0a3这种旁支）没人续，照样算游离
    taken = {sid for x in lines if x["kind"] == "line" for sid in x["members"]}
    taken |= {x["last"] for x in lines if x["kind"] == "plan"}
    strays = stray_sessions(by.values(), taken | on_chain, tabs)
    broken = broken_sessions(by.values(), taken | on_chain, tabs)
    dc = work.get("orch_chain") or []
    asks = orch_asks(work.get("root") or "")
    decide_lines = [x for x in lines if x["state"] == "decide"]
    decide_strays = [x for x in strays if x["verdict"] == REPORT_DECIDE]
    covered = orch_covered(work.get("root") or "", lines + strays, asks, rows=by.values())
    def is_covered(x):
        return any(_asked(m, covered) for m in (x.get("members") or [x["sid"]]))
    if asks is not None or covered:
        for x in lines + strays:
            x["asked"] = is_covered(x)
    if asks is None:
        decide, n_asks = sum(not is_covered(x) for x in decide_lines + decide_strays), None
    else:
        n_asks = sum(not a.get("waiting") for a in asks["asks"])   # 等待卡复查日前不算，同简报抬头（brief_waiting）
        decide = n_asks + sum(not x["asked"] for x in decide_lines) + sum(not x["asked"] for x in decide_strays)
    timers = orch_timers(work.get("root") or "")
    groups = _digest_groups(lines, by, asks, work.get("root") or "")
    out = {"orch": dc[-1] if dc else "", "lines": lines, "strays": strays, "broken": broken, "asks": asks, "timers": timers,
           "groups": groups,
           "counts": {"lines": len(lines), "open": sum(x["state"] != "closed" for x in lines),
                      "decide": decide, "asks": n_asks, "strays": len(strays), "broken": len(broken),
                      "timers": len(timers), "timers_due": sum(t["due"] for t in timers)},
           "lifecycle": lifecycle_health()}
    if placements:
        out["placements"] = {sid: p for sid, p in placements.items() if sid in by}
    if signals and not read_only:
        orch_decide_cache(out["orch"], orch_decide_sids(out), orch_decide_members(out))
    # 待决文件：另出 pending（文件里的件数）与 fresh（新冒出来、编排会话还没看过的等拍板），
    # counts.decide 不改。扩展小签恒显 pending，fresh 另显为+N，与简报的待决件数同口径。
    # 没有待决文件时不加这几个键，摘要与改前一字不差
    if asks is not None and asks.get("pending"):
        pd = orch_pending(work.get("root") or "") or {}
        out["counts"]["pending"], out["counts"]["fresh"] = n_asks, decide - n_asks
        out["pending"] = {"path": pd.get("path") or "", "mtime": pd.get("mtime") or 0,
                          "errors": (pd.get("errors") or [])[:5], "n_errors": len(pd.get("errors") or []),
                          "n_warnings": len(pd.get("warnings") or []), "config_error": pd.get("config_error") or ""}
    for hook in digest_hooks:       # 整份算完后：插件补字段（宿主仓库的巡检插件补 patrol，开 signals 时再补事件）
        hook(out, hctx)
    return out


# 游离会话：没了结、会话外的判定说没做完或等拍板（或同一处判了3次都失败）、又没有线管着的会话
# （派出去的线整条算线管着，plan块只算当前那一棒）。线管着的由编排会话按线处理；这些没人派、没人续，原来只能等你点✓。
# 编排会话照 `/orchestrate` 的游离会话那几行处理。
STRAY_VERDICTS = (REPORT_DECIDE, REPORT_UNFINISHED, VERDICT_FAILED)


# 断线无人接只看这么多天内断的（0.57.0）：再早的多半已没人记得，交给手动 ✓ 或会话外判定，别把摘要刷满
BROKEN_DAYS = 14
# 这两类虚拟组的断线不进摘要：无头组是嵌套 `claude -p` 与 SDK 会话，「实验与临时」是 /tmp 下没归属的实验
BROKEN_SKIP_VG = ("headless", "scratch")


def broken_sessions(rows, taken: set, tabs: "set | None" = None, now: "float | None" = None) -> list:
    """断线无人接（0.57.0）→ `[{sid, title, work, last, tab}]`，近的在前。覆盖层（`apply_pickup`）之后仍是 INTERRUPTED 的：
    已接替、排队续跑的已经不是 INTERRUPTED 了。排除线管着的与编排链上的（`taken`，线的状态另有说法）、已了结、静音、
    远端行、无头组与实验组、`BROKEN_DAYS` 天前断的。交给编排会话判续不续：续就派线，不续就 ✓。"""
    cut = (time.time() if now is None else now) - BROKEN_DAYS * 86400
    out = []
    for r in rows:
        sid = r.get("session_id") or ""
        if (r.get("native_observation_only") or r.get("state") != INTERRUPTED or r.get("__remote") or not sid or sid in taken
                or r.get("bucket") == BUCKET_DONE or r.get("virtual_group") in BROKEN_SKIP_VG
                or (r.get("mtime") or 0.0) < cut):
            continue
        out.append({"sid": sid, "title": r.get("title") or "", "work": r.get("work_item") or "",
                    "last": int(r.get("mtime") or 0), "tab": bool(tabs) and sid in tabs})
    out.sort(key=lambda x: -x["last"])
    return out


def stray_sessions(rows, taken: set, tabs: "set | None" = None) -> list:
    """`rows` 里的游离会话 → `[{sid, title, verdict, reason, pending, judged_at, tab, work, source, last}]`，等拍板在前、同类近的在前。
    `last` 是最后一条消息的时刻（整数秒，0.24.0）：编排会话按它判「7天没动静」。
    `taken` 是线管着的会话与编排链上的会话。只看判定覆盖到现在的会话（sweep看过、之后没再说过话；sweep只扫近14天，
    范围也就到这儿）。停在哪取两个来源之一（`source`）：
      · verdict：判定说了算（`verdict_governs`：没回报，或回报之后又跟它聊过）时用判定；
      · report：回报说了算、回报写的是等拍板或没做完，而派出它的会话已了结或不在了（0.19.1）。回报原本交给派出者处理，
        派出者了结之后那件事就没人管了：1b74e0a3的回报等拍板（改写main历史的三个选项），派出它的9ddc6f40已判完成了结。
        `pending` 取回报里「## 没做完与阻塞」的第一句。
    不算游离的：已了结、静音、交接完、远端行、编排会话已为它派过新会话（`verdict_dispatched`）、被接替之后没再动过的
    （`superseded_unmoved`，0.24.0：同 `handed_off`，提问框开着、进程活着的进不了已了结，照样不算游离；你回头跟它聊过
    就回到正常判法，再停下判等拍板照常进来）。
    `judged_at` 是整数秒：等待基线读回时第三项按 `int()` 比。"""
    by = {r.get("session_id"): r for r in rows}
    out = []
    for r in rows:
        sid = r.get("session_id") or ""
        if (r.get("native_observation_only") or r.get("__remote") or not sid or sid in taken or r.get("bucket") == BUCKET_DONE
                or r.get("handed_off") or r.get("verdict_dispatched") or superseded_unmoved(r) or not r.get("verdict")
                or (r.get("verdict_upto") or 0.0) < (r.get("mtime") or 0.0) - 1):
            continue
        if r.get("verdict_governs") or not r.get("report_path"):
            v, why, todo, src = r["verdict"], r.get("verdict_reason") or "", r.get("verdict_pending") or "", "verdict"
        else:
            sender = by.get(r.get("branch_of") or "")
            st_ = r.get("report_status") or ""
            # 「无事了结」同完成不算游离；「等外部」照未完成算
            if r.get("report_state") not in ("unread", "read", "changed") or st_ in (REPORT_DONE, REPORT_DROPPED) or (
                    sender and sender.get("bucket") != BUCKET_DONE):
                continue
            v = REPORT_DECIDE if st_ == REPORT_DECIDE else REPORT_UNFINISHED
            why = f"回报写「{st_ or '没写状态'}」，派出它的会话已了结" + (f"；判定：{r['verdict_reason']}" if r.get("verdict_reason") else "")
            todo, src = report_blocker(r["report_path"]), "report"
        if v not in STRAY_VERDICTS:
            continue
        out.append({"sid": sid, "title": r.get("title") or "", "verdict": v, "reason": why, "pending": todo,
                    "judged_at": int(r.get("verdict_at") or 0), "tab": bool(tabs) and sid in tabs,
                    "work": r.get("work_item") or "", "source": src, "last": int(r.get("mtime") or 0)})
    out.sort(key=lambda x: (STRAY_VERDICTS.index(x["verdict"]), -x["judged_at"]))
    return out




# —— 你说过的话。索引本体在 session_state（said_*），这里是两个命令行入口 ——
SAID_BUILD_FLUSH_S = 10.0   # 后台建索引时每隔几秒落一次盘：扩展或窗口被关掉，下次接着建


def _said_build() -> int:
    """`--said-build`：不设上限地补完索引。锁单独一个文件（同 `_auto_archive_lock`），几个窗口同时起只有一个在建，
    其余直接退出、回 `busy`。"""
    path = said_index_path() + ".lock"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fh = open(path, "a")
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return _emit_json(True, None, busy=True)
    try:
        idx = said_refresh(budget_s=None, flush_every_s=SAID_BUILD_FLUSH_S)
    finally:
        fh.close()
    return _emit_json(True, None, busy=False, complete=idx.get("complete", False), files=len(idx.get("files") or {}))


def _said_cli(term: str, top: int, as_json: bool) -> int:
    """`--said <词>`：给agent找「我说过X」。一句一行（同一个会话可以有几句），新的在前，最多 `top` 条。
    只取标题，不判状态，所以不收 `--idle`。"""
    if not term.strip():
        print("--said 要一个词", file=sys.stderr)
        return 2
    if not os.path.exists(said_index_path()):
        print("第一次建你说过的话的索引，要十几秒到两分钟……", file=sys.stderr)
    hits = said_search(term, said_refresh(budget_s=None))
    total = len(hits)
    if top:
        hits = hits[:top]
    titles: dict = {}
    for h in hits:
        if h["path"] not in titles:
            s = scan_session(h["path"], cache=True)
            titles[h["path"]] = s.title if s else ""
    rows = [{"session_id": h["session_id"], "title": titles[h["path"]], "ts": h["ts"],
             "text": h["text"], "path": h["path"]} for h in hits]
    if as_json:
        print(json.dumps({"total": total, "hits": rows}, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print("没搜到。只搜你打的字（不含助手回答、工具输出），按子串比，换个原话里的词再试")
        return 0
    more = f"，只列最新的{len(rows)}条（--top 0 全列）" if total > len(rows) else ""
    print(f"{total} 句{more}：")
    for r in rows:
        when = time.strftime("%m-%d %H:%M", time.localtime(r["ts"])) if r["ts"] else "?"
        print(f"  {when}  {r['session_id'][:8]}  {r['title']}")
        print(f"      {r['text']}")
    return 0


def _manage_explain(session_id: str, project_dir: str, idle_min: int, as_json: bool) -> int:
    """`--explain`：把某个会话的标题链 / 状态判定 / 覆盖层 / 分档摊开给人看。

    判定全在 `session_state.explain_session()` 里（它又只是给 `_classify` 搭便车拿 trace），
    **本函数只负责排版**——不在这儿重推任何判据。

    输出形态：默认人类可读文本；`--json` 走 `_emit_json`，与其余管理类命令同形
    （`{ok, error, ...}`）。`--json-full` 对 explain 视同 `--json`——那个 flag 描述的是
    看板快照的形状，与单会话诊断无关。
    """
    info = explain_session(session_id, project_dir, idle_min=idle_min)
    if info is None:
        return _emit_json(False, f"session not found: {session_id}"
                                 + (f" (project={project_dir})" if project_dir else ""))
    info["cli_registry"] = _explain_cli_registry(info)
    if as_json:
        return _emit_json(True, None, explain=info)

    t, c, o, b = info["title"], info["classify"], info["overlay"], info["bucket"]
    L = [f"会话 {info['session_id']}  项目 {info['project_dir']}",
         f"  {info['path']}"]
    if info["also_matched"]:
        L.append(f"  ⚠ 前缀还命中 {len(info['also_matched'])} 个，取了最近活动的那份")
    L += ["", f"【标题】{t['result']}",
          f"  胜出的一级：{t['won']}"]
    for k in ("custom_title", "sidecar_title", "ai_title", "first_prompt"):
        v = t.get(k)
        mark = " ←" if k == t["won"] or (k, t["won"]) == ("sidecar_title", "sidecar") else ""
        w = t.get(f"{k}_windowed")
        wtxt = "" if w is None else f"  (在官方64KiB窗口内={w})"
        L.append(f"    {k:14} {'(空)' if not v else v}{wtxt}{mark}")
    if t["will_heal"]:
        L.append("    ↳ 该行已滑出官方窗口，看板会补写一行把名字救回 tail")
    L += ["", f"【状态】{c.get('state')}   ← 命中分支：{c.get('branch')}",
          "  _classify() 看到的原始信号：",
          f"    role={c.get('role')}  last_type={c.get('last_type')}  "
          f"first_type={c.get('first_type')}  last_name={c.get('last_name')}",
          f"    content 形状={c.get('content_shape')}  "
          f"idle={c.get('idle')}（阈值 {c.get('idle_min')} 分钟）"]
    L += ["", "【覆盖层】"]
    for k, v in o.items():
        L.append(f"    {k:18} {v}")
    if o["real_state"] != "(未被覆盖)":
        L.append(f"    ↳ 真实判定是 {o['real_state']}，被覆盖层（teammate 上卷，或断线有人接）改成 {o['state']}")
    r = info["cli_registry"]
    L += ["", "【CLI会话注册表】", f"    目录 {r['dir']}  " + (
        "（没有 /proc，校验不了，整体不用）" if not r["has_proc"]
        else "（存在）" if r["dir_exists"] else "（不存在：CLI 太老、或从没写过）")]
    if r["adopted"]:
        a = r["adopted"]
        L.append(f"    记录：采用  pid={a['pid']}  status={a['status_raw'] or '(空)'}"
                 f"{'（不认识的状态名，只用来认进程）' if not a['status'] else ''}"
                 f"  waitingFor={a['waiting_for'] or '-'}  status 改于 {r['status_age']} 秒前")
        L.append(f"    开在：{a['holder']}   本窗口宿主起的："
                 + ("未知（没设 CUTLET_HOST_PID；扩展取数时会传，终端里跑要自己设）"
                    if r["host_pid"] is None else str(r["in_host"])))
        if a["dup_pids"]:
            L.append(f"    同一会话另有 {len(a['dup_pids'])} 条记录落选（pid {', '.join(map(str, a['dup_pids']))}）："
                     "取本窗口起的、其次最晚启动的"
                     + ("；这里没设宿主pid，扩展面板取的可能是另一条" if r["host_pid"] is None else ""))
        if r["stale"]:
            L.append("    改判：注册表比 transcript 旧、且 transcript 刚动过 —— 这一帧保留 "
                     f"transcript 的判定 {r['override_state']}")
        elif a["status"]:
            L.append(f"    改判：{o['state']} → {r['override_state']}"
                     f"（提问框={r['override_awaiting_user']}；不看 hook 标记、不挂 ?）")
    elif r["unreadable"]:
        L.append(f"    记录：认不出（{r['unreadable']}）—— 这一行「说不准」：干活形态挂 ?，"
                 "进程认不出也不判已中断")
    else:
        L.append("    记录：没有 —— 进程不在了，或者是不写注册表的老 CLI；按 hook 标记与 argv 判")
    L += ["", f"【分档】{b['result']}   ← bucket_of(state={b['inputs']['state']}, "
          f"manual_done={b['inputs']['manual_done']})",
          "", "副作用：" + "；".join(info["side_effects"])]
    print("\n".join(L))
    return 0


def _explain_cli_registry(info: dict) -> dict:
    """`--explain` 的注册表一节：事实取自 `system_metrics.explain_registry()`，改判结果直接调
    `session_state.cli_override()`（SSOT，本函数不重推任何判据）。"""
    from session_state import cli_override, CLI_STALE_TOL, CLI_RACE_SEC
    r = explain_registry(info["session_id"])
    a = r["adopted"]
    now = time.time()
    r.update(status_age=None, stale=False, override_state=None, override_awaiting_user=None)
    if a:
        mtime = info["mtime"]
        st0 = info["overlay"]["state"]
        r["status_age"] = int(now - a["status_ts"]) if a["status_ts"] else None
        r["stale"] = bool(a["status"] and a["status"] != "busy" and a["status_ts"]
                          and a["status_ts"] < mtime - CLI_STALE_TOL
                          and now - mtime <= CLI_RACE_SEC)
        if a["status"]:
            o = info["overlay"]
            r["override_state"], r["override_awaiting_user"] = cli_override(
                st0, o["awaiting_user"] or o["pending_interactive"], mtime, a["status"],
                a["waiting_for"], a["status_ts"], now)
    return r


def _manage_trash(session_id: str, project_dir: str) -> int:
    """删除（移回收站）：CLI 层兜底 live 保护，两道判据（与 --trash-many 口径一致）。"""
    # 第一道：proc_map。先认 CLI 会话注册表，再认 argv 里的 --resume。
    live = proc_map().get(session_id, {}).get("pid")
    if live:
        return _emit_json(False, f"session is live (pid {live}); refuse to delete running session")
    # 第二道：transcript 新鲜度。注册表里没有、命令行又不带 --resume 的会话（老 CLI 新开的）
    # 不进 proc_map，pid=0 时第一道完全挡不住——删了它进程不会停，还会重建文件，
    # 把历史切成碎片。见 looks_live 注释。会写注册表的 CLI 不在注册表里就是退出了，不必再等（0.11.28）。
    if looks_live(session_id, project_dir, registry_seen=registry_trace(session_id)):
        return _emit_json(False, "session looks alive (transcript written within "
                                 "the last 2 min); refuse to delete")
    dst = trash_session(session_id, project_dir)
    if dst is None:
        return _emit_json(False, "trash failed (transcript missing or move error)")
    return _emit_json(True, None, trashed_to=dst)


def _manage_trash_many(spec: str) -> int:
    """批量删除（移到 .trash，可逆）。spec = "id:proj,id:proj,..."。

    ⚠️「运行中不删」的【真正保护在这里】，不在前端：webview 传来的 live 值是上一帧
    渲染时的快照，用户勾选到点确认之间会话完全可能又跑起来。所以这里自己查一次
    proc_map()，活着的一律跳过并在结果里列出来，让扩展能如实告诉用户跳过了谁。
    """
    items = []
    for part in (spec or "").split(","):
        part = part.strip()
        if not part or ":" not in part:
            continue
        sid, _, proj = part.partition(":")
        if sid.strip() and proj.strip():
            items.append((sid.strip(), proj.strip()))
    if not items:
        return _emit_json(False, "--trash-many=<id:proj,...> parsed to nothing")
    live = proc_map() or {}
    trashed, skipped, failed = [], [], []
    for sid, proj in items:
        if sid in live:
            skipped.append({"session_id": sid, "reason": "live"})
            continue
        # 第二道，同 _manage_trash：注册表里没有、argv 又不带 --resume 的会话（老 CLI
        # 新开的）pid=0 却活得好好的。不叠这层就会把活会话的 transcript 反复删、切成碎片。
        if looks_live(sid, proj, registry_seen=registry_trace(sid)):
            skipped.append({"session_id": sid, "reason": "recent"})
            continue
        if trash_session(sid, proj):
            trashed.append(sid)
        else:
            failed.append({"session_id": sid, "error": "trash failed (missing/move error)"})
    return _emit_json(True, None, count=len(trashed), trashed=len(trashed),
                      skipped=skipped, failed=failed)


@eeg_bypass(
    omits=("_enrich_teammates", "finalize_snapshot"),
    why="只要 pid 与精确 DONE 判定。队友上卷与「这条该不该归档」无关;"
        "finalize_snapshot 也不需要 —— 它只剩填事项归属与重排,"
        "前者归档预览用不到,后者本函数自己分手动/机器两栏各排各的。"
        "(它原本还会按「关 tab 忽略名单」丢弃会话、连带把那些会话挡在归档之外,"
        "那整套 2026-09-15 已删,不再是此处省略它的理由。)")
def _manage_trash_stale(days: int, days_machine: int, apply: bool,
                        include_machine: bool = False) -> int:
    """批量归档古老的会话：已了结的（点过 ✓ 或交接完）/ 已经冷掉的，且 mtime 早于阈值 → 移到 .trash（可逆）。

    【双轨双阈值】——删东西（哪怕可恢复）应当由用户授权，不能纯靠机器猜：
    - 已了结的（bucket == done：你点过 ✓，或 0.11.13 起交接完的）→ days（默认 60，沿用 cutletBro.staleDays）
    - 机器判定的 DONE（pid=0 + 超长 idle，你从没表过态）→ days_machine（默认 90，更保守）
    原先一刀切 60 天：机器猜你干完了，60 天后就把 transcript 移进回收站。90 天没动过
    确实等同于人判结束，所以机器判定的不是永不清，只是要多等 30 天。

    安全设计（destructive + bulk）：
    - 默认 dry-run（apply=False）只列候选不动盘；--apply 才真移。
    - apply 时【默认只清手动那栏】，机器判定那栏要显式 --include-machine 才一起清。
    - 谓词保守：只选 (已了结 或 停在该你动手的姿态) 且 pid==0（进程已死）。进程还活着的
      一律豁免，不管它什么状态；pid 显式再挡一道（belt-and-suspenders）。
    - age 用 mtime（= 看板 ago 列同源；mtime≥真实最后活动 → age 被低估 → 只会少删，
      绝不误删近期会话，安全方向）。
    - 可逆：复用 trash_session 移到 .trash/，不真删。清空 .trash 是单独的不可逆动作。
    """
    if days < 0 or days_machine < 0:
        return _emit_json(False, "--trash-stale=<days> must be >= 0")
    sessions = iter_sessions(window_min=0, top=SEARCH_CAP)  # 全扫（封顶 SEARCH_CAP）
    _enrich_proc(sessions, cpu_sample_sec=0.0)              # 填 pid + reclassify 出准确 DONE
    now = time.time()
    manual, machine = [], []
    for s in sessions:
        if s.source in ("codex", "remote"):
            continue  # 没有Claude transcript可归档。
        # 【2026-08-25 判据换轨】原来是 `state != DONE`。DONE 现在只剩「你点过 ✓」一个
        # 来源，照旧写就等于：所有机器判定为冷的会话【永远归不了档】，看板无限膨胀。
        # 现在两栏各认各的：手动栏认 bucket == done，机器栏认「进程没了、停在该你动手的姿态、记录认得出」。
        # 0.65.0前机器栏认 cold 标记（同一谓词再叠7天），90天线下两者等价，标记删了就直接写谓词。
        # 【0.11.13】手动栏从 manual_done 改认 bucket：交接完的老会话（closed_by_handoff）跟最后一棒
        # 一起进 60 天线；0.11.29 起回报读过、做完了的分支子会话（closed_by_report）同样。原来它们没有 ✓，只能等 90 天的冷线，而弹窗默认不清那一栏。
        done = s.bucket == BUCKET_DONE
        idle_shape = s.state in (TAKEOVER, PENDING, UNKNOWN, AWAIT_PERM) and not s.cli_unreadable
        if not (done or idle_shape) or s.pid:   # 进程还在一律不碰（pid==0 falsy）
            continue
        if looks_live(s.session_id, s.project_dir):
            continue                   # 第三道：pid=0 但 transcript 还在动 = 新开的活会话
        age = now - s.mtime
        # 双轨：已了结的走 60 天线；只是停着（机器没资格说你干完了）走更保守的 90 天线。
        if done:
            if age > days * 86400:
                manual.append((s, int(age // 86400)))
        elif age > days_machine * 86400:
            machine.append((s, int(age // 86400)))
    fmt = lambda lst: [{"session_id": s.session_id, "project_dir": s.project_dir,
                        "title": s.title, "age_days": d, "manual_done": s.manual_done}
                       for s, d in lst]
    if not apply:
        # 两栏分开给：扩展的确认弹窗要分两栏、栏标题带各自天数，机器判定那栏默认不勾。
        return _emit_json(True, None, dry_run=True, days=days, days_machine=days_machine,
                          count=len(manual), candidates=fmt(manual),
                          count_machine=len(machine), candidates_machine=fmt(machine))
    cands = manual + (machine if include_machine else [])
    trashed, failed = [], []
    for s, _age in cands:
        if trash_session(s.session_id, s.project_dir):
            trashed.append(s.session_id)
        else:
            failed.append({"session_id": s.session_id,
                           "error": "trash failed (missing/move error)"})
    return _emit_json(True, None, dry_run=False, days=days, days_machine=days_machine,
                      include_machine=include_machine,
                      count=len(trashed), trashed=len(trashed), failed=failed)


# —— 自动归档「无头」组里的测试会话——
#
# 别的会话用 `claude -p` 开的探针、SDK 调用，跑完就没人再看，在无头组里越攒越多。扩展每小时
# 最多调一次 `--archive-headless`，这里一天真跑一次：超过 N 天没动的移进 .trash/（可逆），
# 扩展弹一条带「撤销」的通知。
#
# 这是全项目**唯一不经人确认就动盘**的写操作（`_manage_trash_stale` 那条「删东西要人授权」
# 在这一小类上破例），所以：
#   · 候选比赋组严得多，见 `auto_archive_skip`。赋组那段注释接受「真拿 SDK 跑正经活的会话
#     也会被折进来」，前提是只折叠；这里要移走，那个代价就不能照收。
#   · 每一条都进台账（移动前写意向、移动后写落点），能按批次撤回。进程中途被掐，已移走的
#     也都在台账里；扩展靠 `recent_batches` 补弹没弹出去的通知。
#   · 撤回过的会话进豁免名单，永不再自动归档（`os.replace` 保留 mtime，不豁免的话第二天原样再收）。
#   · 真删（清空 .trash/）不做。
AUTO_ARCHIVE_DIR = os.path.expanduser("~/.config/session-board")
AUTO_ARCHIVE_MAX_BYTES = 1 << 20   # 2026-10-19 本机：探针与 SDK 调用都在 500 KB 以下，
                                   # 开场同为 sdk、只有一条提示的 auto-handoff 棒是 1.3–74 MB
AUTO_ARCHIVE_EVERY_S = 86400       # 一天真跑一次。扩展那边的每小时一次只为省进程，闸在这里
AUTO_ARCHIVE_RECENT_S = 7 * 86400  # recent_batches 回看多久


def _auto_archive_paths() -> tuple:
    """(锁, 状态, 台账)。**锁单独一个文件**：状态文件按本仓惯例写临时文件再 os.replace，
    换了 inode，拿它当 flock 对象就不再互斥。"""
    return (os.path.join(AUTO_ARCHIVE_DIR, "auto-archive.lock"),
            os.path.join(AUTO_ARCHIVE_DIR, "auto-archive.json"),
            os.path.join(AUTO_ARCHIVE_DIR, "auto-archive.log.jsonl"))


def _auto_archive_lock(wait_s: float = 0.0):
    """拿锁，拿到返回打开的文件（关掉即释放），等满 `wait_s` 仍拿不到返回 None。"""
    os.makedirs(AUTO_ARCHIVE_DIR, exist_ok=True)
    fh = open(_auto_archive_paths()[0], "a")
    deadline = time.time() + wait_s
    while True:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fh
        except OSError:
            if time.time() >= deadline:
                fh.close()
                return None
            time.sleep(0.2)


def _auto_archive_state() -> dict:
    try:
        with open(_auto_archive_paths()[1], encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _auto_archive_save(state: dict) -> None:
    path = _auto_archive_paths()[1]
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, ensure_ascii=False)
    os.replace(tmp, path)


def _ledger_append(rec: dict) -> None:
    with open(_auto_archive_paths()[2], "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        fh.flush()


def _ledger_lines() -> list:
    out = []
    try:
        with open(_auto_archive_paths()[2], encoding="utf-8") as fh:
            for line in fh:
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if isinstance(rec, dict) and rec.get("batch") and rec.get("session_id"):
                    out.append(rec)
    except OSError:
        pass
    return out


def _recent_batches(now: float) -> list:
    """台账里最近 AUTO_ARCHIVE_RECENT_S 内真移走过东西的批次。**节流早返回的路径也带**：
    超时被掐、或跑完时扩展宿主正在重载的那一批，下一次调用时扩展据此补弹通知。"""
    agg: dict = {}
    for rec in _ledger_lines():
        if rec.get("phase") != "done":
            continue
        b = agg.setdefault(rec["batch"], {"batch": rec["batch"], "ts": rec.get("ts") or 0,
                                         "days": rec.get("days"), "count": 0})
        b["count"] += 1
    return sorted((b for b in agg.values() if b["ts"] >= now - AUTO_ARCHIVE_RECENT_S),
                  key=lambda b: b["ts"])


def auto_archive_skip(s, now: float, days: int, exclude: set, exempt: set) -> str:
    """不碰它的理由；空串 = 可以自动归档。理由原样进输出，排查用。"""
    if getattr(s, "source", "cc") in ("codex", "remote"):
        return s.source
    if s.virtual_group != VG_HEADLESS:
        return "not-headless"
    # 接力痕迹五个字段都要看：sdk-cli 起的接力棒照样在无头组里，而分叉出来还没往下接的末棒、
    # 声明为分支的、上一棒已归档或不在本帧的，chain_id 都是空的。
    # 流水线会话（0.63.0）不看这条：Codex评审挂在线下有 chain_parent，可它是一次性调用，不是接力棒。
    if not getattr(s, "pipeline", False) and (s.handoff_parent_hint or s.handoff_ref or s.handoff_writes
            or s.chain_parent or s.chain_id):
        return "handoff"
    # prompt_count 数不到斜杠命令那几轮（它们的 last-prompt 记录不带 lastPrompt），也会相邻去重，
    # 所以再加大小上限：有人接着用下去的、`claude -p` 单轮跑正经活的，记录都远不止 1 MB。
    if s.prompt_count > 1:
        return "multi-prompt"
    if s.scanned_size > AUTO_ARCHIVE_MAX_BYTES:
        return "large"
    if s.session_id in exclude:
        return "excluded"            # 扩展传来的：未读的、开着 tab 的
    if s.session_id in exempt:
        return "restored-before"
    if s.pid or looks_live(s.session_id, s.project_dir):
        return "live"
    if now - s.mtime <= days * 86400:
        return "recent"
    return ""


@eeg_bypass(
    omits=("_enrich_teammates", "finalize_snapshot"),
    why="同 `_manage_trash_stale`：只要 pid 判活与赋组结果（virtual_group / 接力字段，"
        "iter_sessions 内已算好）。队友上卷与「这条该不该自动归档」无关，"
        "finalize_snapshot 只做事项归属与重排，这里都用不到。")
def archive_headless(days: int, exclude=(), now: "float | None" = None) -> dict:
    """`--archive-headless`：把满足 `auto_archive_skip` 的无头会话移进 .trash/。一天真跑一次。"""
    now = time.time() if now is None else now
    if days <= 0:
        return {"ran": False, "reason": "disabled"}   # 同设置里的「0 = 关」，CLI 上手敲 0 也不会全收
    lock = _auto_archive_lock()
    if lock is None:
        return {"ran": False, "reason": "locked", "recent_batches": _recent_batches(now)}
    try:
        state = _auto_archive_state()
        # 先查时间戳再扫描：多个窗口每小时各调一次，只有第一个真去扫
        if now - float(state.get("last_run_ts") or 0) < AUTO_ARCHIVE_EVERY_S:
            return {"ran": False, "reason": "throttled", "recent_batches": _recent_batches(now)}
        # 全扫，不设 SEARCH_CAP（0.63.0）：只扫最新500个时，一周600多个会话的机器上超过天数的一个都扫不到，
        # 11-01之后一次都没归档过。全扫本机2800个约1.5秒（扫描缓存热）。
        sessions = iter_sessions(window_min=0, top=0)
        _enrich_proc(sessions, cpu_sample_sec=0.0)
        exclude, exempt = set(exclude), set(state.get("exempt") or ())
        cands, skipped = [], []
        for s in sessions:
            why = auto_archive_skip(s, now, days, exclude, exempt)
            if not why:
                cands.append(s)
            elif why != "not-headless":
                skipped.append({"session_id": s.session_id, "reason": why})
        batch = time.strftime("%Y%m%d-%H%M%S", time.gmtime(now))
        live = proc_map() or {}       # 扫描花了十几秒，动手前再查一次
        trashed, failed = [], []
        for s in cands:
            if s.session_id in live or looks_live(s.session_id, s.project_dir):
                skipped.append({"session_id": s.session_id, "reason": "live"})
                continue
            rec = {"batch": batch, "ts": now, "days": days, "session_id": s.session_id,
                   "project_dir": s.project_dir, "title": s.title}
            _ledger_append({**rec, "phase": "intent"})
            dst = trash_session(s.session_id, s.project_dir)
            if dst:
                _ledger_append({**rec, "phase": "done", "dst": dst})
                trashed.append({"session_id": s.session_id, "title": s.title})
            else:
                failed.append({"session_id": s.session_id,
                               "error": "trash failed (missing/move error)"})
        state["last_run_ts"] = now
        _auto_archive_save(state)
        return {"ran": True, "batch": batch, "days": days, "trashed": trashed,
                "skipped": skipped, "failed": failed, "recent_batches": _recent_batches(now)}
    finally:
        lock.close()


def restore_batch(batch: str) -> dict:
    """`--restore-batch`：把一批自动归档的会话移回原处，并让它们永不再被自动归档。

    按台账里记下的精确落点移，不按 id:project 拼路径：落点可能带 `.jsonl.<n>` 后缀，
    project_dir 也可能含逗号。只有意向行（移动途中进程被掐）的按 .trash/<proj>/<sid>.jsonl* 兜找。
    """
    import session_state as st          # 取模块属性：PROJECTS_DIR / TRASH_DIR 由用例重定向
    entries: dict = {}
    for rec in _ledger_lines():
        if rec.get("batch") != batch:
            continue
        e = entries.setdefault(rec["session_id"],
                               {"project_dir": str(rec.get("project_dir") or ""), "dst": ""})
        if rec.get("phase") == "done":
            e["dst"] = str(rec.get("dst") or "")
    if not entries:
        return {"error": f"batch {batch!r} not found in the auto-archive ledger"}
    lock = _auto_archive_lock(wait_s=10.0)   # 归档正在跑时等它跑完；要短于扩展 runScript 的 15 秒
    if lock is None:
        return {"error": "auto-archive is running; try again"}
    try:
        # 先写豁免再移文件。原位已有同名而跳过的也豁免：你的意图是留下
        state = _auto_archive_state()
        state["exempt"] = sorted(set(state.get("exempt") or ()) | set(entries))
        _auto_archive_save(state)
        restored, skipped, failed = [], [], []
        for sid, e in sorted(entries.items()):
            proj = e["project_dir"]
            if not proj or os.sep in proj or proj.startswith("."):
                failed.append({"session_id": sid, "error": "bad project_dir in ledger"})
                continue
            src = e["dst"] if e["dst"] and os.path.isfile(e["dst"]) else ""
            if not src:
                hits = glob.glob(os.path.join(glob.escape(os.path.join(st.TRASH_DIR, proj)),
                                              glob.escape(f"{sid}.jsonl") + "*"))
                src = max(hits, key=os.path.getmtime) if hits else ""
            if not src:
                failed.append({"session_id": sid, "error": "not in .trash"})
                continue
            target = os.path.join(st.PROJECTS_DIR, proj, f"{sid}.jsonl")
            if os.path.exists(target):
                skipped.append({"session_id": sid, "reason": "exists"})
                continue
            try:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                os.replace(src, target)
                restored.append(sid)
            except OSError as ex:
                failed.append({"session_id": sid, "error": str(ex)})
        return {"batch": batch, "restored": restored, "skipped": skipped, "failed": failed}
    finally:
        lock.close()


def _selftest_groups() -> list:
    """锁分组存储回归:老格式迁移 / strip 后同名合并 / 悬空成员清理 / 顺序往返。

    这四条各自钉一个坏了不报错只静默出错的假设:迁移读不出来=用户的组凭空消失;
    只读操作若写盘=多窗口刷新互踩;悬空成员不清=members 无限增长;
    顺序不往返=用户拖完刷新就跳回去。用临时目录,不碰用户真实 ~/.config。
    """
    import tempfile
    import session_state as st
    fails = []
    keep_path, keep_bak = st.GROUPS_PATH, st._GROUPS_BAK
    try:
        with tempfile.TemporaryDirectory() as d:
            st.GROUPS_PATH = os.path.join(d, "session-groups.json")
            st._GROUPS_BAK = st.GROUPS_PATH + ".bak"

            # 1) 老扁平格式:读得出来,且【只读不落盘】(mtime 不变是多窗口不互踩的前提)
            with open(st.GROUPS_PATH, "w", encoding="utf-8") as fh:
                json.dump({"s1": "环境配置", "s2": "环境配置 ", "s3": "打杂"}, fh, ensure_ascii=False)
            mt0 = os.path.getmtime(st.GROUPS_PATH)
            if st.get_group("s1") != "环境配置":
                fails.append(f"groups 老格式迁移: s1 期望 '环境配置' 得 {st.get_group('s1')!r}")
            if os.path.getmtime(st.GROUPS_PATH) != mt0:
                fails.append("groups 老格式迁移: 只读操作写盘了(多窗口会互踩)")

            # 2) strip 后同名合并:3 个标签 → 2 个组,会话一个不少;写盘留 .bak(每次都留)
            st.set_group("s4", "打杂")
            names = sorted(g["name"] for g in st.list_groups())
            if names != ["打杂", "环境配置"]:
                fails.append(f"groups 同名合并: 期望 2 个组 得 {names!r}")
            if st.get_group("s2") != "环境配置":
                fails.append("groups 同名合并: 带尾空格的 s2 没并进同一个组")
            if not os.path.exists(st._GROUPS_BAK):
                fails.append("groups 写升级: .bak 没生成(无回滚路径)")

            # 3) 悬空成员清理:组被删,指向它的成员条目不能留下
            gid = next(g["id"] for g in st.list_groups() if g["name"] == "打杂")
            st.delete_group(gid)
            with open(st.GROUPS_PATH, encoding="utf-8") as fh:
                left = json.load(fh).get("members", {})
            if any(v == gid for v in left.values()):
                fails.append("groups 悬空成员: 删组后 members 仍指向已删的组")
            if st.get_group("s3") != "":
                fails.append("groups 悬空成员: 删组后成员没回到未分组")

            # 4) 顺序往返 + 改名不掉成员(归属挂 id 的核心价值)
            a, b = st.create_group("甲"), st.create_group("乙")
            st.reorder_groups([b, a])
            if [g["id"] for g in st.list_groups()][:2] != [b, a]:
                fails.append("groups 顺序往返: reorder 后读回的顺序不对")
            if not st.groups_ordered_by_user():
                fails.append("groups 顺序往返: orderedByUser 没置位(自动置顶不会关)")
            st.set_group_id("s1", a)
            st.rename_group(a, "甲改")
            if st.get_group("s1") != "甲改" or st.get_group_id("s1") != a:
                fails.append("groups 改名: 组改名后成员应原样跟随(id 不变),实际掉了")
    finally:
        st.GROUPS_PATH, st._GROUPS_BAK = keep_path, keep_bak
    return fails


def _selftest_clear_link() -> list:
    """锁 /clear 延续回归:正常认领 / 认领即消费(不二次误链) / 超窗作废。

    这三条都是并发误链的防线——错了不会报错,只会把 A 会话的名字贴到 B 头上,
    是那种"看起来能用、偶尔诡异"的 bug,必须钉死。用临时目录。
    """
    import tempfile
    import session_state as st
    fails = []
    keep = (st.CLEAR_PENDING_PATH, st.CLEAR_LINKS_PATH, st.GROUPS_PATH, st._GROUPS_BAK,
            st.RENAMES_PATH)
    try:
        with tempfile.TemporaryDirectory() as d:
            st.CLEAR_PENDING_PATH = os.path.join(d, "clear-pending.json")
            st.CLEAR_LINKS_PATH = os.path.join(d, "clear-links.json")
            # 改名台账也要重定向：守名会写它，不重定向就打到开发机真实 HOME
            st.RENAMES_PATH = os.path.join(d, "renames.json")
            st.GROUPS_PATH = os.path.join(d, "session-groups.json")
            st._GROUPS_BAK = st.GROUPS_PATH + ".bak"
            gid = st.create_group("环境配置")
            st.set_group_id("old-sid", gid)

            # 1) 正常认领:新会话继承分组 + 名字
            st.clear_mark_pending("/w/proj", "old-sid", "改过的名字", gid)
            if not st.clear_claim("/w/proj", "new-sid"):
                fails.append("clear 延续: 正常认领失败")
            if st.get_group_id("new-sid") != gid:
                fails.append("clear 延续: 新会话没继承到分组")
            if st._load_clear_links().get("new-sid") != "改过的名字":
                fails.append("clear 延续: 新会话没继承到名字")

            # 2) 认领即消费:同一标记不能被第二个会话再认一次(否则并发下张冠李戴)
            if st.clear_claim("/w/proj", "other-sid"):
                fails.append("clear 延续: 标记被二次认领(会把 A 的名字贴到 B 头上)")
            if st.get_group_id("other-sid"):
                fails.append("clear 延续: 二次认领居然还继承了分组")

            # 3) 超窗作废:陈旧标记不继承,但仍要被消费掉(否则永远卡在那儿)
            st.clear_mark_pending("/w/old", "stale-sid", "陈年旧名", gid)
            stale = st._load_json_dict(st.CLEAR_PENDING_PATH)
            stale["/w/old"]["ts"] -= st._CLEAR_LINK_WINDOW + 10
            st._save_json_dict(st.CLEAR_PENDING_PATH, stale)
            if st.clear_claim("/w/old", "fresh-sid"):
                fails.append("clear 延续: 超窗的陈旧标记不该被继承")
            if st.get_group_id("fresh-sid"):
                fails.append("clear 延续: 超窗标记居然继承了分组")
            if "/w/old" in st._load_json_dict(st.CLEAR_PENDING_PATH):
                fails.append("clear 延续: 超窗标记没被消费掉(会一直卡在文件里)")
    finally:
        (st.CLEAR_PENDING_PATH, st.CLEAR_LINKS_PATH, st.GROUPS_PATH, st._GROUPS_BAK,
         st.RENAMES_PATH) = keep
    return fails


def _selftest_virtual_groups() -> list:
    """锁虚拟分组与 graft 去重:worktree 判据 / 无头判据 / 手动归组豁免 / 去重取新鲜那份。

    去重那条是作者实测踩到的真 bug:graft 出的是一次性快照、原 worktree 会话还在写,
    无条件偏爱主区就会把【一条活会话显示成卡死几小时】。这里用真实 iter_sessions
    跑一遍两份同 id 的 transcript,钉死"先比新鲜度"。
    """
    import tempfile
    import session_state as st
    fails = []
    if st.is_worktree_project("-home-x-repo--claude-worktrees-feat") is not True:
        fails.append("虚拟组: worktree 目录名判据没认出来")
    if st.is_worktree_project("-home-x-repo") is not False:
        fails.append("虚拟组: 普通目录被误判成 worktree")
    if st.worktree_name("-home-x-repo--claude-worktrees-feat") != "feat":
        fails.append("worktree 名: 没从目录名里切出来")
    if st.worktree_name("-home-x-repo") != "":
        fails.append("worktree 名: 普通目录不该有 worktree 名")

    # 【粘性 worktree】从 cwd 切名字 —— 与上面那个是两个判据（一个切压扁过的
    # project 目录名,一个切原样路径),别合并。**根形态那条是重点**:实测一份
    # transcript 里根形态 334 次、子目录形态 170 次,按带尾斜杠的模式匹配会把
    # 最常见的那种判成空,而看板上只会表现为"徽章没出来",不会红。
    if st.worktree_seen_name("/w/repo/.claude/worktrees/feat") != "feat":
        fails.append("粘性 worktree: 根形态(无尾斜杠)没切出来 —— 这是最常见的那种")
    if st.worktree_seen_name("/w/repo/.claude/worktrees/feat/apps/web") != "feat":
        fails.append("粘性 worktree: 子目录形态没切出来")
    if st.worktree_seen_name("/w/repo") != "":
        fails.append("粘性 worktree: 主树被误判成 worktree")
    if st.worktree_seen_name("") != "":
        fails.append("粘性 worktree: 空 cwd 该返回空串")
    # 覆盖边界写成断言,免得下一个人以为它全覆盖:/tmp 下的 worktree 认不出来。
    if st.worktree_seen_name("/tmp/wt-cb") != "":
        fails.append("粘性 worktree: /tmp 下的树本就不在覆盖范围内,不该切出名字")

    keep = (st.PROJECTS_DIR, st.PROJECTS_GLOB, st.GROUPS_PATH, st._GROUPS_BAK,
            st.CLEAR_LINKS_PATH, st.RENAMES_PATH, st.SCAN_CACHE_BASE)
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            st.PROJECTS_GLOB = os.path.join(st.PROJECTS_DIR, "*", "*.jsonl")
            st.GROUPS_PATH = os.path.join(d, "session-groups.json")
            st._GROUPS_BAK = st.GROUPS_PATH + ".bak"
            st.CLEAR_LINKS_PATH = os.path.join(d, "clear-links.json")
            # 改名台账也要重定向：守名会写它，不重定向就打到开发机真实 HOME
            st.RENAMES_PATH = os.path.join(d, "renames.json")
            # 扫描缓存同理 —— `iter_sessions` 开缓存，不重定向就把夹具会话写进开发机
            # 真实 `~/.cache`，而且下一次自测会**命中它**（同 path 同 size ⇒ 签名相等）。
            # 重定向的是**基准常量**，真实文件名由 `scan_cache_file()` 派生。
            st.SCAN_CACHE_BASE = os.path.join(d, "scan-cache.json")
            st.scan_cache_reset()
            main_dir = os.path.join(st.PROJECTS_DIR, "-home-x-repo")
            wt_dir = os.path.join(st.PROJECTS_DIR, "-home-x-repo--claude-worktrees-feat")
            os.makedirs(main_dir); os.makedirs(wt_dir)

            def write(path, sid, ts, entrypoint="claude-vscode", slug="s", pad=""):
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "type": "user", "sessionId": sid, "entrypoint": entrypoint,
                        "cwd": "/home/x/repo", "slug": slug, "timestamp": ts,
                        "message": {"role": "user", "content": "hi" + pad},
                    }, ensure_ascii=False) + "\n")

            # graft 场景:同一个 sid 两份——worktree 原件【更新】,主区快照【更旧】
            write(os.path.join(wt_dir, "dup.jsonl"), "dup", "2026-08-12T10:00:00Z", pad="fresh")
            write(os.path.join(main_dir, "dup.jsonl"), "dup", "2026-08-12T06:00:00Z", pad="stale")
            # 无头会话:entrypoint=sdk-cli(三标题全空的原始形态)
            write(os.path.join(main_dir, "hl.jsonl"), "hl", "2026-08-12T09:00:00Z",
                  entrypoint="sdk-cli", slug="")
            # 【负对照·2026-08-20 加】跑出了 aiTitle 的 sdk-cli 会话**照样**要进 headless。
            # 老判据要求"三标题全空",于是 SDK 一旦自己生成标题就逃出本组、混进用户会话里
            # (会议转写工具 每转写完一场会调 SDK 生成纪要,顶着会议名看着像正经工作会话)。
            # 没有这条用例,那次回归是静默的 —— 判据写成什么样它都绿。
            with open(os.path.join(main_dir, "hlt.jsonl"), "w", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "type": "user", "sessionId": "hlt", "entrypoint": "sdk-cli",
                    "cwd": "/home/x/repo", "slug": "", "timestamp": "2026-08-12T09:10:00Z",
                    "message": {"role": "user", "content": "hi"},
                }, ensure_ascii=False) + "\n")
                fh.write(json.dumps({"sessionId": "hlt", "aiTitle": "某场会议的纪要"},
                                    ensure_ascii=False) + "\n")
            # 手动归过组的 worktree 会话:不该再进虚拟组
            write(os.path.join(wt_dir, "kept.jsonl"), "kept", "2026-08-12T09:30:00Z")
            gid = st.create_group("正在做")
            st.set_group_id("kept", gid)

            got = {s.session_id: s for s in st.iter_sessions(window_min=0, top=50)}
            if len(got) != 4:
                fails.append(f"虚拟组去重: 期望 4 个会话(dup 只剩一份) 得 {len(got)}")
            dup = got.get("dup")
            if dup and not st.is_worktree_project(dup.project_dir):
                fails.append("虚拟组去重: 留下了【陈旧的】主区快照,活会话会被显示成卡死")
            # 【2026-08-25 撤掉 worktree 虚拟组】worktree 会话不再自动成组,只留 ⑂ 徽章
            # (s.worktree)。原来它必然被收进虚拟组,于是【永远回不到 Ungrouped】——
            # 虚拟组是"没归组时的默认收纳",而 Ungrouped 就是"没归组",两者互斥。
            if dup and dup.virtual_group:
                fails.append(f"worktree 会话又被自动收进虚拟组了(得 {dup.virtual_group!r})"
                             " —— 它就再也回不到 Ungrouped 了")
            if dup and dup.worktree != "feat":
                fails.append("撤掉虚拟组后 worktree 名也丢了 —— 徽章和嫁接按钮会一起消失")
            if got.get("hl") and got["hl"].virtual_group != st.VG_HEADLESS:
                fails.append(f"虚拟组: 无头会话没判进 headless(得 {got['hl'].virtual_group!r})")
            if got.get("hlt") and got["hlt"].virtual_group != st.VG_HEADLESS:
                fails.append("虚拟组: 有 aiTitle 的 sdk-cli 会话逃出了 headless"
                             " —— 判据又退回「三标题全空」这种拿症状当判据的写法了")
            if got.get("hlt") and got["hlt"].ai_title != "某场会议的纪要":
                fails.append("虚拟组: 负对照用例的 aiTitle 没被读到,这条用例等于没验")
            if got.get("kept") and got["kept"].virtual_group:
                fails.append("虚拟组: 手动归过组的会话不该再被塞进虚拟组")
            if got.get("kept") and got["kept"].group != "正在做":
                fails.append("虚拟组: 手动组丢了")
            # 【解耦锁·2026-08-25 加】worktree 是行属性，归组后 virtual_group 会清空，
            # 但 worktree 字段必须还在——⤵ 嫁接按钮认的是它。原来两者绑死，用户把
            # worktree 会话归进自己的组，嫁接就跟着消失，可它人还在 worktree 里。
            if got.get("kept") and got["kept"].worktree != "feat":
                fails.append("worktree 名: 手动归组后丢了 —— 嫁接按钮会跟着消失")
            if got.get("hl") and got["hl"].worktree:
                fails.append("worktree 名: 主区会话被安上了 worktree 名")

            # graft 本身:复制过去、原件仍在
            dst = st.graft_session("dup", "-home-x-repo--claude-worktrees-feat", "-home-x-repo")
            if not dst or not os.path.isfile(dst):
                fails.append("graft: 没复制成目标目录")
            if not os.path.isfile(os.path.join(wt_dir, "dup.jsonl")):
                fails.append("graft: 原文件被搬走了(应该是复制,不是 move)")
            if st.graft_session("dup", "-home-x-repo", "-home-x-repo") is not None:
                fails.append("graft: 同源同目标应拒绝")
    finally:
        (st.PROJECTS_DIR, st.PROJECTS_GLOB, st.GROUPS_PATH, st._GROUPS_BAK,
         st.CLEAR_LINKS_PATH, st.RENAMES_PATH, st.SCAN_CACHE_BASE) = keep
        st.scan_cache_reset()      # 别把夹具那张表留给后面的自测
    return fails


def _selftest_done_slot() -> list:
    """锁 ✓ 标记回归：标记生效 / 有新消息自动撤销 / 批量改动计数。⏸ 0.65.0删除，三态槽只剩 ✓。"""
    import tempfile
    import session_state as st
    fails = []
    keep = st.DONE_PATH
    try:
        with tempfile.TemporaryDirectory() as d:
            st.DONE_PATH = os.path.join(d, "done-sessions.json")
            st.set_done("a", True)
            if not st.is_done("a"):
                fails.append("✓: set_done 没生效")
            st.set_done("b", True)
            done_ts = st._load_done()["b"]
            if st.undone_if_active("b", done_ts - 10):
                fails.append("✓: 旧消息不该触发自动撤销")
            if not st.undone_if_active("b", done_ts + 10):
                fails.append("✓: 标结束后又有新消息,应自动撤销")
            if st.is_done("b"):
                fails.append("✓: 自动撤销后 done 标记还在")
            n = st.set_done_many(["c", "e"], True)
            if n != 2:
                fails.append(f"✓: set_done_many 应改动 2 个,得 {n}")
    finally:
        st.DONE_PATH = keep
    return fails


def _selftest_buckets() -> list:
    """锁三档模型——这几条全是【会静默退化】的，没用例就守不住:

    ① 时钟不许改状态名:assistant 说完话晾多久都是 TAKEOVER,不许再冒出 IDLE。
       原来超 30 分钟改叫「空闲」,于是晾得越久越不显眼,该你管的被时间埋掉。
    ② 机器不许判「已结束」:pid=0 + 超长静默,state 保持原样。
       原来直接盖成 DONE,等于替用户宣布事情办完了(实测 50 条全是这么来的)。
    ③ done 只有五个入口:你点过 ✓(manual_done),交接完了(closed_by_handoff,0.11.13),
       回报交了「完成」、派出者读过(closed_by_report,0.11.29),
       会话外的判定读了对话、判它做完了(closed_by_verdict,0.19.0),
       或别的会话接着做了它手上的事(closed_by_superseded,0.24.0)。分桶只调 auto_closed。
    """
    import session_state as st
    fails = []

    # ① 超时的 assistant 收尾 —— idle_min 给 0 表示"立刻算超时"
    rec = {"message": {"role": "assistant", "content": [{"type": "text", "text": "好了"}]}}
    got = st._classify(rec, mtime=0, idle_min=0)      # mtime=0 = 1970 年，超时到底
    if got != st.TAKEOVER:
        fails.append(f"三档: 晾很久的 assistant 收尾应仍是 TAKEOVER,得 {got!r}（IDLE 回来了？）")
    if hasattr(st, "IDLE"):
        fails.append("三档: IDLE 常量又被加回来了 —— 它是纯时钟改名，别复活")

    # ① 待应答同理
    rec_u = {"message": {"role": "user", "content": [{"type": "text", "text": "帮我改下"}]}}
    got_u = st._classify(rec_u, mtime=0, idle_min=0)
    if got_u != st.PENDING:
        fails.append(f"三档: 晾很久的待应答应仍是 PENDING,得 {got_u!r}")

    # ③④ bucket 归属
    if st.bucket_of(st.RUN, False) != st.BUCKET_BUSY:
        fails.append("三档: RUN 应归 busy")
    for s in (st.TAKEOVER, st.PENDING, st.INTERRUPTED, st.STALLED,
              st.AWAIT_PERM, st.THINKING_STALL, st.UNKNOWN):
        if st.bucket_of(s, False) != st.BUCKET_READY:
            fails.append(f"三档: {s} 应归 ready(「要我接手」那一栏漏了它)")
    if st.bucket_of(st.TAKEOVER, True) != st.BUCKET_DONE:
        fails.append("三档: manual_done 应归 done")
    if st.bucket_of(st.DONE, False) != st.BUCKET_READY:
        fails.append("三档: 没点过 ✓ 也没交接，就不该进 done —— 机器不许凭「很久没动」猜它做完了")
    # ③ 交接完的入口只收「说完话停着」的：在跑、等授权、活着开着提问框的，进了 done 就吞掉提醒
    from types import SimpleNamespace as _NS
    idle = _NS(handed_off=True, state=st.TAKEOVER, awaiting_user=False, live=False)
    if not st.closed_by_handoff(idle):
        fails.append("三档: 交接完、停在 TAKEOVER 的会话应自动了结")
    if any(st.closed_by_handoff(_NS(**{**vars(idle), **kw})) for kw in (
            {"state": st.RUN}, {"state": st.AWAIT_PERM}, {"state": st.INTERRUPTED},
            {"awaiting_user": True, "live": True}, {"handed_off": False})):
        fails.append("三档: 在跑 / 等授权 / 已中断 / 活着开着提问框 / 没交接的，都不该自动了结")
    # ③ 回报边（0.11.29）：回报交了「完成」、派出者读的是这一版、之后没人跟它说话也没再干活
    rep = _NS(handed_off=False, state=st.TAKEOVER, awaiting_user=False, live=False, mtime=1000.0,
              last_human_ts=500.0, report_state="read", report_status=st.REPORT_DONE,
              report_mtime=900.0, report_read_at=990.0)
    if not (st.closed_by_report(rep) and st.auto_closed(rep)):
        fails.append("三档: 回报交了完成、派出者已读、之后没再干活的子会话应自动了结")
    if any(st.auto_closed(_NS(**{**vars(rep), **kw})) for kw in (
            {"report_state": "changed"}, {"report_state": "unread"}, {"report_status": "等拍板"},
            {"report_status": "未完成（兜底）"}, {"report_status": ""}, {"last_human_ts": 950.0},
            {"mtime": 990.0 + st.LIVE_MTIME_SEC + 1}, {"state": st.RUN},
            {"awaiting_user": True, "live": True})):
        fails.append("三档: 读后又改 / 没读 / 没做完 / 兜底 / 老回报 / 回报后你又说过话 / 读后又干活 / "
                     "在跑 / 开着提问框的，都不该因回报自动了结")
    # ③ 判定（0.19.0）：最新判定是完成、覆盖到最后一条消息、没有回报压着、停在等你
    ver = _NS(handed_off=False, state=st.TAKEOVER, awaiting_user=False, live=False, mtime=1000.0,
              verdict=st.REPORT_DONE, verdict_upto=1000.0, report_path="")
    if not (st.closed_by_verdict(ver) and st.auto_closed(ver)):
        fails.append("三档: 判定完成、覆盖到最后一条消息、没有回报的会话应自动了结")
    if not st.auto_closed(_NS(**{**vars(ver), "report_path": "/r.md", "report_mtime": 900.0, "last_human_ts": 950.0,
                                 "report_state": "read", "report_status": "等拍板", "report_read_at": 990.0})):
        fails.append("三档: 回报之后你又跟它聊过，判定完成应能了结（回报说的已不是现在的它）")
    if any(st.auto_closed(_NS(**{**vars(ver), **kw})) for kw in (
            {"verdict": st.REPORT_UNFINISHED}, {"verdict": st.REPORT_DECIDE}, {"verdict": st.VERDICT_FAILED},
            {"verdict": ""}, {"verdict_upto": 990.0}, {"state": st.RUN}, {"awaiting_user": True, "live": True},
            {"report_path": "/r.md", "report_mtime": 900.0, "last_human_ts": 500.0, "report_state": "read",
             "report_status": "等拍板", "report_read_at": 990.0})):
        fails.append("三档: 判定没做完 / 等拍板 / 判定失败 / 没判过 / 判定之后又有消息 / 在跑 / 开着提问框 / "
                     "回报等拍板且之后没人话的，都不该因判定自动了结")
    # ③ 被接替：有接替者、被接替之后没再动过、停在等你
    sup = _NS(handed_off=False, state=st.TAKEOVER, awaiting_user=False, live=False, mtime=1000.0,
              superseded_by="N", superseded_at=1000.0)
    if not (st.closed_by_superseded(sup) and st.auto_closed(sup)):
        fails.append("三档: 被接替、之后没再动过的会话应自动了结")
    if any(st.auto_closed(_NS(**{**vars(sup), **kw})) for kw in (
            {"superseded_by": ""}, {"mtime": 1000.0 + st.LIVE_MTIME_SEC + 1}, {"state": st.RUN},
            {"awaiting_user": True, "live": True})):
        fails.append("三档: 没被接替 / 被接替后又动过 / 在跑 / 开着提问框的，都不该因接替自动了结")
    return fails


def _selftest_live_guard() -> list:
    """锁删除守卫回归:pid=0 但 transcript 还新鲜的会话【不许删】。

    这是 Ona 侧实测到的 P0:proc_map 要求 argv 同时含 native-binary/claude 和 --resume,
    从面板新开(非 resume)的会话根本不带 session id → 不进 proc_map → pid=0 →
    「运行中不删」形同虚设。删了它进程不会停,下次写入还会重建文件,
    同一条会话的历史被切成 5 片,重建那片没 summary 变成「(无标题 xxxx)」。
    单删/批删/自动归档三条路都要挡住,故三条都断言。
    """
    import tempfile
    import session_state as st
    fails = []
    # TRASH_DIR 也必须一起 patch:它是模块级常量(PROJECTS_DIR 的派生),不换的话
    # 这个用例会把临时文件移进【你真实的】~/.claude/projects/.trash,
    # 而且 /tmp 与 ~ 常不同设备,os.replace 会直接失败。
    #
    # ⚠️ 四个配置文件常量也必须一起换,虽然本用例一句分组 / 一次「标记完成」都没写:
    # 删会话那条路**自己会写两个文件** ——
    #   `trash_session → set_group_id(sid, "")  → _save_groups_doc` (GROUPS_PATH/.bak)
    #   `trash_session → set_done(...)          → _save_json_dict`  (DONE_PATH)
    # 这个泄漏一直都在(本用例原先只换 PROJECTS_*),只是老代码的 `.bak` 仅在 legacy
    # 迁移首次写一次、平时不动,看不出来;`.bak` 改成每次写盘都滚动之后,跑一发
    # `--selftest` 就会拿测试数据**把你真实的
    # ~/.config/session-board/session-groups.json.bak 冲掉** ——
    # 正好毁掉那个改动想造出来的唯一退路。
    # ⚠️ **第一版只补了 GROUPS_PATH/_GROUPS_BAK,漏了 DONE_PATH** —— 同一条调用链上
    # 的两个分叉,抓了一个漏了一个。教训记在这:**按「这条路会写哪些文件」去补,
    # 别按「我这次在改哪个文件」去补。**
    keep = (st.PROJECTS_DIR, st.PROJECTS_GLOB, st.TRASH_DIR,
            st.GROUPS_PATH, st._GROUPS_BAK, st.DONE_PATH)
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            st.PROJECTS_GLOB = os.path.join(st.PROJECTS_DIR, "*", "*.jsonl")
            st.TRASH_DIR = os.path.join(st.PROJECTS_DIR, ".trash")
            st.GROUPS_PATH = os.path.join(d, "session-groups.json")
            st._GROUPS_BAK = st.GROUPS_PATH + ".bak"
            st.DONE_PATH = os.path.join(d, "done-sessions.json")
            proj = os.path.join(st.PROJECTS_DIR, "-w-repo")
            os.makedirs(proj)
            fresh = os.path.join(proj, "fresh.jsonl")
            old_f = os.path.join(proj, "old.jsonl")
            for f in (fresh, old_f):
                with open(f, "w", encoding="utf-8") as fh:
                    fh.write('{"type":"user","message":{"role":"user","content":"x"}}\n')
            os.utime(old_f, (time.time() - 3600, time.time() - 3600))   # 一小时没动

            if not st.looks_live("fresh", "-w-repo"):
                fails.append("live 守卫: 刚写过的 transcript 没被判成活体(会误删活会话)")
            if st.looks_live("old", "-w-repo"):
                fails.append("live 守卫: 一小时没动的被判成活体(该能删的删不掉)")
            if st.looks_live("nope", "-w-repo"):
                fails.append("live 守卫: 文件不存在时不该判活体")

            # 批量删除必须跳过新鲜的、删掉陈旧的
            import io, contextlib
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                _manage_trash_many("fresh:-w-repo,old:-w-repo")
            r = json.loads(buf.getvalue())
            if any(x["session_id"] == "fresh" for x in r.get("skipped", [])) is False:
                fails.append("live 守卫: --trash-many 没跳过新鲜会话(P0 本体)")
            if r.get("trashed") != 1:
                fails.append(f"live 守卫: --trash-many 应删掉 1 个陈旧会话,实得 {r.get('trashed')}")
            if os.path.isfile(fresh) is False:
                fails.append("live 守卫: 新鲜会话的 transcript 被删了")

            # 单删同口径
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                _manage_trash("fresh", "-w-repo")
            r2 = json.loads(buf2.getvalue())
            if r2.get("ok"):
                fails.append("live 守卫: 单删没挡住新鲜会话(与批删口径不一致)")
    finally:
        (st.PROJECTS_DIR, st.PROJECTS_GLOB, st.TRASH_DIR,
         st.GROUPS_PATH, st._GROUPS_BAK, st.DONE_PATH) = keep
    return fails


def _selftest_board_excludes_subagents() -> list:
    """锁「主看板只列主会话，边车里的 subagent transcript 一条都不进来」。

    今天已经成立 —— `PROJECTS_GLOB` 是 `projects/*/*.jsonl`，**只有一层深**，而
    subagent 住在 `projects/<proj>/<sid>/subagents/`，深两层，天然扫不到。
    但**成立不等于被锁住**：谁哪天把 glob 改成 `**` 想"顺便把子会话也收进来"，
    主看板会瞬间被几百条 agent 记录淹掉，而且没有任何测试会红。

    这条守卫的成本只有一个临时目录，买的是这个改动改不动。
    """
    import glob as _glob
    import tempfile
    import session_state as st
    fails = []
    keep_dir, keep_glob = st.PROJECTS_DIR, st.PROJECTS_GLOB
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            st.PROJECTS_GLOB = os.path.join(st.PROJECTS_DIR, "*", "*.jsonl")
            proj, sid = "-w-repo", "parent-1"
            os.makedirs(os.path.join(st.PROJECTS_DIR, proj, sid, "subagents"))
            os.close(os.open(os.path.join(st.PROJECTS_DIR, proj, f"{sid}.jsonl"),
                             os.O_CREAT | os.O_WRONLY))
            os.close(os.open(os.path.join(st.PROJECTS_DIR, proj, sid, "subagents",
                                          "agent-deadbeef.jsonl"), os.O_CREAT | os.O_WRONLY))
            found = {os.path.basename(p)[:-6] for p in _glob.glob(st.PROJECTS_GLOB)}
            if sid not in found:
                fails.append("扫描口径: 主会话自己都没扫到,夹具坏了")
            leaked = {n for n in found if n.startswith("agent-")}
            if leaked:
                fails.append(f"扫描口径: subagent transcript 混进主看板了 {sorted(leaked)}"
                             " —— PROJECTS_GLOB 只能一层深")
    finally:
        st.PROJECTS_DIR, st.PROJECTS_GLOB = keep_dir, keep_glob
    return fails


def _selftest_explain() -> list:
    """锁 `--explain` 的两件事：trace 不改判定，且每条分支都说得出自己是谁。

    **为什么必须有这条**：explain 的全部价值在于「它说的分支就是真正跑过的那条」。
    如果 trace 是在别处重推的，它会在第一次判据变更时静静说谎——那比没有 explain 更坏
    （你会照着错的诊断去改代码）。所以这里逐分支比对「带 trace / 不带 trace 的返回值必须
    逐字相同」，把「trace 是搭便车而非第二份判据」钉成回归。
    """
    import session_state as st                 # 与本文件其余自测同法（顶部是具名导入）
    fails = []

    def rec(role, content):
        return {"message": {"role": role, "content": content}}

    # (用例名, record, mtime, 期望分支子串)。mtime=0 → 1970 年，idle 到底；time.time() → 新鲜
    now = time.time()
    cases = [
        ("交互式工具", rec("assistant", [{"type": "tool_use", "name": "AskUserQuestion"}]),
         0, "交互式工具"),
        ("普通工具·新鲜", rec("assistant", [{"type": "tool_use", "name": "Bash"}]),
         now, "普通工具"),
        ("普通工具·超时", rec("assistant", [{"type": "tool_use", "name": "Bash"}]),
         0, "普通工具"),
        ("thinking", rec("assistant", [{"type": "thinking"}]), now, "thinking"),
        ("assistant收尾", rec("assistant", [{"type": "text"}]), 0, "text/其他收尾"),
        ("tool_result", rec("user", [{"type": "tool_result"}]), now, "user+tool_result"),
        # `claude -p --json-schema` 交卷（0.57.0）：同形的 user+tool_result，正文是 StructuredOutput 的回执，挨着放
        ("结构化交卷", rec("user", [{"type": "tool_result", "content": "Structured output provided successfully"}]),
         now, "StructuredOutput交完"),
        # 本地命令回显（`/compact`、`/model` 跑完 CLI 落的那条）。**它跟下面那条
        # 「user 待应答」在盘上逐字节同形**，区别只在正文里那个包裹标签 ——
        # 两条挨着放是有意的：谁把判据改松了，这两条会同时变成同一个分支而当场红。
        ("本地命令回显",
         rec("user", "<local-command-stdout>Compacted </local-command-stdout>"),
         now, "本地命令回显"),
        ("user待应答", rec("user", "随便一句话"), 0, "你发话待应答"),
        # 你按 Esc 留下的打断标记（0.9.0）。同上一对的道理：盘上也是一条 `user` 记录，
        # 区别只在正文，挨着「user 待应答」放，谁把判据改松了两条一起红。
        ("打断标记",
         rec("user", [{"type": "text", "text": "[Request interrupted by user for tool use]"}]),
         now, "打断标记"),
    ]
    seen_branches = set()
    for name, r, mt, want in cases:
        plain = st._classify(r, mtime=mt, idle_min=30)
        tr: dict = {}
        traced = st._classify(r, mtime=mt, idle_min=30, trace=tr)
        if plain != traced:
            fails.append(f"explain[{name}]: 传了 trace 就改了判定 —— {plain!r} vs {traced!r}。"
                         f"trace 必须是纯出参，不能影响返回值")
        if tr.get("state") != plain:
            fails.append(f"explain[{name}]: trace['state']={tr.get('state')!r} "
                         f"与返回值 {plain!r} 不一致 —— 诊断在说谎")
        if want not in (tr.get("branch") or ""):
            fails.append(f"explain[{name}]: 期望分支含 {want!r}，实得 {tr.get('branch')!r}")
        for k in ("role", "last_type", "idle", "idle_min", "content_shape"):
            if k not in tr:
                fails.append(f"explain[{name}]: trace 缺原始信号 {k}")
        seen_branches.add(tr.get("branch"))

    # 覆盖率反查：`_classify` 里有几个 `_hit(` 就该有几条不同分支被这批用例走到。
    # 少了 = 有分支没测；多了不可能（用例是穷举写的）。加分支忘加用例会在这里红。
    try:
        _src = open(st.__file__, encoding="utf-8").read()
        _n_hits = _src.count("return _hit(")
    except Exception:
        _n_hits = 0
    if _n_hits and len(seen_branches) != _n_hits:
        fails.append(f"explain: `_classify` 里有 {_n_hits} 条 `_hit(` 分支，"
                     f"但用例只走到 {len(seen_branches)} 条 —— 新加分支要补用例")

    if st.explain_session("zzzz-不存在的会话-zzzz") is not None:
        fails.append("explain: 不存在的会话应返回 None")
    return fails


def _selftest_topbar_width() -> list:
    """锁顶栏宽度回归:任何终端宽度下都不许溢出。

    这条是 Ona 两轮都报到的同一类病:门控常数写的是「从多宽开始加」而不是「加完有多宽」,
    于是 72–92 列(含最常见的 80 列)整段溢出、60 列中文行折行。改成先拼后量之后,
    用一个覆盖 50–160 列 × 中英 的扫描钉死——手工挑几个宽度测必然漏掉塌陷区
    (上一轮就是只测了 60/70/100,正好跳过 72–92)。

    ⚡【112 组共用一次取数】`wsl_stats()` 内部 `_cpu_total_pct` 有 0.2 秒采样 sleep,
    每组真取一次 = 112 × 0.2s ≈ 25 秒。这条量的是「拼出来的行有多宽」,与「每组是不是
    新取的数」无关 ⇒ 取一次冻住,112 组共用。实测(本机 WSL,数字随机器变):

        本组 / 所有子测试耗时之和     27.71s / 27.74s = 99.9%   ← 「99.8%」那个数是这个口径
        整轮 `--selftest` 墙钟        28.5s → 2.9s              (差额是解释器启动与 import)
        扫描循环本身                  27.7s → 0.03s
        本组整体                      27.7s → 2.6s

    最后那 2.6s 是剩下的【那一次】真取数:其中 2.5s 花在 `_host_probe` 调两次
    powershell.exe 拿宿主内存/磁盘(WSL→Windows interop,**CI 的 Linux runner 上不存在**),
    0.2s 是采样 sleep。⚠️ 别把这几个数当固定事实,换台机器就不是这个值,口径见上表。

    ⚠️ 这**不是**在修一个 flaky 测试:注入 cpu 0/5/100 × mem_used 0/3/99.9/999.9
    四组极值,溢出数恒为 0——判定不随实时数据翻转。是**纯提速 + 去组间随机**。
    """
    global wsl_stats                               # 下面要临时替换【本模块】的这个名字
    import system_metrics as sm
    fails = []
    keep_which, keep_cache = sm.shutil.which, sm._USAGE_CACHE
    keep_wsl = wsl_stats
    scans = 0                                      # 扫了几组
    hits = 0                                       # 冻住的那份被读到几次
    try:
        sm.shutil.which = lambda _x: None          # 强制估算态:标签最长,最容易溢出
        sm._USAGE_CACHE = os.path.join("/tmp", f".cutlet-selftest-usage.{os.getpid()}.json")

        # ⚠️【必须冻本模块的名字,不是 system_metrics 的】L46 是
        # `from system_metrics import ... wsl_stats ...` —— 名字在 import 那一刻就绑进了
        # `session_board` 的命名空间,`top_bar()` 读的是这里这一份。改 `sm.wsl_stats`
        # **完全无效**(实测:照样 112 次真取,一秒不省)。
        _snap = keep_wsl()

        def _frozen():                             # 112 组共用这一份
            nonlocal hits
            hits += 1
            return _snap

        wsl_stats = _frozen
        over = []
        for w in range(50, 161, 2):
            for lang in ("zh", "en"):
                scans += 1
                for line in top_bar(color=False, term_width=w, lang=lang):
                    d = _dwidth(line)
                    if d > w:
                        over.append((w, lang, d))
        if over:
            fails.append(f"顶栏宽度: {len(over)} 处溢出,例 {over[:3]}")
        # 【冻结失效必须当场红】失效的后果是**静默**的:断言照跑、判定照样对,只是
        # 每轮白烧 25 秒,而且 112 组又各看各的实时数据(去随机也一起没了)——
        # 没有任何东西会红,和「测试被抽走」是同型病。会失效的场景不假想:`top_bar`
        # 搬去别的模块、改成直接调 `sm.wsl_stats()`、取数点增减,都会让这里对不上。
        # 两个数都是跑出来的,不手写;对不上时按方向给出不同诊断,别让人照着假话去查。
        #
        # ⚠️【`scans == 0` 必须单独判,不能指望 `hits != scans`】`0 != 0` 是 False。
        # 把 `range(50, 161, 2)` 改成 `range(50, 50, 2)`,上面那条溢出断言也跟着哑掉
        # (`over` 恒空、不 append),而 `_ast_assert_counts` 静态数不出「循环没跑」——
        # **整组被掏空、条数照样 186、退出码 0**(实测)。mutmut 的标配变体里就有这一手。
        # 本闸的第一版正是这么写的:它在说「测试被抽走要红」,自己却继承了同一个洞。
        if scans == 0 or hits != scans:
            _why = ("一组都没扫到 —— 宽度扫描范围被改空了,上面那条溢出断言同时也是哑的"
                    if scans == 0 else
                    "top_bar 已不从 session_board.wsl_stats 取数,提速与去随机双双失效"
                    if hits < scans else
                    "每组取数不止一次 —— top_bar 的取数点增加了,冻结仍生效,但本处对账口径要跟着改")
            fails.append(f"顶栏宽度: 冻结对账不过(读到 {hits} 次,扫了 {scans} 组) —— {_why}")
    except Exception as e:
        fails.append(f"顶栏宽度: 扫描本身抛异常 {e!r}")
    finally:
        # ⚠️ 派生出来的估算快照/判定文件也要清。usage_snapshot() 会照 _USAGE_CACHE 派生出
        # `<base>-est-<hash>.json` / `<base>-no-bill.json` 并写进去，只删 _USAGE_CACHE 会把
        # 它们落在 /tmp；而 _prune_est_caches 的 glob 带着本进程的 pid，永远看不见别的 run
        # 留下的文件 → 每跑一次自测多攒一个，无上限（复核那台机器上一个 session 攒了 10+ 个）。
        #
        # ⚠️ 【整段必须包在 try 里】这是**清理动作，不是断言**：它一旦抛，下面那行恢复全局
        # 状态就永不执行，`sm.shutil.which` 会以 `lambda: None` 的状态泄漏给同进程后面所有
        # 子测试（四次对抗复核 R4-9）。同文件的 `_prune_est_caches` 正是这么写的，注释还写着
        # 「清不掉不致命，纯卫生动作」——这里当初没跟上。
        try:
            import glob as _glob
            _b, _e = os.path.splitext(sm._USAGE_CACHE)
            for _p in ([sm._USAGE_CACHE, f"{_b}-no-bill{_e}", f"{_b}-pool-ledger{_e}"]
                       + _glob.glob(f"{_b}-est-*{_e}")):
                try:
                    os.remove(_p)
                except Exception:
                    pass
        except Exception as _e:
            # ⚠️ 不许 `pass`。包 try 的目的是让下面那行恢复全局状态**无条件可达**，
            # 不是把清理失败变成静默通过 —— 五次对抗复核 R5-8 指出：包之前清理抛异常
            # 会 rc=1 当场中止（响亮），包之后变成绿 + /tmp 悄悄堆文件（安静），
            # 而 R-3 当初报的正是「/tmp 堆了 10+ 个」。所以记进 fails，两头都要。
            fails.append(f"顶栏宽度: 清理临时缓存失败 {_e!r} —— /tmp 会堆文件")
        # ⚠️ `wsl_stats` 与下面两个同理:恢复必须无条件可达。它是【产品函数】,泄漏出去
        # 会让同进程后面所有子测试看到一份冻住的假数据(比 `sm.shutil.which` 那次更狠)。
        wsl_stats = keep_wsl
        sm.shutil.which, sm._USAGE_CACHE = keep_which, keep_cache
    return fails


def _selftest_kv_load() -> list:
    """锁「名单类文件一条坏值不许清空整张表」。

    老写法把整个解析包在一个 try 里 → 一条坏值返回 {} → 紧接着任何一次 set_* 落盘
    就把整张表【永久】写空。done 名单是 60 天归档线的依据,丢了归档时机跟着变,
    而用户全程无感。负对照:把 _load_done 退回「整体 try + 推导式」,第 1 条必红。
    """
    import tempfile
    import session_state as ss
    fails = []
    keep = ss.DONE_PATH
    try:
        with tempfile.TemporaryDirectory() as td:
            ss.DONE_PATH = os.path.join(td, "done.json")

            # ① 一条坏值不许带走整张表
            with open(ss.DONE_PATH, "w", encoding="utf-8") as fh:
                json.dump({"good-1": 111.0, "bad": "不是数", "good-2": 222.0}, fh)
            got = ss._load_done()
            if sorted(got) != ["good-1", "good-2"]:
                fails.append(f"名单: 一条坏值应只丢自己,得 {sorted(got)}")

            # ② 整份 JSON 坏掉 → 空表 + 原文件挪成 .bad(覆盖前留尸体)
            with open(ss.DONE_PATH, "w", encoding="utf-8") as fh:
                fh.write("{截断的坏 json")
            if ss._load_done() != {}:
                fails.append("名单: 整份坏掉应返回空表")
            if not os.path.exists(ss.DONE_PATH + ".bad"):
                fails.append("名单: 整份坏掉应留下 .bad 尸体")
            if os.path.exists(ss.DONE_PATH):
                fails.append("名单: 坏文件应被挪走,不该留在原位")

            # ④ JSON 合法但**形状不对**(既不是 dict 也不是 list) → 隔离成 .bad + 空表
            #
            # 与 ② 不是同一条分支:② 走 JSONDecodeError(压根解析不了),这条是解析得出来、
            # 只是类型不对(手改成一个裸字符串/数字)。它原先零覆盖 —— 漏掉的后果与 ② 同级:
            # 不隔离就等于下一次落盘把那份数据永久覆盖掉,而用户全程无感。
            #
            # (这一条是 2026-09-15 补的。原 ④ 测的是「关 tab 忽略名单」那个裸列表加载器,
            #  随该功能整套删除一并去掉 —— 但**组的覆盖需求没缩水**,所以补一条真的进来,
            #  而不是把声明数字改小了事。)
            if os.path.exists(ss.DONE_PATH + ".bad"):
                os.remove(ss.DONE_PATH + ".bad")
            with open(ss.DONE_PATH, "w", encoding="utf-8") as fh:
                json.dump("这不是名单,是个字符串", fh)
            if ss._load_done() != {}:
                fails.append("名单: JSON 合法但形状不对应返回空表")
            if not os.path.exists(ss.DONE_PATH + ".bad"):
                fails.append("名单: 形状不对也应留下 .bad 尸体,别让下次落盘直接覆盖掉")
    except Exception as ex:
        fails.append(f"名单: 用例本身抛异常 {ex!r}")
    finally:
        ss.DONE_PATH = keep
    return fails


def _selftest_ts_tz() -> list:
    """锁 _parse_ts 对【带偏移】时间戳不再抹时区。

    老写法 `.replace(tzinfo=utc if s.endswith("Z") else None)` 把 `+08:00` 这类
    aware 时间戳变成 naive、再按本机时区解释 → 本周窗口起点静默偏几小时。

    ⚠️ 负对照要【与本机时区无关】才有效:只断言「Z 与等价偏移相等」的话,在 UTC+8
    的机器上老写法照样绿(naive 10:00 恰好就被解释成 CST 10:00)。所以主断言用
    「两个不同偏移之间的【差】」——老写法把两者都抹成同一个 naive 时刻,差恒为 0,
    任何时区的机器上都会红。
    """
    import system_metrics as sm
    from datetime import datetime
    fails = []
    # +08:00 与 -05:00 相差 13 小时,与本机时区无关
    d = sm._parse_ts("2026-08-15T10:00:00-05:00") - sm._parse_ts("2026-08-15T10:00:00+08:00")
    if abs(d - 13 * 3600) > 1:
        fails.append(f"时区: 两个不同偏移应差 13h,得 {d}s(偏移被抹掉了?)")
    # Z 与等价偏移必须同一时刻
    if abs(sm._parse_ts("2026-08-15T02:00:00Z") - sm._parse_ts("2026-08-15T10:00:00+08:00")) > 1:
        fails.append("时区: 02:00Z 与 10:00+08:00 应是同一时刻")
    # 无偏移(naive)维持原行为:按本机时区解释
    naive = sm._parse_ts("2026-08-15T10:00:00")
    if abs(naive - datetime(2026, 8, 15, 10, 0, 0).timestamp()) > 1:
        fails.append("时区: 无偏移时间戳应按本机时区解释(原行为)")
    # 空 / 坏值 → 0.0(调用方拿它跟周界比大小,不能抛)
    if sm._parse_ts("") != 0.0 or sm._parse_ts("not-a-time") != 0.0:
        fails.append("时区: 空值/坏值应返回 0.0")
    return fails


def _selftest_cost_scope() -> list:
    """锁「口径参数 ↔ 缓存 ↔ 输出标注」三者同源。同型缺陷 Ona 连报了三次:

    ① P1-a:K / 预算基数没进缓存键 → 120s 内 env 静默无效,且带 env 的实验会反向污染
       之后【不带 env】的正常输出。当时只把这两个参数补进比对。
    ② D1:紧接着新增的第三个参数 week_tz 又漏了,同一个坑原样复发。
    ③ D1-b:面板每 5 秒用默认口径重写同一个缓存文件,命令行侧的口径实验被抢跑,
       实测「删掉缓存后什么都不做,3 秒后文件自己回来了」。

    所以这里钉的不是某一个参数,而是【_cost_scope() 的每个键都必须既进文件名哈希、
    又进输出标注】——将来加第四个参数,漏了就在这里红。
    """
    import tempfile
    import system_metrics as sm
    fails = []
    ENVS = ("CUTLET_COST_K", "CUTLET_BUDGET_USD", "CUTLET_WEEK_TZ")
    keep_billing, keep_cache, keep_est = sm._billing, sm._USAGE_CACHE, sm.estimate_week_usage
    keep_env = {k: os.environ.get(k) for k in ENVS}
    calls = []

    class _StubBilling:     # 账单来源的桩（0.36.0 起账单来源是插件）：在不在由 present 定，取数恒失败
        present = False
        default_cost_k, cost_k_measured, default_budget_usd = 0.99, "2026-10-31", 2000.0

        def available(self):
            return self.present

        def fetch(self, period):
            return None

    prov = _StubBilling()
    sm._billing = lambda: prov

    def fake_est(windows=None):         # 估算要全盘扫 transcript,用例只关心缓存命中与否
        # 形参必须跟生产签名一致（`windows`）：真函数加参数时这里不跟上，整组用例会在
        # 第一条断言之前 TypeError —— 那正是本仓踩过两次的「测试看起来在跑、其实崩了」。
        calls.append(1)
        return {"cost_usd": 12.34, "list_usd": 15.43, "cw1h_usd": 2.97, "tokens": 1000,
                "by_kind": {"input": 100, "output": 100, "cache_write": 100, "cache_read": 700},
                "models": 1, "files_scanned": 1}

    def setenv(**kw):
        for k, v in kw.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

    def snap(name, want_recompute):
        """取一次快照,并断言它是否重新估算过(= 缓存有没有命中)。"""
        before = len(calls)
        got = sm.usage_snapshot()
        did = len(calls) > before
        if did != want_recompute:
            fails.append(f"口径缓存 {name}: 期望{'未命中缓存(重算)' if want_recompute else '命中缓存'}"
                         f",实际{'重算了' if did else '命中了'}")
        return got

    try:
        with tempfile.TemporaryDirectory() as d:
            prov.present = False                       # 强制估算态(没有账单来源)
            sm._USAGE_CACHE = os.path.join(d, "usage.json")
            sm.estimate_week_usage = fake_est

            base = dict(CUTLET_COST_K=None, CUTLET_BUDGET_USD=None, CUTLET_WEEK_TZ="Asia/Shanghai")
            setenv(**base)
            a = snap("基线首次", True)
            if not (a or {}).get("estimated"):
                fails.append("口径缓存 基线首次: 该走估算层,得 " + repr(a))
            snap("同口径重复", False)

            setenv(CUTLET_COST_K="0.5")
            b = snap("改 K", True)
            if (b or {}).get("cost_k") != 0.5:
                fails.append(f"口径缓存 改 K: 快照 cost_k 期望 0.5 得 {(b or {}).get('cost_k')!r}")

            setenv(CUTLET_COST_K=None, CUTLET_BUDGET_USD="500")
            c = snap("改预算基数", True)
            if (c or {}).get("budget_usd") != 500.0:
                fails.append(f"口径缓存 改预算: 期望 500.0 得 {(c or {}).get('budget_usd')!r}")

            setenv(CUTLET_BUDGET_USD=None, CUTLET_WEEK_TZ="Etc/UTC")
            e = snap("改周界时区", True)        # ← D1 本体:第三个参数必须也进缓存键
            if (e or {}).get("week_tz") != "Etc/UTC":
                fails.append(f"口径缓存 改时区: 期望 Etc/UTC 得 {(e or {}).get('week_tz')!r}")

            # ← D1-b 本体:各口径各存各的文件,后来的口径不会把先前那份冲掉
            setenv(**base)
            back = snap("回到基线", False)
            if (back or {}).get("week_tz") != "Asia/Shanghai":
                fails.append(f"口径缓存 回到基线: 期望读回 Asia/Shanghai 那份,"
                             f"得 {(back or {}).get('week_tz')!r}")

            # 估算全程不许碰实报快照那个文件(否则一次 PATH=/usr/bin:/bin 的实验就能把
            # 实报冲掉,随后 120s 内的正常调用读回估算 → 预算条在实报/估算之间抖)
            if os.path.exists(sm._USAGE_CACHE):
                fails.append("口径缓存: 估算写进了实报快照文件 usage.json,会污染实报")

            # ← D2 本体:时区名打错时,标注必须是【实际生效】的那个,不能照抄错名字
            setenv(CUTLET_WEEK_TZ="Nope/Nope")
            bad = snap("打错时区名", True)
            if (bad or {}).get("week_tz") == "Nope/Nope":
                fails.append("口径标注 打错时区名: week_tz 照抄了不存在的时区名,"
                             "拿它跟账单对账的人会误以为口径一致")
            if (bad or {}).get("week_tz") != sm.week_window()[1]:
                fails.append(f"口径标注 打错时区名: 标注 {(bad or {}).get('week_tz')!r} "
                             f"与实际生效 {sm.week_window()[1]!r} 不一致")
            # ⚠️ 上面那条是【自我指涉】的——拿快照的标注跟 week_window() 自己比，
            # 所以 week_window() 回落时返回什么它都过。三次对抗复核 R-3 实测：把回落值
            # 改回 `time.tzname[0]`，selftest / pytest / node / agent-trace **四道闸全绿**，
            # 而渲染出来的周界肉眼可见是错的。所以必须**钉死哨兵本身**。
            #
            # ⚠️ 【两支都要测】回落有两条路：env 设了但解不动（此处），以及 **env 根本没设**
            # ——后者才是每台真实机器走的那条。四次对抗复核 R4-6(b) 实测：把回落拆成两支、
            # 只让「打错」那支回空串，自测照样全绿，而生产态 `week_window()` 回 'EST'、
            # 渲染出 2026-08-30 23:00（周日），N-4 那个夏令时故障原样复发。
            for _label, _env in (("打错时区名", "Nope/Nope"), ("env 未设(生产态)", None)):
                if _env is None:
                    os.environ.pop("CUTLET_WEEK_TZ", None)
                else:
                    os.environ["CUTLET_WEEK_TZ"] = _env
                if sm.week_window()[1] != "":
                    fails.append(f"口径标注 回落哨兵[{_label}]: week_window() 必须回空串"
                                 f"(=「按本机算的、没有 IANA 名」)，得 {sm.week_window()[1]!r}。"
                                 f"回 time.tzname[0] 会让 _fmt_in_tz 把 EST/CET/MST/HST 当成"
                                 f"固定偏移无 DST 的区解析，夏令时偏一小时")
            os.environ["CUTLET_WEEK_TZ"] = "Nope/Nope"      # 复原，后面还要用 bad

            # 并钉死消费端：拿到哨兵**不许把它交给 ZoneInfo**。
            # ⚠️ 不能断「渲染结果 == localtime」——那是**空断言**：`ZoneInfo("")` 抛
            # ValueError，except 分支回的就是同一个 localtime 字符串，两条路径产出逐字相同。
            # 四次对抗复核 R4-6(a) 实测：把 `if not tz_name:` 那条守卫整个删掉，四道闸照绿。
            # 所以改成**监视 ZoneInfo 有没有被调用**——这才是那条守卫真正要保证的性质。
            import zoneinfo as _zi
            _zi_calls = []
            _keep_zi = _zi.ZoneInfo

            class _SpyZoneInfo(_keep_zi):                   # type: ignore[misc,valid-type]
                def __new__(cls, key):
                    _zi_calls.append(key)
                    return _keep_zi(key)

            _ts = sm.week_window()[0]
            _zi.ZoneInfo = _SpyZoneInfo
            try:
                sm._fmt_in_tz(_ts, "Asia/Shanghai")   # 阳性对照，见下
                _probe_works = bool(_zi_calls)
                _zi_calls.clear()
                _got = sm._fmt_in_tz(_ts, "")
            finally:
                _zi.ZoneInfo = _keep_zi
            # ⚠️ 【探针自检】上面先拿一个**真时区名**走一遍，确认探针真的看得见调用。
            # 没有这一步，本组断言会在探针失效时静默退化成空断言 —— 而它恰恰是为了替换
            # 一条空断言才写的（R4-6a）。失效场景具体存在：`_fmt_in_tz` 现在是在**函数体内**
            # `from zoneinfo import ZoneInfo`，所以打模块属性才拦得住；哪天有人把这个 import
            # 提到文件顶部，探针就再也记录不到任何调用，下面那条 `if _zi_calls` 恒不成立。
            if not _probe_works:
                fails.append("口径标注 回落哨兵: ZoneInfo 探针失效（真时区名也没被记录到）——"
                             "多半是 _fmt_in_tz 里的 `from zoneinfo import ZoneInfo` 被提到了"
                             "模块顶层，打模块属性拦不住了。探针不修，下面那条断言就是空的")
            if _zi_calls:
                fails.append(f"口径标注 回落哨兵: _fmt_in_tz 拿到空哨兵却调了 ZoneInfo"
                             f"({_zi_calls!r})。空串不是时区名，必须直接走 localtime；"
                             f"靠 ZoneInfo 抛异常再 except 回落是巧合不是设计——"
                             f"上游哪天让 ZoneInfo('') 不抛了，就静默变成错的时区")
            if _got != time.strftime("%Y-%m-%d %H:%M", time.localtime(_ts)):
                fails.append("口径标注 回落哨兵: _fmt_in_tz(ts, '') 没渲染成本机时间")

            # 防「加了第四个口径参数,只加进哈希忘了加进标注」
            for k, v in sm._cost_scope().items():
                # 配置保留旧兜底值；输出不得把它当作本人上限，必须明确为空。
                expected = None if k == "budget_usd" and (bad or {}).get("budget_source") == "fallback" else v
                if (bad or {}).get(k) != expected:
                    fails.append(f"口径标注: {k} 期望 {expected!r}，得 {(bad or {}).get(k)!r}")

            # 实报快照优先于估算
            setenv(**base)
            real = {"budget_usd": 2000.0, "week_cost_usd": 42.0, "week_pct": 2.1,
                    "week_requests": 7, "today_usd": 1.0, "week_by_tool": {}}
            with open(sm._USAGE_CACHE, "w", encoding="utf-8") as fh:
                json.dump(real, fh)
            fresh = snap("有新鲜实报", False)
            if (fresh or {}).get("estimated") or (fresh or {}).get("week_cost_usd") != 42.0:
                fails.append(f"实报优先: 有新鲜实报却没用它,得 {fresh!r}")

            # 有账单来源的机器上,不许读回估算缓存(基线口径那份此刻仍新鲜,且它是
            # 没有账单来源时造出来的 → est_reason=no-provider),
            # 且账单来源取数失败时应复用【过期的实报】而不是掉进估算。
            # 过期但仍在本账单周里：上一周落盘的实报按设计不复用（`sm._bill_cache_current`），周一刚过周界时
            # now−9999 会落进上一周、这条自测就变红，所以取「过期」与「本周起点」中较晚的一个
            # （残留：周界后最初 `_USAGE_TTL` 秒内两条凑不齐，这份缓存走新鲜支，下面的 `stale` 断言可能红，每周约2分钟）
            _old = max(time.time() - 9999, max(sm.week_window()[0], sm.registry_week_start(time.time())))
            os.utime(sm._USAGE_CACHE, (_old, _old))
            prov.present = True                         # 有账单来源但取数必失败
            stale = snap("有账单来源 + 只剩过期实报", False)
            if (stale or {}).get("estimated"):
                fails.append(f"实报优先: 有账单来源却读回了 PATH 实验留下的估算缓存,"
                             f"预算条会抖,得 {stale!r}")
            elif (stale or {}).get("week_cost_usd") != 42.0 or not (stale or {}).get("stale"):
                fails.append(f"实报优先: 过期实报应带 stale=True 复用,得 {stale!r}")

            # 账单来源【在但取数失败】(版本升级后参数对不上就是这样):没有任何实报可用,
            # 只能估算。此时估算缓存【必须】继续生效——否则每次刷新都全盘重扫 transcript
            # (本机实测 0.62s,面板每 5 秒一次),缓存等于白建。
            os.remove(sm._USAGE_CACHE)                  # 连过期实报也没有
            broken1 = snap("账单来源坏掉 首次", True)
            if (broken1 or {}).get("est_reason") != "provider-failed":
                fails.append(f"估算归因: 账单来源在但取数失败,est_reason 应为 provider-failed,"
                             f"得 {(broken1 or {}).get('est_reason')!r}")
            snap("账单来源坏掉 缓存仍生效", False)
    except Exception as ex:
        fails.append(f"口径缓存: 用例本身抛异常 {ex!r}")
    finally:
        sm._billing, sm._USAGE_CACHE, sm.estimate_week_usage = keep_billing, keep_cache, keep_est
        for k, v in keep_env.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
    return fails


def _ast_assert_counts(src_path: str | None = None) -> dict:
    """从**源码**实算每个 `_selftest_*` 的断言点数。这就是条数口径的唯一定义。

    `src_path=None` 表示本文件；传路径可以算**别的模块**的（`system_metrics.py` 里也有
    `_selftest_*`，见 groups 表第三列的 `mod:func` 写法）。口径与本文件完全相同 ——
    只有一处口径，跨不跨模块都一样，否则又多一种「两个数字互相比对」的自我指涉。

    口径（与 `_selftest()` 里 groups 表上方那段散文一致，这里是它的可执行版本）：
      · 一个「断言点」= 一处可能产出一条失败记录的**静态执行点**，即 `fails.append(...)`
        或 `fails += ...`；
      · `for` 循环：迭代对象是**字面量列表/元组**时按元素数展开（用例表就是这么写的），
        否则按 1 计 —— 这处保守低估是已知的（`for k, v in _cost_scope().items()`
        静态 1、运行期 3），方向安全：低报只会让下限闸失灵敏，不会假红；
      · `except` 兜底分支里的 append **不计**（那是异常路径，不是断言）；
      · **内嵌断言助手按调用点计**：`_selftest_cost_scope` 把断言收进了 `snap()`，
        「数定义」得 13、「数定义 +1」得 14、「数每个调用点」得 24 —— 同一个函数三种答案，
        本表一律取最后一种（调用点才是真正会产出失败的地方）。

    **为什么要在运行期实算，而不是继续手写**：这张表的数字被手改绕过过五次
    （详见 `_selftest()` 里那段），根因就是「手写的数字与真正在跑的代码之间没有强制关系」。
    实算之后，任何手改都会当场对不上。
    """
    import ast as _ast
    # ⚠️ `utf-8-sig` 不是可选项：解释器自己会跳过 BOM，`open(..., "utf-8")` **不会**，
    # 于是源码带 BOM 时 `ast.parse` 报 `SyntaxError: invalid non-printable character
    # U+FEFF`，**指着第 1 行的 shebang** —— 而同一个文件 `--json` 跑得好好的。
    # 排查的人会去找一个根本不存在的语法错误，而这道闸挡着所有人的 PR
    # 。
    #
    # 读不到 / 解析不了就回 `{}`，由调用方报一条**看得懂的失败**。这道闸自己抛异常等于
    # 用一个 traceback 挡住所有人的 PR，而 traceback 指向的位置对排查毫无帮助。
    try:
        with open(src_path or __file__, encoding="utf-8-sig") as _fh:
            _tree = _ast.parse(_fh.read())
    except Exception:
        return {}
    out = {}
    for _fn in _tree.body:
        # ⚠️ 除了 `_selftest_*`，**`_selftest` 自己也要数** —— 内联那三组（resume / project /
        # wiring）没有独立函数，就长在它体内。不数它，`_INLINE` 就只能跟 groups 表互相比对，
        # 而两边都是手写的、可以一起错（八次复核内实测踩了两次：wiring 3→8、8→15）。
        if not (isinstance(_fn, _ast.FunctionDef)
                and (_fn.name == "_selftest" or _fn.name.startswith("_selftest_"))):
            continue
        helpers = set()
        for nd in _ast.walk(_fn):
            if isinstance(nd, _ast.FunctionDef) and nd is not _fn:
                for sub in _ast.walk(nd):
                    if (isinstance(sub, _ast.Attribute) and sub.attr == "append"
                            and isinstance(sub.value, _ast.Name) and sub.value.id == "fails"):
                        helpers.add(nd.name)
                        break
        total = 0

        def walk(nodes, mult=1):
            nonlocal total
            for nd in nodes:
                if isinstance(nd, (_ast.FunctionDef, _ast.ClassDef)):
                    continue                       # 助手定义本身不计，只计其调用点
                if isinstance(nd, _ast.Try):
                    walk(nd.body, mult)            # except 兜底不计
                    continue
                if isinstance(nd, _ast.For):
                    it = nd.iter
                    k = len(it.elts) if isinstance(it, (_ast.List, _ast.Tuple)) else None
                    walk(nd.body, mult * (k or 1))
                    continue
                if isinstance(nd, (_ast.If, _ast.While, _ast.With)):
                    walk(nd.body, mult)
                    walk(getattr(nd, "orelse", []), mult)
                    continue
                if isinstance(nd, _ast.Expr) and isinstance(nd.value, _ast.Call):
                    f = nd.value.func
                    if (isinstance(f, _ast.Attribute) and f.attr == "append"
                            and isinstance(f.value, _ast.Name) and f.value.id == "fails"):
                        total += mult
                        continue
                if isinstance(nd, _ast.AugAssign) and isinstance(nd.target, _ast.Name) \
                        and nd.target.id == "fails":
                    total += mult
                    continue
                for sub in _ast.walk(nd):          # 助手调用点（可能藏在赋值右侧）
                    if isinstance(sub, _ast.Call) and isinstance(sub.func, _ast.Name) \
                            and sub.func.id in helpers:
                        total += mult

        walk(_fn.body)
        out[_fn.name] = total
    return out


def _selftest() -> int:
    """锁解析格式回归:--resume 两形式(空格/等号) + project_dir 两布局(外部账单插件/Ona)
    + 分组存储四条 + /clear 延续三条 + 虚拟分组/graft 去重(见各 _selftest_* 函数)。
    这些格式假设错过一次就让资源列/项目名/用户分组静默坏掉,故用确定性断言钉住。
    纯标准库。**不碰用户真实配置**这一条由调用点保障 —— `main()` 在 `--selftest`
    分支里把扫描缓存整轮关进一次性目录（各组的 `keep` 元组另有一份更细的重定向）。"""
    from types import SimpleNamespace as NS
    U = "f7550b2b-a97a-4ae1-b933-b617ef293c7a"
    fails = []
    for parts, want, name in [
        (f"claude --resume {U} --debug".split(), U, "resume: CLI 空格形式"),
        (f"claude --resume={U} --debug".split(), U, "resume: VSCode 扩展等号形式"),
        ("claude --debug".split(), "", "resume: 无 --resume"),
    ]:
        got = resume_sid(parts)
        if got != want:
            fails.append(f"{name}: 期望 {want!r} 得 {got!r}")
    for s, want, name in [
        (NS(project_dir="-home-devuser-projects-demo-repo", cwd="/home/devuser/projects/demo-repo"),
         "demo-repo", "project: ~/projects 布局"),
        (NS(project_dir="-workspaces-demo-repo", cwd="/workspaces/demo-repo"),
         "demo-repo", "project: /workspaces 布局"),
        (NS(project_dir="-tmp-ralph-demo", cwd="/tmp/ralph-demo"), "demo", "project: tmp 回退"),
    ]:
        got = _project_name(s)
        if got != want:
            fails.append(f"{name}: 期望 {want!r} 得 {got!r}")
    # 【自测分组表 —— 调用与条数写在同一行，不许分家】
    #
    # 为什么做成表：原先是 15 行 `fails += _selftest_xxx()`，外加一句**硬编码**的
    # "SELFTEST PASS (101 项…)"。两者之间没有任何关联，实测到两个后果：
    #   ① 把一行 `fails += _selftest_groups()` 注释掉 —— CI 那道
    #      `grep -c 'fails += _selftest_'` 仍读到 15（grep 数的是字符串，注释里照样命中）、
    #      banner 仍谎报 101、还继续列着已经不跑的「groups 4」。闸绿、banner 说谎，两层同时失灵。
    #   ② 那个 101 **谁也推导不出来**：banner 自己的分项加起来只有 89，而
    #      `_selftest_buckets` 被调用却压根没进分项。
    # 做成表之后没有可单独注释的调用行，删一组就是删一行、条数跟着掉，CI 卡下限就逮得到。
    #
    # ⚠️ 各组条数**沿用原来的手数**（buckets 那 13 条是本次补的），不是运行时统计出来的。
    # 要精确到条，得让每个 `_selftest_*` 回报自己跑了多少 —— 那是 15 个函数的签名改动，
    # 留给后续。本表解决的是「整组被抽走没人知道」，不解决「组内少两条没人知道」。
    # 【第二列数的是「断言点」——静态可数的失败产生点，不是「场景数」】
    #
    # ⚠️ 这个口径是 2026-09-04 二次对抗复核（N-7）之后才统一的。此前这一列**混了两种
    # 量纲**：有的格子数场景、有的数断言，加起来的 102 不是任何一种东西的数量。实测错了
    # 5 格（用 AST 数 `fails.append` / `fails +=` 站点、按字面量可数的 for 展开、
    # 排除 except 兜底分支）：
    #     groups 4→10   clear-link 3→8   virtual/graft 13→23
    #     has-teammates-done 7→6          cost-scope 14→24
    # 前四格无歧义。cost-scope 那格特殊：它把断言收进了内嵌助手 `snap()`，于是
    # 「数定义」得 13、「数定义+1」得 14、「数每个调用点」得 24 —— 同一个函数三种答案。
    # 本表**一律数调用点**：`snap()` 每被调一次就可能产出一条失败，它就是一条断言，
    # 只是被提取成了函数。加新断言时按这个口径数，别数场景。
    #
    # （方向是保守的：低报只会让下限闸失去部分灵敏度，不会假红。所以 N-7 是 🟡 不是 🔴。）
    #
    # ⚠️ 残留一处口径歧义（三次对抗复核 R-10，未修，保守方向）：`_selftest_cost_scope`
    # 里有个 `for k, v in sm._cost_scope().items():` 包着一条 append —— 静态是 1 个站点、
    # 运行期是 3 条（一个口径参数一条），且**加第四个口径参数时会涨**。于是那条
    # 「加了参数忘了同步标注」的断言越有价值，本表的数就越偏低。同类的还有下面那条
    # `for k, v in ...` 型的循环：只要迭代对象不是字面量，静态就数不出真实条数。
    groups = (
        ("resume", 3, None),                 # 内联在上方，没有独立函数
        ("project", 3, None),                # 同上
        ("wiring", 18, None),                 # 覆盖率反查（四条检查、8 个断言点），内联在下方
        ("groups", 10, "_selftest_groups"),
        ("clear-link", 8, "_selftest_clear_link"),
        ("virtual/graft", 23, "_selftest_virtual_groups"),
        ("done-slot", 5, "_selftest_done_slot"),  # 0.65.0删⏸，三态槽只剩 ✓
        ("buckets", 22, "_selftest_buckets"),  # 原 banner 漏了这一组；0.11.13 补交接两条，0.11.29 补回报两条，0.19.0 补判定三条，0.24.0 补接替两条
        ("live-guard", 7, "_selftest_live_guard"),
        ("has-teammates-done", 7, "eegst:_selftest_has_teammates_done"),   # +1 = 桩生效性正对照
        ("sort-run-first", 4, "eegst:_selftest_sort_after_state_final"),
        ("teammate-total", 2, "eegst:_selftest_teammate_total_counting"),
        ("board-excludes-subagents", 2, "_selftest_board_excludes_subagents"),
        ("explain", 10, "_selftest_explain"),
        ("topbar-width", 2, "_selftest_topbar_width"),   # +1 = 冻结失效当场红
        ("ts-tz", 4, "_selftest_ts_tz"),
        ("kv-load", 6, "_selftest_kv_load"),  # 0.65.0删 pinned 旧列表格式那条
        # usage-schema（6）0.36.0 随账单来源挪进宿主仓库插件，改成 test_宿主账单插件 的用例
        ("cost-scope", 29, "_selftest_cost_scope"),   # N-4 回落哨兵：R-3 的 2 条 + R4-6 的 3 条(含探针自检)
        # ⚠️ 第三列写成 `mod:func` = **别的模块里**的自测，由本表统一驱动。
        # 这一行是本闸原先的盲区被踩中之后补的：`system_metrics.py` 里写了
        # `_selftest_sidecar_glob`，它的 docstring 明说「有两个调用方…以及 session_board.py
        # 的聚合 --selftest（真正会被人跑到的那个）」，**而那句当时是假的** —— 本表里没有
        # 它、CI 里也没有跑 `system_metrics.py --selftest` 的步骤，3 条断言一次都不执行，
        # banner 仍是 145 项、毫无异样。下面第 ④ 条反查那时只扫本模块的 globals，
        # 够不着别的模块，所以连「定义了没进表」都报不出来。
        ("sidecar-glob", 4, "sm:_selftest_sidecar_glob"),
        # 以下两组来自 。它的基线早于本表的表驱动重构，原本挂在那串平铺的
        # `fails += _selftest_*()` 调用上；解冲突时取本表这边，两组按 AST 实算补进来。
        ("graft-teammates", 7, "eegst:_selftest_graft_teammates"),
        ("workflow-fanout", 9, "eegst:_selftest_workflow_fanout"),
    )
    # ══ 覆盖率反查（四条）════════════════════════════════════════════════════
    # 守的性质只有一个：**表里声明的条数，必须真有对应的断言在跑**。
    #
    # ⚠️ 【这一版是第四次重写，前三版全部被绕过 —— 补丁式堵法已证明不收敛】
    #   v1 「函数还在、没进表」（N-8）
    #       → 绕法 R-6：置 None 之后**把死函数也删掉**，反查没得逮
    #   v2 「置 None 的行必须在白名单里」（R-6）
    #       → 绕法 R4-2/D2b：第三列换成 `lambda: []`（不是 None，白名单管不着）+ 删死函数
    #       → 绕法 R4-2/D1 ：整行删掉，把条数折进白名单里的内联行
    #   v3 「函数名双射 + 内联行条数字典 + 组名不重复」（R4-2）
    #       → 绕法 R5-1：把条数折进**函数支撑**的行（内联行没动，双射两边同时少一个名字）
    #       → 绕法 R5-2：`@functools.wraps` 装饰器掏空整组 —— `__name__` 被 wraps 抄过去，
    #                    双射照样相等，**banner 逐字不变**，23 条断言一条不跑
    #
    # 五次绕过的共同根因：**声明的数字是手写的，与真正在跑的代码之间没有任何强制关系**。
    # 所以 v4 不再堵拼法，改成从两个方向把这层关系钉死：
    #   ① 条数由**本文件的 AST 实算**得出，手写的数字必须与它相等 → 手改任何格子都会红
    #   ② 校验 `__code__.co_name`（`functools.wraps` **抄不走**它，lambda 是 `<lambda>`，
    #      `functools.partial` 根本没有 `__code__`）→ 函数被替换就会红
    # 第三列因此改成**函数名字符串**，派发走 `globals()`：表变成纯声明，名字有唯一来源。
    #
    # AST 计数器 `_ast_assert_counts()` 就是本表口径的**唯一定义**（散文口径见表上方那段）。
    # 加断言时不必手数：跑一次自测，红了会直接告诉你该填几。
    # 第三列的 `mod:func` 解析。`mod` 必须是本模块里能取到的模块对象（顶部 import 的、
    # 或函数内 `import system_metrics as sm` 之后注册进来的），这样「表里写的名字」与
    # 「真正被调用的对象」仍然只有一个来源，不引入第二处映射。
    import inspect as _inspect                 # 派发前分辨生成器函数（FG-1）
    import system_metrics as sm                # 本文件其余地方也是这么按需导入的
    # 内核自测。
    # ⚠️ **装机副本里没有这个文件**（`.vscodeignore` 有意排掉，测试不进发布物），
    # 所以这里必须给一句人话 —— 否则装机后跑 `--selftest` 只有一个裸
    # `ModuleNotFoundError`，看到它的人在装机环境、而解释那句话写在仓里，他够不着。
    try:
        import eeg_selftest as eegst
    except ImportError as _e:
        eegst = None
        _eeg_groups = {g[0] for g in groups
                       if isinstance(g[2], str) and g[2].startswith("eegst:")}
        fails.append(
            f"内核自测模块缺席（{_e}）—— **这在装机副本里是有意的**："
            f"`eeg_selftest.py` 被 .vscodeignore 排除，测试不随 .vsix 发布。"
            f"请到源目录 demos/cutlet-bro/scripts/ 跑 `--selftest`。"
            f"受影响的 {len(_eeg_groups)} 组已跳过：{sorted(_eeg_groups)}")
        # 把那几行从表里摘掉，别让它们各刷一条「引用了未注册的模块前缀」
        # 把上面这句真正的解释淹掉（与下面 `_badcol` 那处同一个处理）。
        groups = tuple(g for g in groups if g[0] not in _eeg_groups)
    # ⚠️ **必须在函数体内 import，不能提到模块顶部**：`eeg_selftest.py` 不随 .vsix 发布
    # （`.vscodeignore` 排了它，理由与 `test_*.py` 一样：测试与夹具不进发布物）。
    # 顶部 import 会让装机后的扩展**连 `--json` 都起不来** —— 整个看板黑掉，
    # 而本仓已经为「顶层 import 失败打崩看板」这件事写过不止一条教训。
    # 代价写明：装机后的副本跑 `--selftest` 会 ImportError。扩展从不调它（已实扫确认），
    # 开发与 CI 都跑源目录那份，两处都有这个文件。
    _modules = {"sm": sm, "eegst": eegst}      # 跨模块自测的注册表；新增模块在这里加一行
    def _split(_fnm):
        """`"sm:_selftest_x"` → (模块对象, 裸函数名, 该模块源码路径)；无冒号则是本模块。"""
        if ":" in _fnm:
            _m, _bare = _fnm.split(":", 1)
            _mod = _modules.get(_m)
            return _mod, _bare, getattr(_mod, "__file__", None)
        return None, _fnm, None

    _counts_by_path: dict = {}
    def _counts_for(_path):
        """按源码路径缓存 AST 实算结果 —— 一个文件只解析一次。"""
        if _path not in _counts_by_path:
            _counts_by_path[_path] = _ast_assert_counts(_path)
        return _counts_by_path[_path]

    # ⓪ 第三列必须是 `None` 或字符串。否则下面 `":" in _fnm` 会 TypeError、
    #    `globals()[函数对象]` 会 KeyError —— 又是一个 traceback 顶掉全部诊断。
    #    这条在本表改成「函数名字符串」之前就存在（七次复核发现 2 判为非回归），
    #    但它与本闸「不许自己抛异常」的原则冲突，顺手收掉。
    _badcol = [n for n, _, f in groups if not (f is None or isinstance(f, str))]
    if _badcol:
        fails.append(f"覆盖率反查：组 {_badcol} 的第三列既不是 None 也不是函数名字符串 —— "
                     f"本表要的是**名字**，派发走 globals()/getattr（直接放函数对象会绕过 "
                     f"co_name 身份校验，那正是历史上被绕过的第 2、3 种拼法）")
        groups = tuple(g for g in groups if g[0] not in set(_badcol))

    _counts = _ast_assert_counts()
    if not _counts:
        # 读不到/解析不了本文件（源码被删、权限、BOM 之外的编码问题……）。报一条读得懂的，
        # 别让下面 15 行都刷「找不到定义」把真正的原因埋掉。
        fails.append("覆盖率反查：读不到或解析不了本文件的源码，条数无从核对 —— "
                     "这道闸此刻是失效的，先修它再看别的")

    # ① 声明条数 == AST 实算条数（函数支撑的行）。杀 R5-1、D1，以及一切手改数字。
    for _name, _n, _fnm in groups:
        if _fnm is None or not _counts:
            continue
        _mod, _bare, _path = _split(_fnm)
        if _fnm != _bare and _mod is None:
            fails.append(f"覆盖率反查：组「{_name}」引用了未注册的模块前缀 {_fnm!r} —— "
                         f"请把该模块加进 _modules")
            continue
        # ⚠️ 跨模块必须把「读不到源码」与「找不到定义」分开报（七次复核发现 3/4）。
        # 本文件那份有专门的「这道闸此刻是失效的」文案，跨模块原先一律复用「被删了？」——
        # 于是 system_metrics.py 语法错 / 没读权限 / 文件不在，三种都被报成「有人把
        # _selftest_sidecar_glob 删了」，排查方向被指错。
        if _fnm != _bare and not _path:
            # ⚠️ `__file__` 取不到时**不许回落去查本文件的 counts**：那是拿本模块的表去查
            # 跨模块的名字，今天因为名字不重合会红，可一旦两边同名同条数就是**假绿**。
            # （现实里 system_metrics 永远有 __file__，要它为 None 得是 namespace package /
            #  内建 / frozen；复核未能构造出现实触发场景，但方向必须钉死。）
            fails.append(f"覆盖率反查：组「{_name}」的模块拿不到 __file__，条数无从核对 —— "
                         f"这一组的闸此刻是失效的，先修它再看别的")
            continue
        _sub = _counts_for(_path) if _path else _counts
        if _path and not _sub:
            fails.append(f"覆盖率反查：读不到或解析不了 {os.path.basename(_path)} 的源码，"
                         f"组「{_name}」的条数无从核对 —— 这一组的闸此刻是失效的。"
                         f"注意这**不是**「函数被删了」，别往那个方向查")
            continue
        _real = _sub.get(_bare)
        if _real is None:
            fails.append(f"覆盖率反查：表里的 {_fnm} 在 "
                         f"{os.path.basename(_path) if _path else '本文件'} 里找不到定义（被删了？）")
        elif _real != _n:
            fails.append(f"覆盖率反查：组「{_name}」声明 {_n} 条，而 {_fnm} 里 AST 实算 "
                         f"{_real} 条。改断言时把表里的数字一起改成 {_real}；"
                         f"若数字没动而实算变了，多半是有人把别的组的条数折了进来")

    # ② 表里接的必须是**本文件里那个同名函数本人**，不是它的包装器/替身。
    #    `functools.wraps` 会把 `__name__`/`__doc__` 抄给包装器，**但抄不走 `__code__`**：
    #    包装器的 `co_name` 是内层函数名（如 `_w`），lambda 是 `<lambda>`，
    #    `functools.partial` 连 `__code__` 都没有。
    #
    # ⚠️ 【这条注释原先写着「这是唯一伪造成本足够高的身份凭据」，八次复核把它证伪了】
    # 反例 FG-2：**嵌套的同名函数**，`co_name` 与真身**一模一样**，②完全看不出来 ——
    #     def _mk():
    #         def _selftest_x(): return []      # 嵌套，co_name 就是 '_selftest_x'
    #         return _selftest_x
    #     _selftest_x = _mk()                    # 顶层那个真 def 留着，AST 条数照旧
    # 伪造成本只有 4 行。分辨它要靠 `__qualname__`（顶层是裸名，嵌套是
    # `外层.<locals>.同名`），那道检查在下面的派发循环里。
    # ⇒ 别再把 ② 当成完备的身份校验；它挡的是 wraps / lambda / partial 这三类。
    for _name, _n, _fnm in groups:
        if _fnm is None:
            continue
        _mod, _bare, _path = _split(_fnm)
        _f = getattr(_mod, _bare, None) if _mod is not None else globals().get(_bare)
        if not callable(_f):
            fails.append(f"覆盖率反查：组「{_name}」声明的 {_fnm} 不是个可调用对象")
            continue
        _co = getattr(_f, "__code__", None)
        if _co is None or _co.co_name != _bare:
            fails.append(f"覆盖率反查：组「{_name}」的 {_fnm} 被替换了 —— 实际执行的代码叫 "
                         f"{getattr(_co, 'co_name', '(无 __code__，partial/可调用对象？)')!r}。"
                         f"装饰器/lambda/partial 会让这组断言一条不跑而 banner 毫无变化")

    # ③ 内联组（第三列为 None）：名字与条数都钉死。AST 计数器只认独立函数，管不到这三组。
    #
    # ⚠️ 【已知欠账：这一条是**自我指涉**的】`_INLINE` 和 groups 表都是手写的，
    # 它俩比对通过 ≠ 数字是对的 —— 两边可以一起错。实测就发生过：本轮给 wiring 区加了
    # 一条断言，真值从 3 变成 8，而表和 `_INLINE` 都还写 3，**自测照绿**（数字已改对）。
    # 这与三次复核 R-3 报的「拿快照标注跟 week_window() 自己比」是同一个毛病。
    # 收敛的解是把这三组各抽成真正的 `_selftest_*` 函数，让 AST 计数器覆盖到；
    # 代价是 `_selftest_wiring(groups)` 要接参数、且它会检查包括自己在内的所有行。
    # 未做：不在「地板线」口径内（不会崩、用户看不到），留给下一轮拍板。
    _INLINE = {"resume": 3, "project": 3, "wiring": 18}
    _none_rows = {name: n for name, n, f in groups if f is None}
    if _none_rows != _INLINE:
        fails.append(f"覆盖率反查：第三列为 None 的行（内联组）应恰好是 {_INLINE}，"
                     f"实际是 {_none_rows}")
    # ⚠️ 【自我指涉已消除】上面那句只保证「表与 _INLINE 一致」，两边都是手写的、可以一起错。
    # 这一句把它们钉到**代码**上：内联三组就长在 `_selftest` 自己体内，AST 按同一口径数它，
    # 三组声明之和必须等于实算。九次复核之前这里错过两次（wiring 3→8、8→15），两次都是
    # 「加了断言忘了改数字，而表与 _INLINE 依然彼此相等所以照绿」。
    _inline_real = _counts.get("_selftest") if _counts else None
    if _inline_real is not None and sum(_INLINE.values()) != _inline_real:
        fails.append(f"覆盖率反查：内联三组声明之和 {sum(_INLINE.values())} ≠ "
                     f"`_selftest` 体内 AST 实算 {_inline_real} 条。多半是刚在覆盖率反查区"
                     f"加/删了 fails.append —— 把 _INLINE['wiring'] 与 groups 表里那格"
                     f"一起改成 {_inline_real - _INLINE['resume'] - _INLINE['project']}")

    # ④ 反向：模块里写了 `_selftest_*` 却没进表 → 静默永不执行。
    #    组名也不许重复，否则 ③ 的 dict 比对会被同名行悄悄折叠掉一行。
    # ⚠️ 必须**连别的模块一起扫**。原先只扫本模块的 globals，于是
    # `system_metrics.py` 里新写的 `_selftest_sidecar_glob` 没进表也不会被发现 ——
    # 那正是这道闸被踩中的盲区。
    _wired = {f for _, _, f in groups if f is not None}
    _defined = {k for k, v in globals().items() if k.startswith("_selftest_") and callable(v)}
    for _mname, _mobj in _modules.items():
        _defined |= {f"{_mname}:{k}" for k in dir(_mobj)
                     if k.startswith("_selftest_") and callable(getattr(_mobj, k, None))}
    if _defined - _wired:
        fails.append(f"覆盖率反查：{sorted(_defined - _wired)} 定义了但没进 groups 表，"
                     f"永远不会被执行 —— 请补进表（条数跑一次自测就会告诉你）。"
                     f"别的模块里的写成 `模块前缀:函数名`")
    _names = [n for n, _, _ in groups]
    if len(set(_names)) != len(_names):
        fails.append(f"覆盖率反查：groups 表里有重名的组 "
                     f"{sorted({n for n in _names if _names.count(n) > 1})}")

    # ⚠️ 派发前必须 early-continue，**不能直接下标取**。上面三条检查已经把「模块前缀没注册」
    # 「函数被删了」这类问题记进 `fails` 了，可派发循环若照旧 `globals()[_bare]`，`_bare` 是
    # 【别的模块】里的函数名、本模块 globals 当然没有 → KeyError，而它发生在
    # `if fails: print(...)` **之前**，于是**前面攒的所有失败连同刚写的那条诊断一条都印不出来**，
    # 只剩一个 traceback。实测（七次复核发现 1）：删掉 `_modules` 里的 `"sm"`、或把前缀拼错成
    # `"smx:"`，本该看到「引用了未注册的模块前缀」，实际看到的是 `KeyError:
    # '_selftest_sidecar_glob'` —— 那条诊断在现实用法下**永远不可达**（除非跨模块函数名恰好
    # 也存在于本模块）。闸没失效（仍 RC=1），丢的是可读性，而这正是
    # `_ast_assert_counts()` docstring 自己立的规矩：「这道闸自己抛异常等于用一个 traceback
    # 挡住所有人的 PR，而 traceback 指向的位置对排查毫无帮助」。
    for _name, _n, _fnm in groups:
        if _fnm is None:
            continue
        _mod, _bare, _ = _split(_fnm)
        _f = getattr(_mod, _bare, None) if _mod is not None else globals().get(_bare)
        # ⚠️⚠️【这里必须 append，不能光 continue】⚠️⚠️
        # 上一版写的是「诊断已由上面第①②条给出，这里只管别把它盖掉」——**那个假设是错的**，
        # 八次复核当场造出假绿（FG-4）：②「不是个可调用对象」跑在派发**之前**，它只能证明
        # 「那一刻」可调用；②→派发之间若绑定变了，光 continue 就等于**整组断言一条不跑而
        # banner 照印（当时 149）、RC=0**。构造并不刻意 —— 排在前面的组把 `sm` 上的属性打了桩没还原
        # 就够了，而 `_selftest_topbar_width` 自己的注释里就记着这类「全局状态泄漏给同进程
        # 后面所有子测试」的事故（四次复核 R4-9）。改之前它抛 TypeError（吵，但 RC=1）。
        # 记一笔再跳，两头都要：不抛 traceback，也不许把 RC 变 0。
        if not callable(_f):
            fails.append(f"覆盖率反查：派发时组「{_name}」的 {_fnm} 已不可调用（得 "
                         f"{type(_f).__name__}）—— 这一组一条都没跑。②的身份校验只管它跑之前"
                         f"那一刻，中间被谁改了绑定就得靠这里兜住")
            continue
        # ⚠️ 生成器函数会静默吞掉整组（八次复核 FG-1，**父提交同样中招，是既有洞**）：
        # `fails += _f()` 对生成器是「extend 一个什么都不 yield 的迭代器」，函数体照跑、
        # `return fails` 被 StopIteration 吞掉，外层一条都收不到，而 AST 条数与 co_name 全不变。
        if _inspect.isgeneratorfunction(_f):
            fails.append(f"覆盖率反查：组「{_name}」的 {_fnm} 是**生成器函数**（函数体里有 "
                         f"yield）—— `fails += _f()` 会把它当空迭代器，整组静默不计。"
                         f"自测函数必须 `return list`")
            continue
        # ⚠️ 顶层函数的 `__qualname__` 就等于它的名字；嵌套定义的是
        # `外层.<locals>.同名`。这一条堵的是「嵌套同名影子」（八次复核 FG-2，**既有洞**）：
        # 保留真的顶层 def 让 AST 仍算 4，再用一个嵌套的同名函数把模块属性盖掉 ——
        # `co_name` 一模一样，②完全看不出来。**它直接推翻了②注释里那句「co_name 是唯一
        # 伪造成本足够高的身份凭据」**，伪造成本其实只有 4 行。
        if getattr(_f, "__qualname__", _bare) != _bare:
            fails.append(f"覆盖率反查：组「{_name}」的 {_fnm} 不是顶层定义的那个 —— "
                         f"__qualname__ 是 {getattr(_f, '__qualname__', '?')!r}。"
                         f"嵌套同名函数的 co_name 与真身一模一样，②看不出来，只有 qualname 能分辨")
            continue
        # ⚠️ 【必须先取回再校验类型，不能直接 `fails += _f()`】九次复核实测，直接加会同时
        # 踩两类坑：
        #   · **静默吞掉整组（RC=0 假绿）**：`return {}` / `return ""` / 返回一个 `__iter__`
        #     为空的对象 / 生成器 —— `+=` 对它们全都是合法的「扩展 0 个元素」，断言照跑、
        #     结果全丢，banner 照印。
        #   · **自己抛 traceback**：`return None` / `return 0` / `async def`（返回协程）
        #     —— `TypeError: 'X' object is not iterable`，把前面攒的诊断全顶掉，
        #     正是本文件三令五申不许干的事。
        # 一句 isinstance 同时收掉这两类。
        # ⚠️ 组函数**自己抛**也得兜住 —— 十次复核报的最后一类：`_selftest_x` 体内
        # `raise` 会让 traceback 顶掉前面攒的全部诊断（RC 仍是 1、CI 会红，但排查的人
        # 只看得到一个栈，看不到「另外还有 3 个组也挂了」）。这正是 CI 序言里 
        # 那起事故的形状：`db27a9b4` 给 SessionInfo 加必填字段只改一半，selftest 在第一条
        # 断言之前就 TypeError，101 条一条没跑却没人知道。
        try:
            _r = _f()
        except Exception as _ex:
            fails.append(f"覆盖率反查：组「{_name}」的 {_fnm} **执行时抛了异常** "
                         f"{type(_ex).__name__}: {_ex} —— 这一组一条都没跑完。"
                         f"别让它把别的组的诊断一起顶掉，先修这个再看别的")
            continue
        # ⚠️ 用 `type(...) is list` 而不是 `isinstance` —— **list 的子类能绕过 isinstance**：
        # CPython 的 `list.extend` 只对 `PyList_CheckExact` 走快路径，子类退回迭代器协议，
        # 于是一个重写了 `__iter__` 返回空的 list 子类，`len()` 都对、内容都在，`+=` 却什么
        # 都不加（十次复核实测）。16 个组实测返回的都是**精确** list，收窄不会误杀。
        if type(_r) is not list:
            fails.append(f"覆盖率反查：组「{_name}」的 {_fnm} 返回的不是 list（得 "
                         f"{type(_r).__name__}）—— 自测函数的契约是 `return fails`（一个**精确的** list，"
                         f"子类也不行：重写 __iter__ 的 list 子类能让 `+=` 什么都不加）。"
                         f"返回别的东西时 `fails += ...` 要么静默扩展 0 个元素（整组白跑而"
                         f"banner 照印），要么直接抛 TypeError 把所有诊断顶掉")
            continue
        # ⚠️ 给每条失败**打上登记表里的组名**。自测函数自己写的标签与组名是两套命名，
        # 而且不是一一对应（`graft 边车` vs 组名 `graft-teammates`；`workflow 扇出` /
        # `workflow 收工` 是同一组打的两个标签；`teammates_total` 这个标签**两个组都会打**）。
        # 独立复核做变异矩阵时按标签归类，当场把「掏空队友上卷」多算出一个组。
        # 今天靠猜还猜得对，**第 ⑦ 步把一部分组搬进 `eeg_selftest.py` 之后，
        # 来源跨两个文件，这个对账只会更难**。
        # 在收集处统一加前缀，**测试函数本身一个字都不用改** —— 这对第 ⑦ 步很关键：
        # 要搬的那几个函数得保持逐字节可比，不能为了加前缀去动它们的正文。
        # （内联的三组 resume/project/wiring 直接 append 到 fails，没有组函数，故无前缀。）
        fails += [f"[{_name}] {_m}" for _m in _r]
    if fails:
        print("SELFTEST FAIL:")
        for f in fails:
            print("  -", f)
        return 1
    total = sum(n for _, n, _ in groups)
    print(f"SELFTEST PASS ({total} 项:"
          + " + ".join(f"{name} {n}" for name, n, _ in groups) + ")")
    return 0


#: 远端取数时由调用方设成 "1"：`extension.ts` 的 remoteArgv、cc-display 的 bridge / mbridge。
#: 用环境变量而不是 flag，是因为远端 checkout 可能是旧版 —— 旧版忽略不认识的环境变量、
#: 照常运行；不认识的 flag 则让 argparse 直接退 2，整块远端看板就空了。
READ_ONLY_ENV = "CUTLET_READ_ONLY"


def main() -> int:
    # 适配配置要在建参数表之前先认出来：插件会往参数表里加参数
    _pre = argparse.ArgumentParser(add_help=False)
    _pre.add_argument("--config")
    adapter.set_path(_pre.parse_known_args()[0].config)
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", metavar="路径",
                    help=f"适配配置（默认依次：${adapter.CONFIG_ENV}、与本脚本同目录的 {adapter.CONFIG_NAME}、内置默认值）")
    # 默认值是 None 当哨兵：巡检插件的 `--orch-digest`、`--orch-wait` 不给这两个时不限窗口与条数，其余用法落回 1440 与 30（见 parse_args 之后）
    ap.add_argument("--window", type=int, default=None, help="活跃窗口（分钟），0=不限；默认1440（插件的巡检命令默认不限）")
    ap.add_argument("--top", type=int, default=None, help="最多取 N 个（watch 里可滚轮翻看全部）；默认30（插件的巡检命令默认不限）")
    ap.add_argument("--idle", type=int, default=30, help="空闲/卡住阈值（分钟）")
    ap.add_argument("--grep", help="按 slug / cwd substring 过滤")
    ap.add_argument("--sort", choices=["mtime", "state"], default="mtime",
                    help="排序：mtime（默认，最近在上）/ state（该你动手的在上）")
    ap.add_argument("--json", action="store_true",
                    help="JSON 输出（仅会话数组）。顶层是裸数组 → 契约版本带不进来，见 --contract")
    ap.add_argument("--json-full", action="store_true",
                    help="JSON 输出 {meta, usage, wsl, sessions} 四块（VSCode 扩展等消费，一次取全）")
    ap.add_argument("--contract", action="store_true",
                    help="只吐状态契约本身（版本号 + 状态名 + bucket + 退役名），不扫会话")
    ap.add_argument("--no-cache", action="store_true",
                    help="不用扫描缓存，每个 transcript 都从头解析。"
                         "对拍用：与默认跑法语义必须相同、只差 meta.cache 的命中数")
    ap.add_argument("--facts", metavar="FILE", default=None,
                    help="会话不从Claude Code的transcript扫，改读宿主交来的中立会话事实（JSON文件，`-` 是标准输入；"
                         "格式见 docs/CONTRACT.md「会话事实」）。只换会话从哪来，判定、接力链与编排摘要照旧；"
                         "进程指标与子agent上卷是Claude Code专有的，这条路不做")
    ap.add_argument("--read-only", action="store_true", dest="read_only",
                    help="只读：取会话时不往 transcript 写任何一行（守名 / 补名 / 给无名会话钉名三处都关）。"
                         f"环境变量 {READ_ONLY_ENV}=1 同效 —— 远端调用方用环境变量，"
                         "因为远端可能还是不认识这个 flag 的旧版，传 flag 会让 argparse 直接报错")
    ap.add_argument("--watch", nargs="?", const=5, type=int, metavar="秒",
                    help="常驻刷新（默认 5s）：超面板高度的会话用滚轮/↑↓/PgUp-PgDn 翻看，"
                         "Ctrl-C 或 q 退出")
    ap.add_argument("--toast", choices=["status", "on", "off", "stop-only", "notify-only"],
                    metavar="动作",
                    help="管理 toast 通知开关（hook 用）：status 看当前 / on 全开 / off 全关 / "
                         "stop-only 只跑完弹 / notify-only 只需介入弹")
    ap.add_argument("--lang", choices=["zh", "en"],
                    help="界面语言：zh / en。默认跟随系统 locale（LANG/LC_ALL，zh* → zh，否则 en）")
    # 会话管理（VSCode 扩展调用，输出 JSON）。session_id / project_dir / title 都可能
    # 以 '-' 开头（project_dir 形如 -home-<sam>-...），扩展侧统一用 --opt=value 形式传，
    # argparse 才能正确吃掉 dash 开头的值（空格分隔会被误判成选项）。
    ap.add_argument("--rename", metavar="会话ID",
                    help="给会话改名（追加 custom-title 行）。配 --project= 和 --title=。输出 JSON")
    ap.add_argument("--trash", metavar="会话ID",
                    help="删除会话（移到 .trash/，可逆）。配 --project=。live 会话拒删。输出 JSON")
    ap.add_argument("--said", metavar="词", default=None,
                    help="搜你说过的话（0.25.0）：列会话ID、标题、时刻和那句话前后各约40字，新的在前，"
                         "最多 --top 条（默认30，0=不限）；--json 出JSON。索引没建完先补完，第一次要十几秒到两分钟")
    ap.add_argument("--said-build", action="store_true", dest="said_build",
                    help="建或增量补你说过的话的索引（扩展启动时在后台起）；已有一个在建就直接退出")
    ap.add_argument("--explain", metavar="会话ID",
                    help="摊开这个会话的标题链 / 状态判定 / 覆盖层 / 分档是怎么来的（只读诊断，"
                         "接受ID前缀；--project 可选，仅用于消歧；配 --json 出结构化）")
    ap.add_argument("--project", metavar="目录名",
                    help="会话所在 ~/.claude/projects/ 下的目录名（--rename/--trash 必填，用 --project=值）")
    ap.add_argument("--title", metavar="新标题", help="--rename 的新标题（用 --title=值）")
    ap.add_argument("--set-group", metavar="会话ID", dest="set_group",
                    help="【兼容别名】按组名给会话归组（配 --group-name=组名；空名=移出分组）。"
                         "找不到同名组就建一个。新代码建议用 --set-group-id。用 --set-group=值。输出 JSON")
    ap.add_argument("--group-name", metavar="组名", dest="group_name", default="",
                    help="--set-group / --create-group / --rename-group 的组名（用 --group-name=值）")
    # 分组体系（组是有 id 的实体）：归属挂 id 不挂名字，所以组能改名、能建空组、能排序。
    # 组 id 形如 3f8a1c02（uuid4 前 8 位），不会以 '-' 开头，但仍统一用 --opt=value 形式传。
    ap.add_argument("--list-groups", action="store_true", dest="list_groups",
                    help="列出所有分组 [{id,name,count}]（按显示顺序）+ orderedByUser。输出 JSON")
    ap.add_argument("--create-group", action="store_true", dest="create_group",
                    help="新建分组（配 --group-name=组名）。允许空组；同名已存在则返回既有 id。输出 JSON")
    ap.add_argument("--rename-group", metavar="组ID", dest="rename_group",
                    help="给分组改名（配 --group-name=新名）。成员归属不动；撞上同名组则合并。用 --rename-group=值")
    ap.add_argument("--delete-group", metavar="组ID", dest="delete_group",
                    help="删除分组（不删会话，成员移出分组回 Ungrouped）。用 --delete-group=值。输出 JSON")
    ap.add_argument("--set-group-id", metavar="会话ID", dest="set_group_id",
                    help="按组 id 给会话归组（配 --group-id=组ID；留空=移出分组）。用 --set-group-id=值。输出 JSON")
    ap.add_argument("--group-id", metavar="组ID", dest="group_id", default="",
                    help="--set-group-id 的目标组 id（用 --group-id=值；留空=移出分组）")
    ap.add_argument("--graft", metavar="会话ID",
                    help="把别处（worktree/scratch）的会话 transcript 复制进本工作区 project 目录，"
                         "使其能在主窗口 resume。原文件保留。配 --project=<源目录> --to-project=<目标目录>。"
                         "⚠️ 拿到的是一次性快照，原会话仍在跑就会分叉。用 --graft=值。输出 JSON")
    ap.add_argument("--to-project", metavar="目标目录名", dest="to_project",
                    help="--graft 的目标 project 目录名（本工作区的，用 --to-project=值）")
    ap.add_argument("--reorder-groups", metavar="id1,id2,...", dest="reorder_groups",
                    help="整序覆盖分组显示顺序（逗号分隔的组 id）。没提到的组按原相对顺序补末尾。"
                         "落盘即置 orderedByUser=true → 看板不再自动把有待办的组置顶。用 --reorder-groups=值")
    ap.add_argument("--done", metavar="会话ID",
                    help="标记会话「已结束」（可被批量归档；与暂停互斥，会清掉 pin）。用 --done=值。输出 JSON")
    ap.add_argument("--undone", metavar="会话ID",
                    help="取消「已结束」标记。用 --undone=值。输出 JSON")
    # 批量：勾选多行后一次处理。id 用逗号分隔；--trash-many 要 id:project 成对（删除需要目录名）。
    ap.add_argument("--done-many", metavar="id1,id2,...", dest="done_many",
                    help="批量标记「已结束」。用 --done-many=值。输出 JSON")
    ap.add_argument("--group-many", metavar="id1,id2,...", dest="group_many",
                    help="批量归组（配 --group-id=组ID；留空=批量移出分组）。一次写盘；组ID不存在时一个都不写、回失败。用 --group-many=值。输出 JSON")
    ap.add_argument("--trash-many", metavar="id:proj,id:proj,...", dest="trash_many",
                    help="批量删除（移到 .trash 可逆）。【运行中的会话一律跳过】——这层保护在"
                         "Python 侧再查一次 proc_map，不信前端传来的 live 值（可能已过期）。"
                         "用 --trash-many=值。输出 JSON")
    ap.add_argument("--trash-stale", type=int, metavar="天数", default=None,
                    help="批量归档古老的会话（你点过 ✓ 的或已冷掉的，且 mtime 早于 N 天 → 移到 .trash 可逆）。"
                         "默认 dry-run 只列候选；配 --apply 才真移。输出 JSON")
    ap.add_argument("--stale-days-machine", type=int, metavar="天数", dest="stale_days_machine",
                    default=90,
                    help="「冷」会话的归档阈值（天，默认 90，比你手动标过的更保守）。配 --trash-stale 使用")
    ap.add_argument("--include-machine", action="store_true", dest="include_machine",
                    help="配 --trash-stale --apply：连「冷」那一栏也归档（缺省只清你亲手标过 ✓ 的）")
    ap.add_argument("--apply", action="store_true",
                    help="配 --trash-stale 使用：真正执行归档（缺省=dry-run 安全默认，只预览不动盘）")
    ap.add_argument("--archive-headless", type=int, metavar="天数", dest="archive_headless", default=None,
                    help="自动归档「无头」组里超过 N 天没动的测试会话（移到 .trash 可逆，一天真跑一次，"
                         "0 = 不跑）。扩展定时调用。输出 JSON（含本批与最近 7 天的批次）")
    ap.add_argument("--archive-exclude", metavar="id1,id2,...", dest="archive_exclude", default="",
                    help="配 --archive-headless：这些会话不碰（扩展传未读的、开着 tab 的）。用 --archive-exclude=值")
    ap.add_argument("--restore-batch", metavar="批次ID", dest="restore_batch", default=None,
                    help="撤销一批自动归档：按台账移回原处，这些会话以后不再自动归档。输出 JSON")
    # ⚠️⚠️ 【`--project` 不许加 `required=True`】它是 --rename/--trash/--graft
    # **共用的同一个 flag**。设了 required 之后，`--list-groups` 这类完全不相干的命令也会
    # 被 argparse 要求带 --project，在解析阶段就 exit 2 报到 stderr —— **不是 JSON**。
    # 事项归属（work index）的 --set-work/--work-*/--list-works/--rebuild-works 0.65.0删除。
    ap.add_argument("--sessions", metavar="id:proj,id:proj,...",
                    help="按复合键精确取这几个会话(给协作层用)。**绕开 --window/--top**"
                         "(那两个默认值会让久未活动的会话凭空消失),**且不按 sid 去重**"
                         "(graft 的两份是两个键)。取不到的进 missing[] 带 reason。"
                         "用 --sessions=值。输出 JSON")
    ap.add_argument("--selftest", action="store_true",
                    help="跑解析格式自测（--resume 两形式 + project_dir 两布局），锁格式回归。输出 PASS/FAIL")
    for register in adapter.hooks("register_cli"):
        register(ap)
    args, unknown = ap.parse_known_args()
    if unknown:
        # 插件的参数要适配配置读得了才注册得上：配置坏了时报配置的原因（写编排数据的命令照样拒绝），别只报不认得的参数
        if adapter.config_error() and not adapter.require_ok(unknown[0]):
            return 3
        ap.error("unrecognized arguments: " + " ".join(unknown))
    if getattr(args, "to_feishu", False) or getattr(args, "hours", None) is not None:
        if not getattr(args, "orch_daily", False):
            ap.error("--hours与--to-feishu要配--orch-daily")
    if getattr(args, "hours", None) is not None and args.hours <= 0:
        ap.error("--hours必须大于0")
    # 插件加的参数没有插件时不存在，用 getattr 读（巡检那几条路默认不限窗口与条数）
    _orch_all = any(getattr(args, key, False) for key in ("orch_digest", "orch_wait", "orch_todo", "orch_brief", "orch_daily"))
    if args.window is None:
        args.window = 0 if _orch_all else 1440
    if args.top is None:
        args.top = 0 if _orch_all else 30
    if getattr(args, "no_cache", False):
        import session_state as _ss
        _ss.SCAN_CACHE_ENABLED = False   # 一条真通到两个开缓存点的路，见那个常量的注释
    if args.selftest:
        # 【整轮自测的缓存都关在一次性目录里】各组自己的 `keep` 元组也各自重定向了一份
        # （那让组与组之间也互不串味），这里再兜一道**总的**：新写的自测组默认就是安全的，
        # 不必记得去补 `keep`。漏一次的代价实测过 —— 4 条 `/tmp/...` 的夹具条目落进
        # 开发机真实 `~/.cache/session-board/`，而自测全绿、CI 用空 HOME 跑也永远看不见。
        import tempfile as _tf
        import session_state as _ss
        _keep = _ss.SCAN_CACHE_BASE
        _keep_state = _ss.HANDOFF_STATE_DIR
        _keep_codex = os.environ.get("CODEX_HOME")
        try:
            with _tf.TemporaryDirectory() as _d:
                _ss.SCAN_CACHE_BASE = os.path.join(_d, "scan-cache.json")
                # spawn-session状态目录同理：Codex行与外派到对端的线（`codex_source`、`remote_source` 调用时读它）在条数截断之后
                # 并进 `iter_sessions`，不指走就把本机真实记录读进夹具帧。2026-11-15实测真实HOME下「虚拟组去重」期望4个得209
                # （168条Codex记录加37条外派占位），CI用空HOME看不见。
                _ss.HANDOFF_STATE_DIR = os.path.join(_d, "handoff-state")
                # Codex原生rollout（`native_rollouts` 读 $CODEX_HOME，没设就是 ~/.codex）同理，pytest的conftest已指走，
                # 自测没指：2026-11-21实测本机「虚拟组去重」期望4个得221。
                os.environ["CODEX_HOME"] = os.path.join(_d, "codex")
                _ss.scan_cache_reset()
                return _selftest()
        finally:
            _ss.SCAN_CACHE_BASE = _keep
            _ss.HANDOFF_STATE_DIR = _keep_state
            if _keep_codex is None:
                os.environ.pop("CODEX_HOME", None)
            else:
                os.environ["CODEX_HOME"] = _keep_codex
            _ss.scan_cache_reset()

    if args.contract:
        # 放在最前：它不读 ~/.claude、不起子进程，CI 与消费者可以随便调。
        print(json.dumps(contract(), ensure_ascii=False, indent=2))
        return 0

    lang = resolve_lang(args.lang)

    # 一次性进程：冷扫期间每 2 秒把扫描缓存写一次盘（见 session_state.SCAN_CACHE_FLUSH_EVERY_S）。
    # 扩展给取数进程 15 秒超时，被掐掉时 atexit 不跑；不周期写的话缓存一冷就每拍从 0 扫、
    # 每拍超时。进 watch 循环的是长寿进程，手里是开机时的旧表，周期写会把别的进程刚写的条目
    # 反复冲掉，所以不开。判据同下面那行 `args.watch and color`。
    if not (args.watch and sys.stdout.isatty()):
        import session_state as _ss
        _ss.SCAN_CACHE_FLUSH_EVERY_S = 2.0

    if args.toast:
        return _manage_toast(args.toast)

    if args.trash_stale is not None:
        return _manage_trash_stale(args.trash_stale, args.stale_days_machine,
                                   args.apply, args.include_machine)

    if args.archive_headless is not None or args.restore_batch is not None:
        # 写操作都排在下面那行 read_only 之前分派，只读开关管不到它们；这两条自己守
        if args.read_only or os.environ.get(READ_ONLY_ENV) == "1":
            return _emit_json(False, "read-only: --archive-headless / --restore-batch refused")
        if args.restore_batch is not None:
            r = restore_batch(args.restore_batch)
        else:
            r = archive_headless(args.archive_headless,
                                 [x.strip() for x in args.archive_exclude.split(",") if x.strip()])
        err = r.pop("error", None)
        return _emit_json(err is None, err, **r)

    if args.explain:
        return _manage_explain(args.explain, args.project, args.idle, args.json)

    if args.said_build:
        return _said_build()

    if args.said is not None:
        return _said_cli(args.said, args.top, args.json)

    if args.rename or args.trash:
        if not args.project:
            return _emit_json(False, "--project=<dir> required for --rename/--trash")
        if args.rename:
            if args.title is None:
                return _emit_json(False, "--title=<text> required for --rename")
            return _manage_rename(args.rename, args.project, args.title)
        return _manage_trash(args.trash, args.project)

    if args.graft:
        if not args.project or not args.to_project:
            return _emit_json(False, "--project=<src dir> and --to-project=<dst dir> required for --graft")
        dst = graft_session(args.graft, args.project, args.to_project)
        return _emit_json(bool(dst),
                          None if dst else "graft failed (source missing, same dir, or copy error)",
                          grafted_to=dst or "")

    # ✓ 标记认本机transcript或Codex记录，前缀在两类来源中唯一时换成完整ID；撤销照原样也认，
    # 好删掉早先存进去的前缀。⏸ 的 --pin/--unpin/--pin-many 0.65.0删除

    if args.done or args.undone:
        sid = resolve_session_id(args.done or args.undone) or (args.undone or "")
        if not sid:
            return _emit_json(False, f"no local session matches {args.done!r} (unknown id, or prefix matches several)")
        ok = set_done(sid, bool(args.done))
        more = {"reports_read": _mark_reports_read([sid])} if ok and args.done else {}
        return _emit_json(ok, None if ok else "done/undone failed (write error)", session_id=sid, **more)

    if args.done_many:
        ids = [x.strip() for x in args.done_many.split(",") if x.strip()]
        full = {x: resolve_session_id(x) for x in ids}
        skipped = [x for x in ids if not full[x]]
        ok_ids = list(dict.fromkeys(full[x] for x in ids if full[x]))
        if ids and not ok_ids:
            return _emit_json(False, "no local session matches any of the ids", count=0, requested=len(ids),
                              skipped=skipped)
        n = set_done_many(ok_ids)
        if n:
            _log_done(ok_ids)
        # count 只数这次新改的：早已了结的不计，读起来像没了结。另给认得出几个、其中原已了结几个；
        # ok、count、退出码不变：扩展的多选打勾在 ok 为真时显示「跳过k个」，远端会话认不出是常态
        # 原已了结的也记已读：重跑一次 `--done-many` 就补上早先漏记的（0.54.9）
        more = {"matched": len(ok_ids), "already": len(ok_ids) - n,
                "reports_read": _mark_reports_read(ok_ids)} if args.done_many else {}
        return _emit_json(True, None, count=n, requested=len(ids), skipped=skipped, **more)

    if args.group_many:
        # 一次写盘、组不存在时回失败（0.18.0）：扩展按整个单位写，核 count == requested
        ids = list(dict.fromkeys(x.strip() for x in args.group_many.split(",") if x.strip()))
        n, err = set_group_id_many(ids, args.group_id)
        return _emit_json(not err, err or None, count=n, requested=len(ids))

    if args.trash_many:
        return _manage_trash_many(args.trash_many)

    if args.set_group:
        ok = set_group(args.set_group, args.group_name)
        return _emit_json(ok, None if ok else "set-group failed (write error)")

    # —— 分组体系（组 CRUD + 排序）。都走 --opt=value，输出统一 {ok, error, ...} ——
    if args.list_groups:
        return _emit_json(True, None, groups=list_groups(),
                          orderedByUser=groups_ordered_by_user())

    if args.create_group:
        gid = create_group(args.group_name)
        return _emit_json(bool(gid), None if gid else "create-group failed (empty name or write error)",
                          group_id=gid, groups=list_groups())

    if args.rename_group:
        ok = rename_group(args.rename_group, args.group_name)
        return _emit_json(ok, None if ok else "rename-group failed (unknown group id, empty name or write error)",
                          groups=list_groups() if ok else [])

    if args.delete_group:
        ok = delete_group(args.delete_group)
        return _emit_json(ok, None if ok else "delete-group failed (unknown group id or write error)",
                          groups=list_groups() if ok else [])

    if args.set_group_id:
        # --group-id 留空是合法输入（= 移出分组），故不能用 args.group_id 真值判断分支
        ok = set_group_id(args.set_group_id, args.group_id)
        return _emit_json(ok, None if ok else "set-group-id failed (write error)")

    if args.reorder_groups is not None:
        order = [x.strip() for x in args.reorder_groups.split(",") if x.strip()]
        ok = reorder_groups(order)
        return _emit_json(ok, None if ok else "reorder-groups failed (write error)",
                          groups=list_groups() if ok else [])

    # —— 事项归属（work）。与分组体系并列，同样 --opt=value + {ok, error, ...} ——
    # ⚠️ 【用 `is not None` 不用真值判断】上面 `--rename` / `--trash` 那批写的是
    # `if args.rename or args.trash:`，于是 `--rename=` 传空串会**静默掉进下面的看板
    # 渲染分支**：打印一份表格、退出码 0，调用方以为写成功了。扩展侧从变量拼参数，
    # 拼出空串完全可能。新命令不继承这个弱点：空串照样进处理函数，由它报
    # `session_id 为空` 的 `ok:false`。（默认值是 None，所以 `is not None` 不改变
    # 「没传这个 flag」的行为。）
    if args.sessions is not None:
        return _manage_sessions(args.sessions, args.idle)

    # 只读开关只作用在下面这一处取数上。另外两处 iter_sessions（搜索路径）本来就不写：
    # 带 grep 时 may_write 恒假，见 session_state.iter_sessions。
    read_only = (args.read_only or os.environ.get(READ_ONLY_ENV) == "1" or getattr(args, "orch_todo", False)
                 or getattr(args, "orch_daily", False) or (getattr(args, "orch_brief", False) and not args.mark))
    _processes = None  # None为尚未采样；成功空表与失败空快照都直接复用，不能用truthy兜底重采。

    def snap(cpu_sample_sec: float = 0.0, by_session: "dict | None" = None):
        nonlocal _processes
        if args.facts:  # 中立会话事实：会话从宿主来，不扫transcript、不碰本机进程
            import session_source
            facts, why = session_source.load_snapshot(args.facts)
            if why:
                print(f"[session_board] {why}", file=sys.stderr)
            return finalize_snapshot(session_source.infos_from_facts(facts, idle_min=args.idle, sort=args.sort),
                                     args.sort)
        sessions = iter_sessions(window_min=args.window, top=args.top,
                                 idle_min=args.idle, grep=args.grep, sort=args.sort,
                                 write_back=not read_only)
        # 回填 pid/rss/瞬时CPU。一次性命令(json/table)无跨调用基线→显式双采样；
        # watch 传 0，用相邻帧差（5s 天然窗，零开销）。
        _processes = _enrich_proc(sessions, cpu_sample_sec=cpu_sample_sec)
        _enrich_teammates(sessions, args.idle)   # 编排主控 teammate 上卷（在 proc 精确化之后、drop 之前）
        _enrich_cost(sessions, by_session)       # 逐会话目录价（by_session 为 None 时整个跳过）
        return finalize_snapshot(sessions, args.sort)

    # 插件追加的命令行参数由插件自己处理（`handle_cli` 返回退出码；返回 None = 这次的参数不归它）
    _ctx = {"snap": snap, "work_summary": work_summary, "open_tab_sessions": open_tab_sessions,
            "lang": lang, "oneshot_cpu_sample_sec": _ONESHOT_CPU_SAMPLE_SEC}
    for handle in adapter.hooks("handle_cli"):
        rc = handle(args, _ctx)
        if rc is not None:
            return rc

    if args.json:
        # ⚠️ **不传 by_session**：`--json` 今天不碰 usage，是个零账单开销的轮询口。
        # 顺手给它接上 = 让每一次轮询都多扫一遍全盘 transcript。
        print(json.dumps([s.as_dict() for s in snap(_ONESHOT_CPU_SAMPLE_SEC)],
                         ensure_ascii=False, indent=2))
        return 0

    if args.json_full:
        # 顶栏数据（usage/wsl）+ 会话一次输出，省得消费端多次 spawn。
        # usage/wsl 取不到（非 外部账单插件 / macOS）→ 对应键为 null，消费端据此跳过该块。
        # ⚠️ usage 必须**先取**：per-session 花费列的数就在它的 `est_by_session` 里，
        # 而 `snap()` 要拿着它去回填。原先这行在 `snap()` 之后，那时已经来不及了。
        _usage = usage_snapshot()
        _sessions = snap(_ONESHOT_CPU_SAMPLE_SEC, (_usage or {}).get("est_by_session"))
        _rows, _work = board_rows(_sessions, (_usage or {}).get("est_session_pool")), work_summary()
        _life = ona_env_lifetime()
        from remote_source import local_live
        _running = local_live(root=_work.get("root"), processes=_processes)
        out = {
            # 契约随数据一起给：消费者不用再手抄一份状态名，也能当场发现「我认识的态
            # 和这份数据用的态对不上」。`--json` 顶层是裸数组塞不进去，只能落在这儿。
            # cache 计数是**闸**不是装饰：没有它，「缓存根本没启用」与「缓存工作正常」
            # 在带 / 不带 --no-cache 的对拍里长得一模一样（两边语义都对）。
            # `config_error`：适配配置读不了的原因，没有配置或配置正常时为空串。
            "meta": {"contract": contract(), "cache": scan_cache_stats(), "config_error": adapter.config_error(),
                     # 你说过的话的索引（0.25.0）：搜索帧里是 `{complete, files}`，complete 为假时扩展在搜索框下面
                     # 写「还在建索引」并起后台的 --said-build；不是搜索帧为 null。
                     "said": said_stats()},
            "usage": _usage,
            "weekly_engine_usage": weekly_engine_usage(_usage),
            "wsl": wsl_stats(),
            # 本 Ona 环境的锁定时刻（看板顶栏右上角那行字）。不在 Ona 里为 null，消费端不画；
            # 在 Ona 里取不到是 {"error": 成因}。键名不叫 `env`：多环境看板的 `env-*` 指的是「哪台环境」。
            "env_lifetime": _life,
            # 本人 Ona PAT（ONA_USER_PAT）的到期时刻，扩展据此弹通知、亮状态栏。没配 PAT 为 null。
            "pat_expiry": ona_pat_expiry(),
            # 「各环境」一行与顶栏合计：没配 CC_AUTO_HANDOFF_PEERS / CC_AUTO_HANDOFF_ACCEPT_PEERS 为 null，
            # 扩展不画、顶栏照旧只算本机。只读本机已fetch的工作数据目录 `origin/orch-bus`，不联网。
            "envs": _env_board(_usage, _life, _running),
            # 本机显示计数只算一次：底部run与本机环境格同源，不按本帧RUN状态重数。
            "running_lines": _running,
            # 等授权信号链的体检结果（逐项目）。**渲染端必须消费它** —— 没有它的时候，
            # 「hook 没接线」和「此刻没人在等授权」长得一模一样，看板只能把卡在权限
            # prompt 的会话渲染成绿色 RUN。逐会话那一位是 `perm_blind`。
            # `active` 是报警口径（只含**现在可能被误读**的项目），`summary` 是全量原始体检；
            # at-risk 集合必须取自**同一份**已截断的 `_sessions`，别另起一次扫描。
            "wiring": {"perm": perm_wiring(perm_wiring_cwds_of(_sessions),
                                           at_risk_cwds_of(_sessions))},
            "sessions": _rows,
            # 组清单一并给：渲染要按 groups 数组顺序排（不再是名字字母序），且空组
            # （没有会话的组）不会出现在 sessions 里，只能从这里拿到。
            "groups": list_groups(),
            "orderedByUser": groups_ordered_by_user(),
            # 归属：`root` 为空 = 没找到工作数据目录（前端报「没找到工作数据目录，归属不显示」），
            # 和「找到了、没有归属」（`items` 为空）分开。判法见 session_state.derive_work。
            # 0.15.0 起带巡检摘要 `orch_digest`（编排会话段头的计数与「等你拍板」读它），见上面的 `orch_digest`。
            "work": dict(_work, orch_digest=orch_digest(
                _rows, _work, open_tab_sessions(), partial=not args.facts and frame_partial(args.window, args.top, len(_rows)))),
        }
        # 插件补顶层键。钩子看得到整份帧与原始会话
        # （`sessions` 是 SessionInfo，带不进行字典的 `last_human_ts` 在上面）；抛错只在 stderr 说一句，不拖垮整帧。
        _fctx = {"sessions": _sessions, "partial": not args.facts and frame_partial(args.window, args.top, len(_rows))}
        for hook in adapter.hooks("frame_hook"):
            try:
                hook(out, _fctx)
            except Exception as e:  # noqa: BLE001
                print(f"[session_board] frame_hook {getattr(hook, '__module__', '?')}: {e}", file=sys.stderr)
        # ⚠️ 紧凑输出，**不要加 indent**（0.72.9）：消费方是扩展的 `execFile`，stdout 有读取上限
        # （`FETCH_MAX_BUFFER`）。2026-11-27 一帧 1711 行、缩进输出 8.9M 字符，撞穿当时 8MB 的上限，
        # 整次取数作废、看板空白；去掉缩进同一帧是 6.7M 字符。人看帧用 `| python3 -m json.tool`。
        print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
        return 0

    color = sys.stdout.isatty()
    if args.watch and color:
        return _watch_loop(snap, args.watch, lang)

    render_table(snap(_ONESHOT_CPU_SAMPLE_SEC), color=sys.stdout.isatty(), lang=lang)
    return 0


def _env_board(usage: "dict | None", life: "dict | None", running_lines=None) -> "dict | None":
    """`remote_source.env_board`，本环境ID取 `CC_AUTO_HANDOFF_ENV_ID`，没有就用环境寿命那份缓存6小时的 `env_id`
    （不另起一次CLI）。**绝不抛**：它在 `--json-full` 的字典字面量里。"""
    try:
        from remote_source import env_board
        me = os.environ.get("CC_AUTO_HANDOFF_ENV_ID") or ((life or {}).get("env_id") or "")
        return env_board(snapshot=usage or {}, me=me, running_lines=running_lines)
    except Exception:  # noqa: BLE001
        return None


def weekly_engine_usage(usage: dict | None) -> dict:
    """独立的引擎用量比较，不回填或更改预算快照。CC复用同一份目录价分桶。"""
    from codex_source import codex_week_usage
    window = week_window_metadata()
    by_model = (usage or {}).get("est_by_model")
    if not isinstance(by_model, dict) or any(not isinstance(v, dict) for v in by_model.values()):
        by_model = None
    kinds = {"input_tokens": "i", "cached_input_tokens": "cr",
             "cache_write_input_tokens": "cw", "output_tokens": "o"}
    cc = {key: sum(v.get(kind, 0) for v in by_model.values()) if by_model is not None else None
          for key, kind in kinds.items()}
    cc["tokens"] = sum(cc.values()) if by_model is not None else None
    cc["cost_usd"] = round(sum(v.get("usd", 0) for v in by_model.values()), 6) if by_model is not None else None
    return {**window, "claude-code": cc, "codex": codex_week_usage(window["week_start_ts"])}


def _compose_frame(clock: str, bar: list[str], head: list[str], rows: list[str],
                   foot: list[str], offset: int, rows_h: int,
                   lang: str = "zh") -> tuple[list[str], int]:
    """把三段组装成一帧（顶栏固定 + 列头固定 + rows 的 viewport 切片 + 汇总固定）。

    rows_h = 留给会话行的可视高度（已扣掉顶栏/列头/汇总/滚动指示）。返回 (帧行列表, 钳后 offset)。
    会话数 ≤ 可视高度时无需滚动，不显指示；超出时显 "第 a–b / 共 N ▲▼"，offset 钳进合法区间。
    """
    total = len(rows)
    scrollable = total > rows_h
    if not scrollable:
        offset = 0
        visible = rows
        indic = []
    else:
        offset = max(0, min(offset, total - rows_h))  # 钳进 [0, total-rows_h]
        visible = rows[offset:offset + rows_h]
        up = "▲" if offset > 0 else " "
        dn = "▼" if offset + rows_h < total else " "
        page = tr(lang, "watch.page", a=offset + 1, b=offset + len(visible), n=total)
        indic = [_dim(f"  {page}  {up} {tr(lang, 'watch.pagehint')} {dn}", True)]
    frame = [clock] + bar + [""] + head + indic + visible + foot
    return frame, offset


def _read_scroll(fd) -> tuple[int, bool]:
    """非阻塞读 stdin，把方向键/滚轮/PgUp-PgDn 解析成滚动增量。

    返回 (delta_rows, quit)。delta>0 向下、<0 向上；quit=True 见 q/Q（备选退出，Ctrl-C 仍可）。
    xterm.js 在 alt screen 把滚轮转成 ESC[A/ESC[B（每格通常 3 行步进由我们定）。
    """
    if select is None:
        return 0, False
    try:
        if not select.select([fd], [], [], 0)[0]:
            return 0, False
        data = os.read(fd, 4096)
    except Exception:
        return 0, False
    delta = 0
    i = 0
    while i < len(data):
        b = data[i]
        if b in (0x71, 0x51):  # q / Q
            return delta, True
        if b == 0x1b and i + 2 < len(data) and data[i + 1] == 0x5b:  # ESC [
            c = data[i + 2]
            if c == 0x41:    delta -= 3; i += 3; continue  # ↑（滚轮上）每次 3 行
            if c == 0x42:    delta += 3; i += 3; continue  # ↓（滚轮下）
            if c == 0x35:    delta -= 10; i += 3; continue  # PgUp（ESC[5~）
            if c == 0x36:    delta += 10; i += 3; continue  # PgDn（ESC[6~）
            if c == 0x48:    delta -= 10_000; i += 3; continue  # Home → 顶
            if c == 0x46:    delta += 10_000; i += 3; continue  # End → 底
        i += 1
    return delta, False


def _watch_loop(snap, interval: int, lang: str = "zh") -> int:
    """输入+计时双驱动的常驻看板，跑在 alt screen（像 top/htop）。

    两类事件解耦：
    - 数据刷新：每 interval 秒重扫一次 transcript/进程（snap()），更新底层 rows。
    - 重绘：刷新时、或收到滚轮/方向键时立即重画（滚动只切 viewport、用缓存数据，不重扫）。

    为什么 alt screen：独立不滚动画布，ESC[H 永远指左上，绝对行定位才成立；退出恢复主屏。
    会话行放进可滚 viewport，超出可视高度的部分滚轮/↑↓/PgUp-PgDn 翻看（解决旧版静默截断）。

    滚轮乱码根治（承接上一版）：xterm.js 在 alt screen 把滚轮转成方向键字节发进 stdin。
    用 termios 关 ECHO（内核层，不回显，必生效）+ 关 ICANON（逐字节即时读），把这些字节
    【解析成滚动量】而非丢弃——同一批字节从"乱码源"变"输入源"。保留 ISIG，Ctrl-C 照常退。
    """
    fd = sys.stdin.fileno()
    old_attr = None
    if termios is not None:
        try:
            old_attr = termios.tcgetattr(fd)
        except Exception:
            old_attr = None  # stdin 非 tty（watch 已被 isatty 门控，兜底）
    if old_attr is not None:
        raw = termios.tcgetattr(fd)
        raw[3] &= ~(termios.ECHO | termios.ICANON)  # lflag: 关回显 + 非规范模式
        termios.tcsetattr(fd, termios.TCSANOW, raw)

    prev: list[str] = []
    offset = 0            # 会话行 viewport 顶部偏移
    sessions = snap()     # 首次扫描
    next_refresh = time.monotonic() + interval

    def draw() -> None:
        nonlocal prev, offset
        size = shutil.get_terminal_size((92, 24))
        width, height = size.columns, size.lines
        # 时钟随宽度自适应：窄屏丢掉操作提示后缀，只留标题+时间，防超宽折行
        title = tr(lang, "board.title")
        clk = time.strftime("%H:%M:%S")
        if width >= 64:
            hint = f"{tr(lang, 'watch.refresh', s=interval)} · {tr(lang, 'watch.scroll')} · {tr(lang, 'watch.quit')}"
            wrap = (f"（{hint}）" if lang == "zh" else f"  ({hint})")
            clock = f"{title}  {clk}{wrap}"
        else:
            clock = f"{title}  {clk}"
        bar = top_bar(color=True, term_width=width, lang=lang)
        head, rows, foot = build_parts(sessions, color=True, term_width=width, link=True, lang=lang)
        # 固定开销行 = clock(1) + bar + 空行(1) + head + foot(+滚动指示预留 1)
        fixed = 1 + len(bar) + 1 + len(head) + len(foot) + 1
        rows_h = max(1, height - fixed)
        new, offset = _compose_frame(clock, bar, head, rows, foot, offset, rows_h, lang)
        # 硬兜底：每行裁到终端宽，保证 1 逻辑行=1 物理行（alt screen 绝对定位铁律）
        new = [_clip(line, width) for line in new]

        out = []
        n = max(len(new), len(prev))
        for i in range(n):
            nl = new[i] if i < len(new) else ""
            ol = prev[i] if i < len(prev) else None
            if nl != ol:
                out.append(f"\033[{i + 1};1H\033[K{nl}")
        if len(prev) > len(new):  # 上帧更长 → 清掉多余尾部行
            out.append(f"\033[{len(new) + 1};1H\033[J")
        if out:
            sys.stdout.write("".join(out))
            sys.stdout.flush()
        prev = new

    sys.stdout.write("\033[?1049h\033[2J\033[H")
    sys.stdout.flush()
    try:
        draw()
        while True:
            now = time.monotonic()
            timeout = max(0.0, next_refresh - now)
            ready = select.select([fd], [], [], timeout)[0] if select else []
            if ready:  # 有输入：解析滚动/退出
                delta, want_quit = _read_scroll(fd)
                if want_quit:
                    return 0
                if delta:
                    offset += delta
                    draw()
            if time.monotonic() >= next_refresh:  # 到点：重扫数据 + 重绘
                sessions = snap()
                next_refresh = time.monotonic() + interval
                draw()
    except KeyboardInterrupt:
        return 0
    finally:
        sys.stdout.write("\033[?1049l")
        sys.stdout.flush()
        if old_attr is not None:
            termios.tcsetattr(fd, termios.TCSANOW, old_attr)
        if old_attr is not None:
            termios.tcsetattr(fd, termios.TCSANOW, old_attr)


if __name__ == "__main__":
    # 插件 `import session_board` 时拿到正在跑的这一份，不再按文件名重载一遍（两份模块各有一套全局量）
    sys.modules.setdefault("session_board", sys.modules[__name__])
    sys.exit(main())
