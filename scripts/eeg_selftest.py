#!/usr/bin/env python3
"""脑电图 · 内核自测 —— 只测内核的那几组。

本文件5组（`has-teammates-done` · `sort-run-first` · `teammate-total` · `graft-teammates`
· `workflow-fanout`），是第 ⑦ 步从 `session_board.py` **原样搬来**的，下面那段分拣说明讲的
就是那一次。后加的第6组 `work-enrich` 0.65.0随 work index 删除。

## 哪几条搬过来了，凭什么

分拣规则（机器判据，不是人挑的）：**这条自测真调用了内核符号 ⇒ 跟内核走；
真调用了脸的符号 ⇒ 留在脸里。** 内核那些名字由入口清单闸**算**出来，不手写。
实测 18 条自测里 **两边都调的是 0 条** —— 没有模糊地带，所以这一步仍然是
可机器验证的搬运，不是一次需要人判的重构。

两条独立路径给出同一个集合（这才是规则站得住的理由，"两种语法口径一致"只能
说明它自洽）：

    语法：真调内核 5 条 · 真调脸 2 条 · 两边都调 0 条
    行为：把内核挨个打坏，被触发的组去重之后**恰好就是这 5 条**

⚠️ **没搬过来的不等于「不该搬」。** 另有 11 条 / 740 行留在 `session_board.py`，
它们测的是 `session_state` / `system_metrics` —— **第三个模块**，住在那边属历史原因。
搬进本文件是明确错的。那是另一次搬运、另一份证据。

## ⚠️ 「这 5 条」≠「内核的覆盖」

内核符号里有 **3 个在自测侧是零覆盖**（`finalize_snapshot` · `_enrich_proc` ·
`_reclassify_with_proc`）—— 把它们打坏，
这 5 条一条都不红。它们的守卫在独立 pytest 文件里（`test_eeg_pipeline_e2e.py`
那 6 条 + `test_await_perm_signal.py`），与本次搬运无关。
⇒ 准确的说法是「**内核在自测侧的那部分覆盖**归位了」，别说成「内核的自测都归位了」。

## 登记表还在脸里，而被登记的组在这儿

`_selftest()` 的派发、登记表、条数自洽闸、`_ast_assert_counts` 全留在
`session_board.py`，本文件只放被它调用的组函数 —— **声明与被声明的东西分居两个模块**。
这正是打桩改造那一幕的结构，所以搬之前先验过三种删法：

    删函数、登记行留着 🔴 「表里的 X 找不到定义（被删了？）」
    留函数、删登记行 🔴 「定义了但没进 groups 表，永远不会被执行」
    两个一起删 条数闸静默绿（180/175）⇒ 由 `test_eeg_group_gate.py` 点名逮住

第三种是既有的洞（余量 12，22 组里 18 组够得着），**不由本次搬运引入**，
但本次搬运让它更容易踩（原本同一文件改两处，现在是两个文件各改一处），
所以组名闸先于本步落地。
"""
from __future__ import annotations

import json
import os
import sys
import time

from session_state import sort_sessions

from eeg import (
    _count_teammate_files, _enrich_teammates, _teammate_dir, finalize_snapshot,
)



