#!/usr/bin/env python3
"""脑电图 · 回填 —— 给每个会话补上进程指标、队友计数与花费。

前两批（`_enrich_proc` / `_enrich_teammates` 及其帮手）从 `session_board.py`
**原样搬来**（E2 纯搬运，语法树与源文本逐字符未变）。

事项归属的 事项归属回填函数0.65.0随 work index 一起删除。

⚠️ **`proc_map` 必须留在模块级 `from system_metrics import ...`。**
名字在 import 那一刻就被复制进本模块的命名空间，而端到端测试
（`test_eeg_pipeline_e2e.py`）靠 `sitecustomize` 抢在这之前把桩打到
`system_metrics` 上。改成函数内 import、或改成 `import system_metrics` 再
`system_metrics.proc_map(...)`，时机就变了 —— 同一条 import 绑定规则在本仓
已经咬过三次（提速时打晚了 / 黄金主控要赶早 / 打桩改造打错了模块）。
"""
from __future__ import annotations

import glob
import json
import os
import time

from session_state import looks_live
from system_metrics import proc_map, last_registry_unreadable, etime_sec, registry_trace

from eeg_reclassify import _reclassify_with_proc



def _enrich_proc(sessions, cpu_sample_sec: float = 0.0) -> dict:
    """用 system_metrics.proc_map() 给每个会话回填 pid/rss_mb/cpu_pct、本窗口归属 in_host 与 CLI
    注册表的 cli_status/cli_waiting_for/cli_status_ts/cli_holder/cli_unreadable（原地改）。返回本次完整进程表，供派线计数复用。

    proc_map 一次 ps 拿全量进程，按 session_id 匹配。非 Linux/取不到时映射为空，
    各会话保持默认（pid=0），看板据此显示 '—'。

    cpu_sample_sec：一次性命令传 >0 做显式双采样（瞬时 CPU）；--watch 传 0，用相邻帧
    跨调用差（5s 天然采样窗，零开销），首帧无基线 cpu_pct=None → 显 '…'。

    条目里的键一律**下标直取**：proc_map 保证十个键都在，键名写错当场 KeyError。
    换成 `.get(k, 默认)` 的话，写错一个 `cli_status` 就会让所有改判静默失效。
    """
    pm = proc_map(cpu_sample_sec=cpu_sample_sec)
    now = time.time()
    unreadable = last_registry_unreadable()
    for s in sessions:
        if s.source in ("codex", "remote"):
            continue  # Codex运行事实已在来源层判过，不读Claude进程或transcript。
        m = pm.get(s.session_id) if pm else None
        if m:
            s.pid = m["pid"]
            s.rss_mb = m["rss_mb"]
            s.cpu_pct = m["cpu_pct"]
            s.cli_status = m["cli_status"]
            s.cli_waiting_for = m["cli_waiting_for"]
            s.cli_status_ts = m["cli_status_ts"]
            s.in_host = m["in_host"]
            s.cli_holder = m["cli_holder"]
            # 进程启动时刻：判「这个闹钟是不是当前进程设的」（pick_wake）。解析不出就留 0 = 不认定时。
            es = etime_sec(m["etime"])
            s.proc_started = (now - es) if es is not None else 0.0
            # 后台命令的原料（0.11.23），算不算数在 _reclassify_with_proc 里配状态与最后一句话判
            s.bg_elapsed = list(m["bg_shells"])
        s.cli_unreadable = unreadable.get(s.session_id, "")
        # 「是否活着」的【唯一口径】，前端所有删除相关 UI 都消费它，不要各算各的。
        # 与后端删除守卫同源：pid>0（proc_map 认得出）或 transcript 还新鲜（认不出但活着）。
        # 新鲜的才去查注册表（会写注册表的 CLI 不在表里 = 已退出，0.11.28），一帧只有几行要查。
        s.live = bool(s.pid) or (looks_live(s.session_id, s.project_dir)
                                 and looks_live(s.session_id, s.project_dir,
                                                registry_seen=registry_trace(s.session_id)))
    _reclassify_with_proc(sessions)
    return pm