def _selftest_has_teammates_done() -> list:
    """锁「DONE 会话的 has_teammates」回归 —— 第三轮评审实测出的 C4。

    病灶形态值得记:`_enrich_teammates` 开头 `if s.state == DONE: continue`,把
    teammates_running(此刻在跑几个)和 has_teammates(有没有过)一起跳掉了。前者跳对——
    会话收摊了队友必也停;后者是历史事实,边车目录还在就该为真。跳掉的后果是它停在
    dataclass 默认 False,于是你手动打 ✓ 了结一个会话之后,行内协作按钮和
    cutletBro.hasCollab 双双消失,再也打不开它的协作树。

    **这个 bug 不报错、不留痕、只是少一个按钮**,所以必须有用例守着,否则改回去没人知道。
    最后一条断言锁的是修法而不只是结果:DONE 分支只做一次 stat,不许走 _scan_file 遍历——
    当初跳过 DONE 就是为了省那个开销,修 has_teammates 不该把它赔进去。
    """
    import tempfile
    import session_state as st
    fails = []
    keep = st.PROJECTS_DIR
    # ⚠️【打桩必须打在「消费者所在的那个模块」上】
    # 消费者 `_enrich_teammates` 现在住在 `eeg_enrich`，本自测还留在这张脸里 ——
    # **两个模块**。原来那句 `globals()[...]` 打的是本自测自己的命名空间，
    # 消费者根本读不到 ⇒ 桩必然打空、`boom` 永远不会炸、
    # **这条反向断言静默消失，而三个数一个不变**。
    #
    # 用 `__module__` 反查所有者：搬运那一步这段代码**果然一个字都没改**
    # （E1.5 写下这段时它俩还同住一个文件，改法是为了搬运之后仍然成立 —— 兑现了）。
    # （同一条 import 绑定规则的第三面 —— 提速那次是打晚了[名字已被复制走]、
    #   黄金主控那次是赶早[抢在 import 之前]，这次是打错了模块。）
    #
    # ⚠️ 将来若给内核函数包 wrapper，**必须带 `functools.wraps`**：不带的话
    # `__module__` 会指向 wrapper 所在的模块（消费者侧），桩又落空。
    # 实测三种形态：no-op 装饰器 ✅ · 带 wraps 的 wrapper ✅ · 不带 wraps 的 wrapper ⛔。
    # 现在的 `eeg_bypass` 返回原函数本身（只挂属性、不造 wrapper）⇒ 零暴露。
    # 而且真出了这种事，**下面那条正对照会当场红** —— 它就是这条风险的防线。
    #
    # ⚠️ 口径：`globals()` 的**调用点**用 AST 数（本文件改后 3 处，全在 `_selftest()`
    # 自己身上，属分派机制不搬）。**文本 `grep 'globals()'` 数出来的不是这个量**，
    # 而且它随注释增删而变：`origin/main` 上 10 行、本文件改完是 9 行
    # （删了 3 处调用、这段注释又提了 2 次）。**引这个数必须连基线一起写。**
    _owner = sys.modules[_enrich_teammates.__module__]
    real_count = _owner._count_running_teammates
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            proj = "-w-repo"
            def mk(sid: str, with_dir: bool):
                if with_dir:
                    os.makedirs(os.path.join(st.PROJECTS_DIR, proj, sid, "subagents"))
                else:
                    os.makedirs(os.path.join(st.PROJECTS_DIR, proj, sid), exist_ok=True)
                return st.SessionInfo(
                    session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
                    ai_title="", ai_title_windowed=False, cwd="/w/repo",
                    git_branch="main", last_ts="", mtime=time.time(),
                    state=st.DONE if sid.startswith("done") else st.RUN, project_dir=proj)

            done_with = mk("done-with", True)      # 了结过、但确实派过 agent —— 就是回归点
            done_without = mk("done-without", False)
            live_with = mk("live-with", True)
            _enrich_teammates([done_with, done_without, live_with], idle_min=5)

            if not done_with.has_teammates:
                fails.append("has_teammates: DONE 会话的边车目录还在,却判成没派过 agent(协作树入口消失)")
            if done_without.has_teammates:
                fails.append("has_teammates: DONE 且无边车目录,不该为真")
            if not live_with.has_teammates:
                fails.append("has_teammates: 非 DONE 会话的回填被改坏了")
            if done_with.teammates_running != 0:
                fails.append("teammates_running: DONE 会话仍该跳过计数(会话收摊了队友必也停)")

            # 锁修法:DONE 不许进昂贵路径。让它一被调用就炸,再跑一遍只含 DONE 的清单。
            def boom(*a, **k):
                raise AssertionError("DONE 分支不该调用 _count_running_teammates")
            _owner._count_running_teammates = boom
            # ⭐ 桩生效性【正对照】：**先证明桩是活的，再拿它去证明别的。**
            # 一个【非 DONE】且有边车目录的会话必然走昂贵路径，`boom` 必须炸。
            # 不炸 ⇒ 桩打空了 ⇒ 下面那条反向断言是个空壳、永远通过。
            # 没有这一条，搬运之后整组会**静默**变成"怎么都对"，而条数一个不掉。
            live_probe = mk("live-probe", True)
            try:
                _enrich_teammates([live_probe], idle_min=5)
                fails.append(
                    "has_teammates: **桩没生效或前提已变** —— 非 DONE 会话没走昂贵路径。"
                    "两种可能：① boom 没打到消费者读得到的地方（搬运后 `globals()` 那类"
                    "打空），此刻下面那条反向断言是个空壳；② `_enrich_teammates` 加了缓存/"
                    "短路，非 DONE 不再必然走昂贵路径 —— **那下面那条反向断言也同时失去了"
                    "意义**（它靠的是同一个前提）。两种都不是「改个数字就好」，回来重新推一遍")
            except AssertionError:
                pass                      # 炸了才对，说明桩确实在消费者的视野里
            probe = mk("done-probe", True)
            try:
                _enrich_teammates([probe], idle_min=5)
            except AssertionError as e:
                fails.append(f"has_teammates: {e}")
            if not probe.has_teammates:
                fails.append("has_teammates: 廉价分支没把 DONE 的边车目录认出来")
            # 【2026-08-29 加】total 也必须走廉价分支拿到。这是本次最容易静默失败的点:
            # 本机 16 条有边车目录的会话里 7 条是 DONE(44%),total 若只在非 DONE 分支回填,
            # 那 44% 的角标会退化成没有数字的「▸」——而那恰好是"取不到就不编数字"的
            # 正常降级形态,看起来一点也不像 bug。
            os.close(os.open(os.path.join(
                _teammate_dir("done-probe", proj), "agent-aaa.jsonl"), os.O_CREAT | os.O_WRONLY))
            probe2 = mk("done-probe", False)   # 目录已存在，别再 makedirs 一次
            _enrich_teammates([probe2], idle_min=5)
            if probe2.teammates_total != 1:
                fails.append(f"teammates_total: DONE 分支没数出总数(得 {probe2.teammates_total},应为 1)")
    finally:
        _owner._count_running_teammates = real_count
        st.PROJECTS_DIR = keep
    return fails