def _teammate_dir(session_id: str, project_dir: str) -> str:
    """边车目录路径的唯一来源。两个调用点（数活跃的 / 只问有没有过）都从这里取，
    别各拼各的 —— 拼错一处的症状是「面板说这个会话没派过 agent」，静默且不报错。"""
    from session_state import PROJECTS_DIR
    return os.path.join(PROJECTS_DIR, project_dir, session_id, "subagents")


def _teammate_dir_of(s) -> str:
    """在会话的【全部】候选 project 目录里找那个真实存在的边车目录；都没有 → 空串。

    为什么要试不止一个：graft 把 worktree 会话的 transcript 复制进主区，好让它在主窗口
    resume，但**只复制那个 .jsonl，不复制 subagents/ 边车目录**。两份内容逐字相同 →
    去重时新鲜度平局（`s.mtime` 是 last_msg_ts、内容派生，不是文件 mtime，所以跟 graft
    里那句 copystat 无关）→ 「偏爱主区」那一分量说了算 → 幸存的恰恰是没有边车目录的
    主区那份，has_teammates 假阴，行内协作按钮消失。而内容其实完好无损躺在 worktree
    那份底下（agent-trace 的 find_session 是跨 project 目录搜的，所以协作树本身渲染得
    出来，只有入口没了）—— 「内容在、标志说不在」，最难查的那种。

    候选来自 SessionInfo.alt_project_dirs（去重那一刻记下的被丢弃份），实际就 1~2 个，
    逐个 stat；不要改成跨 project 目录 glob —— 重度用户 200 个 project 目录，每会话一次
    glob 会顶穿刷新的性能预算。没走 iter_sessions 去重那条路的 SessionInfo（scan_session
    单造的）这个字段是空 list，只 stat 一次，与改动前一模一样。
    """
    for pd in [s.project_dir, *(getattr(s, "alt_project_dirs", None) or [])]:
        d = _teammate_dir(s.session_id, pd)
        if os.path.isdir(d):
            return d
    return ""


def _finished_agent_ids(sub_dir: str) -> set:
    """Workflow run 的 journal.jsonl 里已经写下 result 的 agentId —— 「它交活了」的确定信号。

    **为什么非读这个不可。** Workflow 派的 agent 收尾时最后一步是调结构化输出工具，
    于是它的 transcript **末行永远是 `user`/`tool_result`** —— 与「正卡在一条 5 分钟的
    Bash 里」形态一模一样。`_classify` 对这个形状只有「新鲜=RUN / 陈旧=STALLED」两档，
    **没有终态**，所以收工之后的整整 idle_min（默认 30 分钟）里它们一律算 RUN。
    本机实测（d011297e）：journal 写着 133 个 result、只剩 5 个没收，光看末行形态
    数出 30 个「在跑」—— 六倍虚报。Agent 工具派的那批末行是 assistant text → TAKEOVER，
    碰巧躲过这一刀（本机 28/28 全是这个形状），所以平铺时代看不出来；是下面那个递归
    枚举把 workflow 那批捞进来之后才暴露的，**这个坑是跟着递归一起进来的，必须一起堵**。

    虚报不只是徽章数字难看。`_enrich_teammates` 拿 `n > 0` 去把 TAKEOVER overlay 成
    RUN，于是真正「该你接管」的会话会在大扇出跑完后的半小时里被改判成「在跑」、从
    ready 桶挪进 busy 桶 —— **这个面板最核心的那张「要我接手」清单会静静少掉几行**。

    判据与 `demos/agent-trace/agent_state.classify()` 同源：**有完成回执就不算在跑**
    （那边判 STOPPED_AWAITING，同样不是 RUN）。回执语义是「它停下了」而非「它完了」——
    停下的 agent 可以被再唤起，但对「此刻在跑几个」这个量来说，停下就是不在跑。
    注意只有状态层这一条同源，发现层仍各走各的（那边 import subagent_store，这里不能）。

    读不到 / 根本没有 journal（Agent 工具派的平铺那批）→ 空集，一个字节的行为都不变。
    没来得及写 result 就死掉的 agent 也落不进这个集合，仍由 idle_min 的陈旧判定兜底 ——
    与平铺那批「死在 tool_use 上」的兜底是同一条，不是本次新开的缺口。
    """
    done = set()
    for jp in glob.glob(os.path.join(sub_dir, "workflows", "*", "journal.jsonl")):
        try:
            fh = open(jp, encoding="utf-8", errors="replace")
        except OSError:
            continue          # fail-soft：读不到就当没收工信号，宁可多数不可少数
        with fh:
            for line in fh:
                # 便宜预筛：started 行不含 "result"，而 result 行的 payload 可以很大
                # （本机单份 journal 500 KB），全量 json.loads 只花 ~1ms，够便宜。
                if '"result"' not in line:
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if d.get("type") == "result" and d.get("agentId"):
                    done.add(d["agentId"])
    return done