def _selftest_sort_after_state_final() -> list:
    """锁两件事：① RUN 排在量大的静息态之前 ② **排序发生在状态定稿之后**。

    2026-08-30 修的 bug：`iter_sessions` 排完就返回，而调用方随后才跑
    `_enrich_proc` / `_enrich_teammates` 把状态改准 —— 于是 `--sort state`
    按的是过时状态。实测症状：正在跑的会话排在 51 条里的第 50、51 位，比 DONE 还靠后；
    而 `--sort mtime` 反倒把它们排最前（正在被写、mtime 最新）。**默认恰好是 state。**

    第二条断言是本条的重点：只锁「RUN 在前」的话，把重排那行删掉照样能过 ——
    因为夹具里的状态从一开始就是终态。所以要**模拟"排完之后状态才变"**：
    先按一份粗判状态排好，再把其中一条改成 RUN，然后要求重排能把它提上来。
    """
    import session_state as st
    fails = []

    def mk(sid: str, state: str, mtime: float):
        return st.SessionInfo(session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
                              ai_title="", ai_title_windowed=False, cwd="/w/repo",
                              git_branch="main", last_ts="",
                              mtime=mtime, state=state, project_dir="-w-repo")

    # ① 位次：RUN 要在 TAKEOVER / STALLED / DONE 之前，但排在真堵着你的那几档之后。
    rows = [mk("takeover", st.TAKEOVER, 500), mk("run", st.RUN, 100),
            mk("done", st.DONE, 900), mk("perm", st.AWAIT_PERM, 100),
            mk("stalled", st.STALLED, 800)]
    sort_sessions(rows, "state")
    order = [r.session_id for r in rows]
    if order.index("run") > order.index("takeover"):
        fails.append(f"排序: RUN 应排在 TAKEOVER 之前(它只有一两条、是你正盯着的)，得 {order}")
    if order.index("perm") > order.index("run"):
        fails.append(f"排序: AWAIT_PERM 真堵在你这儿，不该被 RUN 压掉，得 {order}")
    if order.index("run") > order.index("done"):
        fails.append(f"排序: RUN 排到 DONE 后面了，得 {order}")

    # ② 时序：模拟「第一次排完之后，_enrich_teammates 才把它上卷成 RUN」，
    #    然后走**真正的收尾函数** finalize_snapshot —— 断言的是「调用方真的重排了」，
    #    不是「sort_sessions 自己能排」。删掉 finalize_snapshot 里那行重排，本条会红。
    late = [mk("a", st.TAKEOVER, 300), mk("b", st.TAKEOVER, 200)]
    sort_sessions(late, "state")            # 粗判状态下的第一次排序
    late[-1].state = st.RUN                 # 精确化：最后那条其实在跑
    late = finalize_snapshot(late, "state")
    if not late or late[0].state != st.RUN:
        fails.append("排序时序: 状态定稿后没有重排 —— 正在跑的会被压在静息态下面"
                     "(finalize_snapshot 里那行 sort_sessions 就是干这个的)")
    return fails


def _selftest_teammate_total_counting() -> list:
    """锁 `_count_teammate_files` 的两条口径。

    ① **数得到 Workflow 派生的深层 agent**。它们落在 `subagents/workflows/<runId>/`，
       平铺 listdir 数不到(`_count_running_teammates` 就漏这一类,那边有注释)。
    ② **`journal.jsonl` 不算一个 agent**。它是 Workflow 的流水账。本机实测递归
       `*.jsonl` = 224 而 `agent-*.jsonl` = 219,差的 5 个全是 journal —— 一旦
       把判据写成 `endswith('.jsonl')`,每个 workflow run 都会让角标多数一个,
       **而且多得很像真的**(数字只大一点点,不会有人起疑)。
       规则 SSOT 在 demos/agent-trace/subagent_store.py,那边有同款阴性对照。
    """
    import tempfile
    import session_state as st
    fails = []
    keep = st.PROJECTS_DIR
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            proj, sid = "-w-repo", "s1"
            sub = _teammate_dir(sid, proj)
            deep = os.path.join(sub, "workflows", "run-42")
            os.makedirs(deep)
            for p in (os.path.join(sub, "agent-a1.jsonl"),
                      os.path.join(sub, "agent-a2.jsonl"),
                      os.path.join(deep, "agent-a3.jsonl"),      # 深层,平铺数不到
                      os.path.join(deep, "journal.jsonl")):      # 阴性对照:不是 agent
                os.close(os.open(p, os.O_CREAT | os.O_WRONLY))
            got = _count_teammate_files(sub)
            if got != 3:
                fails.append(f"teammates_total: 得 {got},应为 3"
                             "(2 个平铺 + 1 个 workflows/ 深层;journal.jsonl 不算)")
            # 入参改成解析好的 sub_dir 之后,"没有边车目录"由调用方解析出空串来表达
            if _count_teammate_files("") != 0:
                fails.append("teammates_total: 没有边车目录时应为 0")
    finally:
        st.PROJECTS_DIR = keep
    return fails