def _count_teammate_files(sub_dir: str) -> int:
    """这个会话**一共派过几个 agent**（含已结束的、含 Workflow 派生的深层那些）。

    **入参是解析好的边车目录，不是 (sid, project_dir)**：graft 过的会话候选目录不止
    一个（见 `_teammate_dir_of`），由调用方解析一次、两个计数函数共用，避免这里再
    stat 一遍、也避免两处各自决定"用哪个 project 目录"而漂开。空串 → 0。

    与 `_count_running_teammates` 的「此刻在跑几个」是**两个量，不是同一个数的两种口径**：
    running ⊂ total。面板上写成 `▸2/5` 而不是相加。

    **只数文件、不做 `_scan_file`**，所以够便宜，可以在 DONE 分支上也调
    —— 那正是它存在的理由：`_enrich_teammates` 的 DONE 分支刻意不进
    `_count_running_teammates`（还有一条 selftest 主动断言它不许被调用），
    而本机实测 16 条有边车目录的会话里 7 条是 DONE。把总数塞进那个函数，
    44% 的角标会静默退化成没有数字，且看起来像"正常降级"。

    **匹配 `agent-*.jsonl` 而不是 `*.jsonl`**：边车目录下还有
    `workflows/<runId>/journal.jsonl`，那是 Workflow 的流水账、不是一个 agent。
    本机实测递归 `*.jsonl` = 224、`agent-*.jsonl` = 219，差的 5 个正是 journal。
    **这条规则的 SSOT 在 `demos/agent-trace/subagent_store.py`**（那边有阴性对照
    自测），此处是**刻意的只读复刻** —— cutlet-bro 不打包 agent-trace 副本、
    其路径也不保证可达，而角标只需要一个数字。**改规则要两边一起改。**
    """
    if not sub_dir:
        return 0
    n = 0
    for _root, _dirs, files in os.walk(sub_dir):
        for fn in files:
            if fn.startswith("agent-") and fn.endswith(".jsonl"):
                n += 1
    return n