def _selftest_graft_teammates() -> list:
    """锁 graft 之后 has_teammates 假阴 —— 「内容在、标志说不在」那一类病。

    病灶:graft_session 只 copyfile 那个 .jsonl,**不复制 subagents/ 边车目录**。
    两份内容逐字相同 → SessionInfo.mtime(取自 transcript 内容里的 last_msg_ts,不是文件
    mtime)必然相等 → 去重新鲜度平局 → 第二分量「主区 1 > worktree 0」让【没有边车目录】
    的主区那份幸存 → 边车目录 stat 不到 → has_teammates=False,行内协作按钮和
    cutletBro.hasCollab 一起消失。可协作树本身是好的(agent-trace 的 find_session 跨
    project 目录搜,命中的是 worktree 那份),**不报错、不留痕,只是少一个入口**。

    第一条断言锁的是【前提】不是结果:万一哪天去重规则改成偏爱 worktree,has_teammates
    会自己变真、这条用例就以错误的理由绿了 —— 所以先把「谁幸存」钉死。
    """
    import tempfile
    import session_state as st
    fails = []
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
            # 扫描缓存同理 —— 边车那条路开着缓存，不重定向就写进开发机真实 `~/.cache`，
            # 而且下一次自测会**命中它**（同 path 同 size ⇒ 签名相等）。
            # 重定向的是**基准常量**，真实文件名由 `scan_cache_file()` 派生。
            st.SCAN_CACHE_BASE = os.path.join(d, "scan-cache.json")
            st.scan_cache_reset()
            main_proj, wt_proj = "-home-x-repo", "-home-x-repo--claude-worktrees-feat"
            main_dir = os.path.join(st.PROJECTS_DIR, main_proj)
            wt_dir = os.path.join(st.PROJECTS_DIR, wt_proj)
            os.makedirs(main_dir); os.makedirs(wt_dir)

            def write(path, sid):
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "type": "user", "sessionId": sid, "cwd": "/home/x/repo", "slug": sid,
                        "timestamp": "2026-08-27T10:00:00Z",
                        "message": {"role": "user", "content": "hi"},
                    }, ensure_ascii=False) + "\n")

            # 会话 g:住在 worktree、派过 agent(边车目录在【原件】那边),然后被 graft 进主区。
            # 边车目录建空的就够——has_teammates 问的是「派过没有」,agent 全结束了目录仍在。
            write(os.path.join(wt_dir, "g.jsonl"), "g")
            os.makedirs(os.path.join(wt_dir, "g", "subagents"))
            if not st.graft_session("g", wt_proj, main_proj):
                fails.append("graft 边车: 夹具没造起来(graft_session 返回空),这条用例等于没验")
            if os.path.isdir(os.path.join(main_dir, "g", "subagents")):
                fails.append("graft 边车: 主区居然有边车目录了 —— graft 改成连边车一起复制了?"
                             " 那本用例的前提没了,去确认修法是不是该换")
            # 对照组:没 graft 过的普通会话,一个有边车一个没有,回填不该受影响
            write(os.path.join(main_dir, "plain-with.jsonl"), "plain-with")
            os.makedirs(os.path.join(main_dir, "plain-with", "subagents"))
            write(os.path.join(main_dir, "plain-none.jsonl"), "plain-none")

            got = {s.session_id: s for s in st.iter_sessions(window_min=0, top=50)}
            g = got.get("g")
            if g is None or g.project_dir != main_proj:
                fails.append(f"graft 边车: 前提变了 —— 幸存的不是主区那份(得 {g and g.project_dir!r}),"
                             "去重规则改了就得重审本用例,别让它以错误的理由变绿")
            if g is not None and g.alt_project_dirs != [wt_proj]:
                fails.append(f"graft 边车: 被丢弃那份的 project 目录没记进 alt_project_dirs"
                             f"(得 {g.alt_project_dirs!r}) —— 边车目录就再也找不回来了")
            sessions = [s for s in (g, got.get("plain-with"), got.get("plain-none")) if s]
            _enrich_teammates(sessions, idle_min=5)
            if g is not None and not g.has_teammates:
                fails.append("graft 边车: graft 后判成没派过 agent —— 协作树明明渲染得出来,"
                             "只是行内按钮不给入口(内容在、标志说不在)")
            if got.get("plain-with") and not got["plain-with"].has_teammates:
                fails.append("graft 边车: 没 graft 过的普通会话回填被改坏了")
            if got.get("plain-none") and got["plain-none"].has_teammates:
                fails.append("graft 边车: 没有边车目录的会话不该为真")
    finally:
        (st.PROJECTS_DIR, st.PROJECTS_GLOB, st.GROUPS_PATH, st._GROUPS_BAK,
         st.CLEAR_LINKS_PATH, st.RENAMES_PATH, st.SCAN_CACHE_BASE) = keep
        st.scan_cache_reset()      # 别把夹具那张表留给后面的自测
    return fails


def _selftest_workflow_fanout() -> list:
    """锁 ▸N 徽章漏掉 Workflow 扇出,以及递归捞进来之后【判不出它们收工】。

    发现层:Agent 工具派的 agent 平铺在 subagents/ 一层,Workflow 工具派的落在
    subagents/workflows/<runId>/ 深两层。老写法 `os.listdir(sub_dir)` 只看一层,于是
    Workflow 扇出多少个 agent,▸N 都恒为 0。同款平铺盲区仓库里已收掉四处
    (`3bc2e9a5` 三处 → subagent_store,`f71d0b6a` 第四处 usage_stats),本文件是第五处;
    第六处 system_metrics.estimate_week_usage 由 收掉,本分支合上新 main 后已生效。
    **别以为扫干净了** —— 还剩哪几处的清单在 system_metrics.py 的 estimate_week_usage
    注释里(SSOT),此处不抄第二份。

    状态层:递归把 workflow agent 捞进来,`_classify` 却判不出它们的终态 —— 它们末行
    永远是 user/tool_result(收尾那步结构化输出工具的回执),与「正卡在一条长 Bash 里」
    同形,于是 idle_min(默认 30 分钟)内一律算 RUN。③④ 两组夹具锁这一条。

    扫描集合那条断言不看计数看【扫了哪些文件】:计数相同可能是巧合(journal.jsonl 里
    没有 role 字段,即使被 glob 到也会因 last_msg=None 而跳过),那样「agent-* 前缀」
    这条与 subagent_store.discover() 的一致性就没人守。直接钉死扫描集合。
    """
    import tempfile
    from datetime import datetime, timezone
    import session_state as st
    fails = []
    keep_dir, keep_scan = st.PROJECTS_DIR, st._scan_file
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        with tempfile.TemporaryDirectory() as d:
            st.PROJECTS_DIR = os.path.join(d, "projects")
            proj = "-w-repo"

            def agent(path):
                """一个正在跑的 teammate:末项 tool_use + 时间戳就在刚才 → _classify 判 RUN。"""
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "type": "assistant", "timestamp": now_iso,
                        "message": {"role": "assistant", "content": [
                            {"type": "tool_use", "name": "Bash", "input": {}}]},
                    }, ensure_ascii=False) + "\n")

            def wf_agent(path):
                """Workflow 派的 teammate 的【真实末行形态】:user / tool_result。

                它收尾的最后一步是调结构化输出工具,于是末行就是那次调用的 tool_result,
                与「正卡在一条跑了 5 分钟的 Bash 里」逐字段同形。本机实测 158 份
                workflow agent 里 150 份是这个形状;而平铺那批 28/28 全是 assistant/text
                (→ TAKEOVER ≠ RUN,所以平铺时代碰巧不吃这个亏)。
                `_classify` 对本形状只有「新鲜=RUN / 陈旧=STALLED」两档,**没有终态**。"""
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "type": "user", "timestamp": now_iso,
                        "message": {"role": "user", "content": [
                            {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
                    }, ensure_ascii=False) + "\n")

            def journal(run_dir, *recs):
                with open(os.path.join(run_dir, "journal.jsonl"), "w", encoding="utf-8") as fh:
                    for r in recs:
                        fh.write(json.dumps(r) + "\n")

            def mk(sid, state=None):
                return st.SessionInfo(
                    # ⚠️ 这两个 `*_windowed` 是 **bool**（session_state.py:1115 的声明），
                    # 不是字符串。 原稿在三处构造点写成 `""` —— 其中两处与 main
                    # 冲突、解冲突时取了 main 的 `False`，这一处在新增函数里没冲突、
                    # 自动合进来就漏网了。
                    #
                    # ⚠️ 【别高估这行】把它退回 `""`，**没有任何闸会红**（实测 selftest
                    # 161 / pytest 65 全绿）。生产侧读这两个字段一律走真值判断
                    # （session_state.py:1533/1536 的 `if not s.custom_title_windowed`），
                    # 空串与 False 同为假值，**今天行为完全相同**。全仓唯一用 `is False`
                    # 的是 test_session_title.py:148，而它的 row 由同文件 `_row()` 拿
                    # `_scan_file` 的真实产出现造，**与这三个构造点没有任何数据通路**。
                    # ⇒ 这是类型标注被违反的隐患，**不是活 bug**，别当成 P0 去救。
                    # （本注释的前一版写着「空串会让 :148 那条断言失败」，是错的；
                    #  独立对抗复核实测证伪，已改。）
                    session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
                    ai_title="", ai_title_windowed=False, cwd="/w/repo",
                    git_branch="main", last_ts="", mtime=time.time(),
                    state=state or st.RUN, project_dir=proj)

            # ① 只有 Workflow 深层 agent 的会话 —— 这就是恒为 0 的那条精确红线
            deep_sub = os.path.join(st.PROJECTS_DIR, proj, "deep-only", "subagents")
            agent(os.path.join(deep_sub, "workflows", "wf_1", "agent-a1.jsonl"))
            # ② 平铺 + 深层混合 —— 两个都得数到
            both_sub = os.path.join(st.PROJECTS_DIR, proj, "both", "subagents")
            agent(os.path.join(both_sub, "agent-flat.jsonl"))
            agent(os.path.join(both_sub, "workflows", "wf_2", "agent-deep.jsonl"))
            # journal.jsonl 是 workflow run 的流水,不是 agent(subagent_store.discover 只收
            # agent-* 前缀)。**必须放在 both 这棵**——下面锁扫描集合的断言只看 both,
            # 放到 deep-only 去,「前缀被松成 *.jsonl」这条就没人守了(实测:放错位置,
            # 把前缀改成 * 之后用例照样绿)。这里只写 started 不写 result,所以两个 agent
            # 都还算在跑;收工过滤由 ③④ 两组守。
            journal(os.path.join(both_sub, "workflows", "wf_2"),
                    {"type": "started", "key": "k", "agentId": "deep"})

            # ③ 同一个 run 里一开一收:两份 transcript 末行形态【逐字段一模一样】
            #    (user/tool_result + 刚才的时间戳),**只有 journal 的 result 行能分开它们**。
            #    少了收工过滤,收工的那个也算 RUN —— 本机实测 journal 写着 133 个 result、
            #    只剩 5 个没收,却数出 30 个「在跑」。
            mix_sub = os.path.join(st.PROJECTS_DIR, proj, "wf-mix", "subagents")
            wf_agent(os.path.join(mix_sub, "workflows", "wf_3", "agent-open.jsonl"))
            wf_agent(os.path.join(mix_sub, "workflows", "wf_3", "agent-closed.jsonl"))
            journal(os.path.join(mix_sub, "workflows", "wf_3"),
                    {"type": "started", "key": "k1", "agentId": "open"},
                    {"type": "started", "key": "k2", "agentId": "closed"},
                    {"type": "result", "key": "k2", "agentId": "closed", "result": {"ok": True}})
            # ④ 全部收工 + 父会话 TAKEOVER —— 这条锁的是【用户真正会痛的那个后果】:
            #    n>0 会把 TAKEOVER overlay 成 RUN,于是「要我接手」清单在大扇出跑完后的
            #    半小时里静静少掉这一行。计数虚报只是徽章难看,这个是丢事。
            done_sub = os.path.join(st.PROJECTS_DIR, proj, "wf-alldone", "subagents")
            wf_agent(os.path.join(done_sub, "workflows", "wf_4", "agent-c1.jsonl"))
            journal(os.path.join(done_sub, "workflows", "wf_4"),
                    {"type": "started", "key": "k", "agentId": "c1"},
                    {"type": "result", "key": "k", "agentId": "c1", "result": {"ok": True}})

            deep_only, both = mk("deep-only"), mk("both")
            mix, alldone = mk("wf-mix"), mk("wf-alldone", st.TAKEOVER)
            _enrich_teammates([deep_only, both, mix, alldone], idle_min=30)
            if deep_only.teammates_running != 1:
                fails.append(f"workflow 扇出: 只落在 subagents/workflows/<runId>/ 的 agent 没被数到"
                             f"(得 {deep_only.teammates_running}) —— ▸N 徽章对 Workflow 恒为 0")
            if not deep_only.has_teammates:
                fails.append("workflow 扇出: 深层 agent 的会话连 has_teammates 都丢了")
            if both.teammates_running != 2:
                fails.append(f"workflow 扇出: 平铺 + 深层混合应数到 2,得 {both.teammates_running}"
                             " —— 递归枚举把平铺那层漏了?")
            if mix.teammates_running != 1:
                fails.append(f"workflow 收工: 一开一收应数到 1,得 {mix.teammates_running}"
                             " —— 2 = journal 的 result 回执没被采信(末行形态判不出终态,"
                             "收工的 agent 在 idle_min 内一律虚报成 RUN);"
                             " 0 = 过滤过头,连没收工的也滤掉了")
            if not mix.has_teammates:
                fails.append("workflow 收工: 收工过滤不该把 has_teammates 一起滤没"
                             " —— 它问的是「派过没有」,是历史事实,不随收摊归零")
            if alldone.teammates_running != 0:
                fails.append(f"workflow 收工: 全部交了回执还数出 {alldone.teammates_running} 个在跑")
            if alldone.state != st.TAKEOVER:
                fails.append(f"workflow 收工: 父会话被 overlay 成 {alldone.state} 了"
                             " —— 队友全收工却把「该你接管」改判成「在跑」,"
                             "这一行会从 ready 桶掉进 busy 桶,面板最核心的那张清单少行")
            if not alldone.has_teammates:
                fails.append("workflow 收工: 全部收工的会话丢了 has_teammates,协作树入口没了")

            # 锁扫描集合:必须正好是那两个 agent-*.jsonl,journal.jsonl 不许进来
            seen = []
            real = st._scan_file

            def spy(path, sid, **kw):
                # **kw 不能省：`_scan_file` 现在带 `cache=` 参数，而 eeg_enrich 那条
                # 边车路径是开着缓存调的。桩不吃 kwargs 就当场 TypeError，
                # 整组一条都跑不完 —— 与 test_session_title 那四条 lambda 同一类处置。
                seen.append(os.path.relpath(path, both_sub))
                return real(path, sid, **kw)

            st._scan_file = spy
            _enrich_teammates([mk("both")], idle_min=30)
            want = sorted(["agent-flat.jsonl", os.path.join("workflows", "wf_2", "agent-deep.jsonl")])
            if sorted(seen) != want:
                fails.append(f"workflow 扇出: 扫到的文件集合不对,期望 {want} 得 {sorted(seen)}"
                             " —— 前缀或递归与 subagent_store.discover() 不一致了")
    finally:
        st.PROJECTS_DIR, st._scan_file = keep_dir, keep_scan
    return fails