def _count_running_teammates(sub_dir: str, idle_min: int) -> "tuple[int, bool]":
    """数一个编排主控名下活跃的 teammate（复用 session_state 的扫描+判定，不另造）。

    sub_dir 由 `_teammate_dir_of` 解析好后传进来（graft 过的会话候选目录不止一个）；
    空串 = 没有边车目录（绝大多数会话）→ 直接 0。

    **枚举必须递归。** Agent 工具派的 agent 平铺在 subagents/ 一层，Workflow 工具派的
    落在 subagents/workflows/<runId>/ 深两层。老写法是 `os.listdir` 平铺一层，于是
    Workflow 扇出多少个 agent，「在跑几个」都恒为 0。同一个盲区在本仓库已被消灭过四处
    （`3bc2e9a5` 收掉三处合成发现层 subagent_store，`f71d0b6a` 又收掉 usage_stats
    那处），**本处是第五处**。同包的 `system_metrics.estimate_week_usage`（顶栏
    token 花费/周预算，经 `usage_snapshot` 调用）是第六处，已由 一并收掉；
    这条分支合上新 main 之后那处也是递归的了。
    **还剩哪几处没收，去 `system_metrics.py` 的 `estimate_week_usage` 注释里看** ——
    那份清单是 SSOT，这里不抄第二份（抄了就会出现"那边修了这边没改"的假话，
    本行上一版正是这么错的）。

    **【有意的重复】发现层的 SSOT 是 `demos/agent-trace/subagent_store.py` 的
    `discover()`，但这里不能 import 它** —— agent-trace 刻意不打包进 .vsix
    （见 vscode-extension/package.json 的 cutletBro.agentTracePath 描述、collabView.ts、
    demos/manifest.json 三处，理由都是避免 SSOT 双写），装机后那个目录根本不存在，
    顶层 import 失败会让 --json-full 非零退出、整个看板宕机。所以只能自己走一遍。
    **两边行为必须一致，改一处要同步另一处**：`agent-*` 前缀不能松成 `*.jsonl`
    （workflows/<runId>/ 下还有一个 journal.jsonl，它不是 agent；这条与
    `_count_teammate_files` 同口径），递归也不能收回平铺。

    **递归捞进来之后还得会判它们收没收工** —— workflow agent 的末行形态与「正在跑」
    无法区分，光靠 _classify 会把收工的一律算成在跑（六倍虚报 + 误触 TAKEOVER→RUN
    overlay）。收工判据走 `_finished_agent_ids`，理由与实测数字写在那儿。
    """
    from session_state import _scan_file, _classify, RUN
    # 返回 (在跑几个, 有没有过)。第二个值不用再 stat —— 调用方解析 sub_dir 时已经 stat 过，
    # 拿到非空串就等于「这个会话派过 agent」。它与「此刻在跑几个」不是一回事：
    # agent 全结束了目录仍在，所以它是历史事实，不随收摊归零。
    if not sub_dir:
        return 0, False
    finished = _finished_agent_ids(sub_dir)   # 见该函数：workflow agent 的末行形态判不出终态
    n = 0
    for path in sorted(glob.glob(os.path.join(sub_dir, "**", "agent-*.jsonl"), recursive=True)):
        name = os.path.basename(path)         # agent-<agentId>.jsonl，与 journal 里的 agentId 同名
        if name[6:-6] in finished:            # 已交回执 = 不在跑，别让它去驱动 TAKEOVER→RUN overlay
            continue
        # 【缓存要在这儿开】这条路径吃的是 agent 边车（本机 ~500 个 / 200 MB），
        # 是每拍 411 次 _scan_file 调用里的大头 —— 只给主 transcript 开缓存的话，
        # 整条命令最好也就 2.5~3s，够不到「1 秒内」。边车同样只 append，正确性同主路径。
        scanned = _scan_file(path, name[:-6], cache=True)  # sid 只用于 title 过滤，这里用不到
        rec = scanned["last_msg"]
        if rec is None:
            continue
        activity = scanned["last_msg_ts"] or os.path.getmtime(path)
        if _classify(rec, activity, idle_min) == RUN:  # RUN=活跃态（含 tool_use/thinking/tool_result 新鲜）
            n += 1
    return n, True


def _enrich_teammates(sessions, idle_min: int) -> None:
    """给编排主控回填 teammates_running；有活跃队友时把误判的 TAKEOVER overlay 成 RUN
    （原态存 real_state）。awaiting_user（末条 AskUserQuestion/ExitPlanMode）
    的会话不 overlay——那是主控真在等你，不能被队友盖掉。DONE 跳过（进程死+超长静默，队友必也停）。
    被 CLI 会话注册表覆盖的会话也不 overlay（理由见循环里那条注释）。

    **但 DONE 只跳过「在跑几个」，不跳过「有没有过」。** 两者是不同的量：前者随会话
    收摊必然归零，后者是历史事实，边车目录还在就永远为真。早先把 has_teammates 一起
    跳掉，导致你手动打 ✓ 了结一个会话之后 has_teammates 停在 dataclass 默认 False —— 一个
    字节没变，行内协作按钮和 cutletBro.hasCollab 双双消失，再也打不开它的协作树。
    而「回看一次已完成的扇出到底值不值」恰恰是这个面板最该服务的场景。
    DONE 分支只 stat 候选目录（1~2 次），不进 _scan_file 遍历 —— 当初跳过 DONE
    要省的开销照样省着。"""
    from session_state import TAKEOVER, RUN, DONE, bucket_of, auto_closed
    for s in sessions:
        sub_dir = _teammate_dir_of(s)      # 候选目录逐个 stat，graft 过的会话别漏掉原件那份
        if s.state == DONE:
            s.has_teammates = bool(sub_dir)
            # 「派过几个」跟 has_teammates 同类，都是历史事实，DONE 也要给
            # —— 面板角标就是靠它显示「▸5（都结束了）」。走 _count_teammate_files
            # 而不是上面那个函数：DONE 分支不进 _scan_file 的开销约束照旧成立
            # （本函数只 os.walk 数文件），而那条 selftest 也照旧断言得住。
            if s.has_teammates:
                s.teammates_total = _count_teammate_files(sub_dir)
            continue
        n, had = _count_running_teammates(sub_dir, idle_min)
        s.teammates_running = n
        s.has_teammates = had
        if had:
            s.teammates_total = _count_teammate_files(sub_dir)
        # 【被 CLI 会话注册表覆盖的会话不上卷】后台有 agent / 队友 / workflow 在跑时注册表
        # 本来就是 busy（`cli_override` 已判 RUN）；它说 idle 时上卷只会把「按了 Esc、子 agent
        # 的 transcript 还新鲜」的会话误顶成绿色，最长 idle_min。`▸n/m` 角标照常显示。
        if n > 0 and s.state == TAKEOVER and not s.awaiting_user and not s.cli_status:
            s.real_state = s.state
            s.state = RUN
            # bucket 在 `_reclassify_with_proc` 末尾已经算过，这里改了状态就得当场重算，
            # 否则上卷成「运行」的行仍落在 ready 那一栏。
            s.bucket = bucket_of(s.state, s.manual_done or auto_closed(s))



def _enrich_cost(sessions, by_session: "dict | None") -> None:
    """回填每个会话本周的【目录价】花费。`by_session` 为 `None` → 整个跳过，字段保持 `None`。

    数从 `system_metrics.usage_snapshot()["est_by_session"]` 来，**本函数不自己算钱**
    —— 计价的唯一入口是 `system_metrics.price_of()`，那边扫一趟就顺手分好了会话。

    ⚠️【为什么是具名函数而不是写进 `snap()` 闭包】闭包里的逻辑删掉不会有任何闸变红
    （`eeg_finalize.py` 里有一段在讲这件事）。而这一步
    有个很容易悄悄退化的性质：`--json` 故意**不**传 `by_session`（那条路今天零账单开销，
    接上就等于每次轮询多扫一遍全盘 transcript），于是"某条路径上这列为空"是**设计**、
    不是 bug —— 这种区别只有具名 + 可单测才留得住。

    ⚠️【嫁接副本会显示同一笔】`graft_session()` 把同一份 jsonl 复制进另一个 project 目录，
    看板上因此会有两行同 `session_id`。两行都会被填上同一个数——**总额没错**（扫描侧按
    requestId 去重，复制品那份被吃掉了），但**这一列不能相加**。渲染端的列头 tooltip
    必须把这句带上。
    """
    if not by_session:
        return
    for s in sessions:
        if s.source in ("codex", "remote"):
            continue  # Codex用.out末行result的Claude累计成本，不让transcript估算覆盖。
        v = by_session.get(s.session_id)
        if v is not None:
            s.cost_usd = round(v, 4)
