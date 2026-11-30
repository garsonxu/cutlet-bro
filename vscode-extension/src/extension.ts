// Session Board — VSCode 扩展原型
//
// 不重写看板逻辑：spawn `session_board.py --json-full` 拿现成数据（状态机/CPU/usage 全在 Python 侧），
// TS 只做两层渲染：① 状态栏 ambient 汇总 ② 点开的 webview 表。数据源单一，零重复造轮子。

import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ActionAdapter, NO_JOURNAL_REASON, NO_PROFILE_REASON, NO_ROUTE_REASON, RecheckStaleError, SessionActions, SessionOperation, SessionActionContext, SessionActionContextProvider, candidateCapabilities, pythonActionBridge } from "./sessionActions";
import type { Command, ExecutionProfile, Placement, SessionRef } from "./generated/cutletContract";
import { CLAUDE_HOME, COLLAB_VIEW_ID, CollabViewProvider, cwdOf, fetchCollab, resolveAgentTrace } from "./collabView";
import { Binding, BindSession, TabInfo, UnreadStore, UnreadTracker, bindTabs } from "./unread";
import { filterMarks, rowTextHit } from "./rowFilter";
import { lanePaths } from "./laneDraw";
import { Avatar, avatarRoots, avatarStyle, codexHome, resolveAvatar } from "./harnessAvatar";
import { GNode, GTree, GraphText, graphHtml } from "./sessionGraph";
import { codiconStyle } from "./codiconInline";
import { pythonCheckResult } from "./pythonCheck";
import { DeliveryBlock, delivIds, delivItem, delivOf, idsOf, renderDeliv, renderDelivChip } from "./deliveries";
import {
  FolderHit, GitRunner, HomeKind, HomeScope, PendingOpen, processPending, computeScope, findFolder, homeClass,
  pendingDir, sweepPending, verifyClaim, writePending,
} from "./homeScope";

// 会话内协作树的 provider。它自带全部状态（不共用下面那组模块级单例），
// 这里只存一个引用，供主看板行点击时下钻。
let collabProvider: CollabViewProvider | undefined;

// 与 session_state.py 的状态常量对齐（webview/状态栏据此着色、计数）
type Engine = string;
interface Session {
  engine?: Engine; // 旧版JSON缺省按Claude Code兼容；dsh仅预留。
  session_ref?: SessionRef; // Qualified native source, when supplied by the reader.
  engine_run_dir?: string; // 本机Codex运行目录，不进scrub白名单。
  // 外派到对端环境的线：`remote_source.remote_infos` 写，本机行为 null、旧副本没有。
  // 「在哪」写「远端@<env前8位>·a<attempt>」，悬停给对端会话ID。不进scrub白名单。
  peer?: { env: string; session: string; attempt: number } | null;
  billing_pool?: string; // 最后一笔请求的计费池，未知为?；不参与派线
  session_id: string;
  title: string;              // customTitle > aiTitle > 首条 prompt（Python 侧算好，见 session_state.py）
  state: string; // 细粒度「为什么」：RUN / STALLED / TAKEOVER / PENDING / AWAIT_PERM / ...
  first_user_ts?: number | null; // 首条人话的时刻（秒）。段内「本窗口开着的」按它排，远端行没有
  bucket?: string;            // 三档主状态 busy / ready / done —— 【后端算好的，前端别自己再推】
  presence?: "meeting" | "auth"; // session_board.board_rows派生的需要本人在场标记；远端不传。
  // ⚠️ 下面这六个从「必填」改成了「可选」，**不是整洁化，是防一类整帧崩**。
  // 远端环境的会话经 `scrub()` 只保留 9 个键（见 REMOTE 区），这六个都不在里面。
  // 而 `renderRow` 里 `esc(s.git_branch)` 与 `esc(s.project_dir)` 两处**原本没有兜底**
  // （隔壁 `data-grp` 就写着 `|| ""`，那两处是漏网），一旦读到 undefined 就抛 —— 而
  // `renderRow → renderTable → boardData → postMessage` 整条链**零 try/catch**，
  // 于是一行远端数据 = 整帧构造失败 = 面板每一拍都收不到数据、冻在最后一帧。
  // 改成可选之后 `tsc` 会精确指出全部六个消费点，逐个补兜底，不靠人眼找。
  git_branch?: string;
  project_dir?: string;
  cwd?: string;
  rss_mb?: number | null;
  cpu_pct?: number | null;
  pid?: number;
  mtime: number;
  /** 【前端合成，不来自任何 JSON】这一行来自远端环境。
   *  为什么要显式标记而不是拿 `pid === undefined` 之类反推：降级渲染有七八处判断，
   *  靠推会出现「这处推对了那处推错了」，而错的那处长得跟正常渲染一模一样。
   *  名字带双下划线是为了与契约字段区分——它永远不该出现在 `--json-full` 里。 */
  __remote?: boolean;
  /** 【前端合成】这一行来自哪个 Ona 环境的 id。
   *  **只存 id，不存序号** —— 序号（= 竖杠颜色）在渲染时现查。
   *  烤序号进来的话，环境集合一变（新开一台 id 更小的）所有编号都平移，而已经取回的
   *  会话里那个数字要等下一次成功取数才刷新 ⇒ 中间最长 25 秒颜色对不上。 */
  __envId?: string;
  /** 【前端合成】远端环境别名，进 hover title，**不进 argv**。 */
  __envName?: string;
  /** 【前端合成】这一行的数据已经多少秒没更新了（只在超过 AGE_STALE_SEC 时才有值）。
   *  有值 ⇒ 整行压暗 + hover 说明。**不是「行没了」** —— 见 freshRemoteSessions 的注释。 */
  __stale?: number;
  teammates_running?: number; // **此刻还在跑几个** teammate。是 teammates_total 的子集，
                              // 不是同类项 —— UI 写 `▸2/5` 不相加
  teammates_total?: number;   // **一共派过几个** agent（含已结束、含 Workflow 深层）。
                              // 0 有两种含义：没派过，或没数出来；后者渲染成不带数字的
                              // `▸`，**别把 0 当"没派过"画**（与 has_teammates 会打架）
  has_teammates?: boolean;    // 这个会话**有没有过** subagent（含已结束的）。判据是边车目录
                              // 存不存在，故对 Workflow 派生的 agent 也成立；决定标题角标
                              // 显不显示、以及协作树那个 panel 标签存不存在
  real_state?: string;        // 被 teammate overlay 前的真实态；有 teammate 时状态已上卷成 RUN
  total_tokens?: number;      // 累计处理 token（input+output+cache_creation，排除 cache_read 重读）
  ctx_tokens?: number;        // 最后一轮上下文规模（input+cache_read+cache_creation）
  ctx_pct?: number;           // ctx_tokens 占上下文窗口的百分比（0-100）
  cost_usd?: number | null;   // 本会话本周的【目录价】花费（美元）。null=本周无计费记录
  own_cost_usd?: number | "" | null; // Codex自身：空串=未物化，null=无法计价；与cost_usd分开。
  group?: string;             // 会话所属组名（空=Ungrouped）。渲染按它分桶
  group_id?: string;          // 所属组 id（空=未分组）。归组 QuickPick 用它定位当前组
  title_inherited?: boolean;  // 名字是 /clear 延续来的（不是本会话里改的）→ 标 ↻ 角标
  // 非空 = 你改的这个名字**我们守不住了**：替你追写 RENAME_DEFEND_MAX 次，CLI 仍一路盖回。
  // 值就是你当初改的那个名字。为什么要显示：这一态的用户症状就是「我改的名被刷回去了」，
  // 不亮出来他只会以为改名功能坏了，而实际是 CLI 那边持有着旧 summary。
  rename_lost?: string;
  virtual_group?: string;     // 派生的虚拟分组：worktree / headless（空=正常会话）。不落盘
  handler?: "human" | "agent"; // 缺字段按人处理，兼容旧后端。
  pipeline?: boolean;         // 流水线起的一次性 `claude -p`（0.63.0，后端 `is_pipeline`）：跑完不记未读，退出即了结
  pickup?: string;            // 断线有人接（0.57.0）：superseded 已接替 / queued 排队续跑；有它时 state 已被后端覆盖成 TAKEOVER
  superseded_by?: string;     // 接替它的会话（后端 attach_superseded）
  queued_by?: string;         // 派线队列里点了它的定时器 id（后端 attach_queued）
  worktree?: string;          // 【出生地】transcript 落在哪个 worktree 的 project 目录下（空=本工作区）。
                              // 任何仓库的 `.claude/worktrees/` 都算（Python 只切目录名）。手动归组会清掉 virtual_group，但这条事实不变。
                              // 0.45.0 起**不再单独作嫁接资格**：别的仓库的 worktree 不该嫁接进来。
                              // 资格改由 homeClass() 判成 graft（homeScope.ts），判不了时才照旧认它；这里只给徽章取树名。
  worktree_seen?: string;     // 【干活的地方】本会话最后一次把 cwd 落在哪棵 worktree 里（空=没进过）。
                              // 与上面是两个事实：会话可以出生在主 checkout 却整天在 worktree 里干活
                              // （Bash 里 cd 不改会话根），也可以出生在 worktree 却此刻站在主树上
                              // （回去 approve/merge）。**只喂徽章，不参与嫁接判据**
  manual_done?: boolean;      // 你亲手点过 ✓ 结束（区别于机器判的 DONE）→ ✓ 角标 + 60 天归档线
  live?: boolean;             // 【删除相关 UI 的唯一判据】后端算好的：pid>0 或 transcript 还新鲜
  // 【有个框开着等你答】末条是 AskUserQuestion / ExitPlanMode。它是 TAKEOVER 的子集，
  // 不是独立状态 —— 只影响字形、颜色和档内排序，不进状态契约。
  awaiting_user?: boolean;
  perm_blind?: boolean;       // 【这一行说不准】它本有资格被 AWAIT_PERM 覆盖，但该项目的
                              // Notification hook 没接线，「在跑」和「卡在权限等你点」分不出来。
                              // 标记不是状态：不换状态名、不换颜色，只加一个 ?。
                              // **后端算好的**（session_state 的接线体检 + WORKING 集），
                              // 前端别自己再推一遍，同 bucket 那条
  cli_unreadable?: string;    // 注册表里有这个会话的记录但认不出时的原因（Python 侧的中文短语，
                              // 如「pidDomain不符」）。只给「?」的 tooltip 用，见 blindTip
  // —— 「开在哪」与未读要用的本机事实（0.10.0）。远端行经 scrub() 一个都不带 ——
  in_host?: boolean | null;   // 进程是不是本窗口扩展宿主起的（取数时经 CUTLET_HOST_PID 传了自己的 pid）
  cli_holder?: string;        // CLI 注册表说它开在哪：terminal / vscode / desktop / other；空 = 没有记录
  cli_status?: string;        // CLI 注册表的 busy / idle / waiting / shell；空 = 没有被采用的记录
  first_prompt?: string;      // 第一句人话 —— 认 tab 时当第二个候选标题
  // —— 接力链。全是后端 `derive_chains` 派生的，前端只排版。
  //    **远端行一律没有**：这几个键都不在 `scrub()` 白名单里。
  entrypoint?: string;        // `sdk-cli` = 无头（SDK）。auto-handoff / spawn-session 的子会话刻意保留父会话的 claude-vscode，不是这种
  chain_id?: string;          // 链根 sid；空 = 不在任何 ≥2 棒的链里
  chain_pos?: number;         // 第几棒（1 起）
  chain_len?: number;
  chain_parent?: string;      // 上一棒 sid。分叉出来的链，链根的上一棒在别的链上
  chain_truncated?: boolean;  // 链根之前还有棒，只是不在本帧
  handoff_ref?: string;       // 首条人话里提到的第一个交接文件（原样路径）。归属的「没找到工作根」提示据它判
  // —— 扇出组与回报边。后端 `derive_chains` / `attach_reports` 给，前端只排版。
  //    远端行一律没有（不在 scrub() 白名单）。没有 spawn-session 状态记录的会话 report_* 全空。
  branch_of?: string;         // 派出它的会话 sid（只记声明为分支的边）
  report_state?: string;      // none / unread / read / changed；空 = 不是带回报义务的子会话
  report_status?: string;     // 回报第二行 `状态：` 的原文：完成 / 未完成 / 等拍板 / 未完成（兜底）
  report_path?: string;
  // —— 生命周期判定。后端 `attach_verdicts` 读 sweep 的 ledger 给，前端只排版。远端行没有。
  verdict?: string;           // 最新判定：完成 / 未完成 / 等拍板 / 判定失败；空 = 没判过
  verdict_reason?: string;
  verdict_pending?: string;   // 等拍板时要拍的事与选项、未完成时还差什么
  verdict_upto?: number;      // 判定覆盖到的最后一条消息（epoch 秒，同 mtime）
  verdict_mem_n?: number;     // 这次判定写进记忆的条数
  pending_tool?: { name?: string; brief?: string };  // 没回结果的最后一个工具，只进「等你」tooltip
  cli_waiting_for?: string;   // CLI 注册表的 waitingFor（permission prompt / input needed …）
  wake_next_ts?: number;      // /loop 下次触发（epoch 秒）；0 / 缺省 = 没有在等的定时（0.11.22）
  wake_every?: string;        // 循环任务、又不知道下次时刻时：CLI 的 humanSchedule 原文
  bg_cmds?: number;           // 说完一轮后还在跑的后台命令条数；0 / 缺省 = 没有（0.11.23）
  bg_since?: number;          // 其中最早一条的启动时刻（epoch 秒）
  // —— 归属。后端 `derive_work` 派生，前端只排版；远端行没有（不在 scrub() 白名单）。
  work_item?: string;         // 归属：`plan NNN` / `编排会话`；空 = 散会话
  also_on?: string;           // 兼做：编排会话链上的会话声明了或被认领进的plan（`plan NNN`），只挂标记
  /** 搜索靠你说过的话命中时那句话：text 是命中词前后各约40字，ts 是那条消息的时刻（epoch 秒）。
   * 只在搜索帧里有，按标题、目录命中的行没有；远端行没有（不在 scrub() 白名单，索引只在本机）。 */
  said_hit?: { ts: number; text: string } | null;
}

// 等授权信号链的体检结果（Python `--json-full` 的 wiring.perm）。
// 没有它的话，「hook 没接线」和「此刻没人在等授权」在界面上完全一样 —— 这正是
// 卡在权限 prompt 的会话一直显示成绿色 RUN 的原因。
interface PermWiring {
  // pending = 注册是刚写上的、还没轮到它跑；dormant = 它曾经通过、只是这阵子没人用。
  // **这两档都不进横幅**（一个清不掉的警告比没有警告更糟，人会学会无视它），
  // 但行级的 ? 照挂 —— 拿不到判据这件事是真的。
  //
  // ⚠️ 下面这个联合是 Python 侧 `session_state.WIRING_TIERS` 的**手抄第二副本**，
  // 编译器不会替你对账 —— pytest 侧有一条闸按那个元组核它（闸架在被抄的那一侧，
  // 因为加档位的人动的是 Python）。加档位时两边一起改，否则 webview 收到一个
  // 不认识的 status 会悄悄不渲染。
  projects: Record<string, {
    status: "ok" | "pending" | "dormant" | "silent" | "unwired";
    registered: boolean; alive_ts: number | null;
    // 这个项目现在有没有可能被误读的行（有 RUN/STALLED 或活着的会话）。判据在 Python 侧
    // （`session_state.at_risk_cwds_of`），前端别自己再推一遍。
    at_risk?: boolean;
    // 注册指向的脚本文件已经不在磁盘上 = 陈旧路径（扩展升级换目录名的典型症状）。
    // 它把 silent 的两种成因分开：路径失效（能修）vs python 起不来（得去那台机器上看）。
    registered_stale?: boolean;
    // **未裁剪**的心跳时刻（`alive_ts` 过期就变 null，它不会）。给排错的人回答
    // 「多久以前跑过」—— 只说 dormant 而不说 68 小时还是 6 个月等于没说。
    last_alive_ts?: number | null;
  }>;
  // dormant 是可选的：旧 Python 副本不吐这个键（设成必填会打挂回落路径与测试夹具）。
  summary: { ok: number; pending: number; silent: number; unwired: number; dormant?: number };
  // 报警口径：**只统计 at-risk 项目**。旧 Python 副本没有这块 → undefined → 回落 summary。
  // `dormant` 在这里恒为 0（它的判据自带「那儿没人」，不可能同时是 at-risk）。
  active?: { total: number; ok: number; pending: number; silent: number; unwired: number;
             dormant?: number };
}

// 分组实体（Python --list-groups / --json-full 给）。count 含空组（=0），
// 空组不会出现在 sessions 里，只能从这里拿到。
interface Group {
  id: string;
  name: string;
  count: number;
}

interface Usage {
  // 0.36.0 起两者都可以是 null：没有账单插件、也没设 cutletBro.budgetUsd 时不设预算，预算条只显示花费、不画占比
  budget_usd: number | null;
  budget_source?: "override" | "billing" | "fallback";
  week_cost_usd: number;
  week_pct: number | null;
  week_requests: number | null;
  today_usd: number | null;
  // 估算态（没有可用的账单来源，或账单来源这次没给出数）：金额是本地 transcript 估的，必须标明
  estimated?: boolean;
  est_tokens?: number;
  est_list_usd?: number;      // 未打折的完整目录价，排查用
  est_cw1h_usd?: number;      // 其中网关不计费的 1 小时缓存写入（0.31.0 起；老快照没有这个字段）
  est_cost_by_model?: Record<string, ModelCost>;  // 按模型拆的读数，加起来是 week_cost_usd（0.63.2 起；只在估算态有）
  cost_k?: number;            // 校准系数
  cost_k_measured?: string | null;   // K 的测量日期。没有账单插件时 K=1.0、没有标定日期，为 null（0.36.0）
  price_table_updated?: string;  // 价格表更新日期（硬编码的价必然过期，挂出来让人看见）
  est_reason?: string;        // 为什么落到估算：no-provider（没有可用的账单来源）/ provider-failed（在但取数失败）
                              // / provider-no-data（取数成功但账单里还没有这个周期的用量；只可能发生在账单来源在的机器上）。
                              // 全部取值在 Python 侧 system_metrics.py 的 `_EST_REASONS` 一处登记，文案表见 EST_WHY。
                              // 0.36.0 之前叫 no-外部账单插件 / 外部账单插件-failed / 外部账单插件-no-data，远端可能还跑旧脚本，
                              // 扩展认旧名一个版本（EST_REASON_LEGACY）
  est_text?: { zh?: string; en?: string };  // 账单插件给的这一种成因的说明（0.36.0）。有就用它，没有用扩展内置的通用说法
  week_start?: string;        // 本周窗口起点（按下面那个时区算的）
  week_tz?: string;           // 【实际生效】的周界时区名——拿本估算跟账单对账时必须先核这个
  pool?: string;              // 计费池（AWS 区名）。周预算按区各自分池，估算只算属于本池的那些记录
  pool_since_fmt?: string;    // 本池从什么时候起计。bootstrap（「此前历史都算这个池」只是假设）时为空 →
                              // 渲染端整行不显示，别给一个说不清来源的数字背书
  week_by_tool?: Record<string, number>;  // 本周花费按工具拆：local-claude=Local（本机）/ ona-claude / ona-codex=Ona
  today_by_tool?: Record<string, number>; // 今日花费按工具拆（0.11.12）。旧 Python 副本 / 旧缓存没有这个键 → 小字里不带括号
  stale?: boolean;            // 这次取数失败，复用的是【上一次成功】的真账单快照（不是估算）
}

interface Wsl {
  mem_used_gb: number;
  mem_total_gb: number;
  mem_avail_gb: number;          // 还能再吃（宿主可用，动态分母口径）
  mem_ceil_gb?: number;          // 真天花板 = min(WSL上限, 已用+宿主可用)
  mem_pct: number;               // 已用/天花板（动态分母）
  cpu_pct: number | null;        // 全机 CPU%（同任务管理器/每会话口径）
  disk_used_gb?: number;
  disk_total_gb?: number;        // vhdx 上限（虚，1T）
  disk_ceil_gb?: number;         // 真天花板 = min(vhdx上限, 已用+宿主盘free)
  disk_pct?: number;             // 已用/天花板（动态分母）
  host?: boolean;                // 宿主数据是否取到
  ncpu: number;
}

/** 本 Ona 环境的寿命（`system_metrics.ona_env_lifetime()`），时刻是 epoch 秒。
 *  在 Ona 里却取不到时只有 `error`（成因集合是那边的 `ENV_LIFE_ERRORS`），扩展说出原因。 */
type EnvLifetime = {
  env_id: string;
  created_at: number | null;
  lockdown_at: number;          // 平台锁定时刻，保留给悬停提示
  expires_at?: number | null;    // 公司政策与平台锁定的较早者；兼容旧Python副本
  seconds_left: number;          // Python取数那一刻现算，过了到期时刻为负
  pct_used: number | null;       // 已用掉的寿命占比（0–100+），没有 created_at 时为 null
} | { error: string };

/** 本人 Ona PAT（`ONA_USER_PAT`）的到期时刻（`system_metrics.ona_pat_expiry()`，0.59.1），epoch 秒。
 *  没配 PAT、看不出到期日时 Python 给 null。令牌本身不经过这里。 */
type PatExpiry = {
  exp_at: number;
  seconds_left: number;          // Python 取数那一刻现算，过期为负
  console_url: string | null;    // 续 PAT 的网页（Ona 账户设置的 Personal access tokens 页），拼不出为 null
};

interface EngineWeekUsage {
  week_start: string;
  week_start_ts: number;
  week_tz: string;
  "claude-code": {
    input_tokens: number | null; cached_input_tokens: number | null;
    cache_write_input_tokens: number | null; output_tokens: number | null;
    tokens: number | null; cost_usd: number | null;
  };
  codex: {
    input_tokens: number; cached_input_tokens: number; output_tokens: number;
    tokens: number; cost_usd: number | null; lines: number;
    excluded_running_lines: number; missing_lines: number; unknown_models: string[];
  };
}

/** 「环境」一行的一格。数照环境文件最后一行原样给，`stale` 由 Python
 * 按「超过它自己 `every` 的3倍没更新」算好；没有快照时 `ts` 为 null、`stale` 为真。
 * 0.59.4起live_claude/live_codex是running_lines的显示读数，缺字段为null；原快照live_*仍仅供派线闸。
 * `caps`、`codex`、`stop_eta`、`lockdown_at`、`mem_pct` 是 0.59.0 加的；
 * `pool`、`budget_usd`、`by_pool` 是按计费池合计带的：`pool` 是这台快照写的池（老版本没写为 null），
 * `by_pool` 是这台本周在各池算进去的钱，空对象 = 一分都没进合计（上周的快照、账单口径）。旧 Python 副本没有，undefined 同没写。 */
export interface EnvCell {
  env: string; self: boolean; ts: number | null; every: number; stale: boolean;
  cpu_pct: number | null; live_claude: number | null; live_codex: number | null;
  week_cost_usd: number | null; estimated: boolean;
  mem_pct?: number | null; caps?: { MAX_LIVE?: number; MAX_TOTAL?: number; CODEX_MAX_LIVE?: number };
  codex?: boolean | null; stop_eta?: number | null; lockdown_at?: number | null;
  created_at?: number | null; expires_at?: number | null;  // Python按本机同一政策计算；旧快照无创建时间
  pool?: string | null; budget_usd?: number | null; by_pool?: Record<string, number>;
  run?: { account?: string | null; region?: string | null; runner?: string | null; why?: Record<string, string> };
  route?: { pool_id?: string | null; peer?: string | null; alive?: boolean } | null;
  unattributed?: { cost_usd: number; why?: string | string[] } | null;
  /** 这台账号池里台账没登记的会话那份。 */
  unregistered?: { cost_usd: number; why?: string | string[] } | null;
  models?: Record<string, ModelCost> | null;   // 快照里按模型拆的本周读数（0.63.2 起，老快照为 null）
}
/** 按模型拆的一行（`system_metrics._cost_by_model`）：键是价目表那一行（`claude-opus-5-5`）。`cost_usd` 与总读数同口径
 *  （网关口径目录价 × K），各行加起来正好是总读数；`pct` 是整数、加起来是 100；token 五类：输入、输出、5 分钟与 1 小时档
 *  缓存写入、缓存读取。 */
export interface ModelCost { cost_usd: number; pct?: number; i?: number; o?: number; cw5m?: number; cw1h?: number; cr?: number }
/** 一个计费池本周的合计（`remote_source.pool_totals` 的 `pools[池]`）。 */
export interface PoolSum {
  cost_usd: number; budget_usd: number | null; pct: number | null; unknown_usd?: number; peer_usd?: number;
  envs: Record<string, number>;
  exit_env?: string | null;
  stale?: { env: string; ts: number | null }[];
  cost_known?: boolean; retired_at?: number | null; registered_only?: boolean; label?: string | null; order?: number; status?: string;
  from?: number | null; until?: number | null; shared?: boolean; scope?: string; since?: number;
  who?: { kind: string; sessions_1h: number | null; overflow_rank: number | null };
  day_usd?: number | null; rate_usd_day?: number | null; exhaust_at?: number | null;
  forecast?: "enough" | "starting" | "runs_out" | "insufficient";
}
export interface BillingView {
  registry_error?: string; week_start?: number; at?: number;
  runway?: { order: string[]; exhaust_at: number | null; basis: "rate" | "insufficient"; skipped: { pool_id: string; why: string }[] };
  pools?: Record<string, PoolSum>;
  unattributed?: { cost_usd: number; envs: Record<string, number>; why: string[] };
  /** 账号池里台账没登记的会话。 */
  unregistered?: { cost_usd: number; envs: Record<string, number>; why: string[] };
  missing?: { env: string; why: string; ts: number | null }[];
  /** 本机分池的原因（`system_metrics.week_pace` 从 `route_why` 拆出：relay日志读不了、宿主仓库解析器旧等），写进每条池的悬停。 */
  why?: string[];
  error?: string;
}
/** `--json-full` 的 `envs`：没配 CC_AUTO_HANDOFF_PEERS / CC_AUTO_HANDOFF_ACCEPT_PEERS 为 null（不画这一行，顶栏照旧）。
 * `week` 是 `system_metrics.week_pace` 的返回：`week_cost_usd` 是本机所在池的合计（已含同池的 `peer_cost_usd`），
 * `pools` 是各池合计、`pool` 是本机池，`peer_why` 是没加进去的原因。 */
export interface EnvBoard {
  me: string;
  cells: EnvCell[];
  week: { week_cost_usd?: number | null; week_pct?: number | null; peer_cost_usd?: number; peer_why?: string;
          pool?: string | null; pools?: Record<string, PoolSum>; budget_usd?: number | null; budget_source?: string | null; billing?: BillingView };
}

/** 本机显示计数，Python与环境快照的running_lines同形；null表示采集失败。 */
export type RunningLines = { claude: number | null; codex: number | null };

interface Board {
  usage: Usage | null;
  envs?: EnvBoard | null;    // 旧 Python 副本没这块 → undefined，同 null
  running_lines?: RunningLines | null;
  weekly_engine_usage?: EngineWeekUsage; // 独立比较口径，不进入usage预算字段或远端scrub。
  wsl: Wsl | null;
  env_lifetime?: EnvLifetime | null;  // 不在 Ona 里为 null；旧 Python 副本没这块 → undefined。两者都不画
  pat_expiry?: PatExpiry | null;      // 没配 PAT 为 null；旧 Python 副本没这块 → undefined。两者都不提醒
  sessions: Session[];
  groups?: Group[];          // 组清单（按显示顺序）。旧 Python 副本没这块 → undefined，退化成按名字排
  orderedByUser?: boolean;   // 用户拖过顺序 → 不再把有待办的组自动置顶
  wiring?: { perm?: PermWiring };  // 接线体检。旧 Python 副本没这块 → undefined，
                                   // 此时【不报警】：区分不出「接线好」与「后端太老不会答」，
                                   // 而对后者报警是纯噪音（它本来就没有这个能力）
  work?: Work;               // 归属（0.12.0）。旧 Python 副本没这块 → undefined：不挂标记、不报「没找到工作根」
  /** 待你看的交付物：宿主仓库插件 `deliveries_board` 补的顶层键，带本机路径。null / 缺 = 未配置，不画。
   * 只读本机这一帧的；对端帧也带这一键，远端帧只经 acceptRemoteBoard 取会话行，不进这里。 */
  deliveries?: DeliveryBlock | null;
  /** 这一帧是不是搜索结果（0.18.0）：取数开始时的查询，帧落地时由 fetchBoard 写上，不是 Python 给的。
   *  归组按钮、宿主拒不拒归组、boardData 的 `full` 读它，不读全局 searchQuery：清空搜索后到新一帧取回之前，
   *  lastBoard 还是只含命中行的快照，远端节奏和清未读会拿 searchQuery=null 把它重画一遍。 */
  __query?: string;
  /** 占位帧的标记（0.70.2）：窗口里还没取到过任何一帧时 `lastBoard` 是个空占位，面板不能把它画成「没有会话」。
   *  `loading` 是第一次取数在途，`failed` 是第一次取数超时或报错（自动重试中）；真取回的帧没有这个字段。 */
  __load?: "loading" | "failed";
  /** `--json-full` 的 meta 里鸡排哥读的一项：你说过的话的索引（0.25.0）。搜索帧里是 `{complete, files}`，
   *  不是搜索帧为 null；旧 Python 副本没有这一项 → undefined，当建好了处理。 */
  meta?: { said?: { complete: boolean; files: number } | null;
          /** 适配配置读不了的原因（带路径，0.36.0）；没有配置或配置正常为 ""，旧 Python 副本没有这一项 → undefined */
          config_error?: string };
}

/** 归属摘要（Python `--json-full` 的 work 块，`session_state.derive_work`）。`root` 为空 = 没找到工作根，
 *  和「找到了、没有归属」（`items` 为空）分开。 */
export interface WorkItem {
  id: string;                // `plan NNN` / `编排会话`
  title: string;             // plan文件的H1（编排会话为空，前端按语言显示）
  members: string[];         // 按开场时刻
  current: string;           // 当前这一棒
  under_orch: boolean;       // 块摆在编排会话里面（4b2车道图用）
  takeovers: string[][];     // 接手边 [从, 到]
  /** 0.52.0：plan按线投票归到的事务组slug，没有或并列为空串；`group_votes` 是 `{slug: 线数}`。后端写，旧脚本没有这两项：缺省当空，plan挂总台直管 */
  group?: string;
  group_votes?: Record<string, number>;
}
/** 前任编排会话在任的那一段：`until` 是卸任时刻（epoch 秒，同 first_user_ts）。 */
export interface OrchFormer { chain: string[]; until: number; }
/** 巡检摘要里的一条线（`session_board.orch_digest`）。看板只读段头要的几项，其余给 `/orchestrate`。 */
export interface OrchLine {
  kind: "line" | "plan";
  head: string;
  last: string;
  title: string;
  work: string;
  report: string;
  report_status: string;
  placement?: Placement;     // 本机spawn状态记录的放置；没有字段的旧线保持原显示
  blocker: string;
  state: string;             // closed / running / dispatch_blocked / env_stop / spinning / decide / waiting / unfinished / no_report / dropped / done
  rounds?: number;           // 0.33.0：主干上为没做完续过几次，到3时spawn-session不再续
  // 0.34.0起 `--orch-digest`/`--orch-wait` 的摘要另有 prs、events、route、spin，看板刷新不算、扩展不读
  asked?: boolean;           // 0.26.0：有拍板清单时才有。任一成员在清单里（某件的 sids 或 seen）
  members?: string[];        // 这条线的会话（线头、接力与线里派出的）。0.41.0起看板按它把线挪进事务组小段
  group?: string;            // 0.40.0：事务组slug，直管为空串；plan块不进组
  tab?: boolean;            // 摘要已有字段；只决定本帧显示在哪棵树，不改归组
}
/** 事务组：组 = 工作数据目录 `handoffs/groups/<slug>.md`，判法只在 session_board._digest_groups。
 * `lines`计入组内全部线；
 * `decide`（0.41.0）本组的等你拍板，同 counts.decide 只数本组，0.40.0的脚本没有这一项 → 退回 asks */
export interface OrchGroup {
  slug: string; name: string; status: string;
  lines: number; asks: number; decide?: number; bad: string[];
  pending?: number; fresh?: number;   // 0.47.0：有待决文件时才有。本组在待决文件里的件数、本组新冒出来还没进文件的等拍板（decide = 两者之和）
}
/** 等待式巡检（0.17.0）：现任最后一棒有没有活着的等待（心跳）、开关开没开、上次检查的时刻。判法只在宿主仓库巡检插件 orch_patrol.patrol_state（0.37.0起；没有这个插件时摘要里没有 patrol，段头不画开关） */
export interface OrchPatrol { waiting: boolean; on: boolean; last_check: number; }
/** 游离会话：没了结、判定没做完或等拍板、不在任何线上。判法只在 session_board.stray_sessions */
export interface OrchStray { sid: string; title: string; verdict: string; reason: string; pending: string; judged_at: number; tab: boolean; work: string; source?: string; last?: number; asked?: boolean; }
/** 拍板清单里的一件：编排会话每轮整份写进 `<根>/handoffs/orch-asks.json`，格式只在 session_board.orch_asks_check */
export interface OrchAsk { id: string; title: string; ask: string; options: string[]; recommend: string; sids: string[]; pr: number | null;
  group?: string;            // 0.40.0：这件归哪个事务组（slug），直管的没有这一项
  // 0.47.0：取自待决文件时另有这几项。line 是这一件标题在文件里的行号（从1起），since 是挂上的时刻（epoch 秒，不知道为 null）
  line?: number; since?: number | null; why?: string; reply?: string; }
/** 待决文件：`<根>/handoffs/` 下的 Markdown，编排会话把要你定的事写进去，解析与校验只在
 * session_board.orch_pending_parse。摘要里只有这个文件在时才有这一块；errors 是前5条错，config_error 是 orch-brief.json 写坏的原因 */
export interface OrchPendingDoc { path: string; mtime: number; errors: string[]; n_errors: number; n_warnings: number; config_error: string; }
export interface OrchDigest {
  placements?: Record<string, Placement>;  // 按实际会话行ID索引，独立于plan汇总的head/last
  orch?: string;               // 编排会话现在这一棒
  /** counts.decide：没有清单（asks 为 null / 旧脚本没有）时是等拍板的线与游离会话数；有清单时是清单件数 + 没进清单的等拍板（0.26.0） */
  lines: OrchLine[]; counts: { lines: number; open: number; decide: number; asks?: number | null; strays?: number;
    pending?: number; fresh?: number };   // 0.47.0：有待决文件时才有：文件里的件数、新冒出来还没进文件的等拍板（decide = 两者之和）
  strays?: OrchStray[];        // 0.19.0。等拍板的计进 counts.decide，点「等你拍板」时一起列
  asks?: { at: number; orch: string; asks: OrchAsk[]; seen: string[]; pending?: boolean } | null;   // 0.26.0。没有清单为 null；0.47.0起取自待决文件时 pending 为真
  pending?: OrchPendingDoc;    // 0.47.0。没有待决文件时没有这一项，一切照旧
  patrol?: OrchPatrol;         // 0.17.0。没有（旧脚本）→ 段头不画开关
  groups?: OrchGroup[];        // 0.40.0。没有组文件是空表，旧脚本没有这一项：两种都不分小段
}
export interface Work {
  root: string; items: WorkItem[]; orch_chain: string[];
  orch_former?: OrchFormer[];  // 0.15.0。老 Python 副本没有 → 当没有前任
  orch_digest?: OrchDigest;    // 0.15.0。没有 → 段头不写计数
}
/** 编排会话的规范写法（同 session_state.WORK_ORCH、spawn-session 的 ORCH）。0.16.0 前叫「编排会话」：老值由后端读时规范掉，前端不认 */
export const WORK_ORCH = "编排会话";

// —— i18n：跟随 VSCode 显示语言（vscode.env.language，中文界面为 "zh-cn"）——
// 与 Python 侧 session_state.py 的 _STR 对齐；扩展自己渲染故各持一份。state 值是常量
// （来自 --json-full），扩展按它查本地译文，不依赖 Python 端语言。
type Lang = "zh" | "en";
function lang(): Lang {
  // 优先看配置 cutletBro.locale（auto/zh/en）；auto 时才跟随 VSCode 界面语言。
  // 界面英文但想要中文看板的场景，设成 zh 即可，不受界面语言摆布。
  const loc = vscode.workspace.getConfiguration("cutletBro").get<string>("locale");
  if (loc === "zh" || loc === "en") return loc;
  return (vscode.env.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
}
const STR: Record<Lang, Record<string, string>> = {
  zh: {
    "state.TAKEOVER": "接管", "state.PENDING": "待答", "state.RUN": "运行",
    "state.STALLED": "卡住?", "state.UNKNOWN": "未知",
    "state.AWAIT_PERM": "等授权", "state.DONE": "已结束", "state.INTERRUPTED": "已中断",
    "state.THINKING_STALL": "无响应",
    "act.archiveUnavailable": "未删除：只能删除本机的Claude Code会话，所选会话不符合或已变化。请刷新后重试。",
    "act.deleteShort": "删除", "act.deleteNoRowShort": "找不到对应的本机会话",
    "act.deleteNoRow": "未删除：无法确认这一行对应的本机会话。请刷新后重试。",
    "act.deleteOnlyCC": "仅能删除本机的Claude Code会话",
    "act.deleteUnsupported": "此版本的看板不能删除{h}会话，只能删除本机的Claude Code会话。",
    "act.liveNoDeleteWhy": "会话仍在运行，不能删除。关闭它的标签页或终端后再删除。",
    "act.recheckStale": "未新建会话：请求{k}已无需核对。请重新打开「新会话」查看当前状态。",
    "op.create_interactive": "新建", "op.open_existing": "打开", "op.interrupt": "停止", "op.archive": "删除",
    "avail.unsupported": "此版本的看板不能{a}{h}会话",
    "avail.unsupportedWhy": "此版本的看板不能{a}{h}会话：{r}",
    "avail.noEnv": "暂不能{a}{h}会话：尚未获得运行环境信息",
    "avail.noJournal": "暂不能{a}{h}会话：看板不记录此操作的结果",
    "avail.unknown": "暂不能{a}{h}会话：{r}",
    "avail.legacy": "打开{h}自带的新会话入口；看板不确认会话是否创建成功",
    "avail.reconcile": "不新建会话，只核对结果未确认的请求{k}",
    "act.newSession": "新会话", "act.newSessionTip": "新建会话（当前工作区）",
    "search.placeholder": "搜全部历史（项目 / 标题 / 你说过的话）…", "search.searching": "搜索中…",
    "filter.label": "会话筛选", "filter.running": "在跑", "filter.stuck": "卡住了？",
    "filter.empty.running": "暂无运行中的会话", "filter.empty.stuck": "暂无疑似卡住或无响应的会话",
    "filter.result": "筛选结果：{n}个会话",
    "presence.title": "需要你在场", "presence.empty": "暂无需要你在场的会话",
    "search.building": "你说过的话还在建索引",
    "search.buildingTip": "第一次建要十几秒到两分钟，建好之前老会话里的原话可能搜不到；建好后重搜一次",
    "said.line": "你说过（{w}）：{t}",
    "said.tip": "你在这个会话里说过这句（{w}）。打开会话不会跳到这条消息（Claude Code 没有这个入口），要自己往回翻",
    "search.filtered": "本页筛出{n}行 · 回车搜全部历史",
    "search.results": "{n} 结果", "search.rerun": "重搜", "search.clear": "清除",
    "board.loading": "正在加载会话…",
    "board.loadingHint": "若长时间停在这里：webview 脚本没跑起来（开发者工具 Console 看报错），或 session_board.py 取数失败。",
    "cleanup.tip": "批量归档：把【很久没动的会话】移到 .trash（可恢复）· 已了结的（点过 ✓、已交接给下一个会话、派出的分支回报已读，或停下后判定做完了）走 {d} 天线，只是「冷」的走更保守的 90 天线，弹窗里分两栏可分别选",
    "cleanup.scanning": "扫描可归档会话…", "cleanup.none": "没有可归档的会话（无超 {d} 天的已结束会话）",
    "cleanup.confirm": "将归档 {n} 个已结束会话（超 {d} 天，移到 .trash 可恢复）：\n{list}",
    "cleanup.yes": "归档 {n} 个", "cleanup.done": "已归档 {n} 个会话（在 ~/.claude/projects/.trash/，可手动恢复）",
    "cleanup.fail": "归档失败：{e}",
    "autoArchive.done": "已把{n}个无头会话移进回收站（claude -p或SDK开的，超过{d}天没动）",
    "autoArchive.undo": "撤销", "autoArchive.settings": "设置",
    "autoArchive.restored": "已移回{n}个会话，以后不再自动归档它们",
    "autoArchive.restoredSkip": "已移回{n}个；{k}个原处已有同名记录，没有覆盖，以后也不再自动归档",
    "autoArchive.restoreFail": "撤销失败：{e}",
    "update.done": "鸡排哥已升级到{v}，Reload Window生效", "update.reload": "Reload Window",
    "update.channel": "Cutlet Bro · 自动升级",
    "grp.pick": "把会话归入哪个分组？", "grp.new": "＋ 新建组…", "grp.none": "移出分组",
    "grp.noneDesc": "回到「未分组」", "grp.newPrompt": "新组名",
    "grp.pickUngrouped": "这个会话还没归组 —— worktree / 无头是派生的虚拟组，不是分组，没法「移出」",
    "grp.cur": "当前", "grp.count": "{n} 个会话",
    "grp.rename": "改组名", "grp.renamePrompt": "新的组名（组内会话不动）",
    "grp.renameOk": "已改名为「{t}」", "grp.delete": "删除分组",
    "grp.deleteConfirm": "删除分组「{t}」？", "grp.deleteDetail": "只删分组，组内 {n} 个会话不受影响（回到「未分组」）。",
    "grp.deleteYes": "删除分组", "grp.deleteOk": "已删除分组「{t}」",
    "grp.fail": "分组操作失败：{e}",
    "grp.drag": "拖动这里给分组排序", "grp.reorderFail": "排序保存失败：{e}",
    "title.inherited": "名字延续自 /clear 之前的会话（在这行改名即覆盖）",
    "chain.link": "接力链第{pos}棒（共{n}棒）",
    "lane.fold": "收起{n}",
    "lane.foldTip": "把这几个已了结的会话收回去",
    "lane.run": "{n}棒已了结 · {a} → {b}",
    "lane.runTip": "接力的{n}棒都已了结（点过✓、已交接或判定做完了），中间没派出线也没分叉。点它展开",
    "lane.lines": "{n}条线已了结 · {m}个会话",
    "lane.rest": "其余{n}个会话已了结",
    "lane.restPlans": "其余{n}个会话、{m}个plan已了结",
    "lane.restPlansOnly": "其余{m}个plan已了结",
    "lane.restTip": "这一块里已了结、也没有事要你看的会话收在这一行。点它展开完整的图",
    "lane.line1": "1条线已了结 · {m}个会话",
    "lane.linesTip": "从这里派出的{n}条线都已了结（回报读过、点过✓、已交接或判定做完了）。点它展开",
    "lane.line": "整条线已了结 · {n}个会话 · {a} → {b}",
    "lane.lineOne": "整条线已了结 · {n}个会话 · {a}",
    "lane.lineTip": "这条线上的{n}个会话（接力下去的和派出去的）都已了结，从这里接手出去的线另算。点它展开",
    "lane.open": "{n}个没了结",
    "lane.solo": "单独的会话",
    "lane.soloTip": "不在任何plan或接力树里的会话，按开始时间排、新开的在上；点了、开关标签页都不挪位置。点它收起或展开",
    "lane.closed": "已了结",
    "lane.nowTip": "当前这一棒：{t}。点它打开",
    "lane.projTip": "plan：{t}\n{n}个会话，{k}个没了结",
    "lane.projAttachTip": "另挂着{n}个从这里派出的其他plan会话，{k}个没了结",
    "lane.projOpen": "点这一行就地展开它的会话",
    "lane.projClose": "点这一行收起",
    "lane.takeoverTip": "接手：接在「{t}」后面（那条线停了之后才开始，归同一个plan）",
    "lane.orchPin": "编排会话钉在最上面",
    "lane.orchMeta": "{n}条线 · {k}条没了结",
    "lane.dispatchBlocked": "派单没成{n}",
    "lane.redispatch": "派单没成（没开工）；建议：核前提后重派",
    "lane.grpTip": "事务组「{g}」",
    "lane.grpDecideTip": "本组待你决定{n}条：本组拍板清单里的件，加上本组等拍板、还没进清单的线。点开只列本组的",
    "lane.grpDecideTipPending": "本组待你决定{n}条：待决文件里本组的{a}件{f}。点开只列本组的",
    "lane.grpBad": "组配置有问题：{b}。组里的线照常显示在这一组里",
    "lane.desk": "总台",
    "lane.sentBy": "派出者：{t}",
    "lane.relayFrom": "接力自：{t}",
    "lane.rollup": "按本节点实际显示的会话去重，含收起成员；向上按引擎汇总，金额不跨引擎相加。",
    "lane.segOpen": "{k}条没了结",
    "lane.segRun": "{r}条在跑",
    "lane.nodeOpen": "{k}未结",
    "lane.nodeRun": "{r}在跑",
    "lane.restOpen": "收起其余{n}个已了结的会话",
    "lane.restOpenTip": "把刚才展开的已了结会话收回这一行",
    "lane.segTip": "点这一行收起或展开（Enter / 空格同样）",
    "lane.direct": "总台直管",
    "lane.directTip": "没归事务组的线和plan，编排会话自己管",
    "lane.directDecideTip": "总台直管的待你决定{n}条：拍板清单里没归组的件，加上直管等拍板、还没进清单的线与游离会话。点开只列这些",
    "lane.directDecideTipPending": "总台直管的待你决定{n}条：待决文件里没归组的{a}件{f}。点开只列这些",
    "lane.planHome": "按{n}条线写的事务组归入「{g}」{o}",
    "lane.planHomeOther": "，另有{m}条写了别的组",
    "lane.planTie": "线上写的事务组并列（{v}），没法归组，挂在总台直管",
    "lane.planBad": "线上写的事务组「{g}」没有组文件，挂在总台直管",
    "lane.wait": "等外部{n}条",
    "lane.waitTip": "回报写着「等外部」的线：在等别人回信、CI这类，眼下谁都不用动。点它展开或收起",
    "lane.decide": "待你决定{n}条",
    "lane.decideTip": "这几条线（和没有线管着的会话）停下等你定：点开选一条，线打开它的回报，会话打开会话",
    "lane.decideTipAsks": "编排会话整理的拍板清单{a}件（{w}写），加上之后新冒出来、还没进清单的等拍板{n}个。点开先列清单里的事，选一件打开编排会话回答；再列新冒出来的线与会话",
    "lane.decidePick": "选一条线打开它的回报，或选一个会话打开它",
    "lane.decidePickAsks": "清单里的事打开编排会话回答；新冒出来的线打开回报，会话打开会话",
    "lane.askDesc": "清单 · {n}个会话", "lane.askDescPr": "清单 · PR #{p}", "lane.askRecommend": "推荐：{r}",
    "lane.decideTipPending": "待决文件里{a}件（{w}改过）{f}。点开先列待决文件里的事：选一件在编辑器里定位到它，行尾按钮打开编排会话回答；再列新冒出来的线与会话",
    "lane.fresh": "另有{b}条等拍板的线或会话尚未进入待决文件，由编排会话先处理，不计入待决件数",
    "lane.decidePickPending": "待决文件里的事：选一件在编辑器里定位到它，行尾按钮打开编排会话回答；新冒出来的线打开回报，会话打开会话",
    "lane.pendOpenAll": "打开待你决定全文",
    "lane.pendAge": "挂了{d}天", "lane.pendSess": "{n}个会话", "lane.pendPr": "PR #{p}",
    "lane.pendAnswer": "打开编排会话回答这一件",
    "lane.pendBad": "待决文件校验报错{n}条，第一条：{e}。点它打开待决文件",
    "lane.pendMissing": "待决文件不在了",
    "todo.empty": "此刻没有要你接手的会话",
    "todo.badge": "{n}个会话要你接手",
    "todo.chip": "待接手{n}",
    "todo.chipTip": "{n}个会话待你接手：{parts}\n仅列由你接手的会话；派出的线通过回报交回。点击查看名单，选择会话后在看板定位；行尾按钮打开会话",
    "todo.pick": "选一个会话，在看板里定位到它所在的块；行尾按钮打开会话",
    "todo.open": "打开会话",
    "todo.ask": "提问框开着",
    "todo.unread": "跑完未读",
    "todo.gone": "它已经不在待接手里了",
    "dv.chip": "待看{n}",
    "dv.chipTip": "{n}件交付物已送到你的本机，尚未查看",
    "dv.chipTipEnded": "；另有{m}件来自已结束的线，不计入",
    "dv.warnTip": "交付台账有{n}条问题，第一条：{w}",
    "dv.warnMany": "交付台账有{n}条问题，第一条：{w}",
    "dv.title": "待你看的交付物",
    "dv.count": "待看{n}件",
    "dv.empty": "暂无待看",
    "dv.collapse": "收起",
    "dv.partial": "看板按条数上限或时间窗截取了会话。来源会话不在看板上的，按最近一份正式简报{at}认出已结束的线不计入待看，其余照计；是否回过话未知。",
    "dv.indexAt": "（{at}）",
    "dv.grpDirect": "总台直管",
    "dv.grpOther": "不归总台的会话",
    "dv.grpAway": "来源会话不在看板上",
    "dv.grpAwayTip": "来源会话在别的环境里，或超出了看板的条数上限与时间窗。可从本机最近一份正式简报认出线标题；认出已结束的线不计入待看，其余照计。是否回过话未知。",
    "dv.grpUnknown": "来源不明",
    "dv.grpUnknownTip": "台账未记录来源会话（推送时未取得会话ID），仍计入待看",
    "dv.allSeen": "都看过了",
    "dv.allSeenTip": "把本组{n}件都记为看过",
    "dv.copy": "复制路径",
    "dv.copyTip": "把本机路径复制到剪贴板",
    "dv.seen": "看过了",
    "dv.void": "不用看",
    "dv.files": "{n}个文件",
    "dv.session": "会话{s}",
    "dv.decided": "总台已代定",
    "dv.decidedTip": "总台已按常设授权代为了结这条线，你可能尚未查看，仍计入待看",
    "dv.replied": "回过话",
    "dv.repliedTip": "交付之后你在这条线里发过消息；这不等于已查看，仍计入待看",
    "dv.version": "第{n}版",
    "dv.versionTip": "这份东西已送达{n}版（旧版可能在改了版本号的目录里），此处为最新一版，旧版不单独计数",
    "dv.filesToggle": "展开或收起文件列表",
    "dv.filesMore": "还有{n}个文件",
    "dv.tipTimes": "共送达{n}次，并成一行",
    "dv.older": "更早{n}件（超过7天）",
    "dv.olderTip": "超过7天的交付折叠在此，仍计入待看，不会自动移除",
    "dv.ended": "已结束的线{n}件（不计数）",
    "dv.endedTip": "来源线已了结，不计入待看；由总台代为了结的线不在此列，仍计入待看",
    "dv.tipPath": "路径：{p}",
    "dv.tipFiles": "文件：{f}",
    "dv.tipMore": "等{n}个",
    "dv.tipNote": "说明：{s}",
    "dv.tipSession": "来源会话：{s}",
    "dv.copied": "已复制路径：{p}",
    "dv.markSeen": "记为看过",
    "dv.markFail": "交付状态未能记录：{e}。请稍后重试",
    "dv.gone": "该交付物已不在待看列表中",
    "lane.ledgerTip": "台账：orch-inflight.md，各条线的推进方、上次进展和下一个节点都在里面。点它打开；按住Alt（macOS为Option）点开当前这一棒的交接文件 {f}",
    "lane.ledgerFallbackTip": "orch-inflight.md不存在，点击将退回打开当前这一棒的交接文件",
    "lane.patrolOff": "编排会话没在等：打开它敲一次 /orchestrate",
    "lane.patrolOn": "在等 · 上次查看{t}前 · 点一下暂停自动叫醒",
    "lane.patrolPaused": "已暂停：有事也不叫醒 · 点一下恢复",
    "lane.patrolFail": "没改成开关：{e}",
    "lane.graphTip": "在会话图里打开这棵树（编辑器标签页）",
    "lane.foldAllTip": "收起这一块里展开过的已了结",
    "graph.title": "会话图",
    "graph.fit": "适配宽度",
    "graph.fitTip": "按窗口宽度缩放，上下用滚轮",
    "graph.zin": "放大",
    "graph.zout": "缩小",
    "graph.all": "展开已了结的",
    "graph.allOff": "收起已了结的",
    "graph.allTip": "展开或收起所有「N棒已了结」「N条线已了结」",
    "graph.relay": "接力",
    "graph.branch": "派出去的线",
    "graph.takeover": "接手",
    "graph.hint": "拖动平移 · 滚轮上下 · Ctrl+滚轮缩放",
    "graph.empty": "还没有接力或派出过线的会话：会话图只画有边的树，单个会话只在看板上",
    "graph.closedTrees": "已了结的树",
    "graph.meta": "{n}个会话",
    "rep.none": "还没交回报",
    "rep.unread": "回报已交，派出它的会话还没读：{f}",
    "rep.read": "派出它的会话已读回报：{f}",
    "rep.changed": "派出它的会话读过之后回报又改了：{f}",
    "rep.status": "回报写的状态：{s}",
    "rep.open": "点它在编辑器里打开回报（不算已读）",
    "work.orch": "编排会话",
    "work.tip": "归属：{t}",
    "work.orchTip": "归属：编排会话（认领为编排会话的那条链，和它派出、没归到别的plan的会话）",
    "work.alsoTip": "兼做：{t}（编排会话链上的这一棒声明了它，归属仍是编排会话）",
    "work.claimHint": "右键「归入plan…」「设为编排会话」改归属",
    "work.noRoot": "没找到工作根，plan不显示",
    // {env} 是适配配置的 workRootEnv（带 $），宿主仓库填出来是 工作根环境变量。t() 只替换第一处，所以后半句写「这个变量」
    "work.noRootTip": "鸡排哥从交接文件的路径推工作根：交接文件在<根>/handoffs/下、且<根>/plans/存在；推不出再看{env}。没有工作根时交接与认领记在本机~/.config/session-board/workroot/，这里没退到那儿：这个变量设了却不是工作根，或者有交接文件落在别的handoffs/下，像是有工作根只是没推出来。",
    "claim.noScript": "工作区里找不到认领脚本（{script}），认领要靠它写记录",
    "claim.oldScript": "认领脚本{script}没有{args}子命令，多半是旧版：把它所在的仓库更新到最新再试",
    "claim.off": "适配配置里没有认领脚本（claim），这里不提供认领",
    "claim.cfgBroken": "适配配置读不了，认领拒绝执行：{e}",
    "claim.noRoot": "没找到工作根，认领记录没处写（看板顶上有提示）",
    "claim.noPlans": "{r}/plans/ 里没有plan文件",
    "claim.noPlansLocal": "没有工作根时plan写在本机 {r}/plans/ 里（文件名 NNN_<范围>_<描述>.md，第一行写 # 标题），现在一个都没有。设为编排会话不用plan",
    "cfg.broken": "适配配置读不了",
    "cfg.brokenDim": "认领停用，其余按默认值",
    "cfg.brokenTip": "鸡排哥读不了适配配置：\n{e}\n\n读不了时认领（设为编排会话、归入plan）停用、插件不加载，其余按默认值照常显示。改好文件，下一次刷新自动恢复。原文也记在「输出」面板的「{ch}」通道里。",
    "claim.pick": "把这个会话归入哪个plan",
    "claim.current": "当前",
    "claim.running": "正在认领…",
    "claim.failed": "认领没成：{e}",
    "rep.missing": "回报文件不在了",
    "verdict.tip": "判定：{v} · {r}",
    "verdict.tipBare": "判定：{v}",
    "verdict.pending": "待定：{p}",
    "open.headlessWarn": "这个会话正在后台无头运行。在面板里打开后若发消息，两个进程会同时写同一份对话记录，历史会分叉。建议等它跑完再接着聊。",
    "open.headlessGo": "仍要打开",
    "title.renameLost": "你改的名字「{t}」守不住了：替你写回 20 次，Claude Code 每次都把旧名盖回来。\n成因是 CLI 内存里那份 summary 还是旧的——在这一行再改一次名往往就立住了。",
    "act.done": "了结它 · 做完了、或不打算再继续。交接给下一个会话、之后没再干活的会话会自动了结，别的只有你点了才算。只打标签不删东西",
    "act.undone": "取消「已结束」标记（不影响会话本身）",
    "act.doneToast": "已了结「{t}」", "act.undo": "撤销",
    "act.doneCell": "你亲手标的「已结束」——点 ✓ 那一刻它是「{s}」。点错了再点一次 ✓ 即撤销·{d} 天后可被批量归档",
    "sel.btn": "已选 {n} 项",
    "sel.none": "Ctrl（Mac 上 Cmd）+ 点击选中会话，Shift + 点击选一段，再点这里批量处理", "sel.pick": "对已选的 {n} 个会话做什么？",
    "sel.done": "标记已结束", "sel.doneDesc": "可被批量归档；会清掉暂停标记",
    "sel.group": "加入分组", "sel.groupDesc": "把选中会话所在的整块一次归进同一个组",
    "sel.groupOk": "已归入「{t}」：选了{n}行，按整块共{m}个会话", "sel.groupCleared": "已移出分组：选了{n}行，按整块共{m}个会话",
    "sel.groupSkip": "，跳过{k}个编排会话段里的会话", "sel.groupNone": "选中的都在编排会话段里，不跟分组走",
    "sel.pickSearch": "{n} 个会话（搜索结果里不能归组：只含命中的行，算不全一整块）",
    "sel.clear": "取消全部选中", "sel.clearDesc": "清空已选的 {n} 项，会话本身不动",
    "sel.trash": "删除", "sel.trashDesc": "移到 .trash（可逆）。运行中的会话会被跳过",
    "sel.trashConfirm": "删除已选的 {n} 个会话？",
    "sel.trashDetail": "移到 ~/.claude/projects/.trash/，可手动恢复。运行中的会话会自动跳过。",
    "sel.trashLive": "其中 {k} 个看起来还在运行，会被自动跳过（删活会话的记录不会让它停下，反而会把历史切碎）。",
    "sel.trashYes": "删除 {n} 个", "sel.ok": "已处理 {n} 个会话",
    "sel.okSkipped": "已处理 {n} 个，跳过 {k} 个运行中的会话",
    "sel.fail": "批量操作失败：{e}",
    "cleanup.confirmTwo": "归档很久没动的会话：\n\n【已了结·点过 ✓、已交接、回报已读或判定做完了】超 {d} 天：{n} 个\n{list}\n\n【只是冷了·你没表过态】超 {dm} 天：{nm} 个（默认不清）\n{listm}",
    "cleanup.yesManual": "只归档已了结的 {n} 个", "cleanup.yesBoth": "两栏都归档（{n} 个）",
    // bar.estWhy.* 是内置的通用说法：账单插件在 usage.est_text 里给了这种成因的说明就用插件的（0.36.0）
    "bar.est": "估算", "bar.tzLocal": "本机时区", "bar.estWhy.none": "没有可用的账单来源", "bar.estWhy.failed": "账单来源在，但这次取数失败了（报错或超时）", "bar.estWhy.nodata": "账单来源取数成功，但账单里还没有这个周期的用量——多半是刚过周界、或出账有延迟。先按本地 transcript 估算，账单一出就切回实报",
    "bar.realTip": "真账单（账单来源报的，不是估算）\n\n{weekLine}\n请求 {req} 次 · 今日 ${today}\n本周拆分：{split}\n\n{stale}看板本地缓存 120s，账单来源自己可能另有缓存——所以这个数可能比账单侧滞后几分钟，属正常。",
    // 悬停里「本周」那一行。没有预算（budget_usd 为 null，0.36.0）时只写花费，不写预算与占比
    "bar.weekLine": "本周已用 ${cost} / 周上限 ${budget} = {pct}%\n{balance}",
    "cost.unregisteredPool": "未登记池",
    "cost.balanceUnknown": "余额未知",
    "cost.personal": "本人",
    "cost.alt": "备选{n}",
    "cost.show": "展开明细",
    "cost.hide": "收起明细",
    "cost.enough": "够用到周一",
    "cost.used": "已用完",
    "cost.runsOut": "约{at}用完",
    "cost.offline": "{n}分钟前失联",
    "cost.offlineUnknown": "出口失联",
    "cost.starting": "刚开始计费",
    "cost.connecting": "接入中",
    "cost.runway": "按使用顺序，约{at}全部用完",
    "cost.runwayEnough": "按使用顺序，够用到周一",
    "cost.configError": "路由配置错",
    "cost.paused": "已暂停",
    "cost.retired": "已停用",
    "cost.expired": "已到期",
    "cost.pending": "尚未开始",
    "cost.unused": "未使用",
    "cost.noSessions": "暂无会话",
    "cost.container": "本容器的会话",
    "cost.orchestrator": "编排会话",
    "cost.overflow": "溢出第{n}位",
    "cost.sessions": "（近1小时{n}个会话）",
    "cost.over": "超${n}",
    "cost.today": "今日${n}",
    "cost.reset": "周一08:00重置（北京时间）",
    "cost.count": "{n}个池：",
    "cost.stateCount": "{n}个{state}",
    "cost.restEnough": "其余够用到周一",
    "cost.allEnough": "均够用到周一",
    "cost.weekStarted": "本周刚开始",
    "cost.asOfOffline": "金额截至失联时",
    "cost.peers": "{n}个对端",
    "cost.expiryDays": "{n}天后到期",
    "cost.total": "本周已花{amount}",
    "cost.resetShort": "周一8时重置",
    "cost.h.runsOut": "{name}约{at}用完",
    "cost.h.used": "{name}已用完",
    "cost.h.state": "{name}{state}",
    "cost.h.incomplete": "{name}读数不全",
    "cost.totalTip": "本周各账号花费合计{amount}：各账号的周额度互不相通，这里只把花费相加",
    "cost.partialTip": "有账号读数不全或快照过期，合计是下界",
    "cost.ownLocalTip": "含本机${n}：本机认不出账号池的区，按本机账单算进本人账号",
    "cost.missingEnvs": "{n}台未读到",
    "envs.main": "主容器", "envs.wing": "{r}僚机",
    "envs.loadTip": "各容器的工作负载，每台一行：状态点、名字、线槽、在跑条数、CPU与内存、到期\n线槽一格一条线：蓝是Claude Code，紫是Codex，灰格是还能接的；条数按颜色分写，「1+1/8」是Claude 1条、Codex 1条、上限8条\n状态点：绿是在线，空心是快照过期或还没有快照，黄是半小时内要闲置停机或锁定，红是已锁定\n钱按付钱的账号算，在上面的账号块",
    "bar.remaining": "剩余 ${amount}", "bar.overBudget": "超出 ${amount}",
    "bar.remainingMax": "剩余至多 ${amount}", "bar.overBudgetMin": "至少超出 ${amount}",
    "bar.budgetUnknown": "周上限未知",
    "bar.weekLineNoBudget": "本周已记录 ${cost}（周上限未知）",
    "bar.budgetHelp": "周上限按本人档位分配。未取得本人上限，兜底值不代表可用额度。在VS Code设置中搜索cutletBro.budgetUsd，填入已核实的周上限（美元）。",
    "bar.kMeasured": "（{km} 由周预算撞墙点反推，±0.02）",
    "bar.kUncal": "（没有标定日期）",
    "bar.noSplit": "（这次没拿到按工具的拆分）",
    "bar.staleTip": "⚠ 这是【上一次】成功取到的账单快照：这次取数失败了，先复用它。\n陈旧的真账单优于新鲜的估算，所以没掉进估算态。\n\n",
    "bar.splitLine": "\n本周拆分：{split}",
    "bar.poolLine": "\n计费池：{pool}（自{since}起计；按当前计费池归集）",
    "bar.hourCacheLine": "\n1小时缓存写入${cw1h}：网关不计费，没算进去（10-31撞墙点核实）",
    "bar.modelHead": "\n\n本机按模型（与读数同口径，加起来是本机的${total}）：",
    "envs.modelHead": "\n按模型（加起来是${total}）：",
    "bar.modelLine": "\n  {name}  ${cost}（{pct}%）",
    "bar.modelTok": "\n    输入{i} · 输出{o} · 缓存写入1小时{cw1h}、5分钟{cw5m} · 缓存读取{cr}",
    "bar.estTip": "估算值，非账单——{why}，\n改用本地 transcript 按四类 token × 官方价目表估算。\n\n{weekLine}\n网关口径的目录价${list} × 校准系数K={k}{kNote}{hourCacheLine}\n价格表更新日期：{pt}\n本周窗口：{ws} 起（时区 {tz}）{poolLine}\n本周用量：{tok} tok{splitLine}{modelLines}{tail}\n\n面板改口径：设置里的 cutletBro.costK / budgetUsd / weekTz\n命令行改口径：CUTLET_COST_K / CUTLET_BUDGET_USD / CUTLET_WEEK_TZ\n（K的默认值由账单插件给，标定自某一台机器的周预算撞墙点，换机器没量过；没有账单插件时K=1。要量自己的就跑源仓的 demos/cutlet-bro/scripts/calibrate_cost_k.py（该脚本不随扩展发布，装机副本里没有）；别拿账单的多天总量对账去订正它——那量的是价格比，本值是价格比 ÷ 覆盖率）",
    "vg.headless": "无头会话（SDK）",
    "vg.tip": "派生的分组，不落盘。把会话归进任意分组即可移出这里。",
    // 无头组专属说明。通用那句解释不了"这些到底是什么"，而这段的标题全是会议名、
    // 看着最像正经工作会话 —— 实测这是整个看板上最让人困惑的一段。
    "vg.headlessTip": "SDK 通道拉起的一次性会话 —— 不是你开的对话，也不是子智能体。\n"
      + "常见来源是会议转写这类工具：每转写完一场会议就自动拉一次 Claude 写纪要，所以标题是会议主题。\n"
      + "你接管不了它们，默认收起来。",
    "sec.done": "已了结 —— 你点过 ✓、已交接、回报已读，或判定做完了",
    "sec.doneTip": "你点过 ✓ 的，交接给下一个会话之后没再干活的，派出的分支回报「完成」且已读的，以及停下两小时后会话外的判定读了对话、判它做完了的（悬停标题看理由）。机器不会因为会话很久没动就把它放进来。",
    "sec.inactive": "久未动 —— 超过 {d} 天",
    "sec.inactiveTip": "超过 {d} 天没有新消息、你没点过 ✓、也哪都没开着的会话，照官方侧边栏自动收在这里。只是收起来，文件不动。\n跟它对话、归组、点 ✓，它都会离开这一段。天数在设置 cutletBro.foldInactiveDays 里改，填 0 关掉。",
    // 徽章文案一类事实一条，**别合并**：只有 wt.badgeHome / wt.badgeBoth 那两种（homeClass 判成 graft）
    // 菜单里才有 ⤵ 嫁接。给「只是在这棵树上干活」的行说「需要嫁接」是假话，
    // 而且用户照着去找会找不到那一项。wt.away* 是住在别处的行（0.45.0），点它到那个文件夹的窗口里开。
    "wt.badge": "在 worktree「{t}」里干活 —— 会话根仍在本工作区，\nresume 正常、不需要嫁接。\n（记的是最后一次落脚的树，不是此刻一定还在里面）",
    "wt.badgeHome": "住在 worktree「{t}」——它的 transcript 不在本工作区目录下，\n本窗口点开 resume 不到，需要先 ⤵ 嫁接一份。\n（这是这一行的属性，跟你把它归进哪个分组无关）",
    "wt.badgeBoth": "在 worktree「{t}」里干活；而它的 transcript 住在另一棵树「{h}」，\n本窗口点开 resume 不到，需要先 ⤵ 嫁接一份。",
    "wt.away": "这个会话住在 {f}。\n本窗口的 Claude 面板只在首个文件夹 {r} 和它的 worktree 里找会话，在这里打开会是空的。\n点这一行会到 {n} 的窗口里打开它，没有那个窗口就新开一个。",
    "wt.awayUnknown": "这个会话的记录在项目目录 {d} 下，找不到对应的文件夹（可能已删掉或挪走），本窗口打不开。",
    "wt.awayElse": "别处",
    "open.awayGo": "已在 {n} 的窗口里打开「{t}」；没自动打开的话，在那个窗口的鸡排哥里再点一次。",
    "open.awayNoHandoff": "已打开 {n} 的窗口，但没能把会话交过去（{e}），要在那个窗口的鸡排哥里再点一次「{t}」。",
    "open.awayFail": "打不开 {n} 的窗口：{e}",
    "open.awayNone": "找不到「{t}」对应的文件夹（项目目录 {d}，可能已删掉或挪走），本窗口打不开。",
    "open.awayCopy": "复制会话ID",
    "open.awayMismatch": "别的窗口交过来「{t}」，但本窗口的首个文件夹 {r} 不是它住的地方（项目目录 {d}），没有打开。",
    "act.graft": "嫁接到本工作区（复制一份，可在主窗口 resume）",
    "graft.confirm": "把「{t}」复制进本工作区？",
    "graft.detail": "原 worktree 里的文件保留不动，这里拿到的是一份【一次性快照】。\n\n注意：原会话若仍在运行，它会继续往原文件写，这份快照不会更新；两边都续话就会分叉。",
    "graft.yes": "复制一份", "graft.ok": "已嫁接，刷新后可在本工作区 resume",
    "graft.fail": "嫁接失败：{e}", "graft.noWs": "没有打开的工作区，无处嫁接",
    "col.state": "状态", "col.title": "标题", "col.branch": "分支", "col.proj": "项目", "col.uuid": "UUID",
    "col.mem": "内存", "col.cpu": "CPU", "col.ago": "活动", "col.total": "累计", "col.ctx": "上下文",
    "engine.count": "{e} {n}条",
    "engine.countOne": "{e} {n}条",
    "engine.codexNativeTip": "Codex会话：点击打开原聊天。",
    "engine.codexTip": "Codex线：没有transcript，点开看回报。\n运行目录：{dir}",
    "engine.codexRemoteTip": "Codex线：远端行只显示状态，回报仅在来源环境可打开；运行目录不展示。",
    "engine.dshTip": "dsh会话：当前VS Code适配器未提供原生界面入口。",
    "engine.unverifiedTip": "打开前检查原生界面能力。",
    "avatar.reopen": "桌宠目录改了：Reload Window 后鸡排哥看板才读得到新目录里的图。",
    "engine.noDir": "未记录；远端行不展示目录",
    "engine.ownCost": "自身≈${cost}",
    "engine.ownUnknown": "自身未计价",
    "engine.ownTip": "自身用量按公开标价估算，试点workspace无账单，不计入每周预算。只汇总已物化的结束线；在跑或缺用量的线不计，含未定价模型时不显示估算金额。",
    "bar.engineWeekLabel": "本周引擎用量",
    "bar.engineWeek": "本周引擎用量（{ws}起，时区{tz}）\nClaude Code：{ccTokens}Token；输入{ccInput}，缓存读取{ccCached}，缓存写入{ccWrite}，输出{ccOutput}；目录价估算{ccCost}。\nCodex：{cxTokens}Token；输入{cxInput}（含缓存{cxCached}），输出{cxOutput}；公开标价估算{cxCost}。\nClaude Code按当前计费池的本机记录统计，目录价未乘预算校准系数。Codex只统计已结束线，试点workspace无账单，不计入每周预算；不含在跑的{running}条。{missing}{unknown}\n两种金额分别展示，不提供跨引擎合计。",
    "bar.engineWeekMissing": "\n{n}条结束线缺少完整用量，Codex金额暂缺，Token仅含已记录部分。",
    "bar.engineWeekUnknown": "\n未定价模型：{models}；Codex金额暂缺。",
    "engine.costTip": "条数为本段去重后的会话数（含已了结与收起行）。Claude Code金额为本周本机transcript目录价估算；Codex金额为流水线结果中的Claude调用累计成本，可能跨周，不含Codex额度。只合计有记录的金额；全缺时不显示美元数，不与顶栏本周账单相加。",
    "col.cost": "花费",
    "col.costTip": "本会话在本周、当前计费池内的花费，按 Anthropic 目录价估算（不是网关账单价）。只统计这台机器上的 transcript，不含上下文压缩那次请求（它不写进 transcript）。\n嫁接过的会话会有两行显示同一笔——别把这一列相加。",
    "act.group": "归组（贴分组标签）", "act.groupPrompt": "把会话归入分组（留空=移出分组）",
    "act.groupOk": "已归入「{t}」", "act.groupCleared": "已移出分组", "act.groupFail": "归组失败：{e}",
    "act.groupOkN": "已归入「{t}」，这一块{m}个会话一起", "act.groupClearedN": "已移出分组，这一块{m}个会话一起",
    "act.groupOffOrch": "编排会话段钉在最上面，里面的会话不跟分组走",
    "act.groupOffSearch": "搜索结果只含命中的行，算不全一整块；清空搜索再归组",
    "act.groupShort": "只写进{n}个，应写{m}个",
    "group.ungrouped": "未分组",
    "act.columns": "列", "act.columnsTip": "选择显示哪些列（勾选=显示）",
    "act.columnsHint": "勾完按 Enter 或点 OK 才保存——点到别处会当成取消",
    "cols.fail": "列设置没写进去：{e}\n多半是 settings.json 有语法错或只读。修好再勾一次。",
    "cols.shadowed": "列设置写进去了，但没生效——被更高优先级的设置盖住了。当前实际生效：{c}",
    "bar.budget": "token", "bar.mem": "内存", "bar.week": "本周", "bar.today": "今日",
    "bar.spend": "本周花费",   // 没有预算时预算行的标签（0.36.0），同终端看板 session_state 的 bar.spend
    // 「环境」一行与顶栏合计
    "envs.label": "各环境", "envs.at": "快照·{at}", "envs.noSnap": "还没有快照", "envs.self": "本机", "envs.peer": "对端",
    "envs.selfShort": "本机",
    "envs.selfLoadTip": "主容器（本机）{id}\nCPU {cpu} · 内存 {mem} · 磁盘 {disk}\n派线进程：Claude Code {c} + Codex {x}{cap}{codex}",
    "envs.labelTip": "每个环境一行：状态点、名字、计费池、线槽、在跑/可接、对端负载与到期、本周花费\n线槽一格一条线：蓝是Claude Code，紫是Codex，灰格是还能接的；快照过期的一行不画线槽，写快照是多久以前的，整行灰显\n状态点：绿在线，空心是快照过期或还没有快照，黄是半小时内要闲置停机或锁定，红是已锁定\n周额度按池算：本人账号是一个池，周上限取本人账单或已核实设置（US与EU共用）；每个模型出口另算一个池，额度由路由配置给出；{poolNote}\n池写「→账号」的那台没写计费池，钱按本机池算（可能多算）；池写「未知」、金额写「未计入」的本周一分没算进任何池",
    "envs.tip": "{who} {id}\n快照 {at}（每{every}分钟一次）{stale}\n线：Claude Code {c} + Codex {x}{cap}{codex}{load}{life}{stop}\n本周花费是它自己按自己的价目算的{est}{total}",
    "envs.est": "（估算）", "envs.staleTip": "\n超过三个心跳间隔没更新，读数可能已经过时",
    "envs.cap": "，上限{n}条（Claude Code {cc}、Codex {cx}）", "envs.noCodex": "\n没开Codex，只接Claude Code线",
    "envs.load": "\nCPU {cpu} · 内存 {mem}", "envs.life": "\n{d}到期，{left}", "envs.locked": "\n已于{d}到期",
    "envs.lifeLegacy": "\n缺少创建时间，按旧字段lockdown_at推算",
    "envs.stop": "\n预计{at}闲置停机", "envs.claudeOnly": "未开Codex",
    "envs.pool": "{p}", "envs.poolUnknown": "未知", "envs.lifeIn": "到期{left}", "envs.lifeDays": "剩{n}天", "envs.lifeHours": "剩{n}小时",
    "envs.agoMin": "{n}分钟前", "envs.agoHour": "{n}小时前", "envs.agoDay": "{n}天前",
    "envs.into": "→{p}", "envs.intoTip": "\n没写计费池，本周的钱按本机池（{pool}）算，可能多算",
    "envs.uncounted": "未计入", "envs.lowerBound": "≥",
    "envs.lowerTip": "\n含快照过期那台截至快照时的数，实际只多不少",
    "envs.poolTip": "\n计费区：{pool}", "envs.poolNone": "没写（老版本的快照，或认不出）",
    "envs.byPool": "\n本周在各池算进去的：{list}", "envs.notInPool": "\n本周的钱没算进任何池（{why}）",
    "envs.notInPoolWhy": "快照不是本周的，或口径不同",
    "envs.psum": "{p}池", "envs.psumTip": "{p}池（{pool}）本周 ${cost} / ${budget}，{pct}\n{balance}\n{lines}",
    "envs.legendC": "Claude", "envs.legendX": "Codex",
    "bar.poolLabel": "{p}池", "bar.perWeek": "/周", "bar.poolLabelTip": "顶栏的条与金额是{p}池（{pool}）本周的合计：本机加同池的对端；别的池见「各环境」最后一行",
    "envs.noSnapTip": "{who} {id}\n本机已fetch的工作数据目录 origin/orch-bus 里还没有它的环境文件",
    "envs.selfTip": "本机 {id}\n本机取看板此刻的读数：本周花费是合计前的本机数，CPU、内存、磁盘见上面一行\n派线进程：Claude Code {c} + Codex {x}{cap}{codex}{snap}",
    "envs.selfSnap": "\n对端看到的是{at}的快照",
    "bar.envSum": "\n\n本周合计 = 各环境自己算好的数相加（单行花费不跨机）：\n{lines}{why}",
    "bar.envPools": "\n\n本周按计费池合计（各环境自己算好的数相加，单行花费不跨机；条只算本机所在的{p}池）：\n{lines}{why}",
    "envs.poolNote": "顶栏的条只算本机所在的池，最后一行是别的池本周的小计",
    "envs.poolNoteMulti": "顶栏每个池画一根条，各算各的，最后一行只留线槽图例",
    "bar.envPoolsMulti": "\n\n本周按计费池合计（各环境自己算好的数相加，单行花费不跨机；顶栏每个池一根条，各算各的）：\n{lines}{why}",
    "bar.poolsLabelTip": "顶栏按计费池各画一根条：本人账号是一个池（US与EU两区自2026-11-20起合用每周一份额度），经模型出口计费的每个出口池各一个。每个池每周有各自的额度，条与金额只算该池本周的合计（本机所在池是本机加同池的对端）；池与池之间不相加，也不互相抵用", "pool.account": "账号",
    "pool.exit": "出口{id}", "pool.exitShort": "出口",
    "billing.envsTip": "每个环境一行：运行于（分区与环境）和计费于（账号池或模型出口池）分列。Ona账号、runner、出口环境及本周逐池金额在悬停中。未报池的花费列为未归属；没有本周快照写未知。{poolNote}",
    "billing.runsOn": "运行于", "billing.billedTo": "计费于", "billing.onaAccount": "Ona账号",
    "billing.exitEnv": "出口环境", "billing.exitAccount": "出口Ona账号", "billing.gateway": "网关",
    "billing.unattributed": "未归属", "billing.unattributedShort": "未归", "billing.unknown": "未知",
    "billing.unreported": "未报", "billing.peerUnreported": "对端未报", "billing.unregistered": "未登记",
    "billing.unregisteredIn": "账号池含未登记", "billing.unregisteredOf": "其中未登记",
    "billing.snapshot": "（快照{at}，{age}小时前）",
    "bar.poolsSum": "各池本周花费相加 ${cost}（仅金额相加，额度仍是每池各算各的）",
    "bar.envPoolHead": "{p}池（{pool}） ${cost} / ${budget}", "bar.envUnknown": "（没写池，按本池算）",
    "bar.envSelf": "（本机）", "bar.envWhy": "\n没加进合计：{why}",
    "bar.cpu": "CPU", "bar.disk": "磁盘", "bar.used": "已用", "bar.avail": "可用",
    "board.title": "会话看板", "board.click": "点击行跳转", "board.empty": "（窗口内无活跃会话）",
    "board.loadFailed": "取数超时或失败，自动重试中，详情见状态栏。",
    "board.total": "共 {n} 个", "sb.idle": "无事", "sb.loading": "看板加载中…",
    "board.active": "活跃 {n}", "disp.unread": "未读",
    "sum.none": "没有活跃会话", "sum.colon": "：",
    "lines.criterion": "只计编排派出且进程仍存活的线，包含标签页接管与等待输入；已完成但进程仍存活的idle标签页也计入。不含编排会话及自行新开的会话。",
    "lines.unknown": "在跑派线数未知：缺少当前可用的同口径读数。",
    "sum.runningTip": "运行数只取本机，与顶栏本机分子完全一致，不受对端读数或快照过期影响。它独立于活跃会话数，各分项不相加。",
    "where.terminal": "在终端里开着", "where.vscode": "在另一个 VS Code 窗口里开着",
    "where.desktop": "在 Claude Desktop 里开着", "where.other": "在另一个 Claude 进程里",
    "where.unknown": "在一个认不出的进程里", "where.remote": "在 {env} 上", "where.none": "没有进程",
    // 外派到对端环境的线（0.58.0）：写法同 spawn-session.py status
    "where.peer": "远端@{env}·a{n}", "where.peerSid": "对端会话 {sid}", "where.peerNone": "对端还没领单",
    "sb.err": "看板取数失败", "sb.errTip": "跑不动 session_board.py。检查 cutletBro.scriptPath 设置。\n当前路径：{p}",
    "sb.why.buffer": "成因：输出超过 {mb}MB 的读取上限（看板数据变大了），不是超时；需要升级扩展。",
    "sb.why.timeout": "成因：超过 {s} 秒被中止（机器负载高时偶发），下一拍自动重试。",
    "sb.why.exit": "成因：session_board.py 起不来或非零退出，在终端里照上面的路径跑一遍看报错。",
    "sb.why.parse": "成因：输出不是合法的 JSON，在终端里照上面的路径跑一遍看输出。",
    // —— 接线体检横幅。文案的义务是把「绿色不可信」这件事说出口 ——
    "wire.unwired": "等授权探测未接线",
    "wire.silent": "等授权 hook 没信号",
    "wire.scope": "{n}/{m} 个项目",
    "wire.fix": "一键修复",
    "wire.unwiredTip": "卡在权限 prompt 的会话会显示成绿色「运行」——「在跑」和「等你点允许」在 transcript 上完全一样，只能靠 Notification hook 推信号，而这些**正在用**的项目没注册它：\n{list}\n\n标 ? 的行就是判不准的那些。没有会话在跑的项目不进这条横幅（那种「没信号」证明的是没人用，不是链子断了）。",
    "wire.silentTip": "这些项目注册了 hook，但你正在里面干活、它却收不到信号：\n{list}\n\n重写一遍同样的注册不会让它变好——要么注册指向的脚本已经不在了（扩展升级换了目录名，本扩展会在启动时自动重指它够得着的那几份），要么那台机器上 python3 起不来。点按钮看这次到底能做什么。",
    "wire.blindUnwired": "说不准：该项目没接等授权hook，分不清在跑还是卡在权限等你点",
    "wire.blindUnreadable": "说不准：注册表里有它的记录，但认不出（{r}），分不清在跑还是卡在权限等你点",
    "wire.blindNoProc": "说不准：认不出它的进程，分不清在跑还是卡在权限等你点",
    "wire.fixed": "已写入 hook 注册：{files}。hook 只对**新开的会话**生效，当前这些会话不会追溯。",
    "wire.fixFail": "写配置失败：{err}",
    "wire.healed": "检测到 hook 注册被冲掉（有的平台每次登录会重写 ~/.claude/settings.json，比如Ona），已自动补回。",
    "wire.repointed": "扩展升级后旧的 hook 注册指向了不存在的目录，已自动重指到当前版本：{files}",
    // —— 「为什么修不了」：按钮修不动时换这个标签，点了只出报告、不写盘 ——
    "wire.why": "为什么修不了",
    "wire.repTitleWrote": "已写入 hook 注册（{n} 个文件）",
    "wire.repTitleNoop": "注册本来就在，这次一个文件都没改",
    "wire.repTitleDry": "这次没有写任何文件",
    "wire.repWrote": "写了这几份配置：\n{list}",
    "wire.repNoWrite": "没有写任何配置文件。",
    "wire.repCovered": "这次覆盖到的项目（它们的工作区里有自己的一份配置，平台碰不到）：\n{list}",
    "wire.repUncovered": "覆盖不到的项目：\n{list}\n它们不在你打开的任何工作区里，只能靠全局的 {global} 生效。",
    "wire.repGlobalDead": "而这台机器上那份全局配置**存不住**——实测写进去几秒后就被平台整份覆盖回去（有的平台每开一个终端都会重写它，比如Ona）。所以这几个项目现在没有可靠的修法：把它们的目录加进工作区，或者干脆不管（没有会话在那儿跑的时候，它们本来也不会进这条横幅）。",
    "wire.repSilentStale": "这些项目的注册指向一个已经不存在的脚本（多半是扩展升级换了目录名）：\n{list}\n本扩展启动时会自动重指它够得着的那几份；够不着的要在那个项目里点一次这个按钮。",
    "wire.repSilentDead": "这些项目的注册是对的、脚本文件也在，但信号就是没来——去那台机器上把注册里那条命令（python3 加上 session_toast_hook.py 的路径）手敲一遍，看看 python3 起不起得来：\n{list}",
    "wire.repTail": "hook 只对**新开的会话**生效，当前这些会话不会追溯。",
    // 多环境（远端 Ona）。⚠️ 这几条**必须走 t()**：本文件 20 处 show*Message 全都走，
    // 只有它们曾经硬编码中文 —— 而且三道文案闸（bilingual / cjk-typography / copy-style）
    // 的 INCLUDE **都不含 extension.ts**，没有任何机器看得见这件事，只能靠这条注释。
    "remote.notLoggedIn": "鸡排哥：Ona 未登录，远端会话取不到。请在终端跑一次 `ona login`。",
    "remote.staleRow": "⚠️ 这一源已 {n} 秒没取到新数据，下面是最后一次的结果",
    "remote.channel": "鸡排哥 · 多环境",
    "remote.barLabel": "远端",
    "remote.chipOk": "{name}：{n} 个会话",
    "remote.chipDead": "{name}：取不到数据，行已从表中移除",
    "remote.none": "无可用源",
    "remote.noneTip": "没有发现任何可用的远端环境。常见原因：ona CLI 没装或不在 PATH / 没跑过 `ona login` / 在跑的环境里没装 cutlet-bro。详情见「输出」面板的「鸡排哥 · 多环境」通道。",
    "remote.groupTip": "来自 Ona 环境「{name}」的会话。这个组是**按来源环境派生的**，不是你建的组——不能改名、删除或拖动，环境一消失它就没了。组里的行都是只读的（点不开、没有勾选框和行内动作）。",
    "sb.tip": "{n} 个会话 · {need} 个等你 — 点击看完整看板",
    "sb.orch": "总台 {state} · 在跑{run} · 待你决定{n}",
    "sb.orchAway": "不在",
    "sb.humanNeed": " · 待接手{n} · {title}",
    "sb.orchTip": "在跑{run}条派出线 · {n}件待你决定\n{need}个会话待你接手。点击打开完整看板",
    "mates.needTrace": "内联展开需要 agent-trace（刻意不随扩展打包，避免 SSOT 双写）。在设置里填 cutletBro.agentTracePath，或把含 demos/agent-trace/agent_trace.py 的仓库加进工作区自动探测。角标与跳转不受影响。",
    "mates.fetchFail": "取不到这个会话的协作数据（agent-trace 版本旧或解析失败）。",
    "mates.moreN": "还有 {n} 个 —— 去协作树看全部",
    "mates.openTrace": "在协作树里打开",
    "act.more": "更多（改名 / 复制UUID / 删除…）",
    "act.morePlaceholder": "挑一个动作",
    "act.rename": "改名", "act.delete": "立刻删除这个会话（移到 .trash，可恢复）·「✓ 已结束」只是标签，这里才真的动文件", "act.liveNoDelete": "会话运行中",
    "act.copyId": "复制会话 UUID（喂给 agent 时直接粘）", "act.copyIdOk": "已复制会话 UUID：{t}",
    "act.selectRow": "选中此行", "act.unselectRow": "取消选中此行",
    "act.renamePrompt": "给会话改个名字", "act.renameOk": "已改名为「{t}」", "act.renameFail": "改名失败：{e}",
    "act.deleteConfirm": "删除会话「{t}」?", "act.deleteDetail": "移到 ~/.claude/projects/.trash/，可手动恢复。",
    "act.deleteYes": "移到回收站", "act.deleteOk": "已删除（移到回收站）", "act.deleteFail": "删除失败：{e}",
    // ▸N 角标三态 + 组头 ● 角标。**四条分开**：三个说的是子 agent，grp.needTip 说的是
    // "该你动手的行数"，语义无关。它们曾经共用 mates.tip 一个键，于是改任何一句的措辞
    // 都会顺手改坏另一处（想把"活跃"改准 → 组头的提示跟着变成子 agent 的说法）。
    "mates.tipRan": "派过 {n} 个子智能体（都已结束）。点开看协作树",
    "loop.label": "定时",
    "pickup.superseded": "已接替",
    "pickup.supersededTip": "断线后已有新会话接着做：{r}",
    "pickup.queued": "排队续跑",
    "pickup.queuedTip": "断线了，编排会话的派线队列里排着续跑：{r}",
    "vg.scratch": "实验与临时",
    "vg.scratchTip": "工作目录在 /tmp 下、认不出归属的会话（嵌套实验、临时探针）。默认折叠，展开照常可用；归一次组就永久移出。",
    "loop.every": "循环",
    "loop.badgeTip": "定时：/loop在等下一次触发，下次{at}。它没在等你回话",
    "loop.everyTip": "定时：循环任务{e}，CLI没给出下次时刻。它没在等你回话",
    "bg.label": "后台",
    "bg.badgeTip": "后台：{n}条命令在跑，最早一条已跑{d}。命令跑完，会话会自己继续",
    "mates.tipMixed": "{r} 个子智能体在跑，一共派过 {n} 个。点开看协作树",
    "mates.tipUnknown": "这个会话派过子智能体（数不出个数）。点开看协作树",
    "grp.needTip": "本段有 {n} 行要你看一眼：等授权、提问框、已中断、卡住、无响应或未读",
    "version.tip": "鸡排哥版本 v{v}",
    "life.left": "{d}到期 · ", "life.days": "剩{n}天", "life.hours": "剩{n}小时",
    "life.lt1h": "剩不到1小时",
    "life.expired": "环境已于{d}超期",
    "life.tip": "Ona环境{created}定于{at}到期{span}，已用掉{pct}。平台锁定时刻：{lockdown}。"
      + "到期前迁到新环境。\n点击：开一个会话，在本容器里一条命令迁到新容器。",
    "life.prompt": "/ona-migrate 在本容器里一条命令迁到新容器",
    "life.created": "创建于{c}，",
    "life.span": "（创建后{n}天）",
    "life.unknown": "到期日？",
    "life.why.no-cli": "这是 Ona 容器，但找不到 ona / gitpod CLI，取不到环境到期日。",
    "life.why.cli-failed": "ona environment get 没给出能用的结果（报错、超时或输出看不懂），10 分钟后重试。",
    "life.why.no-lockdown": "平台没给这台环境的锁定时刻（lockdownAt）：可能不受 4 周政策约束，也可能是接口改了。",
    "life.why.other": "取不到环境到期日（{r}）。",
    "life.label": "环境",
    "life.expiredShort": "已超期",
    "life.alert": "Ona环境{d}到期，到期前迁到新容器",
    "life.alertExpired": "Ona环境已于{d}到期",
    "life.migrateBtn": "迁移到新容器",
    "life.sb": "环境{left}",
    "life.sbExpired": "环境已超期",
    "life.sbTip": "Ona环境定于{at}到期。平台锁定时刻：{lockdown}。点这里开一个会话，在本容器里一条命令迁到新容器",
    "life.notice": "Ona环境{left}，{d}到期。到期前迁到新容器",
    "pat.sb": "PAT{left}",
    "pat.sbExpired": "PAT已过期",
    "pat.sbTip": "你的Ona PAT（ONA_USER_PAT）{at}到期。点这里打开Ona的Personal access tokens页新建一个（Read & Write），再把Secret里的ONA_USER_PAT换成新值",
    "pat.notice": "你的Ona PAT（ONA_USER_PAT）{left}，{d}到期。到期后用它的命令（gitpod user secret、迁移等）会报invalid access token，先新建一个换上",
    "pat.noticeExpired": "你的Ona PAT（ONA_USER_PAT）已于{d}过期，用它的命令会报invalid access token。新建一个PAT，再把Secret里的ONA_USER_PAT换成新值",
    "pat.renewBtn": "打开PAT页面",
  },
  en: {
    "state.TAKEOVER": "ready", "state.PENDING": "wait", "state.RUN": "run",
    "state.STALLED": "stuck?", "state.UNKNOWN": "?",
    "state.AWAIT_PERM": "perm?", "state.DONE": "done", "state.INTERRUPTED": "broken",
    "state.THINKING_STALL": "quiet?",
    "act.archiveUnavailable": "Nothing was deleted: the board deletes only local Claude Code sessions, and the selection does not qualify or has changed. Refresh and try again.",
    "act.deleteShort": "delete", "act.deleteNoRowShort": "No matching local session",
    "act.deleteNoRow": "Nothing was deleted: this row does not match one local session. Refresh and try again.",
    "act.deleteOnlyCC": "Claude Code sessions only",
    "act.deleteUnsupported": "Deleting {h} sessions is not supported in this version. Only local Claude Code sessions can be deleted.",
    "act.liveNoDeleteWhy": "This session is still running and cannot be deleted. Close its tab or terminal, then delete it.",
    "act.recheckStale": "No new session was created: request {k} no longer needs a recheck. Open New session again to see the current state.",
    "op.create_interactive": "Creating", "op.open_existing": "Opening", "op.interrupt": "Stopping", "op.archive": "Deleting",
    "avail.unsupported": "{a} {h} sessions is not supported in this version",
    "avail.unsupportedWhy": "{a} {h} sessions is not supported in this version: {r}",
    "avail.noEnv": "{a} {h} sessions is not available yet: the runtime environment is unknown",
    "avail.noJournal": "{a} {h} sessions is not available yet: the board does not record results for this action",
    "avail.unknown": "{a} {h} sessions is not available yet: {r}",
    "avail.legacy": "Opens the {h} new-session entry; the board does not confirm that a session was created",
    "avail.reconcile": "Creates no new session; rechecks unconfirmed request {k}",
    "act.newSession": "New session", "act.newSessionTip": "Create a session (current workspace)",
    "search.placeholder": "search all history (project / title / what you said)…", "search.searching": "searching…",
    "filter.label": "Session filters", "filter.running": "Running", "filter.stuck": "Stuck?",
    "filter.empty.running": "No running sessions", "filter.empty.stuck": "No stuck or unresponsive sessions",
    "filter.result": "Filtered sessions: {n}",
    "presence.title": "Needs you", "presence.empty": "No sessions need you",
    "search.building": "still indexing what you said",
    "search.buildingTip": "The first build takes from a few seconds to two minutes; until it finishes, older sessions may not match on what you said. Search again once it is done",
    "said.line": "you said ({w}): {t}",
    "said.tip": "You said this in this session ({w}). Opening the session does not jump to the message (Claude Code has no way to); scroll back for it",
    "search.filtered": "{n} rows on this page · Enter searches all history",
    "search.results": "{n} hits", "search.rerun": "rerun", "search.clear": "clear",
    "board.loading": "loading sessions…",
    "board.loadingHint": "If it stays here: the webview script never ran (check the DevTools Console), or session_board.py failed to fetch.",
    "cleanup.tip": "bulk archive: move long-untouched sessions to .trash (recoverable) — closed ones (you hit ✓, handed off to the next session, a branch whose report was read, or judged done after it stopped) use the {d}d line, merely-cold ones a more conservative 90d; the dialog splits them into two columns",
    "cleanup.scanning": "scanning archivable sessions…", "cleanup.none": "nothing to archive (no ended sessions older than {d}d)",
    "cleanup.confirm": "Archive {n} ended sessions (older than {d}d, moved to .trash, recoverable):\n{list}",
    "cleanup.yes": "Archive {n}", "cleanup.done": "Archived {n} sessions (in ~/.claude/projects/.trash/, recoverable)",
    "cleanup.fail": "archive failed: {e}",
    "autoArchive.done": "Moved {n} headless session(s) to the trash (opened by claude -p or the SDK, untouched for over {d} days)",
    "autoArchive.undo": "Undo", "autoArchive.settings": "Settings",
    "autoArchive.restored": "Restored {n} session(s); they will not be auto-archived again",
    "autoArchive.restoredSkip": "Restored {n}; {k} left alone because a transcript with that name is already in place. None of them will be auto-archived again",
    "autoArchive.restoreFail": "Undo failed: {e}",
    "update.done": "Cutlet Bro has been updated to {v}. Reload Window to use it", "update.reload": "Reload Window",
    "update.channel": "Cutlet Bro · auto-update",
    "grp.pick": "Assign session to which group?", "grp.new": "＋ New group…", "grp.none": "Remove from group",
    "grp.noneDesc": "back to Ungrouped", "grp.newPrompt": "New group name",
    "grp.pickUngrouped": "This session is not in a group yet — worktree / headless are derived virtual groups, not groups, so there is nothing to remove it from",
    "grp.cur": "current", "grp.count": "{n} sessions",
    "grp.rename": "rename group", "grp.renamePrompt": "New group name (sessions stay put)",
    "grp.renameOk": "Renamed to \"{t}\"", "grp.delete": "delete group",
    "grp.deleteConfirm": "Delete group \"{t}\"?", "grp.deleteDetail": "Only the group is deleted; its {n} sessions are untouched (back to Ungrouped).",
    "grp.deleteYes": "Delete group", "grp.deleteOk": "Deleted group \"{t}\"",
    "grp.fail": "group op failed: {e}",
    "grp.drag": "drag to reorder groups", "grp.reorderFail": "reorder failed: {e}",
    "title.inherited": "name carried over from the session before /clear (rename here to override)",
    "chain.link": "handoff chain link #{pos} of {n}",
    "lane.fold": "fold {n}",
    "lane.foldTip": "fold these closed sessions again",
    "lane.run": "{n} closed links · {a} → {b}",
    "lane.runTip": "{n} handoff links, all closed (✓, handed off or judged done), nothing sent out or forked in between. Click to show them",
    "lane.lines": "{n} closed lines · {m} sessions",
    "lane.rest": "{n} more closed session{ss}",
    "lane.restPlans": "{n} more closed session{ss} and {m} plan{ps}",
    "lane.restPlansOnly": "{m} more closed plan{ps}",
    "lane.restTip": "The sessions in this block that are closed and need nothing from you. Click to show the full graph",
    "lane.line1": "1 closed line · {m} sessions",
    "lane.linesTip": "Lines sent out from here ({n}), all closed (report read, ✓, handed off or judged done). Click to show them",
    "lane.line": "whole line closed · {n} sessions · {a} → {b}",
    "lane.lineOne": "whole line closed · {n} sessions · {a}",
    "lane.lineTip": "All {n} sessions on this line (handoff links and lines sent out) are closed; lines taken over from here count separately. Click to show them",
    "lane.open": "{n} open",
    "lane.solo": "Standalone sessions",
    "lane.soloTip": "Sessions outside any plan or handoff tree, newest start first; clicking them or opening and closing their tabs never moves them. Click to collapse or expand",
    "lane.closed": "closed",
    "lane.nowTip": "current link: {t}. Click to open it",
    "lane.projTip": "plan: {t}\n{n} sessions, {k} open",
    "lane.projAttachTip": "plus {n} from other plans, dispatched from here; {k} open",
    "lane.projOpen": "click to show its sessions right here",
    "lane.projClose": "click to fold it",
    "lane.takeoverTip": "takes over from \u201c{t}\u201d (started after that line stopped, on the same plan)",
    "lane.orchPin": "the orchestrator is pinned to the top",
    "lane.orchMeta": "{n} lines · {k} open",
    "lane.dispatchBlocked": "dispatch failed: {n}",
    "lane.redispatch": "dispatch failed (work not started); verify prerequisites before redispatch",
    "lane.grpTip": "Work group \"{g}\"",
    "lane.grpDecideTip": "{n} to decide in this group: its items on the decision list, plus its lines awaiting a decision that are not on the list yet. Opens with this group's only",
    "lane.grpDecideTipPending": "{n} to decide in this group: its {a} items in the decision file{f}. Opens with this group's only",
    "lane.grpBad": "group config problem: {b}. The group's lines still show under it",
    "lane.desk": "Desk",
    "lane.sentBy": "Sent by: {t}",
    "lane.relayFrom": "Relay from: {t}",
    "lane.rollup": "Unique sessions displayed under this node, including folded members; rolled up by engine, never added across engines.",
    "lane.segOpen": "{k} open",
    "lane.segRun": "{r} running",
    "lane.nodeOpen": "{k} open",
    "lane.nodeRun": "{r} running",
    "lane.restOpen": "Collapse the {n} closed session{ss} you opened",
    "lane.restOpenTip": "Put the closed sessions you just opened back into this one row",
    "lane.segTip": "Click (or press Enter / Space) to collapse or expand",
    "lane.direct": "Desk direct",
    "lane.directTip": "Lines and plans not in a work group: the orchestrator handles them itself",
    "lane.directDecideTip": "{n} to decide under Desk direct: items on the decision list with no group, plus direct lines and stray sessions awaiting a decision that are not on the list yet. Opens with these only",
    "lane.directDecideTipPending": "{n} to decide under Desk direct: {a} items in the decision file with no group{f}. Opens with these only",
    "lane.planHome": "assigned to \"{g}\" by the work group written on {n} of its lines{o}",
    "lane.planHomeOther": "; {m} more lines name another group",
    "lane.planTie": "the work groups written on its lines are tied ({v}), so it stays under Desk direct",
    "lane.planBad": "the work group \"{g}\" written on its lines has no group file, so it stays under Desk direct",
    "lane.wait": "{n} waiting on others",
    "lane.waitTip": "Lines whose report says they are waiting on someone else (a reply, CI): nobody needs to act now. Click to expand or collapse",
    "lane.decide": "{n} to decide",
    "lane.decideTip": "these lines (and sessions no line looks after) stopped for your decision: pick a line to open its report, a session to open it",
    "lane.decideTipAsks": "{a} items on the orchestrator's decision list (written {w}), plus {n} awaiting decision that turned up since and are not on it. The list comes first when you open it: pick an item to answer it in the orchestrator session; then the new lines and sessions",
    "lane.decidePick": "pick a line to open its report, or a session to open it",
    "lane.decidePickAsks": "list items open the orchestrator to answer; new lines open their report, sessions open the session",
    "lane.askDesc": "on the list · {n} sessions", "lane.askDescPr": "on the list · PR #{p}", "lane.askRecommend": "recommended: {r}",
    "lane.decideTipPending": "{a} items in the decision file (changed {w}){f}. The file's items come first when you open it: pick one to jump to it in the editor, or use the button at the end of its row to answer in the orchestrator session; then the new lines and sessions",
    "lane.fresh": "Lines or sessions awaiting a decision: {b}. These are not yet in the decision file; the orchestrator handles them first, outside the decision count",
    "lane.decidePickPending": "file items jump to the item in the editor, the button at the end answers it in the orchestrator; new lines open their report, sessions open the session",
    "lane.pendOpenAll": "Open the full to-decide file",
    "lane.pendAge": "waiting {d} days", "lane.pendSess": "{n} sessions", "lane.pendPr": "PR #{p}",
    "lane.pendAnswer": "answer this one in the orchestrator session",
    "lane.pendBad": "errors in the decision file: {n}; the first: {e}. Click to open the file",
    "lane.pendMissing": "the decision file is gone",
    "todo.empty": "Nothing needs you right now",
    "todo.badge": "sessions that need you: {n}",
    "todo.chip": "{n} to take over",
    "todo.chipTip": "Sessions that need you: {n} ({parts})\nOnly sessions you handle are listed; dispatched lines return their results through reports. Click to list them, then pick one to find it on the board. The row button opens the session",
    "todo.pick": "Pick a session to find it on the board, in its block. The button at the end of a row opens the session",
    "todo.open": "Open session",
    "todo.ask": "question open",
    "todo.unread": "finished, unread",
    "todo.gone": "It no longer needs you",
    "dv.chip": "{n} to review",
    "dv.chipTip": "{n} deliveries reached your machine and are not reviewed yet",
    "dv.chipTipEnded": "; {m} more from finished lines are not counted",
    "dv.warnTip": "The delivery ledger has {n} problems; first: {w}",
    "dv.warnMany": "The delivery ledger has {n} problems; first: {w}",
    "dv.title": "Deliveries for you to review",
    "dv.count": "{n} to review",
    "dv.empty": "nothing to review",
    "dv.collapse": "Collapse",
    "dv.partial": "The board limited sessions by row count or time window. For source sessions outside the frame, lines identified as finished using the latest formal brief{at} are not counted; the rest still count. Replies are unknown.",
    "dv.indexAt": " ({at})",
    "dv.grpDirect": "Direct under the desk",
    "dv.grpOther": "Sessions outside the desk",
    "dv.grpAway": "Source session not on the board",
    "dv.grpAwayTip": "The source session is on another environment, or beyond the board's row limit or time window. The latest formal brief on this machine can identify its line title. Lines identified as finished are not counted; the rest still count. Replies are unknown.",
    "dv.grpUnknown": "Unknown source",
    "dv.grpUnknownTip": "The ledger has no source session (no session ID at push time); still counted",
    "dv.allSeen": "Mark all reviewed",
    "dv.allSeenTip": "Mark all {n} in this group as reviewed",
    "dv.copy": "Copy path",
    "dv.copyTip": "Copy the local path to the clipboard",
    "dv.seen": "Reviewed",
    "dv.void": "Skip",
    "dv.files": "{n} files",
    "dv.session": "session {s}",
    "dv.decided": "decided by desk",
    "dv.decidedTip": "The desk closed this line under standing authorization; you may not have seen it, so it still counts",
    "dv.replied": "replied",
    "dv.repliedTip": "You spoke in this line after the delivery; that is not the same as reviewing it, so the count stays",
    "dv.version": "v{n}",
    "dv.versionTip": "{n} versions of this have been delivered (older ones may sit in folders with an older version number); this is the latest, older ones are not counted",
    "dv.filesToggle": "Show or hide the files",
    "dv.filesMore": "{n} more files",
    "dv.tipTimes": "delivered {n} times, shown as one row",
    "dv.older": "{n} older (over 7 days)",
    "dv.olderTip": "Deliveries older than 7 days fold here; they still count and never expire on their own",
    "dv.ended": "{n} from finished lines (not counted)",
    "dv.endedTip": "The source line is finished, so these do not count; lines the desk closed by decision are not here and still count",
    "dv.tipPath": "path: {p}",
    "dv.tipFiles": "files: {f}",
    "dv.tipMore": " ({n} in all)",
    "dv.tipNote": "note: {s}",
    "dv.tipSession": "source session: {s}",
    "dv.copied": "Path copied: {p}",
    "dv.markSeen": "Mark reviewed",
    "dv.markFail": "Delivery state not recorded: {e}. Try again later",
    "dv.gone": "This delivery is no longer waiting for review",
    "lane.ledgerTip": "ledger: orch-inflight.md lists who is moving each line forward, its latest progress and next milestone. Click to open it; Alt-click (Option-click on macOS) to open the current link's handoff file {f}",
    "lane.ledgerFallbackTip": "orch-inflight.md is missing; click to fall back to the current link's handoff file",
    "lane.patrolOff": "the orchestrator is not waiting: open it and type /orchestrate once",
    "lane.patrolOn": "waiting · last checked {t} ago · click to pause automatic wake-ups",
    "lane.patrolPaused": "paused: won't wake up even when a line needs it · click to resume",
    "lane.patrolFail": "couldn't change the switch: {e}",
    "lane.graphTip": "open this tree in the session graph (an editor tab)",
    "lane.foldAllTip": "fold everything closed you opened in this block",
    "graph.title": "Session Graph",
    "graph.fit": "Fit width",
    "graph.fitTip": "zoom to the window width; scroll up and down with the wheel",
    "graph.zin": "zoom in",
    "graph.zout": "zoom out",
    "graph.all": "Expand closed",
    "graph.allOff": "Collapse closed",
    "graph.allTip": "expand or collapse every \u201cN closed links\u201d and \u201cN closed lines\u201d",
    "graph.relay": "handoff",
    "graph.branch": "line sent out",
    "graph.takeover": "takeover",
    "graph.hint": "drag to pan · wheel to scroll · Ctrl+wheel to zoom",
    "graph.empty": "No sessions have handed off or sent out lines yet: the session graph only draws trees with edges; single sessions are only on the board",
    "graph.closedTrees": "Closed trees",
    "graph.meta": "{n} sessions",
    "rep.none": "no report yet",
    "rep.unread": "report filed, not read by the sender yet: {f}",
    "rep.read": "the sender has read the report: {f}",
    "rep.changed": "the report changed after the sender read it: {f}",
    "rep.status": "status in the report: {s}",
    "rep.open": "click to open the report in the editor (does not mark it read)",
    "work.orch": "Orchestrator",
    "work.tip": "Belongs to: {t}",
    "work.orchTip": "Belongs to: Orchestrator (the chain claimed as the orchestrator, and the sessions it sent out that are not on another plan)",
    "work.alsoTip": "Also on: {t} (this link of the orchestrator chain declared it; it still belongs to the orchestrator)",
    "work.claimHint": "right-click \"Move to plan…\" or \"Set as orchestrator\" to change it",
    "work.noRoot": "Work root not found, plans are not shown",
    "work.noRootTip": "Cutlet Bro finds the work root from handoff file paths: a handoff under <root>/handoffs/ with a <root>/plans/ folder; failing that it reads {env}. Without a work root, handoffs and claims go to ~/.config/session-board/workroot/ on this machine; the board did not fall back to it here because that variable is set but is not a work root, or a handoff file sits under another handoffs/ folder, which looks like a work root the board could not work out.",
    "claim.noScript": "The claim script ({script}) is not in any workspace folder, and it is what writes the claim",
    "claim.oldScript": "The claim script {script} has no {args} command, probably an old version: update the repository it lives in and try again",
    "claim.off": "The adapter config has no claim script (claim), so claiming is not offered here",
    "claim.cfgBroken": "The adapter config cannot be read, so the claim is refused: {e}",
    "claim.noRoot": "Work root not found, so there is nowhere to write the claim (see the note at the top of the board)",
    "claim.noPlans": "No plan files in {r}/plans/",
    "claim.noPlansLocal": "Without a work root, plans live in {r}/plans/ on this machine (file name NNN_<scope>_<description>.md, a # title on the first line), and there are none yet. Setting the orchestrator does not need a plan",
    "cfg.broken": "Adapter config unreadable",
    "cfg.brokenDim": "claiming off, defaults in use",
    "cfg.brokenTip": "Cutlet Bro cannot read its adapter config:\n{e}\n\nUntil it can, claiming (Set as orchestrator, Move to plan) is off and no plugins are loaded; everything else shows with defaults. Fix the file and the next refresh picks it up. The original text is also in the \"{ch}\" channel of the Output panel.",
    "claim.pick": "Move this session to which plan",
    "claim.current": "current",
    "claim.running": "Claiming…",
    "claim.failed": "Claim failed: {e}",
    "rep.missing": "the report file is gone",
    "verdict.tip": "judged: {v} · {r}",
    "verdict.tipBare": "judged: {v}",
    "verdict.pending": "pending: {p}",
    "open.headlessWarn": "This session is running headless in the background. If you send a message after opening it in the panel, two processes will write the same transcript and the history will fork. Consider waiting until it finishes.",
    "open.headlessGo": "Open anyway",
    "title.renameLost": "Your name \"{t}\" could not be held: we rewrote it 20 times and Claude Code put the old one back every time.\nThe CLI still holds the stale summary in memory — renaming once more on this row usually makes it stick.",
    "act.done": "close it · finished, or you are not going back. A session that handed off to the next one and did no more work closes on its own; anything else closes only when you hit this. Just a label, deletes nothing",
    "act.undone": "remove the ENDED label (session itself untouched)",
    "act.doneToast": "Closed “{t}”", "act.undo": "Undo",
    "act.doneCell": "you marked this ended — it was \"{s}\" when you hit ✓. Hit ✓ again to undo · archivable after {d}d",
    "sel.btn": "{n} selected",
    "sel.none": "Ctrl-click (Cmd-click on Mac) to select sessions, Shift-click for a range, then click here to act on them", "sel.pick": "What to do with the {n} selected sessions?",
    "sel.done": "mark ended", "sel.doneDesc": "archivable; clears the paused mark",
    "sel.group": "add to group", "sel.groupDesc": "put the blocks of the selected sessions in one group",
    "sel.groupOk": "Grouped into “{t}”: {n} rows selected, {m} sessions by block", "sel.groupCleared": "Removed from group: {n} rows selected, {m} sessions by block",
    "sel.groupSkip": ", skipped {k} in the Orchestrator section", "sel.groupNone": "All selected sessions are in the Orchestrator section, which doesn't follow groups",
    "sel.pickSearch": "{n} sessions (no grouping in search results: they hold only the matching rows, not whole blocks)",
    "sel.clear": "deselect all", "sel.clearDesc": "clear the {n} selected; the sessions themselves are untouched",
    "sel.trash": "delete", "sel.trashDesc": "move to .trash (recoverable). Running sessions are skipped",
    "sel.trashConfirm": "Delete the {n} selected sessions?",
    "sel.trashDetail": "Moved to ~/.claude/projects/.trash/, recoverable. Running sessions are skipped automatically.",
    "sel.trashLive": "{k} of them look alive and will be skipped (deleting a live session's transcript does not stop it — it just fragments the history).",
    "sel.trashYes": "Delete {n}", "sel.ok": "Done: {n} sessions",
    "sel.okSkipped": "Done: {n} sessions, skipped {k} still running",
    "sel.fail": "bulk op failed: {e}",
    "cleanup.confirmTwo": "Archive long-untouched sessions:\n\n[CLOSED — ✓, handed off, report read or judged done] older than {d}d: {n}\n{list}\n\n[merely COLD — you never said] older than {dm}d: {nm} (not included by default)\n{listm}",
    "cleanup.yesManual": "Archive only the {n} closed", "cleanup.yesBoth": "Archive both ({n})",
    "bar.est": "est.", "bar.tzLocal": "this machine's timezone", "bar.estWhy.none": "no billing source is available", "bar.estWhy.failed": "the billing source is there, but this query failed (error or timeout)", "bar.estWhy.nodata": "the billing source answered, but its bill has no usage for this period yet — the week may have just reset, or billing may be lagging. Estimating from local transcripts until the bill posts",
    "bar.realTip": "Real bill (reported by the billing source, not an estimate)\n\n{weekLine}\n{req} requests · today ${today}\nThis week's split: {split}\n\n{stale}The board caches for 120s and the billing source may cache on its own too — so this can lag the bill by a few minutes. That's expected.",
    "bar.weekLine": "Used this week ${cost} / weekly limit ${budget} = {pct}%\n{balance}",
    "cost.unregisteredPool": "Unregistered pool",
    "cost.balanceUnknown": "Balance unknown",
    "cost.personal": "Own",
    "cost.alt": "Alt {n}",
    "cost.show": "Show details",
    "cost.hide": "Hide details",
    "cost.enough": "Enough until Monday",
    "cost.used": "Used up",
    "cost.runsOut": "Runs out around {at}",
    "cost.offline": "Offline for {n} min",
    "cost.offlineUnknown": "Exit offline",
    "cost.starting": "Billing just started",
    "cost.connecting": "Connecting",
    "cost.runway": "In usage order, runs out around {at}",
    "cost.runwayEnough": "In usage order, enough until Monday",
    "cost.configError": "Routing config error",
    "cost.paused": "Paused",
    "cost.retired": "Retired",
    "cost.expired": "Expired",
    "cost.pending": "Not started",
    "cost.unused": "Unused",
    "cost.noSessions": "No sessions",
    "cost.container": "Sessions in this container",
    "cost.orchestrator": "Orchestrator",
    "cost.overflow": "Overflow #{n}",
    "cost.sessions": " ({n} sessions in 1h)",
    "cost.over": "${n} over",
    "cost.today": "Today ${n}",
    "cost.reset": "Resets Mon 08:00 (Beijing time)",
    "cost.count": "{n} pools: ",
    "cost.stateCount": "{n} {state}",
    "cost.restEnough": "Others have enough until Monday",
    "cost.allEnough": "All have enough until Monday",
    "cost.weekStarted": "Week just started",
    "cost.asOfOffline": "Amount as of disconnection",
    "cost.peers": "{n} peers",
    "cost.expiryDays": "Expires in {n} days",
    "cost.total": "{amount} this week",
    "cost.resetShort": "resets Mon 08:00",
    "cost.h.runsOut": "{name} runs out ~{at}",
    "cost.h.used": "{name} used up",
    "cost.h.state": "{name} {state}",
    "cost.h.incomplete": "{name} reading incomplete",
    "cost.totalTip": "Spend across all accounts this week: {amount}. Each account has its own weekly allowance; this only adds up spend",
    "cost.partialTip": "Some accounts have incomplete or stale readings, so the total is a lower bound",
    "cost.ownLocalTip": "Includes ${n} from this env: its account region is not recognised, so it is counted to your own account from this env's bill",
    "cost.missingEnvs": "{n} envs unread",
    "envs.main": "main", "envs.wing": "{r} peer",
    "envs.loadTip": "Workload per container, one row each: status dot, name, line slots, running lines, CPU and memory, lockdown\nOne slot per line: blue is Claude Code, purple is Codex, a grey slot is still free; counts are split by colour, so 1+1/8 is 1 Claude line and 1 Codex line out of 8\nStatus dot: green online, hollow for a stale or missing snapshot, yellow when it idles out or locks within half an hour, red once locked\nSpend is counted per paying account, in the account block above",
    "bar.remaining": "Remaining ${amount}", "bar.overBudget": "Over budget ${amount}",
    "bar.remainingMax": "At most ${amount} remaining", "bar.overBudgetMin": "At least ${amount} over budget",
    "bar.budgetUnknown": "Weekly limit unknown",
    "bar.weekLineNoBudget": "Recorded this week ${cost} (Weekly limit unknown)",
    "bar.budgetHelp": "Your weekly limit depends on your assigned tier. Your limit is unavailable; the fallback is not an allowance. Search VS Code settings for cutletBro.budgetUsd and enter your verified weekly limit in USD.",
    "bar.kMeasured": " (measured {km}, back-solved from weekly-budget cap events, +/-0.02)",
    "bar.kUncal": " (no calibration date)",
    "bar.noSplit": "(no per-tool split returned this time)",
    "bar.staleTip": "⚠ This is the LAST bill snapshot that succeeded: this query failed, so it is being reused.\nA stale real bill beats a fresh estimate, which is why it did not fall back to estimate mode.\n\n",
    "bar.splitLine": "\nThis week's split: {split}",
    "bar.poolLine": "\nBilling pool: {pool} (counted since {since}; grouped by the current billing pool)",
    "bar.hourCacheLine": "\n1-hour cache writes ${cw1h}: the gateway does not bill them, so they are left out (verified against the 10-31 cap event)",
    "bar.modelHead": "\n\nThis environment by model (same basis as the reading, adds up to its ${total}):",
    "envs.modelHead": "\nBy model (adds up to ${total}):",
    "bar.modelLine": "\n  {name}  ${cost} ({pct}%)",
    "bar.modelTok": "\n    input {i} · output {o} · cache writes 1h {cw1h}, 5m {cw5m} · cache reads {cr}",
    "bar.estTip": "ESTIMATE, not a bill — {why},\nso this is computed from local transcripts: four token classes x the official price table.\n\n{weekLine}\nList price on the gateway basis ${list} x calibration K={k}{kNote}{hourCacheLine}\nPrice table updated: {pt}\nThis week's window: from {ws} (tz {tz}){poolLine}\nThis week's usage: {tok} tok{splitLine}{modelLines}{tail}\n\nPanel knobs: settings cutletBro.costK / budgetUsd / weekTz\nCLI knobs: CUTLET_COST_K / CUTLET_BUDGET_USD / CUTLET_WEEK_TZ\n(The default K comes from the billing plugin and was calibrated on the weekly-budget cap events of one machine; other machines have not been measured. Without a billing plugin K=1. To measure your own, run demos/cutlet-bro/scripts/calibrate_cost_k.py from the source repo (it is not shipped with the extension); do not \"correct\" it by reconciling multi-day bill totals — that measures the price ratio, while this value is price ratio / coverage)",
    "vg.headless": "headless (SDK)",
    "vg.tip": "a derived group, never persisted. Assign the session to any group to move it out.",
    "vg.headlessTip": "One-shot sessions started through the SDK channel — not conversations you opened, and not subagents.\n"
      + "A typical source is a meeting-transcription tool: every finished transcription spins up a Claude to write the minutes, which is why the titles are meeting topics.\n"
      + "There is nothing here for you to take over, so it is collapsed by default.",
    "sec.done": "closed — you hit ✓, handed off, report read, or judged done",
    "sec.doneTip": "Sessions you hit ✓ on, sessions that handed off to the next one and did no more work, branches whose \"done\" report was read, and sessions an out-of-session judge read after they had stopped for two hours and found done (hover the title for the reason). Nothing lands here just for being quiet a long time.",
    "sec.inactive": "inactive — over {d} days",
    "sec.inactiveTip": "Sessions with no new message for over {d} days, never marked ✓ by you, and not open anywhere are tucked here automatically, like the official sidebar does. They are only tucked away; no files are touched.\nTalking to one, grouping it, or hitting ✓ moves it out. Change the number of days in the cutletBro.foldInactiveDays setting; 0 turns this off.",
    "wt.badge": "Works in worktree \"{t}\" — the session root is still this workspace,\nso resume works and no graft is needed.\n(This records the last tree it stepped into, not necessarily where it is right now.)",
    "wt.badgeHome": "Lives in worktree \"{t}\" — its transcript is not under this workspace's project dir,\nso resume from this window won't find it; ⤵ graft a copy first.\n(This is a property of the row, independent of which group you put it in.)",
    "wt.badgeBoth": "Works in worktree \"{t}\"; its transcript lives in a different tree \"{h}\",\nso resume from this window won't find it; ⤵ graft a copy first.",
    "wt.away": "This session lives in {f}.\nThis window's Claude panel only looks for sessions in the first folder {r} and its worktrees, so opening it here shows an empty tab.\nClicking this row opens it in the {n} window, opening that window if there isn't one.",
    "wt.awayUnknown": "This session's transcript is under project dir {d}, but no matching folder was found (it may have been removed or moved). It can't be opened from this window.",
    "wt.awayElse": "elsewhere",
    "open.awayGo": "Opened \"{t}\" in the {n} window. If it didn't open by itself, click it again in Cutlet Bro over there.",
    "open.awayNoHandoff": "Opened the {n} window but couldn't hand the session over ({e}); click \"{t}\" again in Cutlet Bro over there.",
    "open.awayFail": "Couldn't open the {n} window: {e}",
    "open.awayNone": "No folder found for \"{t}\" (project dir {d}; it may have been removed or moved). It can't be opened from this window.",
    "open.awayCopy": "Copy session ID",
    "open.awayMismatch": "Another window handed over \"{t}\", but this window's first folder {r} is not where it lives (project dir {d}), so it was not opened.",
    "act.graft": "graft into this workspace (copy, so you can resume it here)",
    "graft.confirm": "Copy \"{t}\" into this workspace?",
    "graft.detail": "The file in the worktree stays put; what you get here is a ONE-OFF SNAPSHOT.\n\nNOTE: If the original session is still running it keeps writing to the original file and this snapshot will NOT update; continuing on both sides forks the conversation.",
    "graft.yes": "Copy it", "graft.ok": "Grafted — resume it here after refresh",
    "graft.fail": "graft failed: {e}", "graft.noWs": "no workspace open, nowhere to graft",
    "col.state": "state", "col.title": "title", "col.branch": "branch", "col.proj": "project", "col.uuid": "UUID",
    "col.mem": "mem", "col.cpu": "CPU", "col.ago": "ago", "col.total": "total", "col.ctx": "ctx",
    "engine.count": "{e} {n} sessions",
    "engine.countOne": "{e} {n} session",
    "engine.codexNativeTip": "Codex session: click to open the original chat.",
    "engine.codexTip": "Codex line: no transcript; open its report.\nRun directory: {dir}",
    "engine.codexRemoteTip": "Codex line: remote rows show status only; reports open in the source environment. Run paths are omitted.",
    "engine.dshTip": "dsh session: this VS Code adapter has no native UI route.",
    "engine.unverifiedTip": "Native UI availability is checked before opening.",
    "avatar.reopen": "Pet folders changed: run Reload Window before the Cutlet Bro board can load images from the new folders.",
    "engine.noDir": "not recorded; remote rows omit paths",
    "engine.ownCost": "own ≈${cost}",
    "engine.ownUnknown": "own cost unavailable",
    "engine.ownTip": "Own usage is estimated at public list prices. The pilot workspace has no bill; it does not count toward the weekly budget. Only materialized, finished lines are summed. Running lines and missing usage are excluded; an unpriced model leaves the estimate unavailable.",
    "bar.engineWeekLabel": "Weekly engine usage",
    "bar.engineWeek": "Weekly engine usage (from {ws}, tz {tz})\nClaude Code: {ccTokens} tokens; input {ccInput}, cache reads {ccCached}, cache writes {ccWrite}, output {ccOutput}; list-price estimate {ccCost}.\nCodex: {cxTokens} tokens; input {cxInput} (including cached {cxCached}), output {cxOutput}; public list-price estimate {cxCost}.\nClaude Code counts local records in the current billing pool, without the budget calibration factor. Codex counts finished lines only. The pilot workspace has no bill; Codex does not count toward the weekly budget. Excludes {running} running lines.{missing}{unknown}\nAmounts are shown separately, without a combined total across engines.",
    "bar.engineWeekMissing": "\n{n} finished lines lack complete usage. Codex cost is unavailable; token counts cover recorded usage only.",
    "bar.engineWeekUnknown": "\nUnpriced models: {models}; Codex cost is unavailable.",
    "engine.costTip": "Counts are unique sessions in this section, including closed and folded rows. Claude Code: this week's local transcript estimate at list price. Codex: cumulative pipeline Claude calls from the pipeline result, possibly across weeks; excludes Codex quota. Only recorded costs are summed; an entirely missing cost shows no dollar figure. Do not add these to the top bar's weekly bill.",
    "col.cost": "cost",
    "col.costTip": "This session's spend this week in the current billing pool, estimated at Anthropic list price (not your gateway's contracted rate). Counts transcripts on this machine only and excludes context-compaction requests (they are not written to the transcript).\nA grafted session shows the same figure on two rows — do not sum this column.",
    "act.group": "group (tag it)", "act.groupPrompt": "Assign session to a group (empty = ungroup)",
    "act.groupOk": "Grouped into “{t}”", "act.groupCleared": "Removed from group", "act.groupFail": "Group failed: {e}",
    "act.groupOkN": "Grouped into “{t}”, with the {m} sessions of its block", "act.groupClearedN": "Removed from group, with the {m} sessions of its block",
    "act.groupOffOrch": "The Orchestrator section stays pinned on top; its sessions don't follow groups",
    "act.groupOffSearch": "Search results hold only the matching rows, not whole blocks; clear the search to group",
    "act.groupShort": "wrote {n} of {m}",
    "group.ungrouped": "Ungrouped",
    "act.columns": "columns", "act.columnsTip": "Choose which columns to show (checked = shown)",
    "act.columnsHint": "Press Enter or click OK to save — clicking away discards it",
    "cols.fail": "Column setting was NOT saved: {e}\nUsually a syntax error in settings.json, or the file is read-only. Fix it and pick again.",
    "cols.shadowed": "Column setting was written but has no effect — a higher-precedence scope overrides it. Actually in effect: {c}",
    "bar.budget": "token", "bar.mem": "ram", "bar.week": "wk", "bar.today": "today",
    "bar.spend": "week spend",
    "envs.label": "envs", "envs.at": "snap {at}", "envs.noSnap": "no snapshot yet", "envs.self": "This environment",
    "envs.peer": "Peer", "envs.selfShort": "this env",
    "envs.selfLoadTip": "Main container (this env) {id}\nCPU {cpu} · RAM {mem} · disk {disk}\nDispatched processes: Claude Code {c} + Codex {x}{cap}{codex}",
    "envs.labelTip": "One row per environment: status dot, name, billing pool, line slots, running/usable, peer load and lockdown, week spend\nOne slot per line: blue is Claude Code, purple is Codex, a grey slot is still free; a stale row shows how old its snapshot is instead of slots and is greyed out\nStatus dot: green online, hollow for a stale or missing snapshot, yellow when it idles out or locks within half an hour, red once locked\nThe weekly allowance is counted per pool: your own account is one pool with a weekly limit from your bill or verified setting (shared by US and EU); each model exit is a pool of its own, with the allowance set in the route config; {poolNote}\nA pool shown as →Account means the environment reports no billing pool and its spend is counted in this environment's pool (may overcount); n/a with uncounted means none of its spend is in any pool this week",
    "envs.tip": "{who} {id}\nSnapshot {at} (every {every} min){stale}\nLines: Claude Code {c} + Codex {x}{cap}{codex}{load}{life}{stop}\nWeek spend is computed by that environment with its own price table{est}{total}",
    "envs.est": " (estimate)", "envs.staleTip": "\nNot updated for more than three heartbeats; the readings may be out of date",
    "envs.cap": ", cap {n} (Claude Code {cc}, Codex {cx})", "envs.noCodex": "\nCodex is not set up; Claude Code lines only",
    "envs.load": "\ncpu {cpu} · ram {mem}", "envs.life": "\nExpires {d}, {left}", "envs.locked": "\nExpired on {d}",
    "envs.lifeLegacy": "\nEstimated from legacy lockdown_at (creation time unavailable)",
    "envs.stop": "\nExpected to idle out at {at}", "envs.claudeOnly": "no Codex",
    "envs.pool": "{p}", "envs.poolUnknown": "n/a", "envs.lifeIn": "expires · {left}", "envs.lifeDays": "{n}d", "envs.lifeHours": "{n}h",
    "envs.agoMin": "{n}m ago", "envs.agoHour": "{n}h ago", "envs.agoDay": "{n}d ago",
    "envs.into": "→{p}", "envs.intoTip": "\nNo billing pool reported; this week's spend is counted in this environment's pool ({pool}), may overcount",
    "envs.uncounted": "uncounted", "envs.lowerBound": "≥",
    "envs.lowerTip": "\nIncludes a stale environment as of its snapshot; the real figure can only be higher",
    "envs.poolTip": "\nBilling region: {pool}", "envs.poolNone": "not reported (older snapshot, or unrecognised)",
    "envs.byPool": "\nCounted this week per pool: {list}", "envs.notInPool": "\nThis week's spend is in no pool ({why})",
    "envs.notInPoolWhy": "the snapshot is not from this week, or the basis differs",
    "envs.psum": "{p} pool", "envs.psumTip": "{p} pool ({pool}) this week ${cost} / ${budget}, {pct}\n{balance}\n{lines}",
    "envs.legendC": "Claude", "envs.legendX": "Codex",
    "bar.poolLabel": "{p}", "bar.perWeek": "/wk", "bar.poolLabelTip": "The bar and amount at the top are the {p} pool ({pool}) total for this week: this environment plus peers in the same pool; other pools are on the last row of envs",
    "envs.noSnapTip": "{who} {id}\nThe locally fetched origin/orch-bus of the private repo has no environment file for it yet",
    "envs.selfTip": "This environment {id}\nThis environment uses the board's current readings: week spend is the local amount before the total; CPU, RAM and disk are on the row above\nDispatched processes: Claude Code {c} + Codex {x}{cap}{codex}{snap}",
    "envs.selfSnap": "\nPeers see the snapshot from {at}",
    "bar.envSum": "\n\nWeek total = the sum of what each environment computed for itself (per-row cost never crosses machines):\n{lines}{why}",
    "bar.envPools": "\n\nWeek totals per billing pool (sums of what each environment computed for itself; the bar counts only the {p} pool this environment is in):\n{lines}{why}",
    "envs.poolNote": "the bar at the top counts only this environment's pool, the last row has the other pools' subtotals this week",
    "envs.poolNoteMulti": "the top draws one bar per pool, each counted on its own, and the last row keeps only the slot legend",
    "bar.envPoolsMulti": "\n\nWeek totals per billing pool (sums of what each environment computed for itself; the top draws one bar per pool, each counted on its own):\n{lines}{why}",
    "bar.poolsLabelTip": "One bar per billing pool at the top: your own account is one pool (since 2026-11-20 the US and EU regions share one weekly allowance), and each model exit pool is another. Each pool has its own weekly allowance, and a bar and its amount count only that pool's total this week (this environment's pool is this environment plus peers in the same pool). Pools are not added together and do not offset each other", "pool.account": "Account",
    "pool.exit": "Exit {id}", "pool.exitShort": "Exit",
    "billing.envsTip": "One row per environment: Runs on (region and environment) and Billed to (account or model exit pool) are separate columns. Hover for Ona account, runner, exit environment and weekly amounts per pool. Unreported pools are unattributed; missing weekly snapshots are unknown. {poolNote}",
    "billing.runsOn": "Runs on", "billing.billedTo": "Billed to", "billing.onaAccount": "Ona account",
    "billing.exitEnv": "Exit environment", "billing.exitAccount": "Exit Ona account", "billing.gateway": "Gateway",
    "billing.unattributed": "Unattributed", "billing.unattributedShort": "Unattr.", "billing.unknown": "Unknown",
    "billing.unreported": "Unreported", "billing.peerUnreported": "Unreported by peer", "billing.unregistered": "Unregistered",
    "billing.unregisteredIn": "Account pool incl. unregistered", "billing.unregisteredOf": "of which unregistered",
    "billing.snapshot": " (snapshot {at}, {age}h ago)",
    "bar.poolsSum": "Spend this week across the pools, added up: ${cost} (amounts only; each pool still has its own allowance)",
    "bar.envPoolHead": "{p} pool ({pool}) ${cost} / ${budget}", "bar.envUnknown": " (no pool written, counted in this one)",
    "bar.envSelf": " (this one)", "bar.envWhy": "\nNot added to the total: {why}",
    "bar.cpu": "cpu", "bar.disk": "disk", "bar.used": "used", "bar.avail": "free",
    "board.title": "Session Board", "board.click": "click a row to jump",
    "board.empty": "(no active sessions in window)",
    "board.loadFailed": "Board fetch timed out or failed; retrying. See the status bar.",
    "board.total": "{n} total", "sb.idle": "idle", "sb.loading": "loading…",
    "board.active": "active {n}", "disp.unread": "unread",
    "sum.none": "nothing active", "sum.colon": ": ",
    "lines.criterion": "Counts dispatched lines with a live process, including VS Code tab takeovers and processes waiting for input; excludes orchestrator sessions and sessions opened independently. Completed idle tabs still count while their processes remain alive.",
    "lines.unknown": "Running line count is unknown: a usable matching reading is unavailable.",
    "sum.runningTip": "Run counts only this environment and matches its top numerator exactly; peer readings and stale snapshots do not affect it. It is independent of active session counts; the chips are not additive.",
    "where.terminal": "Open in a terminal", "where.vscode": "Open in another VS Code window",
    "where.desktop": "Open in Claude Desktop", "where.other": "Open in another Claude process",
    "where.unknown": "In an unrecognized process", "where.remote": "On {env}", "where.none": "no process",
    "where.peer": "remote@{env}·a{n}", "where.peerSid": "peer session {sid}", "where.peerNone": "not claimed by the peer yet",
    "sb.err": "board fetch failed", "sb.errTip": "session_board.py failed. Check cutletBro.scriptPath.\nPath: {p}",
    "sb.why.buffer": "Cause: output exceeded the {mb} MB read limit (the board data grew), not a timeout; the extension needs an upgrade.",
    "sb.why.timeout": "Cause: aborted after {s} s (happens under heavy load); retrying automatically.",
    "sb.why.exit": "Cause: session_board.py failed to start or exited non-zero; run it in a terminal with the path above to see the error.",
    "sb.why.parse": "Cause: the output is not valid JSON; run it in a terminal with the path above to see the output.",
    "wire.unwired": "permission detection not wired",
    "wire.silent": "permission hook is silent",
    "wire.scope": "{n}/{m} projects",
    "wire.fix": "Fix it",
    "wire.unwiredTip": "Sessions stuck on a permission prompt show up as a green \"run\" — \"running a tool\" and \"waiting for you to approve\" look identical in the transcript, so the only signal is the Notification hook, and these **currently active** projects have not registered it:\n{list}\n\nRows marked ? are the ones that cannot be called. Projects with no running session stay out of this banner: \"no heartbeat\" there proves nobody is using them, not that the chain is broken.",
    "wire.silentTip": "These projects register the hook, yet you are working in them and no signal is arriving:\n{list}\n\nRewriting the same registration will not help — either the registered script is gone (the extension directory is version-stamped, so an upgrade renames it; this extension re-points the copies it can reach on startup), or python3 cannot run there. Click the button to see what can actually be done.",
    "wire.blindUnwired": "Cannot tell: this project's permission hook is not wired, so running vs waiting for your approval is indistinguishable",
    "wire.blindUnreadable": "Cannot tell: its registry record could not be validated (see --explain), so running vs waiting for your approval is indistinguishable",
    "wire.blindNoProc": "Cannot tell: its process can't be identified, so running vs waiting for your approval is indistinguishable",
    "wire.fixed": "Hook registration written to {files}. Hooks only take effect for **newly started sessions** — current ones are not retrofitted.",
    "wire.fixFail": "Could not write settings: {err}",
    "wire.healed": "The hook registration had been wiped (some platforms rewrite ~/.claude/settings.json on every login, Ona for one); it has been restored automatically.",
    "wire.repointed": "After the upgrade the old hook registration pointed at a directory that no longer exists; it has been re-pointed to the current version: {files}",
    "wire.why": "Why can't this be fixed?",
    "wire.repTitleWrote": "Hook registration written ({n} files)",
    "wire.repTitleNoop": "The registration was already there — nothing was changed",
    "wire.repTitleDry": "Nothing was written this time",
    "wire.repWrote": "Wrote these settings files:\n{list}",
    "wire.repNoWrite": "No settings file was written.",
    "wire.repCovered": "Projects covered this time (their workspace has its own copy, which the platform cannot touch):\n{list}",
    "wire.repUncovered": "Projects NOT covered:\n{list}\nThey are not inside any workspace folder you have open, so only the global {global} could reach them.",
    "wire.repGlobalDead": "And on this machine that global file **does not survive**: measured, it is overwritten wholesale seconds after being written (some platforms rewrite it for every new shell, Ona for one). So there is no reliable fix for those projects right now: add their directories to your workspace, or leave them alone (with no session running there they would not show up in this banner anyway).",
    "wire.repSilentStale": "These projects register a script that no longer exists (most likely an extension upgrade renamed the directory):\n{list}\nThis extension re-points the copies it can reach on startup; for the rest, click this button once from inside that project.",
    "wire.repSilentDead": "These registrations are correct and the script file is there, but no signal arrives — on that machine, run the registered command (python3 plus the session_toast_hook.py path) by hand and see whether python3 starts at all:\n{list}",
    "wire.repTail": "Hooks only take effect for **newly started sessions** — current ones are not retrofitted.",
    "remote.notLoggedIn": "Cutlet Bro: not logged in to Ona, so remote sessions cannot be fetched. Run `ona login` in a terminal.",
    "remote.staleRow": "⚠️ This source has had no fresh data for {n}s; the rows below are its last known state",
    "remote.channel": "Cutlet Bro · Multi-env",
    "remote.barLabel": "Remote",
    "remote.chipOk": "{name}: {n} sessions",
    "remote.chipDead": "{name}: no data; its rows have been removed from the table",
    "remote.none": "no sources",
    "remote.noneTip": "No usable remote environment was found. Common causes: the ona CLI is missing or not on PATH / you have not run `ona login` / none of the running environments has cutlet-bro installed. See the \"Cutlet Bro · Multi-env\" channel in the Output panel.",
    "remote.groupTip": "Sessions from the Ona environment \"{name}\". This group is derived from the source environment — you did not create it, so it cannot be renamed, deleted or reordered, and it disappears when the environment does. Its rows are read-only (not clickable, no checkbox, no inline actions).",
    "sb.tip": "{n} sessions · {need} need you — click for the full board",
    "sb.orch": "Desk {state} · Running {run} · Decisions {n}",
    "sb.orchAway": "away",
    "sb.humanNeed": " · Needs you {n} · {title}",
    "sb.orchTip": "{run} dispatched lines running · {n} decisions pending\n{need} sessions need you. Click to open the full board",
    "mates.needTrace": "Inline expansion needs agent-trace (deliberately not bundled, to avoid duplicating the SSOT). Set cutletBro.agentTracePath, or add a repository that contains demos/agent-trace/agent_trace.py to your workspace for auto-detection. The badge and the jump still work.",
    "mates.fetchFail": "Could not read collaboration data for this session (agent-trace too old, or parsing failed).",
    "mates.moreN": "{n} more — open the Agent Trace to see them all",
    "mates.openTrace": "Open in Agent Trace",
    "act.more": "more (rename / copy UUID / delete…)",
    "act.morePlaceholder": "pick an action",
    "act.rename": "rename", "act.delete": "delete this session NOW (moves to .trash, recoverable) — ✓ ENDED is only a label; this is what actually moves files", "act.liveNoDelete": "Session is running",
    "act.copyId": "copy session UUID (paste it straight into an agent)", "act.copyIdOk": "Session UUID copied: {t}",
    "act.selectRow": "select this row", "act.unselectRow": "deselect this row",
    "act.renamePrompt": "Rename this session", "act.renameOk": "Renamed to “{t}”", "act.renameFail": "Rename failed: {e}",
    "act.deleteConfirm": "Delete session “{t}”?", "act.deleteDetail": "Moves to ~/.claude/projects/.trash/ — recoverable by hand.",
    "act.deleteYes": "Move to trash", "act.deleteOk": "Deleted (moved to trash)", "act.deleteFail": "Delete failed: {e}",
    "mates.tipRan": "spawned {n} subagents (all finished). Click to open the Agent Trace",
    "loop.label": "timer",
    "pickup.superseded": "taken over",
    "pickup.supersededTip": "Broke off; a new session carries on its work: {r}",
    "pickup.queued": "queued",
    "pickup.queuedTip": "Broke off; queued to resume in the orchestrator's dispatch queue: {r}",
    "vg.scratch": "experiments & scratch",
    "vg.scratchTip": "Sessions working under /tmp with no recognizable owner (nested experiments, quick probes). Folded by default; assign a group once to move one out for good.",
    "loop.every": "repeat",
    "loop.badgeTip": "Timer: /loop is waiting for its next run at {at}. It is not waiting for you",
    "loop.everyTip": "Timer: recurring job{e}; the CLI did not give the next run time. It is not waiting for you",
    "bg.label": "bg",
    "bg.badgeTip": "Background: {n} command(s) running, the oldest for {d}. It will carry on by itself when they finish",
    "mates.tipMixed": "{r} subagents running, {n} spawned in total. Click to open the Agent Trace",
    "mates.tipUnknown": "this session spawned subagents (count unavailable). Click to open the Agent Trace",
    "grp.needTip": "{n} rows here need a look: perm?, asking, broken, stuck?, quiet? or unread",
    "version.tip": "Cutlet Bro version v{v}",
    "life.left": "Expires {d} · ", "life.days": "{n}d left", "life.hours": "{n}h left",
    "life.lt1h": "<1h left",
    "life.expired": "Env expired {d}",
    "life.tip": "Ona environment {created}expires at {at}{span}, {pct} used. Platform lock time: {lockdown}. "
      + "Migrate to a new environment before expiry.\n"
      + "Click: open a session that moves this container to a new one with a single command.",
    "life.prompt": "/ona-migrate move this container to a new one with a single command",
    "life.created": "created {c}, ",
    "life.span": " ({n} days after creation)",
    "life.unknown": "expiry?",
    "life.why.no-cli": "This is an Ona container, but neither the ona nor the gitpod CLI is on PATH, so the environment expiry is unavailable.",
    "life.why.cli-failed": "ona environment get returned nothing usable (error, timeout or unreadable output); retrying in 10 minutes.",
    "life.why.no-lockdown": "The platform reports no lock time (lockdownAt) for this environment: it may be exempt from the 4-week policy, or the API changed.",
    "life.why.other": "Environment expiry unavailable ({r}).",
    "life.label": "env",
    "life.expiredShort": "expired",
    "life.alert": "The Ona environment expires on {d}; move to a new container before then",
    "life.alertExpired": "The Ona environment expired on {d}",
    "life.migrateBtn": "Move to a new container",
    "life.sb": "env {left}",
    "life.sbExpired": "env expired",
    "life.sbTip": "The Ona environment expires at {at}. Platform lock time: {lockdown}. Click to open a session that moves this container to a new one with a single command",
    "life.notice": "Ona environment: {left}, expires on {d}. Move to a new container before then",
    "pat.sb": "PAT {left}",
    "pat.sbExpired": "PAT expired",
    "pat.sbTip": "Your Ona PAT (ONA_USER_PAT) expires at {at}. Click to open the Personal access tokens page on Ona, create a new one (Read & Write), then put it into the ONA_USER_PAT secret",
    "pat.notice": "Your Ona PAT (ONA_USER_PAT): {left}, expires on {d}. After that, commands that use it (gitpod user secret, migration and so on) fail with invalid access token; replace it before then",
    "pat.noticeExpired": "Your Ona PAT (ONA_USER_PAT) expired on {d}; commands that use it fail with invalid access token. Create a new PAT, then put it into the ONA_USER_PAT secret",
    "pat.renewBtn": "Open the PAT page",
  },
};
/** `fallback` 用于「这个键可能压根没定义」的场合（如按虚拟组 id 拼出来的
 *  `vg.<k>Tip`：只有 headless 有专属说明，将来新增的虚拟组默认退回通用 `vg.tip`）。
 *  **不传 fallback 时保持原行为**：找不到就返回 key 本身 —— 那是刻意的，键名出现在
 *  界面上比一句空白更容易被发现（`act.collab` 就是这么被抓到从没定义过的）。 */
function t(key: string, kw?: Record<string, string | number>, fallback?: string): string {
  let s = STR[lang()][key] ?? STR.en[key] ?? fallback ?? key;
  if (kw) for (const k of Object.keys(kw)) s = s.replace(`{${k}}`, String(kw[k]));
  return s;
}
function stateLabel(state: string): string {
  // 回落用**状态名本身**，不是 i18n 键。契约内的状态一律查得到（`test_contract_gate.py`
  // 钉着「两张表恰好覆盖契约，不多不少」），所以这条回落只可能被**远端比本机新**时的
  // 未知状态名走到 —— 那时显示 `FUTURE_STATE` 是一句人话，显示 `state.FUTURE_STATE`
  // 是一句机器话。（M6 刻意放行未知状态名，这是它的显示侧配套。）
  return t(`state.${state}`, undefined, state);
}
// 「停着」的四态：说完话在等你、你发了话没人应、你点过 ✓、判不出来。**全部状态判断只有这一张表**
// ：哪些行能显示未读橙点、没认出进程时哪些行不画点、没有注册表时哪些不算 busy、
// 顶栏「活跃」不数哪些 —— 四件事都从 `isIdle()` 来。其余五态（RUN / AWAIT_PERM / STALLED /
// THINKING_STALL / INTERRUPTED）永远画实心或环，不会因为没认出进程就消失。
// ⚠️ 这是【有意只取一部分】状态：省略了哪几个、为什么，登记在源仓
// `scripts/test_contract_gate.py`（测试不随扩展发布）的 SITES 里，键 `extension.ts::IDLE_STATES`。
// 改这一行就要去改那条登记，否则「声明 == 实算」对不上、CI 红。
const IDLE_STATES = new Set(["TAKEOVER", "PENDING", "DONE", "UNKNOWN"]);

/** 这一行是不是「停着」。提问框开着的 TAKEOVER（`awaiting_user`）**只在会话还活着时**算在等你：
 *  `awaiting_user` 只看 transcript 末项，停在提问框时被关掉的会话否则会永远亮蓝点、永远算活跃
 *  （官方的 waiting 必须有活进程）。AWAIT_PERM 不加这个条件 —— 没有注册表时它来自有 15 分钟
 *  时限的 hook 标记，自己会过期。契约外的状态名（远端前向兼容放行的）不属停着，照画实心。 */
export function isIdle(s: Session): boolean {
  // `Set.has` 不会穿到原型链上（`lookup()` 防的是对象字面量的裸下标），远端来的 state 直接查即可。
  if (!IDLE_STATES.has(s.state)) return false;
  if (s.state === "TAKEOVER" && s.awaiting_user && s.live) return false;
  return true;
}

/** /loop 在等下一次定时（0.11.22）。**标记不是状态**：状态仍是 TAKEOVER，只把状态词换成「定时」、
 *  不算该你动手（`needRow` / `summarize`）、标题旁挂 `loopBadge`；圆点、未读、排序都照旧。
 *  判据全在后端（`session_state.pick_wake`：当前进程设的、没过期、提问框没开），这里只认它回填的
 *  两个字段，不重算。远端行没有这两个字段（不在 scrub 白名单），写成显式排除。 */
/** 说完一轮、后台命令还在跑（0.11.23）。同定时是**标记不是状态**：状态词换成「后台」、不算该你动手、
 *  标题旁挂 `bgBadge`。判据全在后端（`session_state.pick_bg`：进程树里还活着、不监听端口、你最后一句话
 *  之后起的、不满 3 小时），这里只认它回填的两个字段。远端行没有这两个字段，写成显式排除。 */
export function bgWait(s: Session): boolean {
  return !s.__remote && s.state === "TAKEOVER" && (s.bg_cmds || 0) > 0 && (s.bg_since || 0) > 0;
}

export function timerWait(s: Session): boolean {
  return !s.__remote && s.state === "TAKEOVER" && ((s.wake_next_ts || 0) > 0 || !!s.wake_every);
}

/** 没有 CLI 注册表时的 busy 口径（官方 webview：一轮之内、弹权限框和提问框时都算 busy）。
 *  已中断不算：进程没了，那一轮已经不会再走完。 */
function busyByState(s: Session): boolean {
  return !isIdle(s) && s.state !== "INTERRUPTED";
}

/** 官方口径的 busy：有注册表记录时信它（busy 或 waiting），没有时按状态推。 */
export function isBusyNow(s: Session): boolean {
  if (s.cli_status) return s.cli_status === "busy" || s.cli_status === "waiting";
  return busyByState(s);
}

export type Where = "here" | "elsewhere" | "none";

/** 进程是本窗口扩展宿主起的、而且是官方扩展的交互会话（不是宿主里别的扩展用 SDK / `claude -p`
 *  起的无头进程 —— 那种 holder 是 other，官方给它画环）。argv 认出的老会话没有 holder，算。 */
function hostedHere(s: Session): boolean {
  return !s.__remote && !!s.pid && s.in_host === true
    && (s.cli_holder === "vscode" || !s.cli_holder);
}

/** 不靠认 tab 就知道它在别处活着：进程认得出但不是本窗口起的；或者认不出进程、但 transcript
 *  刚动过且状态表示有人在写。后一条只看 live 的话，Linux 上 pid=0 且 live 几乎都是**刚退出**的
 *  会话（关 tab、重载、崩溃），会多画两分钟灰环 / 红环。 */
function elsewhereByProcess(s: Session): boolean {
  if (s.__remote) return !!s.live;
  if (s.peer) return busyByState(s);   // 外派线：对端在跑就算「在别处」
  if (s.pid) return !hostedHere(s);
  return !!s.live && busyByState(s);
}

/** 这一行开在哪：本窗口 / 别处 / 哪都没在跑。`boundHere` = 本窗口有它的 tab（重载后还没启动的
 *  tab 也算，官方侧边栏对它们照样画实心）。 */
export function whereOf(s: Session, boundHere: (sid: string) => boolean): Where {
  if (s.__remote) return s.live ? "elsewhere" : "none";
  if (s.peer) return elsewhereByProcess(s) ? "elsewhere" : "none";
  if (s.pid) return hostedHere(s) ? "here" : "elsewhere";
  if (boundHere(s.session_id)) return "here";
  return elsewhereByProcess(s) ? "elsewhere" : "none";
}

/** 空心环的 tooltip 后半句：开在哪。holder 来自 CLI 注册表（`entrypoint` / `kind` 的映射，Python 侧算好）。 */
/** 外派线的「在哪」：「远端@01a1a975·a2 · 对端会话 <ID>」（0.58.0，写法同 spawn-session.py status）。 */
export function peerWhere(s: Session): string {
  const p = s.peer!;
  const at = t("where.peer", { env: (p.env || "?").slice(0, 8), n: String(p.attempt || 1) });
  return `${at} · ${p.session ? t("where.peerSid", { sid: p.session }) : t("where.peerNone")}`;
}

function holderText(s: Session): string {
  if (s.__remote) return t("where.remote", { env: s.__envName || "?" });
  if (s.peer) return peerWhere(s);
  switch (s.cli_holder) {
    case "terminal": return t("where.terminal");
    case "vscode": return t("where.vscode");
    case "desktop": return t("where.desktop");
    case "other": return t("where.other");
    default: return t("where.unknown");
  }
}

// —— 未读与认 tab 的运行时状态（activate 时接上；测试里经下面两个 setter 换掉）——
let unreadLookup: (sid: string) => boolean = () => false;
let tabBindings = new Map<string, Binding>();
/** 测试与 activate 用：未读从哪查。 */
export function setUnreadLookup(fn: (sid: string) => boolean): void { unreadLookup = fn; }
/** 测试与 activate 用：本帧认出来的 tab ↔ 会话。 */
export function setTabBindings(b: Map<string, Binding>): void { tabBindings = b; }

// —— harness的形象（0.71.0，规则在 harnessAvatar.ts）——
// 本机文件路径 → webview地址的转换只有主看板有（resolveWebviewView 装上）。测试与 ui-states 离线渲染
// 不装，头像就不出，基线与旧版逐字相同，不靠环境里有没有桌宠。
let avatarUri: ((file: string) => string) | undefined;
/** 装转换时webview放行的目录；不在这些目录里的图不出（设置改了、看板还没重开）。 */
let avatarAllowed: string[] = [];
let avatarCache: { at: number; map: Map<string, Avatar | undefined> } | undefined;
let avatarLog: vscode.OutputChannel | undefined;
const avatarLogged = new Set<string>();
/** 测试与 resolveWebviewView 用：装上（或撤掉）地址转换与放行目录。 */
export function setAvatarUri(fn: ((file: string) => string) | undefined, allowed: string[] = []): void {
  avatarUri = fn; avatarAllowed = allowed; avatarCache = undefined;
}
function avatarOverrides(): Record<string, unknown> {
  const v = vscode.workspace.getConfiguration("cutletBro").get("harnessAvatars");
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
function avatarFor(engine: string): Avatar | undefined {
  const now = Date.now();
  if (!avatarCache || now - avatarCache.at > 60_000) avatarCache = { at: now, map: new Map() };
  const m = avatarCache.map;
  if (!m.has(engine)) {
    m.set(engine, resolveAvatar(engine, {
      home: codexHome(), overrides: avatarOverrides(),
      log: (msg) => {
        if (avatarLogged.has(msg)) return;
        avatarLogged.add(msg);
        (avatarLog ??= vscode.window.createOutputChannel("Cutlet Bro · avatars")).appendLine(msg);
      },
    }));
  }
  return m.get(engine);
}
/** 会话行的头像；没装转换、远端行、没找到形象、图不在放行目录里都返回空串。 */
function avatarHtml(s: Session, e: string): string {
  if (!avatarUri || s.__remote) return "";
  const av = avatarFor(e);
  if (!av || !avatarAllowed.some((d) => av.file.startsWith(d.endsWith(path.sep) ? d : d + path.sep))) return "";
  let url: string;
  try { url = avatarUri(av.file); } catch { return ""; }
  const label = `${ENGINE_NAMES[e as Engine] || e} · ${av.name}`;
  return `<span class="engine-av" role="img" aria-label="${esc(label)}" title="${esc(label)}" style="${esc(avatarStyle(av, s.state, url, 16))}"></span>`;
}

/** 这一行此刻显示未读：本机行、停着、未读查询认它。渲染时现查、不在行上打标记，
 *  切回tab清掉未读之后用同一份看板数据重画，橙点当场褪掉。在跑、在等你的行照常显示
 *  那两种状态，未读标记留着，停下之后再显示。 */
export function showsUnread(s: Session): boolean {
  return !s.__remote && isIdle(s) && unreadLookup(s.session_id);
}

/** 开在本窗口：「本窗口有没有它的tab」只看本帧绑定表里有没有这个会话，不看绑定的内容；
 *  远端行恒为假。 */
export function openHere(s: Session): boolean {
  return whereOf(s, (sid) => tabBindings.has(sid)) === "here";
}

/** 圆点的类与 tooltip。CSS 只认这些类（见样式表里 `td.state .dot.<类>` 那几条）：
 *    `dot unread` 橙、`dot ring` / `dot ring idle` 空心环（不在本窗口；哪都没在跑的停着态也画灰环，0.14.1）、
 *    `dot idle` 灰、`dot` 实心状态色。 */
export function dotSpec(s: Session): { cls: string; title: string; label: string } {
  const idle = isIdle(s);
  if (showsUnread(s)) return { cls: "dot unread", title: t("disp.unread"), label: t("disp.unread") };
  // 未读优先于定时：每一轮跑完都有新内容，那一刻「你还没看」比「它在等闹钟」更该说。
  // 定时与后台都在时说定时（它带着下次时刻），后台的角标照常挂着。
  const timer = timerWait(s);
  const bg = !timer && bgWait(s);
  // 断线有人接（0.57.0）：后端已把它覆盖成 TAKEOVER，这里说清是被接替了还是在排队续跑，tooltip 给接手的会话或定时器
  const pk = s.pickup === "superseded" || s.pickup === "queued" ? s.pickup : "";
  const label = pk ? t(`pickup.${pk}`) : timer ? t("loop.label") : bg ? t("bg.label") : stateLabel(s.state);
  const tip = pk ? t(`pickup.${pk}Tip`, { r: pk === "queued" ? s.queued_by || "" : (s.superseded_by || "").slice(0, 8) })
    : timer ? loopTip(s, envTz()) : bg ? bgTip(s) : label + waitText(s);
  const where = whereOf(s, (sid) => tabBindings.has(sid));
  if (where === "elsewhere") {
    return { cls: idle ? "dot ring idle" : "dot ring", title: `${tip} · ${holderText(s)}`, label };
  }
  if (where === "none") return idle ? { cls: "dot ring idle", title: `${tip} · ${s.peer ? peerWhere(s) : t("where.none")}`, label }
    : { cls: "dot", title: s.peer ? `${tip} · ${peerWhere(s)}` : tip, label };
  return { cls: idle ? "dot idle" : "dot", title: tip, label };
}

/** 圆点 tooltip 的后半句：它此刻卡在什么上。
 *
 * 只在 `isBusyNow` 时给 —— 停下来的行身上那个 `pending_tool` 多半是上一轮被杀掉时留下的，
 * 写出来就是在说一件已经不存在的事。**不按状态名分支**（不新增状态名字面量）：有没回结果的
 * 工具就写工具，没有就写注册表的 `waitingFor` 原文。远端行两个字段都没有，自然是空串。 */
export function waitText(s: Session): string {
  if (s.__remote || !isBusyNow(s)) return "";
  const p = s.pending_tool;
  if (p && p.name) return ` · ${p.name}${p.brief ? `: ${p.brief}` : ""}`;
  return s.cli_waiting_for ? ` · ${s.cli_waiting_for}` : "";
}

// ── 接力链————————————————————————————————————————
// 链是后端派生的（`derive_chains`），前端只把无头的那几棒挪到链所在的段（`chainAnchors`）；
// 链在段里怎么排、前几棒怎么收起，0.13.0 起归车道图（见下面「车道图」那节）。
// **收起不是隐藏会话**：没了结、在跑、例外字形、本窗口开着或搜索命中的那几棒露出（内部备忘）。

/** 这一行算不算链成员。远端行没有链字段，天然为假。 */
function chained(s: Session): boolean {
  return !s.__remote && !!s.chain_id && (s.chain_len ?? 0) >= 2;
}

/** 无头链成员 → 它该跟着显示的那个非无头成员。
 *
 *  后端把 `sdk-cli` 会话和别的会话用 `claude -p` 开的会话归进「无头」虚拟组（分段与远端丢弃按`virtual_group`判；提醒按`handler`判）。这样的会话读交接文件开场、接进一条链时，显示时让它
 *  回到父会话那一段，不然一条链被拆在表头和表尾。auto-handoff 的子会话刻意保留父会话的
 *  claude-vscode、首条消息又带「上一棒会话」，后端不把它归进无头组，碰不到这里。锚点顺着 `chain_parent` 往上找最近的非无头祖先，找不到再退到链里
 *  任一非无头成员；一个都没有就留在无头组里，照样成块。 */
export function chainAnchors(sessions: Session[]): Map<string, Session> {
  const bySid = new Map<string, Session>();
  const byChain = new Map<string, Session[]>();
  for (const s of sessions) {
    if (!chained(s)) continue;
    bySid.set(s.session_id, s);
    const arr = byChain.get(s.chain_id!) || [];
    arr.push(s);
    byChain.set(s.chain_id!, arr);
  }
  const headless = (s: Session) => (s.virtual_group || "") === "headless" && !(s.group || "").trim();
  const out = new Map<string, Session>();
  for (const s of bySid.values()) {
    if (!headless(s)) continue;
    let p = bySid.get(s.chain_parent || "");
    const seen = new Set<string>([s.session_id]);
    while (p && headless(p) && !seen.has(p.session_id)) {
      seen.add(p.session_id);
      p = bySid.get(p.chain_parent || "");
    }
    const anchor = p && !headless(p) ? p : (byChain.get(s.chain_id!) || []).find((x) => !headless(x));
    if (anchor) out.set(s.session_id, anchor);
  }
  return out;
}

/** 链里这一棒有没有事要你看：未读，或落在「画字形的例外状态」里（等授权、提问框开着、
 *  已中断、卡住）。**不用 `needRow`**：它把活着的 TAKEOVER 也算进去，而那占九成五的行 ——
 *  交接出去的上一棒说完话停在那儿，正是这种状态，拿它当判据就什么都收不起来。
 *  复用 `rowGlyph` 的名单，不另写状态名。 */
export function chainAttention(s: Session): boolean {
  return showsUnread(s) || rowGlyph(s) !== "";
}

/** 收起来的：已了结（点过 ✓，或交接完 —— 后端判，见 session_state.py 的 `closed_by_handoff`）
 *  或 ⏸（静音）。前端不另判交接：0.11.6 起的 `handedOver()` 在 0.11.13 删掉，判据收回后端，
 *  这里只认 `bucket`。 */
function isClosed(s: Session): boolean {
  return s.bucket === "done" || !!s.manual_done;
}

/** 这一行有没有活进程。**唯一判据是后端给的 `live`**（有进程，或 transcript 两分钟内写过），
 *  缺字段时才退到 pid —— 不要自己拿 pid 或 state 再算一遍：pid=0 的活会话（新开、非 resume）
 *  正是 P0 的根源。远端行没有 pid，缺字段时判成「不活」，那是安全的方向（远端行禁掉了所有写操作）。 */
export function isLive(s: Session): boolean {
  return s.live ?? (s.pid ?? 0) > 0;
}

/** 收起时也不许藏的链成员。**只收已了结（✓ 或交接完）和 ⏸ 的那几棒**：没收尾的活
 * 不藏 —— 这是 0.7.0 取消「冷」折叠带时的同一条理由（「规进去了影响我收尾」）。交接完的上一棒
 * 不算「没收尾」：它说完话停着，活已经在下一棒手里。0.11.5 之前只认 ✓ / ⏸，于是自动交接
 * 出来的链几乎永远收不起来；
 * 0.11.6 在前端补了一条「有下一棒 + 没活进程」，0.11.13 改由后端判「下一棒开场后没再干活」，
 * 到这里已经是 `bucket: "done"`。
 * 有事要你看、在跑的即便收过也露着；上一棒的标签页在本窗口开着（openHere）也露着；
 * 搜索帧里一律不藏。 */
export function chainPinned(s: Session): boolean {
  return !isClosed(s) || rowGlyph(s) !== "" || isBusyNow(s) || openHere(s)
    || !!searchQuery;
}

/** 后台正在无头跑的会话：面板里打开它再发消息，两个进程会写同一份 transcript。 */
export function headlessRunning(s: Session | undefined): boolean {
  return !!s && !s.__remote && s.entrypoint === "sdk-cli" && isBusyNow(s);
}

/** 每帧要清掉未读的会话（0.63.0）。**了结即已读的唯一判据**：后端判了结（`bucket` 为done）的，不管走哪条路
 * （✓、`--done-many`、`--orch-decided`、交接完、回报已读、判定做完、流水线退出），未读一律清掉；派出者接手的会话
 * 本来就不进未读，没退出的也清。了结之后又有新动静，后端把 `bucket` 撤回ready/busy，之后按原规则重新记未读、露出，
 * 这里不另判。清的是记录本身，不在渲染时判：自动归档的排除名单和右键菜单也读这份记录。 */
export function unreadToClear(sessions: Session[], isUnread: (sid: string) => boolean): string[] {
  return sessions.filter((s) => !s.__remote && (s.bucket === "done" || s.handler === "agent") && isUnread(s.session_id))
    .map((s) => s.session_id);
}

/** 展开开关的箭头：链头的收起开关和 ▸N 共用。朝向只看外层的 `.open`（CSS 转 90°），
 *  脚本切 `.open` 一个类就够，不改箭头本身。 */
const TWISTIE = `<i class="codicon codicon-chevron-right twistie"></i>`;
/** 这一棒是第几棒（共几棒），给前几棒那一行的悬停提示用。 */
export function chainLinkTip(s: Session): string {
  return t("chain.link", { pos: s.chain_pos ?? 0, n: s.chain_len ?? 0 });
}

// ── 车道图————————————————————————
// 一段之内的会话按边排成一棵棵树，画成车道（同 Git Graph）：每行一个会话、最新在上；接力是同一条车道上的
// 下一棒，派出去的线另起车道，一个会话派出的线共用一条总线。圆点就是节点，画在它那条车道上，状态文字列去掉。
// 分工：宿主在这里算树、收起和车道号，写进行上的 `data-l*` 属性与 `--lane` / `--gut`；webview 只量位置、
// 画线（`laneDraw.ts`），悬停时按 `data-lp` 亮上下游。边只有两种来源：分支（`branch_of`）与接力（`chain_parent`），
// 另有归属里画的接手（后端 `takeovers`，只画不存）。
// **收起不是隐藏**，只收已了结的（判据 `lanePinned`）：一条接力上连着 LANE_MIN_RUN 棒以上都了结、中间没派出线
// 也没分叉的，收成「N棒已了结」一行；一个会话派出的线整条了结、合计两个会话以上的，收成「N条线已了结」一行。
// 没了结、在跑、例外字形、本窗口开着、搜索态的一律露着（内部备忘）。
// 归属（4b1）在这里成块：编排会话钉在最上面，编排会话下面的plan在编排会话里占一行、点开就地展开；不在编排会话下面、
// 有两个会话以上的plan单独成块。只有一个会话的plan不成块，照旧挂在派它的会话下面，行上的plan标记说明归属。

const LANE_MIN_RUN = 3;

type LaneEdge = "" | "relay" | "branch" | "takeover";

/** 车道图里的一个节点：会话，收起来的那一行（run 接力 / lines 派出的线 / line 整条线），或编排会话里的一个plan（proj）。 */
export interface LaneV {
  id: string;
  kind: "s" | "run" | "lines" | "line" | "proj" | "rest";
  s?: Session;
  /** run / lines / line：收进去的会话（line 的第一个是线头）；proj：plan在本段的成员 */
  members: Session[];
  /** line：主线最后一棒（收起行上写「首棒 → 末棒」） */
  last?: Session;
  /** 接手进来的：真实的上一棒（父是收起行时没有 .s，悬停提示的「接手自」取这里） */
  from?: Session;
  lines?: number;
  /** rest：一起收进去的已了结plan有几个 */
  plans?: number;
  /** rest：这一行是展开后的「收起」按钮（0.51.1，总台）；值 = 展开了几个已了结的会话。留在原来那行「其余N个」的位置上 */
  openN?: number;
  /** 父子之间还隔着收进「已了结」那一行的会话：边画成点线 */
  via?: boolean;
  work?: WorkItem;
  parent: LaneV | null;
  edge: LaneEdge;
  kids: LaneV[];
  /** 排序键：开场时刻（收起的那一行取里面最晚的），越大越靠上 */
  key: number;
  /** 子树里最近一次动静，选主线用 */
  latest: number;
  row: number;
  lane: number;
  /** 派出过线的节点：它那条总线在第几道 */
  bus?: number;
  /** 只有一个会话的线：直接画在派出者的总线上 */
  onBus: boolean;
  /** plan展开后挂在plan行下面的线头（由括线连，不画普通的边） */
  bandRoot?: boolean;
  /** 展开过的收起行：收回去的键与棒数 / 线数，画成「收起N」 */
  chips: Array<[string, number]>;
}

/** 本帧的图：本机会话之间的边。父 = 派出它的会话（`branch_of`，分支边），否则上一棒（`chain_parent`，接力边）；
 *  父不在本帧（超出取数范围）就当树根。远端行没有这两个字段，不进图。 */
export interface LaneGraph {
  by: Map<string, Session>;
  parent: Map<string, string>;
  edge: Map<string, LaneEdge>;
  kids: Map<string, Session[]>;
}

/** 开场时刻：首条人话，缺了退到最后写盘时刻（同 renderTable 里 openFirst 用的那个键）。 */
const laneStart = (s: Session) => Number.isFinite(s.first_user_ts) ? s.first_user_ts as number
  : Number.isFinite(s.mtime) ? s.mtime : 0;

export function laneGraph(sessions: Session[]): LaneGraph {
  const by = new Map<string, Session>();
  for (const s of sessions) if (!s.__remote) by.set(s.session_id, s);
  const parent = new Map<string, string>();
  const edge = new Map<string, LaneEdge>();
  for (const s of by.values()) {
    const p = s.branch_of && by.has(s.branch_of) ? s.branch_of
      : s.chain_parent && by.has(s.chain_parent) ? s.chain_parent : "";
    if (!p || p === s.session_id) continue;
    parent.set(s.session_id, p);
    edge.set(s.session_id, p === s.branch_of ? "branch" : "relay");
  }
  // 断环（时间戳缺失时理论上可能）：从每个会话往上走，走回自己就去掉它的父边，按树根处理
  for (const sid of [...parent.keys()]) {
    const seen = new Set<string>([sid]);
    for (let p = parent.get(sid); p; p = parent.get(p)) {
      if (seen.has(p)) { parent.delete(sid); edge.delete(sid); break; }
      seen.add(p);
    }
  }
  const kids = new Map<string, Session[]>();
  for (const [sid, p] of parent) {
    const k = kids.get(p) || [];
    k.push(by.get(sid)!);
    kids.set(p, k);
  }
  for (const k of kids.values()) k.sort((a, b) => laneStart(a) - laneStart(b));
  return { by, parent, edge, kids };
}

/** 车道图的开合（webview 存在自己的 state 里，就绪时和每次点开关时整份发过来）：
 *  `run:<sid>` / `lines:<sid>` / `line:<线头sid>` 为真 = 那一行收起来的展开了；`wait:<小段>` 为真 = 编排会话段里那一段的
 *  「等外部N条」展开了（0.44.0）；`proj:<归属>` = 你点过的plan开合，
 *  没点过时按plan里有没有要露的会话定。搜索帧里一律展开。 */
let laneFold: Record<string, boolean> = {};
export function setLaneFold(m: unknown): void {
  laneFold = {};
  if (!m || typeof m !== "object") return;
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    if (typeof v === "boolean" && /^(run|lines|line|proj|rest|wait):/.test(k)) laneFold[k] = v;
  }
}
const laneOpen = (key: string) => !!searchQuery || laneFold[key] === true;

/** 车道图与接力链共用露出判据；未读与回报徽章不决定折叠。 */
export function lanePinned(s: Session): boolean {
  return chainPinned(s);
}

interface LaneOpt {
  /** 接手边：挂到哪一棒下面（plan里后一条主线接在前一条的末棒后面） */
  extra?: Map<string, Session[]>;
  /** 这几个会话进来的边改叫什么（接手） */
  over?: Map<string, LaneEdge>;
  /** 编排会话里的plan：挂在哪个会话下面、用哪种边 */
  projAt?: Map<string, Array<{ v: LaneV; edge: LaneEdge }>>;
  /** 收起行展开了没有（默认看看板的开合；会话图有自己的一份，见 graphOpen） */
  open?: (key: string) => boolean;
  /** 树根能不能当整条线的线头（0.16.0）：看板的plan块、单独成块的会话树、编排会话段里的根传 true；会话图不传
   *  （会话图按边成树，整棵都了结时本来就收在「已了结的树」底下） */
  rootFold?: boolean;
  /** 编排会话各任链头与现任这一棒：不当线头、不进「N棒已了结」，整条线里算要露 */
  keep?: Set<string>;
  /** 只露要露的（0.30.0）：树里要露的会话照画，其余已了结的会话与已了结的plan收成一行「N个已了结」，挂在最近的要露的祖先下面
   *  （都没有就当树根）；点开这一行回到下面的完整画法。看板的块传 true，会话图不传 */
  prune?: boolean;
  /** 一块几棵树共用的那一行（laneWorkTrees 建好传进来，已在块里）：传了就不再自己判、自己建 */
  restP?: LaneV;
  /** 没有一个要露的会话时，几棵树各占一行也并成一行「其余N个已了结」（0.51.1）：总台的小段没有树头，
   *  整段已了结又各自成树（例如都是前任编排会话派出的分支）时，不并就是一长串；看板的plan块有树头，不传 */
  restAll?: boolean;
  /** 不收（0.51.1）：总台里整个已了结的plan并成一行后，那一行点开时各plan的已了结会话直接铺开，不再各自套一层「其余N个」 */
  flat?: boolean;
}

/** 收起行的键比最新一条已了结行大多少（键是秒级时间，取远小于一秒的值，只为排在它前面）。 */
const LANE_OPEN_PILL_GAP = 0.001;

function laneV(id: string, kind: LaneV["kind"], members: Session[], key: number, latest: number): LaneV {
  return { id, kind, members, parent: null, edge: "", kids: [], key, latest, row: 0, lane: 0, onBus: false, chips: [] };
}

/** 一棵树此刻露出来的节点（会话、收起的那一行、编排会话里的plan），父子关系已连好。 */
export function laneTree(root: Session, inSet: Set<string>, G: LaneGraph, opt: LaneOpt = {}):
    { list: LaneV[]; root: LaneV; members: Session[] } {
  const extra = opt.extra || new Map<string, Session[]>();
  const over = opt.over || new Map<string, LaneEdge>();
  const isOpen = opt.open || laneOpen;
  const edgeOf = (x: Session): LaneEdge => over.get(x.session_id) || G.edge.get(x.session_id) || "";
  const km = new Map<string, Session[]>();
  // 接手进来的会话只从接手边进（它在图里的父不在这一块里，见 _work_item 的线头判法）
  const kidsOf = (x: Session): Session[] => {
    let k = km.get(x.session_id);
    if (!k) {
      k = [...(G.kids.get(x.session_id) || []).filter((y) => !over.has(y.session_id)),
           ...(extra.get(x.session_id) || [])]
        .filter((y) => inSet.has(y.session_id) && y !== root)
        .sort((a, b) => laneStart(a) - laneStart(b));
      km.set(x.session_id, k);
    }
    return k;
  };
  // 编排会话里挂在这一行下面的plan（0.15.5）：plan行只在它挂的那一行露出来时才画，那一行被收进收起行，plan整块跟着不见。
  // 所以挂着有要露会话的plan的行算要露；挂着plan的行也不进「N棒已了结」（同派出了线）
  const projOn = (x: Session) => opt.projAt?.get(x.session_id) || [];
  const pinMemo = new Map<string, boolean>();
  const subPin = (x: Session): boolean => {
    let v = pinMemo.get(x.session_id);
    if (v === undefined) {
      pinMemo.set(x.session_id, false);   // 断环后不会再绕回来，这一格只防万一
      v = lanePinned(x) || projOn(x).some((p) => p.v.members.some(lanePinned)) || kidsOf(x).some(subPin);
      pinMemo.set(x.session_id, v);
    }
    return v;
  };
  const latMemo = new Map<string, number>();
  const latestIn = (x: Session): number => {
    let v = latMemo.get(x.session_id);
    if (v === undefined) {
      latMemo.set(x.session_id, x.mtime || 0);
      v = kidsOf(x).reduce((a, k) => Math.max(a, latestIn(k)), x.mtime || 0);
      latMemo.set(x.session_id, v);
    }
    return v;
  };
  const membersIn = (x: Session): Session[] => {
    const o: Session[] = [];
    const seen = new Set<string>();
    (function w(y: Session) {
      if (seen.has(y.session_id)) return;
      seen.add(y.session_id);
      o.push(y);
      kidsOf(y).forEach(w);
    })(x);
    return o;
  };
  const keep = opt.keep || new Set<string>();
  // 末棒也收（0.16.0）：没有孩子，或正好一个接力孩子
  const foldable = (x: Session | undefined): boolean => {
    if (!x || x === root || edgeOf(x) !== "relay" || lanePinned(x) || keep.has(x.session_id) || projOn(x).length) return false;
    const k = kidsOf(x);
    return !k.length || (k.length === 1 && edgeOf(k[0]) === "relay");
  };
  // 整条线（0.16.0）：线头连同沿接力、派出往下走到的会话，不跨接手边（接手出去的是另一条线）。
  // 不复用 membersIn / subPin：那两个会跨过接手边
  const lineOf = (h: Session): Session[] => {
    const o: Session[] = [];
    const seen = new Set<string>();
    (function w(y: Session) {
      if (seen.has(y.session_id)) return;
      seen.add(y.session_id);
      o.push(y);
      kidsOf(y).filter((k) => edgeOf(k) !== "takeover").forEach(w);
    })(h);
    return o;
  };
  const linePin = (x: Session) => lanePinned(x) || keep.has(x.session_id)
    || projOn(x).some((p) => p.v.members.some(lanePinned));
  // 主线最后一棒：沿接力走子树最近有动静的那一棒（同 laneLayout 选主线）
  const lineEnd = (h: Session): Session => {
    let x = h;
    for (const seen = new Set([h.session_id]); ;) {
      const nx = kidsOf(x).filter((k) => edgeOf(k) === "relay" && !seen.has(k.session_id))
        .sort((a, b) => latestIn(b) - latestIn(a))[0];
      if (!nx) return x;
      seen.add(nx.session_id);
      x = nx;
    }
  };
  const list: LaneV[] = [];
  const link = (v: LaneV, pv: LaneV | null, edge: LaneEdge): LaneV => {
    v.parent = pv;
    v.edge = edge;
    if (pv) pv.kids.push(v);
    list.push(v);
    return v;
  };
  const seen = new Set<string>();
  // 只露要露的（0.30.0）：要露 = lanePinned（没了结、有事要你看、在跑、本窗口开着、回报没读）或 keep。挂着要露的plan不再算：
  // plan行改挂到最近的要露的祖先上；已了结的plan一起收进那一行
  const pid = `rest:${root.session_id}`;
  let restChip: [string, number] | null = null;
  if (opt.prune || opt.restP) {
    const ms = membersIn(root);
    const shows = (x: Session) => lanePinned(x) || keep.has(x.session_id);
    const shownIds = new Set(ms.filter(shows).map((x) => x.session_id));
    const hidden = ms.filter((x) => !shownIds.has(x.session_id));
    const plans = ms.flatMap((x) => projOn(x));
    const pinnedPlans = plans.filter((p) => p.v.members.some(lanePinned));
    const closedPlans = plans.length - pinnedPlans.length;
    const any = shownIds.size + pinnedPlans.length > 0;
    if (opt.restP || (any && hidden.length + closedPlans >= 2 && !isOpen(pid))) {
      const parentIn = new Map<string, Session>();
      const order: Session[] = [];
      (function w(y: Session) {
        order.push(y);
        for (const k of kidsOf(y)) if (k !== root && !parentIn.has(k.session_id)) { parentIn.set(k.session_id, y); w(k); }
      })(root);
      let P = opt.restP;
      if (!P) {
        P = laneV(pid, "rest", hidden, hidden.length ? Math.min(...hidden.map(laneStart)) : 0,
          hidden.length ? Math.max(...hidden.map((x) => x.mtime || 0)) : 0);
      } else {
        P.members.push(...hidden);
        P.key = Math.min(P.key, ...hidden.map(laneStart));
        P.latest = Math.max(P.latest, ...hidden.map((x) => x.mtime || 0));
      }
      P.plans = (P.plans || 0) + closedPlans;
      const vOf = new Map<string, LaneV>();
      const up = (x: Session): [LaneV, boolean] => {
        let a = parentIn.get(x.session_id), direct = true;
        while (a && !shownIds.has(a.session_id)) { a = parentIn.get(a.session_id); direct = false; }
        return a ? [vOf.get(a.session_id)!, direct] : [P!, false];
      };
      const own = !opt.restP;
      if (shownIds.has(root.session_id)) {
        const v = link(laneV(root.session_id, "s", [root], laneStart(root), latestIn(root)), null, "");
        v.s = root; vOf.set(root.session_id, v);
        if (own && hidden.length + closedPlans) link(P, v, "branch");
      } else if (own) link(P, null, "");
      for (const x of order) {
        if (x !== root && shownIds.has(x.session_id)) {
          const [pv, direct] = up(x);
          const v = link(laneV(x.session_id, "s", [x], laneStart(x), latestIn(x)), pv, edgeOf(x));
          v.s = x; v.via = !direct;
          if (edgeOf(x) === "takeover") v.from = parentIn.get(x.session_id);
          vOf.set(x.session_id, v);
        }
      }
      for (const x of order) {
        for (const p of projOn(x)) {
          if (!p.v.members.some(lanePinned)) continue;
          // 挂它的会话收起了：plan行改挂到那个会话最近的要露祖先，中间隔着收起的会话（至少它自己），画点线
          const pv = shownIds.has(x.session_id) ? vOf.get(x.session_id)! : up(x)[0];
          link(p.v, pv, p.edge).via = !shownIds.has(x.session_id);
        }
      }
      return { list, root: list[0], members: ms };
    }
    if (any && hidden.length + closedPlans >= 2) restChip = [pid, hidden.length + closedPlans];
  }
  function visit(n: Session, pv: LaneV | null, edge: LaneEdge, tp: Session | undefined): void {
    if (seen.has(n.session_id)) return;
    seen.add(n.session_id);
    const chips: Array<[string, number]> = [];
    // 线头 = 进来的边不是接力（树根、接手进来的）。整条线都了结、至少两个会话：收成一行，接手出去的线挂在它后面
    if (!keep.has(n.session_id) && (edge === "takeover" || (n === root && opt.rootFold))) {
      const ms = lineOf(n);
      if (ms.length >= 2 && !ms.some(linePin)) {
        const lid = `line:${n.session_id}`;
        if (!isOpen(lid)) {
          ms.forEach((x) => seen.add(x.session_id));
          const v = link(laneV(lid, "line", ms, Math.max(...ms.map(laneStart)), latestIn(n)), pv, edge);
          v.last = lineEnd(n);
          if (edge === "takeover") v.from = tp;
          for (const m of ms) for (const k of kidsOf(m)) if (edgeOf(k) === "takeover") visit(k, v, "takeover", m);
          return;
        }
        chips.push([lid, ms.length]);
      }
    }
    if (foldable(n) && !foldable(tp)) {
      const run = [n];
      let c = kidsOf(n)[0];
      while (foldable(c) && !seen.has(c.session_id)) { run.push(c); c = kidsOf(c)[0]; }
      if (run.length >= LANE_MIN_RUN) {
        const rid = `run:${n.session_id}`;
        if (!isOpen(rid)) {
          run.forEach((x) => seen.add(x.session_id));
          const v = link(laneV(rid, "run", run, Math.max(...run.map(laneStart)), latestIn(n)), pv, edge);
          // 末棒也收进来时后面没有下一棒
          if (c) visit(c, v, "relay", run[run.length - 1]);
          return;
        }
        chips.push([rid, run.length]);
      }
    }
    const v = link(laneV(n.session_id, "s", [n], laneStart(n), latestIn(n)), pv, edge);
    v.s = n;
    if (edge === "takeover") v.from = tp;
    v.chips.push(...chips);
    const ks = kidsOf(n);
    const closed = ks.filter((k) => edgeOf(k) === "branch" && !subPin(k));
    const cnt = closed.reduce((a, k) => a + membersIn(k).length, 0);
    const lid = `lines:${n.session_id}`;
    const foldLines = cnt >= 2 && !isOpen(lid);
    if (cnt >= 2 && !foldLines) v.chips.push([lid, closed.length]);
    for (const k of ks) if (!(foldLines && closed.includes(k))) visit(k, v, edgeOf(k), n);
    for (const p of opt.projAt?.get(n.session_id) || []) link(p.v, v, p.edge);
    if (foldLines) {
      const ms = closed.flatMap(membersIn);
      ms.forEach((x) => seen.add(x.session_id));
      const pill = link(laneV(lid, "lines", ms, Math.max(...ms.map(laneStart)),
        Math.max(...closed.map(latestIn))), v, "branch");
      pill.lines = closed.length;
    }
  }
  visit(root, null, "", undefined);
  // 「收起N」挂在第一个会话行上：树根可能已收成「整条线已了结」，收起行不画芯片
  if (restChip) list.find((v) => v.kind === "s")?.chips.unshift(restChip);
  return { list, root: list[0], members: membersIn(root) };
}

/** 车道号（同 Git Graph）：最新在上；主线占第0道，往下沿接力或接手走开场最晚的那一棒；一个节点派出的线
 *  共用一条总线（只有一个会话的线直接画在总线上），分叉出去的接力另占一道。区间不重叠的车道可以复用。
 *  主线不按最近动静选（0.16.0）：看板每次刷新都重排，两支轮流有动静时主线来回换，整块时宽时窄（真数据上
 *  前任编排会话下面接任的那一棒和归了plan的下一棒轮流抢第0道，标题起点在64px与92px之间跳）。开场时刻不变，
 *  布局就稳；plan行不当主线，编排会话那条链一直在第0道。 */
export function laneLayout(list: LaneV[], roots: LaneV[]): { rows: LaneV[]; maxLane: number } {
  // 开场时刻相同（缺时间戳的老会话）时，后走到的排上面：子节点总在父节点之后走到，于是下一棒仍在上一棒上面
  const at = new Map(list.map((v, i) => [v, i]));
  const rows = list.slice().sort((a, b) => b.key - a.key || at.get(b)! - at.get(a)!);
  rows.forEach((v, i) => { v.row = i; v.bus = undefined; v.onBus = false; });
  const occ: Array<Array<[number, number]>> = [];
  let maxLane = 0;
  const take = (a: number, b: number, from: number): number => {
    let lane = from;
    while ((occ[lane] || []).some(([x, y]) => !(b < x || y < a))) lane++;
    (occ[lane] = occ[lane] || []).push([a, b]);
    maxLane = Math.max(maxLane, lane);
    return lane;
  };
  // 会话先于plan行，同类取开场晚的，开场时刻也一样才看最近动静
  const rank = (k: LaneV) => (k.kind === "proj" ? 0 : 1);
  const ahead = (k: LaneV, b: LaneV) => rank(k) - rank(b) || k.key - b.key || k.latest - b.latest;
  const prim = (v: LaneV): LaneV | null => {
    let b: LaneV | null = null;
    for (const k of v.kids) if ((k.edge === "relay" || k.edge === "takeover") && (!b || ahead(k, b) > 0)) b = k;
    return b;
  };
  const lineOf = (start: LaneV): LaneV[] => {
    const l = [start];
    for (let p = prim(start); p && !l.includes(p); p = prim(p)) l.push(p);
    return l;
  };
  const doLine = (line: LaneV[], lane: number): void => {
    line.forEach((v) => { v.lane = lane; });
    for (const m of line) {
      const pm = prim(m);
      const br = m.kids.filter((k) => k.edge === "branch");
      const forks = m.kids.filter((k) => k !== pm && k.edge !== "branch");
      if (br.length) {
        const bus = take(Math.min(...br.map((k) => k.row)), m.row, m.lane + 1);
        m.bus = bus;
        for (const k of br) {
          const kl = lineOf(k);
          if (kl.length === 1) { k.onBus = true; doLine(kl, bus); }
          else doLine(kl, take(Math.min(...kl.map((v) => v.row)), k.row, bus + 1));
        }
      }
      for (const k of forks) {
        const kl = lineOf(k);
        doLine(kl, take(Math.min(...kl.map((v) => v.row)), m.row, m.lane + 1));
      }
    }
  };
  for (const r of roots) {
    const main = lineOf(r);
    doLine(main, take(Math.min(...main.map((v) => v.row)), r.row, 0));
  }
  return { rows, maxLane };
}

/** 一棵树的当前这一棒：从树根沿接力往下走，分叉时走子树最近有动静的那支（同原型 curOf）。 */
function laneCurrent(root: Session, inSet: Set<string>, G: LaneGraph): Session {
  const lat = new Map<string, number>();
  const latest = (x: Session, seen: Set<string>): number => {
    let v = lat.get(x.session_id);
    if (v === undefined) {
      seen.add(x.session_id);
      v = (G.kids.get(x.session_id) || []).filter((k) => inSet.has(k.session_id) && !seen.has(k.session_id))
        .reduce((a, k) => Math.max(a, latest(k, seen)), x.mtime || 0);
      lat.set(x.session_id, v);
    }
    return v;
  };
  let x = root;
  const seen = new Set<string>([x.session_id]);
  for (;;) {
    const nx = (G.kids.get(x.session_id) || [])
      .filter((k) => inSet.has(k.session_id) && G.edge.get(k.session_id) === "relay" && !seen.has(k.session_id))
      .sort((a, b) => latest(b, new Set()) - latest(a, new Set()))[0];
    if (!nx) return x;
    seen.add(nx.session_id);
    x = nx;
  }
}

/** 编排会话：认领为编排会话的那个会话（`orch_chain[0]`）在本帧里，就把它那几棵树和挂在下面的plan从各段里抽出来，
 * 钉在最上面成一段。树沿边往下走，碰到属于别的plan（本帧两个会话以上）的会话就停：那些会话归plan。
 * 换过编排会话：各任链头都是根（从早到晚），前任那棵只收它在任那一段（`orch_former`）
 * 上各棒卸任前派出的线（再往下不判时刻），走到别的任期链头就停；另把「归编排会话、父不在这几棵树里」的会话当根
 * （派它的那一棒后来被认领进了plan）。各任之间按后端的 `takeovers` 画接手（同 plan 块）。 */
export interface LaneOrch {
  root: Session;
  /** 根：各任链头（从早到晚）与孤儿根；`laneOrchChunk` 只从父不在 tree 里的那几个起树 */
  roots: Session[];
  /** 各任链头（从早到晚，现任在最后）：不当整条线的线头（0.16.0） */
  heads: Session[];
  /** 编排会话那几棵树里的会话（不含plan的成员） */
  tree: Set<string>;
  /** 接手边：挂到哪一棒下面、这几个会话进来的边改叫接手（同 laneWorkTrees） */
  extra: Map<string, Session[]>;
  over: Map<string, LaneEdge>;
  projects: Array<{ w: WorkItem; ms: Session[]; from: string; edge: LaneEdge }>;
  /** 这一段里的全部会话 */
  ids: Set<string>;
  /** 挂进编排会话里plan的跨plan分支：会话 → 宿主plan，见 laneAttach */
  attached: Map<string, WorkItem>;
}

/** 接手边 `[从, 到]` → laneTree 的 `extra` / `over`（两头都在 inSet 里才画）。 */
function laneTakeovers(pairs: string[][], inSet: Set<string>, G: LaneGraph):
    { extra: Map<string, Session[]>; over: Map<string, LaneEdge> } {
  const extra = new Map<string, Session[]>();
  const over = new Map<string, LaneEdge>();
  for (const [a, b] of pairs) {
    const to = G.by.get(b);
    if (!inSet.has(a) || !to || !inSet.has(b) || over.has(b)) continue;
    const k = extra.get(a) || [];
    k.push(to);
    extra.set(a, k);
    over.set(b, "takeover");
  }
  return { extra, over };
}

export function laneOrch(work: Work | undefined, G: LaneGraph): LaneOrch | null {
  const root = work?.orch_chain?.length ? G.by.get(work.orch_chain[0]) : undefined;
  if (!work || !root) return null;
  const inPlan = new Set<string>();
  for (const it of work.items) {
    if (it.id === WORK_ORCH) continue;
    const ms = it.members.filter((sid) => G.by.has(sid));
    if (ms.length >= 2) ms.forEach((sid) => inPlan.add(sid));
  }
  const formers = (work.orch_former || []).filter((f) => f.chain?.length && G.by.has(f.chain[0]))
    .sort((a, b) => a.until - b.until);
  const heads = [...formers.map((f) => G.by.get(f.chain[0])!), root];
  const headIds = new Set(heads.map((x) => x.session_id));
  const tree = new Set<string>();
  // 从一个根往下收：seg 给了（前任那一段）就只收这几棒卸任前派出的直接孩子，再往下不判
  const collect = (r: Session, seg?: OrchFormer) => {
    const segIds = new Set(seg?.chain || []);
    const stack = [r];
    while (stack.length) {
      const x = stack.pop()!;
      if (tree.has(x.session_id) || (x !== r && (inPlan.has(x.session_id) || headIds.has(x.session_id)))) continue;
      tree.add(x.session_id);
      const ks = G.kids.get(x.session_id) || [];
      stack.push(...(seg && segIds.has(x.session_id) ? ks.filter((k) => laneStart(k) < seg.until) : ks));
    }
  };
  formers.forEach((f) => collect(G.by.get(f.chain[0])!, f));
  collect(root);
  const roots = [...heads];
  const orphans = [...G.by.values()].filter((x) => x.work_item === WORK_ORCH && !tree.has(x.session_id)
    && !tree.has(G.parent.get(x.session_id) || "")).sort((a, b) => laneStart(a) - laneStart(b));
  for (const o of orphans) {
    if (tree.has(o.session_id)) continue;
    collect(o);
    roots.push(o);
  }
  const orchItem = work.items.find((w) => w.id === WORK_ORCH);
  // 前任在任的最后一棒后来被归进了编排会话下面的plan（「把编排会话这一棒归入plan」本身就是一种卸任）时，它画在plan块里、
  // 不在这棵树里，接手边会被跳过，两任之间一条边都没有。改从前任那一任链上还在树里的最后一棒画起（0.15.3）。
  const pairs = (orchItem?.takeovers || []).map(([a, b]) => {
    if (tree.has(a)) return [a, b];
    const seg = formers.find((f) => f.chain.includes(a));
    const back = seg ? seg.chain.slice(0, seg.chain.indexOf(a)).reverse().find((x) => tree.has(x)) : undefined;
    return [back || a, b];
  });
  const { extra, over } = laneTakeovers(pairs, tree, G);
  const projects: LaneOrch["projects"] = [];
  for (const w of work.items) {
    if (w.id === WORK_ORCH || !w.under_orch) continue;
    const ms = w.members.map((sid) => G.by.get(sid)).filter((x): x is Session => !!x);
    if (ms.length < 2) continue;
    // plan行挂在哪：最早那条线的线头在编排会话树里的父（派它的或上一棒）；一个都不在就挂在编排会话根上
    const heads = ms.filter((x) => tree.has(G.parent.get(x.session_id) || "")).sort((a, b) => laneStart(a) - laneStart(b));
    const h = heads[0];
    projects.push({ w, ms, from: h ? G.parent.get(h.session_id)! : root.session_id,
                    edge: h ? G.edge.get(h.session_id) || "branch" : "branch" });
  }
  // 跨plan派出的分支挂进编排会话里的plan（0.27.0）：plan行挂在哪上面已经算好，挂进来的会话只进 ms 与 ids
  const host = new Map<string, WorkItem>();
  for (const p of projects) p.ms.forEach((x) => host.set(x.session_id, p.w));
  const attached = laneAttach(G, host, (sid) => tree.has(sid) || inPlan.has(sid));
  for (const [sid, w] of attached) projects.find((p) => p.w === w)!.ms.push(G.by.get(sid)!);
  const ids = new Set(tree);
  for (const p of projects) p.ms.forEach((x) => ids.add(x.session_id));
  return { root, roots, heads, tree, extra, over, projects, ids, attached };
}

/** 跨plan派出的分支挂进派它的plan块。一个会话不在任何块里（它的plan本帧不足两个会话，也不在
 * 编排会话树里），沿父边往上走过同样不在块里的会话，最上面那个R是某个plan块成员派出的、有自己的plan归属，它就连同
 * 这一串画进那个块，挂在派它的会话下面，行上照挂自己的plan号（workBadge 只藏与块相同的归属）。
 * 只认派出边：接力进来的会占宿主plan的主线、和宿主的几棒一起收进「N棒已了结」，读起来像宿主plan的下一棒。
 * 归属为空（你解除过）的不挂。`host` = 已成块的会话 → 块的plan，`taken` = 已在别处的会话；对挂靠前的 host 一次算完
 * （边算边写的话，挂进来的b成了块成员，b派出的c就走不到R）。挂靠规则只在这里，laneOrch 与 laneUnits 都调它。
 * 返回 挂进来的会话 → 宿主plan。 */
export function laneAttach(G: LaneGraph, host: Map<string, WorkItem>, taken: (sid: string) => boolean):
    Map<string, WorkItem> {
  const out = new Map<string, WorkItem>();
  const free = (sid: string) => G.by.has(sid) && !host.has(sid) && !taken(sid);
  for (const s of G.by.values()) {
    if (!free(s.session_id)) continue;
    let r = s.session_id;
    const seen = new Set<string>([r]);
    for (let p = G.parent.get(r); p && free(p) && !seen.has(p); p = G.parent.get(p)) { r = p; seen.add(p); }
    const p = G.parent.get(r);
    const w = p ? host.get(p) : undefined;
    const wk = G.by.get(r)!.work_item || "";
    if (w && G.edge.get(r) === "branch" && wk && wk !== WORK_ORCH) out.set(s.session_id, w);
  }
  return out;
}

/** 单独成块的plan：两个会话以上、不在编排会话里的归属，加上挂进来的跨plan分支（laneAttach）。会话 → 它所在块的plan
 *  （挂进来的会话是宿主plan，不是它自己的归属；是不是plan自己的成员按 `w.members` 判）。 */
export function laneUnits(work: Work | undefined, G: LaneGraph, orch: LaneOrch | null): Map<string, WorkItem> {
  const out = new Map<string, WorkItem>();
  for (const w of work?.items || []) {
    if (w.id === WORK_ORCH || (orch && orch.projects.some((p) => p.w === w))) continue;
    const ms = w.members.filter((sid) => G.by.has(sid) && !orch?.ids.has(sid));
    if (ms.length >= 2) ms.forEach((sid) => out.set(sid, w));
  }
  for (const [sid, w] of laneAttach(G, out, (x) => !!orch?.ids.has(x))) out.set(sid, w);
  return out;
}

// ── 分组装整块————————————————————————————————————————
// 分组的单位 = 列表上画出来的那一块：单独成块的plan（`laneUnits` 里的那个）各是一个单位；其余本机会话按边成树，
// 一棵树一个单位，往上走到plan成员、编排会话行或走到头为止（同 laneSection 画树）。plan和plan不合并：
// 一个会话给两个plan各派了一条线，两个plan可以分进两个组。编排会话段里的行与远端行不属于任何单位，
// 编排会话段钉在最上面、不跟分组走。原来逐个会话按自己存的组分段，一次归组就能把一块拆到两段。

/** 本帧每个会话所在的单位：会话 → 单位键（`w:<归属>` / `t:<树根>`），单位键 → 本帧里的成员。 */
export function laneGroupUnits(G: LaneGraph, orch: LaneOrch | null, units: Map<string, WorkItem>):
    { of: Map<string, string>; members: Map<string, Session[]> } {
  const of = new Map<string, string>();
  const members = new Map<string, Session[]>();
  const plain = (sid: string) => G.by.has(sid) && !units.has(sid) && !orch?.ids.has(sid);
  for (const s of G.by.values()) {
    if (orch?.ids.has(s.session_id)) continue;
    const w = units.get(s.session_id);
    let k = w ? `w:${w.id}` : "";
    if (!k) {
      let r = s.session_id;
      const seen = new Set<string>([r]);
      for (let p = G.parent.get(r); p && plain(p) && !seen.has(p); p = G.parent.get(p)) { r = p; seen.add(p); }
      k = `t:${r}`;
    }
    of.set(s.session_id, k);
    const arr = members.get(k) || [];
    arr.push(s);
    members.set(k, arr);
  }
  return { of, members };
}

/** 一行进哪一段：`g` / `gid` 是用户组的名字与id，`vg` 是虚拟组；都空 = 未分组。`inherit` = 组是跟着无头那一棒
 *  接力的会话来的（下面的②），不是这一块自己存的：行上不标这个组，免得归组列表给出一个点了没用的「移出分组」。 */
export interface UnitDest { g: string; gid: string; vg: string; inherit?: boolean; }

/** 每个单位定唯一一段，没有成员归组时也一样（只管有归组成员的单位不够：无头的那一棒会被锚到别的单位、或进虚拟组，
 *  单位照样拆成两段，本段各剩一个时 laneSection 把它当普通行接进别人的树）。顺序：
 *  ① 有成员归了组：取最早开场（平局比会话ID）的已归组成员的组。不按最后活动挑，两个成员都在跑时组不会来回跳
 *     （同 renderTable 段内顺序「只在你动手时才变」）。
 *  ② 否则有成员是无头链的一棒（`chainAnchors`）：取最早开场的那一棒所跟的会话的组。那个会话在某个单位里，就取
 *     那个单位按①定的组，没有就未分组；不在任何单位里（编排会话段）取它自己存的组。
 *  ③ 否则全员都在虚拟组（无头）：进最早开场那个成员的虚拟组。④ 否则未分组。
 *  会话 → 它所在单位的去处；编排会话段里的行与远端行不在里面。 */
export function unitGroups(sessions: Session[], G: LaneGraph, orch: LaneOrch | null,
                           units: Map<string, WorkItem>): Map<string, UnitDest> {
  const U = laneGroupUnits(G, orch, units);
  // 定去处只看plan自己的成员（0.27.0）：挂进来的跨plan分支跟着块走，不然它以前单独归过的组会把整个宿主plan拖过去。
  // plan单位里自己的成员至少两个（laneUnits 的门槛），不会滤空
  const core = new Map<string, Session[]>();
  for (const [k, ms] of U.members) {
    const w = k.startsWith("w:") ? units.get(ms[0].session_id) : undefined;
    core.set(k, w ? ms.filter((x) => w.members.includes(x.session_id)) : ms);
  }
  const first = (arr: Session[]) => arr.reduce<Session | undefined>((a, x) => !a || laneStart(x) < laneStart(a)
    || (laneStart(x) === laneStart(a) && x.session_id < a.session_id) ? x : a, undefined);
  const own = new Map<string, UnitDest>();
  for (const [k, ms] of core) {
    const s = first(ms.filter((x) => (x.group || "").trim()));
    if (s) own.set(k, { g: s.group!.trim(), gid: s.group_id || "", vg: "" });
  }
  const anchors = chainAnchors(sessions);
  const none: UnitDest = { g: "", gid: "", vg: "" };
  const out = new Map<string, UnitDest>();
  for (const [k, all] of U.members) {
    const ms = core.get(k)!;
    let d = own.get(k);
    const a = d ? undefined : first(ms.filter((x) => anchors.has(x.session_id)));
    if (a) {
      const to = anchors.get(a.session_id)!;
      const tk = U.of.get(to.session_id);
      const via = tk ? own.get(tk) : { g: (to.group || "").trim(), gid: to.group_id || "", vg: "" };
      d = via && via.g ? { ...via, inherit: true } : none;
    }
    if (!d && ms.every((x) => (x.virtual_group || "").trim())) d = { g: "", gid: "", vg: first(ms)!.virtual_group!.trim() };
    for (const s of all) out.set(s.session_id, d || none);
  }
  return out;
}

/** 归组写哪些会话（0.18.0）：每个选中会话所在的整个单位，去重。plan取归属里的全部成员（含不在本帧的，下次出现时
 *  组就是齐的），去掉编排会话里的；树取本帧里这棵树的会话。编排会话段里的行、远端行、不在本帧的会话写不了，
 *  算进 `skipped`（宿主据此提示跳过几个，webview 不用另带组属性）。 */
export function groupTargets(sids: string[], board: { sessions: Session[]; work?: Work }):
    { ids: string[]; skipped: number } {
  const G = laneGraph(board.sessions);
  const orch = laneOrch(board.work, G);
  const units = laneUnits(board.work, G, orch);
  const U = laneGroupUnits(G, orch, units);
  const ids = new Set<string>();
  let skipped = 0;
  for (const sid of sids) {
    const k = U.of.get(sid);
    if (!k) { skipped++; continue; }
    const w = units.get(sid);
    // plan连同不在本帧的成员与挂进来的跨plan分支（0.27.0）
    const here = (U.members.get(k) || []).map((s) => s.session_id);
    for (const x of w ? [...w.members, ...here] : here) {
      if (!orch?.ids.has(x)) ids.add(x);
    }
  }
  return { ids: [...ids], skipped };
}

/** 每个用户组本帧有几个会话（0.18.0）：按各行所在单位的组数，和组头的数字一致（归组 QuickPick 用）。 */
export function groupCounts(board: { sessions: Session[]; work?: Work }): Map<string, number> {
  const G = laneGraph(board.sessions);
  const orch = laneOrch(board.work, G);
  const out = new Map<string, number>();
  for (const d of unitGroups(board.sessions, G, orch, laneUnits(board.work, G, orch)).values()) {
    if (d.gid) out.set(d.gid, (out.get(d.gid) || 0) + 1);
  }
  return out;
}

/** 一个plan的会话按边和接手边排成的几棵树（plan块、编排会话里展开的plan共用）。树根 = 在这几个会话里找不到父的线头。 */
function laneWorkTrees(w: WorkItem, ms: Session[], G: LaneGraph, opt: LaneOpt = {}):
    { list: LaneV[]; roots: LaneV[]; members: Session[] } {
  const inSet = new Set(ms.map((x) => x.session_id));
  const { extra, over } = laneTakeovers(w.takeovers || [], inSet, G);
  const hasParent = (x: Session) => over.has(x.session_id) || inSet.has(G.parent.get(x.session_id) || "");
  const list: LaneV[] = [];
  const roots: LaneV[] = [];
  const members: Session[] = [];
  // 只露要露的（0.30.0）：整块共用一行「其余N个已了结」，几棵树里不露的会话都收进去；要露的会话找不到要露的祖先就挂在它下面
  let restP: LaneV | undefined;
  let openP: LaneV | undefined;
  const key = `rest:${w.id}`;
  const shows = (x: Session) => lanePinned(x) || !!opt.keep?.has(x.session_id);
  const nShow = ms.filter(shows).length, nHide = ms.length - nShow;
  let chip: [string, number] | null = null;
  // 一棵树整条了结时 laneTree 的整线收起已经是一行；几棵树各占一行才并成「其余N个」
  const nRoot = ms.filter((x) => !hasParent(x)).length;
  if (opt.prune && !opt.flat && nHide >= 2 && (nShow || (opt.restAll && nRoot >= 2))) {
    if (laneOpen(key)) {
      chip = [key, nHide];
      // 总台里展开后，那一行留在原位改成「收起」：折叠按钮就在刚才点开的地方，不靠找。
      // 搜索帧里一律展开、没有收起可言，仍走芯片
      if (opt.restAll && !searchQuery) {
        const closeP = laneV(key, "rest", [], 0, 0);
        closeP.openN = nHide;
        closeP.chips.push(chip);
        list.push(closeP);
        roots.push(closeP);
        openP = closeP;
        chip = null;
      }
    } else {
      restP = laneV(key, "rest", [], Infinity, 0);
      list.push(restP);
      roots.push(restP);
    }
  }
  for (const r of ms.filter((x) => !hasParent(x)).sort((a, b) => laneStart(a) - laneStart(b))) {
    const t = laneTree(r, inSet, G, { ...opt, extra, over, prune: false, restP });
    list.push(...t.list);
    // 根 = 没有父的节点：树根收进了「其余」那一行时，它第一个要露的后代挂在那一行下面，不是根
    roots.push(...t.list.filter((v) => !v.parent));
    members.push(...t.members);
  }
  if (restP && restP.key === Infinity) restP.key = 0;
  // 收起行排在展开出来的已了结行的最前面：比最新的一条已了结行的键大一点，也就是原来「其余N个」那一行所在的位置，下面接着长出来
  if (openP) {
    const hid = list.filter((v) => v !== openP && v.members.length && v.members.every((x) => !shows(x)));
    if (hid.length) openP.key = Math.max(...hid.map((v) => v.key)) + LANE_OPEN_PILL_GAP;
  }
  // 没有会话行可挂时（整段都收成了整线收起行）挂在第一行上：收起行不画芯片，但键进块头的「收起已了结」
  if (chip) (list.find((v) => v.kind === "s") || list[0])?.chips.unshift(chip);
  return { list, roots, members };
}

/** plan的显示名：编号 · H1去掉开头的编号；`short` 时只取冒号、括号前那一段（全名在悬停提示里）。 */
function laneWorkName(w: WorkItem, short: boolean): string {
  if (w.id === WORK_ORCH) return t("work.orch");
  const num = w.id.replace(/^plan /, "");
  let rest = (w.title || "").replace(new RegExp(`^\\s*(?:plan\\s*)?${num}\\s*[·:：.、-]?\\s*`, "i"), "").trim();
  if (short) rest = rest.split(/[：:（(]/)[0].trim();
  return rest ? `${num} · ${rest}` : w.id;
}

/** 本帧画车道要的上下文（renderTable 开头建一次）。`blk` 是块号计数，data-lb 在一帧里唯一。
 *  `dest` = 每行所在单位的组（行上的 data-grp / data-gpid 写它，见 unitGroups）；`search` = 这一帧是搜索结果
 *  （`board.__query`，不看全局 searchQuery），行内归组按钮画成不可点。 */
interface LaneCtx { G: LaneGraph; C: Cols; units: Map<string, WorkItem>; blk: number;
                    dest: Map<string, UnitDest>; search: boolean; }

/** 行上交给 renderRow 的车道信息。 */
export interface LaneRow {
  /** 写进 <tr> 的 data-l* 属性与 --lane / --gut */
  attrs: string;
  /** 额外的 class（plan展开出来的行带 lane-band） */
  cls: string;
  /** 这一块就是这个归属：行上不再挂同一个plan标记 */
  hideWork?: string;
  titleTip?: string;
  badges?: string;
  /** 回报徽章挂不挂（同一份回报只挂在线头那一棒） */
  repOk: boolean;
  /** 展开过的收起行：收回去的开关 */
  chips: string;
}

function laneAttrs(v: LaneV, blk: number, gut: number): string {
  const p = v.parent;
  return ` data-lb="${blk}" data-lv="${esc(v.id)}" data-lk="${v.kind}"`
    + (p ? ` data-lp="${esc(p.id)}" data-le="${v.bandRoot ? "band" : v.edge}"` : "")
    + (v.bus !== undefined ? ` data-lbus="${v.bus}"` : "")
    + (v.onBus ? ` data-lonbus="1"` : "")
    + (v.via ? ` data-lvia="1"` : "")
    + ` style="--lane:${v.lane};--gut:${gut}"`;
}

function laneChips(v: LaneV): string {
  return v.chips.map(([k, n]) => `<span class="lane-chip" data-act="laneFold" data-key="${esc(k)}" data-open="0"`
    + ` title="${esc(t("lane.foldTip"))}">${esc(t("lane.fold", { n }))}</span>`).join("");
}

function laneRowOf(v: LaneV, blk: number, gut: number, G: LaneGraph, hideWork?: string, band = false): LaneRow {
  const s = v.s!;
  // 0.27.x之前标题悬停还写第几棒、派出它的是谁、接手自谁：浮框是浏览器原生的，盖住下面的行，内容一长盖一片；
  // 前两样左边的线已经画着，0.28.0起标题悬停只写标题；总台的属于图单独补真实关系提示。
  // 接力下去的几棒共用一份回报：上一棒挂着同一份时，这一棒不再挂
  const up = G.edge.get(s.session_id) === "relay" ? G.by.get(G.parent.get(s.session_id) || "") : undefined;
  const repOk = !up || !s.report_path || up.report_path !== s.report_path;
  return { attrs: laneAttrs(v, blk, gut), cls: band ? " lane-band" : "", hideWork, repOk, chips: laneChips(v) };
}

/** 车道上的合成行（收起的那一行、plan行、树头）要和会话行同样多的格子：标题后面按 renderRow 的列序补空格子，
 *  只填几个有意义的（plan行的当前这一棒UUID与上下文、合计花费）。 */
function laneTail(C: Cols, fill: { uuid?: string; ctx?: string; cost?: string } = {}): string {
  return (C.branch ? `<td class="branch"></td>` : "") + (C.proj ? `<td class="proj"></td>` : "")
    + (C.uuid ? `<td class="uuid">${fill.uuid ? esc(fill.uuid) : ""}</td>` : "")
    + (C.mem ? `<td class="num"></td>` : "") + (C.cpu ? `<td class="num"></td>` : "")
    + (C.total ? `<td class="num"></td>` : "")
    + (C.ctx ? `<td class="num ctx">${fill.ctx || ""}</td>` : "")
    + (C.cost ? `<td class="num">${fill.cost || ""}</td>` : "")
    + (C.ago ? `<td class="num"></td>` : "");
}

const engineOf = (s: Session): Engine => s.engine || "claude-code";
const ENGINE_NAMES: Record<Engine, string> = { "claude-code": "Claude Code", codex: "Codex", dsh: "dsh" };

function engineBadge(s: Session): string {
  const e = engineOf(s);
  const av = avatarHtml(s, e);
  if (e === "claude-code") return av;
  const tip = e === "codex"
    ? s.__remote ? t("engine.codexRemoteTip") : s.engine_run_dir
      ? t("engine.codexTip", { dir: s.engine_run_dir }) + "\n" + t("engine.costTip")
      : t("engine.codexNativeTip")
    : t(e === "dsh" ? "engine.dshTip" : "engine.unverifiedTip");
  return `${av}<span class="engine-tag" title="${esc(tip)}">${esc(ENGINE_NAMES[e] || e)}</span>`;
}

/** 只拆混合引擎段；按ID去重，不把接力树与plan重叠的会话再数一次。 */
export function engineSummary(ms: Session[]): string {
  return summarizeEngines(ms, false);
}

/** 节点头即使只有一种引擎也显示；其他调用保持原来的混合引擎规则。 */
export function nodeEngineSummary(ms: Session[]): string {
  return summarizeEngines(ms, true);
}

/** Known engines keep their fixed order and unregistered harnesses follow by
 * name, so a summary never reorders as session activity changes. */
function enginesIn(unique: Session[]): Engine[] {
  const seen = new Set(unique.map(engineOf));
  const known = Object.keys(ENGINE_NAMES).filter((e) => seen.has(e));
  return [...known, ...[...seen].filter((e) => !known.includes(e)).sort()];
}

function engineText(ms: Session[], node: boolean): string {
  const unique = [...new Map(ms.map((s) => [s.session_id, s])).values()];
  const engines = enginesIn(unique);
  if (!engines.length || (!node && engines.length < 2)) return "";
  return engines.map((e) => {
    const rows = unique.filter((s) => engineOf(s) === e);
    const costs = rows.filter((s) => typeof s.cost_usd === "number" && Number.isFinite(s.cost_usd));
    return t(rows.length === 1 ? "engine.countOne" : "engine.count", { e: node && e === "claude-code" ? "CC" : (ENGINE_NAMES[e] || e), n: rows.length })
      + (costs.length ? ` $${costs.reduce((sum, s) => sum + s.cost_usd!, 0).toFixed(2)}` : "")
      + (e === "codex" ? ownCostText(rows) : "");
  }).join(" · ");
}

function summarizeEngines(ms: Session[], node: boolean): string {
  const text = engineText(ms, node);
  if (!text) return "";
  const tip = esc(text + "\n" + t("engine.costTip") + (ms.some((s) => engineOf(s) === "codex") ? "\n" + t("engine.ownTip") : "")
    + (node ? "\n" + t("lane.rollup") : ""));
  // 节点行有多段金额时另带不写条数的短写：窄屏在行内换成短写，条数在悬停。
  const short = node && text.includes(" \u00b7 ") ? engineShort(ms) : "";
  return `<span class="engine-summary" title="${tip}">${esc(text)}</span>`
    + (short ? `<span class="engine-summary es-short" title="${tip}">${esc(short)}</span>` : "");
}

/** 「CC $0.10 · Codex $1.60」：分引擎、不合计；某个引擎一条金额都没有就只写引擎名，记录为0写$0.00。 */
function engineShort(ms: Session[]): string {
  const unique = [...new Map(ms.map((s) => [s.session_id, s])).values()];
  return enginesIn(unique).map((e) => {
    const costs = unique.filter((s) => engineOf(s) === e && typeof s.cost_usd === "number" && Number.isFinite(s.cost_usd));
    return (e === "claude-code" ? "CC" : (ENGINE_NAMES[e] || e)) + (costs.length ? ` $${costs.reduce((sum, s) => sum + s.cost_usd!, 0).toFixed(2)}` : "")
      + (e === "codex" ? ownCostText(unique.filter((s) => engineOf(s) === e)) : "");
  }).join(" \u00b7 ");
}

function ownCostText(rows: Session[]): string {
  if (rows.some((s) => s.own_cost_usd === null)) return " · " + t("engine.ownUnknown");
  const costs = rows.flatMap((s) => typeof s.own_cost_usd === "number" && Number.isFinite(s.own_cost_usd) ? [s.own_cost_usd] : []);
  return costs.length ? " · " + t("engine.ownCost", { cost: costs.reduce((a, b) => a + b, 0).toFixed(2) }) : "";
}

function laneCost(ms: Session[]): string {
  if (engineSummary(ms)) return ""; // 混合段在标题里分列，不把两种时间范围再相加。
  const xs = ms.filter((x) => typeof x.cost_usd === "number");
  return xs.length ? `<span class="lh-cost">$${xs.reduce((a, x) => a + (x.cost_usd as number), 0).toFixed(2)}</span>` : "";
}

function lanePillRow(v: LaneV, blk: number, gut: number, gid: string | undefined, C: Cols, cls = "", badges = ""): string {
  const a = v.members[0], b = v.last || v.members[v.members.length - 1];
  const n = v.members.length;
  // {ss}/{ps}：英文单复数（只有英文文案里有这两个位置）
  const txt = v.kind === "rest" && v.openN ? t("lane.restOpen", { n: v.openN, ss: v.openN === 1 ? "" : "s" })
    : v.kind === "rest" ? t(!n ? "lane.restPlansOnly" : v.plans ? "lane.restPlans" : "lane.rest",
    { n, m: v.plans ?? 0, ss: n === 1 ? "" : "s", ps: v.plans === 1 ? "" : "s" })
    : v.kind === "run" ? t("lane.run", { n, a: a.title, b: b.title })
    : v.kind === "line" ? (a === b ? t("lane.lineOne", { n, a: a.title }) : t("lane.line", { n, a: a.title, b: b.title }))
    : t(v.lines === 1 ? "lane.line1" : "lane.lines", { n: v.lines ?? 0, m: n });
  const tip = v.kind === "rest" && v.openN ? t("lane.restOpenTip") : v.kind === "rest" ? t("lane.restTip", { n }) : v.kind === "run" ? t("lane.runTip", { n }) : v.kind === "line" ? t("lane.lineTip", { n })
    : t("lane.linesTip", { n: v.lines ?? 0 });
  return `<tr class="lane-pill${cls}" data-act="laneFold" data-key="${esc(v.id)}" data-open="${v.openN ? 0 : 1}"${gid !== undefined ? ` data-gid="${gid}"` : ""}${laneAttrs(v, blk, gut)}>`
    + `<td class="state"><span class="ln ln-pill" title="${esc(tip)}"></span></td>`
    + `<td class="title"><span class="lp-in" title="${esc(tip)}"><i class="codicon codicon-${v.openN ? "fold" : "unfold"}"></i><span class="lp-t">${esc(txt)}</span>${badges}</span></td>`
    + laneTail(C, { cost: laneCost(v.members) }) + `</tr>`;
}

function laneProjRow(v: LaneV, blk: number, gut: number, gid: string | undefined, C: Cols, open: boolean,
                     bracket: number | undefined, G: LaneGraph): string {
  const w = v.work!;
  const ms = v.members;
  const nOpen = ms.filter((x) => !isClosed(x)).length;
  const cur = G.by.get(w.current);
  // 悬停里plan自己的会话与挂进来的跨plan分支分开数（0.27.0）；行上的「N个没了结」与花费算整块
  const mine = ms.filter((x) => w.members.includes(x.session_id));
  const att = ms.filter((x) => !mine.includes(x));
  const tip = [t("lane.projTip", { t: w.title || w.id, n: mine.length, k: mine.filter((x) => !isClosed(x)).length }),
    att.length ? t("lane.projAttachTip", { n: att.length, k: att.filter((x) => !isClosed(x)).length }) : "",
    cur ? t("lane.nowTip", { t: cur.title }) : "", t(open ? "lane.projClose" : "lane.projOpen")].filter(Boolean).join("\n");
  const ctx = cur && cur.ctx_tokens
    ? `${formatTokens(cur.ctx_tokens)}${cur.ctx_pct ? ` <span class="ctx-pct">(${Math.round(cur.ctx_pct)}%)</span>` : ""}` : "";
  return `<tr class="lane-proj${open ? " open" : ""}" data-act="laneFold" data-key="${esc(v.id)}" data-open="${open ? 0 : 1}"`
    + `${gid !== undefined ? ` data-gid="${gid}"` : ""}${laneAttrs(v, blk, gut)}${bracket !== undefined ? ` data-lbk="${bracket}"` : ""}>`
    + `<td class="state"><span class="ln ln-proj" title="${esc(tip)}"></span></td>`
    + `<td class="title"><span class="pj-in" title="${esc(tip)}"><i class="codicon codicon-chevron-${open ? "down" : "right"} pj-chev"></i>`
    + `${PLAN_ICON}<span class="pj-nm">${esc(laneWorkName(w, true))}</span>`
    + `<span class="pj-meta">${esc(nOpen ? t("lane.open", { n: nOpen }) : t("lane.closed"))}</span>${nodeEngineSummary(ms)}</span></td>`
    + laneTail(C, { uuid: cur ? cur.session_id.slice(0, 8) : "", ctx, cost: laneCost(ms) }) + `</tr>`;
}

/** 树头与「单独的会话」那一行头共用的格子：状态格空着，标题横跨标题到上下文几列（名字才放得下；看板的 td.title 是 flex，
 *  吃不了 colspan），后面补花费、活动两格。 */
function laneHeadCells(C: Cols, inner: string, cost = ""): string {
  const span = 1 + [C.branch, C.proj, C.uuid, C.mem, C.cpu, C.total, C.ctx].filter(Boolean).length;
  return `<td class="state"></td><td class="lh-title" colspan="${span}"><div class="lh-in">${inner}</div></td>`
    + (C.cost ? `<td class="num">${cost}</td>` : "") + (C.ago ? `<td class="num"></td>` : "");
}

/** 树头：一棵树（或一个plan块）上面那一行。名字、当前这一棒（点它打开）、几个没了结、合计花费。 */
function laneHeadRow(name: string, nameTip: string, cur: Session, ms: Session[], gid: string | undefined, C: Cols,
                     root?: Session, foldKeys: string[] = [], blk?: number): string {
  const nOpen = ms.filter((x) => !isClosed(x)).length;
  // data-lb：这棵树的块号，同块里会话行上的那个（0.20.0加的；悬停高亮的 tr[data-lb] 也选得到树头）
  return `<tr class="lane-head"${gid !== undefined ? ` data-gid="${gid}"` : ""}${blk !== undefined ? ` data-lb="${blk}"` : ""}>`
    + laneHeadCells(C, `<span class="lh-nm" title="${esc(nameTip)}">${esc(name)}</span>`
      // 树头的名字就是树根的标题：当前这一棒还是树根时，再写一遍是重复（plan的树头写plan名，照写）
      + (cur === root ? "" : laneNow(cur))
      + `<span class="lh-meta">${esc(nOpen ? t("lane.open", { n: nOpen }) : t("lane.closed"))}</span>`
      + nodeEngineSummary(ms) + laneFoldAllBtn(foldKeys) + laneGraphBtn((root || cur).session_id), laneCost(ms)) + `</tr>`;
}

/** 单独的会话（0.22.0）：段里画成单独一行的会话（laneSection 里不画树头的那些）收到段首，按开始时刻排、新开的在上，
 *  点了、开关标签页都不挪位置，只有新会话出现时才从顶上插进来。每行照旧各占一个块号：悬停高亮按块号找上下游，
 *  共用一个块号会让指到一行时其余十几行一起变暗。
 *  段里还有块时上面加一行可收起的头，最后一行带 lane-end 与后面的块隔开；收起是纯前端的（同组收起，键 `solo:<段键>`，
 *  头与成员靠行上的 data-solo 关联），展开收起不改车道布局，不用宿主重渲染。
 *  段里没有块时不画头（它和组头说的是同一件事），成员也不带 data-solo：免得 collapsed 里留着的旧键把它们藏掉、又没有头可以点开。 */
function laneSoloRows(ss: Array<{ v: LaneV; blk: number }>, gid: string | undefined, X: LaneCtx, headed: boolean): string {
  const key = esc(`solo:${gid ?? "__flat"}`);
  const sorted = ss.slice().sort((a, b) => laneStart(b.v.s!) - laneStart(a.v.s!)
    || (a.v.s!.session_id < b.v.s!.session_id ? -1 : a.v.s!.session_id > b.v.s!.session_id ? 1 : 0));
  const rows = sorted.map(({ v, blk }, i) => {
    const ln = laneRowOf(v, blk, 0, X.G);
    if (headed) {
      ln.attrs += ` data-solo="${key}"`;
      if (i === sorted.length - 1) ln.cls += " lane-end";
    }
    return renderRow(v.s!, X.C, gid, ln, X);
  });
  if (!headed) return rows.join("\n");
  // 头这一行不带 data-lb：它和成员靠 data-solo 关联，悬停高亮只认带 data-lv 的行
  const head = `<tr class="solo-head" data-act="toggleSolo" data-solo="${key}"${gid !== undefined ? ` data-gid="${gid}"` : ""}`
    + ` title="${esc(t("lane.soloTip"))}">`
    + laneHeadCells(X.C, `<i class="codicon codicon-chevron-down solo-chev"></i><span class="lh-nm">${esc(t("lane.solo"))}</span>`
      + `<span class="solo-n">${ss.length}</span>` + nodeEngineSummary(ss.map((s) => s.v.s!))) + `</tr>`;
  return [head, ...rows].join("\n");
}

/** 树头末尾的会话图图标（0.14.0）：在编辑器标签页打开会话图、定位到这棵树（plan块定位到当前这一棒那棵）。 */
function laneGraphBtn(sid: string): string {
  return `<span class="lh-graph" data-act="graph" data-sid="${esc(sid)}" title="${esc(t("lane.graphTip"))}">`
    + `<i class="codicon codicon-type-hierarchy"></i></span>`;
}

/** 编排会话段头的等待开关：没在等 → 压暗的断开图标，点开现任这一棒并把 /orchestrate 填进输入框；
 * 在等 → 暂停或恢复自动叫醒。旧脚本没有 `patrol`、现任是远端行时不画。 */
export function orchPatrolBtn(p: OrchPatrol | undefined, cur: Session): string {
  if (!p || cur.__remote) return "";
  if (!p.waiting) {
    const link = `${deepLink(cur.session_id)}&prompt=${encodeURIComponent("/orchestrate")}`;
    return `<span class="lane-patrol off" data-act="openLink" data-link="${esc(link)}" title="${esc(t("lane.patrolOff"))}">`
      + `<i class="codicon codicon-debug-disconnect"></i></span>`;
  }
  const [icon, tip, to] = p.on
    ? ["debug-pause", t("lane.patrolOn", { t: ago(p.last_check) }), "off"]
    : ["debug-start", t("lane.patrolPaused"), "on"];
  return `<span class="lane-patrol" data-act="orchSwitch" data-to="${to}" title="${esc(tip)}"><i class="codicon codicon-${icon}"></i></span>`;
}

function laneNow(cur: Session, tipKey = "lane.nowTip"): string {
  return `<span class="lh-now" data-act="openLink" data-link="${esc(deepLink(cur.session_id))}" title="${esc(t(tipKey, { t: cur.title }))}">`
    + `<i class="codicon codicon-triangle-right"></i>${esc(cur.title)}</span>`;
}

/** 一块的行：树头之后按车道排好的行，plan行展开时它的会话紧接在下面（车道整体右移：块里最右一道 + 括线一道）。
 *  `keys` 是这一块里展开过、可以一键收回的开合（0.15.5）：展开过的收起行（行上的「收起N」），和人点开的已了结plan。
 *  `end`：有树头的块（0.16.0），最后一行带 lane-end，下面画分界，块后无关的会话不再像成员。 */
function laneBlockRows(rows: LaneV[], maxLane: number, gid: string | undefined, X: LaneCtx, hideWork?: string,
                       keep?: Set<string>, end = false): { html: string; keys: string[] } {
  const blk = X.blk++;
  const out: string[] = [];
  const keys: string[] = [];
  const chipKeys = (v: LaneV) => { for (const [k] of v.chips) keys.push(k); };
  for (const v of rows) {
    chipKeys(v);
    if (v.kind === "s") out.push(renderRow(v.s!, X.C, gid, laneRowOf(v, blk, maxLane, X.G, hideWork), X));
    else if (v.kind !== "proj") out.push(lanePillRow(v, blk, maxLane, gid, X.C));
    else {
      const w = v.work!;
      const key = v.id;
      const pinned = v.members.some(lanePinned);
      const open = !!searchQuery || (key in laneFold ? laneFold[key] : pinned);
      if (!open) { out.push(laneProjRow(v, blk, maxLane, gid, X.C, false, undefined, X.G)); continue; }
      // 没有要露的会话、却开着：是人点开的已了结plan，一键收起把它也收回去
      if (!pinned && laneFold[key] === true) keys.push(key);
      const band = laneWorkTrees(w, v.members, X.G, { rootFold: true, keep, prune: true });
      const lay = laneLayout(band.list, band.roots);
      const base = maxLane + 2;
      for (const b of band.list) { b.lane += base; if (b.bus !== undefined) b.bus += base; }
      for (const r of band.roots) { r.parent = v; r.bandRoot = true; }
      const gut = lay.maxLane + base;
      out.push(laneProjRow(v, blk, maxLane, gid, X.C, true, maxLane + 1, X.G));
      for (const b of lay.rows) {
        chipKeys(b);
        out.push(b.kind === "s" ? renderRow(b.s!, X.C, gid, laneRowOf(b, blk, gut, X.G, w.id, true), X)
          : lanePillRow(b, blk, gut, gid, X.C, " lane-band"));
      }
    }
  }
  // 每行都以 <tr class="…" 开头（renderRow、lanePillRow、laneProjRow），class 加在末尾
  if (end && out.length) out[out.length - 1] = out[out.length - 1].replace(/^<tr class="([^"]*)"/, '<tr class="$1 lane-end"');
  return { html: out.join("\n"), keys: searchQuery ? [] : keys };
}

/** 块头末尾的「收起已了结」（0.15.5）：这一块里有展开过的已了结才画，点了把 `keys` 一次收回（webview 的 laneFoldAll：
 *  删掉这些键回到默认，收起行默认收着，plan行默认按有没有要露的会话）。 */
function laneFoldAllBtn(keys: string[]): string {
  // 键表写成 JSON：plan的键是「proj:」，带空格
  return keys.length ? `<span class="lh-foldall" data-act="laneFoldAll" data-keys="${esc(JSON.stringify(keys))}"`
    + ` title="${esc(t("lane.foldAllTip"))}"><i class="codicon codicon-fold"></i></span>` : "";
}

/** 一段的行：段里的会话按出现先后成块（块出现在它最靠前的那个成员的位置），块内按车道排。
 *  plan块（两个会话以上、不在编排会话里的归属，本段里也有两个以上）整块一起；其余按边成树，只有一个会话的树不画树头。
 *  `solo`（0.22.0，只有用户组与未分组传 true）：不画树头的那些会话收到段首（laneSoloRows），不再跟着 openFirst 挪；
 *  搜索帧里不收，同 laneOpen 看全局 searchQuery。 */
export function laneSection(arr: Session[], gid: string | undefined, X: LaneCtx, solo = false): string {
  const cnt = new Map<WorkItem, number>();
  // 只数plan自己的成员（0.27.0）：挂进来的跨plan分支不凑数，宿主在本段不足两个时它退回普通行
  for (const s of arr) {
    const w = X.units.get(s.session_id);
    if (w && w.members.includes(s.session_id)) cnt.set(w, (cnt.get(w) || 0) + 1);
  }
  const unitHere = (s: Session) => { const w = X.units.get(s.session_id); return w && (cnt.get(w) || 0) >= 2 ? w : undefined; };
  const plain = new Set(arr.filter((s) => !s.__remote && X.G.by.has(s.session_id) && !unitHere(s)).map((s) => s.session_id));
  const out: string[] = [];
  const done = new Set<string>();
  const singles: Array<{ v: LaneV; blk: number }> = [];
  const gather = solo && !searchQuery;
  for (const s of arr) {
    const w = unitHere(s);
    if (w) {
      if (done.has(`w:${w.id}`)) continue;
      done.add(`w:${w.id}`);
      const ms = arr.filter((x) => unitHere(x) === w);
      const tr = laneWorkTrees(w, ms, X.G, { rootFold: true, prune: true });
      const lay = laneLayout(tr.list, tr.roots);
      // 当前这一棒不在本段时退到plan自己最后一个成员，不退到挂进来的会话上
      const cur = X.G.by.get(w.current) && ms.includes(X.G.by.get(w.current)!) ? X.G.by.get(w.current)!
        : ms.filter((x) => w.members.includes(x.session_id)).pop()!;
      const body = laneBlockRows(lay.rows, lay.maxLane, gid, X, w.id, undefined, true);
      out.push(laneHeadRow(laneWorkName(w, false), w.title || w.id, cur, tr.members, gid, X.C, undefined, body.keys, X.blk - 1)
        + "\n" + body.html);
      continue;
    }
    if (!plain.has(s.session_id)) {
      // 远端行、不在图里的行：单独一行，圆点画在第0道
      out.push(renderRow(s, X.C, gid, { attrs: ` style="--lane:0;--gut:0"`, cls: "", repOk: true, chips: "" }, X));
      continue;
    }
    let r = s;
    const seen = new Set<string>([r.session_id]);
    for (let p = X.G.parent.get(r.session_id); p && plain.has(p) && !seen.has(p); p = X.G.parent.get(p)) {
      r = X.G.by.get(p)!;
      seen.add(p);
    }
    if (done.has(r.session_id)) continue;
    done.add(r.session_id);
    const tr = laneTree(r, plain, X.G, { rootFold: true, prune: true });
    const lay = laneLayout(tr.list, [tr.root]);
    // 整棵收成一行（0.16.0）时照样画树头：会话图图标与「已了结」留在树头上
    const headed = tr.list.length > 1 || tr.root.kind !== "s";
    // 单独的会话：块号在这里取，同不收时的取号次序
    if (gather && !headed) { singles.push({ v: lay.rows[0], blk: X.blk++ }); continue; }
    const body = laneBlockRows(lay.rows, lay.maxLane, gid, X, undefined, undefined, headed);
    const head = headed
      ? laneHeadRow(r.title, r.title, laneCurrent(r, plain, X.G), tr.members, gid, X.C, r, body.keys, X.blk - 1) + "\n" : "";
    out.push(head + body.html);
  }
  if (singles.length) out.unshift(laneSoloRows(singles, gid, X, out.length > 0));
  return out.join("\n");
}

/** 编排会话那一段的段键（行上的 data-gid）：renderRow 认它不给归组。 */
const ORCH_GID = "__orch";

/** 编排会话段里哪些会话归了事务组。线与线的组取巡检摘要（判法只在 session_board._digest_groups），
 * 看板只按它摘行：线头在编排会话树里、组在 `groups` 里的线（plan块不进组，同后端），连同挂在线里会话下面、不归编排会话的会话
 * （后端的线只收归编排会话的，看板的树把它们画在派它的会话下面）；走到别的线的线头就停，那条线按自己的组。
 * `of` 会话 → 组slug，`sets` 每条线在本帧里的会话，`lines` 组slug → 线（按摘要的次序）。没有组时三张表都是空的。
 * `slugOf` / `known`（0.44.0）：线归哪一段、认哪些段，默认就是摘要的组；laneOrchChunk 另把直管里「等外部」的线归到 ORCH_WAIT。 */
export function orchGroupOf(D: LaneOrch, G: LaneGraph, dg: OrchDigest | undefined,
                            slugOf: (x: OrchLine) => string = (x) => x.group || "",
                            known: Set<string> = new Set((dg?.groups || []).map((g) => g.slug))):
    { of: Map<string, string>; sets: Map<OrchLine, Set<string>>; lines: Map<string, OrchLine[]> } {
  const of = new Map<string, string>();
  const sets = new Map<OrchLine, Set<string>>();
  const lines = new Map<string, OrchLine[]>();
  if (!known.size) return { of, sets, lines };
  const heads = new Set((dg?.lines || []).map((x) => x.head));
  const chainHeads = new Set(D.heads.map((h) => h.session_id));
  for (const x of dg?.lines || []) {
    const g = slugOf(x);
    if (x.kind !== "line" || !known.has(g) || !D.tree.has(x.head) || chainHeads.has(x.head) || of.has(x.head)) continue;
    const mine = new Set<string>();
    const stack = [x.head, ...(x.members || [])];
    while (stack.length) {
      const sid = stack.pop()!;
      if (of.has(sid) || !D.tree.has(sid) || chainHeads.has(sid)) continue;
      of.set(sid, g);
      mine.add(sid);
      for (const k of G.kids.get(sid) || []) if (!heads.has(k.session_id)) stack.push(k.session_id);
    }
    sets.set(x, mine);
    const arr = lines.get(g) || [];
    arr.push(x);
    lines.set(g, arr);
  }
  return { of, sets, lines };
}

/** 直管里「等外部」的线在 orchGroupOf 里归到的假段名（0.44.0）：不是组，只用来把它们从直管的树里摘出来、另画在段尾。 */
const ORCH_WAIT = "\u0000wait";
/** 显示归属只读摘要，不再按tab改变位置。 */
export function orchDisplay(D: LaneOrch, G: LaneGraph, dg: OrchDigest | undefined) {
  const known = new Set((dg?.groups || []).map((g) => g.slug));
  return orchGroupOf(D, G, dg,
    (x) => known.has(x.group || "") ? x.group || "" : x.state === "waiting" ? ORCH_WAIT : "",
    new Set([...known, ORCH_WAIT]));
}

/** 保持平铺tr及原事件/折叠属性，用行属性表达树深度。 */
function treeRows(html: string, root: string, depth: number): string {
  return html.replace(/<tr\b([^>]*)>/g, `<tr$1 data-tree="${root}" data-depth="${depth}">`);
}
/** 总台直管节点的段键，也是未归组的等待键与选单筛选的组名。 */
const ORCH_DIRECT = "__direct";
const ogKey = (seg: string) => `ogrp:${seg}`;

/** 小段头前面的折叠箭头与行上的开合属性（0.44.0）：点整行（链接、拍板签、图标各自管自己的点击）或 Enter / 空格收起展开，
 *  收起记在 webview 的 collapsed 集合里（同用户组收起，重开面板还在），默认展开；箭头朝向、aria-expanded 由 applyCollapse 按集合设。 */
function ogToggle(seg: string, hover = ""): { attrs: string; chev: string } {
  // title 是原生悬停，写在整行上，同会话行的 td.title 一个做法：停一会儿才出、在鼠标旁、移开即消；行里带自己 title 的小签照旧盖过它
  const tip = [hover, t("lane.segTip")].filter(Boolean).join("\n");
  return { attrs: ` data-act="toggleOgrp" data-ogk="${esc(ogKey(seg))}" role="button" tabindex="0" aria-expanded="true" title="${esc(tip)}"`,
           chev: `<i class="codicon codicon-chevron-down og-chev" aria-hidden="true"></i>` };
}

/** 待决文件：摘要里有没有。有才有 counts.pending 与 pending 这一块，没有时小签与选单一切照旧。 */
export function pendingOf(dg: OrchDigest | undefined): OrchPendingDoc | undefined {
  return dg?.pending && typeof dg.counts?.pending === "number" ? dg.pending : undefined;
}
/** 有待决文件时恒取pending，与简报同数；新冒出来的等拍板另显+N。没有待决文件沿用decide。 */
export function decideByPending(dg: OrchDigest | undefined): boolean {
  return typeof dg?.counts?.pending === "number";
}
/** 段头小签的N。 */
export function headDecideN(dg: OrchDigest | undefined): number {
  const c = dg?.counts;
  if (!c) return 0;
  return decideByPending(dg) ? c.pending as number : c.decide;
}
/** 组小签的N：有待决文件取本组pending；否则decide，0.40.0的脚本没有decide时退回asks。 */
export function groupDecideN(g: OrchGroup, byPending: boolean): number {
  if (byPending && typeof g.pending === "number") return g.pending;
  return typeof g.decide === "number" ? g.decide : g.asks;
}
/** 未进待决文件的等拍板：沿用后端fresh，旧摘要按decide与pending的差补出。 */
function freshN(c: { fresh?: number; decide?: number; pending?: number }): number {
  return Math.max(0, typeof c.fresh === "number" ? c.fresh : (c.decide || 0) - (c.pending || 0));
}
function freshNote(b: number): string {
  return b > 0 ? (lang() === "zh" ? "；" : "; ") + t("lane.fresh", { b }) : "";
}
function freshChip(b: number, group?: string): string {
  return b > 0 ? `<span class="lane-decide lane-fresh" data-act="orchDecide"${group === undefined ? "" : ` data-group="${esc(group)}"`} title="${esc(t("lane.fresh", { b }))}">+${b}</span>` : "";
}
/** 待决文件校验报错（0.47.0）：段头小签后面一个告警图标（写法同组配置错的 og-bad），悬停写第一条错，点了打开待决文件。
 *  N为0、小签不画时照样画：错是写文件的人要改的，不随件数藏起来。orch-brief.json 写坏（config_error）也算。 */
export function pendingBadIcon(dg: OrchDigest | undefined): string {
  const pd = pendingOf(dg);
  if (!pd || !((pd.n_errors || 0) > 0 || pd.config_error)) return "";
  const n = (pd.n_errors || 0) + (pd.config_error ? 1 : 0);
  const e = (pd.errors || [])[0] || `orch-brief.json：${pd.config_error}`;
  return `<i class="codicon codicon-warning lane-pend-bad" data-act="openPending" title="${esc(t("lane.pendBad", { n, e }))}"></i>`;
}

/** 事务组节点：组名、在办线数、金额与待决写在行上；悬停说明是整行的原生title（见ogToggle）。
 *  `ls` 是摘要里归本组的线与plan项（`dg.lines` 的分区，不经 `D.tree` 过滤），`ms` 是本组下所有会话（含plan块里的）。 */
function laneGroupHead(g: OrchGroup, ls: OrchLine[], ms: Session[], X: LaneCtx, dg?: OrchDigest): string {
  const dec = groupDecideN(g, decideByPending(dg));
  const a = typeof g.pending === "number" ? g.pending : 0;
  const b = decideByPending(dg) ? freshN(g) : 0;
  const tip = pendingOf(dg)
    ? t("lane.grpDecideTipPending", { n: dec, a, f: freshNote(b) }) : t("lane.grpDecideTip", { n: dec });
  const badText = (g.bad || []).length ? t("lane.grpBad", { b: g.bad.join(lang() === "zh" ? "、" : ", ") }) : "";
  const bad = badText ? `<i class="codicon codicon-warning og-bad" title="${esc(badText)}"></i>` : "";
  // 金额口径与配置告警各自保留悬停说明，组行只写组名与折叠提示。
  const tg = ogToggle(g.slug, t("lane.grpTip", { g: g.name }));
  return `<tr class="lane-head orch-grp" data-gid="${ORCH_GID}" data-ogrp="${esc(g.slug)}"${tg.attrs}>`
    + laneNodeCells(X.C, tg.chev + `<span class="lh-nm">${esc(g.name)}</span>`
      + nodeEngineSummary(ms)
      + (dec > 0 ? `<span class="lane-decide" data-act="orchDecide" data-group="${esc(g.slug)}" title="${esc(tip)}">${esc(t("lane.decide", { n: dec }))}</span>` : "") + freshChip(b, g.slug) + bad,
      laneNodeStats(ls, ms), laneCost(ms))
    + `</tr>`;
}

/** 组头、直管头、plan头共用的统计：N未结 · M在跑（0.53.0写进上下文列，不再占标题格），悬停写全称；分引擎的条数与金额在标题格里（nodeEngineSummary）。
 *  条数数摘要条目（线与plan各算一条），引擎与金额算本节点下所有会话。 */
function laneNodeStats(entries: OrchLine[], ms: Session[]): { text: string; tip: string } {
  const running = entries.filter((x) => x.state === "running" || x.state === "spinning").length;
  const open = entries.filter((x) => x.state !== "closed").length;
  return {
    text: t("lane.nodeOpen", { k: open }) + (running ? ` \u00b7 ${t("lane.nodeRun", { r: running })}` : ""),
    tip: [t("lane.segOpen", { k: open }) + (running ? ` \u00b7 ${t("lane.segRun", { r: running })}` : ""), engineText(ms, true)].filter(Boolean).join("\n"),
  };
}

/** 节点行（事务组、直管、plan块）的格子：状态格、标题（名字与标记，横跨到上下文列之前）、上下文列放「N未结 · N在跑」，
 *  花费列放本节点的合计（laneCost：只有一种引擎才合计，混合的分段只在标题格里；0.54.0补回，0.53.0单行化后这一格是空的），活动格空着。
 *  没开上下文列时没有地方放，统计退回标题格里。 */
function laneNodeCells(C: Cols, inner: string, st: { text: string; tip: string }, cost = ""): string {
  if (!C.ctx) return laneHeadCells(C, inner + `<span class="lh-meta" title="${esc(st.tip)}">${esc(st.text)}</span>`, cost);
  const span = 1 + [C.branch, C.proj, C.uuid, C.mem, C.cpu, C.total].filter(Boolean).length;
  return `<td class="state"></td><td class="lh-title" colspan="${span}"><div class="lh-in">${inner}</div></td>`
    + `<td class="num ctx nd-stat" title="${esc(st.tip)}"><span class="lh-meta">${esc(st.text)}</span></td>`
    + (C.cost ? `<td class="num">${cost}</td>` : "") + (C.ago ? `<td class="num"></td>` : "");
}

/** 总台直管节点：没有事务组的线和plan挂在它下面，画法同组。 */
function laneDirectHead(entries: OrchLine[], ms: Session[], ddec: number, dtip: string, X: LaneCtx, dfresh: number): string {
  const tg = ogToggle(ORCH_DIRECT, t("lane.directTip"));
  return `<tr class="lane-head orch-grp orch-direct" data-gid="${ORCH_GID}" data-ogrp="${ORCH_DIRECT}"${tg.attrs}>`
    + laneNodeCells(X.C, tg.chev + `<span class="lh-nm">${esc(t("lane.direct"))}</span>` + nodeEngineSummary(ms)
      + (ddec > 0 ? `<span class="lane-decide" data-act="orchDecide" data-group="${ORCH_DIRECT}" title="${esc(dtip)}">${esc(t("lane.decide", { n: ddec }))}</span>` : "") + freshChip(dfresh, ORCH_DIRECT),
      laneNodeStats(entries, ms), laneCost(ms))
    + `</tr>`;
}

/** plan块的头：紫边方块，名称、没了结、分引擎花费；悬停写全名、会话数与归组依据。 */
function lanePlanHead(w: WorkItem, ms: Session[], X: LaneCtx, seg: string, hover: string): string {
  const nOpen = ms.filter((x) => !isClosed(x)).length;
  const tg = ogToggle(seg, hover);
  return `<tr class="lane-head orch-grp orch-plan" data-gid="${ORCH_GID}" data-ogplan="${esc(w.id)}"${tg.attrs}>`
    + laneNodeCells(X.C, tg.chev + PLAN_ICON + `<span class="lh-nm">${esc(laneWorkName(w, true))}</span>` + nodeEngineSummary(ms),
      { text: nOpen ? t("lane.nodeOpen", { k: nOpen }) : t("lane.closed"),
        tip: [nOpen ? t("lane.open", { n: nOpen }) : t("lane.closed"), engineText(ms, true)].filter(Boolean).join("\n") }, laneCost(ms)) + `</tr>`;
}

/** plan归哪个节点：后端按线投票写 `group`；这里只对照组文件认不认。三种空值分得开：
 * 没人写事务组（why 空，正常）、并列（tie）、写的组没有组文件（bad，同线上的 group_bad）。旧后端没有 `group`：一律当空，挂总台直管。 */
export function orchPlanHome(w: WorkItem, known: Set<string>): { slug: string; why: "" | "tie" | "bad" } {
  if (w.group) return known.has(w.group) ? { slug: w.group, why: "" } : { slug: "", why: "bad" };
  return { slug: "", why: Object.keys(w.group_votes || {}).length ? "tie" : "" };
}

/** plan头悬停里写归组依据的那一句；没人写事务组时不写。 */
function planHomeNote(w: WorkItem, home: { slug: string; why: string }, groups: OrchGroup[]): string {
  const votes = w.group_votes || {};
  if (home.slug) {
    const n = votes[home.slug] || 0, m = Object.values(votes).reduce((x, y) => x + y, 0) - n;
    const g = groups.find((x) => x.slug === home.slug);
    return t("lane.planHome", { n, g: g ? g.name : home.slug, o: m > 0 ? t("lane.planHomeOther", { m }) : "" });
  }
  if (home.why === "tie") {
    const top = Math.max(...Object.values(votes));
    const v = Object.entries(votes).filter(([, n]) => n === top).map(([k, n]) => `${k} ${n}`).join(lang() === "zh" ? "、" : ", ");
    return t("lane.planTie", { v });
  }
  if (home.why === "bad") return t("lane.planBad", { g: w.group || "" });
  return "";
}

/** 一段里回报写「等外部」的线（0.44.0）：收成一行「等外部N条」排在段尾，点开显示成员，再点收回。总台渲染器把内容接到同一个块里。
 *  开合同「其余N个已了结」走车道图的开合（键 `wait:<段>`，默认收着，搜索帧里展开），开着时键交给段头的「收起已了结」。
 *  按明确的状态收，不按多久没动静：在跑的线 state 是 running，不会被收进来。 */
function laneWaitRows(seg: string, ls: OrchLine[], sets: Map<OrchLine, Set<string>>, X: LaneCtx): { html: string; keys: string[] } {
  const G = X.G;
  const ids = ls.flatMap((x) => [...(sets.get(x) || [])]).filter((sid) => G.by.has(sid));
  if (!ids.length) return { html: "", keys: [] };
  const key = `wait:${seg}`;
  const open = laneOpen(key);
  const head = `<tr class="wait-head${open ? "" : " folded"}" data-act="laneFold" data-key="${esc(key)}" data-open="${open ? 0 : 1}"`
    + ` data-gid="${ORCH_GID}" role="button" tabindex="0" aria-expanded="${open}" title="${esc(t("lane.waitTip"))}">`
    + laneHeadCells(X.C, `<i class="codicon codicon-chevron-${open ? "down" : "right"} solo-chev" aria-hidden="true"></i>`
      + `<span class="lh-nm">${esc(t("lane.wait", { n: ls.length }))}</span>` + nodeEngineSummary(ids.map((sid) => G.by.get(sid)!)),
      laneCost(ids.map((sid) => G.by.get(sid)!))) + `</tr>`;
  return { html: head, keys: open && !searchQuery ? [key] : [] };
}

/** 一段的行都带上段键（0.44.0）：webview 的 applyCollapse 按 `data-ogm` 藏收起那一段的行，小段头自己不带。
 *  每行都以 `<tr` 开头（renderRow、lanePillRow、laneProjRow、laneWaitRows 的头）。
 *  一行可以同时属于几层（0.52.0：组里的plan块，块里的行先带块键、再带组键），键用空格隔开，webview 里任一个收起就藏。 */
const ogTag = (html: string, seg: string) => html.replace(/<tr\b([^>]*)>/g, (m, a: string) =>
  / data-ogm="/.test(a) ? m.replace(/ data-ogm="([^"]*)"/, ` data-ogm="$1 ${esc(ogKey(seg))}"`) : `<tr data-ogm="${esc(ogKey(seg))}"${a}>`);

/** 会话行和收起行共用plan身份标记，展开状态不改变归属说明。 */
function lanePlanBadge(plan: WorkItem | undefined): string {
  return plan ? `<span class="lane-label plan-tag" title="${esc(plan.title || plan.id)}">${esc(plan.id.replace(/^plan\s+/, ""))}</span>` : "";
}

/** 总台树的五层与每层允许的子节点种类：
 * 总台 → 事务组 / 总台直管 → plan块 / 主题子树 / 单独的线 → 会话 → subagent。键是父的 `data-lk`，值是它允许的子的 `data-lk`。
 * `rest` `run` `line` `lines` `pill` 是收起行（含「等外部」那一行），挂在容器下、没有孩子；展开后露出的会话挂在收起行的父上。
 * DESIGN.md 与测试 `orch-layers.test.ts` 引用本表，不另抄。 */
export const ORCH_TREE_EDGES: Readonly<Record<string, readonly string[]>> = {
  root: ["group"],
  group: ["proj", "s", "rest", "run", "line", "lines", "pill"],
  proj: ["s", "rest", "run", "line", "lines", "pill"],
  s: ["s", "agent"],
  agent: [], rest: [], run: [], line: [], lines: [], pill: [],
};
/** 主题子树（没有plan的会话按派出关系成树）的深度上限：根之下最多再两级，更深的挂在上限那一层。接力不加深。 */
export const TOPIC_DEPTH_MAX = 2;

/** 把一行 HTML 起始标签里从 ` data-lb="` 到该标签结束符 `>` 之前的那一段换成 `repl`。找不到就原样返回。
 *  不用正则：`/ data-lb="[^>]*?(?=>)/` 被CodeQL报「多项式复杂度」（js/polynomial-redos，行内重复 data-lb 时会慢），
 *  这里只需要两次 indexOf。 */
export function swapLb(html: string, repl: string): string {
  const i = html.indexOf(' data-lb="');
  if (i < 0) return html;
  const j = html.indexOf(">", i);
  return j < 0 ? html : html.slice(0, i) + repl + html.slice(j);
}

/** 放置直接显示后端执行记录的值；未知值保留问号。 */
export function placementBadge(p: Placement | undefined): string {
  if (!p) return "";
  const fields = [p.container || "?", p.harness, p.model || "?", p.route || p.budget_key || "?"];
  const text = [p.container?.slice(0, 8) || "?", ...fields.slice(1)].join(" / ");
  return `<span class="lane-label placement" title="${esc(fields.join(" / ") + (p.effort ? ` / effort=${p.effort}` : ""))}">${esc(text)}</span>`;
}

/** 台账路径只从有效的绝对交接路径派生；原始路径含跳转、反斜杠或空字节时不作为放行依据。 */
function orchLedgerPath(handoff: string): string {
  if (!/^\/.*\/handoffs\/handoff-[^/]+\.md$/.test(handoff) || handoff.includes("\\") || handoff.includes("\0")
    || path.posix.normalize(handoff) !== handoff) return "";
  return path.posix.join(path.posix.dirname(handoff), "orch-inflight.md");
}

/** 总台整棵树共用一个块号。这里的几何只表达属于；派出与接力仍读原会话关系作提示。
 * 0.53.0：总台不再是表里的一行，而是固定头部里的一条抬头（`desk`，页面放进 #deskbar）；
 * 表里的车道从事务组起，车道号比0.52.0各减一。 */
export function laneOrchChunk(D: LaneOrch, work: Work, X: LaneCtx): string {
  return laneOrchDesk(D, work, X).rows;
}
export function laneOrchDesk(D: LaneOrch, work: Work, X: LaneCtx): { desk: string; rows: string } {
  const G = X.G, dg = work.orch_digest, groups = dg?.groups || [];
  const GO = orchDisplay(D, G, dg);
  const placements = new Map(Object.entries(dg?.placements || {}));
  // Legacy line placement can fall back to the head; ownership is certain only when head === last.
  if (!dg?.placements) for (const line of dg?.lines || []) {
    if (line.placement && line.head === line.last) placements.set(line.last, line.placement);
  }
  const blk = X.blk++;
  const rootId = "orch:root";
  const orchItem = work.items.find((w) => w.id === WORK_ORCH);
  const cur = G.by.get(orchItem?.current || work.orch_chain[work.orch_chain.length - 1]) || D.root;
  const chain = new Set([...work.orch_chain, ...(work.orch_former || []).flatMap((f) => f.chain)]);
  const used = new Set(chain);
  const keys: string[] = [];
  const parts: string[] = [];
  // plan归属以WorkItem为准；每个ID只显示一次。
  const plans = work.items.filter((w) => w.id !== WORK_ORCH && w.under_orch)
    .map((w) => ({ w, ms: [...D.ids].map((sid) => G.by.get(sid)!).filter((s) => w.members.includes(s.session_id)) }));
  const planIds = new Set(plans.flatMap((p) => p.ms.map((m) => m.session_id)));
  // 卸任后归plan的前任成员是plan线，不作为总台重复棒剔除。
  for (const sid of planIds) used.delete(sid);
  const known = new Set(groups.map((g) => g.slug));
  const homeOf = (w: WorkItem) => orchPlanHome(w, known);
  const homeOfId = (id: string) => { const w = work.items.find((x) => x.id === id); return w ? homeOf(w) : { slug: "", why: "" as const }; };
  const attrs = (id: string, parent: string, kind: string, lane: number) =>
    ` data-lb="${blk}" data-lv="${esc(id)}" data-lp="${esc(parent)}" data-le="membership" data-lk="${kind}" style="--lane:${lane};--gut:${lane}"`;
  const tagNode = (html: string, id: string, parent: string, kind: string, lane: number) =>
    html.replace(/<tr\b/, `<tr${attrs(id, parent, kind, lane)}`)
      .replace('<td class="state"></td>', `<td class="state"><span class="ln ln-${kind}" aria-hidden="true"></span></td>`);
  // 复用原来的收起判法。车道按层数定：组与直管第1道、plan块与单独的线第2道、plan里的会话第3道；
  // 没有plan的会话按派出关系成主题子树，每深一级往右一道，封顶 TOPIC_DEPTH_MAX。
  // `flat`：不套「其余N个」，已了结的直接铺开（并成一行的已了结plan点开后）；`badge`：行上写所属plan的小签（不在自己的plan块里时才需要）
  const lineRows = (ms: Session[], parent: string, depth: number, key: string, plan?: WorkItem,
                    mode: { flat?: boolean; badge?: boolean } = {}): string[] => {
    const w: WorkItem = { id: key, title: "", members: ms.map((m) => m.session_id), current: "", under_orch: false, takeovers: plan?.takeovers || [] };
    const tr = laneWorkTrees(w, ms, G, { rootFold: true, prune: true, restAll: true, flat: mode.flat });
    const lay = laneLayout(tr.list, tr.roots);
    // 主题子树：没有plan的会话，被派出的挂在派出它的会话下面（派出者那一行此刻要在本段里露着）。
    const byId = new Map<string, LaneV>();
    for (const v of lay.rows) if (v.kind === "s" && v.s) byId.set(v.s.session_id, v);
    const nest = new Map<LaneV, LaneV>();
    if (!plan) {
      for (const v of lay.rows) {
        if (v.kind !== "s" || !v.s) continue;
        const from = byId.get(G.parent.get(v.s.session_id) || "");
        if (from && from !== v && G.edge.get(v.s.session_id) === "branch") nest.set(v, from);
      }
    }
    const lvl = (v: LaneV): number => { const p = nest.get(v); return p ? lvl(p) + 1 : 0; };
    const up = (v: LaneV): LaneV | undefined => { let p = nest.get(v); while (p && lvl(p) >= TOPIC_DEPTH_MAX) p = nest.get(p); return p; };
    const laneOf = (v: LaneV): number => { const p = up(v); return p ? laneOf(p) + 1 : depth; };
    // 行序是先序：父在上、子在下，同级照布局的次序（布局里子在父上面，会让树根沉底、竖线穿过同道兄弟）
    const kids = new Map<LaneV, LaneV[]>();
    for (const v of lay.rows) { const p = up(v); if (p) kids.set(p, [...(kids.get(p) || []), v]); }
    const emit = (v: LaneV, out: LaneV[]) => { out.push(v); for (const k of kids.get(v) || []) emit(k, out); return out; };
    const ordered: LaneV[] = [];
    for (const v of lay.rows) if (!up(v)) emit(v, ordered);
    const draw = (v: LaneV): string => {
      keys.push(...v.chips.map(([k]) => k));
      const lane = laneOf(v);
      v.lane = lane;
      // 统一使用membership，原LaneV边型及会话图完全不改。
      const geometry = attrs(v.id, up(v)?.id ?? parent, v.kind, lane);
      const ownedPlan = plan || work.items.find((x) => x.id === v.s?.work_item && x.id !== WORK_ORCH);
      const badge = ownedPlan && (!plan || mode.badge) ? lanePlanBadge(ownedPlan) : "";
      let html: string;
      if (v.kind === "s") {
        const row = laneRowOf(v, blk, lane, G, plan?.id || WORK_ORCH);
        row.attrs = geometry;
        const from = G.by.get(G.parent.get(v.s!.session_id) || "");
        row.titleTip = [v.s!.title, from ? t(G.edge.get(v.s!.session_id) === "branch" ? "lane.sentBy" : "lane.relayFrom", { t: from.title }) : ""].filter(Boolean).join("\n");
        row.hideWork = ownedPlan?.id || WORK_ORCH;
        row.badges = badge + placementBadge(placements.get(v.s!.session_id));
        html = renderRow(v.s!, X.C, ORCH_GID, row, X);
      } else {
        const placement = v.members.map((m) => placements.get(m.session_id)).find((p) => p !== undefined);
        html = swapLb(lanePillRow(v, blk, lane, ORCH_GID, X.C, "",
          (plan && !mode.badge ? "" : lanePlanBadge(plan)) + placementBadge(placement)), geometry);
      }
      return treeRows(html, "desk", lane);
    };
    return ordered.map(draw);
  };
  const lines = (...a: Parameters<typeof lineRows>): string => lineRows(...a).join("\n");
  const take = (ids: Iterable<string>) => [...ids].filter((sid) => G.by.has(sid) && !used.has(sid) && !planIds.has(sid))
    .map((sid) => { used.add(sid); return G.by.get(sid)!; });
  const waitRows = (seg: string, ls: OrchLine[], parent: string, depth: number): string => {
    const sets = new Map(ls.map((x) => [x, new Set(take(GO.sets.get(x) || []).map((m) => m.session_id))]));
    // 复用wait键；展开的内容也进入同一个块和同一条成员车道。
    const wr = laneWaitRows(seg, ls, sets, X);
    keys.push(...wr.keys);
    if (!wr.html) return "";
    const head = tagNode(wr.html, `wait:${seg}`, parent, "pill", depth);
    const ms = ls.flatMap((x) => [...sets.get(x)!].map((sid) => G.by.get(sid)!));
    return treeRows(head, "desk", depth) + (laneOpen(`wait:${seg}`) ? "\n" + lines(ms, parent, depth, `wait-lines:${seg}`) : "");
  };
  // 一个节点（组或直管）下的plan：有要露会话的各成一个plan块（头行是节点，块里是它的会话）；整个已了结的并成节点下一行
  // 「其余N个会话、M个plan已了结」（0.52.0：从全局一行改为每个节点各一行，键 rest:plans:<段>）
  const planRows = (ps: typeof plans, parent: string, seg: string): string[] => {
    const have = ps.map((p) => ({ ...p, mine: p.ms.filter((m) => !used.has(m.session_id)) })).filter((p) => p.mine.length);
    have.forEach((p) => p.mine.forEach((m) => used.add(m.session_id)));
    const show = have.filter((p) => p.mine.some(lanePinned));
    const out: string[] = [];
    for (const p of show) {
      const pid = `orch:plan:${p.w.id}`, pseg = `plan-${p.w.id.replace(/\s+/g, "-")}`;
      const home = homeOf(p.w);
      const hover = [t("lane.projTip", { t: p.w.title || p.w.id, n: p.ms.length, k: p.ms.filter((x) => !isClosed(x)).length }), planHomeNote(p.w, home, groups)]
        .filter(Boolean).join("\n");
      out.push(treeRows(tagNode(lanePlanHead(p.w, p.ms, X, pseg, hover), pid, parent, "proj", 1), "desk", 1));
      out.push(ogTag(lines(p.mine, pid, 2, p.w.id, p.w), pseg));
    }
    const shut = have.filter((p) => !p.mine.some(lanePinned));
    if (shut.length) {
      const key = `rest:plans:${seg}`, open = laneOpen(key);
      // 搜索帧里一律展开、没有这一行可点
      if (!searchQuery) {
        const all = shut.flatMap((p) => p.mine);
        const v = laneV(key, "rest", all, 0, 0);
        v.plans = shut.length;
        if (open) { v.openN = all.length; keys.push(key); }
        out.push(treeRows(swapLb(lanePillRow(v, blk, 1, ORCH_GID, X.C), attrs(v.id, parent, "rest", 1)), "desk", 1));
      }
      if (open) for (const p of shut) out.push(lines(p.mine, parent, 1, p.w.id, p.w, { flat: true, badge: true }));
    }
    return out;
  };
  const sumLines = dg?.lines || [];
  const groupDec: number[] = [];
  for (const g of groups) {
    const ls = GO.lines.get(g.slug) || [];
    const gid = `orch:group:${g.slug}`;
    const mine = plans.filter((p) => homeOf(p.w).slug === g.slug);
    const ms = [...ls.flatMap((x) => [...(GO.sets.get(x) || [])]).filter((sid) => !planIds.has(sid) && G.by.has(sid)).map((sid) => G.by.get(sid)!),
      ...mine.flatMap((p) => p.ms)];
    const entries = sumLines.filter((x) => x.kind === "plan" ? homeOfId(x.work).slug === g.slug : x.group === g.slug);
    parts.push(treeRows(tagNode(laneGroupHead(g, entries, ms, X, dg), gid, rootId, "group", 0), "desk", 0));
    groupDec.push(groupDecideN(g, decideByPending(dg)));
    // 行序：plan块、普通线、等外部；已了结会话共用本组的一条收起行。
    const rest = ls.filter((x) => x.state !== "waiting");
    const lr = lineRows(take(rest.flatMap((x) => [...(GO.sets.get(x) || [])])), gid, 1, `grp:${g.slug}`);
    const body = [...planRows(mine, gid, g.slug), ...lr, waitRows(g.slug, ls.filter((x) => x.state === "waiting"), gid, 1)];
    parts.push(ogTag(body.filter(Boolean).join("\n"), g.slug));
  }
  // 总台直管：没有事务组的线、归不到组的plan、「等外部」的线。总台树里有内容就画，没有事务组配置时也是总台→直管→内容
  const waiting = GO.lines.get(ORCH_WAIT) || [];
  const waitingIds = new Set(waiting.flatMap((x) => [...(GO.sets.get(x) || [])]));
  const dId = `orch:group:${ORCH_DIRECT}`;
  const directMs = take([...D.ids].filter((sid) => !waitingIds.has(sid)));
  const loose = plans.filter((p) => homeOf(p.w).slug === "");
  const dl = lineRows(directMs, dId, 1, "orch:direct");
  const dbody = [...planRows(loose, dId, ORCH_DIRECT), ...dl, waitRows(ORCH_DIRECT, waiting, dId, 1)].filter(Boolean);
  const c = dg?.counts;
  const nHead = headDecideN(dg);
  if (dbody.length) {
    const dEntries = sumLines.filter((x) => x.kind === "plan" ? homeOfId(x.work).slug === "" : !known.has(x.group || ""));
    const dms = [...directMs, ...[...waitingIds].filter((sid) => G.by.has(sid) && !planIds.has(sid)).map((sid) => G.by.get(sid)!), ...loose.flatMap((p) => p.ms)];
    // 直管的待决与未进卡件数，各取段头总数减去各组的同类件数。
    const ddec = c ? Math.max(0, nHead - groupDec.reduce((x, y) => x + y, 0)) : 0;
    const dfresh = decideByPending(dg) && c ? Math.max(0, freshN(c) - groups.reduce((k, g) => k + freshN(g), 0)) : 0;
    let dtip = t("lane.directDecideTip", { n: ddec });
    if (pendingOf(dg) && c) {
      const a = Math.max(0, (c.pending || 0) - groups.reduce((k, g) => k + (typeof g.pending === "number" ? g.pending : 0), 0));
      dtip = t("lane.directDecideTipPending", { n: ddec, a, f: freshNote(dfresh) });
    }
    parts.push(treeRows(tagNode(laneDirectHead(dEntries, dms, ddec, dtip, X, dfresh), dId, rootId, "group", 0), "desk", 0));
    parts.push(ogTag(dbody.join("\n"), ORCH_DIRECT));
  }
  const meta = c ? `<span class="lh-meta">${esc(t("lane.orchMeta", { n: c.lines, k: c.open }))}</span>` : "";
  const blocked = sumLines.filter((x) => x.state === "dispatch_blocked");
  const blockedTip = [t("lane.redispatch"), ...blocked.map((x) => `${x.title || x.head}: ${x.blocker}`)].join("\n");
  const dispatch = blocked.length
    ? `<span class="lh-meta" title="${esc(blockedTip)}">${esc(t("lane.dispatchBlocked", { n: blocked.length }))}</span>` : "";
  const decide = (c && nHead > 0 ? `<span class="lane-decide" data-act="orchDecide" title="${esc(decideTip(dg))}">${esc(t("lane.decide", { n: nHead }))}</span>` : "") + freshChip(decideByPending(dg) && c ? freshN(c) : 0) + pendingBadIcon(dg);
  const ho = cur.handoff_ref || "";
  const lp = orchLedgerPath(ho);
  const target = lp && fs.existsSync(lp) ? lp : ho;
  const ledgerTip = [t("lane.ledgerTip", { f: path.posix.basename(ho) }),
    ...(target !== lp ? [t("lane.ledgerFallbackTip")] : [])].join("\n");
  const ledger = lp
    ? `<span class="lane-ledger" data-act="openHandoff" data-path="${esc(target)}" data-handoff="${esc(ho)}" title="${esc(ledgerTip)}"><i class="codicon codicon-notebook"></i></span>` : "";
  const eng = engineText([...D.ids].map((sid) => G.by.get(sid)!), true);
  const desk = `<i class="codicon codicon-pinned dh-pin" title="${esc(t("lane.orchPin"))}"></i>`
    + `<span class="dh-nm" title="${esc([t("work.orchTip"), eng].filter(Boolean).join("\n"))}">${esc(t("lane.desk"))}</span>${laneNow(cur)}`
    + `${meta}${dispatch}${decide}${orchPatrolBtn(dg?.patrol, cur)}${ledger}${laneFoldAllBtn(keys)}${laneGraphBtn(cur.session_id)}`;
  return { desk, rows: parts.filter(Boolean).join("\n") };
}

// ── 会话图──────────────────────────────────────────────
//
// 编辑器标签页里的节点图：一棵树一块（按边成树，不按归属拆：编排会话那棵树连着它派出去做plan的线一起画），
// 接力往右、派出去的线往下。结构与卡片内容在这里算，页面与摆位置见 sessionGraph.ts。
// 收起行沿用车道图的规则（laneTree），开合是会话图自己的一份：两边各点各的，互不牵动。

let graphFold: Record<string, boolean> = {};
let graphAll = false;
/** 会话图的开合：「展开已了结的」打开时，没单独收回的都展开。 */
const graphOpen = (key: string) => (graphAll ? graphFold[key] !== false : graphFold[key] === true);
export function setGraphFold(m: unknown, all: unknown): void {
  graphFold = {};
  graphAll = all === true;
  if (!m || typeof m !== "object") return;
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    if (typeof v === "boolean" && /^(run|lines):/.test(k)) graphFold[k] = v;
  }
}

function graphNode(v: LaneV, main: boolean): GNode {
  const base = { id: v.id, k: v.kind, p: v.parent?.id || "", e: v.edge || "", m: main };
  if (v.kind !== "s") {
    const a = v.members[0], b = v.members[v.members.length - 1];
    const run = v.kind === "run";
    const txt = run ? t("lane.run", { n: v.members.length, a: a.title, b: b.title })
      : t(v.lines === 1 ? "lane.line1" : "lane.lines", { n: v.lines ?? 0, m: v.members.length });
    const tip = t(run ? "lane.runTip" : "lane.linesTip", { n: run ? v.members.length : v.lines ?? 0 });
    return { ...base, cls: "card pill", tip,
      html: `<div class="l1"><i class="codicon codicon-unfold"></i><span class="tt">${esc(txt.split(" · ")[0])}</span></div>`
        + `<div class="l2"><span class="tt">${esc(run ? `${a.title} → ${b.title}` : txt.split(" · ").slice(1).join(" · "))}</span></div>` };
  }
  const s = v.s!;
  const d = dotSpec(s);
  const tips = [s.title, d.title];
  if (chained(s)) tips.push(chainLinkTip(s));
  if (v.edge === "takeover" && v.parent?.s) tips.push(t("lane.takeoverTip", { t: v.parent.s.title }));
  const folds = v.chips.length ? `<span class="folds">${v.chips.map(([k, n]) =>
    `<span class="fold" data-fold="${esc(k)}" title="${esc(t("lane.foldTip"))}">${esc(t("lane.fold", { n }))}</span>`).join("")}</span>` : "";
  const shown = chained(s) ? s.title.replace(/^⇢\d+\s+/, "") : s.title;
  const cost = typeof s.cost_usd === "number" ? `<span>$${s.cost_usd.toFixed(2)}</span>` : "";
  const ctx = s.ctx_pct ? `<span>ctx ${Math.round(s.ctx_pct)}%</span>` : "";
  const pos = chained(s) && (s.chain_len ?? 0) >= 2 ? `<span class="pos">${s.chain_pos}/${s.chain_len}</span>` : "";
  return { ...base,
    cls: `card s s-${esc(s.state)}${s.awaiting_user ? " asking" : ""}${isClosed(s) ? " done" : ""}`,
    tip: tips.join("\n"),
    html: `${folds}<div class="l1"><span class="${d.cls}"></span><span class="tt">${esc(shown)}</span>${reportBadge(s)}</div>`
      + `<div class="l2">${cost}<span>${ago(s.mtime)}</span>${ctx}${pos}</div>` };
}

/** 一棵树：树根往下沿边走到的全部会话。主线 = 每个节点的接力（或接手）下一棒里子树最近有动静的那一个。 */
function graphTree(r: Session, G: LaneGraph): { T: GTree; list: LaneV[]; ms: Session[]; latest: number } {
  const inSet = new Set<string>();
  const st = [r];
  while (st.length) {
    const x = st.pop()!;
    if (inSet.has(x.session_id)) continue;
    inSet.add(x.session_id);
    st.push(...(G.kids.get(x.session_id) || []));
  }
  const tr = laneTree(r, inSet, G, { open: graphOpen });
  const main = new Set<LaneV>();
  for (const v of tr.list) {
    const ks = v.kids.filter((k) => k.edge === "relay" || k.edge === "takeover");
    if (ks.length) main.add(ks.reduce((a, b) => (b.latest > a.latest ? b : a)));
  }
  const ms = tr.members;
  const nOpen = ms.filter((x) => !isClosed(x)).length;
  const latest = Math.max(...ms.map((x) => x.mtime || 0));
  const xs = ms.filter((x) => typeof x.cost_usd === "number");
  const cost = xs.length ? ` · $${xs.reduce((a, x) => a + (x.cost_usd as number), 0).toFixed(2)}` : "";
  const head = `<i class="codicon codicon-chevron-down tw"></i><span class="nm" title="${esc(r.title)}">${esc(r.title)}</span>`
    + `<span class="meta">${esc(t("graph.meta", { n: ms.length }))}`
    + `${nOpen ? ` · <b>${esc(t("lane.open", { n: nOpen }))}</b>` : ""}${esc(cost)} · ${esc(ago(latest))}</span>`;
  return { T: { id: r.session_id, open: nOpen > 0, head, nodes: tr.list.map((v) => graphNode(v, main.has(v))) },
           list: tr.list, ms, latest };
}

/** 会话图要的整份数据：有边的树（单个会话只在看板上），有没了结的在前、按最近动静排，全了结的排在后面。
 *  focus 是要定位的会话：它收在收起行里时把那一行打开再算（收起行里套着收起行就多走几轮），
 *  打开过的开合随数据一起发回页面。 */
export function graphModel(sessions: Session[], focus?: string): { trees: GTree[]; fold: Record<string, boolean>; all: boolean } {
  const G = laneGraph(sessions);
  const roots = [...G.by.values()].filter((x) => !G.parent.has(x.session_id) && G.kids.has(x.session_id));
  let built = roots.map((r) => graphTree(r, G));
  for (let i = 0; focus && i < 4; i++) {
    const b = built.find((x) => x.ms.some((m) => m.session_id === focus));
    if (!b || b.list.some((v) => v.kind === "s" && v.id === focus)) break;
    const pill = b.list.find((v) => v.kind !== "s" && v.members.some((m) => m.session_id === focus));
    if (!pill) break;
    graphFold[pill.id] = true;
    built = roots.map((r) => graphTree(r, G));
  }
  built.sort((a, b) => Number(b.T.open) - Number(a.T.open) || b.latest - a.latest);
  return { trees: built.map((b) => b.T), fold: { ...graphFold }, all: graphAll };
}

/** 按「链 + 扇出边」并查出的块号：一块里的会话在跨段收拢时进同一段（0.11.29 起扇出边也算，
 *  单棒的分支子会话没有 `chain_id`；0.13.0 起单独成块的plan也算，见 laneUnits）。只给有伴的会话编号；孤零零的一行不在表里。 */
export function fanBlocks(sessions: Session[], units?: Map<string, WorkItem>): Map<string, string> {
  const up = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (up.has(r) && up.get(r) !== r) r = up.get(r)!;
    let c = k;
    while (c !== r) { const n = up.get(c)!; up.set(c, r); c = n; }
    return r;
  };
  const union = (a: string, b: string) => {
    if (!up.has(a)) up.set(a, a);
    if (!up.has(b)) up.set(b, b);
    const ra = find(a), rb = find(b);
    if (ra !== rb) up.set(ra, rb);
  };
  const here = new Set(sessions.map((x) => x.session_id));
  for (const x of sessions) {
    if (chained(x)) union(x.session_id, `chain:${x.chain_id}`);
    if (!x.__remote && x.branch_of && here.has(x.branch_of)) union(x.session_id, x.branch_of);
    const w = units?.get(x.session_id);
    if (w) union(x.session_id, `work:${w.id}`);
  }
  const size = new Map<string, number>();
  for (const x of sessions) if (up.has(x.session_id)) {
    const r = find(x.session_id);
    size.set(r, (size.get(r) || 0) + 1);
  }
  const out = new Map<string, string>();
  for (const x of sessions) {
    if (!up.has(x.session_id)) continue;
    const r = find(x.session_id);
    if ((size.get(r) || 0) >= 2 || chained(x)) out.set(x.session_id, r);
  }
  return out;
}

/** 子会话那条线线头上的回报徽章。还没回报画淡的 `mail`；未读、读后又改高亮；已读换 `mail-read`；
 *  兜底回报（子会话没写回报就停了）用警告色。有回报文件时点它在编辑器里打开（不算已读，
 *  已读只由派出者 `spawn-session read` 记）。 */
export function reportBadge(s: Session): string {
  const st = s.report_state || "";
  if (s.__remote || !["none", "unread", "read", "changed"].includes(st)) return "";
  const fallback = /兜底/.test(s.report_status || "");
  const cls = `rep ${st}${fallback ? " fallback" : ""}`;
  const icon = st === "read" ? "mail-read" : "mail";
  const file = (s.report_path || "").split(/[\\/]/).pop() || "";
  const tips = [t(`rep.${st}`, { f: file })];
  if (s.report_status) tips.push(t("rep.status", { s: s.report_status }));
  if (st !== "none") tips.push(t("rep.open"));
  const act = st !== "none" ? ` data-act="openReport"` : "";
  return `<span class="${cls}"${act} title="${esc(tips.join("\n"))}"><i class="codicon codicon-${icon}"></i></span>`;
}

/** 待接手视图里挂在会话下面的那一行（0.28.0）：会话停下后会话外的判定说它还差什么、要拍什么。
 * 0.19.0到0.27.x写在看板标题悬停的末尾，浏览器原生的浮框盖住下面的行，挪到挑接手哪个的地方。
 * 只写覆盖到现在的那次：之后又说过话，判定说的就不是现在的它了（下次停下再判）。判定做完了的不写，它已经进了已了结。
 * 有待定的事写待定的事，没有就写判定与理由。 */
export function verdictNote(s: Session): string {
  if (s.__remote || !s.verdict || s.verdict === "完成" || (s.verdict_upto ?? 0) < s.mtime - 1) return "";
  if (s.verdict_pending) return t("verdict.pending", { p: s.verdict_pending });
  return s.verdict_reason ? t("verdict.tip", { v: s.verdict, r: s.verdict_reason }) : t("verdict.tipBare", { v: s.verdict });
}

const PLAN_ICON = `<i class="codicon codicon-milestone"></i>`;
/** 本帧的归属摘要（renderTable 开头设）。renderRow 要它查plan标题，不往几十个调用点上加参数。 */
let curWork: Work | undefined;

/** 归属标记：标题后一个plan编号，编排会话写「编排会话」；编排会话链上兼做的plan再挂一个
 * 虚线框的。悬停写plan标题与改归属的入口。远端行没有这两个字段，不画。 */
export function workBadge(s: Session, work: Work | undefined = curWork, hide?: string): string {
  if (s.__remote || !s.work_item) return "";
  const one = (id: string, also: boolean): string => {
    const orch = id === WORK_ORCH;
    const title = work?.items.find((it) => it.id === id)?.title || id;
    // 「右键改归属」只在那两项菜单出现时才说（0.36.0：宿主不提供认领或配置读不了时菜单藏起来，见 syncClaimContext）
    const hint = claimCtx === false ? "" : `\n${t("work.claimHint")}`;
    const tip = `${t(also ? "work.alsoTip" : orch ? "work.orchTip" : "work.tip", { t: title })}${hint}`;
    return `<span class="wk${orch ? " orch" : ""}${also ? " also" : ""}" title="${esc(tip)}">`
      + `${orch ? "" : PLAN_ICON}${esc(orch ? t("work.orch") : id.replace(/^plan /, ""))}</span>`;
  };
  // 车道图里块本身就是这个归属时（编排会话那一段、plan块、展开的plan），同一个标记不再挂在每一行上（0.13.0）
  return (s.work_item === hide ? "" : one(s.work_item, false))
    + (s.also_on && s.also_on !== s.work_item ? one(s.also_on, true) : "");
}

/** 顶栏「没找到工作根」提示：只在后端给了 work 块、工作数据目录根为空、且本机有按宿主仓库约定落在 `…/handoffs/` 下的交接文件时出现。
 * 不用工作数据目录的人（交接文件不在 handoffs/ 下、或从不交接）永远看不到它：对他们这句话没有信息量。 */
export function workRootMissing(board: Pick<Board, "work" | "sessions">): boolean {
  return !!board.work && !board.work.root
    && board.sessions.some((s) => !s.__remote && /^\/.*\/handoffs\/handoff-[^/]+\.md$/.test(s.handoff_ref || ""));
}

// 每个状态一个 codicon **裸名字**（可带 `~spin` 这类修饰符）。两处消费：
//   · 状态栏（`summarize()`）要 `$(name)` —— 那是 VS Code StatusBarItem API 的语法，由它解析；
//   · webview 要 `class="codicon codicon-name"` —— **`$(name)` 在 webview 里就是一串字面量
//     文本**，那边一律走 class（字体由 renderShell 里内联的 codicon 样式提供，见 codiconInline.ts）。
//
// ⚠️ 【一张表，不要两张】曾经打算并列一张 `$(name)` 表 + 一条「两表 key 集合必须相等」的
// 断言。那条断言**逮不到值漂移**：把 RUN 从 `sync~spin` 写成 `sync`，状态栏静默不转、
// 测试全绿。派生出来就不存在这个问题（SSOT）。
export const STATE_ICON: Record<string, string> = {
  INTERRUPTED: "error",
  THINKING_STALL: "warning",
  TAKEOVER: "bell",
  AWAIT_PERM: "key",
  PENDING: "comment-discussion",
  RUN: "sync~spin",
  STALLED: "warning",
  DONE: "circle-slash",
  UNKNOWN: "question",
};

/** 状态栏用：`sync~spin` → `$(sync~spin)`。认不出的状态回空串（调用点已按名单遍历）。 */
export function stateBadge(state: string): string {
  const n = lookup(STATE_ICON, state);   // 同 iconClass：不可信的键不许裸下标
  return n ? `$(${n})` : "";
}

/** 「有个框开着等你答」的专属字形。
 *
 * **为什么是 `bell-dot` 而不是另起一个概念**：它跟 TAKEOVER 的 `bell` 同族 ——
 * 语义正是「这只铃铛真的在响」，而不是又一种没人记得住的新符号。
 *
 * **为什么需要它**：`awaiting_user` 这个字段 2026-07-05 就在 JSON 里了，而扩展
 * **一次都没渲染过** —— 于是「提问框开着」和「说完话在等你」共用同一个灰铃铛。
 * 实测本机 60 行里 41 行是 TAKEOVER，那一两行真等你答的就这么埋进去了。 */
/** 用**不可信的键**查对象字面量时的唯一安全写法。
 *
 * 裸的 `obj[key]` 会穿到 `Object.prototype` 上：`toString` / `constructor` / `valueOf` /
 * `hasOwnProperty` / `isPrototypeOf` / `propertyIsEnumerable` / `toLocaleString` /
 * `__proto__` / `__defineGetter__` / `__defineSetter__` / `__lookupGetter__` /
 * `__lookupSetter__` 这 12 个键会拿到函数或对象。它们是真值，能躲过 `if (!x)`，
 * 然后在下游以 `.split is not a function` 之类的形式炸掉。
 *
 * **凡是拿远端来的 `state` 当键的地方都要用它。** 今天有两处：`iconClass` 的字形表、
 * `renderSummary` 的计数表。（`sortMerged` 的紧急度表随 0.11.8 改成低频排序删掉了。）
 */
function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

const ASKING_ICON = "bell-dot";

/** webview 用：`sync~spin` → `codicon codicon-sync codicon-modifier-spin`。
 *
 * `~mod` 是 codicon 的修饰符语法，在 CSS 里是**另一个类名** `codicon-modifier-<mod>`，
 * 不是名字的一部分 —— 拼成 `codicon-sync~spin` 会得到一个不存在的类、图标直接不显示。
 *
 * `asking` 覆盖字形而不是覆盖状态：它是 TAKEOVER 的**子集**，不是第九个状态。 */
export function iconClass(state: string, asking = false): string {
  // 🔴 **不能裸下标查表。** `STATE_ICON` 是对象字面量，原型链上挂着 `Object.prototype`，
  // 于是 `state` 取 `toString` / `constructor` / `valueOf` / `hasOwnProperty` /
  // `__proto__` 这 12 个名字之一时，下标返回的是一个**函数** —— 它是真值，躲过
  // `if (!n)`，然后 `n.split` 抛 TypeError，沿
  // `renderRow → renderTable → boardData → postMessage` 这条**零 try/catch** 的链上抛，
  // 整帧构造失败、面板冻在最后一帧。与 M3.2 记的那个崩法逐字相同。
  // 而 `state` 是**远端 JSON 完全控制**的值（M6 刻意放行未知状态名），同一个值三行之上
  // 刚为它加了 `esc()`。查表这一侧不能例外。
  const n = asking ? ASKING_ICON : lookup(STATE_ICON, state);
  if (!n) return "";
  const [name, mod] = n.split("~");
  return `codicon codicon-${name}${mod ? ` codicon-modifier-${mod}` : ""}`;
}

// 会话行（窄面板 <=560px）上**画字形的状态**。0.9.0 起只画在例外上：等授权、已中断、
// 卡住? / 无响应，外加提问框（TAKEOVER + awaiting_user，不是状态，`rowGlyph` 单独认）。
// 运行、接管、待答、已结束、未知不画 —— 配色对齐官方扩展之后每种颜色只剩一个意思，圆点
// 自己说得清；转圈的同步图标反而把视线拉向最不需要你管的那几行，铃铛挂在 95% 的行上等于
// 没挂。留下的这几个是误读代价最高的行，而红绿色盲看绿色「运行」与红色「已中断」几乎同色，
// 字形是唯一不靠颜色的线索。状态栏汇总不受影响，那边照旧用 STATE_ICON 全表。
// ⚠️ 这是【有意只取一部分】状态：省略了哪几个、为什么，登记在源仓
// `scripts/test_contract_gate.py`（测试不随扩展发布）的 SITES 里，键 `extension.ts::ROW_GLYPH_STATES`。
// 改这一行就要去改那条登记，否则「声明 == 实算」对不上、CI 红。「待接手」（todoKind）也按它分种类。
export const ROW_GLYPH_STATES = new Set(["AWAIT_PERM", "INTERRUPTED", "STALLED", "THINKING_STALL"]);

/** 会话行要画的字形 class；不画时回空串（调用方据此连 span 都不输出 —— 空 span 带 5px 边距）。
 *
 * AWAIT_PERM 一律钥匙：AbortError 那条路径判等授权时会同时置 `awaiting_user`，
 * 按「提问框」取字形会把权限弹窗画成铃铛。提问框只认 TAKEOVER 的子集。 */
/** 「?」的 tooltip：这一行为什么说不准。顺序照后端两个置位点（eeg_reclassify.py）：
 *  进程认得出（pid>0）还挂「?」，只可能是该项目没接等授权hook —— 哪怕注册表记录也认不出
 *  （argv 带 `--resume` 的进程照样有 pid）；进程认不出时，注册表里有记录就说出原因。
 *  原因串是 Python 侧的中文，英文界面不带原因、指向 `--explain`。 */
export function blindTip(s: Session): string {
  if ((s.pid ?? 0) > 0) return t("wire.blindUnwired");
  if (s.cli_unreadable) return t("wire.blindUnreadable", { r: s.cli_unreadable });
  return t("wire.blindNoProc");
}

export function rowGlyph(s: Session): string {
  if (s.state === "TAKEOVER" && s.awaiting_user) return iconClass(s.state, true);
  return ROW_GLYPH_STATES.has(s.state) ? iconClass(s.state) : "";
}

let statusBar: vscode.StatusBarItem;
let lifeStatus: vscode.StatusBarItem | undefined;   // 环境快到期的提醒（0.11.24），见 updateLifeStatus
let patStatus: vscode.StatusBarItem | undefined;    // 本人 Ona PAT 快到期 / 已过期的提醒（0.59.1），见 updatePatStatus

/** 红档时亮起状态栏那一项，否则隐藏。不在 Ona 里（env 为 null）或取不到时一律隐藏。 */
function updateLifeStatus(env: EnvLifetime | null | undefined): void {
  if (!lifeStatus) return;
  const txt = lifeStatusText(env);
  if (!txt || !env || "error" in env) { lifeStatus.hide(); return; }
  lifeStatus.text = `$(warning) ${txt}`;
  lifeStatus.tooltip = t("life.sbTip", {
    at: fmtStamp(env.expires_at ?? env.lockdown_at, envTz()),
    lockdown: fmtStamp(env.lockdown_at, envTz()),
  });
  lifeStatus.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  lifeStatus.show();
}

/** 配了 PAT 就一直显示还剩几天（0.59.1）：15 天以外不加底色，15 天以内黄底，7 天以内（含已过期）红底
 *  （档位见 patLevel）。没配 PAT 时隐藏。换了新 PAT 后 Python 读到新的 exp，下一拍换成新的天数、底色退掉。 */
function updatePatStatus(p: PatExpiry | null | undefined): void {
  if (!patStatus) return;
  const txt = patStatusText(p);
  const lv = patLevel(p);
  if (!txt || !p || !lv) { patStatus.hide(); return; }
  patStatus.text = `$(key) ${txt}`;
  patStatus.tooltip = t("pat.sbTip", { at: fmtStamp(p.exp_at, envTz()) });
  patStatus.backgroundColor = lv === "ok" ? undefined : new vscode.ThemeColor(
    lv === "danger" ? "statusBarItem.errorBackground" : "statusBarItem.warningBackground");
  patStatus.show();
}
let timer: NodeJS.Timeout | undefined;
let view: vscode.WebviewView | undefined;   // 底部 panel 视图（与 terminal 同容器，可上下叠）
let extUri: vscode.Uri;                      // 扩展根 URI（activate 时存，用于 media/ 资源）
// 内联展开一次最多画几行 agent。76 个 agent 的会话真实存在（本机实测），全画会把
// 主看板冲垮 —— 超出的收成一行「还有 N 个 → 协作树」。
const INLINE_AGENT_CAP = 12;

// 内联展开的在途请求与代次。**不放 webview 里**：那边一重载就清空，而这边起的
// python3 子进程还活着，只有扩展侧的记录能挡住叠加。
const expandInflight = new Set<string>();
const expandGen = new Map<string, number>();

/** 内联行用得上的字段，**不是** collabView 那个完整 CollabAgent 的别名 ——
 *  76 个 agent 的完整 payload 是 177 KiB，只投影这六个再过 postMessage。 */
interface InlineAgent {
  id: string; type: string; desc: string;
  state: string; running: boolean; tokens: number | null;
}

let cspSource = "";                          // webview.cspSource，写进 CSP 放行字体/样式
/** 扩展宿主这一次启动的标记（0.51.1）：Reload Window 会重启扩展宿主，标记随之换掉；webview 靠它认出「窗口重载过」，
 *  把车道图的开合（展开过的已了结）丢掉。只是切走再切回、webview 重建时标记不变，开合照旧。 */
const HOST_BOOT = Date.now().toString(36);
let extVersion = "";                          // 扩展版本号（activate 从 packageJSON 取，顶栏右上角显示，用于一眼看出是否最新）
let lastBoard: Board = { usage: null, wsl: null, sessions: [], __load: "loading" };
/** 测试用：换「上一帧」的看板数据（会话图从它取数）。只改状态，不重画。 */
export function setLastBoard(b: Board): void { lastBoard = b; }
/** 读取已取得的看板快照；返回独立副本，不触发取数，也不暴露可写的内部状态。 */
export function getBoardSnapshot(): Readonly<Board> {
  return JSON.parse(JSON.stringify(lastBoard)) as Board;
}
let webviewReady = false;   // 首帧握手：webview 载入并 post {type:ready} 后置真，之后 postMessage 才不被丢
// 搜索：searchQuery 非空 = 在搜全部历史会话（grep 全扫，绕过 window/top，见 Python iter_sessions）。
// searchFocused = 搜索框正被编辑（默认视图打字期），自动刷新据此跳过 HTML 重生成，防半截输入被冲掉。
let searchQuery: string | null = null;
export type StatusFilter = "" | "running" | "stuck";
let statusFilter: StatusFilter = "";
export function toggleStatusFilter(value: unknown): void {
  if (value !== "running" && value !== "stuck") return;
  statusFilter = statusFilter === value ? "" : value;
}
export const currentStatusFilter = (): StatusFilter => statusFilter;

/** 只读现有状态；警告档复用待接手小签的分类与配色，避免另建卡住阈值。 */
export function statusMatches(s: Session, filter: StatusFilter): boolean {
  if (filter === "running") return s.state === "RUN";
  if (filter === "stuck") return TODO_TONE[todoKind(s)] === "stall";
  return true;
}
/** 搜索框提交与测试用：换当前查询（null = 回默认视图）。只改状态，不取数。 */
export function setSearchQuery(q: string | null): void { searchQuery = q; }
// 自动定位（0.20.0）：上一次认出的前台会话。只在它换了的时候叫 webview 滚过去，5秒一帧的刷新不来回拽。
let lastFocusSid = "";
let searchFocused = false;
// activate 时挂上，供 hook 自愈记「用户点过一次一键修复没有」。
// **自愈只在他点过之后才启动** —— 否则区分不出「平台把注册冲掉了」和「用户自己不想要」，
// 而一个删不掉的自动写配置比不修还讨厌。
let memento: vscode.Memento | undefined;
const HEAL_OPT_IN_KEY = "permHookHealOptIn";

/** `cutletBro.scriptPath` 落地成哪一份脚本（0.68.2）。纯函数，用例直接喂参数。
 *
 * 设置值落在扩展安装根（`…/extensions/`）之下、而文件已经不在，说明它指向一个被升级删掉的旧版目录
 * （`…cutlet-bro-0.67.7/scripts/session_board.py`，带版本号的安装目录一升级就没了）。照用它，取数、自更新、
 * hook、窗口动作全部 ENOENT：状态栏只报「看板取数失败」，面板停在空态，自更新也跑不起来、自己爬不出来。
 * 这时回退到自带副本。判据与 repointStaleHook 的护栏②同源：安装根之外的路径（宿主仓库 源码版）是用户的明确选择，
 * 不在了也照用，让顶栏报错带出那条路径。 */
export function resolveScriptPath(configured: string | undefined, bundled: string, extRoot: string,
  exists: (p: string) => boolean = fs.existsSync): string {
  const c = (configured || "").trim();
  if (!c) return bundled;
  const root = extRoot.endsWith(path.sep) ? extRoot : extRoot + path.sep;
  if (extRoot && c.startsWith(root) && !exists(c)) return bundled;
  return c;
}

function scriptPath(): string {
  // 自带的脚本副本：__dirname 是 out/，退一级到扩展根再进 scripts/。
  // .vsix 打包了 scripts/（见 .vscodeignore），所以装到任何地方都自洽，不依赖 clone 宿主仓库。
  // 想用 宿主仓库 clone 里的源码版（避免副本滞后），设 cutletBro.scriptPath 覆盖。
  const extDir = path.resolve(__dirname, "..");
  return resolveScriptPath(vscode.workspace.getConfiguration("cutletBro").get<string>("scriptPath"),
    path.join(extDir, "scripts", "session_board.py"), path.dirname(extDir));
}

const PYTHON_WARNED_KEY = "cutletBro.pythonVersionsWarned";
let pythonCheckLog: vscode.OutputChannel | undefined;

/** 激活时后台检查一次。只信探针的too-old标记，不按退出码推断Python版本。 */
export function checkPythonVersion(ctx: vscode.ExtensionContext): void {
  const log = (message: string): void => {
    if (!pythonCheckLog) {
      pythonCheckLog = vscode.window.createOutputChannel("Cutlet Bro · Python");
      ctx.subscriptions.push(pythonCheckLog);
    }
    pythonCheckLog.appendLine(`${new Date().toISOString()} ${message}`);
  };
  const probe = path.join(path.dirname(scriptPath()), "platform_compat.py");
  cp.execFile("python3", [probe, "--check-python"], { timeout: 5000, maxBuffer: 64 * 1024 },
    async (err, stdout, stderr) => {
      const result = pythonCheckResult(stdout, stderr);
      log([result.message, err?.message].filter(Boolean).join("\n"));
      if (result.action !== "warn") return;
      const warned = ctx.globalState.get<string[]>(PYTHON_WARNED_KEY) ?? [];
      if (warned.includes(result.version)) return;
      try {
        await ctx.globalState.update(PYTHON_WARNED_KEY, [...warned, result.version]);
        void vscode.window.showWarningMessage(result.message);
      } catch (e) {
        log(`Python版本提示未能记录：${String(e)}`);
      }
    });
}

// —— 适配配置——
// 宿主专有的东西经 `cutlet-bro.config.json` 接进来，扩展不认得任何具体宿主：认领脚本（`claim`）、编排数据根读哪个
// 环境变量（`workRootEnv`，只用来在提示里写出变量名）、远端探测位的补充（`remoteProbeGlobs`）。
// 找法同 Python 侧 `adapter.config_path()`：设了环境变量 CUTLET_BRO_CONFIG 就读它（不存在照样读、读时报错），
// 否则读 session_board.py 同目录那份（源码版与 vsix 副本都在那里）；都没有用默认值，这是上游的正常形态、不算错。
// 校验照抄 `adapter._check`，原因的措辞也照抄，同一份坏文件两边报同一句，顶栏去重后只提示一次。
// 插件导入失败只有 Python 看得见，靠 `meta.config_error` 补上（`configErrors()`）。
export const ADAPTER_CONFIG_NAME = "cutlet-bro.config.json";
export interface AdapterConfig {
  workRootEnv: string;
  claim: { script: string; args: string[] } | null;   // null = 宿主不提供认领
  remoteProbeGlobs: string[];
}
export const ADAPTER_DEFAULTS: AdapterConfig = Object.freeze({
  workRootEnv: "CUTLET_BRO_WORK_ROOT", claim: null, remoteProbeGlobs: [] as string[] });
export type AdapterState = { cfg: AdapterConfig; error: string; path: string };

/** 这次读哪一份；同目录那份不存在时返回 undefined（用默认值）。 */
export function adapterConfigPath(scriptDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const e = env.CUTLET_BRO_CONFIG || "";
  if (e) return path.resolve(e.startsWith("~") ? path.join(os.homedir(), e.slice(1)) : e);
  const p = path.join(scriptDir, ADAPTER_CONFIG_NAME);
  return fs.existsSync(p) ? p : undefined;
}

/** Python `repr()` 的近似，只为原因里的取值和 Python 那边写得一样。 */
function pyRepr(v: unknown): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "string") return `'${v}'`;
  if (typeof v === "boolean") return v ? "True" : "False";
  return typeof v === "number" ? String(v) : JSON.stringify(v);
}

/** 校验一份已解析的配置，规则与原因措辞同 `adapter._check`。出错时 cfg 是默认值。 */
export function checkAdapterConfig(doc: unknown): { cfg: AdapterConfig; error: string } {
  const bad = (error: string) => ({ cfg: { ...ADAPTER_DEFAULTS }, error });
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return bad("顶层要是对象");
  const d = doc as Record<string, unknown>;
  // 同 Python 的 `doc.get(k, 默认)`：键在、值是 null 也算写了（会被判错），键不在才取默认
  const get = (o: Record<string, unknown>, k: string, dflt: unknown) => (k in o ? o[k] : dflt);
  if (d.version !== 1) return bad(`version 不认：${pyRepr(d.version)}（只认 1）`);
  const plugins = get(d, "plugins", []);
  if (!Array.isArray(plugins) || !plugins.every((x) => typeof x === "string" && /^[A-Za-z_]\w*$/.test(x))) {
    return bad("plugins 要是模块名的列表");
  }
  const env = get(d, "workRootEnv", ADAPTER_DEFAULTS.workRootEnv);
  if (typeof env !== "string" || !env) return bad("workRootEnv 要是非空字符串");
  const c = d.claim;
  let claim: AdapterConfig["claim"] = null;
  if (c !== undefined && c !== null) {
    const o = c as Record<string, unknown>;
    if (typeof c !== "object" || Array.isArray(c) || typeof o.script !== "string" || !o.script
        || !Array.isArray(get(o, "args", []))) {
      return bad("claim 要是 {script, args}");
    }
    claim = { script: o.script, args: (get(o, "args", []) as unknown[]).map(String) };
  }
  const globs = get(d, "remoteProbeGlobs", []);
  if (!Array.isArray(globs) || !globs.every((x) => typeof x === "string")) return bad("remoteProbeGlobs 要是字符串列表");
  // `selfUpdate` 只有 `self_update.py` 用（0.62.0），这里只校验、不取值：同一份坏文件两边报同一句
  const su = d.selfUpdate;
  if (su !== undefined && su !== null) {
    const dir = typeof su === "object" && !Array.isArray(su) ? (su as Record<string, unknown>).dir : undefined;
    if (typeof dir !== "string" || !dir || dir.startsWith("/") || dir.split("/").includes("..")) {
      return bad("selfUpdate 要是 {dir}，dir 是仓库根下的相对路径");
    }
  }
  // `pipelinePrompts` 只有 Python 认流水线会话时用（0.63.0），同上只校验
  const pp = get(d, "pipelinePrompts", []);
  if (!Array.isArray(pp) || !pp.every((x) => typeof x === "string" && x.trim() !== "")) {
    return bad("pipelinePrompts 要是非空字符串的列表");
  }
  return { cfg: { workRootEnv: env, claim, remoteProbeGlobs: globs as string[] }, error: "" };
}

/** 读并校验一份配置文件。error 带路径（同 Python 的 `config_error()`），空串 = 没有配置或配置正常。 */
export function readAdapterConfig(file: string | undefined): AdapterState {
  if (!file) return { cfg: { ...ADAPTER_DEFAULTS }, error: "", path: "" };
  let r: { cfg: AdapterConfig; error: string };
  try {
    r = checkAdapterConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    r = { cfg: { ...ADAPTER_DEFAULTS }, error: e instanceof SyntaxError ? `JSON坏了：${msg}` : `读不了：${msg}` };
  }
  return { ...r, error: r.error ? `${file}：${r.error}` : "", path: file };
}

// 按 路径 + mtime + 大小 缓存：每帧都要问（顶栏、右键菜单的上下文键），文件一改下一帧就换。
let adapterCache: { key: string; val: AdapterState } | undefined;
/** 本机这一份适配配置（读 `scriptPath()` 同目录或 CUTLET_BRO_CONFIG）。 */
export function adapterConfig(): AdapterState {
  const file = adapterConfigPath(path.dirname(scriptPath()));
  let key = "";
  if (file) {
    try { const st = fs.statSync(file); key = `${file}|${st.mtimeMs}|${st.size}`; } catch { key = `${file}|?`; }
  }
  if (adapterCache?.key !== key || !file) adapterCache = { key, val: readAdapterConfig(file) };
  return adapterCache.val;
}

/** 这一帧的配置错误：扩展自己读的那份 + Python 报的 `meta.config_error`，去重。两边读同一个文件，
 *  多数时候是同一件事；措辞照抄了，JSON 解析器的原文两边不同，那时两条都列。 */
export function configErrors(metaErr?: string): string[] {
  const out: string[] = [];
  for (const e of [adapterConfig().error, metaErr || ""]) if (e && !out.includes(e)) out.push(e);
  return out;
}

// 输出面板只记新出现的原文，不每帧重复；错误消失后再出现会再记一次。
let loggedConfigErrors = new Set<string>();
/** 每帧调：配置错误留原文到输出面板（rlog 那个通道），并刷新右键「设为编排会话」「归入plan」的上下文键。 */
export function noteAdapterState(metaErr?: string): string[] {
  const errs = configErrors(metaErr);
  for (const e of errs) if (!loggedConfigErrors.has(e)) rlog(`适配配置读不了：${e}`);
  loggedConfigErrors = new Set(errs);
  syncClaimContext(!errs.length && !!adapterConfig().cfg.claim);
  return errs;
}

let claimCtx: boolean | undefined;
/** `cutletBro.claimEnabled`：配置里有 claim 且配置读得了才为真，package.json 里那两项菜单的 when 读它。只在变了时写。 */
function syncClaimContext(on: boolean): void {
  if (claimCtx === on) return;
  claimCtx = on;
  void vscode.commands.executeCommand("setContext", "cutletBro.claimEnabled", on);
}

// ——————————————————————————————————————————————————————————————————————————
// 等授权 hook 的接线：检测在 Python 侧（session_state 的接线体检），**修**在这里。
//
// 为什么值得做一个按钮而不是让人照 README 手抄一段 JSON：这条链断了没有任何症状 ——
// 看板照旧渲染一个自信的绿色，而用户屏幕上摆着权限 prompt。而且在 Ona 上它**会反复断**：
// `/usr/local/bin/welcome-claude.sh` 每次登录 `jq --null-input '{env:{…}}' >
// ~/.claude/settings.json`，**是覆盖不是 merge**，你加的 hooks 块下次开终端就没了。
// ——————————————————————————————————————————————————————————————————————————

/** hook 脚本的绝对路径。跟 `scriptPath()` 同源：用户设了 cutletBro.scriptPath 就用它那个
 * 目录（宿主仓库 clone 的源码版），否则用扩展自带的副本（.vsix 打包了它，见 .vscodeignore）。 */
function hookScriptPath(): string {
  return path.join(path.dirname(scriptPath()), "session_toast_hook.py");
}

// 四个事件都指向同一个脚本，脚本内部按 hook_event_name 分支（见 session_toast_hook.py）。
// Notification 是等授权标记的唯一来源；Stop 负责清标记；SessionStart/SessionEnd 维护
// 关闭会话忽略名单与 /clear 延续。**四个都注册，别只挑 Notification** —— 少了 Stop，
// 你点完 Yes 之后那行会一直紫到 TTL 过期。
const HOOK_EVENTS = ["Notification", "Stop", "SessionStart", "SessionEnd"] as const;
const HOOK_SCRIPT_NAME = "session_toast_hook.py";

/** 把 hooks 块 merge 进一份 settings.json。返回 true=文件被改过。
 *
 *  **merge 不是覆盖**：只动 `hooks` 下这四个事件的数组，其余 key（env / permissions /
 *  effortLevel …）原样保留 —— 整份重写正是 welcome-claude.sh 犯的那个错，别照着犯。
 *  同名旧条目（命令里含 session_toast_hook.py）先摘掉再加，这样扩展升级后目录名变了
 *  也能就地纠正，而不是堆出两条都指向死路径的注册。 */
export function mergeHookInto(file: string, hookCmd: string): boolean {
  let data: any = {};
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (raw) data = JSON.parse(raw);
  } catch (e: any) {
    // 文件不存在 → 从空对象起。**存在但解析不了 → 抛出去，绝不覆盖** ——
    // 那多半是带注释的 JSONC 或用户手写坏了，静默重建等于吞掉他的全部设置。
    if (e && e.code !== "ENOENT") throw e;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
  if (!data.hooks || typeof data.hooks !== "object") data.hooks = {};
  let changed = false;
  for (const ev of HOOK_EVENTS) {
    const groups: any[] = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
    // 摘掉所有指向本脚本的旧条目（路径可能已失效），再把空壳组一并清掉。
    const kept = groups
      .map((g) => {
        const hooks = Array.isArray(g?.hooks)
          ? g.hooks.filter((h: any) => !String(h?.command || "").includes(HOOK_SCRIPT_NAME))
          : g?.hooks;
        return { ...g, hooks };
      })
      .filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
    const next = [...kept, { hooks: [{ type: "command", command: hookCmd }] }];
    if (JSON.stringify(next) !== JSON.stringify(groups)) changed = true;
    data.hooks[ev] = next;
  }
  if (!changed) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 原子写：先落同目录的临时文件再 rename，避免写到一半被读（看板每几秒就来读一次）。
  const tmp = `${file}.cutlet-tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return true;
}

/** 要写哪几份 settings。
 *
 *  两处都写，各自补对方的短板：
 *   · `~/.claude/settings.json` —— 覆盖**所有**项目，但 Ona 每次登录会整份重写掉它
 *   · `<repo>/.claude/settings.local.json` —— 平台碰不到，但只对 cwd 在该 repo 的会话生效
 *  单写任一份都有一半场景是漏的，所以两边都写，再靠自愈补上被冲掉的那份。 */
function hookSettingsTargets(): string[] {
  // 用户级那份从 collabView 的 CLAUDE_HOME 取（它认 CLAUDE_CONFIG_DIR）。**不在这儿
  // 再拼一次 `~/.claude`** —— 那个 env 一设就会写进一棵 Claude Code 根本不读的旧树，
  // 而症状是「点了修复、按钮还在」，看不出是写错了地方。
  const out = [path.join(CLAUDE_HOME, "settings.json")];
  for (const f of vscode.workspace.workspaceFolders || []) {
    if (f.uri.scheme === "file") out.push(path.join(f.uri.fsPath, ".claude", "settings.local.json"));
  }
  return out;
}

/** 把注册写进全部目标文件。返回实际改动过的文件列表（一个都没改 = 本来就是对的）。 */
export function fixPermHookWiring(): string[] {
  const cmd = `python3 "${hookScriptPath()}"`;
  const written: string[] = [];
  for (const f of hookSettingsTargets()) {
    if (mergeHookInto(f, cmd)) written.push(f);
  }
  return written;
}

/** 这份 settings 里所有指向本 hook 的命令串（去重）。读不出 / 坏 JSON → 空数组。
 *  **只读不写**：判「注册在不在、指向哪儿」全靠它，别为此再调一次 mergeHookInto。 */
export function hookCommandsIn(file: string): string[] {
  const out = new Set<string>();
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return [];
    const data = JSON.parse(raw);
    for (const groups of Object.values((data?.hooks || {}) as Record<string, unknown>)) {
      for (const g of (Array.isArray(groups) ? groups : []) as any[]) {
        for (const h of (Array.isArray(g?.hooks) ? g.hooks : []) as any[]) {
          const cmd = String(h?.command || "");
          if (cmd.includes(HOOK_SCRIPT_NAME)) out.add(cmd);
        }
      }
    }
  } catch {
    /* 文件不在 / 坏 JSON：当没注册。fail 朝「显示警告」偏，同 Python 侧口径 */
  }
  return [...out];
}

const GLOBAL_WRITE_TS_KEY = "permHookGlobalWrittenAt";
const globalAliveCache = { at: 0, val: true };
const GLOBAL_ALIVE_TTL_MS = 10_000;

function globalSettingsFile(): string {
  return path.join(CLAUDE_HOME, "settings.json");
}

/** 全局那份 settings 到底留不留得住我们写进去的注册 —— **用证据判，不嗅平台**。
 *
 *  判据：我们写进去过（memento 记了时刻），而现在它不在了 = 被整份覆盖掉了。
 *  Ona 的 `welcome-claude.sh` 每开一个 login shell 就 `jq -n '{env:…}' >` 它，
 *  实测 8 秒就没；但这套判据不认平台、不看主机名，换到 WSL2 自然就回 true。
 *
 *  **没写过 → 回 true**（还没有证据说它存不住，别提前劝退用户去试）。
 *  10 秒节流：renderTopBar 每帧都会问它，而这是一次磁盘读。 */
function globalHookAlive(): boolean {
  const wroteAt = memento?.get<number>(GLOBAL_WRITE_TS_KEY) || 0;
  if (!wroteAt) return true;
  const now = Date.now();
  if (now - globalAliveCache.at < GLOBAL_ALIVE_TTL_MS) return globalAliveCache.val;
  globalAliveCache.at = now;
  globalAliveCache.val = hookCommandsIn(globalSettingsFile()).length > 0;
  return globalAliveCache.val;
}

/** 扩展安装根（`…/extensions/`）。重指只敢动落在这底下的陈旧路径，见 repointStaleHook。 */
let extensionsRoot = "";

/** 陈旧注册就地重指：扩展升级后目录名带版本号会变，旧注册指向一个不存在的脚本，
 * 而 hook 静默不跑 —— 症状与从没装过完全一样，且**自愈只治 unwired，治不到它**。
 *
 * 三条护栏，缺一不可（每条都对应一种会把事情弄更糟的写法）：
 * ① **没有注册就不写、不新建文件**。「条目缺失」是 Ona 把全局那份整份冲掉的形态，
 * 跟着写就是去跑那场赢不了的竞赛；也避免在无关仓库里凭空建出配置文件。
 * ② **旧路径必须也落在扩展安装根之下**才动。指向别处 = 用户拿 `cutletBro.scriptPath`
 * 指的 宿主仓库 源码版，那是他的明确选择。碰它还会让两个窗口（一个设了该配置、一个没设）
 * 每次 activate 互相改回去，两边都静默。
 * ③ 内容没变时 `mergeHookInto` 自己返回 false，不空写磁盘。 */
export function repointStaleHook(file: string, hookScript: string, extRoot: string): boolean {
  const cmds = hookCommandsIn(file);
  if (!cmds.length) return false;                              // ① 没注册 → 不碰
  const stale = cmds.filter((c) => !c.includes(hookScript));
  if (!stale.length) return false;                             // 已经是当前这份
  if (!extRoot || !stale.every((c) => c.includes(extRoot))) return false;  // ②
  return mergeHookInto(file, `python3 "${hookScript}"`);       // ③
}

/** activate 时扫一遍目标文件做重指。返回改过的文件。
 *  与自愈共用两道既有闸：用户点过一次修复（opt-in）+ `cutletBro.autoHealHooks`。 */
function repointStaleHookRegistrations(): string[] {
  if (!memento?.get<boolean>(HEAL_OPT_IN_KEY)) return [];
  if (!vscode.workspace.getConfiguration("cutletBro").get<boolean>("autoHealHooks", true)) return [];
  const hookScript = hookScriptPath();
  const fixed: string[] = [];
  for (const f of hookSettingsTargets()) {
    try {
      if (repointStaleHook(f, hookScript, extensionsRoot)) fixed.push(f);
    } catch {
      /* 坏 JSON（多半是 JSONC 或手写坏了）：mergeHookInto 会抛，绝不覆盖用户的设置 */
    }
  }
  return fixed;
}

// —— 横幅模型与点击回执：**纯函数**，不碰弹窗、不读 vscode，用例直接喂数据 ——

export interface WireBanner {
  kind: "unwired" | "silent";
  n: number;
  total: number;
  projects: string[];
  /** 这条横幅上的按钮点下去**能不能改变什么**。false → 标签换成「为什么修不了」、只出报告。 */
  fixable: boolean;
}

function insideAny(cwd: string, folders: string[]): boolean {
  return folders.some((f) => cwd === f || cwd.startsWith(f.endsWith("/") ? f : `${f}/`));
}

/** 顶栏该出哪几条横幅。
 *
 *  · 计数优先读 `active`（只含 at-risk 项目）；旧 Python 副本没有它 → 回落 `summary` + 旧行为，
 *    「后端老到不会回答」不等于「接线好」，但也不该因此静默 —— 回落即旧口径，宁可多报。
 *  · `fixable` 的判据按 kind 分开，因为**修法本来就不同**：
 *      unwired → 写一份注册就能解决，前提是我们够得着（项目在某个工作区里，或全局那份活得住）；
 *      silent  → 注册已经在了，重写同样的内容不会让它变好（自愈也明写「不治 silent」）。
 *                所以 silent 一律 false：按钮改成「为什么修不了」，点了出诊断，不写盘。 */
export function wireBanners(
  wiring: PermWiring | null | undefined,
  opts: { folders: string[]; globalHookAlive: boolean },
): WireBanner[] {
  if (!wiring || !wiring.summary) return [];
  const s = wiring.summary;
  const counts = wiring.active || {
    total: s.ok + (s.pending || 0) + (s.dormant || 0) + s.silent + s.unwired,
    silent: s.silent, unwired: s.unwired,
  };
  const out: WireBanner[] = [];
  for (const kind of ["unwired", "silent"] as const) {
    const n = counts[kind] || 0;
    if (!n) continue;
    const projects = Object.entries(wiring.projects || {})
      .filter(([, v]) => v.status === kind && (!wiring.active || v.at_risk !== false))
      .map(([k]) => k);
    const fixable = kind === "unwired"
      && (opts.globalHookAlive || projects.some((p) => insideAny(p, opts.folders)));
    out.push({ kind, n, total: counts.total, projects, fixable });
  }
  return out;
}

/** 点完按钮给的那份回执。**三段实话**：写了什么 / 覆盖到谁 / 谁覆盖不到及为什么。
 *
 *  原来两条分支（真写了 / 一个都没改）落到同一句「已写入 hook 注册」，而横幅纹丝不动 ——
 *  用户唯一能得到的结论就是「点了没用」。这个函数存在的全部理由就是把那三件事说出来。 */
export function fixReport(input: {
  wrote: string[];
  banners: WireBanner[];
  projects: PermWiring["projects"];
  folders: string[];
  globalFile: string;
  globalHookAlive: boolean;
  dryRun: boolean;
}): { headline: string; detail: string } {
  const { wrote, banners, projects, folders, globalFile, dryRun } = input;
  const bullet = (xs: string[]): string => xs.map((x) => `  · ${x}`).join("\n");
  const parts: string[] = [];

  if (dryRun) parts.push(t("wire.repNoWrite"));
  else if (wrote.length) parts.push(t("wire.repWrote", { list: bullet(wrote) }));
  else parts.push(t("wire.repNoWrite"));

  const flagged = banners.filter((b) => b.kind === "unwired").flatMap((b) => b.projects);
  const covered = flagged.filter((p) => insideAny(p, folders));
  const uncovered = flagged.filter((p) => !insideAny(p, folders));
  if (covered.length && !dryRun) parts.push(t("wire.repCovered", { list: bullet(covered) }));
  if (uncovered.length) {
    parts.push(t("wire.repUncovered", { list: bullet(uncovered), global: globalFile }));
    if (!input.globalHookAlive) parts.push(t("wire.repGlobalDead"));
  }

  const silent = banners.filter((b) => b.kind === "silent").flatMap((b) => b.projects);
  const stale = silent.filter((p) => projects[p]?.registered_stale);
  const dead = silent.filter((p) => !projects[p]?.registered_stale);
  if (stale.length) parts.push(t("wire.repSilentStale", { list: bullet(stale) }));
  if (dead.length) parts.push(t("wire.repSilentDead", { list: bullet(dead) }));

  parts.push(t("wire.repTail"));
  const headline = dryRun ? t("wire.repTitleDry")
    : wrote.length ? t("wire.repTitleWrote", { n: String(wrote.length) })
      : t("wire.repTitleNoop");
  return { headline, detail: parts.join("\n\n") };
}

// 批量归档的"古老"阈值（天）。可配 cutletBro.staleDays，默认 60（保守，与 plan 一致）。
/** 「久未动」折叠段的天数（cutletBro.foldInactiveDays）。默认 14，同官方
 *  `claudeCode.archiveInactiveSessions` 的默认值。0 或负数 = 关掉这一段，不是数 = 按默认。
 *  不能照抄下面的 staleDays()：它把 0 当成「用默认值」。 */
export function foldInactiveDays(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("foldInactiveDays");
  if (typeof n !== "number" || !Number.isFinite(n)) return 14;
  return n > 0 ? n : 0;
}

function staleDays(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("staleDays");
  return n && n > 0 ? n : 60;
}

// 机器判定 DONE 的归档阈值（天）。可配 cutletBro.staleDaysMachine，默认 90——比手动
// 标记的 60 天更保守：用户从没表过态，多等 30 天再让它进归档池。
function staleDaysMachine(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("staleDaysMachine");
  return n && n > 0 ? n : 90;
}

// 可选列白名单（cutletBro.columns）。配置=允许显示；自动隐藏（同质/无数据）叠加在其上。
// 只有 state/title 恒显，其余（含 ago）都可隐。ALL_OPTIONAL_COLS 是全集（「列」按钮列的就是它），
// 默认只开 DEFAULT_COLS：上下文与花费是每行都要看的两个数，其余七列按需从「列」按钮勾回
// 。改默认要同步改 package.json 里 cutletBro.columns 的 default。
const ALL_OPTIONAL_COLS = ["branch", "project", "uuid", "mem", "cpu", "total", "ctx", "cost", "ago"];
const DEFAULT_COLS = ["ctx", "cost"];
function enabledColumns(): Set<string> {
  // package.json 有默认数组，故 get() 未设时返回默认、用户设空 [] 时返回 [] → 尊重"全隐"。
  // 拿不到数组（配置损坏、测试替身不读 package.json）时回落同一份默认。
  const arr = vscode.workspace.getConfiguration("cutletBro").get<string[]>("columns");
  return new Set((Array.isArray(arr) ? arr : DEFAULT_COLS).map((c) => c.toLowerCase()));
}

// ctx% 的上下文窗口（token）。默认 1,000,000——本社区跑 opus-4-8[1m]，固定 1M 让百分比
// 单调可比（区别于 Python 独立 TUI 的"按会话大小猜窗口"启发式，那会让小会话虚高）。
// 200k 模型用户可改小。传给 Python 的 CUTLET_CTX_WINDOW 覆盖其启发式。
function contextWindowTokens(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("contextWindowTokens");
  return n && n > 0 ? n : 1_000_000;
}

// 估算态的三个口径旋钮 → 传给 Python 的 CUTLET_* 环境变量。
// 【为什么必须有这个】Python 侧只认环境变量，而扩展宿主里【没有任何 CUTLET_*】：用户在
// shell 里设了以为面板会跟着变，不会——那三个变量原来是纯命令行旋钮，面板永远吃默认值，
// 面板侧根本没法配。做成设置项之后两边才是同一套口径（Ona 三轮实测发现）。
// 只在用户显式设了才传：不传 = 让 Python 用它自己的默认（K 的默认值带测量日期，
// 在 TS 这边硬写一份等于把它冻在今天，脚本升了级面板还按老 K 算）。
function scopeEnv(): Record<string, string> {
  const cfg = vscode.workspace.getConfiguration("cutletBro");
  const env: Record<string, string> = {};
  const k = cfg.get<number>("costK");
  if (k && k > 0) env.CUTLET_COST_K = String(k);
  const b = cfg.get<number>("budgetUsd");
  if (b && b > 0) env.CUTLET_BUDGET_USD = String(b);
  const tz = (cfg.get<string>("weekTz") || "").trim();
  if (tz) env.CUTLET_WEEK_TZ = tz;
  return env;
}

// —— 取数并发闸（修「搜索中打断不了、Esc 没用」）——
//
// 老行为：每次取数直接起一个 python3，旧的既不杀也不追踪，结果按【完成顺序】写进 lastBoard。
// 于是搜一个慢词（grep 一存在 Python 侧就绕过 window/top 全扫历史）后按 Esc，Esc 那次
// 空查询很快返回、先画回默认视图，稍后那个慢 grep 才返回、又把搜索结果【冲回去】——
// 用户看到的就是「按了 Esc 没反应」。Esc 的按键处理其实一直是好的，被覆盖的是结果。
//
// 修法三条：
//   ① 请求序号：只认最后一次请求的结果，晚到的陈旧结果直接丢弃（这条单独就能治好 Esc）；
//   ② 杀旧进程：**只在用户显式换了查询时**才 kill 被取代的 python3，否则慢 grep 会在后台
//      一直烧 CPU 到 15s 超时，连点几次搜索就是几个全盘扫描并发跑；
//   ③ 定时刷新遇到「上一次还没回来」直接跳过这一拍（合并，而不是叠加）。
//
// ⚠️ ②【绝不能】改成「每次取数都 kill 上一个」——那样定时刷新会把还没跑完的正常取数掐死。
// 实测本机一次 `--json-full --top 60` 要 **4.6~4.7 秒**（当时还没有扫描缓存；2026-10-03 有缓存时
// 全取 164 个约 1.5 秒，但缓存冷的那几拍要 10 秒以上，这条照旧成立），而 refreshSeconds 默认 **5 秒**，
// 余量只有 0.3 秒：稍微慢一点，每一拍都在杀上一拍，refresh() 永远跑不完 → lastBoard 永不
// 更新 → 顶栏预算条、会话表全部停在旧帧甚至空帧。这个回归我在第一版里真犯过，别再犯。
// 判据是「这次请求是不是要取代另一个【不同的】查询」，不是「有没有上一个在跑」。
let fetchSeq = 0;
let inflightFetch: cp.ChildProcess | undefined;
let fetchBusy = false;                 // 有取数在飞（供 autoRefresh 跳拍用）
let fetchFailStreak = 0;               // 连续几次取数失败（超时、报错）；取回一帧清零

/** 平时取数的超时。 */
export const FETCH_TIMEOUT_MS = 15000;
/** 搜索取数的超时：缓存冷的时候要把 7 天没看过的老文件解析一遍。 */
export const SEARCH_TIMEOUT_MS = 60000;
/** 窗口里还没出过一帧、或上一次取数失败之后的超时（0.70.2）。
 *  0.68.1 的取数在空闲机器上实测 8–11 秒、5.6MB，负载冲到 13 以上就超过 15 秒被 SIGTERM，被掐的取数一帧也不出；
 *  窗口刚重载时首帧就超时，面板停在空占位。这两种情况放宽到 45 秒，平时的 15 秒不变：已有一帧在屏上时，
 *  偶发一次超时只是保留上一帧，不用为它把每次取数都放宽。 */
export const FETCH_RETRY_TIMEOUT_MS = 45000;
/** 一次取数 stdout 的读取上限（0.72.9）。0.72.8 及以前是 8MB：2026-11-27 一帧 1711 行，缩进输出 8.9M 字符，
 *  撞穿上限，`execFile` 报 ERR_CHILD_PROCESS_STDIO_MAXBUFFER 并杀掉子进程，整次取数作废、看板空白，
 *  而这次取数只跑了 10 秒、根本没超时——面板那句「取数超时或失败」把成因藏住了。
 *  Python 侧同时改成紧凑输出（同一帧 6.7M 字符）；这里放到 64MB，给会话数继续涨留一个数量级的余量。 */
export const FETCH_MAX_BUFFER = 64 * 1024 * 1024;

/** 取数失败的成因：`buffer` 输出撑破 FETCH_MAX_BUFFER；`timeout` 超时被 SIGTERM；`exit` 起不来或非零退出；`parse` 输出不是 JSON。 */
export type FetchFailureKind = "buffer" | "timeout" | "exit" | "parse";
export function fetchFailureKind(err: { code?: unknown; killed?: boolean; signal?: unknown }): FetchFailureKind {
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "buffer";
  if (err.killed === true && err.signal === "SIGTERM") return "timeout";
  return "exit";
}
/** 最近一次取数失败的成因与当时的超时（毫秒），状态栏提示读它；取回一帧即清空。 */
let lastFetchFailure: { kind: FetchFailureKind; timeoutMs: number } | undefined;

/** 第一次取数失败后的占位帧：还是占位（`__load` 在）才改成 `failed`，真取回过的帧原样返回。 */
export function markLoadFailed(board: Board): Board {
  return board.__load ? { ...board, __load: "failed" } : board;
}

/** 这一次取数给多久：搜索 60 秒；否则屏上已有一帧且上次没失败给 15 秒，其余给 45 秒。 */
export function fetchTimeoutMs(search: boolean, loaded: boolean, failStreak: number): number {
  if (search) return SEARCH_TIMEOUT_MS;
  return loaded && failStreak === 0 ? FETCH_TIMEOUT_MS : FETCH_RETRY_TIMEOUT_MS;
}

/** 本机默认取几个会话（cutletBro.top 的默认值，package.json 里同一个数）。
 *  2026-10-03 从 60 改成 500：官方会话列表不设上限；有扫描缓存后取 60 个和全取 164 个都约 1.5 秒。
 *  不取 0（不封顶）：搜索上限 SEARCH_CAP、远端上限都是 500；扫描缓存上限 SCAN_CACHE_MAX=4000，
 *  本机每个会话连同子 agent 边车约占 3.2 条，500 个会话装得下，几千个就会把缓存挤爆、每拍重扫。
 *  缓存冷的时候（全取 164 个要 25 秒，超过下面的 15 秒超时）靠 Python 侧边扫边写，两三拍内加载完，
 *  见 session_state.SCAN_CACHE_FLUSH_EVERY_S。 */
export const DEFAULT_TOP = 500;

/** 窗口失焦、看板与会话图都不可见时，定时刷新至少隔这么多秒。
 * 一次 `--json-full` 取数缓存热时约 1.5 个 CPU 秒，每 5 秒一次就是 0.3 核，而用户这时根本看不见看板；
 * 30 秒一次降到约 0.05 核。等授权与会话注册表两条推送唤醒、窗口重新获焦、看板变可见都照旧即时刷新。 */
export const BACKGROUND_REFRESH_SECONDS = 30;
/** 定时器的间隔（秒），activate 里按 `cutletBro.refreshSeconds` 赋值；后台判据与定时器读同一个值。 */
let autoRefreshSec = 5;

// —— 取数比刷新间隔还慢时的退让（0.59.2）——
//
// 2026-11-12 在 Ona 8 核环境上实测：653 个会话、6 条线并行时，扩展里一次 `--json-full` 要 5.4~6.5 秒
// （同一时刻 shell 里单跑 3.1~3.5 秒、约 2 个 CPU 秒，慢的那几拍有扫描缓存要补，约 4.5 个 CPU 秒），
// 比 5 秒的间隔还长。原来的纪律只有「上一拍没回来就跳过」，于是 5 秒一拍、遇忙跳一拍，
// 采样 40 秒里有 27 秒在取数，在正常优先级上一直吃着大半个核，而机器越忙取数越慢、越停不下来。
// 改成：后台取数（定时、唤醒）距上一次取数结束的空档不短于上一次取数的耗时 —— 占空比封顶 50%，
// 周期是 max(refreshSeconds, 两倍耗时)；不够就按差额补排一拍，不是干等下一个整拍。
// 机器不忙时一次取数 1.5 秒，5 秒的节拍照旧；显式动作（搜索、↻、pin、看板变可见）不受限。
// 后台取数的子进程同时降到 nice 10，跟其它后台线一个档，抢不过前台的会话与编辑器。
// ⚠️ 别改成「每次取数都 kill 上一个」，理由见上方「取数并发闸」那段的 ⚠️。
export const BACKGROUND_NICE = 10;
let lastFetchDurMs = 0;               // 上一次取数（不论谁发起）用了多久
let backoffTimer: NodeJS.Timeout | undefined;

/** 后台取数还要等多少毫秒：空档至少是 max(floorMs, 上一次耗时)，已经够了返回 0。 */
export function backoffWaitMs(now: number, lastEnd: number, lastDurMs: number, floorMs = 0): number {
  return Math.max(0, lastEnd + Math.max(floorMs, lastDurMs) - now);
}

/** 本机这一拍取几个。`minimum: 0` 只在设置界面里给警告，get 拿到的仍是原值：负数到 Python 会走
 *  `stamped[:-n]` 从尾巴上砍掉几个，1.5 会让 argparse 的 type=int 报错、整张看板取数失败。 */
export function localTop(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("top");
  return Number.isInteger(n) && (n as number) >= 0 ? (n as number) : DEFAULT_TOP;
}

/** 状态栏提示里追加的成因行；成因没记下（被取代的取数、测试桩）就不加。 */
export function fetchFailureTip(f = lastFetchFailure): string {
  if (!f) return "";
  return "\n" + t(`sb.why.${f.kind}`, { mb: FETCH_MAX_BUFFER / 1024 / 1024, s: Math.round(f.timeoutMs / 1000) });
}

// 调 Python 取 {usage, wsl, sessions} 一次全拿。失败返回 null（状态栏据此显降级态，不抛错卡住扩展）。
// cancelPrevious=true 仅由「用户换了查询」的路径传（搜索提交 / 清除 / ↻）。
// background=true 由定时与唤醒两条后台路传：子进程降到 nice BACKGROUND_NICE，见 backoffWaitMs 上方的注释。
function fetchBoard(cancelPrevious = false, background = false): Promise<Board | null> {
  const cfg = vscode.workspace.getConfiguration("cutletBro");
  // 固定按最后活动时间取（0.11.8）：看板段内顺序不再按状态档排，见 renderTable 的 openFirst。
  const sort = "mtime";
  const win = cfg.get<number>("window");
  const sp = scriptPath();
  // 默认 --window 0 --top 500（DEFAULT_TOP）。只看近期改 cutletBro.window=1440。
  const args = [sp, "--json-full", "--sort", sort,
    "--window", String(win ?? 0), "--top", String(localTop())];
  // 搜索态：追加 --grep=<q>（= 形式防 q 以 '-' 开头被 argparse 误判）。Python 侧 grep 一存在
  // 即绕过 window/top 全扫，所以这里不必改 window/top。
  if (searchQuery) args.push(`--grep=${searchQuery}`);
  const query = searchQuery;
  const timeoutMs = fetchTimeoutMs(!!searchQuery, !lastBoard.__load, fetchFailStreak);
  return new Promise((resolve) => {
    // 只有「用户换了查询」才杀上一个：那次的结果确实没人要了，让它继续全盘 grep 纯属浪费。
    // 定时刷新不杀（见上方 ⚠️）。已退出的进程 kill() 是 no-op，不必先判活。
    if (cancelPrevious) inflightFetch?.kill();
    const child = cp.execFile(
      "python3",
      args,
      // CUTLET_HOST_PID：本扩展宿主的 pid。官方扩展起的 CLI 是它的子进程（同一个宿主进程），
      // Python 据此判每个会话「开在本窗口」还是别处。
      // 搜索给 60 秒：缓存冷的时候（缓存版本刚升、或搜到 7 天没看过的老文件）要把它们解析一遍，
      // 本机 172 个文件约 11 秒，语料再大就过了 15 秒，整次搜索作废、什么都不显示。
      { timeout: timeoutMs, maxBuffer: FETCH_MAX_BUFFER,
        env: { ...process.env, CUTLET_CTX_WINDOW: String(contextWindowTokens()),
               CUTLET_HOST_PID: String(process.pid), ...scopeEnv(),
               CUTLET_WORKSPACE_TRUSTED: vscode.workspace.isTrusted ? "1" : "0" } },
      (err, stdout) => {
        if (inflightFetch === child) inflightFetch = undefined;
        if (err) {
          lastFetchFailure = { kind: fetchFailureKind(err), timeoutMs };
          resolve(null);
          return;
        }
        try {
          const b = JSON.parse(stdout) as Board;
          if (query) b.__query = query;
          lastFetchFailure = undefined;
          resolve(b);
        } catch {
          lastFetchFailure = { kind: "parse", timeoutMs };
          resolve(null);
        }
      }
    );
    inflightFetch = child;
    // 后台取数让路给前台（0.59.2）：起来就降优先级。Python 侧要先 import 一百多毫秒才开始干活，
    // 这点竞态不影响；降不了（pid 已退出、平台不支持）就照原优先级跑，不影响取数本身。
    if (background && child.pid) {
      try { os.setPriority(child.pid, BACKGROUND_NICE); } catch { /* 照原优先级跑 */ }
    }
  });
}

/** Native adapter implementation, invoked only after the capability/command gate.
 * Exported for adapter regression tests; this is not a webview message entry.
 */
export async function openNativeSession(row: Session | undefined, link: string, legacyId = row?.session_id): Promise<void> {
    // native_rollouts给原生会话空engine_run_dir；codex_source给隔离流水线实际运行目录。
    // 原生会话用Codex扩展的聊天编辑器恢复原线程，流水线仍查看回报。
    if (row?.engine === "codex") {
      if (row.engine_run_dir) {
        await handleMessage({ action: "openReport", sessionId: row.session_id, targetRef: row.session_ref });
      } else {
        await vscode.commands.executeCommand("vscode.openWith",
          vscode.Uri.parse(`openai-codex://route/local/${encodeURIComponent(row.session_id)}`),
          "chatgpt.conversationEditor", { viewColumn: vscode.ViewColumn.Active, preview: false });
      }
      return;
    }
    // 后台正在无头跑的会话：先警示再开（0.11.0）。弹窗本身出错就照开 —— 拦不住比打不开强。
    if (headlessRunning(row)) {
      try {
        const go = t("open.headlessGo");
        const pick = await vscode.window.showWarningMessage(t("open.headlessWarn"), { modal: true }, go);
        if (pick !== go) return;
      } catch { /* 照开 */ }
    }
    // 住在别处的行（0.45.0）：本窗口面板读不到，到那个文件夹的窗口里开。找不到这一行（快速选择里的游离会话）按 here。
    if (row && homeOf(row) === "away") { await openAway(row, link); return; }
    if (legacyId) deepLinked.add(legacyId);
    vscode.env.openExternal(vscode.Uri.parse(link));
    return;
}

// Native UI action adapters are host-owned. Webview messages cannot register
// capabilities, supply a profile or select a different target/source.
let sessionActions: SessionActions | undefined;
const candidateRegistrations = new Map<string, { dispose(): void; router: SessionActions; token: unknown; legacyOpen: boolean; legacyCreate?: () => Promise<unknown> }>();
export function setSessionActions(actions: SessionActions | undefined): void { sessionActions = actions; }
function actions(): SessionActions {
  if (sessionActions) return sessionActions;
  const router = new SessionActions(pythonActionBridge(path.join(path.dirname(scriptPath()), "window_actions.py")));
  const add = (harness: string, label: string, extensionId: string | null,
               bindings: ActionAdapter["bindings"], unsupported: string[], legacyOpen = false, legacyCreate?: () => Promise<unknown>) => {
    const registration = router.register({ harness, label, bindings,
      capabilities: async (_target, profile) => {
        const version = extensionId ? vscode.extensions.getExtension(extensionId)?.packageJSON?.version || null : null;
        return candidateCapabilities(harness, profile, version, new Set(unsupported));
      } });
    candidateRegistrations.set(harness, { ...registration, router, token: router.token(harness), legacyOpen, legacyCreate });
  };
  add("claude-code", "Claude Code", "anthropic.claude-code", {
    create_interactive: async () => vscode.commands.executeCommand("claude-vscode.editor.open"),
    open_existing: async (cmd) => {
      const row = localActionRow(cmd.target.id, cmd.target.harness, cmd.target);
      if (!row) throw new Error("Session source changed; refresh before opening.");
      const prompt = cmd.payload.prompt;
      return openNativeSession(row, deepLink(row.session_id)
        + (typeof prompt === "string" ? `&prompt=${encodeURIComponent(prompt)}` : ""));
    },
    archive: async (cmd) => {
      const row = localActionRow(cmd.target.id, cmd.target.harness, cmd.target);
      if (!row?.project_dir) throw new Error("The native archive source is missing.");
      return runScript([`--trash=${row.session_id}`, `--project=${row.project_dir}`]);
    },
  }, ["interrupt"], true, async () => vscode.env.openExternal(vscode.Uri.parse("vscode://anthropic.claude-code/open")));
  add("codex", "Codex", "openai.chatgpt", {
    create_interactive: async () => vscode.commands.executeCommand("chatgpt.newCodexPanel"),
    open_existing: async (cmd) => {
      if (cmd.payload.prompt !== undefined) throw new Error("The installed Codex route cannot prefill a prompt.");
      return vscode.commands.executeCommand("vscode.openWith",
        vscode.Uri.parse(`openai-codex://route/local/${encodeURIComponent(cmd.target.id)}`),
        "chatgpt.conversationEditor", { viewColumn: vscode.ViewColumn.Active, preview: false });
    },
  }, ["interrupt", "archive"], true);
  // The dsh host's ctx.uiWorkspace/ctx.sessions API is not a VS Code route.
  add("dsh", "dsh", null, {}, ["create_interactive", "open_existing", "interrupt", "archive"]);
  sessionActions = router;
  return router;
}

export function registerSessionActionAdapter(adapter: ActionAdapter, provider?: SessionActionContextProvider): { dispose(): void } {
  const router = actions();
  // Replace only our unverified built-in declaration. Other live registrations
  // remain exclusive, and every replacement invalidates pending preparations.
  candidateRegistrations.get(adapter.harness)?.dispose();
  candidateRegistrations.delete(adapter.harness);
  return router.register(adapter, provider);
}

function sameActionRef(a: unknown, b: unknown): boolean {
  const qualified = (x: any): x is SessionRef => !!x && typeof x === "object"
    && [x.harness, x.id, x.env].every((v) => typeof v === "string" && !!v.trim());
  return qualified(a) && qualified(b) && a.harness === b.harness && a.id === b.id && a.env === b.env;
}

/** Resolve before filtering local rows. A supplied ref never falls back to ID. */
function localActionRow(id: string, harness?: string, targetRef?: unknown): Session | undefined {
  const hits = lastBoard.sessions.filter((row) => row.session_id === id
    && (targetRef === undefined || sameActionRef(row.session_ref, targetRef)));
  if (hits.length !== 1) return undefined;
  const row = hits[0];
  return !row.__remote && (!harness || engineOf(row) === harness)
    && (targetRef === undefined || sameActionRef(row.session_ref, targetRef)
      && row.session_ref?.id === row.session_id && row.session_ref.harness === engineOf(row)) ? row : undefined;
}
export type { SessionActionContext, SessionActionContextProvider } from "./sessionActions";
export function setSessionActionContext(harness: string, provider: SessionActionContextProvider): void {
  actions().setContext(harness, provider);
}
async function actionContext(harness: string): Promise<SessionActionContext | undefined> {
  // Only the actual execution adapter can attest runtime, credentials, access
  // and isolation. A workspace list, user name or host brand is insufficient.
  return actions().context(harness);
}
async function actionTarget(row: Session, context: SessionActionContext): Promise<SessionRef | undefined> {
  const ref = await context.resolveTarget(row.session_id);
  return ref && ref.id === row.session_id && ref.harness === engineOf(row)
    && ref.env === context.profile.location
    && (!row.session_ref || sameActionRef(row.session_ref, ref)) ? ref : undefined;
}
function actionSource(kind: "human" | "system" = "human"): Command["source"] {
  const ref = `vscode-click:${vscode.env.sessionId}:${crypto.randomUUID()}`;
  return { kind, ref, evidence: [{ ref, adapter_version: extVersion || null, observed_at: Date.now() / 1000 }] };
}
const actionLabel = (op: SessionOperation): string => ({
  create_interactive: t("act.newSession"), open_existing: lang() === "zh" ? "打开会话" : "Open session",
  interrupt: lang() === "zh" ? "停止会话" : "Stop session", archive: t("act.delete"),
})[op];
const missingActionContext = (): string => lang() === "zh"
  ? "缺少绑定原生会话的环境或来源证据，尚不能执行此动作。"
  : "Native session/environment evidence is missing; this action is unavailable.";
const harnessLabel = (harness: string): string => actions().list().find((a) => a.harness === harness)?.label || harness;
/** Reader-facing availability text (pages/COPY.md §七). Capability codes and
 * adapter route details stay in tests and logs; fixed host reasons are
 * localized, and an adapter-supplied reason follows a localized lead.
 * Empty means available, or no reason to show.
 */
function availabilityText(operation: SessionOperation, harness: string, status: string, reason: string, request?: string): string {
  // English leads with the action ("Creating dsh sessions …") so a truncated description still says what is unavailable.
  const kw = { a: t(`op.${operation}`), h: harnessLabel(harness) };
  if (status === "legacy") return t("avail.legacy", kw);
  if (status === "reconcile") return t("avail.reconcile", { k: (request || "").slice(0, 8) });
  if (status === "unsupported") return !reason || reason === NO_ROUTE_REASON
    ? t("avail.unsupported", kw) : t("avail.unsupportedWhy", { ...kw, r: reason });
  if (reason === NO_PROFILE_REASON) return t("avail.noEnv", kw);
  if (reason === NO_JOURNAL_REASON) return t("avail.noJournal", kw);
  return reason ? t("avail.unknown", { ...kw, r: reason }) : "";
}

interface CapturedSessionAction { router: SessionActions; harness: string; token: unknown; }
export async function nativeSessionAction(operation: SessionOperation, row: Session, source = actionSource("system"),
                                          payload: Command["payload"] = {}, captured?: CapturedSessionAction): Promise<void> {
  try {
    const router = actions(), token = captured ? captured.token : router.token(engineOf(row));
    if (captured && (router !== captured.router || engineOf(row) !== captured.harness
        || router.token(engineOf(row)) !== token)) throw new Error("Session adapter registration changed; query again.");
    const context = await actionContext(engineOf(row));
    const profile = context?.profile, target = context && await actionTarget(row, context);
    if (!profile || !target) {
      const unavailable = await router.unbound(operation, engineOf(row), profile);
      vscode.window.showWarningMessage(availabilityText(operation, engineOf(row), unavailable.status, unavailable.reason)
        || `${actionLabel(operation)}: ${missingActionContext()}`);
      return;
    }
    const available = await router.describe(operation, target, profile, source, payload);
    if (!available.enabled) {
      vscode.window.showWarningMessage(availabilityText(operation, engineOf(row), available.capability.status, available.reason)
        || `${actionLabel(operation)}: ${missingActionContext()}`);
      return;
    }
    if (!localActionRow(row.session_id, engineOf(row), row.session_ref)) throw new Error("Session target changed; refresh before acting.");
    await router.invoke(operation, target, profile, source, token, payload);
    // A native call receipt is not proof of a visible, interactive conversation.
  } catch (e) { vscode.window.showErrorMessage(`${actionLabel(operation)}: ${String((e as Error).message || e)}`); }
}

async function pickNewSession(): Promise<void> {
  const router = actions();
  const legacy = [...candidateRegistrations.entries()].find(([harness, value]) => value.router === router
    && value.token === router.token(harness) && value.legacyCreate);
  // Preserve the existing successful entry while native creation is incremental.
  if (!router.hasUICreators() && legacy) { await legacy[1].legacyCreate!(); return; }
  if (!router.list().length) { await vscode.env.openExternal(vscode.Uri.parse("vscode://anthropic.claude-code/open")); return; }
  const items = await Promise.all(router.list().map(async (adapter) => {
    let status: string, reason: string, enabled = false, request: string | undefined;
    const token = router.token(adapter.harness);
    const legacyCreate = legacy?.[0] === adapter.harness ? legacy[1].legacyCreate : undefined;
    try {
      if (legacyCreate) { status = "legacy"; reason = ""; enabled = true; }
      else ({ status, reason, enabled, request } = await router.creationAvailability(adapter.harness));
    }
    catch (e) { status = "unknown"; reason = String((e as Error).message || e); }
    // A reconcile entry keeps the original request it displayed; selecting it
    // must never fall back to an ordinary creation with a new key.
    return { label: adapter.label, harness: adapter.harness, enabled, legacyCreate, token,
      recheck: status === "reconcile" ? request ?? "" : undefined,
      description: availabilityText("create_interactive", adapter.harness, status, reason, request)
        || (enabled ? t("act.newSessionTip") : missingActionContext()) };
  }));
  const pick = await vscode.window.showQuickPick(items, { title: t("act.newSession") });
  if (!pick) return;
  if (!pick.enabled) { vscode.window.showWarningMessage(pick.description); return; }
  if (router !== actions() || router.token(pick.harness) !== pick.token) { vscode.window.showWarningMessage(missingActionContext()); return; }
  try {
    if (pick.legacyCreate) await pick.legacyCreate();
    else {
      const receipt = pick.recheck !== undefined ? await router.reconcileCreation(pick.harness, pick.recheck)
        : await router.create(pick.harness, actionSource());
      if (receipt.status === "confirmed") { if (statusBar) await refresh(); }
      else vscode.window.showWarningMessage(receipt.reason || "Creation was not confirmed.");
    }
  } catch (e) {
    vscode.window.showErrorMessage(e instanceof RecheckStaleError ? t("act.recheckStale", { k: e.request.slice(0, 8) })
      : String((e as Error).message || e));
  }
}

// 调脚本的管理命令（rename/trash），返回 {ok,error,...}。脚本侧统一输出 JSON。
// session_id / project_dir / title 可能以 '-' 开头，必须用 --opt=value 形式（见 Python 侧注释），
// 否则 argparse 把 dash 开头的值误判成选项。
function runScript(extraArgs: string[], timeout = 15000): Promise<{ ok: boolean; error: string | null; [k: string]: unknown }> {
  const sp = scriptPath();
  return new Promise((resolve) => {
    cp.execFile("python3", [sp, ...extraArgs], { timeout }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve({ ok: false, error: err ? String(err) : "no/invalid JSON from script" });
      }
    });
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// REMOTE —— 把 Ona 云端环境的会话并进本机看板
//
// 【拓扑，先记住这个，很多设计都从它来】
//   能不能【被看到】= 你在 Ona 控制面里有没有 id；能不能【去看别人】= 手上有没有凭据。
//   本机 WSL 有凭据、没 id ⇒ 能看别人，**永远不能被看**。所以这条路只有一个方向：
//   本机出站 `ona environment exec` 去取，没有任何入站通路，也不需要。
//
// 【合规】远端 `--json-full` 里 `first_prompt` 是用户发给 agent 的原文，
//   而 `title` 多数时候就是它的一个截断 —— **两个口径，别只记一个**：看板钉过名的走
//   `_pin_name` 的 24 个**字符**（CJK 不折算），只有钉名落地前那一帧才是 `_short_prompt`
//   的 26 个显示**列**（CJK 算 2 ⇒ 13 个汉字）。两个数都不是上限：用户手改的名字不截断。
//   口径全文见 `scrub()` 上方与合规台账。`scrub()` 管的是**留存与展示，管不了过境** ——
//   全量 JSON 仍然从容器传到本机，本区不假装解决了过境那一层。2026-09-24到2026-10-05之间这条判黄；
// 新判据下数据在公司系统之间搬（Ona ↔ 公司电脑）不记跨境，鸡排哥定级为绿，见合规台账。
// ══════════════════════════════════════════════════════════════════════════════

/** 远端取数周期。比本机那 5s 慢得多：远端整拍实测 4.0–4.6s，而且它不占本机刷新周期。 */
const REMOTE_PERIOD_MS = 25_000;
/** 环境列表重列周期。环境增删是分钟级的事，不值得每拍问一次。手动 ↻ 会强制重列。 */
const ENV_LIST_PERIOD_MS = 5 * 60 * 1000;
/** **激活后第一发**的延迟。理由见 `syncRemoteTimer()` —— 首发是「首次发现」，
 *  两个环境要连开约 5 个 `ona` 进程 × 52MB，而开机那几分钟磁盘和 CPU 最挤。
 *  远端行只有表格在消费，早 60 秒晚 60 秒对用户没区别。
 *  ⚠️ 只作用于激活路径；用户手动勾开关时立刻取，不走这个延迟。 */
const REMOTE_FIRST_DELAY_MS = 60_000;
/** `ona environment exec --timeout` 的值。
 *  ⚠️ **整数秒**：写 `"25s"` 会被 Go 的 flag 解析拒掉
 *  （`invalid argument "25s" for "--timeout" flag: strconv.ParseInt`）。
 *  默认是 120，太长——两个 120 同时到期会占住单飞槽好几个周期。4.6s 的实测对 25s 有约 4.4 倍余量。 */
const EXEC_TIMEOUT_SEC = 25;
/** 远端默认取几个：你没显式设过 cutletBro.top 时用它（见 remoteTop）。本机默认 2026-10-03 改成 500，
 *  远端不跟：远端 checkout 可能是旧版、没有边扫边写，超时又只有 25 秒，多出来的几百个会话全是冷的，
 *  跟到 500 就会在远端复现「每拍超时、每拍从 0 扫」，ONA 组一直是灰的。 */
const REMOTE_DEFAULT_TOP = 60;
/** 某源多久没刷新就判僵尸、标灰。**对齐 `mbridge.py:84` 的 `AGE_STALE_SEC = 60`** ——
 *  两张脸对同一个概念不能给两个数，将来抽独立 demo 时会对不上。 */
const AGE_STALE_SEC = 60;
/** **远端**源数上限。
 *
 * ⚠️ **这里刻意不等于 `mbridge.py:694` 的 `MAX_SOURCES = 3`（固件 MAXENV=3）**，
 * 因为两边数的不是同一样东西：mbridge 的 3 是**总源数**，本机 WSL 只是其中一路；
 * 而这个常量数的是**除本机之外**的远端环境。用户定的口径是「面板上一共三个环境
 * = 2 个 Ona + 1 个本机 外部账单插件」，换算过来远端上限就是 2。
 *
 * ⚠️ **改这个数必须同步改 CSS 里 `.envbar.env-N` / `.env-chip.env-N` 的颜色条数**
 * ——竖杠序号是 1..MAX_SOURCES（0 留给本机，不画杠），少一种颜色就是有一个环境
 * 的杠画不出来，而且是**静默**的（`env-3` 这个 class 根本没有规则匹配，不报错）。 */
const MAX_SOURCES = 2;

let remoteLog: vscode.OutputChannel | undefined;
/** 记一行可查痕迹。**排除、硬关、降级都必须留痕，不许静默。**
 *  要防的形状是「**不报错、只显示空**」：功能自己判断「这源不可用」然后什么都不说，
 *  用户看到的是一张少了几行的表，而那和「那边确实没会话」长得一模一样。
 *  （本仓在别处踩过同型，那份记录还没进 upstream，所以这里不给指针、把事说全。） */
let extCtx: vscode.ExtensionContext | undefined;
function rlog(msg: string): void {
  if (!remoteLog) {
    remoteLog = vscode.window.createOutputChannel(t("remote.channel"));
    // 懒创建 ⇒ activate 时拿不到它，只能在这里补登记，否则它不随扩展卸载而释放。
    extCtx?.subscriptions.push(remoteLog);
  }
  remoteLog.appendLine(`[${new Date().toISOString()}] ${msg}`);
}

/** 开发态开关。M10 那三个注入口**只在它为真时**才被读取。默认 false。 */
function devMode(): boolean {
  return vscode.workspace.getConfiguration("cutletBro").get<boolean>("devMode") === true;
}
/** 只在开发态下读环境变量，其余情况一律当没有。 */
function devEnv(name: string): string | undefined {
  return devMode() ? process.env[name] || undefined : undefined;
}

/** 【M1①】我是不是跑在 Ona 容器里。
 *
 * **为什么是「整体禁用」而不是「把自己排除掉」**：容器能看到什么、能进入谁，取决于
 * 有没有人在里面 `ona login` 过 —— 我们无法预测，也测不出来。实测两台 RUNNING 容器
 * 行为就不一样：一台 `ona environment list` 只返回它自己，另一台返回全部 6 个、
 * 而且能直接 `exec` 进第三台。跑在后一种（持完整用户级凭据）的容器上，本功能会按设计
 * 「发现所有在跑的环境并逐个进去」= **从一个容器向该用户全部环境扇出**。
 *
 * 判据为什么可靠：这两个变量在容器里是 **PID 1 就带着**的，整棵进程树逐级继承
 * （实测容器内 23 个进程都有）⇒ 不管是 Remote-SSH 进容器还是 Ona 网页 IDE，
 * 容器侧的扩展宿主都逃不掉。本机侧实测全机逐进程扫这两个名字**命中 0**。
 *
 * ⚠️ 这是**产品与安全取舍，不是技术必然**。代价是「人在 Ona 容器里想看别的环境」
 * 这个合理需求被堵死。用户 2026-09-22 在知情后仍选此项。
 */
export function insideOnaContainer(): boolean {
  return !!(process.env.GITPOD_API_URL || process.env.ONA_PAT);  // ona-pat: presence-only
}

let hardOffLogged = false;
/** 【M1】远端功能总开关。两道都要过：不在容器里，且用户显式打开过。 */
export function remoteEnabled(): boolean {
  const wanted = vscode.workspace.getConfiguration("cutletBro")
    .get<boolean>("remoteEnvironments") === true;
  if (insideOnaContainer()) {
    // ⚠️ **只在用户确实打开过开关时才说话。** 不加 `wanted` 这个条件的话，
    // 每个跑在 Ona 容器里的用户（哪怕从没碰过这个功能）都会凭空多出一个
    // 「鸡排哥 · 多环境」输出通道 —— `mergeRemoteInto` 每 5 秒就会调到这里。
    // 对没开过它的人，硬关不是一件需要被告知的事。
    if (wanted && !hardOffLogged) {
      hardOffLogged = true;
      rlog("远端功能已禁用：检测到本扩展跑在 Ona 容器内（GITPOD_API_URL / ONA_PAT 存在）。"
         + "容器的凭据作用域不可预测，启用会从容器向全部环境扇出。");
    }
    return false;
  }
  return wanted;
}

/** UUID 的**完整形状**。
 *  ⚠️ 别退回 `^[0-9a-f-]{36}$` —— 那个会放行 36 个连字符、`--` 加 34 个字符这类东西。 */
const ENV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 远端脚本路径：字符集 + 必须绝对路径 + 不许含 `..`（光靠字符集会放行 `/home/../../etc`）。 */
const SCRIPTS_PATH_RE = /^[A-Za-z0-9/_.-]+$/;

/** 【M2】构造远端 argv。**这是一道硬边界，不是一个格式化函数。**
 *
 * 实测前提（含阴性对照）：`ona environment exec -- <args>` **把参数交给容器 shell**——
 * `$(id -un)` 被执行、`A; id -un` 两条都跑；而 `plain-literal-ok` 原样返回。
 * 而本文件里 `--grep=${searchQuery}` 的 `searchQuery` 是**用户在搜索框里敲的任意字符串**。
 *
 * 三条规则，缺一不可：
 *  ① argv 模板是常量，唯一的变量是 envId 与 scriptsPath，两者都过白名单；
 *  ② 不匹配就 **throw**，不是跳过、不是记日志继续 —— 一个悄悄跳过的安全控制等于没有；
 *  ③ **`--grep` 永不出现在远端 argv 里**。远端结果已经在内存里，搜索在 TS 侧做。
 *
 * ⚠️ **不许改成转义。** 转义要求准确复刻容器那个 shell 的引用规则，而我们既不知道是
 * 哪个 shell、也不知道 `ona` 的重拼算法。白名单是唯一能论证正确的做法。
 *
 * **`env CUTLET_READ_ONLY=1` 是两个常量 token**，不引入新变量，规则①照旧成立。
 * 它让远端取数不往远端 transcript 写任何一行（否则会给远端的无名会话补写 custom-title）。
 * 用环境变量而不是 `--read-only`：远端 checkout 可能是旧版，旧版忽略不认识的环境变量、
 * 照常运行；不认识的 flag 会让 argparse 退 2，整块远端看板就空了。
 */
export function remoteArgv(envId: string, scriptsPath: string, top = REMOTE_DEFAULT_TOP): string[] {
  if (typeof envId !== "string" || !ENV_ID_RE.test(envId)) {
    throw new Error(`remoteArgv: 拒绝非法 envId（必须是 UUID 形状）: ${JSON.stringify(envId)}`);
  }
  if (typeof scriptsPath !== "string" || !SCRIPTS_PATH_RE.test(scriptsPath)
      || !scriptsPath.startsWith("/") || scriptsPath.includes("..")) {
    throw new Error(`remoteArgv: 拒绝非法 scriptsPath（须绝对路径、无 ..）: ${JSON.stringify(scriptsPath)}`);
  }
  if (!Number.isInteger(top) || top < 1 || top > 500) {
    throw new Error(`remoteArgv: 拒绝非法 top: ${JSON.stringify(top)}`);
  }
  return [
    "environment", "exec", envId, "--timeout", String(EXEC_TIMEOUT_SEC), "--",
    "env", "CUTLET_READ_ONLY=1",
    "python3", `${scriptsPath}/session_board.py`,
    "--json-full", "--sort", "state", "--window", "0", "--top", String(top),
  ];
}

/** 【M3】远端会话对象的**显式白名单**。
 *
 * **必须是「构造一个新对象」，不能是「从原对象上删字段」** —— 后者在远端多出一个
 * 字段时会直接漏进来，而那种漏是静默的。
 * ⚠️ 这不是假想：本 PR 在途期间 main 就加了第 48 个字段 `cost_usd`，
 * 拷法下它一声不响地没进来。
 *
 * 这 9 个键 = 渲染一行所必需 ∪ 排序所必需。其余 46 个全丢，三类理由：
 * · 敏感：first_prompt / cwd / git_branch / project_dir / alt_project_dirs / slug /
 * entrypoint / worktree* / work_* / rename_lost / ai_title* / custom_title*
 * · 跨机不可比：cpu_pct / rss_mb / pid / ctx_tokens / ctx_pct / total_tokens / cost_usd
 * （上下文窗口口径本机 ≈1M，远端是逐会话启发式、实测多数 ≈200k；
 * `cost_usd` 是拿**本机**价目表算的，跨机就是用 A 机的价标 B 机的会话）
 * · 本地语义：group* / virtual_group / manual_done / perm_blind / title_inherited / has_teammates /
 * teammates_* / prompt_count / last_ts /
 * cli_* / pending_interactive（0.9.0，CLI 会话注册表的四个与它要用的那一位：
 * 远端的状态已经在远端按它们改判过了，`state` 里带着结论，原料到岸之后没有用处）
 * / in_host / cli_holder（0.10.0，「开在哪」：in_host 认的是**那台机器**的扩展宿主，
 * 远端取数时也没人传 CUTLET_HOST_PID；远端行的环由 `live` 判，见 whereOf）
 *
 * ⚠️ `title` **是保留的，而且它带用户原文**。两个截断口径别混（这里原来只写了后一个）：
 * `_pin_name(t)` `t[:24]+"…" if len(t)>25` **字符数**、CJK 不折算 → 24 个汉字
 * `_short_prompt(t)` width=26、CJK 算 2 列 → 13 个汉字
 * 而 `title = custom_title or ai_title or _short_prompt(first_prompt)` ⇒ **钉过名的走 24
 * 字符那条**，只有钉名落地前那一帧才走 26 列。⚠️ 两个数**都不是上限**：`rename_session()`
 * 不做任何长度截断，用户手打的名字直通（`session_board.py:502`）。
 * 保留 title 是明知故犯：实测远端会话里有名字（custom/ai title）的只有 0–1 条，砍掉 title
 * 就是一张全匿名的面板。title带用户原文这一点写在合规台账的cutlet-bro行里，不假装 scrub 消掉了它。
 */
export function scrub(raw: unknown): Session | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const sid = r.session_id;
  if (typeof sid !== "string" || !sid) return null;
  const out: Session = {
    session_id: sid,
    title: typeof r.title === "string" ? r.title : "",
    state: typeof r.state === "string" ? r.state : "UNKNOWN",
    // ⚠️ mtime 拿不到就留 NaN，**不回填 0** —— 回填 0 会渲染成「56 年前」，
    // 那是个看起来很确定的假值。NaN 一路走到 ago() 被兜成空白。
    mtime: typeof r.mtime === "number" && Number.isFinite(r.mtime) ? r.mtime : NaN,
    __remote: true,
  };
  if (r.engine === "claude-code" || r.engine === "codex" || r.engine === "dsh") out.engine = r.engine;
  if (typeof r.bucket === "string") out.bucket = r.bucket;
  if (typeof r.awaiting_user === "boolean") out.awaiting_user = r.awaiting_user;
  if (typeof r.live === "boolean") out.live = r.live;
  if (typeof r.real_state === "string") out.real_state = r.real_state;
  if (devEnv("CUTLET_REMOTE_LOG_SCRUB")) {
    rlog(`scrub() 产物的键：${JSON.stringify(Object.keys(out).sort())}`);
  }
  return out;
}

/** 【M7】状态紧急度顺序。**这是 `session_state.py` 的 `_STATE_ORDER` 的第二份副本。**
 *
 * 为什么不得不有第二份：远端版本探测要知道本机认得哪些状态（见 `known`）。0.11.8 之前它还给
 * 合并排序当比较器，那一处已随低频排序删掉。
 * 为什么可以接受：`test_contract_gate.py` 有一条**交叉校验**钉住它与 Python 那份逐项一致
 * （判例现成 —— 那个闸今天就在拿 Python 的 `_STR` 校验本文件的 `STR`）。
 * **副本是必然的，没有闸的副本才是问题。改这里必须让那条闸绿。**
 *
 * ⚠️ **初版我是凭记忆写的，九个里错了四个**（编出了不存在的 IDLE / PINNED、漏了
 * STALLED、TAKEOVER 位置也不对）。别再凭印象抄 —— 照着 `session_state.py` 抄，
 * 然后让那条闸告诉你对不对。
 */
export const STATE_ORDER: Record<string, number> = {
  INTERRUPTED: 0, THINKING_STALL: 1, AWAIT_PERM: 2, PENDING: 3,
  RUN: 4, STALLED: 5, TAKEOVER: 6, DONE: 7, UNKNOWN: 8,
};

interface RemoteSource {
  envId: string;
  name: string;
  scriptsPath: string;
  lastGood: Session[] | null;
  lastGoodTs: number;             // 秒
  inflight: boolean;
  authFailed: boolean;            // 需人动手（未登录），与网络抖动分开
  lastErrSig?: string;            // 上一条失败日志的特征串，用来去重（见 fetchOneRemote）
}

let remoteSources: RemoteSource[] = [];
let envListTs = 0;
let remoteTimer: NodeJS.Timeout | undefined;

/** `cp.execFile` 的 Promise 包装。**只解析 stdout** —— `ona` 每次都往 stderr 吐
 *  `[WARN] new version available`，拿 stderr 当失败判据会永远失败。 */
function execOna(args: string[], timeoutMs: number):
    Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // 写 "ona" 而不是绝对路径：`cp.execFile` 不过 shell ⇒ `~` 不会展开，写 `~/.local/bin/ona`
    // 会 ENOENT；而扩展宿主的 PATH 实测含 `~/.local/bin`，直接用名字即可。
    cp.execFile("ona", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1) : 0;
        resolve({ code: typeof code === "number" ? code : 1, stdout: stdout || "", stderr: stderr || "" });
      });
  });
}

/** 【M4】列出在跑的环境。只认 `status.phase === "ENVIRONMENT_PHASE_RUNNING"`。 */
async function listRunningEnvs(): Promise<{ id: string; name: string }[]> {
  const fake = devEnv("CUTLET_REMOTE_FAKE_ENVID");
  if (fake) return [{ id: fake, name: "FAKE" }];
  const r = await execOna(["environment", "list", "-o", "json"], 30_000);
  if (r.code !== 0) {
    rlog(`列环境失败 rc=${r.code}：${r.stderr.trim().slice(0, 200)}`);
    return [];
  }
  try {
    const arr = JSON.parse(r.stdout);
    if (!Array.isArray(arr)) return [];
    const running = arr
      .filter((e) => e?.status?.phase === "ENVIRONMENT_PHASE_RUNNING")
      // ⚠️ **这里存全名，不截断。**（复核 P1-1）原来这行是 `.slice(0, 12)` —— 那是给顶栏
      // chip 定的**显示**宽度，被当成模型值存进了源对象，于是 ONA 组名、行内竖杠 tip、
      // chip tip 全都拿到截断值，「ONA-Wechat Clawbot-4.8」渲染成「ONA-Wechat Clawb」，
      // 而**全面板没有一处看得到全名**。截断属于渲染，只许发生在渲染点上。
      // 64 只是个防病态输入的上限（环境名来自你自己的 ona 控制面，不是远端可控），
      // 不是显示约束 —— 别拿它当「名字最多多长」。
      .map((e) => ({ id: String(e?.id ?? ""), name: String(e?.metadata?.name ?? "").slice(0, 64) }));
    const good = running.filter((e) => ENV_ID_RE.test(e.id));
    // 被形状过滤掉的也要留痕：否则日志会说「发现 0 个在跑的环境」，
    // 而真相是「有 N 个但 id 形状不对」—— 这两句指向完全不同的排查方向。
    if (good.length !== running.length) {
      rlog(`⚠️ ${running.length - good.length} 个在跑的环境因 id 不是 UUID 形状被丢弃`);
    }
    return good;
  } catch {
    rlog("列环境：stdout 不是合法 JSON");
    return [];
  }
}

// 候选安装位。**必须含 home 下那条** —— 实测同事装在 `/home/<user>/cutlet-bro/scripts`，
// 而旧探测只看 workspaces 下两级，把装好的环境判成「没装」、整台不上屏。
// ⚠️ 本段**刻意用行注释**：这些 glob 里含有星号加斜杠的组合，写进块注释会提前终止注释。
// 0.36.0起内置项只留与宿主无关的两条，宿主仓库 的两条 `/workspaces/...` 挪进了适配配置的
// `remoteProbeGlobs`，追加在内置项后面（`probeGlobs()`）。读的是**本机**那份配置：远端装没装、装在哪
// 由本机这边的宿主约定补充，是有意的。顺序就是优先级（见 probeScriptsPath 末尾那段）。
export const BUILTIN_PROBE_GLOBS = [
  "/home/*/cutlet-bro/scripts",
  "/home/*/.vscode-server/extensions/*cutlet-bro*/scripts",
];
// 配置补充的 glob 进 `ona environment exec ... -- ls -d` 的 argv、在远端 shell 里展开，只收绝对路径、
// 字符集同 SCRIPTS_PATH_RE 再加星号；不合格的丢掉并留痕，不让一份写错的本机配置把空格、分号带进远端命令。
const PROBE_GLOB_RE = /^\/[A-Za-z0-9/_.*-]+$/;

/** 远端探测位：内置两条 + 本机适配配置的 `remoteProbeGlobs`（去重、按上面的字符集过滤）。 */
export function probeGlobs(extra: string[] = adapterConfig().cfg.remoteProbeGlobs): string[] {
  const out = [...BUILTIN_PROBE_GLOBS];
  for (const g of extra) {
    if (!PROBE_GLOB_RE.test(g) || g.includes("..")) { rlog(`适配配置的 remoteProbeGlobs 里有一条不收：${JSON.stringify(g)}`); continue; }
    if (!out.includes(g)) out.push(g);
  }
  return out;
}

/** 【M4】探这台容器装没装 cutlet-bro，返回脚本目录。
 *
 * ⚠️ **不能拿 returncode 当判据**：glob 在远端 shell 里展开，没命中的那几个会原样传给
 * `ls`，于是 rc=2 —— 实测「部分命中、同时 rc=2」是常态，不是异常。只看输出行。
 */
async function probeScriptsPath(envId: string): Promise<string | null> {
  // ⚠️ 这是三个 `execOna` 调用点里**唯一不过 `remoteArgv()`** 的一个（它的 argv 形状不同），
  // 所以 envId 必须在这儿自己校一遍。生产路径上 `listRunningEnvs` 已经过滤过，
  // 但开发态的 `CUTLET_REMOTE_FAKE_ENVID` 是直接造源的，不校就能把任意串塞进 `ona` 的 argv。
  if (!ENV_ID_RE.test(envId)) {
    throw new Error(`probeScriptsPath: 拒绝非法 envId: ${JSON.stringify(envId)}`);
  }
  const globs = probeGlobs();
  const r = await execOna(
    ["environment", "exec", envId, "--timeout", String(EXEC_TIMEOUT_SEC), "--", "ls", "-d", ...globs],
    (EXEC_TIMEOUT_SEC + 5) * 1000);
  // ⚠️ **「够不着」和「没装」要分开报**。两者都让 `ls` 一行输出都没有，但排查方向相反：
  // 前者去看网络 / 凭据 / 环境还在不在，后者才是去容器里装 cutlet-bro。
  // 把前者说成后者，会把人引到一条完全走不通的路上（实测：不存在的 envId 返回
  // `rc=1 / Error: not_found: environment not found`，而按设计我们只看输出行 ⇒ 静默变成「没装」）。
  const err = r.stderr.toLowerCase();
  if (err.includes("not_found") || err.includes("not found") || err.includes("is not running")) {
    rlog(`⚠️ ${envId.slice(0, 8)}: 够不着这个环境（${r.stderr.trim().slice(0, 120)}）—— `
       + `**不是**没装 cutlet-bro，别往容器里装。`);
    return null;
  }
  const lines = r.stdout.split("\n").map((x) => x.trim()).filter(Boolean);
  // ⚠️ **按 glob 逐条精确匹配，不能拿 `g.split("*")[0]` 当前缀。**
  // 内置两条 glob 的前缀都是 `/home/`，用前缀判等于放弃了优先级，退化成按 `ls` 的字典序取第一条
  // —— 实测在真容器上会选中 `.vscode-server/extensions/…cutlet-bro-0.7.25/scripts`
  // 这份**扩展自带的旧副本**（`.` < `c`），而不是旁边的 宿主仓库 clone。而 M5 的版本闸比的是
  // `meta.contract.version`，两边都是 1 ⇒ **这种版本错配它看不见**。
  // 0.36.0 起配置补充的 glob 排在内置两条后面：远端同时有扩展副本和 `/workspaces/...` 下的源码版时，
  // 先命中的是扩展副本（0.35.0 之前 `/workspaces/...` 排最前）。
  for (const g of globs) {
    const re = new RegExp("^" + g.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
                                  .join("[^/]*") + "$");
    const hit = lines.find((l) => re.test(l));
    if (hit && SCRIPTS_PATH_RE.test(hit) && hit.startsWith("/") && !hit.includes("..")) return hit;
  }
  return null;
}

/** 【M4】重列环境 + 探测，结果按 envId 缓存，不每拍重探。 */
let rediscovering = false;
async function rediscoverSources(force = false): Promise<void> {
  // 它自己也要单飞：手动 ↻ 会 `envListTs = 0` 再立刻调一次，与 25s 那拍并发时
  // 两发都会重建 `remoteSources`，后完成的那发覆盖先完成的。
  if (rediscovering) return;
  const now = Date.now();
  if (!force && now - envListTs < ENV_LIST_PERIOD_MS) return;
  envListTs = now;
  rediscovering = true;
  try {
    await rediscoverInner();
  } finally {
    rediscovering = false;
  }
}

async function rediscoverInner(): Promise<void> {
  const envs = await listRunningEnvs();
  const kept: RemoteSource[] = [];
  let excluded = 0;
  for (const e of envs) {
    const prev = remoteSources.find((s) => s.envId === e.id);
    // 🔴 **绝对不能 `{...prev}` 浅拷贝。**（复核 P0-1，实测两条真实触发路径）
    // 若此刻有一发 `fetchOneRemote` 正持着**旧对象**在飞，它的 `finally { src.inflight = false }`
    // 会写进一个已经被丢弃的孤儿对象，而新副本上的 `inflight: true` 就此**永久钉死** ——
    // 之后每一拍都在 `if (src.inflight) return` 掉头就走，**一条日志都没有**，
    // 只有重载窗口能恢复。同一次拷贝还会把那一拍取回的 `lastGood` 一起丢掉。
    // 触发它最容易的方式恰恰是「用户觉得数据不动了就去点 ↻」—— 用修复动作把功能弄死。
    // 原地改名、复用同一个对象，引用不断，上面两个问题一起消失。
    // 已知源**通常**不重探（探一次要一发 exec）；但一个源若久到连 last-good 都掉了
    // （`AGE_DROP_SEC` 之外），大概率是远端换了安装位置 —— 那就重探一次。
    // 不这么做的话（复核 N-F），装在别处之后要等该环境从 list 里消失或重载窗口才会恢复。
    const now2 = Math.floor(Date.now() / 1000);
    const deadTooLong = prev && (prev.lastGood === null || now2 - prev.lastGoodTs > AGE_DROP_SEC);
    if (prev && !deadTooLong) { prev.name = e.name || prev.name; kept.push(prev); continue; }
    if (kept.length >= MAX_SOURCES) break;
    const sp = await probeScriptsPath(e.id);
    if (!sp) { excluded++; continue; }
    if (prev) {   // 重探成功：**复用原对象**（理由同 P0-1，引用不能断），只换路径
      if (prev.scriptsPath !== sp) rlog(`${prev.name}: 脚本位置变了 ${prev.scriptsPath} → ${sp}`);
      prev.scriptsPath = sp; prev.name = e.name || prev.name; kept.push(prev); continue;
    }
    kept.push({ envId: e.id, name: e.name || e.id.slice(0, 8), scriptsPath: sp,
                lastGood: null, lastGoodTs: 0, inflight: false, authFailed: false });
  }
  // ⚠️ 按 **envId 排序**。竖杠序号就是这个数组的下标（见 `envIndexOf`），
  // 用「发现顺序」的话 `ona environment list` 的返回顺序一变颜色就跟着换。envId 是稳定的。
  // **序号不往会话对象里存**（那样集合一变就要等下一次取数才刷新），渲染时现查。
  kept.sort((a, b) => (a.envId < b.envId ? -1 : a.envId > b.envId ? 1 : 0));
  // 配置在这一轮探测期间被关掉了 ⇒ 别把结果写回（复核 N-E：写回只会留下一批孤儿源，
  // 今天恰好无害，但「恰好无害」不是理由，P0-1 就是同一个形状）。
  if (!remoteEnabled()) { rlog("重列过程中远端功能被关闭，本次结果丢弃。"); return; }
  remoteSources = kept.slice(0, MAX_SOURCES);
  // D7：排除不许静默。
  rlog(`发现 ${envs.length} 个在跑的环境，纳入 ${remoteSources.length} 个，`
     + `排除 ${excluded} 个（未装 cutlet-bro）` + (envs.length > MAX_SOURCES + excluded
        ? `，另有 ${envs.length - excluded - remoteSources.length} 个因超出 MAX_SOURCES=${MAX_SOURCES} 被截断` : ""));
}

/** 本机契约版本，用于 M5 的整源丢弃判据。每帧从本机 board 更新。 */
let localContractVersion: number | null = null;

/** 【M5】版本漂移。**比字段集合，不比版本号** —— 2026-09-22 实测本机 47 字段 / 远端 46
 * （差 `rename_lost`），而两边 `CONTRACT_VERSION` 都是 1 ⇒ 版本号根本不跟踪形状。
 * ⚠️ 本机那个数今天是 **48** 了——
 * 差距从 1 个字段变成 2 个，**而版本号一动没动，这条论据只是更硬了**。远端那份没重测：
 * 它是容器里那份不归我们部署的副本，要重测得真去 exec 一发。
 * 所以版本号只用来做「状态名集合可能对不上、不能混渲」这一个粗判据。 */
export function acceptRemoteBoard(
  src: RemoteSource, parsed: unknown, localVersion: number | null = localContractVersion,
): Session[] | null {
  const b = parsed as { meta?: { contract?: { version?: unknown } }; sessions?: unknown };
  const rv = b?.meta?.contract?.version;
  // ⚠️ **两个操作数都要保守，不能只收紧一边。**
  // ① 远端侧：原判据是 `typeof rv === "number" && rv !== localVersion` —— 失效方向是
  //    **放行**，远端老到吐不出 `meta.contract`（或吐成字符串 `"1"`）时一律收下，
  //    而那恰恰是字段形状最可能对不上的那一档。
  // ② 本机侧：`localVersion === null` 时整条闸被**跳过**，远端无条件收下。而它只在本机
  //    board 取数成功后才写，`activate` 里 `startRemote` 紧跟 `refresh` ⇒ **第一拍是竞态**。
  //    今天这台机器赛不过（本机热 1.4s，远端首拍 ~14s），但那是时序不是保证。
  // 闸的失效方向必须一致地落在保守那边：本机版本还不知道 ⇒ 先不收，等下一拍（≤25s）。
  // 「两边都拿得到、且相等」才放行。只写 `rv !== localVersion` 会漏一格：
  // 远端吐字面 `null` 且本机版本也还是 `null` 时 `null !== null` 为假 ⇒ 不检查就收下。
  if (typeof rv !== "number" || typeof localVersion !== "number" || rv !== localVersion) {
    // 去重，理由同 `lastErrSig`：这条也是每拍都走的路径，而上面那条收紧
    // （本机版本未知时也丢源）**让它变得更常走** —— 3 源 × 25s ≈ 1 万行/天。
    // 只给 exec 失败那条加去重、这条不加，是同一个问题修一半。
    const sig = `ver|${JSON.stringify(rv)}|${localVersion}`;
    if (src.lastErrSig === sig) return null;
    src.lastErrSig = sig;
    rlog(`${src.name}: 契约版本对不上（远端 ${JSON.stringify(rv)} / 本机 ${JSON.stringify(localVersion)}）⇒ 整源丢弃`);
    return null;
  }
  if (!Array.isArray(b?.sessions)) return null;
  const known = new Set(Object.keys(STATE_ORDER));
  const unknownStates = new Set<string>();
  const out: Session[] = [];
  let headlessDropped = 0;
  for (const raw of b.sessions as unknown[]) {
    // 🔴 **跨环境的无头会话一律丢掉**。无头 = 别的程序（会议转写工具
    // 写纪要那类）拉起的一次性 SDK 通道，**没有一条是你能接管的**；本机那些还留着是因为
    // 它们至少跟你同机、点得开日志，而**跨环境连点都点不开**（远端行本就禁跳转）。
    // 实测 PMM 一家 60 条里 55 条是无头 —— 不丢的话看板九成内容是别人机器上的机器活动。
    //
    // ⚠️ **在这里丢，不在渲染层丢**：渲染层丢的话，这些行仍会进 `lastGood`、进顶栏
    // 「N 个会话」的计数、进 `mergeRemoteInto` 的去重，只是看不见 —— 那是「藏起来」，
    // 不是「不收」。这里丢等于它们从未存在过。
    //
    // ⚠️ **读 `virtual_group` 不等于把它加进白名单**：只读一下拿来判断要不要收，
    // 判完即弃，`scrub()` 产出的对象里依然没有这个字段（白名单仍是 9 键）。
    // 远端能控这个值 ⇒ 它最多能让自己的会话不显示，而那它本来就做得到（不报即可）。
    if ((raw as { virtual_group?: unknown })?.virtual_group === "headless") { headlessDropped++; continue; }
    const s = scrub(raw);
    if (!s) continue;
    if (!known.has(s.state)) unknownStates.add(s.state);
    s.__envId = src.envId;
    s.__envName = src.name;
    out.push(s);
  }
  // D7 同款：丢弃不许静默。这个数会很大（实测 55/60），不留痕的话「远端只有 5 条」
  // 看着就像取数坏了。
  if (headlessDropped) {
    rlog(`${src.name}: 丢弃 ${headlessDropped} 条无头会话（跨环境不可交互），保留 ${out.length} 条`);
  }
  if (unknownStates.size) {
    // ③ 远端比本机新：收下并点名。不崩 —— STATE_ORDER 查不到取兜底 9、
    //    CSS 类不命中即无色、stateLabel 回落到字面量。
    rlog(`${src.name}: 出现本机不认识的状态名 ${[...unknownStates].join(", ")}（远端可能比本机新）`);
  }
  return out;
}

/** 【M8】取一个源。单飞、分类失败态。 */
async function fetchOneRemote(src: RemoteSource): Promise<void> {
  if (src.inflight) return;
  src.inflight = true;
  try {
    let stdout: string;
    const fakeJson = devEnv("CUTLET_REMOTE_FAKE_JSON");
    if (fakeJson) {
      stdout = fs.readFileSync(fakeJson, "utf8");
      // 注入口也要过 remoteArgv —— 它绕过的是「来源必须是 list」，校验照走，
      // 否则验收第 1 条（喂恶意 envId 必须 throw）就验不到真东西。
      remoteArgv(src.envId, src.scriptsPath);
    } else {
      // `top` 跟随 `cutletBro.top`（复核 N-G：写死 60 的话，本机调到 200 时远端仍只回 60，
      // 「同一张表两个取数深度」用户看不出来）。上限 500 由 remoteArgv 校验。
      const r = await execOna(remoteArgv(src.envId, src.scriptsPath, remoteTop()),
                              (EXEC_TIMEOUT_SEC + 5) * 1000);
      if (r.code !== 0) {
        const e = r.stderr.toLowerCase();
        // 需人动手 vs 可自愈，**不许长成一个样**。
        // ⚠️ 这个分类靠 stderr 文本匹配，而文本会随 ona 版本变
        // ⇒ **匹配不中时按「可自愈」处理**（宁可标灰等，不要弹一个错的登录提示）。
        const needsHuman = e.includes("no active context") || e.includes("invalid refresh token");
        if (needsHuman && !src.authFailed) {
          src.authFailed = true;
          rlog(`${src.name}: Ona 未登录或凭据失效 ⇒ 需要手动 \`ona login\`。原文：${r.stderr.trim().slice(0, 200)}`);
          void vscode.window.showWarningMessage(t("remote.notLoggedIn"));
        } else if (!needsHuman) {
          // ⚠️ **去重**：这条是最容易反复刷的一条。25s 一拍、持续失败的话
          // 单源 3,456 行/天（≈0.84 MB），3 源满配 10,368 行/天（≈2.5 MB），而 `rlog`
          // 既不节流也没上限。同一个文件里 hardOffLogged / topClampLogged / authFailed
          // 三个一次性标志都在，偏偏最会刷的这条没有。同样的错只说一次，变了再说。
          const sig = `${r.code}|${r.stderr.trim().slice(0, 160)}`;
          if (src.lastErrSig !== sig) {
            src.lastErrSig = sig;
            rlog(`${src.name}: 取数失败 rc=${r.code}（保留上一份好数据，超 ${AGE_STALE_SEC}s 压暗、`
               + `超 ${AGE_DROP_SEC}s 移除）：${r.stderr.trim().slice(0, 160)}`);
          }
        }
        return;   // 保留 lastGood，让 age 变大
      }
      stdout = r.stdout;
      src.authFailed = false;
      src.lastErrSig = undefined;   // 恢复过一次之后，再失败要重新说
    }
    const sessions = acceptRemoteBoard(src, JSON.parse(stdout));
    if (sessions === null) { src.lastGood = null; src.lastGoodTs = 0; return; }
    src.lastGood = sessions;
    src.lastGoodTs = Math.floor(Date.now() / 1000);
  } catch (e) {
    rlog(`${src.name}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    src.inflight = false;
  }
}

/** 超过 `AGE_STALE_SEC` 多久就彻底不出。3 倍是为了让「网络抖两下」不至于让整批行消失。 */
const AGE_DROP_SEC = AGE_STALE_SEC * 3;

/** 本帧可并进表里的远端会话。
 *
 * 三档，**不是两档**：新鲜 → 照常；超 `AGE_STALE_SEC` → **留着但打 `__stale`、整行压暗、
 * hover 出「数据已 N 秒未更新」**；超 `AGE_DROP_SEC` → 才真正不出。
 *
 * ⚠️ 为什么原来那版是错的：注释写着「标灰」，实现却是一句 `continue` —— 行**凭空消失**，
 * 没有任何灰态。而 `AGE_STALE_SEC=60` 对 25s 的周期只有 2.4 拍余量，一次 exec 超时就是 30s，
 * 连续两拍失败再加抖动就跨过去了 ⇒ 远端网络抖一下 = 会话在看板上忽有忽无。
 *
 * ⚠️ 这里**有意与 `mbridge.py` 分道**：它在 60s 就丢 sessions，因为固件那侧只能把**整列**
 * 变灰、做不了逐行；面板能逐行，就该做那个更好的。阈值名与数值仍对齐，分开的只有超时后的处置。
 */
function freshRemoteSessions(): Session[] {
  const now = Math.floor(Date.now() / 1000);
  const out: Session[] = [];
  for (const s of remoteSources) {
    if (!s.lastGood) continue;
    const age = now - s.lastGoodTs;
    if (age > AGE_DROP_SEC) continue;
    if (age > AGE_STALE_SEC) {
      out.push(...s.lastGood.map((x) => ({ ...x, __stale: age })));
    } else {
      out.push(...s.lastGood);
    }
  }
  return out;
}

/** 本帧真正有数据在表里的环境总数（含本机那一份）。竖杠**仅当 > 1 时**才画。
 *  ⚠️ 原来写的 `s.lastGood.length >= 0` 恒真，等于只判了 `lastGood` 非空；
 *  而且要的是「本帧还新鲜」，陈旧源的行已经不在表里了，不该还占一个环境计数。 */
/** 本帧真正有行在表里的源。`envCount()` 与竖杠序号都从它算，**同一个判据同一个时间基准**。 */
function contributingSources(): RemoteSource[] {
  const now = Math.floor(Date.now() / 1000);
  // ⚠️ 判据是 `AGE_DROP_SEC` 不是 `AGE_STALE_SEC`（复核 N-D）：陈旧档的行**还在表上**
  // （只是压暗），用 STALE 当界会让单远端源一陈旧就 `envCount()` 掉回 1、竖杠整个消失，
  // 连带 `tr.stale .envbar { filter: grayscale(1) }` 变成一条永远打不到的死规则。
  // ⚠️ `length > 0` 也不能省：一个取到 0 条会话的源在表里**一行都没有**，
  // 算进环境数会让「环境数 > 1」为真却一条竖杠都画不出来（口径裂缝，复核第 5 条）。
  return remoteSources.filter(
    (s) => s.lastGood !== null && s.lastGood.length > 0 && now - s.lastGoodTs <= AGE_DROP_SEC);
}

function envCount(): number {
  return 1 + contributingSources().length;
}

/** 竖杠颜色序号（1 起；0 是本机）。**渲染时现查**，见 `Session.__envId` 的注释。
 * 查不到（源刚被移除而这一帧还带着旧行）⇒ 返回 0 = 不画杠，比画一个错色诚实。
 *
 * ⚠️ **在 `remoteSources` 上取下标，不是 `contributingSources()`。**
 * 后者的成员资格取决于「这一拍有没有会话」—— 于是一台刚起、还没人开会话的容器
 * （完全正常的状态）会让**排在它后面的所有环境**颜色整体前移一档。竖杠的全部意义
 * 就是「颜色 ↔ 环境」这个对应，它不能跟着**别的环境**有没有会话而变。
 * `remoteSources` 已按 envId 排序、已 cap 到 `MAX_SOURCES`，是稳定的。
 * 
 * （`envCount() > 1` 那个「画不画」的判据仍用 contributingSources —— 那问的是
 * 另一个问题：表里现在到底有几个环境的行。）
 */
function envIndexOf(envId: string | undefined): number {
  if (!envId) return 0;
  const i = remoteSources.findIndex((s) => s.envId === envId);
  return i < 0 ? 0 : i + 1;
}

/** 把远端会话并进本机列表并全局重排。
 *
 * **去重按 session_id**：本机优先。理论上两边 UUID 不会撞（会话 id 是随机的），
 * 但「理论上不会」在 mbridge 那边已经栽过一次（零去重导致小屏翻倍），这里不赌。
 */
export function mergeRemoteInto(
  local: Session[], query: string | null = searchQuery,
): Session[] {
  if (!remoteEnabled()) return local;
  let fresh = freshRemoteSessions();
  if (!fresh.length) return local;
  // ⚠️ **搜索态下远端行也要过滤**（复核 N2）。本机那侧的过滤发生在 Python 的 `--grep` 里，
  // 远端结果是直接进内存的 —— 不过滤的话，搜索结果里会混着一堆跟搜索词无关的远端行，
  // 而 `renderSearchMeta` 还会把它们算进「找到 N 条」。用户会以为那些行匹配了。
  // 口径**不可能与本机完全一致**（Python 侧比 title/cwd/project_dir 且全扫历史，
  // 我们手里只有 title 且只有已取回的 top-N），这条差异写在 v5 的 M2 里，属已知取舍。
  if (query) {
    const q = query.toLowerCase();
    fresh = fresh.filter((s) => (s.title || "").toLowerCase().includes(q));
    if (!fresh.length) return local;
  }
  const seen = new Set(local.map((s) => s.session_id));
  const add = fresh.filter((s) => !seen.has(s.session_id));
  if (!add.length) return local;
  // 按最后活动时间归并，与本机那份的取数顺序一致（0.11.8 起不再按状态档排）。
  // ⚠️ mtime 可能是 NaN（远端少给字段）。比较器返回 NaN 时 `Array.sort` 行为未定义，显式把无效值沉底。
  const merged = [...local, ...add];
  return merged.sort((a, b) => {
    const fa = Number.isFinite(a.mtime), fb = Number.isFinite(b.mtime);
    if (fa !== fb) return fa ? -1 : 1;
    return fa ? b.mtime - a.mtime : 0;
  });
}

/** 远端取几条。你没显式设过 `cutletBro.top` 就用 REMOTE_DEFAULT_TOP（60，理由见那个常量）；
 *  设过就跟随本机，钳到 `remoteArgv` 认的区间内。「设过」= 用户 / 工作区 / 文件夹三层任一有值，
 *  不看默认值那一层（inspect 的 defaultValue）。 */
export function remoteTop(): number {
  const ins = vscode.workspace.getConfiguration("cutletBro").inspect<number>("top");
  const explicit = !!ins
    && [ins.globalValue, ins.workspaceValue, ins.workspaceFolderValue].some((v) => v !== undefined);
  if (!explicit) return REMOTE_DEFAULT_TOP;
  const want = localTop();
  // 钳位**不许静默**：用户把 top 设成 1000 时，本机会拿到 1000 条而远端只有 500，
  // 「同一张表两个取数深度」在界面上完全看不出来。0 在本机是「不封顶」，单独说一句：
  // 原来 0 会被钳成 1，远端只剩一行，日志还说它「超出区间」。
  if (want === 0) {
    if (!topClampLogged) {
      topClampLogged = true;
      rlog(`cutletBro.top=0（本机不封顶），远端最多按 500 取数 —— 远端会话多于 500 个时会少几行。`);
    }
    return 500;
  }
  const got = Math.min(500, want);
  if (got !== want && !topClampLogged) {
    topClampLogged = true;
    rlog(`⚠️ cutletBro.top=${want} 超出远端允许区间，远端这一侧按 ${got} 取数 —— `
       + `两侧取数深度不同，远端可能少几行。`);
  }
  return got;
}
let topClampLogged = false;

/** 【M8】远端的独立节奏。与本机 5s 那拍完全解耦。 */
async function remoteTick(): Promise<void> {
  if (!remoteEnabled()) return;
  try {
    await rediscoverSources();
    await Promise.all(remoteSources.map((s) => fetchOneRemote(s)));
    // ⚠️ 不能只 `postData()`（复核 N14：那是空转）。并表发生在 `refresh()` 里，
    // 而 `boardData(lastBoard)` 渲染的是**上一帧已经并过表的** sessions —— 新取回的远端
    // 数据要等本机下一拍（最多 5s）才上屏，而 postData 唯一的实际作用是让 unacked 多加一次。
    // 这里就地把 lastBoard 重新并一次再发，远端数据才是 25s 一到就可见。
    if (lastBoard) {
      lastBoard.sessions = mergeRemoteInto(lastBoard.sessions.filter((s) => !s.__remote));
      // ⚠️ **正在编辑搜索框时不重绘**（复核 N-H）：`autoRefresh` 为此专门停拍，理由是
      // 半截输入会被重渲染冲掉。远端这条节奏不该对同一条纪律给出相反的答案。
      // 但**取数照跑**（不像 autoRefresh 整拍跳过）—— 数据先备着，下一次重绘就是新的。
      if (!searchFocused) postData();
    }
  } catch (e) {
    rlog(`remoteTick: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 按当前开关状态起停远端定时器。**幂等**，可以随便重复调。
 *
 * ⚠️ 必须能在**运行中**起停（复核 N9）：原来只在 `activate` 里判一次，用户勾上那个
 * checkbox 之后什么都不会发生 —— 没有定时器、没有日志、没有提示，点 ↻ 能出来一次、
 * 60s 后 `AGE_STALE_SEC` 一到又消失。这个「时有时无」比「完全没有」更像 bug。
 */
function syncRemoteTimer(deferFirst = false): void {
  const want = remoteEnabled();
  if (want && !remoteTimer) {
    // 🔴 **开机那一发要延后**。
    // 首发不是普通取数，是**首次发现**：`environment list` ×1 + 每个环境一发 `ls -d` 探测
    // + 每个源一发 `--json-full`。两个环境 ≈ 开机瞬间连开 5 个 `ona` 进程、**每个 52MB**，
    // 而那正是磁盘和 CPU 最挤的时候。
    //
    // 延后是纯赚，因为**远端数据除了表格没有第二个消费者** —— `needRow`、`summarize`、
    // `visibleCols`、`updateCollabContext`、顶栏水位**每一处都先 `filter(s => !s.__remote)`**。
    // 面板没打开时取回来的远端行，一行都不会被用到。
    //
    // ⚠️ **只延后「激活」那一次，不延后「用户手动勾开关」那一次**。后者延后 60 秒
    // 等于让那个 checkbox 看起来是坏的 —— 而「时有时无比完全没有更像 bug」这条教训
    // 上面那段注释刚记过。
    if (deferFirst) {
      rlog(`远端多环境：已启用。首发延后 ${REMOTE_FIRST_DELAY_MS / 1000}s（避开开机争抢），之后每 ${REMOTE_PERIOD_MS / 1000}s 一发。`);
      const t = setTimeout(() => void remoteTick(), REMOTE_FIRST_DELAY_MS);
      if (typeof t.unref === "function") t.unref();   // 别因为这个定时器吊住宿主退出
    } else {
      rlog("远端多环境：已启用，立刻取一发，之后周期取数。");
      void remoteTick();
    }
    remoteTimer = setInterval(() => void remoteTick(), REMOTE_PERIOD_MS);
  } else if (!want && remoteTimer) {
    clearInterval(remoteTimer);
    remoteTimer = undefined;
    remoteSources = [];
    envListTs = 0;
    // 关掉时把已经并进去的远端行立刻清掉，别让它们以 last-good 的形式留在表上。
    if (lastBoard) { lastBoard.sessions = lastBoard.sessions.filter((s) => !s.__remote); postData(); }
    rlog("远端多环境：已关闭，定时器与缓存已清。");
  }
}

function startRemote(ctx: vscode.ExtensionContext): void {
  syncRemoteTimer(true);   // ← 激活路径：首发延后
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("cutletBro.remoteEnvironments")
          || e.affectsConfiguration("cutletBro.devMode")) {
        hardOffLogged = false;    // 让容器硬关那条日志能再说一次
        syncRemoteTimer();
      }
    }),
    { dispose: () => { if (remoteTimer) clearInterval(remoteTimer); remoteTimer = undefined; } },
  );
}

export function summarize(sessions: Session[], digest: OrchDigest | undefined, running: number | null): string {
  // 【只数没被收起来的】——冷 / 静音 / 你已✓的不进状态栏计数。
  // 不这么做的话，「等你」现在囊括了几乎所有历史会话（57 条 ready），状态栏会变成
  // 一个永远亮着大数字的装饰品，反而丧失警示价值。冷的那些单独缀一个暗计数。
  // ⚠️ **远端行不进状态栏的任何计数。**（复核 N1：我在 needRow 上方写了「状态栏的计数、
  // tooltip、warningBackground 全走这个谓词」，那句当时是假的 —— 逐态计数走的是 `hot`、
  // coldN 更是裸 filter，两处都没排除远端。）
  // 后果是状态栏写「3 个等授权」而其中 2 个**点不开**，正是这次要消除的那种噪音。
  const own = sessions.filter((s) => !s.__remote && s.handler !== "agent");
  if (digest?.orch) {
    const orch = sessions.find((s) => !s.__remote && s.session_id === digest.orch);
    const need = own.filter(needRow);
    const tail = need.length ? t("sb.humanNeed", { n: need.length, title: ellipsis(need[0].title, 16) }) : "";
    return t("sb.orch", { state: orch ? stateBadge(orch.state) : t("sb.orchAway"),
      run: running ?? "—", n: headDecideN(digest) }) + tail;
  }
  // 在等定时的不算（0.11.22）：它没在等你；后台命令还在跑的也不算（0.11.23），跑完它会自己接着干。
  // 只在这里排除，下面那行登记在契约闸里的状态名数组不动。
  const hot = own.filter((s) => !isTucked(s) && s.handler !== "agent" && !timerWait(s)
    && !bgWait(s));
  // 这里 `own` 已经滤掉远端、state 必在契约内，但仍用 `Object.create(null)` ——
  // 与 `renderSummary` 同形状的代码不该一个防一个不防，那种不一致才是下一个坑。
  const counts: Record<string, number> = Object.create(null);
  for (const s of hot) counts[s.state] = (counts[s.state] || 0) + 1;
  const parts: string[] = [];
  // ⚠️ 有意只取一部分（不报 DONE / UNKNOWN）：登记在源仓 `scripts/test_contract_gate.py`
  // 的 SITES 里，键 `extension.ts::summarize`。动这个数组要同步改那条登记。
  for (const k of ["INTERRUPTED", "THINKING_STALL", "AWAIT_PERM", "TAKEOVER", "PENDING", "RUN", "STALLED"]) {
    if (counts[k]) parts.push(`${stateBadge(k)} ${counts[k]}`);
  }
  if (parts.length === 0) {
    return `$(circle-outline) ${t("sb.idle")}`;
  }
  // 追加首个"该你动手"会话的标题（截断），不点开也知道是哪个会话在等你。
  // 优先级：等授权 > 接管 > 待答（与 NEED_YOU 一致）。
  const first = hot.find((s) => needRow(s));
  const tail = first ? ` · ${ellipsis(first.title, 16)}` : "";
  return parts.join("  ") + tail;
}

// “该你动手”的状态集合（状态栏高亮、toast 触发、分组归到活跃组都用它）。
// ⚠️ 有意只取一部分：省略集 + 理由登记在源仓 `scripts/test_contract_gate.py` 的 SITES 里
// （键 `extension.ts::NEED_YOU`）。契约加新态时这一行不会自动跟上，靠那条登记逼人来看一眼。
const NEED_YOU = new Set(["INTERRUPTED", "THINKING_STALL", "AWAIT_PERM", "TAKEOVER", "PENDING"]);
// 「真的该你动手」= 状态属NEED_YOU、没被收起、且由人接手。
// 派出的线由派出者通过回报接手；字段缺失时仍提醒，兼容旧后端。
// ⚠️ **远端行不进「该你动手」。**
// 状态栏的计数、tooltip、以及 prevNeedIds 跳变点亮的 warningBackground 全走这个谓词。
// 而远端行按降级表是**点不开的**（没有 data-link，那个 `vscode://` URI 只能唤起本机会话）
// —— 让状态栏亮起来催你去处理一个点不开的东西，是把告警变成噪音。
// 远端那边「有事」通过竖杠和行本身可见，不需要再占状态栏。
export const needRow = (s: Session) =>
  !s.__remote && NEED_YOU.has(s.state) && !isTucked(s) && s.handler !== "agent"
  && !timerWait(s)    // 在等定时的不是在等你（0.11.22）
  && !bgWait(s);      // 后台命令还在跑的同理（0.11.23）

/** 组头 ● 的判据（0.11.6）：段里有一行**要你看一眼** —— 未读，或画着例外字形（等授权、提问框开着、
 *  已中断、卡住、无响应），名单与接力链冒泡同一份（`chainAttention`）。远端、派出者接手、收起来的照旧不算，
 *  只因久未动被收、却未读或开着 tab 的算（`idleLifted`）。
 *  **为什么不用 `needRow`**：它把每一行不冷的 `TAKEOVER` 都算进去，而那就是「说完话停着」，
 *  2026-10-05 未分组 13 行全是这种，● 于是一直亮、什么也没说。状态栏仍走 `needRow`：它的新事件
 *  高亮靠「新进入 NEED_YOU」触发，换成未读的话终端里跑完的会话没有 tab、标不上未读，高亮就不亮了。
 *  这份名单与排序的紧急档有意不同：待答（你刚发话、在等模型）排序靠前但不点亮；卡住点亮但排序不提前。 */
const attnRow = (s: Session) =>
  !s.__remote && s.handler !== "agent" && (!isTucked(s) || idleLifted(s)) && chainAttention(s);

// —— 待接手——
// 只列此刻要你接手的会话。判据同组头 ● 的 `attnRow`：等授权、提问框开着、卡住?/无响应、已中断、跑完未读；
// 远端与派出者接手的行不列。会话外判定说等拍板的游离会话不列：编排会话巡检时处理，
// 编排会话段头「等你拍板N」点开就是那份名单。
// 0.46.0起：摘要行右端一颗「待接手N」小签（`renderTodoChip`），N为0时不画；点开是 VS Code 的 QuickPick（`pickTodo`），
// 同「等你拍板N」那份选单。选一行在看板里定位：宿主算出要先放开什么（`locateMsg`），webview 放开、滚过去、标一下
// （`locateRow`）；行尾按钮打开会话。下拉选完就关，不会盖住要定位的那些行。
// 0.23.0–0.45.x是和看板同面板的原生树形视图 `cutletBro.todo`：多数时候是空的，VS Code 每次装新版又按默认比例展开，
// 要手动收起才不占地方，换成了这颗小签。0.20.0–0.22.x的「待处理N」按钮就地筛主列表，更早就退了。

/** 种类，决定图标、状态词与排序档：提问框开着 → `ask`；画字形的例外态（`ROW_GLYPH_STATES`）各用自己的状态名；
 *  其余 → `unread`（`attnRow` 里除了这几样只剩未读）。先认提问框，同 `rowGlyph`：它只认 TAKEOVER 的子集，
 *  等授权带着 `awaiting_user` 也照旧是钥匙。看板以后加了画字形的态，这里自动跟上。 */
export function todoKind(s: Session): string {
  if (s.state === "TAKEOVER" && s.awaiting_user) return "ask";
  return ROW_GLYPH_STATES.has(s.state) ? s.state : "unread";
}
/** 排序档：急的在前。不在表里的种类落在未读之后，不报错（测试核表覆盖 `ROW_GLYPH_STATES`）。 */
export const TODO_RANK: Record<string, number> = {
  AWAIT_PERM: 0, ask: 0, STALLED: 1, THINKING_STALL: 1, INTERRUPTED: 2, unread: 3,
};
/** 小签的配色档：取名单第一个（最急的）会话的种类，色值同看板行上的状态色（样式表 `.todo-chip.tk-*`）。
 *  不在表里的（看板新加的字形态）落到 stall 那档的黄，测试核表覆盖 `ROW_GLYPH_STATES`。
 *  0.45.x以前这里是原生树的主题颜色表（`cutletBro.attention` 等三种登记颜色）；QuickPick 不画图标颜色
 *  （VS Code `mainThreadQuickOpen.ts` 把 ThemeIcon 的颜色ID丢掉），树退了以后那三种登记颜色也一起退了。 */
export const TODO_TONE: Record<string, string> = {
  AWAIT_PERM: "attn", ask: "attn", STALLED: "stall", THINKING_STALL: "stall", INTERRUPTED: "broken", unread: "unread",
};
/** 看板配色：official（默认，同官方扩展）/ trafficLight（黄 = 在跑，绿 = 跑完了，红 = 要你介入）。认不出的值按默认。 */
export function colorScheme(): "official" | "trafficLight" {
  return vscode.workspace.getConfiguration("cutletBro").get<string>("colorScheme") === "trafficLight"
    ? "trafficLight" : "official";
}
/** codicon 名从看板的表取：提问框 `ASKING_ICON`，例外态 `STATE_ICON`，未读是看板的实心圆点（不在 `STATE_ICON` 里）。 */
function todoIconName(kind: string): string {
  if (kind === "ask") return ASKING_ICON;
  if (kind === "unread") return "circle-filled";
  return (lookup(STATE_ICON, kind) || "circle-filled").split("~")[0];
}

/** 待接手的名单：`attnRow` 的会话，急的在前、同档新的在前。 */
export function todoList(board: Pick<Board, "sessions">): Session[] {
  const ts = (s: Session) => s.mtime || 0;
  const rank = (s: Session) => lookup(TODO_RANK, todoKind(s)) ?? 4;
  return board.sessions.filter(attnRow).sort((a, b) => rank(a) - rank(b) || ts(b) - ts(a));
}

/** 行尾淡色的那段：它在看板上的哪一块。plan写「编号 · 短名」，编排会话写「编排会话」，其余写它所在那一段的组名。
 *  `place` 是这一帧的分段（同 renderTable：编排会话段里的会话、每个单位进哪个组，见 `unitGroups`）：
 *  一棵树里没归组的成员跟着树进别人的组，编排会话派出、没有归属的会话画在编排会话段里，只看自己存的组会写错。 */
export function todoWhere(s: Session, work: Work | undefined,
                          place?: { orch?: Set<string>; dest?: Map<string, UnitDest>; host?: Map<string, string> }): string {
  // 挂进别的plan块的跨plan分支（0.27.0，`host`）写宿主plan：看板上没有它自己那个plan的块
  const wid = place?.host?.get(s.session_id) || s.work_item;
  if (wid && wid !== WORK_ORCH) {
    const title = work?.items.find((it) => it.id === wid)?.title || "";
    // plan的H1常写成「284 · 会话图：主会话当编排者…」「plan：PROJECT…」：去掉打头的编号，只留第一个冒号、逗号或括号前的短名
    const short = title.replace(/^(?:plan\s*)?\d+\s*[·:：.、-]?\s*/i, "").split(/[：:，,（(]/)[0].trim();
    return `${wid.replace(/^plan /, "")}${short ? " · " + ellipsis(short, 14) : ""}`;
  }
  if (s.work_item === WORK_ORCH || place?.orch?.has(s.session_id)) return t("work.orch");
  const d = place?.dest?.get(s.session_id);
  return (d ? d.g : (s.group || "").trim()) || t("group.ungrouped");
}

/** 名单快照：每个全量帧在 `updateTodo` 里换一份。搜索帧只有命中的行，拿它算名单会把不在结果里的会话误删，
 *  所以搜索期间停在进搜索前的最后一个全量帧（`lastBoard` 那时是搜索帧，定位不从它找）。undefined = 第一帧还没到。 */
export interface TodoSnap {
  list: Session[]; work: Work | undefined; where: Map<string, string>;
  /** 挂进别的plan块的跨plan分支 → 宿主plan的id（0.27.0，laneAttach）；缺了就按各自的归属 */
  host?: Map<string, string>;
}
let todoSnap: TodoSnap | undefined;
/** 由一帧全量数据算快照（纯函数，测试直接用）。分段只在有人要接手时才算。 */
export function todoSnapOf(board: Board): TodoSnap {
  const list = todoList(board);
  const where = new Map<string, string>();
  const host = new Map<string, string>();
  if (list.length) {
    const G = laneGraph(board.sessions);
    const orch = laneOrch(board.work, G);
    const units = laneUnits(board.work, G, orch);
    const dest = unitGroups(board.sessions, G, orch, units);
    for (const [sid, w] of orch?.attached || []) host.set(sid, w.id);
    for (const [sid, w] of units) if (!w.members.includes(sid)) host.set(sid, w.id);
    for (const s of list) where.set(s.session_id, todoWhere(s, board.work, { orch: orch?.ids, dest, host }));
  }
  return { list, work: board.work, where, host };
}

/** 点一行时发给看板的消息；undefined = 名单里已经没有它（两帧之间刚变了），不发。纯函数：`query` 是此刻看板上的查询
 * （`searchQuery || lastBoard.__query`：webview 发了空查询、宿主已清 searchQuery、新的全量帧还没回来时，看板上仍是搜索结果）。
 * - `proj`：它所属plan的收起键。plan行只在编排会话段里画（`laneOrch` 的 projects），键同 `laneOrchChunk` 里 `laneV` 的
 * `proj:<归属>`；只在这个plan挂在编排会话下时带，看板据此把你点过收起的plan行先展开（要宿主重画）。
 * - `clearSearch`：看板此刻显示的是全历史搜索，先退出搜索再定位。 */
export function locateMsg(sid: string, snap: TodoSnap | undefined, query: string | null | undefined):
    { type: "locate"; sid: string; proj?: string; clearSearch?: boolean } | undefined {
  const s = snap?.list.find((x) => x.session_id === sid);
  if (!s) return undefined;
  const msg: { type: "locate"; sid: string; proj?: string; clearSearch?: boolean } = { type: "locate", sid };
  // 挂进编排会话里plan的跨plan分支（0.27.0）画在宿主plan里，收起键取宿主的
  const wid = snap!.host?.get(sid) || s.work_item;
  const w = wid && wid !== WORK_ORCH ? snap!.work?.items.find((it) => it.id === wid) : undefined;
  if (w?.under_orch) msg.proj = `proj:${w.id}`;
  if (query) msg.clearSearch = true;
  return msg;
}

/** 状态词：提问框、未读各有自己的词，其余用看板的状态词。下拉的淡色说明与小签的悬停都用它。 */
function todoWord(kind: string): string {
  return kind === "ask" ? t("todo.ask") : kind === "unread" ? t("todo.unread") : t(`state.${kind}`);
}

/** 下拉里的一行：QuickPickItem 加上它是哪个会话。 */
export interface TodoPick extends vscode.QuickPickItem { sid: string }
/** 「待接手」下拉的每一行（0.46.0，内容同0.23.0–0.45.x树形视图的每一行）：字形同看板、标题（没有标题写会话ID前8位），
 *  淡色写「状态词 · 所在块」，会话外判定说等拍板或没做完时第二行写待定的事（0.28.0，原来是树里挂在下面的一行灰字），
 *  行尾一个按钮打开会话。和树不一样的两处：QuickPick 不画图标颜色，行也没有悬停，所以状态词从悬停挪进了淡色说明，
 *  分状态靠字形与这个词。纯函数：名单与所在块取快照，测试直接用。 */
export function todoPicks(snap: TodoSnap | undefined): TodoPick[] {
  return (snap?.list || []).map((s) => {
    const k = todoKind(s);
    const note = verdictNote(s);
    return {
      sid: s.session_id, targetRef: s.session_ref,
      label: s.title || s.session_id.slice(0, 8),
      iconPath: new vscode.ThemeIcon(todoIconName(k)),
      description: `${todoWord(k)} · ${snap!.where.get(s.session_id) || todoWhere(s, snap!.work)}`,
      ...(note ? { detail: note } : {}),
      buttons: [{ iconPath: new vscode.ThemeIcon("link-external"), tooltip: t("todo.open") }],
    };
  });
}

/** 摘要行右端的「待接手N」小签（0.46.0）：N为0、或第一帧还没到时不画，空的时候不占地方。配色档取名单第一个（最急的）
 *  的种类（`TODO_TONE`），悬停写各种多少个（按名单的顺序，急的在前）与操作说明。是 <button>：Tab 够得着，Enter / 空格同点击。
 *  搜索帧里传进来的是进搜索前的快照，数不跟着搜索结果变（同名单）。 */
export function renderTodoChip(snap: TodoSnap | undefined): string {
  const list = snap?.list || [];
  if (!list.length) return "";
  const counts = new Map<string, number>();
  for (const s of list) { const k = todoKind(s); counts.set(k, (counts.get(k) || 0) + 1); }
  const parts = [...counts].map(([k, c]) => `${todoWord(k)} ${c}`).join(" · ");
  const tone = lookup(TODO_TONE, todoKind(list[0])) || "stall";
  const tip = t("todo.chipTip", { n: list.length, parts });
  return `<button class="todo-chip tk-${tone}" data-act="todoPick" title="${esc(tip)}">${esc(t("todo.chip", { n: list.length }))}</button>`;
}

/** 看板视图角标上次设成了什么：webview 重建（挪面板）后是新的视图对象，要重设。 */
let badgeOf: { v: vscode.WebviewView; n: number } | undefined;
/** 每帧调：全量帧换快照（测试不调 activate 也拿得到），搜索帧不换。条数同时写在看板视图的角标上，显示在面板标签上，
 *  面板切到终端等别的标签时也看得到，0条不显示（0.23.0–0.45.x写在树形视图上）；没变就不重设。 */
export function updateTodo(board: Board): void {
  if (board.__query) return;
  todoSnap = todoSnapOf(board);
  const n = todoSnap.list.length;
  if (!view || (badgeOf?.v === view && badgeOf.n === n)) return;
  view.badge = n ? { value: n, tooltip: t("todo.badge", { n }) } : undefined;
  badgeOf = { v: view, n };
}

// 状态栏标题截断：状态栏空间窄，超长标题截断加省略号（中文按字符计，够用）。
function ellipsis(s: string, max: number): string {
  const t = (s || "").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

// #4 提醒分级：记住上一帧“该你动手”的会话集合。只有【新出现】的（上帧没有、这帧有）
// 才点亮状态栏警示背景——运行中/已知的等待不反复闪，避免提醒疲劳。
let prevNeedIds = new Set<string>();
let prevDecideN = 0;

/** 仅新增的人接手会话或增加的总台待决件数触发高亮。 */
export function statusHasNew(sessions: Session[], digest: OrchDigest | undefined): boolean {
  const needIds = new Set(sessions.filter(needRow).map((s) => s.session_id));
  const decideN = digest?.orch ? headDecideN(digest) : 0;
  const hasNew = decideN > prevDecideN || [...needIds].some((id) => !prevNeedIds.has(id));
  prevNeedIds = needIds;
  prevDecideN = decideN;
  return hasNew;
}

/** 协作树 panel 标签的存在判据，**单调**：一个窗口生命周期内只置 true、永不回落。
 *
 *  为什么不能直接 `sessions.some((s) => s.has_teammates)` —— 那个谓词有三条失效路径，
 *  第一条是用户可触发、可无限期持续的活 bug：
 *  ① **搜索态永久吞标签**：搜索提交走 refresh()，此时 fetchBoard 带 `--grep=<q>`，
 *     Python 侧（session_state.py 的 grep 过滤）把 infos **换成搜索结果集**。结果集里
 *     恰好没有派过 agent 的会话 → some() 假 → 标签消失。而 autoRefresh() 在 searchQuery
 *     存在时直接 return，**标签一直不回来**，直到用户想起来清空搜索框。
 *  ② **取数失败 stale**：board === null 时 refresh() 早退，context 停在旧值。
 *  ③ **首帧**：从没成功取过数 → context 从没设过 → falsy。
 *
 *  单调化一次收掉三条：结果集变小不取消（①）、取不到数保持原值（②）、没设过=不显示是
 *  安全方向（③——宁可不显示，也别给从没派过 agent 的人一个点进去只有空面板的常驻标签）。
 *  语义上这正是产品诉求的形状：「这台机器上从来没人派过 agent」是一个**单调的一次性
 *  事实**，一旦破了就不会再回去，所以判据也不该会回退。
 *
 *  `sessions === null` 那一支是 **null 安全护栏，不是保值护栏**。本文件第一版把它写成
 *  「唯一挡住取数失败抹掉标签的东西」，那是错的——保值全靠上一行 `if (prev) return true`，
 *  它无条件、对所有输入成立；控制流决定了走到 null 这一支时 prev 必为 false，`return prev`
 *  字面就等于 `return false`，不可能「保住一个 true」。它今天的唯一作用是不让 `null.some()`
 *  抛 TypeError：fetchBoard() 的返回类型是 `Board | null`，今天调用点在 refresh() 的早退
 *  之后所以喂不进 null，明天挪到早退之前就会。写 `prev` 而不是 `false` 只是让这一支在两行
 *  顺序被人调换后仍然对，不额外承诺别的。 */
export function nextCollabContext(
  prev: boolean, sessions: Array<{ has_teammates?: boolean }> | null,
): boolean {
  if (prev) return true;                // 单调：置真之后一律真，不再看输入
  if (sessions === null) return prev;   // null 安全；走到这里 prev 必为 false，见上
  return sessions.some((s) => !!s.has_teammates);
}

// 上面那条单调事实的承接处。模块级 = 与窗口同生命周期：窗口重开就从 false 重新攒
// —— 与 context key 本身不跨窗口持久化对齐。**种子必须是 false**：首帧不显示才是安全
// 方向，改成 true 等于给全世界都挂上这个标签。
let everHadCollab = false;

/** 把一帧的 sessions 并进那条单调事实，并把结果写进 context key；返回写进去的值。
 *
 *  **为什么连这三行也导出、不让 refresh() 自己 `everHadCollab = nextCollabContext(…)`
 *  再 setContext**：会坏的地方是接线，不是代数。第一版只导出了 nextCollabContext，对抗
 *  复核当场跑了两个变异——把调用点换回 `sessions.some(…)`（活 bug 完整复活）、把上面那个
 *  种子改成 true（首帧就亮）——51 条用例**全绿**。判据那三行是自明的没人会写错，真正会被
 *  谁顺手改回去的是「谁读谁写这个累加器、写没写进 context」。本仓库**没装 eslint**（源码里
 *  的 eslint-disable 注释是装饰性的）、tsconfig 也没开 noUnusedLocals，「导出的函数被旁路
 *  成死代码」没有任何闸会发现，所以累加器和 setContext 必须一起收进被测面里。
 *
 *  **这里是 `cutletBro.hasCollab` 的唯一写入点**，collab-context.test.ts 有一道静态闸盯着
 *  这个「唯一」：再冒出第二处写入就红。真要加，先去改那道闸，顺便想清楚两处会不会互相覆盖。 */
export function updateCollabContext(
  sessions: Array<{ has_teammates?: boolean }> | null,
): boolean {
  everHadCollab = nextCollabContext(everHadCollab, sessions);
  void vscode.commands.executeCommand("setContext", "cutletBro.hasCollab", everHadCollab);
  return everHadCollab;
}

// 注册被冲掉了就自己补回来。**只在用户点过一次「一键修复」之后才启动**（见 memento）。
//
// 为什么需要它：Ona 每次登录都会整份重写 `~/.claude/settings.json`，你手工加的 hooks
// 块下次开终端就没了，而且**没有任何提示** —— 那份文件里原有的 effortLevel 就是这么
// 消失的。没有自愈的话，用户得在每次换容器后重新点一遍按钮。
//
// 只在真缺的时候写：`mergeHookInto` 内容没变会返回 false，所以正常情况下不碰磁盘。
// 失败静默（写不进去下一轮再试），只有真补过才提示一次。
let healNotified = false;
let healAttempts = 0;
let healLastAt = 0;
const HEAL_COOLDOWN_MS = 10 * 60 * 1000;
const HEAL_MAX_ATTEMPTS = 3;

/** 这一帧该不该自愈。**抽成纯函数是为了能测**（真 heal 要碰磁盘和 vscode API）。
 *
 *  两条刹车，都是被一场**赢不了的竞赛**逼出来的 —— 2026-09-13 实测：Ona 的
 *  `welcome-claude.sh` 每开一个 login shell 就 `jq -n '{env:…}' > ~/.claude/settings.json`，
 *  我们刚写进去的 hooks 块 **8 秒后就没了**。没有刹车的自愈会每次刷新（几秒一轮）
 *  重写一遍全局文件，永远追不上，还把磁盘和用户的 settings 搅个不停。
 *
 *  ① **只治 `unwired`，不治 `silent`。** silent 的意思是「注册在、但从没跑起来」——
 *     路径失效或 python3 起不来，**重写一遍同样的内容不会让它变好**，那需要人去看一眼。
 *     对 silent 反复重写是纯噪音，而且会盖住真正的线索。
 *  ② **冷却 + 次数上限。** 真治不好的时候要停下来，而不是无限重试 —— 停下来本身
 *     就是给用户的信号（横幅还在），比一个悄悄空转的自愈诚实。
 */
export function shouldHealWiring(
  summary: { unwired: number; silent: number } | undefined,
  attempts: number, lastAt: number, now: number,
): boolean {
  if (!summary || !summary.unwired) return false;
  if (attempts >= HEAL_MAX_ATTEMPTS) return false;
  return !lastAt || now - lastAt >= HEAL_COOLDOWN_MS;
}

function maybeHealHookWiring(board: Board): void {
  if (!memento?.get<boolean>(HEAL_OPT_IN_KEY)) return;
  if (!vscode.workspace.getConfiguration("cutletBro").get<boolean>("autoHealHooks", true)) return;
  // **口径跟横幅对齐**：读 `active`（只含 at-risk 项目），不读全量 `summary`。
  // 两者分家之后若继续读 summary，就会出现「横幅判没事、自愈照写盘还弹一次通知」——
  // 两个机制读同一个事实给出相反结论，正是本仓库反复吃过亏的那种形态。
  const wsum = board.wiring?.perm?.active || board.wiring?.perm?.summary;
  if (!shouldHealWiring(wsum, healAttempts, healLastAt, Date.now())) return;
  healAttempts += 1;
  healLastAt = Date.now();
  try {
    if (fixPermHookWiring().length && !healNotified) {
      healNotified = true;      // 一次会话只说一次，别每轮刷新都弹
      vscode.window.showInformationMessage(t("wire.healed"));
    }
  } catch {
    /* 写不进去（settings 是坏 JSON / 只读）：下次冷却期满再试，别拿弹窗刷屏 */
  }
}

// —— 自动归档「无头」组里的测试会话——
// 判据、锁、台账、一天一次的节流全在 Python（`session_board.py` 的 `archive_headless`），
// 这里只管什么时候起进程、递两类排除 id、弹通知与撤销。
const AUTO_ARCHIVE_COOLDOWN_MS = 60 * 60 * 1000;   // 每小时最多起一次进程，只为省进程
const AUTO_ARCHIVE_TIMEOUT_MS = 120 * 1000;        // 全扫冷缓存要十几二十秒，不走 runScript 的 15 秒
const AUTO_ARCHIVE_SHOWN_KEY = "cutletBro.autoArchiveShown";
let autoArchiveLastAt = 0;
let autoArchiveBusy = false;
let unreadStore: UnreadStore | undefined;

/** `cutletBro.archiveHeadlessDays`，读法同 foldInactiveDays：不是数字取默认 7，≤0 即关。 */
export function archiveHeadlessDays(): number {
  const n = vscode.workspace.getConfiguration("cutletBro").get<number>("archiveHeadlessDays");
  if (typeof n !== "number" || !Number.isFinite(n)) return 7;
  return n > 0 ? Math.floor(n) : 0;
}

/** 这一帧该不该起自动归档进程。抽成纯函数为了能测（同 shouldHealWiring）。
 *  搜索帧不起：那一帧只有命中的行，开着 tab 的排除不全（同 isInactive 的 `!searchQuery`）。 */
export function shouldAutoArchive(
  days: number, searching: boolean, busy: boolean, lastAt: number, now: number,
): boolean {
  if (days <= 0 || searching || busy) return false;
  return !lastAt || now - lastAt >= AUTO_ARCHIVE_COOLDOWN_MS;
}

/** 递给后端的排除名单：全部未读的，加上本帧里开着（有 tab 或进程活着）的。
 *  tab 这条只是尽力而为（认 tab 靠标题、只认本窗口），真正的保护是后端再查的 pid 与 looks_live。 */
export function autoArchiveExclude(
  unread: readonly string[], sessions: Session[], bound: (sid: string) => boolean,
): string[] {
  const ids = new Set(unread);
  for (const s of sessions) {
    if (!s.__remote && whereOf(s, bound) !== "none") ids.add(s.session_id);
  }
  return [...ids];
}

/** 后端 `recent_batches` 里还没弹过通知的批次。超时被掐、或跑完时扩展宿主正在重载的那一批，
 *  下一次调用时靠它补弹，不会静默归档。 */
export function unseenBatches(
  batches: unknown, shown: readonly string[],
): Array<{ batch: string; count: number; days: number | null }> {
  if (!Array.isArray(batches)) return [];
  const out: Array<{ batch: string; count: number; days: number | null }> = [];
  for (const b of batches as Array<Record<string, unknown>>) {
    const id = b && typeof b.batch === "string" ? b.batch : "";
    const count = Number(b?.count);
    if (!id || !(count > 0) || shown.includes(id)) continue;
    out.push({ batch: id, count, days: typeof b.days === "number" ? b.days : null });
  }
  return out;
}

function maybeAutoArchive(board: Board): void {
  const days = archiveHeadlessDays();
  if (!shouldAutoArchive(days, !!searchQuery, autoArchiveBusy, autoArchiveLastAt, Date.now())) return;
  autoArchiveLastAt = Date.now();
  autoArchiveBusy = true;
  const exclude = autoArchiveExclude(unreadStore?.ids() ?? [], board.sessions, (sid) => tabBindings.has(sid));
  const args = [scriptPath(), `--archive-headless=${days}`, `--archive-exclude=${exclude.join(",")}`];
  cp.execFile("python3", args, { timeout: AUTO_ARCHIVE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    (_err, stdout) => {
      autoArchiveBusy = false;
      let r: { ran?: boolean; trashed?: unknown[]; recent_batches?: unknown } | null = null;
      try { r = JSON.parse(stdout); } catch { return; }   // 被掐或坏输出：已移走的都在台账里，下次补弹
      if (r?.ran && Array.isArray(r.trashed) && r.trashed.length) void refresh();
      notifyArchivedBatches(r?.recent_batches);
    });
}

function notifyArchivedBatches(batches: unknown): void {
  if (!memento) return;
  const shown = memento.get<string[]>(AUTO_ARCHIVE_SHOWN_KEY) ?? [];
  const fresh = unseenBatches(batches, shown);
  if (!fresh.length) return;
  void memento.update(AUTO_ARCHIVE_SHOWN_KEY, [...shown, ...fresh.map((b) => b.batch)].slice(-50));
  const undo = t("autoArchive.undo"), settings = t("autoArchive.settings");
  for (const b of fresh) {
    void vscode.window.showInformationMessage(
      t("autoArchive.done", { n: b.count, d: b.days ?? archiveHeadlessDays() }), undo, settings,
    ).then(async (pick) => {
      if (pick === settings) {
        void vscode.commands.executeCommand("workbench.action.openSettings", "cutletBro.archiveHeadlessDays");
        return;
      }
      if (pick !== undo) return;
      const r = await runScript([`--restore-batch=${b.batch}`]);
      if (!r.ok) { vscode.window.showWarningMessage(t("autoArchive.restoreFail", { e: String(r.error) })); return; }
      const n = Array.isArray(r.restored) ? r.restored.length : 0;
      const k = Array.isArray(r.skipped) ? r.skipped.length : 0;
      const failed = Array.isArray(r.failed) ? r.failed as Array<{ error?: string }> : [];
      if (!n && !k && failed.length) {      // 一条都没移回：别报「已移回0个」
        vscode.window.showWarningMessage(t("autoArchive.restoreFail", { e: failed.map((f) => f.error).join("; ") }));
        return;
      }
      vscode.window.showInformationMessage(k ? t("autoArchive.restoredSkip", { n, k }) : t("autoArchive.restored", { n }));
      void refresh();
    });
  }
}

// —— 自动升级（0.62.0）——
// 仓库 main 上的鸡排哥比在跑的新，就从 main 打包装上：合并和安装原来是两件事，安装只在 env-init、迁移末尾或改版本的线
// 自己记得时才跑，11-14、11-15两次装的都落后几版。判据、锁、日志全在 Python（`self_update.py`），这里只管什么时候起
// 进程、弹「已升级到x.y.z，Reload Window生效」。只在正式安装的扩展里跑（F5 起的开发宿主不跑），适配配置没写
// `selfUpdate` 的（上游）那一侧直接回 `unconfigured`。装失败只记进输出面板，下一轮重试，不弹错误框。
const SELF_UPDATE_EVERY_MS = 30 * 60 * 1000;
const SELF_UPDATE_FIRST_MS = 60 * 1000;            // 激活后等一分钟：别和第一帧看板、建索引抢
const SELF_UPDATE_TIMEOUT_MS = 20 * 60 * 1000;     // 比 Python 那边装的限时（15 分钟）宽
const SELF_UPDATE_NOTIFIED_KEY = "cutletBro.selfUpdateNotified";
let selfUpdateBusy = false;
let selfUpdateTimer: NodeJS.Timeout | undefined;
let selfUpdateFirst: NodeJS.Timeout | undefined;
let selfUpdateLog: vscode.OutputChannel | undefined;
let selfUpdateLast = "";

/** 这一轮的结果要不要弹「已升级」：装上了一个新版本，且这个版本还没弹过。返回要弹的版本，不弹返回空串。 */
export function selfUpdateNotice(r: unknown, notified: string | undefined): string {
  const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
  const v = typeof o.version === "string" ? o.version : "";
  return o.status === "installed" && v && v !== notified ? v : "";
}

function selfUpdateTick(ctx: vscode.ExtensionContext): void {
  if (selfUpdateBusy) return;
  selfUpdateBusy = true;
  const pkg = ctx.extension.packageJSON as { publisher?: string; name?: string; version?: string };
  const repos = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  const args = [path.join(path.dirname(scriptPath()), "self_update.py"), `--current=${pkg.version || ""}`,
    `--ext-id=${pkg.publisher}.${pkg.name}`, `--ext-dir=${path.dirname(ctx.extensionPath)}`,
    ...repos.map((r) => `--repo=${r}`)];
  cp.execFile("python3", args, { timeout: SELF_UPDATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
    selfUpdateBusy = false;
    let r: Record<string, unknown> | null = null;
    try { r = JSON.parse(String(stdout).trim().split("\n").pop() || ""); } catch { /* 被掐或坏输出：下一轮再来 */ }
    const line = r ? JSON.stringify(r) : `没有结果：${err ? err.message : "输出为空"}`;
    if (line !== selfUpdateLast && !(r && (r.status === "up-to-date" || r.status === "unconfigured"))) {
      selfUpdateLog ??= vscode.window.createOutputChannel(t("update.channel"));
      selfUpdateLog.appendLine(`${new Date().toISOString()} ${line}`);
    }
    selfUpdateLast = line;
    const v = selfUpdateNotice(r, ctx.globalState.get<string>(SELF_UPDATE_NOTIFIED_KEY));
    if (!v) return;
    void ctx.globalState.update(SELF_UPDATE_NOTIFIED_KEY, v);
    const reload = t("update.reload");
    void vscode.window.showInformationMessage(t("update.done", { v }), reload).then((pick) => {
      if (pick === reload) void vscode.commands.executeCommand("workbench.action.reloadWindow");
    });
  });
}

/** activate 里调：正式安装的扩展才排上定时。 */
function startSelfUpdate(ctx: vscode.ExtensionContext): void {
  if (ctx.extensionMode !== vscode.ExtensionMode.Production) return;
  selfUpdateFirst = setTimeout(() => selfUpdateTick(ctx), SELF_UPDATE_FIRST_MS);
  selfUpdateTimer = setInterval(() => selfUpdateTick(ctx), SELF_UPDATE_EVERY_MS);
  ctx.subscriptions.push({ dispose: stopSelfUpdate });
}
function stopSelfUpdate(): void {
  if (selfUpdateFirst) clearTimeout(selfUpdateFirst);
  if (selfUpdateTimer) clearInterval(selfUpdateTimer);
  selfUpdateFirst = selfUpdateTimer = undefined;
}

// —— 你说过的话的索引——
// 冷建一遍要十几秒到两分钟（本机566份transcript约22秒），不能放进搜索：第一帧看板回来后在后台起一次
// `session_board.py --said-build`（已建好时只补变了的文件），搜索帧报索引没建完（meta.said.complete 为假）再起一次。
// Python 侧有文件锁，几个窗口同时起只有一个在建；建到一半被杀，下次接着建（它每10秒落一次盘）。
let saidBuilding = false;
let saidKicked = false;
/** 这一帧之后要不要起后台建索引：本窗口还没起过，或这是搜索帧、索引没建完。 */
export function saidBuildWanted(board: Board, kicked: boolean): boolean {
  if (!kicked) return true;
  return !!board.__query && board.meta?.said?.complete === false;
}
function maybeBuildSaid(board: Board): void {
  if (saidBuilding || !saidBuildWanted(board, saidKicked)) return;
  saidKicked = saidBuilding = true;
  cp.execFile("python3", [scriptPath(), "--said-build"],
    { timeout: 10 * 60_000, env: { ...process.env, ...scopeEnv() } },
    (err) => {
      saidBuilding = false;
      if (err) rlog(`said-build failed: ${err.message}`);
    });
}

async function refresh(cancelPrevious = false, background = false): Promise<void> {
  // 别的仓库的会话（0.45.0）：判据输入过期就重算（不等它，下一帧用上）；顺手清过期的交接文件，只清不认领。
  maybeRecomputeScope();
  try { sweepPending(pendingDir(), Date.now()); } catch { /* 清不掉留到下次 */ }
  const seq = ++fetchSeq;
  fetchBusy = true;
  const t0 = Date.now();
  let board: Board | null;
  try {
    board = await fetchBoard(cancelPrevious, background);
  } finally {
    // 只有最后一次请求负责落闸，否则先回来的旧请求会把还在飞的新请求标成「不忙」。
    if (seq === fetchSeq) { fetchBusy = false; lastFetchDurMs = Date.now() - t0; noteFetchDone(); }
  }
  // ⚠️ 这行【必须在所有副作用之前】。晚到的陈旧结果一旦往下走，就会覆盖 lastBoard、
  // 重画表格、还可能把状态栏刷成「取数失败」（它被我们自己 kill 掉，err 非空）。
  if (seq !== fetchSeq) return;
  if (board === null) {
    fetchFailStreak++;
    statusBar.text = `$(error) ${t("sb.err")}`;
    statusBar.tooltip = t("sb.errTip", { p: scriptPath() }) + fetchFailureTip();
    statusBar.backgroundColor = undefined;
    // 还没取到过任何一帧：面板上写「取数失败，重试中」，别停在像是「没有会话」的空占位（0.70.2）。
    if (lastBoard.__load) { lastBoard = markLoadFailed(lastBoard); postData(); }
    return;
  }
  fetchFailStreak = 0;
  // 记下本机契约版本，供远端源做「版本不一致 ⇒ 整源丢弃」的粗判据（见 acceptRemoteBoard）。
  const lv = (board as unknown as { meta?: { contract?: { version?: unknown } } })
    ?.meta?.contract?.version;
  if (typeof lv === "number") localContractVersion = lv;
  // 远端会话并表。**本机那份一个字段都不动** —— 远端只是往 sessions 里追加，
  // 顶栏（usage / wsl）自始至终只用本机这一份，不做任何跨机加权。
  board.sessions = mergeRemoteInto(board.sessions);
  lastBoard = board;
  noteAdapterState(board.meta?.config_error);   // 配置错误留痕 + 认领菜单的上下文键（0.36.0）
  updateUnread(board);
  updateTodo(board);          // 未读要先算好：名单里的「跑完未读」读它
  ensureRegistryWatch();      // 注册表目录可能是刚出现的（第一次跑 CLI），每拍补挂一次
  maybeHealHookWiring(board);
  maybeAutoArchive(board);
  maybeBuildSaid(board);
  updateLifeStatus(board.env_lifetime);
  maybeWarnEnvLife(board.env_lifetime);
  updatePatStatus(board.pat_expiry);
  maybeWarnPat(board.pat_expiry);
  // 协作树那个 panel 标签的存在条件。**viewsContainers 没有 when 字段**，只有 views 有，
  // 所以做法是给 view 挂 when，容器在其唯一的 view 隐藏时自动收起。
  // 判据：**这台机器上**只要有过一个会话派过 agent 就显示——【是全机、不是本工作区】：
  // session_state.py 的 PROJECTS_GLOB 扫 `~/.claude/projects/*/*.jsonl`，没有任何工作区
  // 过滤，fetchBoard 也不传工作区参数。（旧注释写成「本工作区里」，是错的。）实测多数人
  // 从没调用过 Task，对他们这是个纯占位的常驻标签 —— 这是拆容器（a6c5cb9a）带来的代价，
  // 本条是它的还账。「有过」的单调语义与三条失效路径见 nextCollabContext 的 docstring。
  //
  // 【收窄这个谓词前必读】容器可见性的谓词**必须是行内协作按钮谓词（renderRow 里的
  // `s.has_teammates`）的超集**。现在两者是「同一谓词的存在量化」与「谓词自身」，数学上
  // 保证「有按钮 ⇒ 有容器」。任何收窄容器谓词的改动（比如真改成按工作区过滤）**必须同步
  // 收窄按钮谓词**，否则用户点了按钮，`cutletBro.collab.focus` 会因为 view 不存在而
  // 静默失效——不报错、不提示，按钮就是个死键。
  // ⚠️ 协作树的存在判据也只看本机：`has_teammates` 不在远端白名单里，远端行恒为 undefined，
  // 传进去不会改变结论，但写清楚比依赖「恰好不影响」可靠。
  updateCollabContext(board.sessions.filter((s) => !s.__remote));
  const sessions = board.sessions;
  // **状态栏整体只讲本机**（文案、计数、tooltip、告警底色四处口径一致）：
  // 它是一个本机指示器，点它打开的是面板；远端那边「有事」由面板里的竖杠和行本身表达。
  const ownSessions = sessions.filter((s) => !s.__remote && s.handler !== "agent");
  const digest = board.work?.orch_digest;
  const running = summaryRunning(board.running_lines, board.envs);
  const decideN = digest?.orch ? headDecideN(digest) : 0;
  statusBar.text = `$(pulse) ${summarize(sessions, digest, running)}`;
  const needSessions = sessions.filter(needRow);
  statusBar.tooltip = digest?.orch
    ? t("sb.orchTip", { run: running ?? "—", n: decideN, need: needSessions.length })
    : t("sb.tip", { n: ownSessions.length, need: needSessions.length });

  // 新待决事项或新出现的人接手会话点亮；派出的线不触发提醒。
  const hasNew = statusHasNew(sessions, digest);
  statusBar.backgroundColor = hasNew
    ? new vscode.ThemeColor("statusBarItem.warningBackground")
    : undefined;

  postData();
}

// 连续多少帧收不到 webview 的 ack 就判定「文档已死」。5s 一帧。
// 设 1 太灵敏（偶发一帧延迟就白重刷一次），设 3 以上用户要白等更久。
//
// 【自愈耗时是 3 拍 ≈15s，不是 2 拍 10s】`unacked` 在 postData 里**发帧之前**自增，
// 所以断流后：第 1 拍 0→1 发、第 2 拍 1→2 发、**第 3 拍**才看到 `unacked>=2` 去重注入。
// selfcheck-ack.js 的三条断言（漏 1 帧不重注入 / 漏 2 帧仍不 / 下一拍才重注入）钉的
// 就是这个节奏。原注释写的「2 帧≈10s」少算了一拍，行为本身没问题。
const ACK_MISS_LIMIT = 2;
let unacked = 0;

// 增量推送本帧数据（只换动态区 innerHTML，不重设 webview.html → 零闪烁）。
// webview 未就绪时不发（会被静默丢）——ready 握手回来时会补发 lastBoard。
//
// 【为什么要有 ack 自愈】把面板拖到别的位置（底部→右侧/侧栏）时，VSCode 会把 iframe
// 重新挂载，文档当场没了——而它**不给扩展任何回调**：实测挪面板前后没有
// resolveWebviewView、没有 onDidDispose、没有 onDidChangeVisibility，view.visible 一直是
// true。扩展毫不知情，继续每 5s 往一个空文档 postMessage，面板就永远白着
// 。既然拿不到事件，只能靠「发出去的帧有没有人应」反过来
// 判活：连续 ACK_MISS_LIMIT 帧没人应 → 骨架重新注入，新文档起来后重走 ready 握手。
//
// 回归守卫是同目录的 `selfcheck-ack.js`（无框架、无依赖，`node selfcheck-ack.js`）。
function postData(): void {
  // 会话图开着就跟着刷（搜索帧只是快照里命中的那几行，不拿它重画整张图）
  if (graphPanel?.visible && !searchQuery) postGraph();
  if (!view || !webviewReady) return;
  if (view.visible && unacked >= ACK_MISS_LIMIT) {
    unacked = 0;
    webviewReady = false;          // 等新文档的 ready；在那之前不再重注入，不会打转
    view.webview.html = renderShell();
    return;
  }
  unacked++;
  view.webview.postMessage(boardData(lastBoard));
  flushLocate();
}

/** 「待接手」里选了一行、看板那时还没建好（下拉开着时 webview 正在重建，比如刚挪了面板）：会话ID记在这里，
 *  webview 就绪后的第一帧发出去之后再拼消息发（发的那一刻拼，排队期间 clearSearch、proj 不会过期）。
 *  20秒内没等到就作废，免得很久以后重建 webview 时突然滚走。 */
let locateQueued: { sid: string; at: number } | undefined;
function sendLocate(sid: string): void {
  const m = locateMsg(sid, todoSnap, searchQuery || lastBoard.__query);
  if (!m) { void vscode.window.showInformationMessage(t("todo.gone")); return; }
  view?.webview.postMessage(m);
}
function flushLocate(): void {
  const q = locateQueued;
  if (!q || !view || !webviewReady) return;
  locateQueued = undefined;
  if (Date.now() - q.at < 20000) sendLocate(q.sid);
}
/** 下拉里选了一行：在看板里定位（§ 待接手）。名单里已经没有它就说一句、不发；看板没建好就排队，等它就绪后的第一帧。 */
async function locateTodo(sid: string): Promise<void> {
  if (!locateMsg(sid, todoSnap, searchQuery || lastBoard.__query)) {
    void vscode.window.showInformationMessage(t("todo.gone"));
    return;
  }
  if (view && webviewReady) { view.show(true); sendLocate(sid); return; }
  locateQueued = { sid, at: Date.now() };
  await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
}
// ── 待你看的交付物──────────────────────────────────────────────
// 记账只经 `session_board.py --deliveries-mark`（宿主仓库插件 `deliveries_board`，台账自己追加、自己提交），扩展不碰台账文件。
// 提交要 fetch 与 push，给90秒；期间那几行在 webview 里灰着（标记请求在途），回来以后刷新。测试换掉这两步免得真起脚本、真刷新。
let delivMarkRun = (args: string[]) => runScript(args, 90000);
let delivAfterMark = (): void => { void refresh(); };
export function setDelivMarkRunner(fn: (args: string[]) => Promise<{ ok: boolean; error: string | null; [k: string]: unknown }>,
  after: () => void = () => undefined): void {
  delivMarkRun = fn;
  delivAfterMark = after;
}
function localDeliv() { return delivOf(lastBoard?.deliveries); }

/** 「复制路径」：点击直接弹出资源管理器的做法还没结论，先把本机路径放进剪贴板并提示，
 * 提示里给「记为看过」。复制不等于看过，不自动记 seen。 */
export async function delivCopy(id: unknown): Promise<void> {
  const x = delivItem(localDeliv(), id);
  if (!x) { void vscode.window.showInformationMessage(t("dv.gone")); return; }
  await vscode.env.clipboard.writeText(x.dest);
  const pick = await vscode.window.showInformationMessage(t("dv.copied", { p: x.dest }), t("dv.markSeen"));
  if (pick === t("dv.markSeen")) await delivMark(idsOf(x), "seen");
}

/** 「看过了」「不用看」与组头「都看过了」：只认本帧认得的ID，状态只收 seen / void，工作根取本帧的 work.root。 */
export async function delivMark(ids: unknown, state: unknown): Promise<void> {
  const d = localDeliv();
  const keep = delivIds(d, ids);
  const done = () => view?.webview.postMessage({ type: "delivDone", ids: Array.isArray(ids) ? ids : [] });
  if (!keep.length || (state !== "seen" && state !== "void")) {
    if (Array.isArray(ids) && ids.length) void vscode.window.showInformationMessage(t("dv.gone"));
    done();
    return;
  }
  const r = await delivMarkRun([`--deliveries-mark=${keep.join(",")}`, `--deliveries-state=${state}`,
    `--deliveries-root=${lastBoard?.work?.root || ""}`]);
  if (!r.ok) void vscode.window.showErrorMessage(t("dv.markFail", { e: r.error || "?" }));
  done();
  delivAfterMark();
}

/** 点了小签（0.46.0）：列出快照里的名单，样子同「等你拍板N」那份选单。选一行定位，行尾按钮打开会话（同点看板上那一行，
 *  深链前的无头警示在 handleMessage 里）。名单是打开那一刻的，之后才变的由 `locateMsg` 兜：已经不在名单里就说一句。
 *  点的时候名单刚好空了（两帧之间）就说「此刻没有」。用 createQuickPick 不用 showQuickPick：后者接不住行尾按钮。 */
export async function pickTodo(): Promise<void> {
  const items = todoPicks(todoSnap);
  if (!items.length) { void vscode.window.showInformationMessage(t("todo.empty")); return; }
  const qp = vscode.window.createQuickPick<TodoPick>();
  qp.items = items;
  qp.placeholder = t("todo.pick");
  qp.matchOnDescription = true;   // 敲所在块、状态词也筛得出
  qp.matchOnDetail = true;
  qp.onDidAccept(() => {
    const it = qp.selectedItems[0];
    qp.hide();
    if (it) void locateTodo(it.sid);
  });
  qp.onDidTriggerItemButton((e) => {
    qp.hide();
    void handleMessage({ link: deepLink(e.item.sid) });
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

// 定时器用的自动刷新：搜索态（结果是快照，避免 grep 全扫每 5s 跑一次=持续重载）或正在
// 编辑搜索框（防半截输入被重渲染冲掉）时跳过；其余照常 5s live。显式动作（搜索提交 / ↻ /
// pin / 可见性）走 refresh() 强制取数，不受此限。
async function autoRefresh(): Promise<void> {
  if (searchFocused || searchQuery) return;
  // 上一拍还没回来就跳过这一拍：本机一次取数 4.6~4.7s，间隔默认 5s，余量只有 0.3s。
  // 不跳的话慢一点就变成「每拍都在互相踩」，白烧 CPU；显式动作走 refresh() 不受此限。
  if (fetchBusy) return;
  // 后台（窗口失焦、看板与会话图都不可见）：距上次取数结束不足 BACKGROUND_REFRESH_SECONDS 就跳过。
  if (!vscode.window.state.focused && !view?.visible && !graphPanel?.visible
      && Date.now() - lastFetchEnd < Math.max(BACKGROUND_REFRESH_SECONDS, autoRefreshSec) * 1000) return;
  // 取数比间隔慢：空档不够上一次的耗时就按差额补排一拍（只排一个），见 backoffWaitMs 上方。
  const wait = backoffWaitMs(Date.now(), lastFetchEnd, lastFetchDurMs);
  if (wait > 0) {
    if (!backoffTimer) backoffTimer = setTimeout(() => { backoffTimer = undefined; void autoRefresh(); }, wait);
    return;
  }
  await refresh(false, true);
}

// ── 等授权标记目录的即时唤醒 ────────────────────────────────────────────────
//
// 【SSOT 在 Python 侧】这个目录的真名是 `session_state.py` 的 `PERM_FLAG_DIR`
// （`~/.config/session-board/await-perm`）。这里是**第二份**拼法，改那边必须改这边 ——
// 不一致的症状是「watcher 装在一个没人写的目录上」，而它跟「今天本来就没人在等授权」
// 长得一模一样，不会有任何报错。
//
// 为什么要它：Notification hook 落标记是**秒级**的，而看板靠 5 秒轮询 + 跳拍去读它，
// 一行状态实测能落后 10~18 秒。推送信号早就到了，只是没人接。
const PERM_FLAG_DIR = path.join(os.homedir(), ".config", "session-board", "await-perm");
// 环境到期通知「弹过了」的标记（0.11.24，见 maybeWarnEnvLife）。是状态不是缓存，放 .config 不放 .cache。
const LIFE_FLAG_DIR = path.join(os.homedir(), ".config", "session-board", "env-life");
// PAT 到期通知「弹过了」的标记（0.59.1，见 maybeWarnPat），理由同上。
const PAT_FLAG_DIR = path.join(os.homedir(), ".config", "session-board", "pat");

let wakeTimer: NodeJS.Timeout | undefined;
let wakeQueued = false;       // 唤醒时正有取数在飞 → 等它回来再刷一拍
let lastFetchEnd = 0;         // 上一次取数结束的时刻（ms），排队那一拍据此限速
const WAKE_DEBOUNCE_MS = 200;
const WAKE_MIN_GAP_MS = 1000;

/** 等授权标记目录或 CLI 会话注册表有动静 → 200ms 去抖后刷一拍。两个 watcher 共用这一个入口。
 *
 *  去抖：一次权限提示可能连着 create + change 两个事件，两条并行会话同时问就是四个。
 *  **正有取数在飞时排队一次**，等它回来再刷（0.10.0 起；原来是直接丢掉，而在飞的那次多半在
 *  变化之前就读过目录了，丢掉的变化要等下一个 5 秒）。排队那一拍距上一次取数结束至少 1 秒，
 *  期间多次唤醒合并成一次 —— 多个会话频繁翻转状态时不至于连轴跑 1.4 秒的快照。 */
function onWakeSignal(): void {
  if (searchFocused || searchQuery) return;      // 搜索态是快照，同 autoRefresh
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = setTimeout(fireWake, WAKE_DEBOUNCE_MS);
}

function fireWake(): void {
  wakeTimer = undefined;
  if (searchFocused || searchQuery) return;
  if (fetchBusy) { wakeQueued = true; return; }  // 不叠加（同 autoRefresh 的纪律），回来再刷
  // 限速：至少 1 秒，取数比这慢时至少隔上一次的耗时（0.59.2，同 autoRefresh 的退让）。
  const wait = backoffWaitMs(Date.now(), lastFetchEnd, lastFetchDurMs, WAKE_MIN_GAP_MS);
  if (wait > 0) { wakeTimer = setTimeout(fireWake, wait); return; }
  void refresh(false, true);
}

/** 取数回来时调：记下时刻；有排队的唤醒就按限速补刷一拍。 */
function noteFetchDone(): void {
  lastFetchEnd = Date.now();
  if (!wakeQueued) return;
  wakeQueued = false;
  if (!wakeTimer) wakeTimer = setTimeout(fireWake, WAKE_MIN_GAP_MS);
}

function watchPermFlags(ctx: vscode.ExtensionContext): void {
  // 目录懒建：hook 没触发过时它不存在，而**不存在的目录装不上 watcher**。
  try { fs.mkdirSync(PERM_FLAG_DIR, { recursive: true }); } catch { /* fail-open，见下 */ }
  let w: vscode.FileSystemWatcher;
  try {
    // ⚠️ 必须用 RelativePattern(Uri.file(...), "*.json")，**不能传字符串 glob**：
    // 这个目录不在任何 workspace folder 下，字符串形式会**静默不匹配** —— 没有异常、
    // 没有日志，只是永远不触发，跟「今天没人在等授权」分不开。
    w = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(PERM_FLAG_DIR), "*.json"));
  } catch {
    return;      // 建不起来就退回纯轮询：慢，但不比今天差（fail-open）
  }
  // 三个事件都要听，各自对应一次真实的状态翻转：
  //   create —— 第一次弹权限提示
  //   change —— `mark_await_perm` 是覆盖写，同一会话再问一次不产生 create
  //   delete —— `clear_await_perm` 走 os.remove；不听的话点完 Yes 还要等下一拍才退紫
  w.onDidCreate(onWakeSignal);
  w.onDidChange(onWakeSignal);
  w.onDidDelete(onWakeSignal);
  ctx.subscriptions.push(w, { dispose: () => wakeTimer && clearTimeout(wakeTimer) });
}

// ── CLI 会话注册表的即时唤醒（0.10.0）──────────────────────────────────────────
//
// 规则见 docs/CLEAN-ROOM.md 第七项。
const REGISTRY_DIR = path.join(CLAUDE_HOME, "sessions");
let registryWatched = false;

/** 盯住CLI注册表目录，状态一切换就唤醒取数，不必等下一次轮询。挂一次即可；
 *  目录归CLI管，不存在就不建，下次刷新再看（第一次跑CLI时它才出现）。 */
function ensureRegistryWatch(): void {
  if (registryWatched || !extCtx || !fs.existsSync(REGISTRY_DIR)) return;
  let w: vscode.FileSystemWatcher;
  try {
    // 目录不在任何工作区文件夹下，传字符串glob会静默不匹配，必须用RelativePattern。
    w = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(REGISTRY_DIR), "*.json"));
  } catch {
    return;      // 建不起来就不置已挂上，下次刷新再试
  }
  registryWatched = true;
  // create是新会话起来，change是状态切换（覆盖写），delete是进程退出。
  w.onDidCreate(onWakeSignal);
  w.onDidChange(onWakeSignal);
  w.onDidDelete(onWakeSignal);
  extCtx.subscriptions.push(w);
}

// ── 未读与认 tab 的接线────────────────────────────────────
//
// 规则在 unread.ts（行为规格见 docs/CLEAN-ROOM.md），这里只负责喂数据：每帧完整看板之后认一次 tab、喂一次追踪器；
// tab 切换 / 开关时只重认、执行清除、重画，不取数。
let unreadTracker: UnreadTracker | undefined;
/** activate 与测试用：装上未读追踪器，渲染时的未读查询跟着它走。 */
export function setUnreadTracker(tr: UnreadTracker | undefined): void {
  unreadTracker = tr;
  setUnreadLookup((sid) => unreadTracker?.isUnread(sid) ?? false);
}
const deepLinked = new Set<string>();   // 本次运行经鸡排哥深链打开过的会话（认 tab 第二步的候选）
let wasSearching = false;
let tabsTimer: NodeJS.Timeout | undefined;
let unreadLog: vscode.OutputChannel | undefined;
let lastBindStats = "";

/** 本窗口全部 Claude 会话 tab：TabInputWebview 且 viewType 含 claudeVSCodePanel。 */
function claudeTabs(): TabInfo[] {
  const out: TabInfo[] = [];
  for (const g of vscode.window.tabGroups.all) {
    for (const tab of g.tabs) {
      const inp = tab.input;
      if (inp instanceof vscode.TabInputWebview && inp.viewType.includes("claudeVSCodePanel")) {
        out.push({ label: tab.label, visible: tab.isActive, focused: g.isActive && tab.isActive });
      }
    }
  }
  return out;
}

/** 官方会话列表的范围：第一个工作区目录（realpath，不剥 worktree 后缀）。 */
function workspaceRoots(): string[] {
  const f = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!f) return [];
  let real = f;
  try { real = fs.realpathSync(f); } catch { /* 用原值 */ }
  return real === f ? [f] : [f, real];
}

// —— 开着的标签页——
// 编排会话续跑（`spawn-session continue`）不碰你开着标签页的线：容器里只有扩展宿主知道哪些会话开着标签页（VS Code
// 恢复的、进程还没起的标签页，官方扩展记在本机的 memento 里，容器里的 Python 看不见）。每次认完 tab 把本窗口
// 绑到 tab 的会话写进 `~/.cache/claude-auto-handoff/open-tabs/<工作区路径sha1前12位>.json`，格式的SSOT在
// `tools/spawn-session.py` 文件头。停用时不删：断线期间照旧挡住续跑，你关了标签页才放行。

let lastOpenTabs = "";

/** 这个窗口的 open-tabs 文件：工作区文件（多根）或第一个文件夹的路径取 sha1 前12位。没有工作区返回 undefined。 */
export function openTabsFile(): string | undefined {
  const ws = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath
    : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!ws) return undefined;
  const h = crypto.createHash("sha1").update(ws).digest("hex").slice(0, 12);
  return path.join(os.homedir(), ".cache", "claude-auto-handoff", "open-tabs", `${h}.json`);
}

/** 写本窗口开着标签页的会话；和上次写的一样就不写。先写临时文件再改名，读的一方不会读到半份。
 *  只认得出本帧里的会话（扩展传的 `--top` 以内）：开着标签页的会话一般就是最近在动的那几个。 */
export function recordOpenTabs(b: Map<string, Binding>): void {
  const f = openTabsFile();
  if (!f) return;
  const sessions = [...b.keys()].sort();
  const key = `${f}\n${sessions.join(",")}`;
  if (key === lastOpenTabs) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Math.floor(Date.now() / 1000), sessions }));
    fs.renameSync(tmp, f);
    lastOpenTabs = key;
  } catch { /* 写不了：spawn-session 读不到这份就只按进程判，下次认 tab 再试 */ }
}

/** 本帧 tab ↔ 会话。只用本机行：远端行不可能开在本窗口。 */
export function computeBindings(sessions: Session[]): Map<string, Binding> {
  const roots = workspaceRoots();
  // This observer sees Claude webviews only. Native Codex/dsh titles cannot
  // establish a binding to one of those tabs, even when their titles match.
  const bs: BindSession[] = sessions.filter((s) => !s.__remote && engineOf(s) === "claude-code").map((s) => ({
    sid: s.session_id,
    titles: [s.title, s.first_prompt || ""].filter(Boolean),
    hosted: hostedHere(s),
    elsewhere: elsewhereByProcess(s),
    inPool: roots.includes(s.cwd || "") || deepLinked.has(s.session_id),
  }));
  const tabs = claudeTabs();
  const b = bindTabs(tabs, bs);
  logBindings(tabs, b);
  return b;
}

/** devMode 下把认领情况写进输出通道，实机据此统计认领率。只在变化时写一行。 */
function logBindings(tabs: TabInfo[], b: Map<string, Binding>): void {
  if (!devMode()) return;
  const labels = new Set(tabs.map((x) => x.label));
  const bound = new Set([...b.values()].map((x) => x.label));
  const k1 = [...b.values()].filter((x) => x.k === 1).length;
  const stats = `tabs=${tabs.length} labels=${labels.size} boundLabels=${bound.size} `
    + `k1Sessions=${k1} abandoned=${[...labels].filter((l) => !bound.has(l)).join(" | ") || "-"}`;
  if (stats === lastBindStats) return;
  lastBindStats = stats;
  unreadLog ??= vscode.window.createOutputChannel("Cutlet Bro · unread");
  unreadLog.appendLine(`${new Date().toISOString()} ${stats}`);
}

/** 每帧看板之后：认 tab、喂未读追踪器。搜索帧（结果是快照、不是全表）只认 tab 不判转变；
 *  退出搜索后的第一帧重播种 —— 搜索期间没取数，搜索前那一帧不能拿来判转变。 */
export function updateUnread(board: Board): void {
  const b = computeBindings(board.sessions);
  setTabBindings(b);
  if (!searchQuery) recordOpenTabs(b);   // 搜索帧只有命中的几行，认出来的 tab 不全，写下去会把开着的标签页漏掉
  const tr = unreadTracker;
  if (!tr) return;
  if (searchQuery) {
    wasSearching = true;
    tr.applyClears(b);
  } else {
    if (wasSearching) {
      tr.reseed();
      wasSearching = false;
    }
    const obs = board.sessions.filter((s) => !s.__remote).map((s) => ({
      sid: s.session_id, targetRef: s.session_ref, busy: isBusyNow(s), hosted: hostedHere(s), handler: s.handler,
    }));
    tr.observe(obs, b, Date.now());
  }
  // 了结即已读：observe之后、渲染与自动归档之前清，同一帧里所有读者看到的是清过的记录。
  // 搜索帧也清：只含命中的行，按行自己的 bucket 判。
  for (const sid of unreadToClear(board.sessions, (x) => tr.isUnread(x))) tr.mark(sid, false);
}

/** 右键手动标已读 / 未读。改了才重画。 */
function markUnread(sid: string | undefined, unread: boolean): void {
  if (!sid || !unreadTracker) return;
  if (unreadTracker.mark(sid, unread)) postData();
}

// —— 归属认领——
// 右键「设为编排会话」「归入plan…」由宿主调认领脚本 `<claim.script> <claim.args...> --root <工作根> <会话> <归属>`：
// 脚本与子命令由适配配置给。宿主仓库 填的是 `tools/spawn-session.py claim`：它在临时worktree里给
// 工作数据目录 origin/main 的 handoffs/claims.jsonl 追加一行再推，推上去的那份落回本地。鸡排哥自己不写这个文件，
// 判归属只在 session_state.derive_work 一处。工作根取本帧 work.root（Python 从交接文件路径推）。
// 菜单项不置灰：原生右键菜单没有悬停提示，置灰了说不出为什么，所以照常显示，点了再说明缺什么。
// 只有宿主压根不提供认领（配置里没有 claim）或配置读不了时，两项菜单不出现（`cutletBro.claimEnabled`）。

/** 多根工作区里含认领脚本（`claim.script`，相对工作区根）的那个文件夹。 */
export function claimFolder(folders: string[], script: string): string | undefined {
  return folders.find((f) => fs.existsSync(path.join(f, script)));
}

/** `<根>/plans/NNN_*.md` → 编号倒序的选项：label 取H1（不以编号开头的补上编号），读不到H1用文件名。 */
/** 没有工作数据目录时的本机根。按 realpath 比：Ona 上是软链。 */
export function isLocalWorkRoot(root: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return !!root && real(root) === real(path.join(os.homedir(), ".config", "session-board", "workroot"));
}

export function planPicks(root: string): { label: string; num: string }[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(root, "plans")); } catch { return []; }
  const seen = new Set<string>();
  const out: { label: string; num: string }[] = [];
  for (const n of names.sort().reverse()) {
    const m = /^(\d{3}[a-z]?)_.+\.md$/.exec(n);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    let h1 = "";
    try {
      const fd = fs.openSync(path.join(root, "plans", n), "r");
      const buf = Buffer.alloc(4096);
      const len = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      h1 = (buf.toString("utf8", 0, len).split(/\r?\n/).find((l) => l.startsWith("# ")) || "").slice(2).trim();
    } catch { /* 读不了就用文件名 */ }
    const label = h1 || n.replace(/\.md$/, "");
    out.push({ label: label.startsWith(m[1]) ? label : `${m[1]} · ${label}`, num: m[1] });
  }
  return out;
}

/** 认领命令行：`python3 <文件夹>/<claim.script> <claim.args...> <其余参数...>`。导出给测试核拼法。 */
export function claimArgv(folder: string, claim: { script: string; args: string[] }, extra: string[]): string[] {
  return [path.join(folder, claim.script), ...claim.args, ...extra];
}

function runClaimCli(folder: string, claim: { script: string; args: string[] }, extra: string[], timeout: number):
    Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    cp.execFile("python3", claimArgv(folder, claim, extra),
      { cwd: folder, timeout, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ""), err: String(stderr || err?.message || "") }));
  });
}

/** 右键「设为编排会话」「归入plan…」。导出给测试核拒绝执行的几条路。 */
export async function claimWork(sid: string | undefined, toOrch: boolean): Promise<void> {
  if (!sid) return;
  // 菜单藏了也可能被调到（上下文键还没跟上的那一拍）：配置读不了就拒绝，不退回默认值接着认领（同 Python 的 require_ok）
  const errs = noteAdapterState(lastBoard.meta?.config_error);
  if (errs.length) { void vscode.window.showWarningMessage(t("claim.cfgBroken", { e: errs.join("；") })); return; }
  const claim = adapterConfig().cfg.claim;
  if (!claim) { void vscode.window.showWarningMessage(t("claim.off")); return; }
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  const folder = claimFolder(folders, claim.script);
  if (!folder) { void vscode.window.showWarningMessage(t("claim.noScript", { script: claim.script })); return; }
  // 探子命令在不在：宿主仓库 4a之前的 spawn-session 没有 claim，走 usage 退出码2；有的 `claim --help` 退出码0
  if (!(await runClaimCli(folder, claim, ["--help"], 15000)).ok) {
    void vscode.window.showWarningMessage(t("claim.oldScript", { script: claim.script, args: claim.args.join(" ") || "—" }));
    return;
  }
  const root = lastBoard.work?.root;
  if (!root) { void vscode.window.showWarningMessage(t("claim.noRoot")); return; }
  let target = WORK_ORCH;
  if (!toOrch) {
    const now = lastBoard.sessions.find((x) => x.session_id === sid)?.work_item || "";
    const picks = planPicks(root).map((p) => ({ ...p, description: now === `plan ${p.num}` ? t("claim.current") : undefined }));
    if (!picks.length) {
      void vscode.window.showWarningMessage(t(isLocalWorkRoot(root) ? "claim.noPlansLocal" : "claim.noPlans", { r: root }));
      return;
    }
    const pick = await vscode.window.showQuickPick(picks, { placeHolder: t("claim.pick"), matchOnDescription: true });
    if (!pick) return;
    target = `plan ${pick.num}`;
  }
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t("claim.running") },
    () => runClaimCli(folder, claim, ["--root", root, sid, target], 90000));
  if (!r.ok) {
    void vscode.window.showErrorMessage(t("claim.failed", { e: (r.err || r.out).trim().split("\n").slice(-3).join(" ") }));
    return;
  }
  void refresh();
}

/** 段头「待你决定N条」的悬停：文件里的待决件数、修改时刻，以及另列的未进卡事项；没有待决文件沿用清单口径。 */
export function decideTip(dg: OrchDigest | undefined): string {
  const c = dg?.counts;
  const pd = pendingOf(dg);
  if (pd && c) {
    const a = c.pending as number;
    const at = pd.mtime || dg?.asks?.at || 0;
    const b = typeof c.fresh === "number" ? c.fresh : Math.max(0, c.decide - a);
    return t("lane.decideTipPending", { a, w: at ? fmtStamp(at, envTz()) : "?", f: freshNote(b) });
  }
  if (!dg?.asks || typeof c?.asks !== "number") return t("lane.decideTip");
  const w = dg.asks.at ? fmtStamp(dg.asks.at, envTz()) : "?";
  return t("lane.decideTipAsks", { a: c.asks, w, n: Math.max(0, c.decide - c.asks) });
}

type DecisionPick = { label: string; description?: string; detail?: string; report: string; sid?: string; ask?: string;
  // 0.47.0：待决文件那几行。pend 是 all（第一行，打开全文）或 item（一件，定位到 line）；path 是待决文件；
  // buttons 是件那一行的行尾按钮（打开编排会话 sid 回答）
  pend?: "all" | "item"; path?: string; line?: number; buttons?: { iconPath: vscode.ThemeIcon; tooltip: string }[] };
/** 「待你决定」点开后的选单。有拍板清单时（0.26.0）先列清单里的事（选了打开编排会话），再列没进清单的；没有清单照旧：
 *  等拍板的线（打开回报）在前，游离会话里判成等拍板的（0.19.0，打开会话；没有回报文件）在后。
 *  有待决文件时（0.47.0）第一行「打开待你决定全文」，接着每件一行（选了在编辑器里定位到这一件，行尾按钮打开编排会话回答），
 *  再往下照旧是新冒出来的线与会话：等待挂着时它们不进N，仍列出来。 */
export function decisionPicks(dg: OrchDigest | undefined, group?: string): DecisionPick[] {
  const orch = dg?.orch || dg?.asks?.orch || "";
  // 事务组（0.41.0）：组段头的小签点开只列本组的（清单里带本组的件、本组的等拍板线，游离会话不归组、不列）；
  // 段头那一个列全部，归了组的件与线描述前写组名
  // 直管那一段的小签（0.44.0，group 是 ORCH_DIRECT）：没归组的件与线（组名不在 groups 里的同直管），加上游离会话
  const gname = new Map((dg?.groups || []).map((g) => [g.slug, g.name]));
  const direct = group === ORCH_DIRECT;
  const inG = (g?: string) => group === undefined || (direct ? !gname.has(g || "") : (g || "") === group);
  const gpre = (g?: string) => (group === undefined && g && gname.has(g) ? `${gname.get(g)} · ` : "");
  const pd = pendingOf(dg);
  const mine = (dg?.asks?.asks || []).filter((a) => inG(a.group));
  const asks: DecisionPick[] = pd ? pendingPicks(pd, mine, orch, (g) => gpre(g).replace(/ · $/, "")) : mine.map((a) => ({
    label: a.title,
    description: gpre(a.group) + (a.pr ? t("lane.askDescPr", { p: a.pr }) : t("lane.askDesc", { n: a.sids.length })),
    detail: a.recommend ? t("lane.askRecommend", { r: a.recommend }) : a.ask || undefined,
    report: "",
    sid: orch,
    ask: a.id,
  }));
  const fresh = (x: { asked?: boolean }) => !dg?.asks || !x.asked;
  return asks.concat((dg?.lines || []).filter((x) => x.state === "decide" && fresh(x) && inG(x.group)).map((x) => ({
    label: x.title || x.head.slice(0, 8),
    description: gpre(x.group).replace(/ · $/, "") || undefined,
    detail: x.blocker || undefined,
    report: x.report,
  } as DecisionPick)), (group === undefined || direct ? dg?.strays || [] : []).filter((x) => x.verdict === "等拍板" && fresh(x)).map((x) => ({
    label: x.title || x.sid.slice(0, 8),
    detail: x.pending || x.reason || undefined,
    report: "",
    sid: x.sid,
  })));
}

/** 待决文件那几行（0.47.0）：第一行打开全文（描述写文件名），接着每件一行：描述写组名（段头那一个才写）、挂了几天、
 *  PR或会话数，详情写推荐（没有推荐退回背景）；行尾按钮打开编排会话，摘要里没有编排会话就不给按钮。 */
function pendingPicks(pd: OrchPendingDoc, asks: OrchAsk[], orch: string, gname: (g?: string) => string): DecisionPick[] {
  const now = Date.now() / 1000;
  const buttons = orch ? [{ iconPath: new vscode.ThemeIcon("link-external"), tooltip: t("lane.pendAnswer") }] : [];
  // 挂了几天：不知道（since 为空）或不到一天不写，同简报标题后的「（挂了N天）」
  const age = (since?: number | null) => (since && now - since >= 86400 ? t("lane.pendAge", { d: Math.floor((now - since) / 86400) }) : "");
  const all: DecisionPick = { label: t("lane.pendOpenAll"), description: path.basename(pd.path || "") || undefined, report: "",
    pend: "all", path: pd.path };
  return [all].concat(asks.map((a) => ({
    label: a.title,
    description: [gname(a.group), age(a.since),
      a.pr ? t("lane.pendPr", { p: a.pr }) : a.sids.length ? t("lane.pendSess", { n: a.sids.length }) : ""].filter(Boolean).join(" · ") || undefined,
    detail: a.recommend ? t("lane.askRecommend", { r: a.recommend }) : a.ask || undefined,
    report: "",
    sid: orch || undefined,
    ask: a.id,
    pend: "item",
    path: pd.path,
    line: a.line,
    buttons,
  })));
}

export async function pickDecision(dg: OrchDigest | undefined, group?: string): Promise<void> {
  const picks = decisionPicks(dg, group);
  if (!picks.length) return;
  if (pendingOf(dg)) { pickPendingDecision(picks); return; }
  const pick = await vscode.window.showQuickPick(picks, {
    placeHolder: t(dg?.asks ? "lane.decidePickAsks" : "lane.decidePick"), matchOnDetail: true });
  if (pick) await openDecisionPick(pick);
}

/** 有待决文件时的选单（0.47.0）：用 createQuickPick 接住件那一行的行尾按钮（同「待接手」的 pickTodo）。 */
function pickPendingDecision(picks: DecisionPick[]): void {
  const qp = vscode.window.createQuickPick<DecisionPick>();
  qp.items = picks;
  qp.placeholder = t("lane.decidePickPending");
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  qp.onDidAccept(() => {
    const it = qp.selectedItems[0];
    qp.hide();
    if (it) void openDecisionPick(it);
  });
  qp.onDidTriggerItemButton((e) => {   // 行尾按钮只在件那几行上：打开编排会话回答（深链前的无头警示在 handleMessage 里）
    qp.hide();
    if (e.item.sid) void handleMessage({ link: deepLink(e.item.sid) });
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

/** 待决文件的路径照回报的判法核一遍（0.47.0）：绝对路径、在 …/handoffs/ 下、.md、文件还在，才打开。 */
function pendingPathOk(p: string): boolean {
  return /^\/.*\/handoffs\/[^/]+\.md$/.test(p) && fs.existsSync(p);
}
/** 打开待决文件（0.47.0）：`at` 是 "preview" 时走 Markdown 预览（选单第一行）；是行号（从1起）时在编辑器里打开，
 *  光标与视野定到那一行（选单里的件）；不给时只打开（告警图标）。 */
export async function openPendingFile(p: string, at?: number | "preview"): Promise<void> {
  if (!pendingPathOk(p)) { void vscode.window.showWarningMessage(t("lane.pendMissing")); return; }
  const uri = vscode.Uri.file(p);
  if (at === "preview") { await vscode.commands.executeCommand("markdown.showPreview", uri); return; }
  const ed = await vscode.window.showTextDocument(uri, { preview: true });
  if (typeof at !== "number" || !ed) return;
  const max = ed.document && ed.document.lineCount > 0 ? ed.document.lineCount - 1 : Infinity;
  const ln = Math.min(Math.max(0, Math.floor(at) - 1), max);
  const pos = new vscode.Position(ln, 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.AtTop);
}

/** 选单里选了一行之后打开什么（0.47.0 从 pickDecision 拆出来，没有待决文件时的走法不变）。 */
export async function openDecisionPick(pick: DecisionPick): Promise<void> {
  if (pick.pend) { await openPendingFile(pick.path || "", pick.pend === "all" ? "preview" : pick.line); return; }
  if (pick.ask !== undefined && !pick.sid) return;   // 清单里的事，摘要里却没有编排会话：没处可开
  if (pick.sid) {                    // 清单里的事打开编排会话；游离会话没有回报，打开会话本身（走看板那条路，深链前的无头警示在那里）
    await handleMessage({ link: deepLink(pick.sid) });
    return;
  }
  if (!/^report-[^\\/]+\.md$/.test(path.basename(pick.report)) || !fs.existsSync(pick.report)) {
    void vscode.window.showWarningMessage(t("rep.missing"));
    return;
  }
  await vscode.window.showTextDocument(vscode.Uri.file(pick.report), { preview: true });
}

/** tab 切换 / 开关 / 改名：100ms 去抖后重认、执行清除、只重画。 */
function onTabsChanged(): void {
  if (tabsTimer) clearTimeout(tabsTimer);
  tabsTimer = setTimeout(() => {
    tabsTimer = undefined;
    if (!lastBoard) return;
    const b = computeBindings(lastBoard.sessions);
    setTabBindings(b);
    if (!searchQuery) recordOpenTabs(b);
    unreadTracker?.applyClears(b);
    postData();
    // 自动定位（0.20.0）：前台会话换了就叫 webview 把那一行滚进视野。发在新帧之后，滚的是新画的行；
    // webview 自己再判人是不是正在看板上动（见 revealRow 前面那几个量）
    const focus = focusedSession(b);
    if (focus && focus !== lastFocusSid && autoRevealOn() && view?.visible && webviewReady) {
      view.webview.postMessage({ type: "reveal", sid: focus });
    }
    lastFocusSid = focus;
  }, 100);
}

/** 前台的会话：当前编辑器组里激活的那个 tab 认出的会话（`focused` 只在标签唯一、认得出前台时有）。 */
export function focusedSession(b: Map<string, Binding>): string {
  for (const [sid, x] of b) if (x.focused) return sid;
  return "";
}

function autoRevealOn(): boolean {
  return vscode.workspace.getConfiguration("cutletBro").get<boolean>("autoReveal", true) !== false;
}

// vscode:// 深链：Ctrl+点击 / 表格行点击跳到对应会话
function deepLink(sessionId: string): string {
  return `vscode://Anthropic.claude-code/open?session=${sessionId}`;
}

/** 相对时间。**拿不到 mtime 时返回空串，不是 "NaNd"。**
 *
 * 远端源可能少给字段（见 REMOTE 区的版本漂移处理：缺的列留空、不回填 0 / "-"）。
 * 不兜的话 `Math.floor(NaN)` 一路走到底，渲染成字面量 `NaNd` —— 那既不是空白、
 * 也不是任何真实时间，属于「静默显示一个假值」。 */
function ago(mtime: number): string {
  if (!Number.isFinite(mtime)) return "";
  const d = Math.floor(Date.now() / 1000 - mtime);
  if (d < 60) return `${d}s`;
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

// 统一阈值（所有 bar 一致）：<50% 绿 / 50-80% 黄 / >80% 红，色值同 state 着色。
function tier(p: number): string {
  return p > 80 ? "danger" : p >= 50 ? "warn" : "ok";
}

// token 人类可读：<1000 原值；k（1 位小数、去尾零，如 427k）；M（如 129.5M）。0/缺失 → —。
function formatTokens(n: number | undefined): string {
  if (!n || n <= 0) return "—";
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
}

/** 价目表那一行的键 → 显示名：`claude-opus-5-5` → `Opus 5.5`；不是 `claude-<名>-<版本>` 形状的（认不出的模型）照原样。 */
export function modelName(key: string): string {
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(key || "");
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2].replace(/-/g, ".")}` : key || "?";
}

/** 悬停里按模型拆的一段（0.63.2）：`headKey` 是标题行的文案键（顶栏写「本机按模型」，各环境一行写「按模型」）。
 *  金额从高到低，每个模型两行：金额与占比、五类 token。标题里的合计取各行之和（Python 侧已分摊到分，等于那台的读数），
 *  按分相加免得浮点尾数。没有拆分（实报态、老快照、对端还没升级）回空串，悬停不留空行。 */
export function modelSplitTip(models: Record<string, ModelCost> | null | undefined, headKey: string): string {
  const rows = Object.entries(models || {}).filter(([, v]) => !!v && typeof v.cost_usd === "number")
    .sort((a, b) => b[1].cost_usd - a[1].cost_usd);
  if (!rows.length) return "";
  const tok = (n: number | undefined) => n === 0 ? "0" : formatTokens(n);
  const total = rows.reduce((a, [, v]) => a + Math.round(v.cost_usd * 100), 0) / 100;
  return t(headKey, { total: total.toFixed(2) }) + rows.map(([k, v]) =>
    t("bar.modelLine", { name: modelName(k), cost: v.cost_usd.toFixed(2), pct: v.pct == null ? "?" : String(v.pct) })
    + t("bar.modelTok", { i: tok(v.i), o: tok(v.o), cw1h: tok(v.cw1h), cw5m: tok(v.cw5m), cr: tok(v.cr) })).join("");
}

// Python 侧 est_reason → 文案 key。三种成因要说清楚，别都糊成「没有账单来源」：
// 用户按错误的原因去排查，比没有原因更费时间。未知值落回 bar.estWhy.none。
// 这三条是内置的通用说法；账单插件在 `usage.est_text` 里给了这种成因的说明就用插件的（`estWhy()`）。
const EST_WHY: Record<string, string> = {
  "no-provider": "bar.estWhy.none",
  "provider-failed": "bar.estWhy.failed",
  "provider-no-data": "bar.estWhy.nodata",
};
// 0.36.0 之前的成因名 → 新名。远端环境可能还跑旧脚本，认旧名一个版本；下一版删掉这张表。
// 单独一张表、不并进 EST_WHY：EST_WHY 的键要与 Python 的 `_EST_REASONS` 逐项相等（est-reason.test.ts）。
export const EST_REASON_LEGACY: Record<string, string> = {
  "no-billing": "no-provider",
  "billing-failed": "provider-failed",
  "billing-no-data": "provider-no-data",
};

/** 估算悬停里「为什么是估算」那半句：插件给了这一种成因的说明（`est_text`，按当前语言取）就用它，否则查 EST_WHY。 */
function estWhy(usage: Usage): string {
  const own = usage.est_text?.[lang()];
  if (typeof own === "string" && own.trim()) return own;
  const r = usage.est_reason ?? "";
  return t(EST_WHY[EST_REASON_LEGACY[r] ?? r] ?? "bar.estWhy.none");
}

// 顶栏：预算条 + WSL 资源（对齐终端看板的驾驶舱顶栏）。取不到则跳过对应块。
// 导出理由同 renderRow / renderTable：签名窄（(Usage|null, Wsl|null)
// → HTML 字符串）、不碰磁盘、无副作用。不导出就只能扫源码文本，而扫文本**守不住消费点**
// —— 实测把这里的 `t(EST_WHY[...])` 掏空成 `t("bar.estWhy.none")`，EST_WHY 沦为死代码、
// 三种成因全糊成一句，源码级断言毫无反应（对抗复核 Y2 变异 C）。
//
// ⚠️ **它不是纯函数**（此处原先写着「不碰 vscode API、导出零风险」，是假的；
// 2026-09-04 二次对抗复核 N-10 指出）。真实链路：
//   renderTopBar → t() → lang() → vscode.workspace.getConfiguration("cutletBro").get("locale")
//                                 + vscode.env.language
// 所以**测它必须先 installVscodeStub() 再 loadExtension()**，顺序反了会炸或读到真环境。
// 同理，断言请断「三条 tooltip 两两不同」这类与语种无关的性质，别断具体措辞 ——
// 否则 stub 里的 env.language 一改，用例就跟着漂。
// meta：顶栏右上角那一列（版本号 + Ona 到期日，0.11.18 从摘要行挪上来），见 .bars-meta 那条样式。
// life 是 renderEnvLifetime 的输出（已转义的 HTML），version 是裸版本号。都可缺。
// env 是原始的环境寿命数据，红档横幅要用它判档、取日期（0.11.24）。
// cfgErr 是 configErrors() 的输出（0.36.0）：非空时顶栏出一条「适配配置读不了」；workRootEnv 填进「没找到工作根」的提示。
function engineWeekTip(usage: EngineWeekUsage): string {
  const cc = usage["claude-code"], cx = usage.codex;
  const tokens = (n: number | null) => n == null ? "—" : n === 0 ? "0" : formatTokens(n);
  const money = (n: number | null) => n == null ? "—" : `≈$${n.toFixed(2)}`;
  return t("bar.engineWeek", {
    ws: usage.week_start, tz: usage.week_tz || t("bar.tzLocal"),
    ccTokens: tokens(cc.tokens), ccInput: tokens(cc.input_tokens), ccCached: tokens(cc.cached_input_tokens),
    ccWrite: tokens(cc.cache_write_input_tokens), ccOutput: tokens(cc.output_tokens), ccCost: money(cc.cost_usd),
    cxTokens: tokens(cx.tokens), cxInput: tokens(cx.input_tokens), cxCached: tokens(cx.cached_input_tokens),
    cxOutput: tokens(cx.output_tokens), cxCost: money(cx.cost_usd), running: cx.excluded_running_lines,
    missing: cx.missing_lines ? t("bar.engineWeekMissing", { n: cx.missing_lines }) : "",
    unknown: cx.unknown_models.length ? t("bar.engineWeekUnknown", { models: cx.unknown_models.join(", ") }) : "",
  });
}

export type TopMeta = { version?: string; life?: string; env?: EnvLifetime | null; workNoRoot?: boolean;
                        cfgErr?: string[]; workRootEnv?: string; envs?: EnvBoard | null };

/** 本机格的此刻读数（0.58.0）：本周花费取顶栏同源的数，`estimated` 同顶栏金额的斜体（0.59.0起本机格不写CPU：
 *  上面一行就是本机的资源条）。线数不在这里数（0.58.2起）：取本机格的 `live_claude`/`live_codex`，Python侧
 *  （`remote_source.local_live`）按与环境文件同一判据现数，扩展不另写一套。 */
export type EnvLocal = { week_cost_usd: number | null; estimated?: boolean; models?: Record<string, ModelCost> | null };

/** 计费池短名，同 `remote_source.pool_label`：账号池写「账号」；
 * 区名第一段大写（`eu-central-1` → `EU`，老版本快照）；认不出为 null。 */
export function poolShort(pool: string | null | undefined): string | null {
  if (pool === "account") return t("pool.account");
  if (pool?.startsWith("route:")) return t("pool.exit", { id: pool.slice(6) });
  return typeof pool === "string" && pool && pool !== "?" ? pool.split("-", 1)[0].toUpperCase() : null;
}

/** 各池排序：本机池在前，其余按名字。 */
export function poolOrder(pools: Record<string, PoolSum>, mine: string | null | undefined): string[] {
  return Object.keys(pools).sort((a, b) => (a === mine ? -1 : b === mine ? 1 : a < b ? -1 : a > b ? 1 : 0));
}

/** 计费视图无效或报错时使用旧显示。 */
export function billingView(envs: EnvBoard | null | undefined): BillingView | null {
  const b = envs?.week?.billing;
  return b && !b.error && b.pools && typeof b.pools === "object" ? b : null;
}

/** 有效计费视图供顶栏逐池画条（单池也列名，全未知时返回空数组）；旧视图仍在不到两个池时返回null。
 *  计费视图不能回退到旧的?合计，金额与额度只属于各自的池。 */
export function topbarPools(envs: EnvBoard | null | undefined): string[] | null {
  const bill = billingView(envs);
  const pools = bill?.pools ?? envs?.week?.pools;
  if (!pools) return null;
  const named = poolOrder(pools, envs!.week.pool).filter((p) => poolShort(p) != null);
  return bill || named.length >= 2 ? named : null;
}

/** 顶栏分池条的预算上限写法（0.65.0）：整千写k（2000 → 2k，2500 → 2.5k），不足一千写整数。两池并列时一行放不下
 *  「US $866.56/2000」，金额被省略号截掉；紧凑写法让两池在 450px 侧栏里也读得全，精确到分的数在悬停里。 */
export function compactBudget(usd: number): string {
  return usd >= 1000 ? `${parseFloat((usd / 1000).toFixed(1))}k` : usd.toFixed(0);
}

/** 余额跟随各池实际的周上限；未知上限不推算余额。负数明确显示超额。 */
function budgetBalance(cost: number, budget: number | null, lowerBound = false): string {
  if (budget == null) return t("bar.budgetUnknown");
  const balance = budget - cost;
  const key = balance < 0 ? (lowerBound ? "bar.overBudgetMin" : "bar.overBudget")
    : (lowerBound ? "bar.remainingMax" : "bar.remaining");
  return t(key, { amount: Math.abs(balance).toFixed(2) });
}

/** 一个池本周的小计：占比（后端没给就按预算算）、是否含过期快照（那样只是下界）、悬停提示（池内逐台）。
 *  「各环境」末行与顶栏分池条共用，两处的数与提示不会各算各的。 */
function poolSumInfo(envs: EnvBoard, p: string, unknownBudget = false, lowerBound?: boolean): { v: PoolSum; ps: string; pct: number | null; low: boolean; tip: string } {
  const stored = (billingView(envs)?.pools ?? envs.week.pools)![p], ps = poolShort(p) ?? "?";
  const v = unknownBudget ? { ...stored, budget_usd: null, pct: null } : stored;
  const low = lowerBound ?? Object.keys(v.envs || {}).some((e) => { const c = envs.cells.find((x) => x.env === e); return !!c && !c.self && !!c.stale; });
  const pct = v.pct ?? (v.budget_usd ? 100 * v.cost_usd / v.budget_usd : null);
  const lines = Object.entries(v.envs || {}).map(([e, usd]) => {
    const cell = envs.cells.find((c) => c.env === e);
    const who = cell?.self ? t("envs.selfShort") : (e || "?").slice(0, 8);
    const age = cell && !cell.self && cell.stale && cell.ts != null
      ? t("billing.snapshot", { at: fmtStamp(cell.ts), age: Math.max(0, Math.floor((Date.now() / 1000 - cell.ts) / 3600)) }) : "";
    return `  ${who} $${usd.toFixed(2)}${age}`;
  }).join("\n");
  // 出口池名取自路由配置的pool_id，换出口环境（同一账号、额度共用）时不变：悬停写此刻的出口环境，免得把池名当成现在走的那台
  const bill = billingView(envs);
  const exit = p.startsWith("route:") && v.exit_env ? `\n${t("billing.exitEnv")}: ${v.exit_env}` : "";
  const tip = t("envs.psumTip", { p: ps, pool: p, cost: v.cost_usd.toFixed(2), budget: v.budget_usd == null ? "—" : v.budget_usd.toFixed(0),
    pct: pct == null ? "—" : `${Math.round(pct)}%`, balance: budgetBalance(v.cost_usd, v.budget_usd, low), lines }) + exit + (low ? t("envs.lowerTip") : "")
    + (bill?.why?.length ? "\n" + bill.why.join("\n") : "")
    + (unknownBudget ? "\n" + t("bar.budgetHelp") : "");
  return { v, ps, pct, low, tip };
}

function billingNotes(b: BillingView | null): string {
  if (!b) return "";
  const u = b.unattributed;
  const lost = u && u.cost_usd > 0 ? `<span class="billing-note" title="${esc([
    ...(u.why || []), ...Object.entries(u.envs || {}).map(([e, usd]) => `${e || "?"} $${usd.toFixed(2)}`),
  ].join("\n"))}"><span class="bill-long">${esc(t("billing.unattributed"))}</span><span class="bill-short">${esc(t("billing.unattributedShort"))}</span> $${u.cost_usd.toFixed(2)}</span>` : "";
  const r = b.unregistered;
  const reg = r && r.cost_usd > 0 ? `<span class="billing-note" title="${esc([
    ...(r.why || []), ...Object.entries(r.envs || {}).map(([e, usd]) => `${e || "?"} $${usd.toFixed(2)}`),
  ].join("\n"))}">${esc(t("billing.unregisteredIn"))} $${r.cost_usd.toFixed(2)}</span>` : "";
  const missing = b.missing?.length ? `<span class="billing-note" title="${esc(b.missing.map((m) => `${m.env}: ${m.why}${m.ts == null ? "" : " · " + fmtStamp(m.ts)}`).join("\n"))}">${esc(t("billing.unknown"))}</span>` : "";
  return lost + reg + missing;
}

function runTip(c: EnvCell): string {
  const r = c.run;
  return `${t("billing.runsOn")} ${r?.region || t("billing.unknown")} ${c.env || "?"}`
    + `\n${t("billing.onaAccount")}: ${r?.account || t("billing.unregistered")}`
    + `\nRunner: ${r?.runner || t("billing.unregistered")}`
    + (r?.why ? "\n" + Object.values(r.why).join("\n") : "");
}

let rowEnvs: EnvBoard | null | undefined;
export function sessionBillingTip(s: Session): string {
  if (!s.billing_pool && !s.peer && !billingView(rowEnvs)) return "";
  // 对端看板拉来的行（`__remote`）没有 `peer`，运行位置取它来自的环境，计费池同外派占位行写「对端未报」
  const id = s.peer?.env || (s.__remote ? s.__envId : undefined) || rowEnvs?.me || t("envs.selfShort");
  const cell = rowEnvs?.cells.find((c) => c.env === id);
  const run = [cell?.run?.region, id].filter(Boolean).join(" ");
  return `\n${t("billing.runsOn")} ${run} · ${t("billing.billedTo")} ${s.peer || s.__remote ? t("billing.peerUnreported")
    : poolShort(s.billing_pool) || t("billing.unknown")}`;
}

/** 状态点画黄的提前量（秒）：`stop_eta` / `lockdown_at` 落在这之内。同 spawn-session 的 PEER_LEASE_SEC（放置策略
 *  `quick_stop` 按一个租约内会不会停判快停），两处一起改。 */
export const ENV_SOON_SEC = 1800;
/** 对端「剩N天」的分档：按政策到期的剩余天数分档；旧快照缺创建时间时回退锁定时刻，
 *  取到期通知的7天与3天（DESIGN.md 顶栏布局一节）。 */
export const ENV_LIFE_WARN_DAYS = 7, ENV_LIFE_DANGER_DAYS = 3;

/** 只加后端给出的显示计数，不从会话状态推测；缺任何读数就是未知。 */
function dispatchedTotal(lines: RunningLines | null | undefined): number | null {
  if (!lines || ![lines.claude, lines.codex].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  return Math.round(lines.claude!) + Math.round(lines.codex!);
}

function summaryRunning(lines: RunningLines | null | undefined, envs?: EnvBoard | null): number | null {
  const self = envs?.cells.find((c) => c.self);
  return dispatchedTotal(self ? { claude: self.live_claude, codex: self.live_codex } : lines);
}

/** 一格能接几条线（0.59.0）：`caps.MAX_TOTAL`（没有取 MAX_LIVE）；没开 Codex（`codex === false`）时封顶到 Claude 的
 *  上限。老快照没有 `caps` 回 null：线槽只画在跑的格、不写分母。 */
export function envUsable(c: EnvCell): number | null {
  const k = c.caps || {};
  const total = typeof k.MAX_TOTAL === "number" ? k.MAX_TOTAL : typeof k.MAX_LIVE === "number" ? k.MAX_LIVE : null;
  if (total == null) return null;
  return c.codex === false && typeof k.MAX_LIVE === "number" ? Math.min(total, k.MAX_LIVE) : total;
}

/** 状态点：已锁定 > 快照过期（本机取此刻读数时不算） > 半小时内停机或锁定 > 在线。 */
export function envState(c: EnvCell, now: number, live = false): "ok" | "stale" | "soon" | "locked" {
  if (typeof c.lockdown_at === "number" && c.lockdown_at <= now) return "locked";
  if (c.stale && !live) return "stale";
  for (const v of [c.stop_eta, c.lockdown_at]) if (typeof v === "number" && v - now < ENV_SOON_SEC) return "soon";
  return "ok";
}

/** 容器负载视图里一台的名字（0.74.0）：本机写「主容器」，对端写区名加「僚机」（US僚机、EU僚机），区读不到写环境ID前8位；
 *  同区有两台以上对端时区名后接ID前4位区分。完整环境ID在行悬停里。 */
export function envName(c: EnvCell, cells: EnvCell[]): string {
  if (c.self) return t("envs.main");
  // 去掉区名尾部的数字（us01→US）：逐字符扫，不用 /\d+$/（CodeQL：长串数字上多项式回溯）
  const region = (r?: string | null) => {
    if (!r) return "";
    let i = r.length;
    while (i > 0 && r.charCodeAt(i - 1) >= 48 && r.charCodeAt(i - 1) <= 57) i--;
    return r.slice(0, i).toUpperCase();
  };
  const mine = region(c.run?.region);
  if (!mine) return (c.env || "?").slice(0, 8);
  const twins = cells.filter((x) => !x.self && region(x.run?.region) === mine).length;
  return t("envs.wing", { r: mine }) + (twins > 1 ? "·" + (c.env || "?").slice(0, 4) : "");
}

/** 「各环境」一行：没配白名单（envs 为 null / undefined）回空串，
 * 顶栏与以前一样。每行是 状态点 · 名字 · 线槽 · 在跑/可接 · 对端负载（宽面板） · 对端到期 · 本周花费，靠 grid 列对齐，
 * 金额对齐右缘。本机一行在前：给了 `local` 就取看板此刻的读数（花费与顶栏同源、永不算过期），不写CPU（上面一行就是）、
 * 不写到期（右上角就是）；对端取环境文件，过期或还没有快照的一行在线槽处写快照时刻。名字后一列是计费区短名
 * ，金额是这台本周算进池的钱，一分都没进（`by_pool` 为空）的写「—」灰显。各行之后一行写
 * 按池小计（两个池以上才有，本机池在前，小条走 `tier()`）与线槽图例。版式与让位见 DESIGN.md 顶栏布局一节。 */
export function renderEnvRow(envs: EnvBoard | null | undefined, tz?: string, now = Date.now() / 1000, local?: EnvLocal, load?: { wsl?: Wsl | null }): string {
  if (!envs || !envs.cells?.length) return "";
  // 容器负载视图（0.74.0，登记表计费视图下传 `load`）：只讲容器在跑什么，不写计费池与金额；本机一行也写CPU、内存、磁盘
  const compact = !!load;
  const n = (v: number | null | undefined) => v == null ? "—" : String(Math.round(v));
  // 快照写相对时刻（「快照·3天前」）：比日期好扫读，也不和到期日撞；绝对时刻在悬停里
  const ago = (ts: number) => { const d = Math.max(0, now - ts);
    return d < 3600 ? t("envs.agoMin", { n: Math.max(1, Math.floor(d / 60)) })
      : d < 86400 ? t("envs.agoHour", { n: Math.floor(d / 3600) }) : t("envs.agoDay", { n: Math.floor(d / 86400) }); };
  const pct = (v: number | null | undefined) => v == null ? "—" : `${Math.round(v)}%`;
  let slotted = false;
  const meter = (label: string, v: number | null | undefined, stale: boolean) => `<span class="env-mini">`
    + `<span class="bar-label">${label}</span>${stale ? "" : `<span class="env-meter">${v == null ? ""
      : `<span class="meter-fill ${tier(v)}" style="width:${Math.min(100, Math.max(0, v))}%"></span>`}</span>`}`
    + `<span class="env-pct">${pct(v)}</span></span>`;
  const bill = billingView(envs);
  const rows = envs.cells.map((c) => {
    const live = !!(c.self && local);
    const st = envState(c, now, live);
    const stale = st === "stale" || (!live && c.ts == null);
    const who = t(c.self ? "envs.self" : "envs.peer");
    const name = compact ? envName(c, envs.cells) : c.self ? t("envs.selfShort") : (c.env || "?").slice(0, 8);
    const cap = envUsable(c);
    const used = dispatchedTotal({ claude: c.live_claude, codex: c.live_codex });
    const cc = used == null ? 0 : Math.round(c.live_claude!), cx = used == null ? 0 : Math.round(c.live_codex!);
    const k = c.caps || {};
    const capTip = cap == null ? "" : t("envs.cap", { n: String(cap), cc: n(k.MAX_LIVE), cx: n(k.CODEX_MAX_LIVE) });
    const codexTip = c.codex === false ? t("envs.noCodex") : "";
    // 最新快照没写池、计费视图按本周早先写了池的行把钱只记进一个池时，那就是它计费的池，
    // 否则顶栏算进账号池、本行却写「未报 —」，同一笔钱两处说法不一
    const soleKeys = Object.keys(c.by_pool || {});
    const billedPool = c.route?.pool_id || c.pool || (bill && soleKeys.length === 1 ? soleKeys[0] : null);
    const cost = bill && billedPool && c.by_pool ? c.by_pool[billedPool] ?? null : live ? local!.week_cost_usd : c.week_cost_usd;
    const est = live ? !!local!.estimated : c.estimated;
    const pooled = !!envs.week?.pools && Object.keys(envs.week.pools).length > 0;
    const out = !c.self && pooled && !!c.by_pool && Object.keys(c.by_pool).length === 0;
    const ps = poolShort(bill ? billedPool : c.pool);
    const byList = Object.entries(c.by_pool || {}).map(([p, v]) => `${poolShort(p) ?? "?"} $${v.toFixed(2)}`).join(" · ");
    // 没写计费区、钱按本机池算的那台，金额前标出算进了哪个池
    const intoKey = !bill && !c.self && !c.pool && !out ? Object.keys(c.by_pool || {})[0] : undefined;
    const billTip = bill ? `\n${t("billing.billedTo")} ${poolShort(billedPool) || t(c.self ? "billing.unknown" : "billing.unreported")}`
      + `\n${t("billing.exitEnv")}: ${c.route?.peer || t("billing.unregistered")}`
      + `\n${t("billing.exitAccount")}: ${envs.cells.find((x) => x.env === c.route?.peer)?.run?.account || t("billing.unregistered")}`
      + `\n${t("billing.gateway")}: ${t("billing.unregistered")}`
      + (c.unattributed?.cost_usd ? `\n${t("billing.unattributed")} $${c.unattributed.cost_usd.toFixed(2)}` : "")
      + (c.unregistered?.cost_usd ? `\n${t("billing.unregisteredOf")} $${c.unregistered.cost_usd.toFixed(2)}` : "") : "";
    const poolTip = bill ? billTip + (byList ? t("envs.byPool", { list: byList }) : "")
      : (c.self && !c.pool && !c.ts) ? "" : t("envs.poolTip", { pool: c.pool || t("envs.poolNone") })
      + (out ? t("envs.notInPool", { why: t("envs.notInPoolWhy") }) : byList ? t("envs.byPool", { list: byList }) : "")
      + (intoKey ? t("envs.intoTip", { pool: intoKey }) : "");
    // 区那一列：认得出写短名；没写计费区、钱按本机池算的写「→US」；一分没进池的写「未知」
    const poolHtml = bill ? `<span class="env-pool env-bill" title="${esc(poolTip)}">${billedPool?.startsWith("route:")
      ? `<span class="bill-long">${esc(ps!)}</span><span class="bill-short">${esc(t("pool.exitShort"))}</span>`
      : esc(ps || t(c.self ? "billing.unknown" : "billing.unreported"))}</span>`
      : `<span class="env-pool${ps ? "" : " none"}">${esc(ps ? t("envs.pool", { p: ps })
        : intoKey ? t("envs.into", { p: poolShort(intoKey) ?? "?" }) : t("envs.poolUnknown"))}</span>`;
    // 窄面板不画负载，对端CPU或内存到红档时线槽让位给一个短读数（第二轮盲评A4：告警不能跟着负载一起让位），
    // 「在跑/可接」照留；宽面板负载列本来就有，这个读数不显示
    const hot = c.self || stale ? null : ([[t("bar.cpu"), c.cpu_pct], [t("bar.mem"), c.mem_pct]] as [string, number | null | undefined][])
      .filter(([, v]) => typeof v === "number" && tier(v) === "danger")
      .sort((a, b) => (b[1] as number) - (a[1] as number))[0];
    const hotHtml = hot ? `<span class="env-hot">${esc(`${hot[0]}${pct(hot[1])}`)}</span>` : "";
    // 中段：新鲜的画线槽与「在跑/可接」，过期或还没有快照的写快照时刻（占线槽、计数与一列，见样式表）
    const mid = stale
      ? `<span class="env-ts">${esc(c.ts == null ? t("envs.noSnap") : t("envs.at", { at: ago(c.ts) }))}</span>`
      : used == null ? `<span class="env-slots${hot ? " hot" : ""}">${hotHtml}</span><span class="env-cnt">—${cap == null ? "" : "/" + cap}</span>`
      : (() => {
        const slots = Math.max(cap ?? 0, cc + cx);
        const cells = Array.from({ length: slots }, (_, i) => `<i class="${i < cc ? "sl-c" : i < cc + cx ? "sl-x" : "sl-free"}"></i>`);
        // 容器负载视图分开写Claude与Codex的条数，颜色同线槽（0.74.0）：「6/6」全是Claude，「1+1/8」蓝1紫1
        const split = compact ? (cc ? `<b class="n-c">${cc}</b>` : "") + (cc && cx ? "+" : "") + (cx ? `<b class="n-x">${cx}</b>` : "") + (cc + cx ? "" : "0")
          : String(cc + cx);
        return `<span class="env-slots${hot ? " hot" : ""}">${cells.join("")}${hotHtml}</span>`
          + `<span class="env-cnt${cap != null && cc + cx > cap ? " over" : ""}">${split}${cap == null ? "" : "/" + cap}</span>`;
      })();
    // 对端负载（宽面板才显示）：过期的照画末次读数，条换成说明色
    const w = load?.wsl;
    const loadHtml = compact && c.self && w && w.mem_pct !== undefined
      ? meter(t("bar.cpu"), w.cpu_pct, false) + meter(t("bar.mem"), w.mem_pct, false) + (w.disk_pct == null ? "" : meter(t("bar.disk"), w.disk_pct, false).replace('<span class="env-mini">', `<span class="env-mini env-disk t-${tier(w.disk_pct)}">`))
      : c.self || c.ts == null ? "" : meter(t("bar.cpu"), c.cpu_pct, stale) + meter(t("bar.mem"), c.mem_pct, stale);
    const loadSpan = `<span class="env-load">${loadHtml}</span>`;
    // 对端到期：按剩余天数分档；窄面板只留黄、红两档（同右上角那一格的让位）
    let lifeHtml = "", lifeTip = "";
    const expiresAt = c.expires_at ?? c.lockdown_at;
    if (!c.self && typeof expiresAt === "number") {
      const s = expiresAt - now;
      const lv = s <= ENV_LIFE_DANGER_DAYS * 86400 ? "danger" : s <= ENV_LIFE_WARN_DAYS * 86400 ? "warn" : "ok";
      // 宽面板写「到期剩5天」，窄面板只剩一小格，换成「剩5天」/「5d」（样式表按宽度二选一）
      const short = s <= 0 ? t("life.expiredShort") : s >= 86400 ? t("envs.lifeDays", { n: Math.floor(s / 86400) })
        : t("envs.lifeHours", { n: Math.max(1, Math.floor(s / 3600)) });
      lifeHtml = `<span class="lf-${lv} lf-long">${esc(s <= 0 ? t("life.expiredShort") : t("envs.lifeIn", { left: lifeLeft(s) }))}</span>`
        + `<span class="lf-${lv} lf-short">${esc(short)}</span>`;
      lifeTip = (s <= 0 ? t("envs.locked", { d: lifeDay(expiresAt, tz) })
        : t("envs.life", { d: lifeDay(expiresAt, tz), left: lifeLeft(s) }))
        + (c.created_at == null ? t("envs.lifeLegacy") : "");
    }
    const noCx = !c.self && c.codex === false && !stale ? `<span class="env-nocx">${esc(t("envs.claudeOnly"))}</span>` : "";
    const life = `<span class="env-life">${lifeHtml}${noCx}</span>`;
    const costHtml = compact ? "" : `<span class="env-cost${est && cost != null && !out ? " est" : ""}${out ? " out" : ""}">${
      out ? esc(t("envs.uncounted")) : cost == null ? "—" : "$" + cost.toFixed(2)}</span>`;
    // 容器负载视图的悬停不写计费池与金额（钱在账号块），本机那行写此刻的CPU、内存、磁盘
    const tip = live && compact
      ? t("envs.selfLoadTip", { id: c.env || "?", c: n(c.live_claude), x: n(c.live_codex), cap: capTip, codex: codexTip,
          cpu: pct(load?.wsl?.cpu_pct), mem: pct(load?.wsl?.mem_pct), disk: pct(load?.wsl?.disk_pct) })
      : live
      ? t("envs.selfTip", { id: c.env || "?", c: n(c.live_claude), x: n(c.live_codex), cap: capTip, codex: codexTip,
          snap: c.ts == null ? "" : t("envs.selfSnap", { at: fmtStamp(c.ts, tz) }) }) + poolTip
      : c.ts == null ? t("envs.noSnapTip", { who, id: c.env || "?" })
      : t("envs.tip", { who, id: c.env, at: fmtStamp(c.ts, tz), every: String(Math.round(c.every / 60)),
          stale: stale ? t("envs.staleTip") : "", c: n(c.live_claude), x: n(c.live_codex), cap: capTip, codex: codexTip,
          load: c.self ? "" : t("envs.load", { cpu: pct(c.cpu_pct), mem: pct(c.mem_pct) }), life: lifeTip,
          stop: typeof c.stop_eta === "number" && c.stop_eta > now ? t("envs.stop", { at: fmtStamp(c.stop_eta, tz) }) : "",
          est: c.estimated && !compact ? t("envs.est") : "", total: compact ? "" : poolTip });
    const cls = ["env-row", stale ? "stale" : "", c.self ? "self" : ""].filter(Boolean).join(" ");
    if (!stale) slotted = true;
    const countTip = `\n${t("lines.criterion")}${used == null || stale ? "\n" + t("lines.unknown") : ""}`;
    // 按模型拆（0.63.2）：本机取看板此刻的拆分（同金额），对端取它快照里的；对端还没升级时没有这一段
    const modelTip = modelSplitTip(live ? local!.models : c.models, "envs.modelHead");
    const runHtml = bill && !compact ? `<span class="env-name env-run" title="${esc(runTip(c))}"><span class="env-region">${esc(c.run?.region || "")} </span>${esc(name)}</span>`
      : `<span class="env-name">${esc(name)}</span>`;
    const where = compact ? `\n${c.env || "?"}${c.run?.region ? " · " + c.run.region : ""}` : "";
    return `<span class="${cls}" title="${esc(tip + where + countTip + (compact ? "" : modelTip))}"><span class="env-st ${st}"></span>${runHtml}`
      + `${compact ? "" : poolHtml}${mid}${loadSpan}${life}${costHtml}</span>`;
  });
  // 末行：别的池本周的小计（本机池就是顶栏那根条，不重复；本机认不出池时全列）+ 线槽图例；放不下就折行。
  // 顶栏已经把各池都画成条时（`topbarPools`），池小计不再重复，这一行只剩线槽图例。
  const pools = bill?.pools ?? envs.week?.pools ?? {};
  const keys = compact || topbarPools(envs) ? [] : poolOrder(pools, envs.week?.pool).filter((p) => p !== envs.week?.pool);
  const sums = keys.map((p) => {
    const { v, ps, pct: pctV, low, tip } = poolSumInfo(envs, p);
    const bar = pctV == null ? "" : `<span class="env-meter"><span class="meter-fill ${tier(pctV)}" style="width:${Math.min(100, Math.max(0, pctV))}%"></span></span>`;
    return `<span class="env-psum" title="${esc(tip)}"><span class="env-pname">${esc(t("envs.psum", { p: ps }))}</span>${bar}`
      + `<span class="env-pval est">${low ? esc(t("envs.lowerBound")) : ""}$${v.cost_usd.toFixed(2)}${v.budget_usd == null ? ""
        : ` / $${v.budget_usd.toFixed(0)}<span class="bar-per">${esc(t("bar.perWeek"))}</span>`}</span></span>`;
  });
  const legend = slotted ? `<span class="env-legend"><i class="sl-c"></i>${esc(t("envs.legendC"))}<i class="sl-x"></i>${esc(t("envs.legendX"))}</span>` : "";
  const foot = sums.length || legend ? `<span class="env-foot">${sums.join("")}${legend}</span>` : "";
  if (compact) return `<div class="bar envs envs-load"><span class="bar-label" title="${esc(t("envs.loadTip"))}">${t("envs.label")}</span>`
    + `<span class="env-grid env-load-grid">${rows.join("")}${foot}</span></div>`;
  return `<div class="bar envs"><span class="bar-label" title="${esc(t(bill ? "billing.envsTip" : "envs.labelTip", { poolNote: t(topbarPools(envs) ? "envs.poolNoteMulti" : "envs.poolNote") }))}">${t("envs.label")}</span>`
    + `<span class="env-grid${bill ? " billing-envs" : ""}">${bill ? `<span class="env-colhead-dot"></span><span class="env-colhead env-run">${esc(t("billing.runsOn"))}</span><span class="env-colhead env-bill">${esc(t("billing.billedTo"))}</span><span class="env-colhead-rest"></span>` : ""}${rows.join("")}${foot}</span></div>`;
}

/** token条按环境分段（0.59.0）：顶栏金额是本机所在池的合计（同池的对端加进去了）时，条里本机一段、同池对端各一段，
 *  宽度各按自己算进本池的钱占预算，颜色都按合计的分档，对端段压淡一档、段间一道缝（DESIGN.md 颜色一节）。
 *  不是合计、没有 `pools`（旧 Python 副本）或本池里没有对端的钱时回 null，照旧画一整段。别的池的钱不进这根条。 */
export function envSegments(envs: EnvBoard | null | undefined, localCost: number | null | undefined, budget: number):
  { env: string; self: boolean; cost: number; pct: number }[] | null {
  const pool = envs?.week?.pools?.[envs.week.pool ?? "?"];
  if (!envs || !pool || typeof envs.week?.peer_cost_usd !== "number" || !(budget > 0)) return null;
  const segs = envs.cells.filter((c) => c.self || typeof pool.envs?.[c.env] === "number").map((c) => {
    const cost = c.self ? localCost ?? pool.envs?.[c.env] ?? c.week_cost_usd : pool.envs[c.env];
    return { env: c.env, self: c.self, cost: cost ?? 0, pct: 100 * (cost ?? 0) / budget };
  }).filter((x) => x.cost > 0);
  return segs.some((x) => !x.self) ? segs : null;
}

/** 顶栏本周花费的悬停尾段：逐环境列各自的数，`peer_why` 非空时写出来。本机那格用本机 usage 的数（与合计同源）。 */
function envSumTip(envs: EnvBoard, localCost: number | null | undefined): string {
  const why = envs.week?.peer_why ? t("bar.envWhy", { why: envs.week.peer_why }) : "";
  const pools = envs.week?.pools;
  if (pools && Object.keys(pools).length) {
    // 逐池、池内逐台：本机池在前；本机那台写看板此刻的数（与合计同源）
    const mine = envs.week.pool ?? "?";
    const lines = poolOrder(pools, mine).flatMap((p) => {
      const v = pools[p];
      const head = t("bar.envPoolHead", { p: poolShort(p) ?? "?", pool: p, cost: v.cost_usd.toFixed(2),
        budget: v.budget_usd == null ? "—" : v.budget_usd.toFixed(0) });
      return [head, ...Object.entries(v.envs || {}).map(([e, usd]) => {
        const c = envs.cells.find((x) => x.env === e);
        const unknown = !!c && !c.self && !c.pool && p === mine;
        return `  ${e ? e.slice(0, 8) : "?"}${c?.self ? t("bar.envSelf") : ""} $${usd.toFixed(2)}${unknown ? t("bar.envUnknown") : ""}`;
      })];
    });
    return t(topbarPools(envs) ? "bar.envPoolsMulti" : "bar.envPools", { p: poolShort(mine) ?? "?", lines: lines.join("\n"), why });
  }
  const lines = envs.cells.map((c) => {
    const cost = c.self ? localCost ?? c.week_cost_usd : c.week_cost_usd;
    return `  ${c.env ? c.env.slice(0, 8) : "?"}${c.self ? t("bar.envSelf") : ""} ${cost == null ? "—" : "$" + cost.toFixed(2)}`;
  });
  return t("bar.envSum", { lines: lines.join("\n"), why });
}

/** 登记表显示名与计费池ID分离；序号由后端保留停用池的位置。 */
export function registeredPoolName(p: string, v: PoolSum): string {
  if (p !== "account" && v.order == null) return t("cost.unregisteredPool");
  return v.label || (p === "account" ? t("cost.personal") : t("cost.alt", { n: lang() === "zh" ? ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"][v.order || 0] || String(v.order) : String(v.order) }));
}

function costTime(at: number): string {
  const d = new Date(at * 1000);
  const parts = new Intl.DateTimeFormat(lang() === "zh" ? "zh-CN" : "en-US", { timeZone: "Asia/Shanghai", weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const day = parts.find((p) => p.type === "weekday")!.value;
  const hour = parts.find((p) => p.type === "hour")!.value;
  return lang() === "zh" ? `${day}${Number(hour)}时` : `${day} ${hour}:00`;
}

type CostState = { key: string; tone: string; text: string; conclusion: string; balance: string };
function registeredPoolLowerBound(p: string, v: PoolSum, envs: EnvBoard): boolean {
  return !!v.shared || envs.cells.some((c) => c.route?.pool_id === p && c.route.alive === false || c.env === v.exit_env && c.stale)
    || !!v.stale?.length || Object.keys(v.envs || {}).some((e) => envs.cells.some((c) => c.env === e && c.stale));
}

export function registeredPoolState(p: string, v: PoolSum, envs: EnvBoard, now: number): CostState {
  const low = registeredPoolLowerBound(p, v, envs);
  const balance = v.cost_known === false ? t("cost.balanceUnknown") : v.budget_usd == null ? t("bar.budgetUnknown")
    : t(low ? "bar.remainingMax" : "bar.remaining", { amount: Math.max(0, v.budget_usd - v.cost_usd).toFixed(0) });
  const state = (key: string, tone = "muted", text = t(`cost.${key}`), conclusion = text) => ({ key, tone, text, conclusion, balance });
  if (v.status === "paused") return state("paused");
  if (v.status === "retired") return state("retired");
  if (v.until != null && now >= v.until) return state("expired");
  if (v.from != null && now < v.from) return state("pending");
  if (v.cost_known !== false && v.budget_usd != null && v.cost_usd >= v.budget_usd) return state("used", "danger");
  const exit = v.exit_env ? envs.cells.find((c) => c.env === v.exit_env) : undefined;
  const link = envs.cells.find((c) => c.route?.pool_id === p && c.route.alive === false);
  if (p !== "account" && (exit?.stale || link)) {
    const at = exit?.ts ?? v.stale?.find((c) => c.env === v.exit_env)?.ts;
    return state("offline", "warn", at == null ? t("cost.offlineUnknown") : t("cost.offline", { n: Math.max(0, Math.floor((now - at) / 60)) }));
  }
  if (v.registered_only) return state("connecting");
  // 金额未知（周期核不了、对端读数缺）：不显示部分金额，不说「刚开始计费」或「未使用」，也不拿部分花费判用完
  if (v.cost_known === false) return state("costUnknown", "muted", t("cost.balanceUnknown"));
  if (v.budget_usd == null) return state("unknown", "muted", `$${v.cost_usd.toFixed(2)} · ${t("bar.budgetUnknown")}`, t("bar.budgetUnknown"));
  if (v.cost_usd === 0 && v.day_usd === 0) return state("unused");
  if (!v.forecast || v.forecast === "starting" || v.forecast === "insufficient") return state("starting");
  if (v.forecast === "runs_out" && v.exhaust_at != null) return state("runsOut", "warn", t("cost.runsOut", { at: costTime(v.exhaust_at) }));
  return state("enough", "ok", balance, t("cost.enough"));
}

/** 本人账号这一支：后端认得出账号池就用它；本机账号那一支认不出池名时，后端把本机那部分整笔记进未归属
 *  （`remote_source.pool_totals` 的 `place(me, …)`：只有账号那一支会落到「池为空」，出口池的钱带 `route:` 键、不会进来），
 *  这份钱就是本人账号的。0.74.0起显示成本人一个池，额度取本机账单的周上限；对端认不出的仍记「未归属」。只改显示，
 *  后端的归池、余额预测与派线控速读的数都不变。 */
export function ownPool(envs: EnvBoard, b: BillingView): { own: PoolSum | null; local: number; rest: number } {
  const u = b.unattributed;
  const total = u?.cost_usd ?? 0;
  const self = envs.cells.find((c) => c.self)?.env ?? envs.me;
  const local = Math.max(0, Math.min(total, (self && u?.envs?.[self]) || 0));
  const acct = b.pools?.account && !b.pools.account.registered_only ? b.pools.account : null;
  if (!(local > 0)) return { own: acct, local: 0, rest: total };
  const base: PoolSum = acct ?? { cost_usd: 0, budget_usd: envs.week.budget_source === "fallback" ? null : envs.week.budget_usd ?? null,
    pct: null, envs: {}, order: 0, scope: "account", status: "active", cost_known: true, label: b.pools?.account?.label };
  const cost = base.cost_usd + local;
  const budget = base.budget_usd ?? null;
  // 合进来的那份没有后端的速率与预测：用完照判（registeredPoolState先看金额），没用完沿用后端对账号池的预测，没有就不写
  return { own: { ...base, cost_usd: cost, envs: { ...base.envs, [self]: (base.envs?.[self] ?? 0) + local },
    pct: budget ? Math.round(1000 * cost / budget) / 10 : null, registered_only: false, forecast: acct ? base.forecast : undefined },
    local, rest: Math.max(0, total - local) };
}

/** 金额取整、千分位：顶栏读数只到美元，精确到分的数在悬停里。 */
function usd0(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-US");
}

/** 第一行那条风险的短写：用完、失联、要在重置前用完、读数不全；其余状态不上第一行。 */
function costRiskText(name: string, s: CostState, v: PoolSum): string {
  if (s.key === "runsOut" && v.exhaust_at != null) return t("cost.h.runsOut", { name, at: costTime(v.exhaust_at) });
  if (s.key === "used") return t("cost.h.used", { name });
  if (s.key === "offline") return t("cost.h.state", { name, state: lang() === "en" ? s.text.charAt(0).toLowerCase() + s.text.slice(1) : s.text });
  if (s.key === "costUnknown") return t("cost.h.incomplete", { name });
  return "";
}

/** 登记表计费视图（0.74.0重做）：只回答「每个账号这周花了多少」。第一行本周合计 · 重置时刻 · 最要紧的一条风险；
 *  下面每个付钱的账号一个环形小签，只写账号名与「花费/额度」，环的颜色走状态（用完红、快用完与失联黄）。
 *  余额、今日、预测、出口环境进每个小签的悬停；账号块不写容器与会话（谁在用、近1小时会话数都不写），容器负载在「各环境」块。
 *  合计只是花费相加：各池额度互不相通，不写合计额度、不画合计条。状态与动作表见 DESIGN.md §计费视图。 */
export function renderRegisteredBilling(envs: EnvBoard, meta = ""): string {
  const b = envs.week.billing!;
  if (b.registry_error) return `<section class="cost-b cost-error" role="status"><span>${esc(t("cost.configError"))}${lang() === "zh" ? "：" : ": "}${esc(b.registry_error)}</span>${meta}</section>`;
  const now = b.at ?? Date.now() / 1000, week = b.week_start ?? now;
  const { own, local, rest } = ownPool(envs, b);
  const self = envs.cells.find((c) => c.self)?.env ?? envs.me;
  const pools: [string, PoolSum][] = Object.entries(b.pools || {}).filter(([p]) => p !== "account" || !own);
  if (own) pools.push(["account", own]);
  const items = pools.sort(([, a], [, c]) => (a.order ?? 999) - (c.order ?? 999))
    .filter(([, v]) => !(v.status === "retired" && (v.retired_at ?? v.until) != null && (v.retired_at ?? v.until)! < week))
    .map(([p, v]) => ({ p, v, name: registeredPoolName(p, v), s: registeredPoolState(p, v, envs, now), low: registeredPoolLowerBound(p, v, envs) }));
  const nl = "\n";
  const sum = items.reduce((a, x) => a + (x.v.cost_known === false ? 0 : x.v.cost_usd), 0) + rest;
  const partial = items.some((x) => x.v.cost_known === false || x.low) || !!b.missing?.length;
  // 最要紧的一条：失联 > 要在重置前用完（最早的在前） > 已用完 > 读数不全
  const rank = ["offline", "runsOut", "used", "costUnknown"];
  const risk = items.filter((x) => rank.includes(x.s.key))
    .sort((a, c) => rank.indexOf(a.s.key) - rank.indexOf(c.s.key) || (a.v.exhaust_at ?? 0) - (c.v.exhaust_at ?? 0))[0];
  const riskText = risk ? costRiskText(risk.name, risk.s, risk.v) : "";
  const runway = b.runway?.basis === "rate" && b.runway.exhaust_at != null
    ? t(b.runway.exhaust_at < week + 7 * 86400 ? "cost.runway" : "cost.runwayEnough", { at: costTime(b.runway.exhaust_at) }) : "";
  const headTip = [t("cost.totalTip", { amount: `${partial ? "≥" : ""}$${sum.toFixed(2)}` }),
    ...items.map((x) => `  ${x.name} ${x.v.cost_known === false ? "—" : "$" + x.v.cost_usd.toFixed(2)}`),
    ...(rest > 0 ? [`  ${t("billing.unattributed")} $${rest.toFixed(2)}`] : []),
    runway, t("cost.reset"), partial ? t("cost.partialTip") : ""].filter(Boolean).join(nl);
  const head = `<div class="cost-head"><span class="cost-line" title="${esc(headTip)}" role="status">`
    + `<b class="cost-total">${esc(t("cost.total", { amount: (partial ? "≥" : "") + usd0(sum) }))}</b>`
    + `<span class="cost-reset">${esc(" · " + t("cost.resetShort"))}</span>`
    + (riskText ? `<span class="cost-risk ${risk!.s.tone}">${esc(" · " + riskText)}</span>` : "")
    + `</span>${meta}</div>`;
  const chips = items.map((x) => {
    const v = x.v;
    const amount = v.cost_known === false ? "—" : (x.low ? "≥" : "") + usd0(v.cost_usd);
    const cap = v.budget_usd == null ? "?" : compactBudget(v.budget_usd);
    const pct = v.cost_known === false ? null : v.pct ?? (v.budget_usd ? 100 * v.cost_usd / v.budget_usd : null);
    const tip = [x.name + (x.p === "account" ? "" : ` · ${x.p}`),
      v.cost_known === false ? x.s.balance
        : `$${v.cost_usd.toFixed(2)} / ${v.budget_usd == null ? "—" : "$" + v.budget_usd.toFixed(0)}${pct == null ? "" : ` (${Math.round(pct)}%)`} · ${x.s.balance}`,
      x.s.conclusion !== x.s.balance ? x.s.conclusion : "",
      v.day_usd == null ? "" : t("cost.today", { n: v.day_usd.toFixed(2) }),
      v.exit_env ? `${t("billing.exitEnv")}: ${v.exit_env}` : "",
      x.p === "account" && local > 0 ? t("cost.ownLocalTip", { n: local.toFixed(2) }) : "",
      x.p === "account" && b.unregistered?.cost_usd ? `${t("billing.unregisteredIn")} $${b.unregistered.cost_usd.toFixed(2)}` : "",
      x.s.key === "offline" ? t("cost.asOfOffline") : "", ...(v.cost_known === false ? b.why || [] : [])].filter(Boolean).join(nl);
    const ring = `<span class="cost-ring" aria-hidden="true" style="--p:${Math.max(0, Math.min(100, pct ?? 0)).toFixed(1)}%"></span>`;
    return `<span class="cost-chip ${x.s.tone}${v.registered_only ? " connecting" : ""}" role="img" title="${esc(tip)}" aria-label="${esc(`${x.name} ${amount} / ${cap}`)}">`
      + `${ring}<b>${esc(x.name)}</b><span class="cost-amt">${esc(amount)}<span class="cost-cap">/${esc(cap)}</span></span></span>`;
  });
  if (rest > 0) {
    const u = b.unattributed!;
    const tip = [t("billing.unattributed"), ...(u.why || []),
      ...Object.entries(u.envs || {}).filter(([e]) => !(local > 0 && e === self)).map(([e, usd]) => `${e || "?"} $${usd.toFixed(2)}`)].join(nl);
    chips.push(`<span class="cost-chip muted cost-unattr" role="img" title="${esc(tip)}" aria-label="${esc(`${t("billing.unattributed")} ${usd0(rest)}`)}">`
      + `<b>${esc(t("billing.unattributed"))}</b><span class="cost-amt">${esc(usd0(rest))}</span></span>`);
  }
  if (b.missing?.length) {
    chips.push(`<span class="cost-chip muted cost-unattr" role="img" title="${esc(b.missing.map((m) => `${m.env}: ${m.why}${m.ts == null ? "" : " · " + fmtStamp(m.ts)}`).join(nl))}">`
      + `<b>${esc(t("billing.unknown"))}</b><span class="cost-amt">${esc(t("cost.missingEnvs", { n: b.missing.length }))}</span></span>`);
  }
  return `<section class="cost-b">${head}<div class="cost-chips">${chips.join("")}</div></section>`;
}

/** 右上角那一格：Ona环境到期 + 版本号（0.11.18起挂在顶栏第一行右端，0.74.0起登记表计费视图挂在账号块第一行右端）。 */
function topMeta(meta?: TopMeta): string {
  const items = [
    meta?.life ? `<span class="life-exp">${meta.life}</span>` : "",
    meta?.version ? `<span class="version" title="${esc(t("version.tip", { v: meta.version }))}">v${esc(meta.version)}</span>` : "",
  ].filter(Boolean);
  return items.length ? `<span class="bars-meta">${items.join("")}</span>` : "";
}

export function renderTopBar(usage: Usage | null, wsl: Wsl | null, wiring?: PermWiring | null, meta?: TopMeta, engineUsage?: EngineWeekUsage): string {
  const blocks: string[] = [];
  // 各环境合计：`week_pace` 把对端加进去了（有 `peer_cost_usd`）时，主数值与条换成合计；
  // 单行 `cost_usd` 照旧不跨机。没配白名单时 envs 为 null，这里什么都不动。
  const envs = meta?.envs || null;
  const registryBilling = envs?.week.billing;
  const registryMode = !!registryBilling && (registryBilling.registry_error != null || !registryBilling.error && !!registryBilling.runway);
  const localWeekCost = usage?.week_cost_usd;
  const wk = envs?.week;
  if (usage && wk && typeof wk.peer_cost_usd === "number" && typeof wk.week_cost_usd === "number") {
    usage = { ...usage, week_cost_usd: wk.week_cost_usd, week_pct: wk.week_pct ?? usage.week_pct };
  }
  // —— 接线告警排在最前：它说的是「底下这些绿色你不能全信」，排在预算/CPU 后面就白搭 ——
  //
  // 只在 wiring 真有内容时才判（`wireBanners` 对 null/undefined 回空数组）。旧 Python
  // 副本不给这块 → 什么都不显示：「接线好」与「后端老到不会回答」必须分开，对后者报警是纯噪音。
  {
    // 分母是**当前在判的**项目数（`active.total` = 有 RUN/STALLED 或活会话的那些）——
    // 「2 个在用的里 1 个没接线」才有参照。旧 Python 副本没有 active 时回落全量口径。
    // folders 要 `|| []` 兜底：stub 环境里 workspaceFolders 可能没有，炸了会连带
    // 所有调 renderTopBar 的用例一起红。
    const folders = (vscode.workspace.workspaceFolders || [])
      .filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
    for (const b of wireBanners(wiring, { folders, globalHookAlive: globalHookAlive() })) {
      const tip = t(b.kind === "unwired" ? "wire.unwiredTip" : "wire.silentTip",
        { list: b.projects.map((p) => `  · ${p}`).join("\n") });
      blocks.push(`<div class="bar bar-warn" title="${esc(tip)}">
        <span class="codicon codicon-plug" aria-hidden="true"></span>
        <span class="bar-val">${t(b.kind === "unwired" ? "wire.unwired" : "wire.silent")}</span>
        <span class="bar-dim">${t("wire.scope", { n: String(b.n), m: String(b.total) })}</span>
        <button class="wire-fix" data-act="fix-perm-hook">${t(b.fixable ? "wire.fix" : "wire.why")}</button>
      </div>`);
    }
  }
  // 环境快到期的横幅（0.11.24）：只在红档出现，排在接线告警之后、读数行之前，任何宽度都占一整行。
  {
    const lb = renderLifeBanner(meta?.env, envTz());
    if (lb) blocks.push(lb);
  }
  // 适配配置读不了（0.36.0）：结构照接线告警，短读数进不收缩的 .bar-val、后半句进可截断的 .bar-dim，
  // 原文（带路径）在悬停里，输出面板另记一份（noteAdapterState）。扩展与 Python 各报一份，去重后只出这一条。
  if (meta?.cfgErr?.length) {
    const tip = t("cfg.brokenTip", { e: meta.cfgErr.join("\n"), ch: t("remote.channel") });
    blocks.push(`<div class="bar bar-warn cfg-broken" title="${esc(tip)}">
        <span class="codicon codicon-warning" aria-hidden="true"></span>
        <span class="bar-val">${esc(t("cfg.broken"))}</span>
        <span class="bar-dim">${esc(t("cfg.brokenDim"))}</span>
      </div>`);
  }
  // 没找到工作根（0.12.0）：归属标记全没了的原因，和「找到了、没有归属」分开报。判据见 workRootMissing。
  if (meta?.workNoRoot) {
    const env = "$" + (meta.workRootEnv || ADAPTER_DEFAULTS.workRootEnv);
    blocks.push(`<div class="bar bar-note" title="${esc(t("work.noRootTip", { env }))}">
        <span class="codicon codicon-info" aria-hidden="true"></span>
        <span class="bar-dim">${esc(t("work.noRoot"))}</span>
      </div>`);
  }
  // 预算行与资源行先收进 rows，最后包成一个 .bars（0.11.12）：窄面板里它还是上下两行，
  // 宽面板（>560px，底栏）由 CSS 把两行拍平成一行、token 在最左、四根条一样长。接线告警和
  // 远端状态条不进 .bars，任何宽度都各占一整行。
  const rows: string[] = [];
  let barsMulti = false;   // 顶栏画了两根池条：包装类多一个 bars-multi，一行布局里右上角让位更早（见样式表）
  // 登记表计费视图（0.74.0）：账号预算池一块，右上角的到期与版本号挂在它第一行的右端
  if (registryMode) rows.push(renderRegisteredBilling(envs!, topMeta(meta)));
  if (!registryMode && usage && usage.week_cost_usd != null) {
    // 没有预算：没有账单插件、也没设 cutletBro.budgetUsd 时 budget_usd / week_pct 为 null。
    // 只显示花费（估算照旧斜体），不画条、不写分母与占比，悬停里那一行也只写花费。0.35.0 之前这时整行不画。
    const fallback = usage.budget_source === "fallback";
    const budget = fallback ? null : usage.budget_usd;
    const pct = usage.week_pct || 0;
    const cost = usage.week_cost_usd.toFixed(2);
    const poolContributions = envs?.week.pools?.[envs.week.pool || "?"]?.envs;
    const lowerBound = !!envs?.cells.some((c) => !c.self && c.stale && (poolContributions
      ? (poolContributions[c.env] ?? 0) > 0
      : (wk?.peer_cost_usd ?? 0) > 0 && (!wk?.pool || !c.pool || wk.pool === c.pool)));
    const weekLine = budget != null
      ? t("bar.weekLine", { cost, budget: budget.toFixed(0), pct: String(pct), balance: budgetBalance(usage.week_cost_usd, budget, lowerBound) })
      : t("bar.weekLineNoBudget", { cost }) + "\n" + t("bar.budgetHelp");
    // 本人账号的周上限由账单返回；本机与Ona的Claude Code共用，不预设档位。
    // 按工具拆（悬停提示里是本周的、常显小字里是今日的）：local-claude=Local（本机）/ ona-claude / ona-codex=Ona 云容器，
    // 其它工具原名兜底。
    //
    // ⚠️ 三个键都要显式列出来。`ona-claude` 原先显示成裸「Ona」，而同一行紧挨着的
    // `ona-codex` 因为没进这张表、走了「原名兜底」显示成小写原始键 —— 于是同一行里
    // 一个叫「Ona」、一个叫「ona-codex」，读起来像两个不同的东西，其实都是 Ona 容器，
    // 只是跑的模型不同（Claude / Codex）。改成 Ona-Claude / Ona-codex，让「同属 Ona、
    // 按模型分」这层结构在一行小字里自己说清楚。
    // 大小写有意不对称：Claude 是产品名故大写，codex 沿用账单里的原始拼写。
    // 0.11.12 按 owner 指定的写法改成 Local / ONA-Claude / ONA-codex（提示里的拆分行同时标明「本周」：
    // 常显小字括号里是今日拆分，两处都只写「拆分」的话，紧挨着「今日」的那行读起来像今日的数）。拆分上了常显的小字之后，
    // 「本机」两个字说不清钱是从哪条线走的，Local 就是账单里那条线自己的名字。
    const toolLabels: Record<string, string> = {
      "local-claude": "Local", "ona-claude": "ONA-Claude", "ona-codex": "ONA-codex",
    };
    const splitOf = (byTool: Record<string, number> | undefined) => Object.entries(byTool || {})
      .filter(([, v]) => v != null && v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${toolLabels[k] || k} $${v.toFixed(2)}`);
    const splitParts = splitOf(usage.week_by_tool);
    // 估算态（没有 外部账单插件，纯 Ona 容器）：金额【必须看得出是估算】—— 0.11.18 起只靠斜体
    // （DESIGN.md：斜体 = 不是实测值），原来金额后的「估算」小标签 owner 嫌多余、去掉了；
    // tooltip 里把口径全摊开——K 多少、哪天测的、价格表哪天的。硬编码价格表必然过期，区别只在于
    // 有没有人能发现；把日期挂在悬停提示里，一眼就能查这个数有多可信。
    const est = !!usage.estimated;
    // 悬停的尾段：逐环境合计与引擎用量。估算态把它放在口径旋钮那段帮助文字之前（0.63.2）：原生提示约2048字截断，
    // 英文版加上按模型拆之后会超，超了只截掉末尾的帮助文字（设置说明与README里都有），数据不丢。
    const tail = (envs ? envSumTip(envs, localWeekCost) : "") + (engineUsage ? "\n\n" + engineWeekTip(engineUsage) : "");
    const estTip = est
      ? t("bar.estTip", {
          // 0.11.24 起数值不再带「= X%」，百分比只在这里和 bar.realTip 里（两态都要有）。
          weekLine,
          // 没有账单插件时 K=1.0、没有标定日期（cost_k_measured 为 null，0.36.0）：不写「由撞墙点反推」
          k: String(usage.cost_k ?? "?"),
          kNote: usage.cost_k_measured ? t("bar.kMeasured", { km: usage.cost_k_measured }) : t("bar.kUncal"),
          pt: String(usage.price_table_updated ?? "?"),
          // 乘式的 $X 是网关口径（0.31.0 起不计 1 小时缓存写入），这样 $X × K 才等于本周读数。
          // 老快照没有 est_cw1h_usd 时按 0 扣，退回完整目录价。
          list: ((usage.est_list_usd ?? 0) - (usage.est_cw1h_usd ?? 0)).toFixed(2),
          // 整行占位，同下面的 poolLine：为 0 或老快照缺字段时不留空行。
          hourCacheLine: (usage.est_cw1h_usd ?? 0) > 0
            ? t("bar.hourCacheLine", { cw1h: (usage.est_cw1h_usd ?? 0).toFixed(2) })
            : "",
          // ⚠️ 用 `||` 不是 `??`：Python 侧 `week_window()` 回落时交出的是**空串哨兵**
          // （「按本机时区算的，没有 IANA 名可给」），`??` 只挡 null/undefined，空串会原样
          // 渲染成「（时区 ）」。空串走 bar.tzLocal，别写成 "?"——那是「不知道」，
          // 而这里是「知道，就是本机」。回落态曾经交出 time.tzname[0]（EST 之类），
          // 那个名字在全量 tzdata 里是固定偏移无 DST 的区，夏令时会偏一小时（N-4）。
          ws: String(usage.week_start ?? "?"), tz: String(usage.week_tz || t("bar.tzLocal")),
          // ⚠️ 【整行占位符，不能靠「传 undefined 让行消失」】`t()` 对**没传**的 key 原样留下
          // `{pool}`，对 `undefined` 渲染成字面量 "undefined" —— 两种都难看。换行符放在
          // `bar.poolLine` 的**值**里，空值时才不会剩一行空行。
          poolLine: usage.pool && usage.pool_since_fmt
            ? t("bar.poolLine", { pool: usage.pool, since: usage.pool_since_fmt })
            : "",
          // 0.11.6 起预算行后面那段小字（本周 token 量）和下面的拆分行都不再常显，挪进这里。
          // 拆分同 poolLine：整行占位，换行符在 bar.splitLine 的值里，没有拆分时不留空行。
          tok: formatTokens(usage.est_tokens),
          splitLine: splitParts.length ? t("bar.splitLine", { split: splitParts.join(" · ") }) : "",
          // 本机按模型拆（0.63.2）：加起来是合计前的本机读数，与上面「网关口径的目录价 × K」同口径
          modelLines: modelSplitTip(usage.est_cost_by_model, "bar.modelHead"),
          tail,
          // 「为什么是估算」要说实话：有账单来源但取数失败 / 账单里查无这条线的机器上，
          // 写死「没有账单来源」会把人往错方向带（同 week_tz 打错时照抄错名字的那类
          // 毛病）。查表不写 if 链——Python 侧再加原因时，漏改这里只会退化成默认文案。
          why: estWhy(usage),
        })
      : "";
    // 真账单态也要有 tooltip：原先只有估算态挂了 title，有账单来源的人悬浮上去
    // 什么都没有——而「这数字是哪来的、什么时候取的、会不会滞后」恰恰是他们要问的。
    const realTip = est ? "" : t("bar.realTip", {
      weekLine,
      req: usage.week_requests == null ? "—" : String(usage.week_requests),
      today: (usage.today_usd ?? 0).toFixed(2),
      split: splitParts.length ? splitParts.join(" · ") : t("bar.noSplit"),
      stale: usage.stale ? t("bar.staleTip") : "",
    });
    const tip = est ? estTip : realTip + tail;
    const perWeek = envs && poolShort(envs.week?.pool) ? `<span class="bar-per">${esc(t("bar.perWeek"))}</span>` : "";
    const val = budget != null ? `$${cost} / $${budget.toFixed(0)}${perWeek}`
      : `$${cost} <span class="bar-per">${esc(t("bar.budgetUnknown"))}</span>`;
    const valCell = `<span class="bar-val${est ? " est" : ""}" title="${esc(tip)}">${val}</span>`;
    // 0.11.24 起数值不再带「= X%」（owner 定的）：比例由条的长度和颜色表示，悬停提示里那句「= X%」照旧。
    // 0.11.6 起预算行只留「标签 + 条 + 数值」：后面那段小字（估算态的本周 token 量 / 真账单的
    // 请求数与今日花费）和底下按工具拆的子行都挪进数值的悬停提示 —— 真账单的 bar.realTip 本来就有
    // 请求数、今日、拆分三项，估算态在 bar.estTip 里补了 {tok} 与 {splitLine}。顶栏因此从 4–5 行
    // 压成两行（官方侧边栏顶上没有资源条，这块越薄，下面的会话列表越长）。
    // 顺带消掉一个老毛病：week_requests 为 null 时小字原样拼出「null req」。
    //
    // 0.11.12 把「今日」和今日的按工具拆分加回常显（owner 要的写法）：
    //   token ▬▬▬ $123.67 / $2000 · today $123.67 (Local $100.00 · ONA-Claude $23.67)（0.11.24 起不带「= 6.2%」）
    // 请求数不回来（悬停提示里有）。括号里是**今日**的拆分（today_by_tool），不是本周的 ——
    // 本周拆分放在这里，括号里的数加起来就对不上紧挨着的今日金额。旧 Python 副本没有
    // today_by_tool 时只写今日金额、不带括号；估算态没有今日数（today_usd 为 null），整段不出。
    // 它是 .bar-dim：只吃数值剩下的宽度、不够就截，窄面板里先截它，主数值不受影响（见 .bar-dim 那条）。
    const todayParts = splitOf(usage.today_by_tool);
    const dimCell = usage.today_usd == null ? ""
      : `<span class="bar-dim" title="${esc(tip)}">· ${t("bar.today")} $${usage.today_usd.toFixed(2)}${
          todayParts.length ? ` (${todayParts.join(" · ")})` : ""}</span>`;
    // 没有预算时标签换成「本周花费」（同终端看板），没有条：条的长度说的是占比，没有分母就没有它。
    // 各环境合计时条按环境分段（0.59.0）：本机在前，累计封顶100%，每段悬停写环境与金额
    const segs = budget != null ? envSegments(envs, localWeekCost, budget) : null;
    let acc = 0;
    const fill = segs
      ? segs.map((g) => {
        const w = Math.max(0, Math.min(100 - acc, g.pct));
        acc += w;
        return `<span class="meter-fill ${tier(pct)}${g.self ? "" : " seg-peer"}" style="width:${w.toFixed(2)}%" title="${
          esc(`${g.self ? t("envs.selfShort") : g.env.slice(0, 8)} $${g.cost.toFixed(2)}`)}"></span>`;
      }).join("")
      : `<span class="meter-fill ${tier(pct)}" style="width:${Math.min(100, pct)}%"></span>`;
    // 配了白名单、认得出本机池时，标签写池：条与金额是这个池的合计，别的池在「各环境」末行
    const myPool = envs ? poolShort(envs.week?.pool) : null;
    const budgetLabel = myPool
      ? `<span class="bar-label" title="${esc(t("bar.poolLabelTip", { p: myPool, pool: envs!.week.pool! }))}">${esc(t("bar.poolLabel", { p: myPool }))}</span>`
      : `<span class="bar-label">${t("bar.budget")}</span>`;
    // 认得出两个以上计费池时（0.65.0）：预算条的位置按池各画一根短条，本机池在前，文字形如「US $x/2k · EU $y/2k」。
    // 每池每周各有自己的额度、互不相通：**不画合计条，任何文案都不把各池写成一份额度**；悬停里逐池列出，
    // 没有计费视图时保留0.65.0的兼容提示；有效billing从不计算或显示跨池金额。
    let multiRow = "";
    const bill = billingView(envs);
    const multi = bill || budget != null ? topbarPools(envs) : null;
    if (multi) {
      const mine = envs!.week.pool;
      const infos = multi.map((p) => ({ p, ...poolSumInfo(envs!, p, fallback && !p.startsWith("route:")) }));
      const bars = infos.map((x) => {
        const meter = x.pct == null ? ""
          : `<span class="meter"><span class="meter-fill ${tier(x.pct)}" style="width:${Math.min(100, Math.max(0, x.pct)).toFixed(2)}%"></span></span>`;
        const txt = `${x.ps} ${x.low ? t("envs.lowerBound") : ""}$${Math.round(x.v.cost_usd)}${x.v.budget_usd == null ? " " + t("bar.budgetUnknown") : "/" + compactBudget(x.v.budget_usd)}`;
        const text = bill && x.p.startsWith("route:")
          ? `<span class="bill-long">${esc(x.ps)}</span><span class="bill-short">${esc(t("pool.exitShort"))}</span> ${esc(txt.slice(x.ps.length + 1))}` : esc(txt);
        return `<span class="pool-bar"${bill ? ` title="${esc(x.tip)}"` : ""}>${meter}<span class="bar-val${est || x.p !== mine ? " est" : ""}">${text}</span></span>`;
      });
      const heads = infos.map((x) => t("bar.envPoolHead", { p: x.ps, pool: x.p, cost: x.v.cost_usd.toFixed(2),
        budget: x.v.budget_usd == null ? "—" : x.v.budget_usd.toFixed(0) }));
      const poolsTip = bill ? t("bar.poolsLabelTip")
        : `${heads.join("\n")}\n${t("bar.poolsSum", { cost: infos.reduce((a, x) => a + x.v.cost_usd, 0).toFixed(2) })}\n\n${tip}`;
      multiRow = `<div class="bar">
      <span class="bar-label" title="${esc(t("bar.poolsLabelTip"))}">${t("bar.budget")}</span>
      <span class="pool-bars${fallback ? " budget-unknown" : ""}" title="${esc(poolsTip)}">${bars.join('<span class="bar-sep">·</span>')}</span>
      ${billingNotes(bill)}${bill ? dimCell.replace(esc(tip), esc(poolsTip)) : dimCell}
    </div>`;
    }
    if (multiRow) { rows.push(multiRow); barsMulti = true; }
    else rows.push(budget != null
      ? `<div class="bar">
      ${budgetLabel}
      <span class="meter${segs ? " segs" : ""}">${fill}</span>
      ${valCell}${dimCell}
    </div>`
      : `<div class="bar no-budget">
      <span class="bar-label">${t("bar.spend")}</span>
      ${valCell}${dimCell}
    </div>`);
  }
  if (usage?.week_cost_usd == null && engineUsage &&
      (engineUsage.codex.lines || engineUsage.codex.excluded_running_lines || engineUsage.codex.missing_lines)) {
    // 没有Claude账单或估算时也能查看Codex；不虚构一个0美元的预算读数。
    rows.push(`<div class="bar no-budget"><span class="bar-val" title="${esc(engineWeekTip(engineUsage))}">${t("bar.engineWeekLabel")}</span></div>`);
  }
  // 后端拿不到整体资源时给的是 `{}` 不是 null（`wsl_stats()` 的约定），只判真值会画出「ram undefined%」
  // （0.38 的 macOS 实测），所以以 mem_pct 在不在为准。
  if (!registryMode && wsl && wsl.mem_pct !== undefined) {
    // cpu / ram / disk 合成一行（0.11.6），每项「标签 + 小条 + 百分比」。百分比一直显示 ——
    // 只看条的长度读不出准确值，只靠颜色区分正常和告警也不行；「已用 · 可用」挪进这一项的提示。
    // 口径不变：CPU 全机 %（同任务管理器 / 每会话口径），RAM 与磁盘都是动态分母（已用 / 天花板）。
    const mini = (label: string, pct: number, val: string, tip: string) =>
      `<span class="mini"${tip ? ` title="${esc(tip)}"` : ""}>`
      + `<span class="bar-label">${label}</span>`
      + `<span class="meter"><span class="meter-fill ${tier(pct)}" style="width:${Math.min(100, pct)}%"></span></span>`
      + `<span class="bar-val">${val}</span></span>`;
    const cpu = wsl.cpu_pct ?? 0;
    const items = [
      mini(t("bar.cpu"), cpu, `${cpu.toFixed(0)}%`, ""),
      mini(t("bar.mem"), wsl.mem_pct, `${wsl.mem_pct}%`,
        `${t("bar.used")} ${wsl.mem_used_gb}G · ${t("bar.avail")} ${wsl.mem_avail_gb}G`),
    ];
    if (wsl.disk_pct !== undefined) {
      const dfree = (wsl.disk_ceil_gb ?? 0) - (wsl.disk_used_gb ?? 0);
      items.push(mini(t("bar.disk"), wsl.disk_pct, `${wsl.disk_pct}%`,
        `${t("bar.used")} ${(wsl.disk_used_gb ?? 0).toFixed(0)}G · ${t("bar.avail")} ${dfree.toFixed(0)}G`));
    }
    rows.push(`<div class="bar res">${items.join("")}</div>`);
  }
  // 右上角：Ona 到期日 + 版本号，挂在第一行（通常是预算行）的最右端（0.11.18 从摘要行挪上来）。
  // 挂第一行：资源行的三根条要铺满整宽，再塞东西窄面板里条就没了；预算行的条封顶 120px，右边本来就空着。
  // 没有预算行（usage 为 null 或没配预算）才退而挂资源行，条会短一截；两行都没有就自成一行。
  // 宽面板拍成一行时由 CSS 的 order 排到整行最右；宽度不够时逐项藏，见样式表「右上角那一格的让位」。
  // 摘要行只留会话计数和按钮。
  const metaHtml = registryMode ? "" : topMeta(meta);
  if (metaHtml) {
    if (rows.length) rows[0] = rows[0].replace(/<\/div>$/, `${metaHtml}</div>`);
    else rows.push(`<div class="bar">${metaHtml}</div>`);
  }
  if (rows.length) blocks.push(`<div class="bars${barsMulti ? " bars-multi" : ""}${registryMode ? " bars-registry" : ""}${billingView(envs) ? " bars-billing" : ""}">${rows.join("")}</div>`);
  // 登记表计费视图下「各环境」块只讲容器负载（0.74.0）：每台一行线槽、在跑条数、CPU与内存，不写计费池与金额（钱在上面的账号块）
  const er = renderEnvRow(envs, envTz(), Date.now() / 1000, envs ? { week_cost_usd: localWeekCost ?? null,
    estimated: !!usage?.estimated, models: usage?.est_cost_by_model } : undefined, registryMode ? { wsl } : undefined);
  if (er) blocks.push(er);
  // 远端多环境的状态条。**方案 M1③ / M5① / M8 三处都要求「顶栏出标记」，原来一处都没做**
  // —— 只往输出通道记了日志，而那正是要防的那个形状：「不报错、只显示空」。
  // 契约版本对不上时远端行会当场从表上消失，界面上不给任何说明，用户只会以为那边没事了。
  const rb = remoteBanner();
  if (rb) blocks.unshift(rb);
  return blocks.length ? `<div class="topbar">${blocks.join("")}</div>` : "";
}

/** 远端源的状态条。没有任何远端源、或功能没开 ⇒ 空串（对不用这功能的人零噪音）。 */
function remoteBanner(): string {
  if (!remoteEnabled()) return "";
  // ⚠️ **「一个源都没发现」这一档必须出东西，不能跟着一起吞掉。**
  // 它恰好覆盖三种最常见的首跑失败：`ona` 没装（execFile 给 ENOENT、stderr 空）、
  // 没登录（list 阶段就失败，连一个源都建不起来 ⇒ 那条「未登录」toast 也不会发）、
  // 对面容器没装 cutlet-bro。原来的守卫让这三种全都变成「勾上开关、界面毫无变化」
  // —— 正是「不报错、只显示空」那个形状，也正是本函数要消灭的东西。
  // 开关默认关，所以这里不存在「给不用的人添噪音」的问题。
  if (!remoteSources.length) {
    return `<div class="bar envbar-row"><span class="bar-label">${t("remote.barLabel")}</span>`
         + `<span class="env-chip bad" title="${esc(t("remote.noneTip"))}">`
         + `<span class="env-dot"></span>${esc(t("remote.none"))}</span></div>`;
  }
  const now = Math.floor(Date.now() / 1000);
  const chips = remoteSources.map((s, i) => {
    const age = s.lastGood === null ? Infinity : now - s.lastGoodTs;
    const cls = s.authFailed ? "bad" : age > AGE_DROP_SEC ? "bad" : age > AGE_STALE_SEC ? "warn" : "ok";
    const n = s.lastGood?.length ?? 0;
    const tip = s.authFailed ? t("remote.notLoggedIn")
      : age > AGE_DROP_SEC ? t("remote.chipDead", { name: s.name })
      : age > AGE_STALE_SEC ? t("remote.staleRow", { n: age })
      : t("remote.chipOk", { name: s.name, n });
    // chip 是顶栏里一小格，**这里**才是那个 12 字宽的约束该待的地方（复核 P1-1）。
    // 只截**看得见的那串**；tip 里那份走 `s.name` 全名，所以 hover 永远拿得到完整环境名。
    const shortName = s.name.length > 12 ? s.name.slice(0, 11) + "…" : s.name;
    return `<span class="env-chip ${cls} env-${i + 1}" title="${esc(tip)}">`
         + `<span class="env-dot"></span>${esc(shortName)}${cls === "ok" ? ` ${n}` : ""}</span>`;
  }).join("");
  return `<div class="bar envbar-row"><span class="bar-label">${t("remote.barLabel")}</span>${chips}</div>`;
}

// 项目名：从 project_dir 反解（外部账单插件 ~/projects/<repo> / Ona /workspaces/<repo>）
function projOf(s: Session): string {
  const pd = s.project_dir || "";
  if (pd.includes("-projects-")) return pd.split("-projects-")[1] || pd;
  if (pd.startsWith("-workspaces-")) return pd.slice("-workspaces-".length) || pd;
  return pd.replace(/^-+/, "").split("-").pop() || pd || "?";
}

// 「收起来」的两类：久未动（停着、超 `foldInactiveDays` 天没新消息）/ 已了结（你 ✓ 过的，或交接完的）。
// 【判据全是事实或你的显式动作】——不再有"机器觉得你不管了"这一类。交接完是事实：
// 下一个会话读了交接文件接着干，这一个之后没再干活（后端 `closed_by_handoff`）。
// 0.65.0删了冷标记与 ⏸：冷（后端7天阈值）与久未动段管同一件事，并成这一条；
// ⏸ 并入 ✓。天数填0关掉久未动，这时只有已了结收起来。`s.mtime` 以秒计、NaN 恒不收。
const longIdle = (s: Session) => {
  const d = foldInactiveDays();
  return d > 0 && !s.__remote && isIdle(s) && Date.now() / 1000 - s.mtime > d * 86400;
};
const isTucked = (s: Session) => s.bucket === "done" || longIdle(s);
/** 显示未读或开在本窗口、而且**只因久未动**才会被收起来的行：照样排进热行、不压暗（官方把未读算作
 *  活跃；开着的是你手上的活，0.11.6 起同样处理 —— 典型是 Reload Window 后恢复的 tab，进程还没起、
 *  最后一条消息又超过阈值）。已了结的不算 —— 活已经交给了下一棒。 */
const idleLifted = (s: Session) =>
  (showsUnread(s) || openHere(s)) && longIdle(s) && s.bucket !== "done";
// 注：曾经这里有个 ALIVE 状态集，用来在前端另算一遍"是否活着"。已删——
// 判据现在只有一套，由 Python 侧 SessionInfo.live 给出（pid>0 或 transcript 还新鲜），
// 前端一律消费它。三套口径并存过一阵子，结果同为 ready 的两行一个灰一个亮。

interface Cols { branch: boolean; proj: boolean; uuid: boolean; mem: boolean; cpu: boolean; total: boolean; ctx: boolean; cost: boolean; ago: boolean; ncols: number; }

// 本帧可见列 = 配置白名单 ∩ 自动隐藏。只有 state/title 恒显。branch/proj 同质（去重值≤1）仍隐；
// mem/cpu 全终止态仍隐（拿不到 pid 的活会话该格显 '—'，不整列消失——别按 pid 判，会掩盖映射 bug，踩过）。
function visibleCols(sessions: Session[]): Cols {
  const cfg = enabledColumns();
  // ⚠️ **三个自动隐藏判据只统计本机会话。**
  // 远端行 `git_branch`/`project_dir` 被 scrub 丢掉（→ undefined / projOf 给 "?"）、
  // `live` 多半为真，三个判据会一起翻真，于是**凭空顶出 branch / project / mem / CPU 四列**
  // ——而这四列按降级表在远端行**全是空的**，本机行又恰恰是「全同值」（那正是它们本来
  // 被自动隐藏的原因）。净效果是白占四列的弹性宽度，标题反而更早省略号。
  const local = sessions.filter((s) => !s.__remote);
  const multiBranch = new Set(local.map((s) => s.git_branch)).size > 1;
  const multiProj = new Set(local.map(projOf)).size > 1;
  // 有没有活进程 —— 认后端给的 live（pid>0 或 transcript 还新鲜），别再拿 state 推：
  // DONE 现在只剩"你点过 ✓"这一个来源，用它当"死了"的代理已经不成立。
  const anyLive = local.some(isLive);
  const branch = cfg.has("branch") && multiBranch;
  const proj = cfg.has("project") && multiProj;
  // uuid 不做「同质自动隐藏」：它天生条条不同，且用途就是复制出去喂 agent，勾了就得在。
  const uuid = cfg.has("uuid");
  const mem = cfg.has("mem") && anyLive;
  const cpu = cfg.has("cpu") && anyLive;
  const total = cfg.has("total");
  const ctx = cfg.has("ctx");
  // cost 不做「同质自动隐藏」：跟 total/ctx 一样，它不依赖活进程，取不到只说明
  // 本周这条会话没有计费记录（该格显 —），不是整列没意义。
  const cost = cfg.has("cost");
  const ago = cfg.has("ago");
  const ncols = 2 + [branch, proj, uuid, mem, cpu, total, ctx, cost, ago].filter(Boolean).length;
  return { branch, proj, uuid, mem, cpu, total, ctx, cost, ago, ncols };
}

// 单行。gid 非空时打 data-gid（分组折叠关联，值是稳定键不是序号）。全走 codicon 单色图标。
/** 标题旁的 ▸N 角标 —— 同时是**下钻协作树的唯一入口**（`data-act="collab"`）。
 *
 * **判据是 has_teammates 而不是 teammates_running**。原来只在"此刻还有
 * 人在跑"时挂，于是扇出一结束角标就消失 —— 而回看一次已完成的扇出恰恰是最该看见的场景。
 * 社区实测过一次：某会话被自动拉起 30 个 agent，跑完之后主看板上一点痕迹都没有。
 *
 * 两态，**running 和 total 是子集关系、不相加**：
 * · 还在跑 → `▸2/5`（在跑 / 派过）+ 高亮
 * · 都结束 → `▸5`
 * · 有边车目录但没数出来 → 光一个 `▸`，**不编 0**（0 会被读成"没派过"，自相矛盾）
 */
// ── 这一行在本窗口能不能打开（0.45.0）────────────────────
// 判据、找文件夹、交接文件都在 homeScope.ts（不依赖 vscode）；这里只管宿主侧的缓存与接线。
// scope **只在宿主侧算**（激活、工作区文件夹变化、刷新时过期重算），渲染路径和 boardData 里不算，
// 于是测试与 ui-states 的截图替身拿到的是 null，homeClass 判不了，一律照 0.44 的样子画。

/** 判据输入。null = 还没算出来或没有工作区。 */
let homeScope: HomeScope | null = null;
let scopeAt = 0;
let scopeBusy = false;
const SCOPE_TTL_MS = 60_000;
/** 渲染时找文件夹的结果，键 `project_dir \0 cwd`。scope 每次重算都清空，于是目录增删最迟 60 秒后看得到。 */
const awayCache = new Map<string, FolderHit | null>();

/** 测试用：换判据输入（同 setLastBoard 的样子）。只改状态，不重画。 */
export function setHomeScope(sc: HomeScope | null): void {
  homeScope = sc;
  awayCache.clear();
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** 这一行的类；判不了是 null。 */
function homeOf(s: Session): HomeKind | null {
  return homeClass(s, homeScope);
}

/** 渲染时用的文件夹：先按行上的cwd查找；短路径不读会话文件，长路径按需核对候选目录的cwd。
 * 点击时另跑整条链。 */
function awayHit(s: Session): FolderHit | null {
  const pd = s.project_dir || "";
  const k = `${pd}\0${s.cwd || ""}`;
  const hit = awayCache.get(k);
  if (hit !== undefined) return hit;
  const r = homeScope ? findFolder(pd, { folders: homeScope.folders, reals: homeScope.reals, cwd: s.cwd, exists: isDir }) : null;
  awayCache.set(k, r);
  return r;
}

/** 用`git worktree list --porcelain`取工作树，超时5秒；不是仓库与命令失败分开报。 */
const runGitWorktrees: GitRunner = (cwd) => new Promise((resolve) => {
  cp.execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "worktree", "list", "--porcelain"],
    { cwd, timeout: 5000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } },
    (err, stdout, stderr) => {
      if (!err) { resolve({ stdout: String(stdout) }); return; }
      resolve(/not a git repository/i.test(String(stderr)) ? { notRepo: true } : {});
    });
});

async function recomputeScope(): Promise<void> {
  if (scopeBusy) return;
  scopeBusy = true;
  try {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const next = await computeScope(folders, (p) => fs.realpathSync(p), runGitWorktrees);
    scopeAt = Date.now();
    const changed = JSON.stringify(next) !== JSON.stringify(homeScope);
    setHomeScope(next);
    if (changed) postData();
  } catch {
    /* 没算出来就留着旧的，下次刷新再算 */
  } finally {
    scopeBusy = false;
  }
}

function maybeRecomputeScope(): void {
  if (Date.now() - scopeAt > SCOPE_TTL_MS) void recomputeScope();
}

/** transcript 头部的第一个 cwd（点击时找文件夹第3步用）。复用 collabView 的 cwdOf，不另写一份。 */
function headCwdOf(s: Session): string | undefined {
  if (!s.project_dir) return undefined;
  const file = path.join(CLAUDE_HOME, "projects", s.project_dir, `${s.session_id}.jsonl`);
  try { return cwdOf(file, fs.statSync(file).mtimeMs); } catch { return undefined; }
}

/** 目标文件夹的 Uri：沿用首个工作区的 scheme 与 authority（远端是 vscode-remote），不自己拼；
 *  本机窗口（file）用 Uri.file，Windows 盘符路径才对。 */
function folderUri(folder: string): vscode.Uri {
  const base = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!base || base.scheme === "file") return vscode.Uri.file(folder);
  return base.with({ path: folder.replace(/\\/g, "/") });
}

function promptOf(link: string): string | undefined {
  try { return new URL(link).searchParams.get("prompt") || undefined; } catch { return undefined; }
}

/** 点 away 行：写交接文件，开（或聚焦）那个文件夹的窗口，那边的鸡排哥认领后直接打开会话。
 *  找不到文件夹就警告、给「复制会话ID」，不开空 tab。 */
async function openAway(row: Session, link: string): Promise<void> {
  const pd = row.project_dir || "";
  const title = row.title || row.session_id.slice(0, 8);
  const hit = findFolder(pd, {
    folders: homeScope?.folders ?? [], reals: homeScope?.reals, cwd: row.cwd,
    headCwd: () => headCwdOf(row), exists: isDir,
  });
  if (!hit) {
    const copy = t("open.awayCopy");
    const pick = await vscode.window.showWarningMessage(t("open.awayNone", { t: title, d: pd }), copy);
    if (pick === copy) await vscode.env.clipboard.writeText(row.session_id);
    return;
  }
  const name = path.basename(hit.folder);
  const ws = vscode.workspace.workspaceFolders;
  const uri = hit.wsIndex !== undefined && ws?.[hit.wsIndex] ? ws[hit.wsIndex].uri : folderUri(hit.folder);
  let handoffErr = "";
  try {
    writePending(pendingDir(), {
      sid: row.session_id, targetRef: row.session_ref, prompt: promptOf(link), title: row.title, folder: hit.folder,
      project_dir: pd, at: Date.now(), from: vscode.env.sessionId,
    });
  } catch (e) {
    handoffErr = String((e as Error)?.message || e);
  }
  try {
    await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
  } catch (e) {
    vscode.window.showErrorMessage(t("open.awayFail", { n: name, e: String((e as Error)?.message || e) }));
    return;
  }
  void vscode.window.showInformationMessage(handoffErr
    ? t("open.awayNoHandoff", { n: name, e: handoffErr, t: title })
    : t("open.awayGo", { n: name, t: title }));
}

/** Focused target windows prepare/confirm before atomically consuming pending. */
function claimPendingOpens(): void {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  let real = root;
  try { real = fs.realpathSync(root); } catch { /* original path */ }
  void processPending(pendingDir(), { firstFolderReal: real, self: vscode.env.sessionId,
    now: Date.now(), focused: vscode.window.state.focused },
    (p) => preparePendingOpen(p, root, real)).catch((error) => vscode.window.showWarningMessage(String(error)));
}

/** Old unqualified pending records are explicitly the legacy CC protocol.
 * A directory or title never supplies a native harness or grants click authority.
 */
export async function preparePendingOpen(p: PendingOpen, root: string, real: string,
                                         nativeOnly = false): Promise<(() => Promise<void>) | undefined> {
  const title = p.title || p.sid.slice(0, 8);
  if (verifyClaim(p, root, real) !== "ok") {
    void vscode.window.showInformationMessage(t("open.awayMismatch", { t: title, r: root, d: p.project_dir }));
    return;
  }
  const matches = lastBoard.sessions.filter((row) => row.session_id === p.sid);
  const row = localActionRow(p.sid, undefined, p.targetRef);
  const legacyRouter = actions(), legacy = candidateRegistrations.get("claude-code");
  const originalLegacy = !legacyRouter.token("claude-code") || !!(legacy?.legacyOpen && legacy.router === legacyRouter
    && legacy.token === legacyRouter.token("claude-code"));
  // Qualified identity does not change the original application's protocol.
  // A replaced/unknown native registration never acquires this compatibility.
  if (!nativeOnly && (!p.targetRef || row && engineOf(row) === "claude-code" && originalLegacy)) {
    if (matches.length && (!row || engineOf(row) !== "claude-code")) return;
    if (!originalLegacy) return;
    const router = legacyRouter, legacyToken = router.token("claude-code");
    return async () => {
      if (router !== actions() || router.token("claude-code") !== legacyToken) {
        throw new Error("Legacy pending adapter changed; request retained.");
      }
      const current = lastBoard.sessions.filter((item) => item.session_id === p.sid);
      const selected = localActionRow(p.sid, undefined, p.targetRef);
      if (p.targetRef ? !selected || engineOf(selected) !== "claude-code"
          : current.length && (!selected || engineOf(selected) !== "claude-code")) {
        throw new Error("Legacy pending target is ambiguous; request retained.");
      }
      deepLinked.add(p.sid);
      try { await vscode.commands.executeCommand("claude-vscode.primaryEditor.open", p.sid, p.prompt); }
      catch {
        const opened = await vscode.env.openExternal(vscode.Uri.parse(deepLink(p.sid)
          + (typeof p.prompt === "string" ? `&prompt=${encodeURIComponent(p.prompt)}` : "")));
        if (opened === false) throw new Error("Pending session opening was not accepted.");
      }
    };
  }
  if (!row) { vscode.window.showWarningMessage(missingActionContext()); return; }
  const router = actions(), token = router.token(engineOf(row));
  const context = await actionContext(engineOf(row));
  const target = context && await actionTarget(row, context);
  if (!context || !target) { vscode.window.showWarningMessage(missingActionContext()); return; }
  const prompt = typeof p.prompt === "string" ? p.prompt : undefined;
  const message = lang() === "zh"
    ? `打开交接的会话：${title}\n${target.harness} · ${target.id} · ${target.env}\n${root}`
      + (prompt === undefined ? "" : `\n预填内容（不自动发送）：\n${prompt}`)
    : `Open handed-over session: ${title}\n${target.harness} · ${target.id} · ${target.env}\n${root}`
      + (prompt === undefined ? "" : `\nPrefill (not sent automatically):\n${prompt}`);
  const choice = actionLabel("open_existing");
  if (await vscode.window.showWarningMessage(message, { modal: true }, choice) !== choice) return;
  const source = actionSource(), payload = prompt === undefined ? {} : { prompt };
  const available = await router.describe("open_existing", target, context.profile, source, payload);
  if (!available.enabled) { vscode.window.showWarningMessage(available.reason); return; }
  return async () => {
    if (router !== actions() || !localActionRow(p.sid, target.harness, p.targetRef)) {
      throw new Error("Pending target changed; request retained.");
    }
    await router.invoke("open_existing", target, context.profile, source, token, payload);
  };
}

export async function openClaimed(p: PendingOpen, root: string, real: string): Promise<void> {
  const run = await preparePendingOpen(p, root, real);
  if (run) await run();
}
export async function openNativeClaimed(p: PendingOpen, root: string, real: string): Promise<void> {
  const run = await preparePendingOpen(p, root, real, true);
  if (run) await run();
}

/** 「更多」菜单给不给嫁接（行上的 `data-wt`）：判得了按 homeClass 是不是 graft，判不了照 0.44 认 `worktree`。 */
function wtGraft(s: Session): boolean {
  const k = homeOf(s);
  return k === null ? !!s.worktree : k === "graft";
}

/** ⑂ 位置徽章。一行只出一颗，沿用 .wt 的位置和让位规则。
 *
 * | 类（homeClass） | 图标 | 颜色 | 文字 |
 * |---|---|---|---|
 * | 判不了（null） | 照 0.44：`worktree` 非空 → repo-clone 橙，否则 repo-forked 蓝 | | 干活的树或出生的树 |
 * | here，在 worktree 里干活 | repo-forked | 蓝 | 树名 |
 * | graft（本仓库 `.claude/worktrees/` 下的 worktree，树还活着也算，同 0.44） | repo-clone | 橙 | 树名 |
 * | away | multiple-windows | 紫（找不到文件夹时弱化） | 文件夹名 / 别处 |
 *
 * 两个字段 `worktree_seen`（在哪棵树**干活**）与 `worktree`（transcript **住在**哪棵树）仍分开读：
 * 会话可以出生在主 checkout 却整天在 worktree 里干活（Bash 里 `cd` 不改会话根），反过来也成立。
 * 显示文本取干活的那棵；`.graft` 只在 transcript 住在本仓库 `.claude/worktrees/` 下时才加，
 * 菜单里的嫁接项跟着行上的 `data-wt` 走（见行属性那行），两边同一个判据。
 */
export function wtBadge(s: Session): string {
  const k = homeOf(s);
  if (k === "away") return awayBadge(s);
  const seen = s.worktree_seen || "";
  const home = s.worktree || "";
  if (!seen && !home) return "";
  const graft = k === null ? !!home : k === "graft";
  const label = seen || home;
  const tip = graft
    ? (seen && home && seen !== home ? t("wt.badgeBoth", { t: seen, h: home }) : t("wt.badgeHome", { t: home || seen }))
    : t("wt.badge", { t: seen || home });
  // 图标也换：要嫁接的用 repo-clone，跟「更多」菜单里那一项同一个图标，
  // 于是「看到这个图标 → 菜单里有嫁接」是条能被眼睛验证的对应关系。
  const icon = graft ? "repo-clone" : "repo-forked";
  // 名字单独包一层 .wt-txt（0.11.12）：面板变窄时先截它、图标永远留着（见 CSS .wt 那段）。
  // 图标和名字同在一个可截断的盒子里的话，省略号会把图标一起吃掉 —— 那正是「只剩图标」这一档要保住的东西。
  return `<span class="wt${graft ? " graft" : ""}" title="${esc(tip)}"><i class="codicon codicon-${icon}"></i><span class="wt-txt">${esc(label)}</span></span>`;
}

/** away 行的紫色徽章：住在哪个文件夹。找不到文件夹时弱化、写「别处」。 */
function awayBadge(s: Session): string {
  const hit = awayHit(s);
  const root = homeScope?.root || "";
  let label: string;
  let tip: string;
  if (!hit) {
    label = t("wt.awayElse");
    tip = t("wt.awayUnknown", { d: s.project_dir || "" });
  } else {
    label = path.basename(hit.folder) || hit.folder;
    tip = t("wt.away", { f: hit.folder, r: root, n: label });
  }
  return `<span class="wt away${hit ? "" : " unk"}" title="${esc(tip)}"><i class="codicon codicon-multiple-windows"></i><span class="wt-txt">${esc(label)}</span></span>`;
}

/** 标题旁的定时角标（0.11.22）：时钟加下次触发的「21:05」，不知道时刻的循环任务写「循环」。
 *  只读注解，样式同 `.prev-state`（不可点、不参与收缩）。时刻按 `cutletBro.weekTz` 显示，同顶栏到期日。 */
export function loopBadge(s: Session, tz?: string): string {
  if (!timerWait(s)) return "";
  const at = s.wake_next_ts || 0;
  const label = at ? fmtClock(at, tz) : t("loop.every");
  return `<span class="loop-next" title="${esc(loopTip(s, tz))}"><i class="codicon codicon-watch"></i>${esc(label)}</span>`;
}

/** 标题旁的后台角标（0.11.23）：终端图标加最早那条已跑多久（同 ago 列的「8m」）。样式同 `.loop-next`。 */
export function bgBadge(s: Session): string {
  if (!bgWait(s)) return "";
  return `<span class="bg-run" title="${esc(bgTip(s))}"><i class="codicon codicon-terminal"></i>${esc(ago(s.bg_since || 0))}</span>`;
}

function bgTip(s: Session): string {
  return t("bg.badgeTip", { n: String(s.bg_cmds || 0), d: ago(s.bg_since || 0) });
}

function loopTip(s: Session, tz?: string): string {
  const at = s.wake_next_ts || 0;
  if (at) return t("loop.badgeTip", { at: fmtStamp(at, tz) });
  // 周期原文拿不到时后端给 "?"：括号里只有一个问号没有信息，整个括号不写
  const e = s.wake_every && s.wake_every !== "?" ? s.wake_every : "";
  return t("loop.everyTip", { e: !e ? "" : lang() === "zh" ? `（${e}）` : ` (${e})` });
}

export function matesBadge(s: Session): string {
  if (!s.has_teammates) return "";
  const total = s.teammates_total || 0;
  const running = s.teammates_running || 0;
  const label = TWISTIE + (!total ? "" : running ? `${running}/${total}` : `${total}`);
  const tip = !total
    ? t("mates.tipUnknown")
    : running
      ? t("mates.tipMixed", { r: running, n: total })
      : t("mates.tipRan", { n: total });
  return `<span class="mates${running ? " live" : ""}" data-act="collab" title="${esc(tip)}">${label}</span>`;
}

/** 内联展开的 agent 行。**在扩展侧渲染而不是 webview 里拼**，三个理由：
 *  ① webview 脚本作用域里没有 `esc()`，而 agent 的 `desc` 来自 Task 的 description
 *     —— 不可信输入，直接拼进 innerHTML 就是注入点（CSP 的 img-src 放行 https:，
 *     一个 `<img src=…>` 就是外发信标）。这里能用现成的 esc()。
 *  ② 状态文案要走 `stateLabel()`，否则中文界面里冒出 `STOPPED_AWAITING` 这种常量。
 *  ③ 列数用 `C.ncols`，不写魔数 —— 段头与空态行早就是这么写的。
 *  顺带它成了纯函数，可测。
 */
export function renderAgentRows(
  sid: string, ncols: number,
  d: { agents?: InlineAgent[]; more?: number; setup?: string } | null,
): string {
  const cell = (cls: string, body: string) =>
    `<tr class="agent-row ${cls}" data-collab-sid="${esc(sid)}" data-lk="agent" data-lp="${esc(sid)}"><td colspan="${ncols}">${body}</td></tr>`;
  if (!d) return cell("loading", "…");
  if (d.setup) return cell("setup", esc(d.setup));
  const rows = (d.agents || []).map((a) => {
    // running 优先于 state：state 可能还停在上一次采样的 TERMINAL。
    const dot = a.running ? "run" : String(a.state || "").toLowerCase();
    const tok = a.tokens == null ? "—"
      : a.tokens >= 1000 ? `${(a.tokens / 1000).toFixed(0)}k` : String(a.tokens);
    return `<tr class="agent-row" data-collab-sid="${esc(sid)}" data-lk="agent" data-lp="${esc(sid)}">`
      + `<td class="state"><span class="adot ${esc(dot)}" title="${esc(stateLabel(a.state))}"></span>`
      + `<span class="st-txt">${esc(stateLabel(a.state))}</span></td>`
      + `<td class="title"><span class="atype">${esc(a.type || "")}</span>`
      + `<span class="adesc">${esc(a.desc || a.id || "")}</span>`
      + `<span class="atok">${esc(tok)} tok</span></td>`
      + `<td colspan="${Math.max(1, ncols - 2)}"></td></tr>`;
  });
  if (d.more && d.more > 0) {
    rows.push(cell("more", `${esc(t("mates.moreN", { n: d.more }))}`)
      .replace('class="agent-row more"', 'class="agent-row more" data-act="collab"'));
  }
  rows.push(cell("link", `${esc(t("mates.openTrace"))} →`)
    .replace('class="agent-row link"', 'class="agent-row link" data-act="collab"'));
  return rows.join("");
}

export function renderRow(s: Session, C: Cols, gid?: string, ln?: LaneRow, X?: LaneCtx): string {
  const label = stateLabel(s.state);
  // 【远端行降级的总开关】远端会话只带 9 个白名单字段，缺的一律**留空**，
  // 不回填 0、不回填 `—`：`—` 在本机的语义是「这个会话没有活进程」，那是一句关于
  // 本机进程的断言；套到一条跨机的行上就是在说一件我们根本没测的事。
  const remote = !!s.__remote;
  const mem = remote ? "" : !s.pid ? "—" : s.rss_mb == null ? "?" : `${Math.round(s.rss_mb)}MB`;
  const cpu = remote ? "" : !s.pid ? "—" : s.cpu_pct == null ? "…" : `${s.cpu_pct.toFixed(1)}%`;
  const proj = remote ? "" : projOf(s);
  // 冷 / 静音 / 已了结 → 整行弱化。**只因冷而弱化的未读行、本窗口开着的行除外**：官方把未读算作
  // 活跃，跑完了你还没看的那一行不能跟没人管的冷会话一起压暗；开着 tab 的同理。
  // `isTucked` 本身不动 —— 状态栏计数与提醒分级在用它。
  const dot = dotSpec(s);
  const tucked = isTucked(s) && !idleLifted(s);
  // 判据见 isLive()：`data-live` 会喂给删除相关 UI，拿 pid 判会把 pid=0 的活会话显示成"可删"。
  const live = isLive(s);
  const isDone = !!s.manual_done;
  // 第二颗槽是**改名**。
  // ⏸ 稍后再说0.65.0删除：16天0次使用，与 ✓ 同样会被新动静撤回，并入 ✓。
  const slot2 = `<span class="act" data-act="rename" title="${esc(t("act.rename"))}"><i class="codicon codicon-edit"></i></span>`;
  const doneBtn = isDone
    ? `<span class="act on" data-act="undone" title="${esc(t("act.undone"))}"><i class="codicon codicon-check-all"></i></span>`
    : `<span class="act" data-act="done" title="${esc(t("act.done"))}"><i class="codicon codicon-check"></i></span>`;
  // 【2026-08-29 收进「更多」菜单】归组 / 复制UUID / 嫁接 / 删除 移出行内。
  // 【2026-08-31 修正】改名**回到行内**（顶掉 snooze，理由见上方 slot2）；行内三颗
  // 定格为 ✓ 了结 / ✎ 改名 / … 更多。
  // 【2026-10-03 归组回到行内】0.11.6 起按钮条整列盖住 ctx + 花费两列（约 146px），三颗只用了
  // 84px，空着的宽度够第四颗；放第四颗、默认列下盖的仍是这两列（见 HOVER_ACTIONS_PX）。
  // 归组是菜单里剩下的动作中最常用的一个，所以挑它。行内四颗：✓ 了结 / ✎ 改名 / 归组 / … 更多。
  //
  // 理由不是"图标多不好看"，是**行内这条浮层每多一颗就多盖 24px**：0.11.6 起悬停时它整列盖住
  // 最右边的数字列，多一颗就可能多盖一列，尾部列放不下时还要从标题让位（见 HOVER_ACTIONS_PX /
  // hoverCover），所以只留真高频的。**判据是实测用量，不是手感**——2026-08-29 那轮把
  // 改名判成"整理动作、想起来才用"，实际是 47 个会话用过（36%），而当时留在行内的
  // snooze 是 0；这次按数据倒过来。
  //
  // 逐颗的处置理由：
  //  · 复制UUID —— uuid 列点一下就复制，列可见时它本来就是重复入口（列被隐藏时
  //    菜单里这条仍是唯一的路，所以进菜单而不是删掉）。
  //  · 删除 —— 低频 **且破坏性**，放在悬停才浮现的一排小图标里本来就是误点风险。
  //  · 嫁接 —— 只有 worktree 行有，行内常驻等于给多数行留一个永远用不上的位置。
  //  · 归组 —— 2026-08-29 判成「整理动作，一次整理好用很久」收进菜单；2026-10-03 宽度够了，回到行内。
  //
  // 菜单走 VSCode 原生 quick-pick（本文件已有三处在用），不自造浮层。
  //
  // 【0.18.0 归组写整块】编排会话段里的行（编排会话段钉在最上面、不跟分组走）与搜索帧（只含命中的行，算不全一整块）
  // 画成不可点、悬停说原因：不直接拿掉，免得这一行的 ✓ / ✎ 跟别的行错开一格。宿主那边还会再拦一道。
  const groupOff = gid === ORCH_GID ? "act.groupOffOrch" : X?.search ? "act.groupOffSearch" : "";
  const groupBtn = groupOff
    ? `<span class="act off" data-act="groupOff" title="${esc(t(groupOff))}"><i class="codicon codicon-folder"></i></span>`
    : `<span class="act" data-act="group" title="${esc(t("act.group"))}"><i class="codicon codicon-folder"></i></span>`;
  const moreBtn = `<span class="act" data-act="more" title="${esc(t("act.more"))}"><i class="codicon codicon-ellipsis"></i></span>`;
  // 见 matesBadge()：角标就是下钻入口。
  // 【2026-08-29 移走】下钻协作树的入口曾经是这里的第 7 颗行内按钮，而 .row-actions 整条
  // 是 `opacity: 0`、悬停整行才浮出来 —— 于是"这个会话派过 agent"这件事在不动鼠标时
  // 完全不可见，实测用户（含维护者自己）根本没发现有这颗按钮。入口改成标题旁那个
  // **常驻**的 ▸N 角标（见 matesBadge），同一个 data-act="collab"，一处入口不设两个。
  // ⚠️ **远端行整段不渲染 `.row-actions`。**
  // 这几颗（✓ 了结 / ✎ 改名 / 归组 / … 更多）原本是**无条件**渲染的，而它们背后的写操作
  // 落在本机：`--done=<UUID>` 走 `session_state.py` 的 `set_done()`，那个函数
  // **只判 `if not session_id`，不校验会话是否存在** ⇒ 会把一个远端 UUID 直接写进本机
  // `done.json`、返回 ok、弹出「已了结」+ 撤销按钮；而 `manual_done` 不在白名单里，
  // 下一帧那行**毫无变化**。归组 / pin 同理写孤儿键。
  // 这是一个「谎报成功」的洞，不是「功能不可用」——后者用户看得见，前者看不见。
  //（改名 / 删除 恰好因为 `--project` 必填、而远端行 `data-proj` 为空而被数据层挡住，
  //  但那是巧合不是设计，不能当作防线。）
  // 行上的组写它所在单位的组（0.18.0）：随单位进组、自己没存过组的会话点归组时，列表里照样标「当前」、有「移出分组」
  const ug = X?.dest.get(s.session_id);
  const actions = remote ? "" : `<span class="row-actions"
    >${doneBtn}${slot2}${groupBtn}${moreBtn}</span>`;
  // ⚠️ `|| ""` 不是整洁化：这两处原本没有兜底（隔壁 data-grp 就有），
  // 而远端行这两个字段被 scrub 丢掉了。不兜 ⇒ esc(undefined) 抛 ⇒ 整帧构造失败、面板冻住。
  // 悬停时被操作条盖住的列（hoverCover()）：格子标 cov，悬停那一刻内容藏掉、只剩按钮。
  // 这几格的 title 和 data-act 一并不给 —— 要指到格子上就得先悬停整行，而那时内容已经藏了，
  // 留着只会在一片空白上弹提示、点一下复制出看不见的 uuid（复制 UUID 在右键菜单和「…」里都有）。
  const cov = remote ? null : hoverCover(C).cols;
  const cv = (k: CoverKey) => (cov?.has(k) ? " cov" : "");
  const branchCell = C.branch ? `<td class="branch${cv("branch")}">${esc(s.git_branch || "")}</td>` : "";
  const projCell = C.proj
    ? `<td class="proj${cv("proj")}"${cov?.has("proj") ? "" : ` title="${esc(proj)}"`}>${esc(proj)}</td>`
    : "";
  // 短 8 位够肉眼区分（与小屏 mbridge 的 id 截法一致）；悬浮看全量、点一下整条进剪贴板。
  const uuidCell = !C.uuid ? ""
    : cov?.has("uuid") ? `<td class="uuid cov">${esc(s.session_id.slice(0, 8))}</td>`
    : `<td class="uuid" data-act="copySid" title="${esc(s.session_id)}\n${esc(t("act.copyId"))}">${esc(s.session_id.slice(0, 8))}</td>`;
  const memCell = C.mem ? `<td class="num${cv("mem")}">${mem}</td>` : "";
  const cpuCell = C.cpu ? `<td class="num${cv("cpu")}">${cpu}</td>` : "";
  // total / ctx 远端也留空：上下文窗口口径两边不是一回事（本机 ≈1M，远端是逐会话启发式、
  // 实测多数 ≈200k），同一列放两种口径的百分比是错的，而且错得看不出来。
  const totalCell = C.total ? `<td class="num${cv("total")}">${remote ? "" : formatTokens(s.total_tokens)}</td>` : "";
  const pct = s.ctx_pct || 0;
  const ctxTxt = s.ctx_tokens
    ? `${formatTokens(s.ctx_tokens)}${pct ? ` <span class="ctx-pct">(${Math.round(pct)}%)</span>` : ""}`
    : "—";
  const ctxCell = C.ctx
    ? `<td class="num ctx${cv("ctx")}">${remote ? "" : `<span class="ctx-${tier(pct)}">${ctxTxt}</span>`}</td>`
    : "";
  // 目录价估算，不是账单价。0.11.6 起格子里不再带 ≈：整列都是估算，每一行前面都是同一个 ≈，
  // 不区分任何东西，只占宽度；「这是估算」由表头和格子的悬停提示（col.costTip）说。
  // `null`（本周无计费记录）显 —，不显 $0.00：
  // 一个写着 $0.00 的格子读起来是「这会话没花钱」，而真相是「这里没有数」。
  const costTxt = typeof s.cost_usd === "number" ? `$${s.cost_usd.toFixed(2)}` : "—";
  // ⚠️ 远端行**留空，连 `—` 都不给**（与 total / ctx 同一条规矩）。
  // `cost_usd` 不在出境契约里，因为它是拿**本机**价目表算**远端**会话 —— 和 ctx 口径一样不可比。
  // 所以远端那一格不是「这次缺了数」，是**永远不会有数**：`—` 在本机行读作「本周没有计费记录」，
  // 放到远端行上就成了假话。
  const costCell = C.cost
    ? `<td class="num${cv("cost")}"${cov?.has("cost") ? "" : ` title="${esc(engineOf(s) === "codex" ? t("engine.costTip") : t("col.costTip"))}"`}>${remote ? "" : costTxt}</td>`
    : "";
  // 原生右键菜单的挂点。**挂在 <tr> 上、不挂容器**：宿主沿 parentElement 向上累积、
  // 近者覆盖远者，所以挂行上才能做到「右键会话行有菜单、顶栏与空白区仍是默认菜单」。
  //
  // preventDefaultContextMenuItems 一次干掉 Cut/Copy/Paste 三项（它们在宿主里挂的是
  // 同一个 when: not(PreventDefaultContextMenuItems)；官方文档只写了 copy and paste，
  // 是文档写窄了）。整行本来就 user-select:none，默认 Copy 在这儿复制不到东西。
  //
  // **属性必须双引号定界**：esc() 转 & < > " 四个字符，`"` 已变成 &quot;，值里不可能
  // 出现裸双引号 —— 这是可证明安全。改成单引号就只能靠「UUID 里不含 '」这条假设
  // （esc 不转 '），将来往 ctx 里塞 title 就破了，而且会成为本文件第一个单引号属性、
  // 让 renderShell 那条「属性一律双引号」的 CSP 注释变成假话。
  //
  // 属性随每帧 innerHTML 重建，不是一次性设置；键名与命令入参靠约定对齐、无类型检查，
  // 由 context-menu.test.ts 的断言①⑤⑦钉住。
  // `cutletLocal` / `cutletUnread` 喂「标为已读 / 标为未读」两条菜单的 when（package.json）：
  // 远端行没有这两条（未读只在本机算），本机行按此刻有没有标记二选一。
  const ctxMenu = esc(JSON.stringify({
    webviewSection: "session",
    sessionId: s.session_id,
    cutletLocal: !remote,
    cutletUnread: !remote && unreadLookup(s.session_id),
    cutletAgent: s.handler === "agent",
    preventDefaultContextMenuItems: true,
  }));
  // 远端行：**不给 data-link**（那个 `vscode://` deep link 只能唤起本机会话，给了就是死键）。
  // 多选也挂在 data-link 上（0.11.6 起 Ctrl/Cmd/Shift + 点整行，见 webview 脚本的整行点击），
  // 所以远端行天然选不中 —— 能被批量删除选中的话，远端 UUID 在本机查无此人 ⇒ 又一个「谎报已处理 N 个」。
  // 0.11.6 之前每行最左有一颗勾选圈（远端行配一个同宽占位）；官方侧边栏没有这一列，
  // 它常年占 16px、只为一个低频动作，删掉后标题左移 16px。
  const linkAttr = remote ? "" : ` data-link="${esc(deepLink(s.session_id))}"`
    + (s.session_ref ? ` data-target-ref="${esc(JSON.stringify(s.session_ref))}"` : "");
  // 3px 环境色竖杠，**仅当环境数 > 1**。插在 `.title-txt` 之前 —— 现有 6 个徽章全在它之后，
  // 这是新形状。`flex:0 0 auto` 是因为它绝不能被压缩（3px 被压没就等于没有这个信息），
  // 不是「跟上现有」——实测现有徽章并不统一（`.wt` 是 `0 1 auto`，两个压根没写 flex）。
  // ⚠️ `remote ||` 那个写法是错的（复核 N12：`remote` 先短路，后半段成了死分支，
  // 于是「仅当环境数 > 1」根本没实现 —— 只要有远端行就画，哪怕只有一个环境有数据）。
  // 判据就是环境数：只有一个环境时画竖杠是纯噪音。
  // 本机行（以及源已被移除的孤儿远端行，envIdx === 0）**不画**（0.11.12，owner 要的）。
  // 2026-09-23 起它们画一格透明的同宽占位，为的是宽屏下本机行和远端行的标题对齐；可远端会话
  // 本来就各自收在自己的 Ona 分组里，跟本机行不在同一段，对齐它们没有意义，那一格透明占位
  // 反而让本机行的圆点到标题平白多出 9px 空白（owner 截图里量出来的就是它）。
  const envIdx = envIndexOf(s.__envId);
  const envBar = envCount() <= 1 || !envIdx ? ""
    : `<span class="envbar env-${envIdx}" title="${esc(s.__envName || "")}"></span>`;
  // 🔴 `esc(s.state)` 不是多余的（复核 P0-2）：`scrub()` 对 state **只校验是不是字符串**
  // （M6 的前向兼容要求放行未知状态名），于是远端 JSON 完全控制这个值，而它恰好是
  // renderRow 里唯一没转义的插值。不转义就能从这里插出一个 `data-link` 属性 ——
  // 而 webview 的整行点击会把 `data-link` 原样 `openExternal`，**scheme 零校验**，
  // 正好绕过「远端行不给 data-link」那道防线；`"><img src=https://…>` 也能成外联信道
  // （CSP 的 img-src 放行 https:）。本方案对容器输出的威胁模型就是「不可全信」
  // ——argv 做了白名单、字段做了白名单，标记这里不能例外。
  // 字形只画在例外状态上（见 ROW_GLYPH_STATES）；不画的行连 span 都不输出。
  // 0.11.12 起 .t-flag 挪到**标题文字后面**、排在别的徽章前面（owner 指出：带字形的行标题被推右约 18px，
  // 跟上下行的标题对不齐，同 0.11.8 把链徽章挪到标题后面是同一个理由）。flex 0 0 auto，标题再长也只截标题、不截它。
  // 0.11.5 起字形和「?」窄屏下画在标题格里（.t-flag），不在状态格里：状态格窄屏只装
  // 圆点（0.11.6 前还有勾选圈），原来给字形预留的那段在 95% 的行上是空白，圆点到标题隔出 32px（官方约 8px）。
  // 「?」宽屏仍跟在状态词后面（状态格那份），窄屏换成 .t-flag 里这份，同一时刻只显示一份。
  const glyph = rowGlyph(s);
  const glyphSpan = glyph ? `<span class="st-icon ${glyph}" aria-hidden="true"></span>` : "";
  const blindSpan = !remote && s.perm_blind ? `<span class="st-blind" title="${esc(blindTip(s))}">?</span>` : "";
  const tFlag = glyphSpan || blindSpan ? `<span class="t-flag">${glyphSpan}${blindSpan}</span>` : "";
  // 车道图（0.13.0）：行在树里的位置、车道号由 laneSection 算好，经 `ln` 写进行上（data-l* 与 --lane / --gut）。
  // 不带 `ln` 的调用（测试里直接渲染一行）照旧出一行，圆点落在第0道。
  // 标题去重（0.11.6）：auto-handoff 在 2026-10-05 之前给接手的会话起名「⇢{代数} {主题}」，链上的行显示时去掉开头那个
  // 「⇢N 」；悬停提示和 data-title 仍是原名，改名、搜索都读原名。
  const inChain = chained(s);
  // 行上已经有Codex签的，标题里的「Codex · 」前缀是重复（0.53.0）
  const bareTitle = inChain ? s.title.replace(/^⇢\d+\s+/, "") : s.title;
  const shownTitle = engineOf(s) === "codex" ? bareTitle.replace(/^Codex\s*[\u00b7:\uff1a]\s*/, "") : bareTitle;
  // 回报徽章只挂在线头：接力下去的几棒共用一份回报，后几棒不重复画（判法见 laneRowOf）
  const repBadge = remote || (ln && !ln.repOk) ? "" : reportBadge(s);
  // 搜索靠你说过的话命中的行（0.25.0）：标题格折成两行，第二行灰字是那句话。标题格是 flex，`.said` 占满一整行（flex-basis 100%）。
  const saidLine = !remote && s.said_hit ? saidLineHtml(s.said_hit) : "";
  return `<tr class="s-row s-${esc(s.state)}${saidLine ? " said-hit" : ""}${s.awaiting_user ? " asking" : ""}${dot.cls === "dot unread" ? " unread" : ""}${tucked ? " idle tucked" : ""}${remote ? " remote" : ""}${s.__stale ? " stale" : ""}${ln?.cls || ""}"${gid !== undefined ? ` data-gid="${gid}"` : ""}${linkAttr}${ln?.attrs || ""}
    data-sid="${esc(s.session_id)}" data-proj="${esc(s.project_dir || "")}" data-title="${esc(s.title)}" data-grp="${esc(ug ? (ug.inherit ? "" : ug.g) : s.group || "")}" data-gpid="${esc(ug ? (ug.inherit ? "" : ug.gid) : s.group_id || "")}" data-live="${live ? 1 : 0}" data-wt="${wtGraft(s) ? 1 : 0}" data-vscode-context="${ctxMenu}">
    <td class="state"><span class="${dot.cls}" title="${esc(dot.title)}"></span><span class="st-txt">${esc(dot.label)}</span>${
      // 「说不准」的 ?。**单独一个 span、排在 .st-txt 之后**：宽屏显示这一份；窄屏（<=560px）
      // 藏掉状态词时它也藏，改由标题格 .t-flag 里那一份显示 —— 拼进 label 的话，窄屏上它
      // 恰好消失。颜色一个都不动（沿用 v0.7.18「并排加字形、不动颜色」那次的做法）。
      blindSpan
    }</td>
    <td class="title" title="${esc((remote
      ? `${s.__envName || ""} · ${label} · ${ago(s.mtime)}`
        + (s.__stale ? ` · ${t("remote.staleRow", { n: s.__stale })}` : "")
      : (ln?.titleTip || s.title)) + sessionBillingTip(s))}">${envBar}<span class="title-txt">${esc(shownTitle)}</span>${ln?.badges || ""}${engineBadge(s)}${tFlag}${repBadge}${workBadge(s, curWork, ln?.hideWork)}${
      // done 行原本在**状态格**挂一个绿 ✓。那是同一个事实说第三遍 —— 分组标题已经是
      // 「closed — you hit ✓」、状态词已经是 done，而状态 DONE 只有 manual_done 一个来源
      // （session_board.py 那三行 real_state / state / manual_done 一起写）。交接完的行
      // （0.11.13）只改 bucket 不改状态，状态词照旧是它真实的状态，这里不画 ← 当时状态。
      // 换成显示**你点 ✓ 那一刻它是什么状态**：real_state 一直存着却从没显示过，而它
      // 正是**误点时唯一能让你当场发现**的信息（"咦这个刚才明明在跑"）。撤销本来就是
      // 再点一次 ✓，难的从来不是撤销，是发现点错了。
      //
      // 为什么挂在标题格而不是状态格：状态列是 table-layout:fixed 的死宽（0.11.6 起 6.3em≈82px），
      // 且 overflow:hidden **无省略号**。实测 "done ← ready" 需要 119px —— 会被静默裁掉。
      // 加宽状态列则要从标题抢近 40px，正好回退掉
      // 2026-08-29 那轮「把宽度让给标题」。标题格本就是徽章区（.wt / .mates / ↻ 都在
      // 这儿）且是弹性列：多一个徽章只让标题文本早一点省略号，不会静默丢信息。
      // 0.11.8 起只在点 ✓ 时它**不是停着**的才画：「← ready」几乎每行都有，是零信息的噪音；
      // 要防的误点恰恰是「刚才明明在跑 / 在等授权」那种。
      isDone && s.real_state && !isIdle({ ...s, state: s.real_state, awaiting_user: false })
        ? `<span class="prev-state" title="${esc(t("act.doneCell", { s: stateLabel(s.real_state), d: staleDays() }))}">← ${esc(stateLabel(s.real_state))}</span>`
        : ""
    }${
      // 这几个徽章的字段全不在远端白名单里 ⇒ 远端行一律不显示。
      // 写成显式 `remote ? "" :` 而不是靠字段恰好 undefined —— 靠推会出现
      // 「这处推对了那处推错了」，而错的那处长得跟正常渲染一模一样。
      remote || !timerWait(s) ? "" : loopBadge(s, envTz())
    }${
      remote || !bgWait(s) ? "" : bgBadge(s)
    }${
      remote ? "" : wtBadge(s)
    }${
      remote ? "" : matesBadge(s)
    }${!remote && s.title_inherited ? `<span class="inherited" title="${esc(t("title.inherited"))}">↻</span>` : ""}${!remote && s.rename_lost ? `<span class="rename-lost" title="${esc(t("title.renameLost", { t: s.rename_lost }))}">✎!</span>` : ""}${ln?.chips || ""}${saidLine}${actions}</td>
    ${branchCell}${projCell}${uuidCell}${memCell}${cpuCell}${totalCell}${ctxCell}${costCell}${C.ago ? `<td class="num${cv("ago")}">${ago(s.mtime)}</td>` : ""}
  </tr>`;
}

/** 行下那句你说过的话（0.25.0）。时刻按 cutletBro.weekTz 显示，悬停提示里带时区名（同定时角标）。 */
export function saidLineHtml(h: { ts: number; text: string }, tz: string | undefined = envTz()): string {
  const short = Number.isFinite(h.ts) && h.ts > 0
    ? new Date(h.ts * 1000).toLocaleString(lang() === "zh" ? "zh-CN" : "en-US", {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: displayTz(tz) })
    : "?";
  const full = Number.isFinite(h.ts) && h.ts > 0 ? fmtStamp(h.ts, tz) : "?";
  return `<span class="said" title="${esc(t("said.tip", { w: full }))}">${esc(t("said.line", { t: h.text, w: short }))}</span>`;
}

/** 三条弹性文本列的设计比例（标题 : 分支 : 项目）——复刻终端 _alloc_widths 的优先级：
 *  标题主份额、项目次之、分支再次，窄屏按比例一起缩。比例本身没变过，变的是要**归一化**。 */
const FLEX_RATIO = { title: 50, branch: 22, proj: 20 };

/** 定宽列的 em 值，与样式表里的 `col.c-x { width: Nem }` 一一对应（narrow-panel.test.ts 逐列核对，
 *  改了样式表忘了改这里会红）。布局本身以样式表为准，这张表只给 `hoverCover()` 算盖哪几列用。 */
export const COL_EM = { uuid: 7, mem: 4.8, cpu: 4.5, total: 5, ctx: 6.6, cost: 4.6, ago: 3.4 } as const;
/** 悬停操作条的总宽：4 颗 × 24 + 间距 3 × 2 + right 偏移 4 = 106px，再留 4px 和左边没盖住的那一列隔开。
 *  加减行内按钮、改 `.row-actions` 的间距都要同步改这个数（narrow-panel.test.ts 从样式表推算核对）。 */
export const HOVER_ACTIONS_PX = 110;
export type CoverKey = keyof typeof COL_EM | "branch" | "proj";
/** 悬停时操作条盖住哪几列、标题格还要让出多少 px（0.11.6）。
 *
 *  操作条贴着整行右边缘。从最右一列往左数，**整列整列地盖**，盖到总宽放得下操作条为止：
 *  默认列（ctx + cost）就是这两列整列盖住，同官方侧边栏悬停时整个时间列换成按钮。
 *  不盖半列 —— 半截数字从按钮边上露出来，读起来像另一个数。
 *  定宽列全盖上还放不下时（比如只留 ago），分支 / 项目两条弹性列也一起盖，标题再让出差额，
 *  免得按钮压到标题后面的 ▸N 上。弹性列是百分比宽、算不出 px，按 0 算：偏保守，只会多让。
 *  body 字号写死 13px，所以 em 直接乘 13。 */
export function hoverCover(C: Cols): { cols: Set<CoverKey>; pad: number } {
  const cols = new Set<CoverKey>();
  let tail = 0;
  for (const k of ["ago", "cost", "ctx", "total", "cpu", "mem", "uuid"] as const) {
    if (!C[k]) continue;
    cols.add(k);
    tail += COL_EM[k] * 13;
    if (tail >= HOVER_ACTIONS_PX) return { cols, pad: 0 };
  }
  if (C.proj) cols.add("proj");
  if (C.branch) cols.add("branch");
  return { cols, pad: Math.ceil(HOVER_ACTIONS_PX - tail) };
}

export function colgroup(C: Cols): string {
  // 【必须归一化到 100%，不能直接写死 50/22/20】
  // table-layout:fixed 的分配规则是：百分比列先按百分比拿走自己那份，**余下的空间
  // 整份归定宽列**。于是隐藏 branch/proj 之后（面板停到侧边时的常见配置），92% 里
  // 空出来的 42% 没有弹性列去接，全被 7.5em 的状态列吞掉 —— 无头 Chromium 实测：
  // 488px 面板里 state=240 / title=240，状态列白占半屏；1016px 底部停靠同样是
  // state=481 / title=481。标题被截到认不出是哪个会话，根因在这儿，不在状态列的死宽。
  // 归一化之后剩余空间回到标题手里：同一个 488px 面板 state=55 / title=425。
  // 全列可见时归一化是**恒等变换**（50+22+20 → 54.35/23.91/21.74，实测三列宽度
  // 一字不差）—— 那时百分比已经超额、根本没有剩余空间可分，等比缩放不改变任何结果。
  // 所以这是个「只在少列配置下生效」的修法，不动已经调好的全列观感。
  // 走 inline style 而不是 CSS 类：宽度依赖运行时的可见列集合，CSP 的 style-src
  // 保留着 'unsafe-inline'（见 csp-nonce.test.ts 最后一组断言），行内样式是放行的。
  const sum = FLEX_RATIO.title
    + (C.branch ? FLEX_RATIO.branch : 0)
    + (C.proj ? FLEX_RATIO.proj : 0);
  const w = (n: number) => ` style="width:${(n * 100 / sum).toFixed(2)}%"`;
  return `<col class="c-state"><col class="c-title"${w(FLEX_RATIO.title)}>`
    + `${C.branch ? `<col class="c-branch"${w(FLEX_RATIO.branch)}>` : ""}`
    + `${C.proj ? `<col class="c-proj"${w(FLEX_RATIO.proj)}>` : ""}`
    + `${C.uuid ? '<col class="c-uuid">' : ""}${C.mem ? '<col class="c-mem">' : ""}`
    + `${C.cpu ? '<col class="c-cpu">' : ""}${C.total ? '<col class="c-total">' : ""}`
    + `${C.ctx ? '<col class="c-ctx">' : ""}${C.cost ? '<col class="c-cost">' : ""}`
    + `${C.ago ? '<col class="c-ago">' : ""}`;
}
function headerRow(C: Cols): string {
  return `<tr><th class="th-state">${t("col.state")}</th><th>${t("col.title")}</th>${C.branch ? `<th>${t("col.branch")}</th>` : ""}${C.proj ? `<th>${t("col.proj")}</th>` : ""}${C.uuid ? `<th class="th-uuid">${t("col.uuid")}</th>` : ""}${C.mem ? `<th class="num">${t("col.mem")}</th>` : ""}${C.cpu ? `<th class="num">${t("col.cpu")}</th>` : ""}${C.total ? `<th class="num">${t("col.total")}</th>` : ""}${C.ctx ? `<th class="num">${t("col.ctx")}</th>` : ""}${C.cost ? `<th class="num" title="${esc(t("col.costTip"))}">${t("col.cost")}</th>` : ""}${C.ago ? `<th class="num">${t("col.ago")}</th>` : ""}</tr>`;
}

// 表体（含分组）。无命名分组=扁平（活跃在上、沉寂变灰在下，同旧行为）；有命名分组=每组一个
// 可折叠组头 + 组内行，段里有 attnRow 的行时组头标 need、挂一颗 ●（只是提示，照样能折叠）。
/** 总台抬头（0.53.0）：renderTable 画总台树时顺手写下，boardData 随这一帧发给页面放进 #deskbar；没有总台时为空。 */
let deskHtml = "";
export const renderedDesk = (): string => deskHtml;

export function renderTable(board: Board): string {
  deskHtml = "";
  rowEnvs = board.envs;
  const all = board.sessions;
  const presence = all.filter((s) => !s.__remote && (s.presence === "meeting" || s.presence === "auth"));
  const sessions = statusFilter ? all.filter((s) => statusMatches(s, statusFilter))
    : all.filter((s) => !presence.includes(s));
  curWork = board.work;
  const C = visibleCols(all);
  const flatRows = (arr: Session[]) => [...arr].sort((a, b) => b.mtime - a.mtime)
    .map((s) => renderRow(s, C)).join("\n");
  if (statusFilter) {
    const rows = flatRows(sessions) || `<tr><td colspan="${C.ncols}" class="empty">${esc(t(`filter.empty.${statusFilter}`))}</td></tr>`;
    return `<table class="status-list"><colgroup>${colgroup(C)}</colgroup>${headerRow(C)}${rows}</table>`;
  }
  const presenceRows = flatRows(presence);
  const emptyPresence = presence.length ? "" : ` <span class="presence-empty">${esc(t("presence.empty"))}</span>`;
  const presenceLane = `<tr class="presence-head"><td colspan="${C.ncols}"><span role="heading" aria-level="3">${esc(t("presence.title"))}</span> <span class="grp-count">${presence.length}</span>${emptyPresence}</td></tr>\n${presenceRows}`;
  if (!sessions.length) {
    const emptyKey = board.__load === "loading" ? "board.loading" : board.__load === "failed" ? "board.loadFailed" : "board.empty";
    const emptyBoard = all.length ? "" : `<tr class="none-active"><td colspan="${C.ncols}">${esc(t(emptyKey))}</td></tr>`;
    return `<table><colgroup>${colgroup(C)}</colgroup>${headerRow(C)}${presenceLane}${emptyBoard}</table>`;
  }

  const named = new Map<string, Session[]>();
  const ungrouped: Session[] = [];
  // 虚拟分组（现在只剩无头会话）：派生、不落盘，默认折叠——用户没手动安排时的收纳，
  // 但不能真过滤掉，随时要能展开捞回来（归一次组就永久移出这里）。
  // 【worktree 不再自动成组】它只是行属性（⑂ 徽章 + ⤵ 嫁接都认 s.worktree），
  // 于是 worktree 会话跟普通会话一样待在未分组里 —— 原来它必然被收进虚拟组，而
  // 「虚拟组 = 没归组时的收纳」跟「未分组 = 没归组」互斥，用户永远没法把它放回未分组。
  const virt = new Map<string, Session[]>();
  // 【ONA 组】远端会话按**来源环境**单独成组，组名 `ONA-<环境名>`，位置在用户组与未分组之间。
  // **键用 `__envId` 不用 `__envName`**：名字会变（`rediscoverInner` 每轮都把 `e.name` 回写
  // 到源对象上），而 envId 是稳定的 —— 竖杠颜色也是按 envId 取的序号，两者必须同一个键，
  // 否则会出现「同一个环境换了组、却没换颜色」这种自相矛盾的一帧。
  const ona = new Map<string, Session[]>();
  // 车道图（0.13.0）：编排会话那棵树和挂在它下面的plan从各段里抽出来，钉在最上面成一段；
  // 不在编排会话里、两个会话以上的plan单独成块，成员跟着跨段收拢（fanBlocks）。
  const G = laneGraph(sessions);
  const orch = laneOrch(board.work, G);
  const units = laneUnits(board.work, G, orch);
  // 进哪一段按单位定（0.18.0，见 unitGroups）：远端 > 编排会话段 > 单位的组（①已归组成员 ②无头那一棒跟的会话
  // ③虚拟组 ④未分组）。原来逐个会话按自己存的组分段、无头的那几棒跟着链里的非无头成员走（chainAnchors），
  // 一次归组就能把一块拆到两段；chainAnchors 现在只在 unitGroups 里按单位用。只改「进哪一段」，
  // 不改行本身 —— `virtual_group` 原样留着，计数与提醒照旧把它当无头。
  const dest = unitGroups(sessions, G, orch, units);
  const X: LaneCtx = { G, C, units, blk: 0, dest, search: !!board.__query };
  // solo：段首收一条「单独的会话」（0.22.0）。只在用户组与未分组（含无组头的平铺态）打开，其余段默认不长这一行
  const rows = (arr: Session[], g?: string, solo = false) => laneSection(arr, g, X, solo);
  for (const s of sessions) {
    if (orch?.ids.has(s.session_id)) continue;
    const d = dest.get(s.session_id);
    const g = d?.g || "";
    const vg = d?.vg || "";
    // ⚠️ **远端行必须先判、且不看 `g`/`vg`。** 两层理由：
    // ① `scrub()` 的白名单不含 `group`/`virtual_group` ⇒ 远端行这两个字段恒为 undefined，
    //    不在这里拦一下就会全部落进「未分组」——那正是本次要改掉的现象；
    // ② 将来白名单万一放行了 `group`，远端行**也不该**被并进本机的同名组里：
    //    两台机器上各自叫「重构」的组不是同一个组，合并会让分组这个概念当场失真。
    if (s.__remote) {
      const k = s.__envId || "";
      if (!ona.has(k)) ona.set(k, []);
      ona.get(k)!.push(s);
    }
    else if (g) { if (!named.has(g)) named.set(g, []); named.get(g)!.push(s); }
    else if (vg) { if (!virt.has(vg)) virt.set(vg, []); virt.get(vg)!.push(s); }
    else ungrouped.push(s);
  }
  // 未分组再分四摊。三条折叠带的判据【全是事实或你的显式动作】，没有一条是"机器觉得
  // 你不管了"：冷 = 进程没了+超阈值；静音 = 你点过 ⏸；已了结 = 你点过 ✓，或交接给下一个会话
  // 之后没再干活（0.11.13，后端 `closed_by_handoff`）。
  // 【注意只对未分组生效】：已经归进你自己分组的行，冷了也留在组里（组是你的显式意图，
  // 不能被一个派生事实拆散）——上一版 worktree 虚拟组就是踩在这上面。
  // 【2026-08-29 取消「冷」独立段落】冷会话不再单独成段折叠，而是并回未分组、
  // 排在热行之后、保留 .tucked 弱化。（0.22.0起只对块里的冷行成立：单独的冷会话在段首那一条里
  // 按开始时刻和热行混排，冷会话一旦被重新打开就变热，按「热在前」会从下面跳到上面，又是一次挪位。）
  //
  // 为什么改：「冷」只陈述"进程没了 + 这么久没动"这个事实，它**仍然是等你的**。
  // 折叠沉底的本意是"别把还热的挤出屏幕"，但实际效果是**把没收尾的活藏起来**——
  // 用户原话："这个组里有很多我还没有收尾的工作，规进去了影响我收尾"。
  //
  // 代价说清楚：主列表会明显变长（本机 4 行 → 31 行）。这是要的，不是副作用。
  // 另外冷段头上那个"整段一键 ✓"随之消失，替代是顶栏的归档按钮（--trash-stale，
  // 90 天保守档）+ 逐行 ✓。
  //
  // 【2026-10-03 加回一条折叠带：久未动】取数上限从 60 放到 500 之后，本机未分组从 17 行变成
  // 66 行，其中 48 行是你没表过态、又冷了的会话，最老的 43 天没动。用户选了照官方：官方侧边栏
  // 把超过 14 天没动的会话自动收进默认折叠的 Archived 段，开着的、在跑的、等你的、未读的不收。
  // 这跟上面取消的「冷」段不是一回事：冷的阈值默认 7 天（eeg_reclassify 里的常量，可经
  // CUTLET_COLD_MIN 改），当时那一段收走所有冷行，里面有你还没收尾的活；久未动只收超过
  // cutletBro.foldInactiveDays 天（默认 14）、你没点过 ⏸ / ✓、哪都没开着、也不在搜索态的，
  // 7 到 14 天的冷行照旧留在未分组。已中断不收（isIdle 不含它）：摘要行把它算作活跃、画成红点，
  // 收起来就跟摘要对不上。判据全走 helper、不写状态名，状态契约闸的站点数不变。
  //
  // **`isTucked` 本身不动**：状态栏计数与"新出现的该你接管"提醒分级都在消费它，
  // 改判据会连带改掉两处无关行为。这里只改分段与段内排序。
  // ⚠️ **远端行永远不进「已了结」那一段。** 那一段收的是你点过 ✓ 的和你这台机器上交接完的；
  // 远端会话的 `bucket==="done"` 来自**那台机器上另一个人**点的 ✓ 或那边的交接，不是你。
  // 远端行在 ONA 组里照旧按 bucket 压暗（`isTucked`）。
  // 【2026-09-23 改】这条不变量现在由**上面的 ONA 分流**兜住：远端行根本不进 `ungrouped`，
  // 下面这四摊里一条都没有。原先那条 `ungroupedRemoteDone`（把远端的 done 行捞回活跃段）
  // 随之失去对象，删掉。`isOwnDone` 的 `!s.__remote` 保留 —— 它现在确实是冗余的，但它是
  // 这条不变量在本函数里**唯一一处成文的判据**，删了下次有人动分流就没有东西拦着。
  const isOwnDone = (s: Session) => s.bucket === "done" && !s.__remote;
  // 【段内顺序：只在你动手时才变，0.11.8】本窗口开着的在前，按开始时间、新开的在上；其余照取数顺序，
  // 即最后活动时间、新的在上。两个键都只在你开关 tab、开新会话、跟它对话时才变。
  // 0.11.6 / 0.11.7 先按状态档、同档再按最后写盘时间排：在跑的会话每写一次盘就换位，一轮结束、
  // 弹出授权框时又跨块跳，用户点会话时常点错。谁在等你看圆点颜色、行首字形和组头 ●，不靠挪行。
  // 只用在用户组和未分组的热行上：冷行、静音、久未动、已了结本来就停着，ONA 行永远不是「本窗口开着」。
  // 【0.22.0 单独的会话不走这个顺序】点一行就开了它的标签页，它立刻跳到段首、关掉又落回去。
  // 不在任何plan或接力树里的会话由 laneSection 收到段首、只按开始时刻排；这里的顺序只还决定块的先后
  // （块出现在它最靠前的成员的位置），所以点块里的会话，整块照样会跳到前面。
  const startOf = (s: Session) => Number.isFinite(s.first_user_ts) ? s.first_user_ts as number
    : Number.isFinite(s.mtime) ? s.mtime : 0;
  const openFirst = (arr: Session[]) => {
    const open = arr.filter(openHere).sort((a, b) => startOf(b) - startOf(a));
    return [...open, ...arr.filter((x) => !openHere(x))];
  };
  // 0.65.0前这里分「热行」与「冷行」两拨再拼起来；冷标记删了之后就是未了结的全部行，开着的在前。
  const natLive = openFirst(ungrouped.filter((s) => !isOwnDone(s)));
  const inactiveDays = foldInactiveDays();
  const nowSec = Date.now() / 1000;
  // `s.mtime` 以秒计、可能是 NaN：NaN 的比较恒为假，不收。
  const isInactive = (s: Session) => inactiveDays > 0 && !searchQuery && !s.__remote
    && isIdle(s) && !showsUnread(s) && whereOf(s, (sid) => tabBindings.has(sid)) === "none"
    && nowSec - s.mtime > inactiveDays * 86400;
  const natActive = natLive.filter((s) => !isInactive(s));
  const natInactive = natLive.filter(isInactive);
  const natDone = ungrouped.filter(isOwnDone);
  // 【接力链收拢，0.11.2】一条链的成员排进同一段：取成员里**最靠前**的那一段（活跃 > 静音 > 久未动 > 已了结），
  // 别的段里的成员挪过来，在链头底下收起。
  // 为什么：实测你干完一棒就点 ✓，前几棒几乎全在「已了结」段 —— 0.11.0 的「跨段不搬」让 8 条链里
  // 7 条只剩一个 `⇢k/N` 小标，链根本没成块。挪过来的那几棒**仍是你点过 ✓ 的样子**（状态词、
  // 压暗、`← 当时状态` 都跟着行走），而且默认收起，不是机器替你把它们「复活」了；整条链都了结了，
  // 它就整块留在已了结段。不在链里的行一行都不动。
  const segOf = new Map<Session, number>();
  natActive.forEach((x) => segOf.set(x, 0));
  natInactive.forEach((x) => segOf.set(x, 2));
  natDone.forEach((x) => segOf.set(x, 3));
  // 【扇出组跟着收拢，0.11.29】块号从 `chain_id` 换成「链 + 扇出边」并查出来的（`fanBlocks`）：派出者和它派出的线
  // 进同一段。点过 ✓ 的派出者会被在跑的子会话带回活跃段，仍画成了结的样子，同链里的前几棒。
  const blockOf = fanBlocks([...segOf.keys()], units);
  const blockSeg = new Map<string, number>();
  for (const [x, i] of segOf) {
    // 没见过这一块时取 i 本身，不写死「最后一段的段号」：原来是 `?? 2`，加段时忘了改，
    // 整条链都了结了也会被搬进倒数第二段。
    const b = blockOf.get(x.session_id);
    if (b) blockSeg.set(b, Math.min(blockSeg.get(b) ?? i, i));
  }
  const segOfBlock = (x: Session) => { const b = blockOf.get(x.session_id); return b ? blockSeg.get(b) : undefined; };
  const regroup = (arr: Session[], i: number) => [
    ...arr.filter((x) => segOfBlock(x) === undefined || segOfBlock(x) === i),
    ...[...segOf].filter(([x, j]) => j !== i && segOfBlock(x) === i).map(([x]) => x),
  ];
  const ungroupedActive = regroup(natActive, 0);
  const ungroupedInactive = regroup(natInactive, 2);
  const ungroupedDone = regroup(natDone, 3);

  let bodyRows: string;
  {
    const need = (arr: Session[]) => arr.some(attnRow);
    // 顺序真值 = Python 给的 groups 数组（用户可拖）。拿不到（旧 Python 副本）退化成名字字母序。
    // orderedByUser 之前保留「有待办的组置顶」；用户拖过一次就完全听手动序——否则自动重排
    // 会把刚拖好的顺序冲掉。待办仍靠组头的 ● 角标提示。
    const order = (board.groups || []).map((g) => g.name).filter((n) => named.has(n));
    const rest = [...named.keys()].filter((n) => !order.includes(n)).sort((a, b) => a.localeCompare(b));
    let names = [...order, ...rest];
    if (!board.orderedByUser) {
      names = names.sort((a, b) => (need(named.get(a)!) ? 0 : 1) - (need(named.get(b)!) ? 0 : 1));
    }
    // 组名 → 组 id（改名/删组/拖拽都认 id）。空组不在 sessions 里，但也不会渲染，无需 id。
    const idOf = new Map((board.groups || []).map((g) => [g.name, g.id]));
    const chunks: string[] = [];
    // 折叠键用【稳定字符串】而不是渲染序号：序号会随组的增删整体错位，把折叠态串到别的组身上。
    // `derived` = 派生段落（不是用户建的组）。**三件事拆开控制**：原来它们捆在一个 `vg`
    // 参数上，而 ONA 组要的恰好是「有说明、但既不淡化也不默认折叠」这个组合 —— 捆着就取不出来。
    //   tip     段落说明（hover 出）
    //   dim     `.vg` 淡化 + 斜体。**默认 true**，保住虚拟组 / 静音 / 已了结三段的现状
    //   defcol  首见即折叠。**默认 true**，同上
    const groupChunk = (title: string, arr: Session[], g: string, grpId?: string,
                        derived?: { tip: string; dim?: boolean; defcol?: boolean }, solo = false) => {
      const n = need(arr);
      const badge = n ? ` <span class="grp-badge" title="${esc(t("grp.needTip", { n: arr.filter(attnRow).length }))}">●</span>` : "";
      // 真实组（有 id）才给拖拽把手和管理按钮；「未分组」段落两者都没有。
      // 把手【只有它自己】draggable：整行可拖会和「点组头折叠」误触打架。
      const grip = grpId
        ? `<i class="codicon codicon-gripper grp-grip" draggable="true" title="${esc(t("grp.drag"))}"></i>`
        : "";
      // 「整段 ✓」只挂在冷那一段：那 41 条是历史欠账，一条条点不现实；
      // 别的段落要么是你正在处理的（不该一键清），要么本来就是你点出来的。
      const mgmt = grpId
        ? `<span class="grp-actions"><span class="act" data-act="renameGroup" title="${esc(t("grp.rename"))}"><i class="codicon codicon-edit"></i></span><span class="act del" data-act="deleteGroup" title="${esc(t("grp.delete"))}"><i class="codicon codicon-trash"></i></span></span>`
        : "";
      // 派生段落（虚拟组 / 未分组的沉寂那半）：无 grpid（不参与拖拽/改名/删组），
      // 带 data-defcol 让 webview 首见即折叠。
      const dim = !!derived && derived.dim !== false;
      const defcol = !!derived && derived.defcol !== false;
      const vgAttr = derived ? `${defcol ? ` data-defcol="1"` : ""} title="${esc(derived.tip)}"` : "";
      const arrow = `<i class="codicon codicon-chevron-down grp-arrow"></i>`;
      const hdr = `<tr class="group-header${n ? " need" : ""}${dim ? " vg" : ""}" data-act="toggleGroup" data-gid="${esc(g)}" data-need="${n ? 1 : 0}"${grpId ? ` data-grpid="${esc(grpId)}" data-grpname="${esc(title)}" data-grpn="${arr.length}"` : ""}${vgAttr}><td colspan="${C.ncols}">${arrow} ${esc(title)} <span class="grp-count">${arr.length}</span>${badge}${grip}${mgmt}${!derived ? nodeEngineSummary(arr) : ""}</td></tr>`;
      return hdr + "\n" + rows(arr, g, solo);
    };
    // 虚拟组段落（现在只剩无头）。**每个虚拟组用自己的 tip**：`vg.tip` 那句
    // "派生的分组、归组即可移出" 是所有虚拟组的通用说明，它一个字都没解释
    // headless 到底是什么 —— 而这恰恰是看板上最让人困惑的一段（标题全是会议名，
    // 看着像正经工作会话，其实是 会议转写工具 写纪要时拉起的一次性 SDK 会话）。
    const vgTipFor = (k: string) => ({ tip: t(`vg.${k}Tip`, {}, t("vg.tip")) });
    const vgKeys = [...virt.keys()].sort((a, b) => a.localeCompare(b));
    const vgChunk = (k: string) =>
      groupChunk(t(`vg.${k}`), virt.get(k)!, `__vg:${k}`, undefined, vgTipFor(k));

    // 【ONA 组】组名 `ONA-<环境名>`，名字取**会话身上带的那份**（`__envName`，取数时从源对象
    // 抄下来的），不现查 `remoteSources` —— 源被移除后这一帧的行还在表里，现查会让组名
    // 当场变成一串裸 UUID。两层兜底：`__envName` 空 ⇒ envId 前 8 位；envId 也空 ⇒ `?`。
    // ⚠️ 返回的是**名字本身**，不是拼好的标题 —— tip 里也要用它。拼完再 `slice(4)` 剥前缀
    // 是个一改前缀就静默错位的写法，不留这个坑。
    const onaName = (envId: string, arr: Session[]) =>
      arr.find((s) => s.__envName)?.__envName || envId.slice(0, 8) || "?";
    // ONA 组**之间**的顺序 = `remoteSources` 的顺序（已按 envId 排序），与竖杠颜色序号同源，
    // 于是「第一个组」永远配「第一种颜色」。`envIndexOf` 返回 0 表示这个源已经不在册
    // （刚被移除、行还没散场）⇒ 排到最后，再按 envId 稳定排序，不让它插队搅乱配色。
    const onaOrdered = [...ona.entries()].sort((a, b) => {
      const ia = envIndexOf(a[0]) || Number.MAX_SAFE_INTEGER;
      const ib = envIndexOf(b[0]) || Number.MAX_SAFE_INTEGER;
      return ia !== ib ? ia - ib : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    // 总台以外仍是整行段落；tab只影响原有圆点，不改变归属。
    if (orch && board.work) { const o = laneOrchDesk(orch, board.work, X); deskHtml = o.desk; chunks.push(o.rows); }
    for (const nm of names) chunks.push(groupChunk(nm, openFirst(named.get(nm)!), `g:${idOf.get(nm) || nm}`, idOf.get(nm), undefined, true));
    const hasOtherSeg = named.size > 0 || virt.size > 0 || ona.size > 0 || !!orch;
    if (ungroupedActive.length) chunks.push(hasOtherSeg
      ? groupChunk(t("group.ungrouped"), ungroupedActive, "__ungrouped", undefined, undefined, true)
      : rows(ungroupedActive, undefined, true));
    else if (!hasOtherSeg) chunks.push(`<tr class="none-active"><td colspan="${C.ncols}">${t("board.empty")}</td></tr>`);
    // ONA 组：**不淡化**（它不是"与你无关"那一类，不该和无头组一个观感），
    // 但**默认折叠**。
    //
    // 🔴 `defcol` 改成 true 是 2026-09-23 复核 P1-3 之后用户拍板的（初版是 false）。
    // 初版那句「用户要的就是把这批会话看见」听着对，实测下来是自相矛盾：远端 68 行
    // 全展开铺在未分组**之前**，把本机 3 条「该你接管」压到了第 72 行 —— 而上面那段
    // 注释给 ONA 选这个位置的理由，逐字就是「免得本机真正等你处理的行被冲到几十行以外」。
    // 两条需求打架，用户选了折叠：段头 `ONA-PMM (60)` 与条数仍在，点一下就开。
    // ⚠️ `data-defcol` 是**首见即折叠**（webview 侧 `vgSeen` 认过一次就不再强制），
    // 所以用户手动展开之后不会每帧被折回去。
    //
    // 不给 grpId ⇒ 天然没有拖拽把手、没有改名/删组按钮（它是派生的，改了也存不住）。
    // 折叠键 `__ona:<envId>`：envId 稳定，折叠态才不会在环境增删时串到别的组身上。
    for (const [envId, arr] of onaOrdered) {
      const name = onaName(envId, arr);
      chunks.push(groupChunk(`ONA-${name}`, arr, `__ona:${envId}`, undefined,
        { tip: t("remote.groupTip", { name }), dim: false, defcol: true }));
    }
    // 一个组都没有时不给「未分组」加组头——那种情况下整张表就是它，加个头纯属噪音。
    // 三条折叠带，顺序 = 离你越远越靠下：静音 → 久未动 → 已了结。
    // 久未动排在已了结前面：那些会话没收尾。也不并进已了结：那一段只收你点过 ✓ 的和交接完的，
    // 机器不会因为会话很久没动就把它放进去。（冷标记0.65.0删除，并入本段。）
    // 折叠键用 __inactive 不用 stale：远端僵尸行的 __stale 和归档阈值 staleDays 已经占了那个词。
    for (const [arr, gid, label, tip] of [
      [ungroupedInactive, "__inactive", "sec.inactive", "sec.inactiveTip"],
      [ungroupedDone, "__done", "sec.done", "sec.doneTip"],
    ] as Array<[Session[], string, string, string]>) {
      const p = { d: inactiveDays };
      if (arr.length) chunks.push(groupChunk(t(label, p), arr, gid, undefined, { tip: t(tip, p) }));
    }
    // 虚拟组（无头）压到最后：里面没有一条是你能接管的，不该挡在你自己的历史会话前面。
    for (const k of vgKeys) chunks.push(vgChunk(k));
    bodyRows = chunks.join("\n");
  }

  // 悬停让位：差额由 hoverCover() 算，CSS 只认 table.yield 上的 --hover-pad（见 .row-actions 那段）。
  const pad = hoverCover(C).pad;
  const tableAttr = pad > 0 ? ` class="yield" style="--hover-pad:${pad}px"` : "";
  // 车道画在一张盖在整张表上的 SVG 里（不接鼠标），webview 每帧量好行的位置再填（laneDraw.ts）
  return `<table${tableAttr}><colgroup>${colgroup(C)}</colgroup>${headerRow(C)}${presenceLane}${bodyRows}</table>`
    + `<svg class="lane-ov" aria-hidden="true"></svg>`;
}

// #summary内容：会话状态摘要与后端同源的派线运行数
export function renderSummary(sessions: Session[], running?: RunningLines | null, envs?: EnvBoard | null): string {
  const run = summaryRunning(running, envs);
  // `Object.create(null)` 而不是 `{}`：`counts[s.state]` 的键同样来自远端。
  // 裸对象上 `counts["toString"] = (counts["toString"] || 0) + 1` 会把继承来的函数
  // 当成加数，摘要里渲染出 `⁇ 0function Object() { [native code] }1` 这种东西。
  const counts: Record<string, number> = Object.create(null);
  for (const s of sessions) counts[s.state] = (counts[s.state] || 0) + 1;
  // ⚠️ 这一处【必须穷举】全部契约状态（漏一个 = 那类会话在摘要里凭空消失，界面上看不出）。
  // 由源仓 `scripts/test_contract_gate.py` 守着（键 `extension.ts::renderSummary`）：契约加了态、
  // 这一行没跟上就红。**别改成「有意部分」来消红** —— 那是把闸拧松，不是修问题。
  const LISTED = ["INTERRUPTED", "THINKING_STALL", "TAKEOVER", "AWAIT_PERM", "PENDING", "RUN", "STALLED", "DONE", "UNKNOWN"];
  const parts = LISTED.filter((k) => k === "RUN" ? run !== 0 : counts[k])
    .map((k) => `${stateLabel(k)} ${k === "RUN" ? run == null ? "—" : run : counts[k]}`);
  // ⚠️ **兜底桶**（复核N-C②）：M6为前向兼容刻意放行远端未知状态，摘要必须单独列出，不能让它消失。
  // 兜底桶只收上面那张表之外的状态，所以它不削弱那条穷举闸
  // （契约态一个都没少），只是把「有几个我不认识的」老实说出来。
  const other = Object.keys(counts).filter((k) => !LISTED.includes(k))
    .reduce((n, k) => n + counts[k], 0);
  // ⚠️ 记号**不能用单个 `?`**：英文界面下 `STR.en["state.UNKNOWN"]` 逐字就是 `?`，
  // 于是「1 个 UNKNOWN」和「2 个我不认识的状态」会渲染成一模一样的两段 `? N`，
  // 用户没有任何办法区分。中文界面不撞（UNKNOWN 是「未知」），但不能靠语言侥幸。
  if (other) parts.push(`⁇ ${other}`);
  const summary = parts.join(" · ");
  // ⚠️ **这里的口径含远端，与状态栏只讲本机是有意分开的**（复核 N-C①）：
  // 状态栏是个「要不要回来干活」的提醒器，远端行点不开、不该催你；
  // 而这行摘要说的是「这张表里有什么」，表里确实有那些行，不算进去才是假话。
  //
  // 「活跃」照官方侧边栏的「Active · N」：等你 + 在跑 + 未读，**取并集、每行只数一次**
  // （手动把一行在跑的标成未读，不能数两遍）。鸡排哥多算一类：已中断 —— 官方没有这个态，
  // 这里把它画红、算要你处理。活跃与未读仍取会话并集；RUN改为后端派线进程数，独立于这份并集。
  // 口径含所有项目，官方只数当前工作区，两边数字可能不同。
  const active = sessions.filter((s) => !isIdle(s) || showsUnread(s));
  // 【2026-10-03 摘要只露活跃的分项】原来整串「共 N 个 · 活跃 · 各状态」都摆在这一行，窄面板里
  // 后半截被省略号吃掉。官方侧边栏没有汇总行，只有一颗「Active · N」，各状态的数藏在过滤菜单里。
  // 行上画活跃会话的其他分项与同源派线运行数（圆点 + 状态词 + 数，为0的不画）；
  // 共几个、接管 / 已结束这些停着的分项挪进悬停提示 —— 分组头上本来就有每段的数。
  // 分项的键和词都跟行上一致：未读优先（同 dotSpec），其余按状态、照上面 LISTED 的顺序，
  // 认不出的远端状态并成一颗⁇。除RUN使用独立派线读数外，状态键直接取s.state；
  // 状态全集仍只有上面LISTED一处，由test_contract_gate.py登记。
  const byKey: Record<string, number> = Object.create(null);
  for (const s of active) {
    if (s.state === "RUN") continue;  // 运行数只读后端，不把编排会话、自开会话或搜索结果重数一次
    const k = showsUnread(s) ? "unread" : LISTED.includes(s.state) ? s.state : "other";
    byKey[k] = (byKey[k] || 0) + 1;
  }
  if (run != null) byKey.RUN = run;
  const keys = [...LISTED, "unread", "other"].filter((k) => k === "RUN" ? run !== 0 : byKey[k]);
  const label = (k: string) => (k === "unread" ? t("disp.unread") : k === "other" ? "⁇" : stateLabel(k));
  const count = (k: string) => k === "RUN" && run == null ? "—" : byKey[k];
  const chips = keys.map((k) =>
    `<span class="sum-chip k-${k}"><i class="sum-dot"></i><span class="sum-lbl">${esc(label(k))}</span>${count(k)}</span>`).join("");
  const colon = t("sum.colon");
  const tip = `${t("board.active", { n: active.length })}${keys.length ? colon + keys.map((k) => `${label(k)} ${count(k)}`).join(" · ") : ""}`
    + `\n${t("board.total", { n: sessions.length })}${summary ? colon + summary : ""}`
    + `\n${t("sum.runningTip")}\n${t("lines.criterion")}${run == null ? "\n" + t("lines.unknown") : ""}`;
  return `<span class="sum" title="${esc(tip)}">${chips || `<span class="sum-none">${esc(t("sum.none"))}</span>`}</span>`;
}

// #search-meta 内容：仅搜索态显结果数 + 重搜/清除。
export function renderSearchMeta(n: number, said?: { complete: boolean } | null): string {
  // 索引没建完（0.25.0）：结果数后面跟一句，悬停说要等多久。旧 Python 副本没有 meta.said → 不提。
  const building = said && said.complete === false
    ? `<span class="said-building" title="${esc(t("search.buildingTip"))}">${esc(t("search.building"))}</span>` : "";
  return searchQuery
    ? `${esc(t("search.results", { n }))}${building}<a data-act="rerun" title="${esc(t("search.rerun"))}"><i class="codicon codicon-refresh"></i></a><a data-act="clear" title="${esc(t("search.clear"))}"><i class="codicon codicon-close"></i></a>`
    : "";
}

// 到期日按哪个时区显示：用户设了 cutletBro.weekTz（「人所在的时区」，见那个设置的说明）就用它，
// 没设或填错了回落扩展宿主的时区 —— Ona 上宿主就在容器里，通常是 UTC，不是人所在的时区。
// 填错静默回落，与 weekTz 在估算态里的行为一致；回落后悬停提示里标的是实际生效的那个时区。
function envTz(): string | undefined {
  const tz = (vscode.workspace.getConfiguration("cutletBro").get<string>("weekTz") || "").trim();
  return tz || undefined;
}

// 顶栏右上角的到期日（0.11.18 起经 renderTopBar 的 meta 挂进顶栏，在版本号左边）。
// 不在 Ona 里 → 空串（什么都不画）；在 Ona 里却取不到 → 一个弱化的「到期日？」，
// 悬停说成因（同估算态的 EST_WHY：降级了就要看得出来，别和「本来就没有」长得一样）。
// 只做格式化，到期时刻是平台给的 lockdownAt、剩余秒数与 pct_used 由 Python 现算，这里不按
// 创建日推算任何东西（提示里「创建后 N 天」也是拿平台给的两个时刻现减出来的，不写死 30）。
// 颜色按 pct_used 走看板统一的 tier()（与预算条、ctx 列同一套阈值），超期恒为 danger；
// 没有 pct_used（平台没给创建日）就不着色，不拿 30 天去猜。
// tz：显示用的 IANA 时区，undefined 或不认识的名字 = 宿主时区。悬停提示里的时刻带时区名：
// 不带的话 UTC 容器里的「02:14」会被当成本地时间读。
// 宽度不够时 CSS 先藏日期那半句（.life-date），再藏版本号，最后才藏绿档（life-ok）的「剩N天」；
// 黄 / 红档任何宽度都显示。阈值见样式表「右上角那一格的让位」。
/** 按显示时区格式化时刻。tz 是 IANA 名，undefined 或不认识的名字 = 宿主时区（Ona 上通常是 UTC，
 *  所以完整时刻一律带时区名，不然「02:14」会被当成本地时间读）。顶栏到期日与定时角标共用。 */
function displayTz(tz?: string): string | undefined {
  const loc = lang() === "zh" ? "zh-CN" : "en-US";
  try { new Intl.DateTimeFormat(loc, { timeZone: tz }); return tz; } catch { return undefined; }
}
function fmtStamp(sec: number, tz?: string): string {
  // dateStyle / timeStyle 不能和 timeZoneName 同用（Intl 直接抛），所以逐项写
  return new Date(sec * 1000).toLocaleString(lang() === "zh" ? "zh-CN" : "en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZone: displayTz(tz), timeZoneName: "short" });
}
function fmtClock(sec: number, tz?: string): string {
  return new Date(sec * 1000).toLocaleTimeString(lang() === "zh" ? "zh-CN" : "en-US", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: displayTz(tz) });
}

/** 环境寿命的档位（0.11.24 抽出来，环境条着色、红档横幅、状态栏提醒三处共用）。
 *  有 pct_used 时走 tier()（<50% ok / 50–80% warn / >80% danger），超期恒为 danger；
 *  没有 pct_used（缺 created_at）又没超期 → null：不着色、不出横幅，**不拿 30 天去猜**。 */
export function lifeLevel(env: EnvLifetime | null | undefined): "ok" | "warn" | "danger" | null {
  if (!env || "error" in env || typeof env.seconds_left !== "number") return null;
  if (env.seconds_left <= 0) return "danger";
  return typeof env.pct_used === "number" ? (tier(env.pct_used) as "ok" | "warn" | "danger") : null;
}

/** 「剩N天 / 剩N小时 / 剩不到1小时」，向下取整（不往上凑）。 */
function lifeLeft(s: number): string {
  return s >= 86400 ? t("life.days", { n: Math.floor(s / 86400) })
    : s >= 3600 ? t("life.hours", { n: Math.floor(s / 3600) })
    : t("life.lt1h");
}

/** 到期那天的日期（「11月17日」/「Nov 17」），按显示时区。 */
function lifeDay(sec: number, tz?: string): string {
  return new Date(sec * 1000).toLocaleDateString(lang() === "zh" ? "zh-CN" : "en-US",
    { month: "short", day: "numeric", timeZone: displayTz(tz) });
}

/** 红档横幅（0.11.24）。照接线告警的结构防溢出：不收缩的 .bar-val 里只放「剩3天」这种短读数，
 *  长句进可截断的 .bar-dim，按钮不收缩 —— 长句放进 .bar-val 的话 330px 侧栏会被撑出横向滚动条。
 *  .life-alert 是修饰类：换成错误配色，.bar-warn 本身仍只表示接线告警。 */
export function renderLifeBanner(env: EnvLifetime | null | undefined, tz?: string): string {
  if (lifeLevel(env) !== "danger" || !env || "error" in env) return "";
  const s = env.seconds_left;
  const d = lifeDay(env.expires_at ?? env.lockdown_at, tz);
  const val = s <= 0 ? t("life.expiredShort") : lifeLeft(s);
  const dim = t(s <= 0 ? "life.alertExpired" : "life.alert", { d });
  return `<div class="bar bar-warn life-alert">
        <span class="codicon codicon-warning" aria-hidden="true"></span>
        <span class="bar-val">${esc(val)}</span>
        <span class="bar-dim" title="${esc(dim)}">${esc(dim)}</span>
        <button class="wire-fix" data-act="migrateEnv">${esc(t("life.migrateBtn"))}</button>
      </div>`;
}

/** VS Code 状态栏那一项的文字（不含图标）；不是红档返回空串 = 隐藏（0.11.24）。 */
export function lifeStatusText(env: EnvLifetime | null | undefined): string {
  if (lifeLevel(env) !== "danger" || !env || "error" in env) return "";
  return env.seconds_left <= 0 ? t("life.sbExpired") : t("life.sb", { left: lifeLeft(env.seconds_left) });
}

/** 剩这么多天时各弹一次系统通知（0.11.24）。 */
export const LIFE_NOTICE_DAYS = [7, 3, 1];

/** 这一拍该弹哪个门槛：`fire` 是要弹的（null = 不弹），`mark` 是这一拍要记为已弹的全部门槛。
 *  超期不弹（横幅和状态栏已经在说）；一次跨过几个没弹过的门槛只弹最小那个，其余一起记掉 ——
 *  VS Code 关了几天再开，也只弹一条。 */
export function pickLifeNotice(env: EnvLifetime | null | undefined, fired: number[]):
    { fire: number | null; mark: number[] } {
  if (!env || "error" in env || typeof env.seconds_left !== "number" || env.seconds_left <= 0) {
    return { fire: null, mark: [] };
  }
  const s = env.seconds_left;
  const crossed = LIFE_NOTICE_DAYS.filter((d) => s <= d * 86400 && !fired.includes(d));
  return crossed.length ? { fire: Math.min(...crossed), mark: crossed } : { fire: null, mark: [] };
}

/** 弹过没有记在容器里（`LIFE_FLAG_DIR/<env_id>-<N>d` 标记文件），不用 globalState：globalState 存在
 *  客户端一侧，浏览器和桌面同时连这台容器会各弹各的。标记用 "wx" 原子创建，建成功的那个窗口才弹；
 *  **先落标记再弹窗** —— showWarningMessage 要等用户关掉才返回，先 await 的话 5 秒后下一拍又弹一条。
 *  返回弹出的门槛（天数），没弹返回 null。 */
export function maybeWarnEnvLife(env: EnvLifetime | null | undefined, dir: string = LIFE_FLAG_DIR): number | null {
  if (!env || "error" in env || typeof env.env_id !== "string" || !/^[\w.-]+$/.test(env.env_id)) return null;
  const flag = (d: number) => path.join(dir, `${env.env_id}-${d}d`);
  const fired = LIFE_NOTICE_DAYS.filter((d) => fs.existsSync(flag(d)));
  const { fire, mark } = pickLifeNotice(env, fired);
  if (fire === null) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.closeSync(fs.openSync(flag(fire), "wx"));   // EEXIST = 别的窗口抢先弹了；其他错误 = 记不下来，宁可不弹
  } catch {
    return null;
  }
  for (const d of mark) {
    if (d === fire) continue;
    try { fs.closeSync(fs.openSync(flag(d), "wx")); } catch { /* 已有或写不了：不影响这一条 */ }
  }
  const btn = t("life.migrateBtn");
  void vscode.window.showWarningMessage(
    t("life.notice", { left: lifeLeft(env.seconds_left), d: lifeDay(env.expires_at ?? env.lockdown_at, envTz()) }), btn,
  ).then((pick) => { if (pick === btn) openMigrate(); });
  return fire;
}

/** 开一个预填了迁移命令的新会话（只预填不发）。顶栏点击、横幅按钮、状态栏、通知按钮共用。
 *  迁移本身在 tools/cc-migrate/spawn_successor.py，这里不碰。 */
function openMigrate(): void {
  vscode.env.openExternal(vscode.Uri.parse(
    "vscode://anthropic.claude-code/open?prompt=" + encodeURIComponent(t("life.prompt"))));
}

/** 剩这么多天时各弹一次系统通知；0 = 过期那一刻也弹一次（0.59.1）。和环境到期不同，PAT 过期后看板上
 *  没有横幅，只有状态栏那一项，所以过期也要弹：功能上线前就已过期的人，只能靠这一条知道。
 *  第一个门槛也是状态栏开始出现的时刻（15 天）。 */
export const PAT_NOTICE_DAYS = [15, 7, 3, 1, 0];
/** 剩这么多天以内（含已过期）提醒变红：状态栏换错误底色，通知改用错误级（勿扰模式下也弹）。 */
export const PAT_RED_DAYS = 7;

/** 提醒的档位：没有 PAT → null（不显示）；剩 15 天以外 → ok（照常显示、不加底色）；15 天以内 → warn；
 *  7 天以内与已过期 → danger。状态栏底色与通知级别只认这一处。 */
export function patLevel(p: PatExpiry | null | undefined): "ok" | "warn" | "danger" | null {
  if (!p || typeof p.seconds_left !== "number") return null;
  if (p.seconds_left <= PAT_RED_DAYS * 86400) return "danger";
  return p.seconds_left <= PAT_NOTICE_DAYS[0] * 86400 ? "warn" : "ok";
}

/** 状态栏那一项的文字（不含图标）；没配 PAT 时返回空串 = 隐藏（剩多少天都显示）。 */
export function patStatusText(p: PatExpiry | null | undefined): string {
  if (!patLevel(p) || !p) return "";
  return p.seconds_left <= 0 ? t("pat.sbExpired") : t("pat.sb", { left: lifeLeft(p.seconds_left) });
}

/** 这一拍该弹哪个门槛，口径同 `pickLifeNotice`：一次跨过几个没弹过的只弹最小那个，其余一起记掉。
 *  比已弹过的最小门槛还大的门槛不再弹：门槛表加了 15 天之后，已经弹过「剩7天」或「已过期」的人
 *  不该倒回去再收一条。 */
export function pickPatNotice(p: PatExpiry | null | undefined, fired: number[]): { fire: number | null; mark: number[] } {
  if (!p || typeof p.seconds_left !== "number") return { fire: null, mark: [] };
  const s = p.seconds_left;
  const floor = fired.length ? Math.min(...fired) : Infinity;
  const crossed = PAT_NOTICE_DAYS.filter((d) => (d === 0 ? s <= 0 : s <= d * 86400) && !fired.includes(d) && d < floor);
  return crossed.length ? { fire: Math.min(...crossed), mark: crossed } : { fire: null, mark: [] };
}

/** 弹过没有记在 `PAT_FLAG_DIR/<exp_at>-<N>d`，做法同 `maybeWarnEnvLife`（容器里落标记、"wx" 原子创建、
 *  先落标记再弹）。按 exp_at 区分是哪一张 PAT：换了新的，门槛重新算；文件名里没有令牌的任何部分。 */
export function maybeWarnPat(p: PatExpiry | null | undefined, dir: string = PAT_FLAG_DIR): number | null {
  if (!p || !Number.isFinite(p.exp_at)) return null;
  const flag = (d: number) => path.join(dir, `${Math.trunc(p.exp_at)}-${d}d`);
  const fired = PAT_NOTICE_DAYS.filter((d) => fs.existsSync(flag(d)));
  const { fire, mark } = pickPatNotice(p, fired);
  if (fire === null) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.closeSync(fs.openSync(flag(fire), "wx"));
  } catch {
    return null;
  }
  for (const d of mark) {
    if (d === fire) continue;
    try { fs.closeSync(fs.openSync(flag(d), "wx")); } catch { /* 已有或写不了：不影响这一条 */ }
  }
  const day = lifeDay(p.exp_at, envTz());
  const msg = p.seconds_left <= 0 ? t("pat.noticeExpired", { d: day })
    : t("pat.notice", { left: lifeLeft(p.seconds_left), d: day });
  const url = patPageUrl(p);
  const btn = t("pat.renewBtn");
  const acts = url ? [btn] : [];
  const red = patLevel(p) === "danger";
  void (red ? vscode.window.showErrorMessage(msg, ...acts) : vscode.window.showWarningMessage(msg, ...acts))
    .then((pick) => { if (pick === btn) openPatPage(); });
  return fire;
}

/** 续 PAT 的网页；只认 https，Python 拼不出来时为 null（这时通知不带按钮，状态栏点了也不开）。 */
export function patPageUrl(p: PatExpiry | null | undefined): string | null {
  const u = p?.console_url;
  return typeof u === "string" && /^https:\/\/[^\s]+$/.test(u) ? u : null;
}

/** 通知按钮、状态栏、命令面板共用：打开最近一拍看板给的 PAT 页面。 */
function openPatPage(): void {
  const url = patPageUrl(lastBoard?.pat_expiry);
  if (url) void vscode.env.openExternal(vscode.Uri.parse(url));
}

export function renderEnvLifetime(env: EnvLifetime | null | undefined, tz?: string): string {
  if (!env) return "";
  if ("error" in env) {
    const r = String(env.error);
    const why = ["no-cli", "cli-failed", "no-lockdown"].includes(r) ? t(`life.why.${r}`) : t("life.why.other", { r });
    return `<span class="life-unknown" title="${esc(why)}">${esc(t("life.unknown"))}</span>`;
  }
  if (typeof env.lockdown_at !== "number" || typeof env.seconds_left !== "number") return "";
  const expiresAt = env.expires_at ?? env.lockdown_at;
  const fmtDay = (sec: number) => lifeDay(sec, tz);   // 「11月8日」/「Nov 8」
  const fmtFull = (sec: number) => fmtStamp(sec, tz);
  const pct = typeof env.pct_used === "number" ? env.pct_used : null;
  const tip = t("life.tip", {
    created: env.created_at ? t("life.created", { c: fmtFull(env.created_at) }) : "",
    at: fmtFull(expiresAt),
    lockdown: fmtFull(env.lockdown_at),
    span: env.created_at ? t("life.span", { n: Math.round((expiresAt - env.created_at) / 86400) }) : "",
    pct: pct === null ? "—" : `${Math.round(pct)}%`,
  });
  const s = env.seconds_left;
  const lv = lifeLevel(env);
  const cls = lv ? `life-${lv}` : "";
  // 环境条（0.11.24）：标签 + 定宽小条 + 原来的文字，都在 data-act 那个 span 里 —— 它必须是 .life-exp 的
  // 第一个直接子元素，CSS 的 :has(> .life-exp > .life-ok) 让位规则靠这个结构。小条不用 .meter：一行布局的
  // `.bars .bar .meter`、资源行的 `.bar.res .meter` 都会套上来把它压扁，用独立的 .life-bar 定宽。
  // 没有 pct_used（缺 created_at）就不画条，照旧不着色（不拿 30 天去猜）；超期时 pct 过 100，封顶。
  const bar = pct === null ? ""
    : `<span class="life-bar"><span class="meter-fill ${lv ?? "ok"}" style="width:${Math.max(0, Math.min(100, pct))}%"></span></span>`;
  const head = `<span class="life-lbl">${esc(t("life.label"))}</span>${bar}`;
  const body = head + (s <= 0
    ? esc(t("life.expired", { d: fmtDay(expiresAt) }))
    : `<span class="life-date">${esc(t("life.left", { d: fmtDay(expiresAt) }))}</span>`
      + esc(lifeLeft(s)));
  // 点到期日 = 开一个预填了迁移命令的新会话（只预填不发，handler 见 migrateEnv）。取不到的那一态不可点
  return `<span${cls ? ` class="${cls}"` : ""} data-act="migrateEnv" title="${esc(tip)}">${body}</span>`;
}

/** 顶栏里归属与适配配置那几项（0.36.0）。配置读不了时不报「没找到工作根」：那时 Python 不知道该读哪个环境变量、
 *  根本没去找，提示里那句「这个变量设了却不是工作根」是假话，原因由配置那一条说。 */
function workTopMeta(board: Board): Pick<TopMeta, "workNoRoot" | "cfgErr" | "workRootEnv"> {
  const cfgErr = configErrors(board.meta?.config_error);
  return { workNoRoot: !cfgErr.length && workRootMissing(board), cfgErr, workRootEnv: adapterConfig().cfg.workRootEnv };
}

// 每帧数据 payload（postMessage 增量刷新用，不重设 webview.html → 零闪烁）
function boardData(board: Board) {
  const table = renderTable(board);
  return {
    type: "data",
    // `full` = 这一帧是完整看板而不是搜索结果快照。webview 只在完整帧里 prune
    // 展开集 —— 搜索帧里父行不在 DOM 是正常的，照剪会把用户展开的行误删。
    // 读帧上的标记（0.18.0）：刚清空搜索、新一帧还没回来时重画的仍是搜索快照，不能标成完整帧。
    full: !board.__query,
    // 状态筛选只是展示子集；不能据此剪掉隐藏会话的多选与Agent展开状态。
    filtered: !!statusFilter,
    statusFilter,
    filterCount: board.sessions.filter((s) => statusMatches(s, statusFilter)).length,
    ...(statusFilter ? { selectionRows: board.sessions.filter((s) => !s.__remote)
      .map((s) => ({ id: s.session_id, proj: s.project_dir, live: !!s.live, ...(s.session_ref ? { targetRef: s.session_ref } : {}) })) } : {}),
    // 配色跟着每一帧走（0.39.0）：骨架只设一次，改了设置下一帧就换，不用重开面板
    scheme: colorScheme(),
    topbar: renderTopBar(board.usage, board.wsl, board.wiring?.perm,
      { version: extVersion, life: renderEnvLifetime(board.env_lifetime, envTz()), env: board.env_lifetime,
        ...workTopMeta(board), envs: board.envs }, board.weekly_engine_usage),
    summary: renderSummary(board.sessions, board.running_lines, board.envs),
    desk: deskHtml,
    // 「待接手N」（0.46.0）：取快照（updateTodo 在发帧前换好；搜索帧里停在进搜索前那一帧）
    todo: renderTodoChip(todoSnap),
    // 「待看N」与点开的那一段：只取本机帧的 deliveries
    delivChip: renderDelivChip(delivOf(board.deliveries), t),
    deliv: renderDeliv(delivOf(board.deliveries), t),
    searchMeta: renderSearchMeta(board.sessions.length, board.meta?.said),
    board: table,
  };
}

// 静态骨架：view 创建时只设一次。head/CSS/字体/脚本/搜索框不随刷新重建 → 图标不再闪。
// 动态区（#topbar/#summary/#search-meta/#board）由 postMessage 增量替换 innerHTML。
export function renderShell(): string {
  const SEARCHING = JSON.stringify(t("search.searching"));
  const MORE_N = JSON.stringify(t("mates.moreN"));
  const OPEN_TRACE = JSON.stringify(t("mates.openTrace"));
  const FILTER_META = JSON.stringify(t("search.filtered"));
  // 内联脚本走 nonce 而非 'unsafe-inline'：后者放行**任何**内联脚本，而下面几十处
  // 往 innerHTML 拼会话标题 / 项目路径的地方，安全性全靠每个调用点都记得 esc()。
  // 今天没有已知注入点（esc 转了 & < > "，属性一律双引号），但那是脆弱平衡 ——
  // 加一处忘了转义就中招。收窄成 nonce 后，漏转义注进来的脚本也不会执行。
  // 官方 webview 示例一贯是 nonce 写法。
  // 注：这【不是】2026-08-27 那次面板空白的修法 —— 那次真因至今未定位。改 CSP 会让
  // webview 整个重建，当时多半是重建碰巧盖掉了某个一次性的坏状态。别把这行当线索。
  const nonce = crypto.randomBytes(16).toString("base64");
  // 配色用 VSCode 主题变量，自动跟随明暗主题
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data: https:; style-src ${cspSource} 'unsafe-inline'; font-src data:; script-src 'nonce-${nonce}';">
<style>${codiconStyle()}</style>
<style>
  /* 字阶（0.11.18）：全看板只有这几个字号，规则与每档管什么见 demos/cutlet-bro/docs/DESIGN.md。
     样式表里的 font-size 一律写这几个变量（design-tokens.test.ts 守着），别再就地挑像素值。 */
  :root { --fs-body: 13px; --fs-ui: 12px; --fs-note: 11px; --fs-icon-btn: 14px; --fs-icon: 13px;
          --lh-ui: 16px; }
  body { font-family: var(--vscode-font-family); font-size: var(--fs-body);
         color: var(--vscode-foreground); padding: 8px 12px; }
  .topbar { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
  /* 头部固定（0.17.1）：预算条、资源条、状态计数与按钮、搜索框整块吸顶，只有会话列表滚动。
     有了编排会话以后会在列表中下段长时间工作，那时也要看得到资源消耗、够得着按钮（：一部分滚、
     一部分不滚多一条规则，不要）。吸顶时顶上没有 body 的8px内边距，用负外边距把它收进来，没滚时位置不变。
     列名那一行接着吸在它下面：th 的 top 取 --head-h，由脚本按这一块的实际高度写（窄面板两行、告警条都会变高）。
     底色取面板底色：看板贡献在面板区，webview 自己的 body 是透明的，透出来的就是 panel.background（真机截图量过
     #191a1b）；用 editor 底色会比列表深一档，整块头部像一条暗带。拖到侧边栏时会差一档，那里没有变量告诉页面它在哪 */
  #head { position: sticky; top: 0; z-index: 4; margin-top: -8px; padding-top: 8px;
          background: var(--vscode-panel-background, var(--vscode-editor-background)); }
  /* 预算行 + 资源行的外壳（0.11.12）。窄面板照旧上下两行，间距同 .topbar；
     >560px 拍平成一行，见资源行后面那个 min-width 块。 */
  .bars { display: flex; flex-direction: column; gap: 4px; }
  /* 顶栏：0.11.6 起两行 —— 预算一行，cpu / ram / disk 合一行（.bar.res，见下方 .mini）。
     标签定宽 36px，所以 token 条和 cpu 条的左缘对在同一条竖线上。
     0.11.12 起 token 条**最长 120px、不跟着面板无限变宽**（同 0.7.x 时的样子，owner 要的）：铺满整宽的条
     在侧边栏拉宽时跟着无限变长，后面的金额被推到很远。条后面依次是金额（.bar-val）和
     「· 今日 …（按工具拆）」（.bar-dim）。资源行的三根小条仍然铺满它那一行（见 .bar.res .meter）。
     分宽度的先后靠 flex：条和 .bar-dim 都是 basis 0、只分文字之外剩下的宽度，条的 grow 是 1000、.bar-dim 是 1，
     于是剩下的宽度先给条、条长到 120px 封顶后才轮到 .bar-dim；不够时条最窄 24px，basis 0 的东西不参与收缩，
     所以金额永远不会在条还能缩的时候被打省略号（basis 若写成 120px，收缩按比例分摊，300px 面板里金额会被截掉 4px，
     实测）。整行 nowrap 不折。 */
  .bar { display: flex; align-items: center; gap: 8px; font-size: var(--fs-ui); line-height: var(--lh-ui); flex-wrap: nowrap; }
  .bar-label { flex: 0 0 36px; color: var(--vscode-descriptionForeground); }
  /* 没有预算的那一行（0.36.0）：没有条要和资源行对齐，标签「本周花费」按内容宽、不折行（36px 装不下四个字）。 */
  .bar.no-budget .bar-label { flex: 0 0 auto; white-space: nowrap; }
  .meter { flex: 1000 1 0; min-width: 24px; max-width: 120px; height: 8px;
           border-radius: 4px; background: var(--vscode-progressBar-background, #3334); overflow: hidden; }
  .meter-fill { display: block; height: 100%; }
  /* 绿用 terminal.ansiGreen（charts-green 偏鲜亮、dark 下扎眼）；黄/红保留 charts-*
     （本就与 dark 主题一致，不动）。 */
  .meter-fill.ok { background: var(--vscode-terminal-ansiGreen, #4e9a06); }
  .meter-fill.warn { background: var(--vscode-charts-yellow, #d7ba7d); }
  .meter-fill.danger { background: var(--vscode-charts-red, #f85149); }
  /* 分池条（0.65.0）：认得出两个以上计费池时，预算条的位置按池各画一根短条（每池每周各有自己的额度，不画合计条）。
     条 40px、金额可缩；宽面板拍平后的 .bars .bar .meter 特异性更低，下面媒体查询里单独再写一条压住它。
     条要写 width:40px：flex-basis 不计入弹性容器的内在宽度，只写 flex-basis 时 .pool-bar 按「条的最小宽14px + 金额」
     取宽、再被条的 40px 基准挤掉金额，960px 下金额也被截成「US $8…」（0.65.0 实测）。条的 shrink 写 100000（弹性收缩按基准乘 shrink 比例分摊，写小了金额也会被分走几个像素）：
     不够宽时先让条缩到 14px，再轮到金额省略。项间距 3px。 */
  .bill-short { display: none; }

  /* 登记表计费视图（0.74.0，版式见 docs/DESIGN.md §计费视图）：账号块第一行合计 · 重置 · 风险，右端挂到期与版本号；
     下面每个付钱的账号一个环形小签（环 + 名字 + 花费/额度），放不下就折行。整块一个字号，主次靠颜色与字重 */
  .bars.bars-registry { flex-direction: column; align-items: stretch; }
  .cost-b { width: 100%; min-width: 0; font-size: var(--fs-ui); line-height: var(--lh-ui); }
  .cost-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .cost-line { flex: 1 1 auto; min-width: 0; color: var(--vscode-descriptionForeground); }
  .cost-total { color: var(--vscode-foreground); font-weight: 600; font-variant-numeric: tabular-nums; }
  .cost-head .bars-meta { position: static; flex: 0 0 auto; margin-left: auto; }
  .cost-risk.danger, .cost-chip.danger .cost-amt { color: var(--vscode-errorForeground); }
  .cost-risk.warn, .cost-chip.warn .cost-amt { color: var(--vscode-editorWarning-foreground, #cca700); }
  .cost-b .danger { --ring: var(--vscode-errorForeground); }
  .cost-b .warn { --ring: var(--vscode-editorWarning-foreground, #cca700); }
  .cost-b .ok { --ring: var(--vscode-terminal-ansiGreen); }
  .cost-b .muted { --ring: var(--vscode-descriptionForeground); }
  .cost-chips { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
  .cost-chip { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .cost-chip { max-width: 100%; }
  .cost-chip b { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; }   /* 名字过长才截，金额不截 */
  .cost-chip.muted, .cost-chip.muted b { color: var(--vscode-descriptionForeground); font-weight: 400; }
  .cost-cap { color: var(--vscode-descriptionForeground); }
  .cost-ring { width: 14px; height: 14px; flex: none; border-radius: 50%;
               background: conic-gradient(var(--ring) var(--p), var(--vscode-panel-border) 0); mask: radial-gradient(circle, transparent 3.5px, #000 4px); }
  .cost-chip.connecting .cost-ring { background: none; box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); }
  .cost-error { display: flex; gap: 8px; color: var(--vscode-errorForeground); overflow-wrap: anywhere; }
  /* 容器负载视图（0.74.0）：列是 状态点 · 名字 · 线槽 · 在跑条数 · CPU/内存（本机多一格磁盘） · 到期，不写计费池与金额 */
  .env-grid.env-load-grid { grid-template-columns: 6px max-content max-content max-content max-content minmax(0, 1fr); }
  .env-cnt .n-c { font-weight: 400; color: var(--vscode-charts-blue, #57a3f8); }
  .env-cnt .n-x { font-weight: 400; color: var(--vscode-charts-purple, #ad80d7); }
  .billing-note { flex: 0 0 auto; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: var(--fs-ui); }
  .env-colhead { color: var(--vscode-descriptionForeground); font-size: var(--fs-ui); width: 0; min-width: 100%; white-space: nowrap; }
  .env-colhead-rest { grid-column: 4 / -1; }
  @media (max-width: 560px) {
    .env-region, .env-bill .bill-long, .pool-bar .bill-long, .billing-note .bill-long { display: none; }
    .env-bill .bill-short, .pool-bar .bill-short, .billing-note .bill-short { display: inline; }
  }
  .pool-bars { flex: 0 1 auto; min-width: 0; display: flex; align-items: center; gap: 3px; }
  .bars-billing .pool-bars { flex-shrink: 0; }
  @media (max-width: 859px) {
    .bars-billing .pool-bar .bill-long, .bars-billing .billing-note .bill-long { display: none; }
    .bars-billing .pool-bar .bill-short, .bars-billing .billing-note .bill-short { display: inline; }
  }
  @media (max-width: 560px) {
    .bars-billing .version, .bars-billing .life-exp:has(> .life-ok) { display: none; }
    .bars-billing .bars-meta:not(:has(.life-warn, .life-danger, .life-unknown)) { display: none; }
  }
  .pool-bar { display: flex; align-items: center; gap: 3px; min-width: 0; }
  .bar .pool-bar .meter { flex: 0 100000 40px; width: 40px; min-width: 14px; max-width: 40px; }
  .bar-sep { color: var(--vscode-descriptionForeground); }
  /* 【必须可缩 + 自带省略号】.bar 没有 overflow:hidden，而这一格原先是 flex:0 0 auto
     + nowrap —— "$1558.38 / $2000 = 77.9%" 一撑破容器就把**整页**顶出横向滚动条，
     数值反而滚到看不见的地方去了。实测溢出从视口 ~322px 起（.bar 最小内容宽 310 +
     body 左右内边距 24）。改成可缩之后，宽度不够时它自己截断，页面永远不横向滚。
     宽屏行为不变：有富余空间时 0 1 auto 不会主动收缩。 */
  .bar-val { flex: 0 1 auto; min-width: 0; font-variant-numeric: tabular-nums;
             white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* 【flex-basis 必须是 0，不能是 auto】次要信息的语义是「有多少空间用多少，不够就截」，
     basis:auto 会让它以**完整内容宽**参与计算，于是空间不够时它和主数值 .bar-val
     一起分摊收缩 —— 实测 488px 面板里 bar-val 只差 0.3px 就被 text-overflow 换成
     "= 77.9…"，等于拿主数值去补贴次要信息，方向反了。basis:0 之后它只吃剩余空间、
     从不制造赤字：宽屏 bar-val 一字不截，窄到真装不下时才轮到 bar-val 自己省略。 */
  .bar-dim { flex: 1 1 0; min-width: 0; color: var(--vscode-descriptionForeground); overflow: hidden;
             text-overflow: ellipsis; white-space: nowrap; }
  /* 接线告警条。用编辑器自己的 warning 前景/背景（跟随主题，不硬编码色值），
     它要压过底下一整列绿色圆点，不能画得比预算条还含蓄。 */
  .bar-warn { gap: 6px; padding: 3px 6px; border-radius: 3px;
              color: var(--vscode-inputValidation-warningForeground, var(--vscode-charts-orange, #e0823d));
              background: var(--vscode-inputValidation-warningBackground, rgba(224,130,61,.12));
              border: 1px solid var(--vscode-inputValidation-warningBorder, rgba(224,130,61,.4)); }
  .bar-warn .bar-val { flex: 0 0 auto; font-weight: 600; }
  .bar-warn .codicon { font-size: var(--fs-icon); flex: 0 0 auto; }
  /* 「没找到工作根」提示（0.12.0）：说明不是告警，结构同告警条、不上色，图标和字都用说明色。 */
  .bar-note { gap: 6px; padding: 0 6px; color: var(--vscode-descriptionForeground); }
  /* 「各环境」一行。
     标签同预算行定宽 36px、顶对齐；右边一个 grid，每个环境一行（.env-row 是 display:contents，七样东西直接排在 grid 里，
     各行同一列才对得齐），列是 状态点 · 名字 · 线槽 · 在跑/可接 · 负载（宽面板） · 到期（吃剩余宽度） · 本周花费（靠右缘）。
     过期或还没有快照的一行，「快照时刻」跨线槽与计数两列。整行一个字号，层次只靠颜色。 */
  .bar.envs { align-items: flex-start; }
  .env-grid { display: grid; flex: 1 1 auto; min-width: 0; align-items: center; column-gap: 8px; row-gap: 2px;
              grid-template-columns: 6px max-content max-content max-content max-content max-content minmax(0, 1fr) max-content; }
  .env-row { display: contents; }
  .env-row > span { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .env-grid { max-width: 640px; }   /* 宽面板不把金额推到最右缘，免得横跨几百像素串行 */
  /* 快照过期的一行整行说明色，只留到期的黄、红档 */
  .env-row.stale > span:not(.env-st):not(.env-life), .env-row.stale .bar-label { color: var(--vscode-descriptionForeground); }
  /* 状态点：在线绿（同条的 ok 色）、快照过期画空心圈、半小时内停机或锁定黄、已锁定红 */
  .env-st { width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-terminal-ansiGreen, #4e9a06); }
  .env-st.stale { background: transparent; box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); }
  .env-st.soon { background: var(--vscode-editorWarning-foreground, #cca700); }
  .env-st.locked { background: var(--vscode-errorForeground, #f48771); }
  /* 线槽：一格一条能接的线，整条两端圆角同进度条；Claude Code 蓝、Codex 紫、空槽用条的底色 */
  .env-slots { display: inline-flex; gap: 1px; }
  .env-slots > i { display: block; width: 6px; height: 8px; border-radius: 2px;
                   background: color-mix(in srgb, var(--vscode-descriptionForeground) 35%, transparent); }
  .env-slots > i.sl-c, .env-legend > i.sl-c { background: var(--vscode-charts-blue, #57a3f8); box-shadow: none; }
  .env-slots > i.sl-x, .env-legend > i.sl-x { background: var(--vscode-charts-purple, #ad80d7); box-shadow: none; }
  /* 计费区短名：说明色，认不出的「未知」同色 */
  .env-pool { color: var(--vscode-descriptionForeground); }
  /* 末行：按池小计 + 线槽图例，跨名字到金额各列，放不下就折行 */
  .env-foot { grid-column: 2 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 2px 12px; min-width: 0; }
  .env-psum { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .env-pname, .bar-per { color: var(--vscode-descriptionForeground); }
  .env-pval.est { font-style: italic; padding-right: .15em; }
  .env-legend { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; white-space: nowrap;
                color: var(--vscode-descriptionForeground); }
  .env-legend > i { display: block; width: 6px; height: 8px; border-radius: 2px; }
  .env-life .lf-short { display: none; }
  .env-legend > i.sl-x { margin-left: 6px; }
  .env-cnt.over { color: var(--vscode-editorWarning-foreground, #cca700); }
  /* 快照时刻跨线槽与计数两列；宽度不参与定列宽（width 0 + min-width 100%），过期前后各列不跳 */
  .env-ts { grid-column: span 2; width: 0; min-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .env-hot { display: none; color: var(--vscode-charts-red, #ef8773); }
  /* 对端负载：两组「标签 条 百分比」，条定宽 40px（同右上角的环境条），各行一样长；过期的条换说明色 */
  .env-load { display: inline-flex; gap: 8px; }
  .env-mini { display: inline-flex; align-items: center; gap: 4px; }
  .env-mini .bar-label { flex: 0 0 auto; }
  .env-meter { display: inline-block; width: 40px; height: 8px; border-radius: 4px; overflow: hidden;
               background: var(--vscode-progressBar-background, #3334); }
  .env-meter .meter-fill.stale { background: var(--vscode-descriptionForeground); }
  .env-pct { min-width: 3.6ch; text-align: right; }
  /* 对端到期：剩余天数分三档上色（>7天说明色，≤7天黄，≤3天红），「仅Claude」接在后面 */
  .env-life { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .env-life .lf-ok, .env-nocx { color: var(--vscode-descriptionForeground); }
  .env-life .lf-warn { color: var(--vscode-charts-yellow, #e0b97f); }
  .env-life .lf-danger { color: var(--vscode-charts-red, #ef8773); }
  .env-life > span + .env-nocx::before { content: "· "; }
  .env-cost { justify-self: end; }
  .env-cost.est { font-style: italic; padding-right: .15em; }
  .env-cost.out { color: var(--vscode-descriptionForeground); }
  /* token 条按环境分段（0.59.0）：对端那几段压淡一档、左边一道 1px 缝露出底色，颜色仍按合计的分档 */
  .meter.segs { display: flex; }
  .meter.segs .meter-fill { flex: none; }
  .meter-fill.seg-peer { margin-left: 1px; }
  .meter-fill.ok.seg-peer { background: color-mix(in srgb, var(--vscode-terminal-ansiGreen, #4e9a06) 55%, var(--vscode-progressBar-background, #3334)); }
  .meter-fill.warn.seg-peer { background: color-mix(in srgb, var(--vscode-charts-yellow, #d7ba7d) 55%, var(--vscode-progressBar-background, #3334)); }
  .meter-fill.danger.seg-peer { background: color-mix(in srgb, var(--vscode-charts-red, #f85149) 55%, var(--vscode-progressBar-background, #3334)); }
  .bar-note .codicon { font-size: var(--fs-icon); flex: 0 0 auto; }
  .wire-fix { flex: 0 0 auto; cursor: pointer; font-size: var(--fs-ui); padding: 1px 8px;
              border-radius: 2px; border: none; color: var(--vscode-button-foreground, #fff);
              background: var(--vscode-button-background, #0e639c); font-family: inherit; }
  .wire-fix:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
  /* 行内「说不准」。**不上色** —— 颜色位已经被状态占满，再染一层就分不清它在说状态
     还是在说可信度；问号本身已经够醒目，且窄屏藏掉状态词之后它仍在。 */
  .st-blind { margin-left: 2px; font-weight: 700; opacity: .85; cursor: help; }
  .t-flag .st-blind { margin-left: 0; }
  h2 { font-size: var(--fs-ui); font-weight: 400; margin: 2px 0 8px;
       display: flex; align-items: center; gap: 8px; }
  /* 摘要用次级前景色而不是 opacity .7：里面的彩色圆点要和行上的圆点一样亮，opacity 会把它们一起压暗。 */
  h2 .h2-txt { color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; min-width: 0; }
  /* 摘要的每一颗：圆点 + 词 + 数（renderSummary）。圆点颜色与行上同一个状态的圆点同色，见 .dot 那几段。 */
  .sum-chip { font-weight: 400; }
  .sum-chip + .sum-chip { margin-left: 10px; }
  .sum-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px;
    vertical-align: 0; background: var(--vscode-descriptionForeground); }
  .sum-lbl { margin-right: 3px; }
  .k-INTERRUPTED .sum-dot { background: var(--vscode-errorForeground, #f85149); }   /* 与 .s-INTERRUPTED 同色 */
  .k-THINKING_STALL .sum-dot, .k-STALLED .sum-dot { background: var(--vscode-editorWarning-foreground, #cca700); }   /* 与 .s-STALLED 同色 */
  .k-TAKEOVER .sum-dot { background: #3b82f6; }   /* 能进活跃的 TAKEOVER 只有提问框开着的那种，行上同 .asking 的蓝 */
  .k-AWAIT_PERM .sum-dot { background: #3b82f6; } /* 与 .s-AWAIT_PERM 同色 */
  .k-RUN .sum-dot { background: #89d185; }        /* 与 .s-RUN 同色 */
  .k-unread .sum-dot { background: #d97757; }     /* 与 .dot.unread 同色 */
  .sum-none { font-weight: 400; }
  /* 「待接手N」（0.46.0）：摘要行右端的描边小签，样子同编排会话段头的「等你拍板N」，点开是下拉名单（renderTodoChip）。
     颜色取名单里最急的那个会话的状态色，同行上的圆点；字始终写着，颜色只是附带的。不收缩，窄面板里先截左边的摘要。
     没有要接手的会话时整格 display:none，连 h2 的 gap 都不占。看得见的框只有16px高，::after 往外撑到24px当点击区 */
  #todoChip { flex: 0 0 auto; display: inline-flex; }
  #todoChip:empty { display: none; }
  .todo-chip { position: relative; font: inherit; font-size: var(--fs-note); line-height: 14px; padding: 0 6px; border-radius: 8px;
    border: 1px solid currentColor; background: transparent; white-space: nowrap; cursor: pointer; }
  .todo-chip::after { content: ""; position: absolute; inset: -5px -3px; }
  .todo-chip:hover { background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  .todo-chip:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: 2px; }
  .todo-chip.tk-attn { color: #3b82f6; }     /* 与 .s-AWAIT_PERM、提问框同色 */
  .todo-chip.tk-stall { color: var(--vscode-editorWarning-foreground, #cca700); }   /* 与 .s-STALLED 同色 */
  .todo-chip.tk-broken { color: var(--vscode-errorForeground, #f85149); }           /* 与 .s-INTERRUPTED 同色 */
  .todo-chip.tk-unread { color: #d97757; }   /* 与 .dot.unread 同色 */
  /* 「待看N」：同「待接手N」的描边小签，链接色；点它展开/收起下面那一段。台账告警是小签后的告警图标 */
  #delivChip { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 4px; }
  #delivChip:empty { display: none; }
  .dv-chip { color: var(--vscode-textLink-foreground, #3794ff); }
  /* 展开时铺12%的链接色淡底：原先的 toolbar-activeBackground 让链接色字只剩约3.8:1（暗色主题），12%淡底暗、浅两套默认主题都在4.9:1以上 */
  .dv-chip[aria-expanded="true"] { background: color-mix(in srgb, currentColor 12%, transparent); }
  .dv-bad { font-size: var(--fs-icon); color: var(--vscode-editorWarning-foreground, #cca700); cursor: pointer; }
  /* 点开的那一段：在吸顶头部之下、看板之上，跟着看板滚。每行一行到底，名字与来源各自截断，按钮常驻在行尾 */
  #deliv { margin: 0 0 10px; border: 1px solid var(--vscode-panel-border, #80808059); border-radius: 4px; padding: 6px 8px; }
  #deliv[hidden] { display: none; }
  .dv-head { display: flex; align-items: center; gap: 8px; font-size: var(--fs-ui); line-height: var(--lh-ui); margin-bottom: 4px; }
  .dv-ttl { font-weight: 600; }
  .dv-cnt, .dv-meta, .dv-gc { color: var(--vscode-descriptionForeground); }
  .dv-info { font-size: var(--fs-icon); color: var(--vscode-descriptionForeground); }
  .dv-x { margin-left: auto; }
  .dv-warn { display: flex; align-items: center; gap: 4px; font-size: var(--fs-note); color: var(--vscode-editorWarning-foreground, #cca700); margin: 2px 0 4px; }
  .dv-grp { margin-top: 4px; }
  .dv-gh { display: flex; align-items: center; gap: 6px; font-size: var(--fs-note); line-height: var(--lh-ui); color: var(--vscode-descriptionForeground); padding: 2px 0; }
  .dv-gn { font-weight: 600; color: var(--vscode-foreground); }
  .dv-row { display: flex; align-items: center; gap: 8px; font-size: var(--fs-ui); line-height: var(--lh-ui); padding: 2px 0; min-width: 0; }
  .dv-row:hover { background: var(--vscode-list-hoverBackground); }
  .dv-row.dv-busy, .dv-item.dv-busy .dv-fl { opacity: .5; pointer-events: none; }
  .dv-nm { flex: 0 0 calc(24% + 12px); min-width: 60px; overflow: hidden; display: flex; }
  /* 行首：多于一个文件时是「箭头+目录名」一颗按钮，点开在行下列文件名；单文件的行留出箭头宽度，目录名照样对齐。
     箭头图标16px宽、左移4px后占12px（图标两侧本有留白，左边被列裁掉的是空白），名称列加宽12px，
     目录名的可见宽度与0.69.x（无箭头、左内边距10px）持平 */
  .dv-fx { display: flex; align-items: center; gap: 0; min-width: 0; max-width: 100%; font: inherit; color: inherit; background: none;
    border: 0; padding: 0; text-align: left; cursor: pointer; }
  .dv-fx0 { cursor: default; padding-left: 12px; }
  .dv-fchev { flex: 0 0 16px; width: 16px; margin-left: -4px; font-size: var(--fs-icon); color: var(--vscode-descriptionForeground); transition: transform .1s; }
  .dv-item.open .dv-fchev { transform: rotate(90deg); }
  .dv-nt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .dv-fx:hover .dv-nt { text-decoration: underline; }
  .dv-fl { display: none; padding: 0 0 4px 12px; }
  .dv-item.open .dv-fl { display: block; }
  .dv-f { display: flex; align-items: center; gap: 4px; min-width: 0; font-size: var(--fs-note); line-height: var(--lh-ui); color: var(--vscode-descriptionForeground); }
  .dv-f .codicon { flex: 0 0 auto; font-size: var(--fs-icon); }
  .dv-fn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .dv-fmore { padding-left: 17px; }
  .dv-src { flex: 1 1 0; min-width: 40px; overflow: hidden; display: flex; align-items: center; gap: 4px; color: var(--vscode-descriptionForeground); }
  .dv-st { flex: 0 1000 auto; min-width: 4em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dv-meta { flex: 0 0 auto; min-width: 84px; text-align: right; white-space: nowrap; font-size: var(--fs-note); }
  .dv-tag { flex: 0 0 auto; font-size: var(--fs-note); line-height: 14px; padding: 0 4px; border: 1px solid currentColor; border-radius: 2px;
    color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .dv-tag.dv-decided { color: #d97757; }   /* 同「待你决定」的橙色：总台替你定了，你还没看 */
  .dv-acts { flex: 0 0 auto; display: inline-flex; gap: 4px; }
  .dv-btn { font: inherit; font-size: var(--fs-note); line-height: 14px; padding: 1px 6px; border-radius: 2px; cursor: pointer; white-space: nowrap;
    color: var(--vscode-button-secondaryForeground, inherit); background: var(--vscode-button-secondaryBackground, #5a5d5e50);
    border: 1px solid var(--vscode-button-border, transparent); display: inline-flex; align-items: center; gap: 3px; }
  .dv-btn:hover { background: var(--vscode-button-secondaryHoverBackground, #5a5d5e80); }
  .dv-btn:focus-visible, .dv-sh:focus-visible, .dv-fx:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: 1px; }
  .dv-btn .codicon { font-size: var(--fs-icon); }
  /* 窄面板：行尾按钮只留图标（悬停写全称），让名字与来源有地方 */
  /* 窄面板：按钮只留图标、文件数挪进悬停；来源先让位（标签不缩），再窄就截来源段（overflow），不压到右边的时间上 */
  @media (max-width: 560px) { .dv-row .dv-bt, .dv-row .dv-fc { display: none; } .dv-nm { flex-basis: calc(28% + 12px); } .dv-meta { min-width: 0; } }
  @media (max-width: 400px) { .dv-st { min-width: 2em; } .dv-nm { flex-basis: calc(24% + 12px); } }
  /* 带标签的行在面板不够宽时折成两行（0.70.1）：第一行名称、时间、按钮，第二行来源加标签、与名称左对齐。
     标签与来源原先共用名称和时间之间那一小段，两个以上标签（版本、总台已代定、回过话）就被 .dv-src 的 overflow 截掉，
     来源也被压成一两个字。折成两行后第二行是整行宽，标签与来源都有地方；没有标签的行不动 */
  @media (max-width: 859px) {
    .dv-row:has(.dv-tag) { flex-wrap: wrap; row-gap: 1px; }
    .dv-row:has(.dv-tag) .dv-nm { flex: 1 1 0; }
    .dv-row:has(.dv-tag) .dv-src { order: 1; flex: 1 0 100%; box-sizing: border-box; padding-left: 12px; }
  }
  .dv-sub { margin-top: 4px; }
  .dv-sh { display: flex; align-items: center; gap: 4px; font: inherit; font-size: var(--fs-note); color: var(--vscode-descriptionForeground); cursor: pointer;
    padding: 2px 0; background: none; border: 0; }
  .dv-sb { display: none; padding-left: 12px; }
  .dv-sub.open .dv-sb { display: block; }
  .dv-sub.open .dv-chev { transform: rotate(90deg); }
  /* 两个 header 按钮共用 secondary-button chrome；显式 line-height 让「图标/文字」无关地等高。
     codicon 是单色图标字体，color 继承按钮前景 → 跟随明暗主题 tint（emoji 做不到）。 */
  #newSession, #cleanup { flex: 0 0 auto; cursor: pointer; font-size: var(--fs-ui); line-height: var(--lh-ui);
       padding: 2px 8px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent);
       background: var(--vscode-button-secondaryBackground, #3a3d41);
       color: var(--vscode-button-secondaryForeground, #fff); }
  #newSession:hover, #cleanup:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
  #cleanup { padding: 2px 7px; }
  /* 顶栏右上角（0.11.18）：Ona 到期日 + 版本号，挂在第一行最右端（renderTopBar）。和左边的读数同字号同行高
     （--fs-ui / --lh-ui），主次只靠颜色分：两样都是说明色，到期日按寿命分档时才上黄 / 红。
     margin-left:auto 只吃条和小字长满之后剩下的宽度（flex 先分可伸缩长度、再分 auto 外边距），
     所以它不会把预算条压短；宽度不够时先截的是 .bar-dim（basis 0），然后才轮到金额。 */
  .bars-meta { flex: 0 0 auto; margin-left: auto; display: inline-flex; gap: 12px; white-space: nowrap;
    color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .version { user-select: text; }
  /* 到期日按已用掉的寿命分档着色（renderEnvLifetime）。档位走 tier()，色值同 td.ctx 那三档；
     ok 档就是说明色。前缀是 life- 不是 env-：env-* 是多环境看板（.env-chip / .envbar / .env-N）的命名空间。 */
  .life-exp { cursor: help; }
  .life-exp .life-warn { color: var(--vscode-charts-yellow, #d7ba7d); }
  .life-exp .life-danger { color: var(--vscode-charts-red, #f85149); }
  .life-exp .life-unknown { opacity: .6; }
  .life-exp [data-act] { cursor: pointer; }
  .life-exp [data-act]:hover { text-decoration: underline; }
  /* 环境条（0.11.24）：标签 + 定宽小条，在 data-act 那个 span 里。小条用独立的 .life-bar 不用 .meter ——
     一行布局的 .bars .bar .meter、资源行的 .bar.res .meter 会把 .meter 压到 16px 或 0。填充沿用 .meter-fill 的三档色。 */
  .life-exp .life-lbl { margin-right: 6px; }
  .life-bar { display: inline-block; width: 40px; height: 8px; flex: none; vertical-align: middle; margin-right: 6px;
    border-radius: 4px; background: var(--vscode-progressBar-background, #3334); overflow: hidden; }
  /* 没有预算行、整格挂到资源行时，标签和小条不显示：资源行的三根条要铺满那一行。 */
  .bar.res .life-lbl, .bar.res .life-bar { display: none; }
  /* 红档横幅（0.11.24）：结构同接线告警（.bar-warn），配色换成错误色。 */
  .bar-warn.life-alert { color: var(--vscode-inputValidation-errorForeground, var(--vscode-errorForeground, #f85149));
    background: var(--vscode-inputValidation-errorBackground, rgba(248,81,73,.12));
    border-color: var(--vscode-inputValidation-errorBorder, rgba(248,81,73,.5)); }
  #cleanup .codicon, #newSession .codicon { font-size: var(--fs-icon-btn); line-height: var(--lh-ui); vertical-align: top; }
  #newSession .codicon { margin-right: 4px; }
  #newSession:active, #cleanup:active { transform: translateY(1px); }
  /* 复刻终端 _alloc_widths 的优先级：标题最高、项目次之，窗口变窄时【两者按比例一起缩】
     （不是项目死保完整只让标题受罪）。用 table-layout:fixed + 百分比宽，文本列都可截断。
     状态/数字列定宽（内容短、不该缩）；标题占主份额、项目占次份额，同步收缩。 */
  table { border-collapse: collapse; width: 100%; table-layout: fixed; }
  /* 间距与行高（0.11.5）：同官方会话行的 8px 节奏。格内左右各 4px，相邻两列文字之间正好 8px；
     每行第一格左边、最后一格右边 8px，同官方行的左右内边距。行高固定 18px + 上下 4px = 26px，
     小字号的徽章另设 14px 行高（见 .ctx-pct, .mates 那条），不会把带徽章的行撑高。
     首末格只写单项 padding-left / padding-right，别写 padding 简写：tr.agent-row td、
     tr.none-active td 与它们同特异性，简写会按源码顺序互相覆盖。这两条**必须紧跟在 th, td 之后**：
     380px 那一级靠同特异性、排在后面来覆盖它们。 */
  th, td { text-align: left; padding: 4px 4px; line-height: 18px; white-space: nowrap; }
  tr > th:first-child, tr > td:first-child { padding-left: 8px; }
  tr > th:last-child, tr > td:last-child { padding-right: 8px; }
  /* 数字列表头与数值同向右对齐（数值见 td.num）。 */
  th.num { text-align: right; }
  /* 表头吸顶：滚动 60 行时列名始终可见（webview body 原生滚轮滚动）。
     背景用面板底色盖住下方滚过的行，不透字（0.17.1前用 editor 底色，比列表深一档）。z-index 3 要高过行里的两个定位元素：
     ▸N（.mates，2）和悬停操作条（.row-actions，1）。原来是 1，滚到表头底下一半的行，
     ▸N 一直压在表头上；0.11.6 操作条改成贴整行之后，悬停时它也会压上去。 */
  /* 列名淡一点用文字色，不用 opacity：opacity 连底色一起变透明，吸顶时滚到底下的行会透出来（0.17.1 头部固定后很显眼） */
  th { border-bottom: 1px solid var(--vscode-panel-border); color: color-mix(in srgb, var(--vscode-foreground) 85%, transparent);
       font-weight: 500; font-size: var(--fs-note); position: sticky; top: var(--head-h, 0px);
       background: var(--vscode-panel-background, var(--vscode-editor-background)); z-index: 3; }
  tr[data-link] { cursor: pointer; }
  /* 悬停的底色写在「行底色的叠放次序」那段（0.14.2） */
  /* 三列弹性（同终端 _alloc_widths：标题/项目/分支），窄屏按比例一起缩、都可截断。
     标题主份额，项目次之，分支再次（长名如 feat/contribution-review 能显部分）。
     状态/内存/CPU/活动定宽——内容短或为语义/数值，截断即毁义，不参与收缩。 */
  /* 状态列 0 宽（0.13.0 车道图起各宽度都是；0.11.6 起窄面板就是这样）：圆点画在车道上，见下面「车道图」那段。
     列本身留着，圆点住在它的格子里，十来条状态色与圆点形状规则原样生效。0.13.0 之前宽屏是 6.3em，装圆点 + 状态词。 */
  col.c-state  { width: 0; }
  /* 标题/分支/项目这三条弹性列的百分比**不在这里写死**，由 colgroup() 按当前可见列
     归一化后走 inline style 下发（那儿有为什么必须归一化的实测记录）。这里只留定宽列。
     —— 归一化前它们是 50% / 22% / 20%，隐藏 branch/proj 时会把空出的 42% 白送给
     状态列。别把数字搬回来。 */
  col.c-uuid   { width: 7em; }    /* 定宽：只显短 8 位 hex，不参与弹性收缩 */
  /* 数字列宽 = 常见最大值的宽度 + 格内边距 12px（左 4、右按最后一列的 8 算），13px 字号下余量 0–3px：
     「1024MB」约 48px、「100.0%」约 44px、「100d」约 29px。三列原来共用一个 4.2em，
     是按每格左右各 8px 定的，内存列的四位数会溢出。 */
  col.c-mem    { width: 4.8em; }
  col.c-cpu    { width: 4.5em; }
  col.c-ago    { width: 3.4em; }
  /* —— 车道图：状态文字列去掉，圆点画在它那条车道上 ——
     各宽度都照 0.11.6 起窄面板（<=560px）的做法：状态列收成 0 宽、圆点 absolute 到行里（包含块是 tr.s-row，
     同 .row-actions），标题格按这一块最右那道车道给左内边距（--gut，宿主写在行上）。圆点留在状态格的 DOM 里，
     于是十来条状态色、圆点形状规则，以及「压暗只压文字、不压圆点」那套都原样生效 —— 挪进标题格就得各写一遍，
     而且 tr.idle 压暗标题格的 opacity 会乘到圆点上。
     车道起点 --x0 = 首格外侧内边距（8px，<=380px 收到 4px），车道间距 --lw 11px（0.16.0 起；原来 14px，同原型 lane4.js 的 LW，
     编排会话段展开plan时标题被推到一百三十多像素，owner 嫌线占得太宽；11px 时圆点之间还剩 3px）。
     第0道的圆点 left 8、右缘 16，标题起点 22：中间 6px（0.11.12 owner 要求从 8px 收到 6px）；每多一道车道右移 11px。
     垂直：top 10，圆点中心落在 14px。行高 26px 的几何中心是 13，但标题文字的墨迹中心更低，按 13 放
     看着偏高（owner 截图指出）。墨迹中心随字体和缩放变：owner 的截图（1.25 倍屏）里中文比 13 低约 1.3px、
     拉丁小写低约 2.5px；Edge 无头同一套字体实测，中文在 1 / 1.25 / 1.5 / 2 / 4 倍下是 13.0–14.0。
     第一版取 15（top 11），独立复核实测在 100% 缩放下比中文低 2px，偏差和原来一样大、只是方向反了；
     14 在各倍数下离中文中心都不超过约 1px。
     ⚠️ display:none 会把 .st-txt **整个移出无障碍树**，读屏软件读不到它 —— 状态信息靠圆点上那个 title
     和标题后面的字形（.t-flag）撑着，两样都是必需的兜底，不是装饰。
     【为什么光有圆点不够】2026-09-06 实测被咬：一个屏幕上明明摆着
     "Allow write to …? 1 Yes / 2 No" 的会话，看板那行是绿点，用户据此以为不用管。
     圆点只有颜色 + 实/空心两个维度，而"该你动手"有五个状态，红/橙各带两态、
     TAKEOVER 干脆无色——**信息量根本不够**。
     字形一个字宽、九态各不相同，且不动任何一个颜色；它是私用区码点，读屏念出来是乱码，所以 aria-hidden。
     0.11.12 起 .t-flag 挪到标题文字后面：画在最前面时带字形的行标题被推右约 18px，一列标题参差不齐。
     ⚠️ 本段在模板字符串里，注释**不能用反引号**——会当场截断模板串（已踩）。 */
  #board { position: relative; --x0: 8px; --lw: 11px; }
  table tr > td.state, table tr > th.th-state { padding: 0; }
  th.th-state { font-size: 0; }
  td.state .st-txt, td.state .st-blind { display: none; }
  tr.s-row td.state .dot { position: absolute; left: calc(var(--x0) + var(--tree-indent, 0px) + var(--lane, 0) * var(--lw)); top: 10px; margin: 0; }
  table tr > td.title { padding-left: calc(var(--x0) + var(--tree-indent, 0px) + 14px + var(--gut, 0) * var(--lw)); }
  table .th-state + th { padding-left: var(--x0); }
  /* 内联展开的子 agent 行：比它挂着的那一行的标题再缩 16px（--gut 由 webview 从那一行抄过来）。 */
  table tr.agent-row > td.title, table tr.agent-row.link > td, table tr.agent-row.more > td,
  table tr.agent-row.setup > td, table tr.agent-row.loading > td { padding-left: calc(var(--x0) + var(--tree-indent, 0px) + 30px + var(--gut, 0) * var(--lw)); }
  .t-flag { display: inline-flex; flex: 0 0 auto; align-items: baseline; margin-left: 6px; margin-right: auto; }
  .t-flag .st-icon { font-size: var(--fs-icon); position: relative; top: 1px; }
  /* 字形紧贴标题文字（0.11.12 第二版，owner 指出）：.title-txt 是 flex-grow 1，会把后面所有东西推到格子右端，
     第一版挪到标题后面的字形于是落在了 worktree 徽章左边、离标题很远。有字形的行标题不再伸展，
     由字形的 margin-right:auto 吃掉剩余宽度 —— 字形贴着标题、徽章照旧靠右。没有字形的行不变。 */
  td.title:has(> .t-flag) > .title-txt { flex-grow: 0; }
  @media (max-width: 560px) {
    .wk .codicon { display: none; }   /* 归属标记去掉图标省宽度（0.12.0） */
  }
  /* UUID 列窄于 420px 时收成 0 宽（同状态列的收法），宽度还给标题。 */
  @media (max-width: 420px) {
    .env-colhead, .env-colhead-dot, .env-colhead-rest { display: none; }
    col.c-uuid { width: 0; }
    table tr > td.uuid, table tr > th.th-uuid { padding: 0; font-size: 0; }
    /* 编排会话里的plan行：「几个没了结」让给plan名（0.14.0），悬停提示里照有 */
    .pj-meta { display: none; }
  }
  @media (max-width: 380px) {
    .wk.also { display: none; }
    #board { --x0: 4px; }
    tr > th:first-child, tr > td:first-child { padding-left: 4px; }
    tr > th:last-child, tr > td:last-child { padding-right: 4px; }
    /* 顶栏同步瘦身。上面 .bar-val 那条已经保证「不会横向滚」；进度条本来就只吃文字剩下的宽度，
       不用再单独压。「新会话」按钮只留 + 图标（文案有 title 兜底，见 act.newSessionTip）。 */
    #newSession .btn-txt { display: none; }
    #newSession .codicon { margin-right: 0; }
    /* 摘要放不下词：只留圆点 + 数，词在悬停提示里（renderSummary）。 */
    .sum-lbl { display: none; }
    .sum-chip + .sum-chip { margin-left: 8px; }
  }
  /* 顶栏资源行（cpu / ram / disk 合一行，0.11.6）。每项一个 .mini：标签 + 条 + 百分比，
     「已用 · 可用」在这一项的 title 里。
     .mini 是 display:contents：三项的九个子元素直接排在 .bar.res 这一层，三根条才能平分剩余宽度、
     一样长（.mini 自己当 flex 项的话，标签宽的那一项条就短）。悬停提示照样认 .mini 的 title ——
     它还在 DOM 里，只是不出盒子。
     对齐：第一项的标签沿用基础的 36px 定宽、间距沿用 .bar 的 8px，于是 cpu 条的左缘和 token 条的
     左缘在同一条竖线上；后两项的标签按内容宽，左边多空 8px 当项间距。
     百分比定宽（3.6ch，装得下「99%」）、右对齐：cpu 每拍都在跳，不定宽的话三根条会跟着伸缩；
     右对齐让最后一项的数字收在右边缘，和上一行对齐。 */
  .bar.res .mini { display: contents; }
  .bar.res .mini + .mini .bar-label { flex: 0 0 auto; margin-left: 8px; }
  .bar.res .meter { flex: 1 1 0; min-width: 0; max-width: none; }
  .bar.res .bar-val { flex: 0 0 auto; min-width: 3.6ch; text-align: right; }
  /* 窄屏：两行的间距一起收到 6px（一起收，两根条的左缘才继续对齐），项间距 8 -> 4，
     300px 宽的侧边栏里三根条还有约 22px。再窄到 260px 以下条已经挤成 0，干脆不画，
     只留三组「标签 百分比」，免得资源行把整页顶出横向滚动条。 */
  @media (max-width: 380px) {
    .bar { gap: 6px; }
    .bar.res .mini + .mini .bar-label { margin-left: 4px; }
  }
  @media (max-width: 260px) {
    .bar.res .meter { display: none; }
    .bar.res .mini:first-child .bar-label { flex: 0 0 auto; }
  }
  /* 宽面板（>560px，panel 在底栏时）：预算行和资源行拍平成一行，token 在最左（0.11.12）。
     两个 .bar 改 display:contents，token 的子元素和 cpu / ram / disk 的九个子元素直接排在
     .bars 这一层。四根条用同一条规则（最长 120px、最窄 16px），一样长、**不铺满**：
     一整行的长度因此有上限（约 1290–1430px，看小字多长：两工具拆分约 1300、三工具约 1420；0.11.24 右上角加了环境条、金额去掉「= X%」，
     净长约 30px，数字按此平移），底栏再宽，右边留空，
     条不会跟着无限拉长（owner 要的）。
     cpu 的标签不再和上一行的 token 标签对齐，改成和 ram / disk 一样按内容宽、左边空 8px 当项间距。
     .bar-dim 在这里封顶到内容宽（max-width: max-content）：不封的话四根条到顶之后剩下的宽度全给它，
     它会把 cpu / ram / disk 推到最右边。
     **一行时剩下的宽度先给 .bar-dim、再给条**（grow 1000:1，owner 选的；和两行时的先后相反）：第一版条优先，
     「· 今日 …」要等四根条都长满 120px 才露出来，底栏 900px 以下根本看不到，owner 要的就是常显这段。
     分界线和会话表的窄屏降级是同一条（<=560px 算侧边栏）：第一版是 720，底栏在笔记本上常常只有
     600 多像素宽（右侧栏开着时），于是底栏里也是两行，owner 指出来了。分界放低之后，561px 时一行装不装得下：
     四根条缩到 16px、.bar-dim 截没，真账单三位数金额整行约 540px，装得下（实测 561px 一字不截）；0.11.18 去掉「估算」
     标签后估算态四位数金额在 561px 也装得下。右上角的到期日和版本号会再占一截，561–759px 之间按阈值逐项藏，
     见下面「右上角那一格的让位」。
     代价是底栏窄时四根条短：条最窄 16px，小字全显示之后剩下的才分给条。
     ⚠️ 必须排在上面 .bar.res 那几条之后：.mini + .mini .bar-label、.bar.res .meter 与这里的选择器同特异性，
     靠源码顺序定胜负。 */
  @media (min-width: 561px) {
    .bars { flex-direction: row; align-items: center; gap: 8px; }
    .bars > .bar { display: contents; }
    .bars .bar .meter { flex: 1 1 0; min-width: 16px; max-width: 120px; }
    .bars .bar .pool-bar .meter { flex: 0 100000 40px; width: 40px; min-width: 14px; max-width: 40px; }
    .bars .bar-dim { flex: 1000 1 0; max-width: max-content; }
    .bars .bar.res .mini .bar-label { flex: 0 0 auto; margin-left: 8px; }
    /* 右上角那一格：.bar 拍平之后它和资源行的九个子元素同在 .bars 这一层，order 把它排到整行最右。 */
    .bars .bars-meta { order: 1; }
    .bars.bars-billing { flex-wrap: wrap; }
    .bars-billing > .bar { display: flex; }
    .bars-billing > .bar.res { flex: 1 1 280px; min-width: 280px; }
    .bars-billing .bar.res .meter { min-width: 8px; }
  }
  /* 右上角那一格的让位（0.11.18，按四位数估算金额中英两种文案实测；规则见 docs/DESIGN.md §顶栏布局）。
     它不参与 flex 伸缩，宽度不够时按固定阈值逐项藏，金额才不被截。阈值是视口宽，两行（≤560px）与
     一行（>560px）分开量，因为一行时左边多了资源行的九样东西：
       日期半句（.life-date）：≤759px 都藏。两行时本来就放不下；一行时中文 720px、英文约 730px 起才装得下。日期在悬停提示里。
       版本号：两行 ≤380px 藏（340px 起装得下，余量留给更长的金额），一行 561–639px 藏。
       环境条的标签与小条（0.11.24）：两行 ≤380px 藏，一行 561–699px 藏，规则在下面。
       绿档「剩N天」：两行 ≤300px 藏，一行 561–579px 藏。黄 / 红档与「到期日？」任何宽度都显示：快到期正是
       这一格存在的理由，owner 2026-10-17 选的。当时的代价是这两段里金额会被截（一行 561px 约 15px，两行 260px
       约 20px、240px 约 40px）；0.11.24 金额去掉「= X%」之后重测，中英四位数估算金额在 240–960px 都不再被截。
     格子里的东西全藏了就整格藏：空的 .bars-meta 还会占 .bar 的一个间距，240px 时就是那 6px 把金额截掉的。 */
  @media (max-width: 759px) { .life-date { display: none; } }
  /* 「各环境」块的窄面板让位（0.59.0；排在基础规则与顶栏前几个窄屏块之后，narrow-panel.test.ts 按首个块找锚点）。
     ≤560px（侧边栏）：负载让位（上面一行是本机的，对端的在悬停里），到期只留黄、红两档；
     ≤380px 列距收到 6px（同顶栏其他行）；≤300px 线槽也让位，只留「在跑/可接」。 */
  @media (max-width: 560px) {
    .env-grid { grid-template-columns: 6px max-content max-content max-content max-content minmax(0, 1fr) max-content; }
    .env-load { display: none; }
    .env-life .lf-ok, .env-nocx { display: none; }
    .env-life .lf-long { display: none; }
    .env-life .lf-short:not(.lf-ok) { display: inline; }
    .env-slots.hot > i { display: none; }
    .env-hot { display: inline; }
    .env-legend { display: none; }   /* 图例让位：颜色的说明在「各环境」标签的悬停里 */
    .env-slots > i { width: 5px; }
  }
  @media (max-width: 380px) { .env-grid { column-gap: 6px; } }
  @media (max-width: 300px) {
    .env-grid { grid-template-columns: 6px max-content max-content max-content minmax(0, 1fr) max-content; }
    .env-slots { display: none; }
    .env-ts { grid-column: span 1; }
  }
  /* 容器负载视图（0.74.0）的窄面板让位，排在上面「各环境」块的让位之后。侧栏（≤560px）负载不让位、只收掉小条留数字：看负载是这一块存在的理由；≤300px线槽让位后少一列 */
  @media (max-width: 560px) { .env-load-grid .env-load { display: inline-flex; gap: 6px; } .env-load-grid .env-meter { display: none; } }
  @media (max-width: 300px) { .env-grid.env-load-grid { grid-template-columns: 6px max-content max-content max-content minmax(0, 1fr); } }
  /* 再窄：磁盘只在黄、红档留着（它的读数在行悬停里），≤340px收掉CPU、内存的标签只留百分比 */
  @media (max-width: 420px) { .env-load-grid .env-disk.t-ok { display: none; } }
  @media (max-width: 340px) { .env-load-grid .env-mini .bar-label { display: none; } }
  @media (max-width: 380px), (min-width: 561px) and (max-width: 639px) {
    .bars-meta .version { display: none; }
    .bars-meta:not(:has(> .life-exp)) { display: none; }
  }
  @media (max-width: 300px), (min-width: 561px) and (max-width: 579px) {
    .bars-meta:has(> .life-exp > .life-ok) { display: none; }
  }
  @media (min-width: 561px) and (max-width: 639px) { .bars-meta .version { display: none; } }
  /* 两根池条时右上角更早让位（0.65.0，.bars-multi 只在顶栏画两根池条时才有）：一行（≥561px）里两段金额比一根条多占约160px，
     实测（中文，逐档量到金额不被截）：版本号 ≤719px 藏（单池是 ≤639px）、绿档「剩N天」≤639px 藏（单池是 ≤579px）、
     到期日的标签与小条 ≤859px 藏（单池是 ≤380px 与 561–699px；450px 时它不藏，金额只剩不到1px余量，被省略号截掉）、日期半句 ≤859px 藏（单池是 ≤759px）。860px 起整行装得下。
     黄 / 红档照旧任何宽度都显示。两行（≤560px）里 430px 起金额不被截。 */
  @media (min-width: 561px) and (max-width: 719px) { .bars-multi .bars-meta .version { display: none; } }
  @media (min-width: 561px) and (max-width: 639px) { .bars-multi .bars-meta:has(> .life-exp > .life-ok) { display: none; } }
  @media (max-width: 859px) { .bars-multi .life-exp .life-lbl, .bars-multi .life-exp .life-bar { display: none; } }
  @media (min-width: 760px) and (max-width: 859px) { .bars-multi .life-date { display: none; } }
  /* 环境条的标签与小条（0.11.24）：两行 ≤380px 藏，一行 561–699px 藏，藏了就是原来那行字。一行时实测
     （中英、四位数估算金额）到 660px 金额还会被截、670px 起不截，留 30px 余量取 700；两行 381px 起不截。 */
  @media (max-width: 380px), (min-width: 561px) and (max-width: 699px) {
    .life-exp .life-lbl, .life-exp .life-bar { display: none; }
  }
  @media (min-width: 561px) and (max-width: 579px) { .bars-meta .life-exp:has(> .life-ok) { display: none; } }
  td.title, td.proj, td.branch { overflow: hidden; text-overflow: ellipsis; }
  /* UUID 格：等宽字体便于比对，点击即复制（data-act 已 stopPropagation，不触发整行跳转）。 */
  td.uuid { font-family: var(--vscode-editor-font-family, monospace); opacity: .75; cursor: copy; white-space: nowrap; }
  td.uuid:hover { opacity: 1; text-decoration: underline; }
  td.state { white-space: nowrap; overflow: hidden; }
  /* 行内操作图标：默认隐藏，hover 整行才浮现在标题列右缘（盖住标题尾部，背景遮一下）。
     图标本身 stopPropagation（见脚本），点它不触发整行跳转。 */
  /* 标题格改 flex：让 .title-txt 独占可伸缩的那一份、三个徽章各自 flex:0 0 auto。
     （0.11.12 起窄屏下带字形的行例外：伸缩的那一份交给字形的 margin-right:auto，见 560px 块。）
     【2026-08-29 必须这么改】原来是普通 inline 流，让位机制（下面那条 max-width）
     **只约束 .title-txt**，徽章跟在它后面不受约束 —— worktree 行的 .wt 一长，
     .mates 就被推到 hover 浮出的 .row-actions 底下。以前那只是"看不清"，
     而现在 .mates 是下钻协作树的**唯一入口**，被盖住就等于点不到。 */
  td.title { display: flex; align-items: baseline; min-width: 0; }
  /* 远端源状态条（顶栏）。ok 用环境色、warn 橙、bad 红；点就是竖杠同色系，一眼对应。 */
  .envbar-row { gap: 6px; flex-wrap: wrap; }
  .env-chip { display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-note);
    padding: 0 6px; border-radius: 9px; opacity: .85;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .env-chip .env-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  /* 颜色条数 == MAX_SOURCES（现为 2）。多一条是死规则，少一条是静默画不出杠。
     要加第 3 个远端环境，这里和下面 .envbar 那组要一起加回 env-3。 */
  .env-chip.env-1 .env-dot { background: var(--vscode-charts-blue); }
  .env-chip.env-2 .env-dot { background: var(--vscode-charts-green); }
  .env-chip.warn .env-dot { background: var(--vscode-charts-yellow); }
  .env-chip.bad  .env-dot { background: var(--vscode-charts-red); }
  .env-chip.bad { opacity: 1; }
  /* 环境色竖杠。3px 宽度是**复刻固件已服役的设计**（cc_display_multi.ino 里那句
     fillRect(2, yy+3, 3, ROW_H-6, envColor) 连宽度都一致），不是新发明。
     flex:0 0 auto 是硬要求：被压缩掉 3px 就等于这条信息没有了。
     它插在 .title-txt **之前**，而现有 6 个徽章全在其后 —— 这是新形状，不要跟着挪。
     ⚠️ 本段整个 CSS 住在一个模板字符串里，注释里**不许出现反引号**，会提前闭合它。 */
  .envbar { flex: 0 0 auto; display: inline-block; width: 3px; align-self: stretch;
    min-height: 1em; margin-right: 6px; border-radius: 1px; }
  /* ⚠️ **必须用 .envbar 限定**。写成裸的 .env-1 会同时命中顶栏 chip（它也带 env-N），
     特异性相同、排在 .env-chip 之后 ⇒ 把药丸底色染成饱和图表色，而 ok 档的圆点正好
     也是那个色 —— **点和底同色，完全看不见**，「点就是竖杠同色系」这条信息在最常见的
     那一档整个丢失。⚠️ check-css-orphans **不扫本目录**（它的 SRC 是 apps/community-site），
     这类问题没有任何机器看得见。 */
  /* 同上：条数跟着 MAX_SOURCES 走，两组颜色必须一起改。 */
  .envbar.env-1 { background: var(--vscode-charts-blue); }
  .envbar.env-2 { background: var(--vscode-charts-green); }
  /* 远端行：整行略压暗一档。它点不开、没有行内动作，视觉上也该跟本机行有区别，
     否则用户会去点。**不动状态色** —— 状态语义两边是同一套。 */
  tr.remote td.title .title-txt { opacity: .85; }
  /* 陈旧源：整行压暗 + 竖杠去饱和。它**还在表上**，只是在说「这是最后一次取到的」——
     比让行凭空消失诚实（消失会被读成「那边的会话结束了」，那是一句假话）。 */
  tr.stale { opacity: .55; }
  tr.stale .envbar { filter: grayscale(1); }
  .title-txt { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; }
  /* 搜索靠你说过的话命中的行（0.25.0）：标题格折成两行，第二行是那句话。order 把它排到所有徽章后面，
     flex-basis 100% 让它独占一行；超长截成省略号（后端已截到命中词前后各约40字，见 said_snippet）。 */
  tr.said-hit > td.title { flex-wrap: wrap; row-gap: 1px; }
  .said { order: 1; flex: 0 0 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: var(--fs-note); color: var(--vscode-descriptionForeground); }
  /* 子智能体角标 ▸N —— **可点，就是协作树入口**（不是纯展示，故给 pointer + hover 反馈）。
     两态：跑完是次级前景色的 ▸5；还在跑加 .live 走绿色（呼应 RUN 态）。
     跑完那态 0.11.5 起不再用蓝色：本机 29 行里 19 行挂着它，一列蓝字压过了真正在跑的那几个。
     仍然常驻（0.7.0 的决定：回看一次跑完的扇出正是最该看见的场景），只是退到背景里。
     tabular-nums 对齐。z-index 让它画在 hover 浮出的操作条**之上** —— 所以它一直
     点得到，之前那次的问题是**视觉压字**（角标叠在图标上糊成一团），不是点不到。 */
  .mates { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); font-weight: 600;
    font-variant-numeric: tabular-nums; opacity: .85; cursor: pointer; position: relative;
    z-index: 2; padding: 0 3px; border-radius: 3px;
    color: var(--vscode-descriptionForeground); }
  .mates:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #ffffff1a); }
  /* 展开态：角标本身要看得出"这一行是打开的"，否则滚动一屏后不知道哪几行展开着。 */
  .mates.open { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #ffffff1a); }
  /* 内联展开的 agent 行：**刻意做得比会话行弱**（缩进 + 小字 + 弱化），
     一眼看得出是从属关系而不是又冒出几个会话 —— 用户最初的困惑正是"会话太多"。 */
  tr.agent-row td { padding-top: 1px; padding-bottom: 1px; font-size: var(--fs-note); line-height: 16px; opacity: .75; }
  tr.agent-row .atype { font-family: var(--vscode-editor-font-family); margin-right: 6px;
    color: var(--vscode-charts-purple, #b180d7); }
  tr.agent-row .adesc { opacity: .85; }
  tr.agent-row .atok { margin-left: 8px; opacity: .6; font-variant-numeric: tabular-nums; }
  tr.agent-row.link td, tr.agent-row.more td { cursor: pointer;
    color: var(--vscode-textLink-foreground); }
  tr.agent-row.link td:hover, tr.agent-row.more td:hover { text-decoration: underline; }
  tr.agent-row.setup td { opacity: .7; white-space: normal; }
  .adot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 6px;
    background: var(--vscode-descriptionForeground); }
  .adot.run { background: #89d185; }   /* 与 .s-RUN 同色，见那条注释 */
  .adot.stopped_awaiting { background: var(--vscode-charts-orange, #d18616); }
  .adot.dispatched { background: var(--vscode-charts-purple, #b180d7); }
  .adot.terminal { background: var(--vscode-descriptionForeground); opacity: .5; }
  .mates.live { color: #89d185; opacity: 1; }  /* 与 .s-RUN 同色，见那条注释 */
  /* worktree 徽章：这一行住在哪个 worktree。做成徽章而不是单开一列——60 行里通常只有
     两三行有值，一整列换 3% 的信息密度不划算，而面板窄到标题已经在截断了。
     形态跟 ▸N / ↻ 同一套语言（贴在标题后、弱化、hover 出全文），不是新概念。 */
  /* 让位顺序（0.11.12，owner 要的）：面板变窄时**先压 worktree 名、最差只剩图标，然后才压标题**。
     做法是 flex-shrink 的权重：标题 .title-txt 是 1，这里是 1000 —— flex 收缩按「shrink × 基准宽」分摊，
     于是缺口几乎全由徽章先吃，吃到 min-width（只剩图标那 12px：10px 字形 + 2px 间距）才轮到标题。
     图标是不缩的 flex 项、名字在 .wt-txt 里单独截断：图标和名字同在一个截断盒子里的话，
     省略号会连图标一起换掉。 */
  .wt { display: inline-flex; align-items: baseline; flex: 0 1000 auto; min-width: 12px; margin-left: 6px;
    font-size: var(--fs-note); opacity: .5; white-space: nowrap; overflow: hidden; max-width: 12em;
    color: var(--vscode-charts-blue, #75beff); }
  .wt-txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  /* max-width + 省略号是必要的，不是装饰：徽章原先只有 2/60 行有（出生在 worktree 的），
     改成也认「在哪棵树干活」之后是 17/60。下面那条注释里记的「超长 worktree 名会压上
     行内按钮」从偶发变常态。0.11.6 起悬停时按钮条整列盖住最右边的数字列、只在尾部列放不下时才从标题让位（见 .row-actions 那段）。
     （注意：这整块 CSS 在模板字符串里，注释里**不能出现反引号**，会截断字符串。） */
  .wt .codicon { flex: 0 0 auto; font-size: inherit; vertical-align: baseline; margin-right: 2px; }
  /* transcript 住在别处 → 菜单里有 ⤵ 嫁接。换个色让「图标 ↔ 菜单项」的对应看得见。 */
  .wt.graft { color: var(--vscode-charts-orange, #d18616); opacity: .62; }
  /* 住在别处（0.45.0）：点它到那个文件夹的窗口里开。找不到文件夹时再弱一档，悬停说清楚为什么打不开。 */
  .wt.away { color: var(--vscode-charts-purple, #b180d7); opacity: .7; }
  .wt.away.unk { opacity: .42; }
  /* 行内操作条（✓ / ✎ / 归组 / …）：悬停整行才浮出，贴着**整行**的右边缘，不挤标题。
     它占的那几列整列换成按钮 —— 同官方侧边栏悬停时整个时间列换成按钮（0.11.6）。
     定位基准是 tr.s-row（position:relative），不是标题格：DOM 仍放在标题格里（事件委托、
     closest 解 sid 都不变），包含块在标题格之外，所以标题格的 overflow:hidden 裁不到它。
     z-index:1 是必需的：td.num 的 opacity .8 会自成层叠上下文，不加的话数字压在按钮上、点击也被它截走。
     吸顶表头 th 的 z-index 必须比它和 .mates 都大（见 th 那条）。
     不给按钮条铺底色：0.11.6 第一版拿 list.hoverBackground 铺渐变去遮数字，而不少主题里这个色是
     半透明的，数字透过来和图标叠在一起，图标反而看不清。现在是把底下那几格的内容直接藏掉（见 td.cov）。
     不做淡入：数字是瞬间藏的，按钮若淡入，中间会空白一下。
     ⚠️ 本段在模板字符串里，注释中一个反引号都不许出现。 */
  tr.s-row { position: relative; }
  .row-actions {
    position: absolute; right: 4px; top: 50%; transform: translateY(-50%); z-index: 1;
    display: inline-flex; gap: 2px; opacity: 0;
  }
  tr[data-link]:hover .row-actions { opacity: 1; }
  /* 被按钮条盖住的格子（renderRow 按 hoverCover() 标 cov）：悬停时整格内容藏掉，行底色照常。
     不能直接 visibility:hidden 藏 td：Chromium 里那一格的行底色会跟着消失，点击也落到 table 上、
     打不开会话（无头 Chromium 实测）。所以是格子文字透明、子元素 visibility:hidden。
     盖住的格子点下去和点标题一样打开会话（同官方点时间列那块），所以光标也跟整行走。 */
  tr[data-link]:hover > td.cov { color: transparent; cursor: inherit; }
  tr[data-link]:hover > td.cov * { visibility: hidden; }
  /* 标题让位：只有标题后面的定宽列全盖上也放不下按钮条时才让，让出差额。
     差额由 renderTable 按当前可见列算好（hoverCover()），差额大于 0 时表上带 class yield
     和内联的 --hover-pad。例：只开 ctx + cost 时整列盖住这两列（约 146px），不让；三列都开时
     ago + cost 只有 104px，ctx 也一起盖；只留 ago 时盖住它、标题再让 66px；标题是最后一列时
     让满 110px（HOVER_ACTIONS_PX）。
     为什么还要让：按钮条一旦落到标题格上，.wt / .mates 这几个徽章按 flex 流排、不受标题文本
     的省略号约束 —— ▸N 会正好落在浮出的图标底下。▸N 是下钻协作树的
     唯一入口，糊掉就等于找不到。给 td.title 加 padding-right 是从容器层面预留。
     诚实边界：padding 不是硬裁剪 —— 标题被压到 0 宽之后徽章仍会溢出进这块区域。 */
  table.yield tr[data-link]:hover td.title { padding-right: var(--hover-pad); }
  .act {
    cursor: pointer; padding: 1px 4px; border-radius: 3px; font-size: var(--fs-icon);
    opacity: .7; user-select: none;
  }
  .act:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #ffffff1a); }
  /* 行内按钮 24×24（0.11.5，WCAG 2.5.8 的最小点击区；原来 22×18）。盒模型写全：.act 的
     padding 1px 4px 不清掉的话，按钮实际是 32×26。只限 .row-actions，组头的 .grp-actions 不动。 */
  .row-actions .act { box-sizing: border-box; width: 24px; height: 24px; padding: 0;
    display: inline-flex; align-items: center; justify-content: center; }
  .act .codicon { font-size: var(--fs-icon-btn); vertical-align: middle; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; opacity: .8; }
  td.state { font-weight: 600; white-space: nowrap; }
  /* 红绿灯圆点：CSS 画的固定尺寸圆（不用 ●/○ 字形，避开字体偏小问题），
     8px，同官方侧边栏（0.11.6 之前是 7px）。实心 = currentColor 填充（继承 .s-<STATE>）。
     灰点看着比彩色点小一圈不是尺寸不同：灰点是次级前景色 40% 不透明度，和底色只差约 46 级亮度，
     抗锯齿的那一圈边几乎融进底色。7px 时用户截图实测，绿点 45 个像素清晰可见、灰点只有 29 个；
     官方 8px 的灰点是 44 个，和原来的绿点一样大。所以改的是尺寸，不是给灰点单独放大。
     inline-block + 垂直居中对齐文字。

     ## 0.10.0 起圆点的形状说「开在哪」，与官方侧边栏一致
       实心 在本窗口开着
       空心环 .ring 不在本窗口：在别处运行（终端、另一个 VS Code 窗口……），tooltip 说在哪；
                     哪都没在跑的停着态也画灰环（0.13.0 起缩小的暗点，0.14.1 起和「停在别处」同一个样子，
                     8px 与 6px 只差 2 像素，用户看成没对齐；形状只说在不在本窗口，tooltip 写「没有进程」）
       橙 .unread 跑完了你还没看（官方 unread）
       灰 .idle 停着、开在本窗口或别处、或哪都没在跑（官方 idle：次级前景色 40%）
     **圆点的不透明度只由它自己的类决定**：下面那几条压暗行的规则一律不碰 td.state 与 tr
     本身，只压文字（.st-txt 与别的格）。压在祖先上会一路乘下来 —— 冷行的橙点会剩 0.3、
     冷行的环几乎看不见。
     ⚠️ 选择器一律写成 td.state .dot.<类>：基础规则 td.state .dot 是 (0,2,1)，裸写 .dot.unread
     是 (0,2,0)，会输。 */
  td.state .dot {
    display: inline-block; box-sizing: border-box; width: 8px; height: 8px;
    border-radius: 50%; margin-right: 6px; vertical-align: middle;
    position: relative; top: -1px; background: currentColor;
  }
  /* box-sizing:border-box 让描边画在 8px 之内 → 环与实心外径一致（否则 border 外扩变大） */
  td.state .dot.ring { background: transparent; border: 1.5px solid currentColor; }
  td.state .dot.idle { color: var(--vscode-descriptionForeground); opacity: .4; }
  td.state .dot.unread { background: #d97757; color: #d97757; opacity: 1; }
  /* 配色与官方 Claude Code 侧边栏一致（0.9.0）。官方侧边栏的颜色写死、不随主题：
     running #89d185、waiting #3b82f6、unread #d97757（Claude 橙）、idle = 次级前景色 40% 不透明度，
     failed 用错误前景色。两个界面是对着看的，同一个颜色在两边得是一个意思，所以：

       运行 RUN                         = running 绿
       等授权 AWAIT_PERM、提问框开着     = waiting 蓝（同色同义，窄面板靠字形分钥匙和铃铛）
       接管 TAKEOVER、待答 PENDING       = idle：只给圆点上灰（.dot.idle），状态文字仍是默认色
       跑完了你还没看                    = unread 橙（.dot.unread，见上面那段）
       已中断 INTERRUPTED               = 错误前景色（官方 failed）

     官方没有、鸡排哥独有的两态 —— 卡住? STALLED、无响应 THINKING_STALL —— 同用警告色：两者
     都是「活着但安静得可疑，去看一眼」。原先用的红与橙都让了出去：红此后只留给已中断
     （确定坏了），橙在官方是「跑完了你还没看」，同一个颜色不能在两个面板上是两个意思。

     ## 为什么接管只染圆点，而且是灰

     2026-09-02 把 TAKEOVER 从暖色警示里摘了出来：实测 139 个会话里它占 132 个（95%），
     把 95% 的行涂成警示色等于没有警示色。官方给的答案是同一个方向 —— idle 是压暗的灰点。
     所以状态文字照旧不上色（.s-TAKEOVER 的 td.state 仍然没有颜色规则，别顺手补回来），
     只给圆点上官方 idle 的灰。圆点、字形、文字共用 td.state 的颜色，于是灰色必须写在
     圆点上；0.10.0 起由圆点函数直接输出 .dot.idle（停着的四态才有），不再按状态写选择器
     —— 原来那条「.s-TAKEOVER:not(.asking) td.state .dot:not(.hollow)」会把未读的橙点也压成
     40% 的灰。 */
  .s-INTERRUPTED td.state { color: var(--vscode-errorForeground, #f85149); font-weight: 700; }
  .s-THINKING_STALL td.state { color: var(--vscode-editorWarning-foreground, #cca700); font-weight: 600; }
  .s-STALLED   td.state { color: var(--vscode-editorWarning-foreground, #cca700); }
  .s-AWAIT_PERM td.state { color: #3b82f6; }
  /* 【有个框开着等你答】TAKEOVER 的子集，与等授权同为官方的 waiting，同一个蓝。
     ⚠️ 选择器带 .s-row 提权，否则它跟 .s-* 同级、靠源码顺序决胜负，
     将来谁在下面补一条 .s-TAKEOVER 就会把它盖掉。 */
  tr.s-row.asking td.state { color: #3b82f6; font-weight: 600; }
  /* RUN = 官方 running 的 #89d185，写死不随主题（官方就是写死的）。这条走过三版：
       ① 原本 charts-yellow（Dark Modern 里 #d7ba7d，偏灰的土黄）跟隔壁 TAKEOVER 的
          charts-orange 在 7px 圆点上几乎分不开 —— 而看板绝大多数行正是这两态。
       ② 2026-08-31 换成 terminal.ansiBrightYellow（#f5f543）把色相拉开，代价是
          那个黄**过于刺眼**，一屏里最不需要你操心的那几行反而最抢眼。
       ③ 2026-09-02 换成 charts-green，Dark Modern 下正好就是 #89d185；0.9.0 起写死成官方值，
          浅色主题下也与官方侧边栏一致。
     RUN 是**唯一不需要你动手**的活跃态，用冷色正好把它从警示色里摘出去。
     ⚠️ 上面 .adot.run 与 .mates.live 是**刻意呼应 RUN 态**的，改这里必须一起改，
     否则同一件事（还在跑）会在三个地方显示成两种颜色。
     ⚠️ 不要顺手把 .meter-fill.warn / td.ctx .ctx-warn 也换掉 —— 那两处是"预算/上下文
     用量告警档位"，跟 RUN 态无关。 */
  .s-RUN       td.state { color: #89d185; }
  /* 窄屏标题格里的字形与「?」（.t-flag，见 renderRow）跟状态格同色。它不在 td.state 里，继承不到
     上面那几条，只能各写一遍：**改上面任何一个状态色，这里同步改**（narrow-panel.test.ts 逐个比对）。 */
  .s-INTERRUPTED .t-flag { color: var(--vscode-errorForeground, #f85149); font-weight: 700; }
  .s-THINKING_STALL .t-flag { color: var(--vscode-editorWarning-foreground, #cca700); font-weight: 600; }
  .s-STALLED .t-flag { color: var(--vscode-editorWarning-foreground, #cca700); }
  .s-AWAIT_PERM .t-flag { color: #3b82f6; }
  tr.s-row.asking .t-flag { color: #3b82f6; font-weight: 600; }
  .s-RUN .t-flag { color: #89d185; }
  /* 压暗只压文字，不压圆点（见圆点那段注释）：td.state 与 tr 本身一律不设 opacity。 */
  .s-UNKNOWN td.state, .s-DONE td.state { font-weight: 400; }
  .s-UNKNOWN td.state .st-txt, .s-DONE td.state .st-txt,
  .s-UNKNOWN .t-flag .st-icon, .s-DONE .t-flag .st-icon { opacity: .5; }
  /* 冷 / 静音的行整体弱化，但状态色还在——你仍看得出它停在哪一步 */
  tr.tucked td.state { font-weight: 400; }
  tr.tucked td.state .st-txt, tr.tucked .t-flag .st-icon { opacity: .55; }
  tr.idle td:not(.state) { opacity: .55; }
  tr.idle:hover td:not(.state), tr.idle:hover td.state .st-txt,
  tr.idle:hover .t-flag .st-icon { opacity: 1; }
  .empty { opacity: .6; padding: 12px; }
  tr.none-active td { opacity: .5; padding: 8px; font-style: italic; }
  /* 搜索框边敲边筛（applyFilter）。!important 是有意的：组收起 / 链收起把 display 写在行内样式上，
     筛选要压过它们 —— 折叠组里的匹配照显，点组头也冲不掉筛选；摘掉 class 即复原。 */
  #board tr.f-miss { display: none !important; }
  #board tr.f-hit { display: table-row !important; }
  /* 搜索行：独立全宽一行，不挤进 h2（避免再压窄标题/按钮）。 */
  #searchbar { display: flex; align-items: center; gap: 6px; padding: 0 0 6px; }
  #status-filters { display: flex; flex: 0 0 auto; gap: 4px; }
  .status-chip { font: inherit; font-size: var(--fs-ui); min-height: 24px; padding: 2px 7px;
    color: var(--vscode-foreground); background: transparent; cursor: pointer;
    border: 1px solid var(--vscode-descriptionForeground); border-radius: 3px; }
  .status-chip:hover { background: var(--vscode-toolbar-hoverBackground); }
  .status-chip[aria-pressed="true"] { border-color: var(--vscode-focusBorder);
    background: var(--vscode-list-inactiveSelectionBackground); }
  .status-chip:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  #board tr.presence-head td { padding-top: 8px; font-weight: 600; border-top: 1px solid var(--vscode-panel-border); }
  #board .presence-empty { margin-left: 8px; font-weight: 400; color: var(--vscode-descriptionForeground); }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  #searchbar input { flex: 1 1 auto; min-width: 0; font: inherit; font-size: var(--fs-ui);
    padding: 2px 6px; border-radius: 3px;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  #search-meta { flex: 0 0 auto; font-size: var(--fs-ui); color: var(--vscode-descriptionForeground); white-space: nowrap; }
  #search-meta .said-building { margin-left: 6px; }
  #search-meta .said-building::before { content: "· "; }
  /* 自动定位到的那一行闪一下（0.20.0）：底色从焦点蓝淡出。减弱动效时不淡出，静态亮1.6秒后撤掉 */
  @keyframes cb-reveal { from { background: color-mix(in srgb, var(--vscode-focusBorder, #3994bc) 30%, transparent); }
                         to { background: transparent; } }
  #board tr.revealed { animation: cb-reveal 1.6s ease-out 1; }
  /* 「待接手」点过来的那一行（0.23.0）：等滚动停下再标，左边一道焦点色竖条加底色，停一会儿再褪，比自动定位的闪一下更显眼
     （那是你自己切的标签页，这是你点了要找它）。减弱动效时静态亮着，2.4秒后脚本撤掉 */
  @keyframes cb-locate { 0%, 55% { background: color-mix(in srgb, var(--vscode-focusBorder, #3994bc) 32%, transparent);
                                   box-shadow: inset 3px 0 0 var(--vscode-focusBorder, #3994bc); }
                         to { background: transparent; box-shadow: inset 3px 0 0 transparent; } }
  #board tr.located { animation: cb-locate 2.4s ease-out 1; }
  @media (prefers-reduced-motion: reduce) {
    #board tr.revealed { animation: none; background: color-mix(in srgb, var(--vscode-focusBorder, #3994bc) 22%, transparent); }
    #board tr.located { animation: none; background: color-mix(in srgb, var(--vscode-focusBorder, #3994bc) 26%, transparent);
                        box-shadow: inset 3px 0 0 var(--vscode-focusBorder, #3994bc); }
  }
  #search-meta a { cursor: pointer; text-decoration: none; margin-left: 6px; }
  #search-meta a:hover { color: var(--vscode-foreground); }
  #search-meta a .codicon { font-size: var(--fs-icon); vertical-align: middle; }
  /* 分组：新增列宽 + 可折叠组头 + ctx 上色。 */
  col.c-total { width: 5em; }
  /* 「427.3k (43%)」约 72px、「$123.45」约 47px，加格内边距（见 col.c-mem 那条）。
     0.11.6 起花费格不带 ≈（理由见 renderRow 的 costTxt），列宽 5.2em -> 4.6em。
     单会话过千的「$1234.56」约 54px，向右溢出约 6px，落在最后一列 8px 的右内边距里，不裁不重叠。 */
  col.c-ctx   { width: 6.6em; }
  col.c-cost  { width: 4.6em; }
  tr.group-header { cursor: pointer; user-select: none; }
  /* 组头上方 12px：web-patterns §1 的组间距（同组 8px、组与组之间 12–16px）。官方各组之间只隔 2px，
     这里刻意不跟，组头因此约 35px 高。
     组名用正文那一档（--fs-body，13px）加粗（0.11.21）：原来 11px（--fs-note）+ 半透明，比底下的会话标题
     还小，组一多就找不到要的那一段。组头是导航锚点，字不能比它带的行小；靠加粗而不是再大一号区分，
     字阶里没有给文字用的 14px 一档（DESIGN.md「要加第六档之前先问」），这样不用新加一档。 */
  tr.group-header td { padding-top: 12px; font-weight: 600; font-size: var(--fs-body); opacity: .9;
    border-bottom: 1px solid var(--vscode-panel-border); }
  /* 组头顶格（0.11.21）：组头不吃首格的 8px，折叠箭头排在表格最左边，会话行的规则一条不动，
     于是会话行的开头比箭头往右错开一截，层级靠这一截加组名加粗来分。
     不用负缩进去贴面板左缘：PR 初稿试过 text-indent 取负值（想借 body 的左内边距），箭头被推出表格的盒子，
     在面板里被裁掉，组头上看不见箭头（owner 实测截图）。
     选择器带 table 前缀：要压过首格内边距 tr > td:first-child（含 380px 那一级）。 */
  table tr.group-header > td { padding-left: 0; }
  tr.group-header:hover td { opacity: 1; }
  /* 组管理（✏ 改名 / 🗑 删组）：hover 才出，不常驻占地方；顶栏已有三个按钮不再加。 */
  /* 多选（Ctrl/Cmd/Shift + 点整行）+ 三态槽 + done 角标 */
  /* 整行 Shift + 点击会拉出浏览器蓝色文本选区。挡它【必须靠 CSS】：选区是 mousedown 起的，
     click 上的 preventDefault 执行时已经晚了。0.11.6 起多选就是点整行，这条比以前更要紧，
     narrow-panel.test.ts 守着它。整行禁选，需要复制的单元格单独开 user-select:text。 */
  tr[data-sid] { user-select: none; -webkit-user-select: none; }
  /* 选中行的底色写在「行底色的叠放次序」那段（0.14.2） */
  tr.sel td { opacity: 1 !important; }
  .row-actions .act.on { opacity: 1; color: var(--vscode-charts-blue, #6a9fd4); }
  /* 不可点的归组（0.18.0）：编排会话段里的行、搜索帧。占着位置免得 ✓ / ✎ 错位，悬停只出说明、不出底色 */
  .row-actions .act.off, .row-actions .act.off:hover { opacity: .3; cursor: default; background: none; }
  /* done 行的"点 ✓ 前是什么状态"，挂在**标题格**（理由见 renderRow 里那段长注释）。
     刻意**不给颜色** —— 它是注解不是状态，抢眼就本末倒置；.s-DONE 行整行已经弱化。
     flex:0 0 auto 与 .wt / .mates 同规格：不参与收缩，被挤时先省略标题文本。 */
  .prev-state { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); opacity: .55;
    white-space: nowrap; }
  /* 定时角标（0.11.22）：同 .prev-state 是只读注解、不给颜色，不参与收缩。 */
  .loop-next { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); opacity: .7;
    white-space: nowrap; }
  .loop-next .codicon { font-size: inherit; vertical-align: baseline; margin-right: 2px; }
  /* 后台角标（0.11.23）：同 .loop-next。 */
  .bg-run { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); opacity: .7;
    white-space: nowrap; }
  .bg-run .codicon { font-size: inherit; vertical-align: baseline; margin-right: 2px; }
  #selBtn:disabled { opacity: .5; cursor: default; }
  /* 右内边距给斜体最后一个字形的右倾留地方：0.11.24 去掉「= X%」后金额的末位数字落在格子右缘，
     overflow:hidden 按内边距盒裁，不留就削掉「$2000」末尾那个0的右边。 */
  .bar-val.est { font-style: italic; padding-right: .15em; }
  .bars-billing .pool-bar .bar-val { flex-shrink: 0; }
  @media (max-width: 420px) {
    /* 未知上限说明不能挤出出口池金额；仅在兜底态按池换行，保留完整金额与标签。 */
    .bars-billing .pool-bars.budget-unknown { flex-shrink: 1; flex-wrap: wrap; row-gap: 4px; }
    .pool-bars.budget-unknown > .bar-sep { display: none; }
  }
  /* /clear 延续来的名字：小角标标明出处，免得以为看板串了行。 */
  .inherited { opacity: .4; margin-left: 4px; font-size: var(--fs-note); }
  /* ▸N 角标（.mates）的画法：codicon 箭头 + codicon 图标 + 数字，按盒子居中对齐，不靠字体基线（0.11.8，原来和
     接力链徽章同一种画法，链徽章 0.13.0 随列表树退役）。align-self：td.title 是 align-items: baseline，
     inline-flex 的基线会取第一个 codicon，整个徽章相对标题上下偏。 */
  .mates { display: inline-flex; align-items: center; align-self: center; gap: 1px; }
  /* 必须带父类限定：codicon.css 的基础规则 .codicon[class*='codicon-'] 特异性是 (0,2,0)，
     裸写单个类会输给它，图标按 16px 画，带徽章的行被撑到 29px（0.11.2 到 0.11.4 链头箭头就是这样）。
     两者同特异性时靠源码顺序：本样式表排在 codicon.css 的 link 之后。 */
  .mates .codicon { font-size: inherit; }
  .open > .twistie { transform: rotate(90deg); }
  /* 车道图（0.13.0）：边画在一张盖在整张表上的 SVG 里，不接鼠标。z-index 0：压在吸顶表头（3）、▸N（2）、
     悬停操作条（1）下面；边只画在标题左边的车道里，碰不到数字列。配色同原型：接力灰、分支与括线紫、
     接手灰虚线、连着收起行的边点线。点线用圆头的点（0.15.2起）：原先的 2 3 和接手的 3 3 看不出区别。 */
  .lane-ov { position: absolute; left: 0; top: 0; pointer-events: none; overflow: visible; z-index: 0; }
  .lane-ov .e { fill: none; stroke-width: 1.6; transition: opacity .12s; }
  .lane-ov .e.relay { stroke: var(--vscode-descriptionForeground, #8c8c8c); stroke-opacity: .75; }
  .lane-ov .e.branch { stroke: var(--vscode-charts-purple, #ad80d7); }
  .lane-ov .e.takeover { stroke: var(--vscode-descriptionForeground, #8c8c8c); stroke-dasharray: 3 3; }
  .lane-ov .e.pill { stroke-dasharray: 0 4; stroke-linecap: round; stroke-width: 2.2; }
  .lane-ov .e.bracket { stroke-width: 1.5; }
  tr[data-lv] { position: relative; }
  /* 合成行的节点（收起的那一行、编排会话里的plan）：和圆点同一个位置、同样大，画法不同 */
  .ln { position: absolute; left: calc(var(--x0) + var(--tree-indent, 0px) + var(--lane, 0) * var(--lw)); top: 10px; width: 8px; height: 8px;
        box-sizing: border-box; background: var(--vscode-editor-background); }
  .ln-pill { border-radius: 50%; border: 1.4px dashed var(--vscode-descriptionForeground, #8c8c8c); }
  .ln-proj { border-radius: 2px; border: 1.6px solid var(--vscode-charts-purple, #ad80d7); }
  /* 悬停一行：这一块里它的上下游亮底色（底色写在「行底色的叠放次序」那段），别的行的节点和边压暗（只压节点，不压文字） */
  /* 树头：名字、当前这一棒（链接色，点它打开）、几个没了结，花费列放整棵树的合计 */
  #board tr.lane-head td, #board tr.solo-head td { padding-top: 8px; padding-bottom: 2px; }
  /* 块头上方的分界（0.18.1）：块头紧跟在块外的会话后面时，块头顶边画一条和块尾同样的细线，间距照旧8px，
     夹在两块之间的单个会话上下各一条线，不再像贴在哪一块上。0.17.1这里是20px空白、不画线：真数据上
     「单个会话后面紧跟块头」未分组段一段就有13处，每处多12px，10-27嫌占地方，改回画线。
     上一行是上一块的块尾（已有分界线）或分组头时不画。用 ::after 不用 ::before：行上的 ::before 排在第一个格子前面，
     真数据截图上把块头的格子挤歪了（标题只剩「3…」），::after 排在最后一格后面、绝对定位不占格 */
  #board tr:not(.lane-end):not(.group-header) + tr.lane-head { position: relative; }
  #board tr:not(.lane-end):not(.group-header) + tr.lane-head::after {
    content: ""; position: absolute; left: 0; right: 0; top: 0; height: 1px;
    background: var(--vscode-tree-indentGuidesStroke, #585858); pointer-events: none; }
  /* 块尾分界（0.16.0）：plan块与有树头的会话树最后一行下面一条细线（同缩进参考线的颜色），块后紧跟的会话不再像成员。
     画在行上、不用格子的 border-bottom：td.title 是 flex，不参与边框合并，线在标题格与数字格之间错开1–2px。
     只画线、不加间距：真数据截图上只留4px间距和普通行距分不开。编排会话段不加：段头分组、段尾接下一段的段头，本来就有边界 */
  #board tr.lane-end { position: relative; }
  #board tr.lane-end::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 1px;
                              background: var(--vscode-tree-indentGuidesStroke, #585858); pointer-events: none; }
  #board tr.lane-head td.lh-title, #board tr.solo-head td.lh-title { color: var(--vscode-descriptionForeground); padding-left: var(--x0); padding-right: 6px; overflow: hidden; }
  .lh-in { display: flex; align-items: center; gap: 8px; min-width: 0; width: 100%; }
  .lh-nm { font-weight: 600; color: var(--vscode-foreground); opacity: .85; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; max-width: 45%; }
  .lh-now { min-width: 0; flex: 0 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: var(--fs-note);
    cursor: pointer; color: var(--vscode-textLink-foreground, #48a0c7); }
  .lh-now:hover { text-decoration: underline; }
  .lh-now .codicon { font-size: inherit; vertical-align: -1px; margin-right: 2px; }
  .lh-meta { font-size: var(--fs-note); white-space: nowrap; flex: 0 0 auto; }
  .lh-cost { font-size: var(--fs-note); color: var(--vscode-descriptionForeground); }
  /* 编排会话段头：钉在最上面、不折叠（没有箭头，点它什么都不做），台账图标靠右。
     0.28.0起吸顶，贴在列名行下面：滚到下半区也够得着会话图、等你拍板、等待开关这几个按钮（：每次都要滚回
     编排会话那一行才能点）。top 是头部加列名行的高度，列名行的高度由 drawLanes 量了写进 --th-h，再往上叠1px：表格是
     border-collapse，列名行的下边框不跟着吸顶，不叠的话底下滚过的字从这1px缝里透出来。要盖住底下滚过的行：
     底色同列名行、不透明（组头格子的 opacity .9 在这里改回1，不然底下的字透出来），z-index 同列名行，高过 ▸N 与悬停操作条 */
  /* 总台抬头：总台不在表里，钉在固定头部的一行；线和节点从事务组起，没有线连到它。
     按钮（暂停、台账、折叠、会话图）与0.52.0根头同一套类名与点击。 */
  #deskbar { display: flex; align-items: center; gap: 8px; height: 26px; padding: 0 12px 0 0; box-sizing: border-box; white-space: nowrap; overflow: hidden;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); margin-bottom: 4px; }
  #deskbar:empty { display: none; }
  /* 总台树吸顶（0.53.0）：滚进一个事务组或plan块的中段时，它的组头与plan头（至多两行，各26px）贴在列名行下面，一眼看得到现在在哪组哪个plan。
     表格行的 sticky 不能按组限定，所以哪几行吸住由脚本每次滚动重算（updatePins），top 写在行的 --pt 上。
     状态格宽0，吸顶后要 overflow 可见，节点与连线才不被裁；吸住的格子底色不透明、盖住底下滚过的行。 */
  #board tr.pin > td { position: sticky; top: var(--pt, 0px); z-index: 4; opacity: 1 !important;
    background: var(--vscode-panel-background, var(--vscode-editor-background));
    box-shadow: 0 1px 0 var(--vscode-panel-border, rgba(128,128,128,.3)); }
  #board tr.pin > td.state { z-index: 5; overflow: visible !important; }
  #board tr.pin td.state .ln, #board tr.pin td.state .dot { z-index: 3; }
  #deskbar > * { flex: none; }
  #deskbar .lh-now { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  #deskbar .lane-ledger { margin-left: 0; }
  .dh-nm { flex: 0 0 auto; max-width: none; }
  .dh-pin { color: var(--vscode-descriptionForeground); flex: 0 0 auto; }
  .dh-nm { font-weight: 600; color: var(--vscode-foreground); }
  .lane-ledger { flex: 0 0 auto; margin-left: auto; cursor: pointer; display: inline-flex; padding: 2px 4px; border-radius: 4px; opacity: .75; }
  .lane-ledger:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  /* 「等你拍板N」（0.15.0）：同回报未读的橙色，描边小签，点开是列表 */
  .lane-decide { flex: 0 0 auto; font-size: var(--fs-note); color: #d97757; border: 1px solid currentColor; border-radius: 8px;
    padding: 0 6px; line-height: 14px; white-space: nowrap; cursor: pointer; }
  .lane-decide:hover { background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  /* 待决文件校验报错（0.47.0）：小签后面一个告警图标，主题的警告色，同组配置错的 og-bad；能点（打开待决文件） */
  .lane-pend-bad { flex: 0 0 auto; font-size: var(--fs-icon); color: var(--vscode-editorWarning-foreground, #cca700);
    cursor: pointer; border-radius: 4px; padding: 1px; }
  .lane-pend-bad:hover { background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  .engine-tag { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); line-height: 14px; padding: 0 3px; border: 1px solid currentColor; border-radius: 2px; color: var(--vscode-descriptionForeground); }
  /* harness头像（0.71.0）：位置在标题之后、引擎签之前，同引擎签一样停着也不调暗。空元素没有基线，
     按 baseline 对齐会把行撑到约27.6px，所以同 .mates 用 align-self:center；实测居中后行高仍是26px，
     垂直中心与引擎签重合。 */
  .engine-av { flex: 0 0 auto; margin-left: 6px; align-self: center; background-repeat: no-repeat; }
  .engine-av + .engine-tag { margin-left: 3px; }
  td.title:has(> .engine-tag) > .title-txt, td.title:has(> .engine-av) > .title-txt, td.title:has(> .lane-label) > .title-txt { flex-grow: 0; }
  /* 只让引擎签保持可读：标题其他内容仍沿用停着态的0.55倍暗度。 */
  tr.idle:has(.engine-tag) td.title, tr.idle:has(.engine-av) td.title { opacity: 1; }
  tr.idle:not(:hover):has(.engine-tag) td.title > :not(.engine-tag):not(.engine-av), tr.idle:not(:hover):has(.engine-av) td.title > :not(.engine-tag):not(.engine-av) { filter: opacity(.55); }
  #board tr.group-header:has(.engine-summary) > td { opacity: 1; }
  .engine-summary { min-width: 0; flex: 0 1 auto; font-size: var(--fs-note); color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #board tr[data-tree="desk"] { --tree-indent: 0px; }
  #board tr.orch-grp { height: 26px; }
  #board tr.orch-grp td { padding-top: 3px; padding-bottom: 3px; }
  #board tr.orch-grp td.lh-title, #board tr.wait-head[data-tree="desk"] td.lh-title { padding-left: calc(var(--x0) + 14px + var(--lane) * var(--lw)); }
  /* 节点行单行（0.53.0）：0.51.1的换行改为一行，计数挪到上下文列 */
  #board tr.orch-grp .lh-in { flex-wrap: nowrap; min-height: 0; gap: 6px; align-items: center; }
  #board tr.orch-grp .lh-in > * { flex: none; }
  #board tr.orch-grp .lh-in > .lh-nm { flex: 0 1000 auto; min-width: 4em; }
  /* 名字先缩到4em，分引擎金额不截断。 */
  #board tr.orch-grp .lh-in > .engine-summary { flex: none; white-space: nowrap; }
  #board tr.orch-grp .lh-in > .es-short, .es-short { display: none; }
  #board tr.orch-grp .lh-in::after { content: none; display: none; }
  #board tr.orch-grp td.nd-stat { white-space: nowrap; }
  #board tr.orch-grp .lh-nm { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  #board tr.orch-grp .lh-meta { flex: 0 0 auto; }
  #board tr.orch-grp::after { display: none; }
  #board tr.orch-grp .og-bad { flex: 0 0 auto; font-size: var(--fs-icon); color: var(--vscode-editorWarning-foreground, #cca700); }
  .ln-group { border: 1.6px solid var(--vscode-charts-purple, #ad80d7); transform: rotate(45deg); }
  .lane-ov .e.membership { stroke: var(--vscode-charts-purple, #ad80d7); }
  .lane-label { flex: 0 0 auto; font-size: var(--fs-note); margin-left: 6px; color: var(--vscode-descriptionForeground); border: 1px solid currentColor; border-radius: 2px; padding: 0 3px; line-height: 14px; }
  /* 节点行一行到底：名字、分引擎花费、待决签在标题格里单行不换；「N未结 · N在跑」在上下文列里。
     窄屏（<560px，0.54.0）：只有一种引擎的，金额在花费列，行内那段藏起；混合的花费列不合计，行内换成不写条数的短写。抬头的分引擎汇总只在悬停。 */
  @media (max-width: 560px) {
    #deskbar .engine-summary { display: none; }
    #board tr.orch-grp .lh-in > .engine-summary:not(.es-short) { display: none; }
    #board tr.orch-grp .lh-in > .es-short { display: inline; }
    #board tr.group-header:not(.orch-grp) .engine-summary:has(+ .es-short) { display: none; }
    #board tr.group-header:not(.orch-grp) .es-short { display: inline; }
  }
  /* 小段头可收起（0.44.0）：整行是按钮，左边一个折叠箭头（同「单独的会话」那一行头）。收起时不另画底边：下一个小段头
     本来就有块头分界（藏起来的行仍是它的前一个兄弟），再画一条就成了两像素粗线；键盘焦点用主题的焦点色描一圈 */
  #board tr.orch-grp[data-ogk] { cursor: pointer; user-select: none; }
  #board tr.orch-grp[data-ogk]:hover { background: var(--vscode-list-hoverBackground); }
  #board tr.orch-grp .og-chev { flex: 0 0 auto; font-size: var(--fs-icon); opacity: .75; margin-left: -2px; margin-right: -4px; }
  #board tr[role="button"]:focus { outline: none; }
  #board tr[role="button"]:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
  /* 「等外部N条」（0.44.0）：排法同「单独的会话」那一行头，点它展开或收起（宿主重渲染，同收起行） */
  #board tr.wait-head td { padding-top: 4px; padding-bottom: 2px; }
  #board tr.wait-head td.lh-title { color: var(--vscode-descriptionForeground); padding-left: calc(var(--x0) + var(--tree-indent, 0px)); padding-right: 6px; overflow: hidden; }
  #board tr.wait-head { cursor: pointer; user-select: none; }
  #board tr.wait-head:hover { background: var(--vscode-list-hoverBackground); }
  #board tr.wait-head .lh-in { gap: 4px; }
  #board tr.wait-head .lh-nm { font-weight: 400; }
  #board tr.wait-head .solo-chev { font-size: var(--fs-icon); opacity: .75; flex: 0 0 auto; margin-left: -2px; }
  /* 树头与编排会话段头最右的会话图图标（0.14.0）：靠右，跟在台账后面 */
  .lh-graph { flex: 0 0 auto; margin-left: auto; cursor: pointer; display: inline-flex; padding: 2px 4px; border-radius: 4px; opacity: .6; }
  .lane-ledger + .lh-graph { margin-left: 0; }
  /* 等待开关（0.17.0）：在拍板签与台账之间，和台账一起靠右；没在等时压暗 */
  .lane-patrol { flex: 0 0 auto; margin-left: auto; cursor: pointer; display: inline-flex; padding: 2px 4px; border-radius: 4px; opacity: .75; }
  .lane-patrol.off { opacity: .4; }
  .lane-patrol .codicon { font-size: var(--fs-icon); }
  .lane-patrol:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  .lane-patrol + .lane-ledger, .lane-patrol + .lh-foldall, .lane-patrol + .lh-graph { margin-left: 0; }
  .lh-foldall { flex: 0 0 auto; margin-left: auto; cursor: pointer; display: inline-flex; padding: 2px 4px; border-radius: 4px; opacity: .6; }
  .lh-foldall .codicon { font-size: var(--fs-icon); }
  .lh-foldall:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  .lane-ledger + .lh-foldall, .lh-foldall + .lh-graph { margin-left: 0; }
  .lh-graph .codicon { font-size: var(--fs-icon); }
  .lh-graph:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #5a5d5e50); }
  /* 收起的那一行与「收起N」开关 */
  #board tr.lane-pill, #board tr.lane-proj { cursor: pointer; }
  /* 「单独的会话」那一行头（0.22.0）：字色与内边距同树头（上面两条），左边一个折叠箭头，点它收起或展开；
     收起时底边画块尾那条分界（成员藏起来了，最后一行的 lane-end 线跟着看不见） */
  #board tr.solo-head { cursor: pointer; user-select: none; }
  #board tr.solo-head:hover { background: var(--vscode-list-hoverBackground); }
  #board tr.solo-head .lh-in { gap: 4px; }
  #board tr.solo-head .solo-chev { font-size: var(--fs-icon); opacity: .75; flex: 0 0 auto; margin-left: -2px; }
  #board tr.solo-head .solo-n { margin-left: 4px; }
  #board tr.solo-head.folded { position: relative; }
  #board tr.solo-head.folded::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 1px;
                                      background: var(--vscode-tree-indentGuidesStroke, #585858); pointer-events: none; }
  .lp-in { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--fs-note);
    color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; }
  .lp-in .codicon { font-size: inherit; flex: 0 0 auto; }
  .lp-t { overflow: hidden; text-overflow: ellipsis; }
  .lane-chip { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); line-height: 14px; padding: 0 6px; border-radius: 8px;
    cursor: pointer; border: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
  .lane-chip:hover { color: var(--vscode-foreground); }
  /* 编排会话里的plan行：折叠箭头、plan图标与名字（取plan标题冒号前那段）、几个没了结；展开出来的会话铺一层淡紫底 */
  .pj-in { display: inline-flex; align-items: center; gap: 4px; min-width: 0; white-space: nowrap; overflow: hidden; flex: 1 1 auto; }
  .pj-in .codicon { color: var(--vscode-charts-purple, #ad80d7); font-size: var(--fs-icon); flex: 0 0 auto; }
  .pj-in .pj-chev { color: var(--vscode-foreground); opacity: .75; }
  .pj-nm { overflow: hidden; text-overflow: ellipsis; min-width: 0; font-weight: 600; flex: 0 1 auto; }
  .pj-meta { font-size: var(--fs-note); color: var(--vscode-descriptionForeground); flex: 0 0 auto; }
  /* 行底色的叠放次序（低→高）：plan行的紫底 < 选中 < 悬停。紫底用 :where 降到只剩 #board 的
     优先级，后两条都写成 #board tr 起头、按这个顺序排（同优先级后写的赢，悬停多一个伪类最高）。0.14.1 之前紫底是
     #board tr.lane-band，比 tr[data-link]:hover、tr.sel 都高、和 lane-hl 同级又写在后面，块里的行悬停没底色、上下游不亮、
     多选看不出选中（用户截图）。narrow-panel.test.ts 按优先级与先后逐对核这个次序。
     底色铺在 tr 上不铺在格子上：已了结的行压暗的是格子（opacity），铺在格子上会跟着淡掉，一块里深浅不一。
     0.15.5起只有展开的plan那一行铺紫底，plan里的会话行（lane-band）不铺：两个展开的plan挨着时紫底连成一片、看不出边界，
     归属已经由紫色括线和plan方块表示。
     0.15.4到0.27.x悬停一行还给它的上下游铺蓝底（lane-hl），0.28.0删了，见脚本里车道图那段 */
  #board :where(tr.lane-proj.open) { background: color-mix(in srgb, var(--vscode-charts-purple, #ad80d7) 5%, transparent); }
  #board tr.sel { background: var(--vscode-list-inactiveSelectionBackground, rgba(128,128,128,.18)); }
  #board tr[data-link]:hover, #board tr.lane-pill:hover, #board tr.lane-proj:hover { background: var(--vscode-list-hoverBackground); }
  /* 回报徽章（0.11.29）：没回报淡，未读与读后又改同未读圆点的色，已读压暗，兜底回报用警告色。 */
  .rep { flex: 0 0 auto; margin-left: 6px; font-size: var(--fs-note); display: inline-flex; align-items: center;
         align-self: center; line-height: 14px; padding: 0 2px; border-radius: 3px; opacity: .6; }
  .rep .codicon { font-size: inherit; }
  .rep[data-act] { cursor: pointer; }
  .rep[data-act]:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, #ffffff1a); }
  .rep.none { opacity: .35; }
  .rep.unread, .rep.changed { opacity: 1; color: #d97757; }
  .rep.fallback { opacity: 1; color: var(--vscode-editorWarning-foreground, #cca700); }
  /* 归属标记（0.12.0）：plan编号带 milestone 图标，编排会话只写字；字号、颜色同 ▸N，细框表明它只是标签、
     不是开关。兼做的那个用虚线框、更淡：归属不在它那里。
     不参与收缩：截成「⑂2…」就认不出是哪个plan。窄面板（<=560px）去掉图标省宽度，<=380px 连兼做那个也藏。 */
  .wk { flex: 0 0 auto; white-space: nowrap; margin-left: 6px;
        display: inline-flex; align-items: center; align-self: center; gap: 2px; line-height: 14px;
        font-size: var(--fs-note); font-variant-numeric: tabular-nums; padding: 0 3px; border-radius: 3px;
        color: var(--vscode-descriptionForeground); opacity: .85;
        border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, .35)); }
  .wk .codicon { font-size: inherit; flex: 0 0 auto; }
  .wk.also { border-style: dashed; opacity: .6; }
  /* 守不住的改名：用告警色，不用 .inherited 那种淡灰 —— 它不是「顺带一提」，
     是「你做的操作没生效」，得看得见。 */
  .rename-lost { margin-left: 4px; font-size: var(--fs-note); color: var(--vscode-charts-orange, #d19a66); }
  /* 小字号徽章固定行高，行高才固定在 26px（见 th, td 那条）。10–11px 字在 14px 行高下基线以下约 2.5px，
     小于标题字的 3.6px，不会把行撑高。不设成 1：.wt 带 overflow:hidden，下伸部会被裁；
     .mates 的点击区会变扁。 */
  .ctx-pct, .mates, .wt, .prev-state, .loop-next, .bg-run, .t-flag, .inherited, .rename-lost { line-height: 14px; }
  .grp-actions { margin-left: 8px; visibility: hidden; }
  /* 「整段 ✓」常驻：它不是管理动作而是主要出路（那 41 条历史欠账靠它清），
     藏在 hover 里等于没有 —— 用户根本不知道有这条路。 */
  .grp-actions.always { visibility: visible; }
  tr.group-header:hover .grp-actions { visibility: visible; }
  .grp-actions .act { cursor: pointer; opacity: .65; margin-left: 5px; }
  .grp-actions .act:hover { opacity: 1; }
  .grp-actions .act.del:hover { color: var(--vscode-charts-red, #f85149); }
  .grp-actions .codicon { font-size: var(--fs-icon); vertical-align: middle; }
  /* 拖拽把手：【只有把手 draggable】。整行可拖会跟「点组头折叠」误触打架。
     0.11.21 起排在组名后面（原来在箭头前面）：组头顶格后行首要留给箭头，把手平时又是透明的，
     放最前面会让组名莫名空出一截。左边距 10px：PR 初稿用 6px 时把手贴着前面的徽章，
     看着像被数字盖住一截（owner 截图）。 */
  .grp-grip { cursor: grab; opacity: 0; font-size: var(--fs-icon); vertical-align: middle; margin-left: 10px; }
  tr.group-header:hover .grp-grip { opacity: .5; }
  .grp-grip:hover { opacity: .95 !important; }
  .grp-grip:active { cursor: grabbing; }
  /* 虚拟组（派生、不落盘）：比真实组更淡一档，一眼看出不是你自己建的。 */
  tr.group-header.vg td { opacity: .55; font-style: italic; }
  tr.group-header.vg:hover td { opacity: .8; }
  tr.group-header.drag-over td { border-top: 2px solid var(--vscode-focusBorder, #007fd4); }
  tr.group-header.dragging td { opacity: .4; }
  /* 折叠箭头跟着组名放大：组名 11px → 13px，箭头 13px → 14px（--fs-icon-btn，顶栏按钮图标那一档，0.11.21）。 */
  tr.group-header .grp-arrow { font-size: var(--fs-icon-btn); vertical-align: middle; margin-right: 2px; }
  /* 每段的数画成徽章，同官方侧边栏分组头：主题的 badge 底色 / 前景色、圆角 10px（2026-10-03，原来是灰字「(26)」）。
     用主题色而不是写死的蓝：深浅主题、高对比主题里都和 VS Code 自己的徽章（面板标签上的「Ports 49」）一个样。 */
  tr.group-header .grp-count { background: var(--vscode-badge-background, #616161); color: var(--vscode-badge-foreground, #f8f8f8);
    border-radius: 10px; padding: 1px 6px; font-size: var(--fs-note); font-weight: 400; margin-left: 6px; }
  tr.group-header.need .grp-badge { color: var(--vscode-charts-orange, #e0823d); margin-left: 6px; font-size: var(--fs-note); }
  td.ctx .ctx-pct { opacity: .6; font-size: var(--fs-note); }
  td.ctx .ctx-ok { color: var(--vscode-foreground); }
  td.ctx .ctx-warn { color: var(--vscode-charts-yellow, #d7ba7d); }
  td.ctx .ctx-danger { color: var(--vscode-charts-red, #f85149); }
  /* “列”按钮：复用 secondary-button chrome（与归档/新会话按钮同款）。 */
  #selBtn { flex: 0 0 auto; cursor: pointer; font-size: var(--fs-ui); line-height: var(--lh-ui); padding: 2px 7px;
    border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground, #3a3d41);
    color: var(--vscode-button-secondaryForeground, #fff); }
  #selBtn:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
  #selBtn .codicon { font-size: var(--fs-icon-btn); line-height: var(--lh-ui); vertical-align: top; }
  #selBtn:active:not(:disabled) { transform: translateY(1px); }
  /* 启用/禁用只靠 opacity 区分，【不改颜色】：--vscode-focusBorder 在不少主题下是绿色，
     一个绿图标混在一排同色按钮里显得像出错了（实测反馈）。要知道选了几个看 tooltip。 */
  #columns { flex: 0 0 auto; cursor: pointer; font-size: var(--fs-ui); line-height: var(--lh-ui); padding: 2px 7px;
    border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground, #3a3d41);
    color: var(--vscode-button-secondaryForeground, #fff); }
  #columns:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
  #columns .codicon { font-size: var(--fs-icon-btn); line-height: var(--lh-ui); vertical-align: top; }
  #columns:active { transform: translateY(1px); }
  /* 红绿灯配色（cutletBro.colorScheme = trafficLight，0.39.0，可选，默认仍是上面与官方一致的扩展的那套）：
     黄 = 在跑；绿 = 跑完了（亮 = 你还没看，暗 = 看过了：停着的圆点照旧 .4 不透明度）；
     红 = 要你介入（等授权、提问框开着、已中断、疑似卡住、思考卡住），「等你拍板」、「待接手N」与回报未读同理换成红、绿。
     只换颜色，字形与字重不动。黄、红走主题变量（docs/DESIGN.md「颜色与透明度」），绿取官方运行态的 #89d185。选择器都带 body.scheme-traffic，比被覆盖的规则高一级，不用 !important；
     class 由每一帧的 scheme 字段切，见 boardData。改上面任一处状态色的选择器时，这里对应的一条一起看。 */
  body.scheme-traffic td.state .dot.idle { color: #89d185; }
  body.scheme-traffic td.state .dot.unread { background: #89d185; color: #89d185; }
  body.scheme-traffic .s-RUN td.state, body.scheme-traffic .s-RUN .t-flag { color: var(--vscode-editorWarning-foreground, #cca700); }
  body.scheme-traffic .s-AWAIT_PERM td.state, body.scheme-traffic .s-AWAIT_PERM .t-flag,
  body.scheme-traffic tr.s-row.asking td.state, body.scheme-traffic tr.s-row.asking .t-flag,
  body.scheme-traffic .s-STALLED td.state, body.scheme-traffic .s-STALLED .t-flag,
  body.scheme-traffic .s-THINKING_STALL td.state, body.scheme-traffic .s-THINKING_STALL .t-flag { color: var(--vscode-errorForeground, #f85149); }
  body.scheme-traffic .k-RUN .sum-dot { background: var(--vscode-editorWarning-foreground, #cca700); }
  body.scheme-traffic .k-unread .sum-dot { background: #89d185; }
  body.scheme-traffic .k-AWAIT_PERM .sum-dot, body.scheme-traffic .k-TAKEOVER .sum-dot,
  body.scheme-traffic .k-STALLED .sum-dot, body.scheme-traffic .k-THINKING_STALL .sum-dot { background: var(--vscode-errorForeground, #f85149); }
  body.scheme-traffic .adot.run { background: var(--vscode-editorWarning-foreground, #cca700); }
  body.scheme-traffic .mates.live { color: var(--vscode-editorWarning-foreground, #cca700); }
  body.scheme-traffic .lane-decide { color: var(--vscode-errorForeground, #f85149); }
  body.scheme-traffic .todo-chip.tk-attn, body.scheme-traffic .todo-chip.tk-stall { color: var(--vscode-errorForeground, #f85149); }
  body.scheme-traffic .todo-chip.tk-unread { color: #89d185; }
  body.scheme-traffic .rep.unread, body.scheme-traffic .rep.changed { color: #89d185; }
</style></head><body>
  <div id="head">
  <div id="topbar"></div>
  <div id="deskbar"></div>
  <h2><span class="h2-txt" id="summary"></span><span id="todoChip"></span><span id="delivChip"></span><button id="selBtn" data-act="batchSelected" disabled title="${esc(t("sel.none"))}"><i class="codicon codicon-checklist"></i></button><button id="columns" data-act="columns" title="${esc(t("act.columnsTip"))}"><i class="codicon codicon-list-selection"></i></button><button id="cleanup" data-act="cleanupStale" title="${esc(t("cleanup.tip", { d: staleDays() }))}"><i class="codicon codicon-archive"></i></button><button id="newSession" data-act="newSession" title="${esc(t("act.newSessionTip"))}"><i class="codicon codicon-add"></i><span class="btn-txt">${esc(t("act.newSession"))}</span></button></h2>
  <div id="searchbar">
    <div id="status-filters" role="group" aria-label="${esc(t("filter.label"))}">
      <button class="status-chip" data-act="statusFilter" data-filter="running" aria-pressed="${statusFilter === "running"}">${esc(t("filter.running"))}</button>
      <button class="status-chip" data-act="statusFilter" data-filter="stuck" aria-pressed="${statusFilter === "stuck"}">${esc(t("filter.stuck"))}</button>
    </div>
    <input id="search" type="text" placeholder="${esc(t("search.placeholder"))}" value="${esc(searchQuery ?? "")}" />
    <span id="search-meta"></span>
    <span id="filter-result" class="sr-only" role="status" aria-live="polite"></span>
  </div>
  </div>
  <!-- 首帧兜底：脚本一跑起来就被 postMessage 的内容整个换掉。若一直停在这行，
       说明脚本没执行完（去 DevTools Console 看报错）或首帧数据没到。
       白板不说话是最难查的一类 —— 2026-08-27 那次排查了一个多小时，留个抓手。 -->
  <div id="deliv" hidden></div>
  <div id="board"><div style="opacity:.6;padding:12px 0">${esc(t("board.loading"))}<br><span style="font-size:var(--fs-note)">${esc(t("board.loadingHint"))}</span></div></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const SEARCHING = ${SEARCHING};
    const HOST_BOOT = ${JSON.stringify(HOST_BOOT)};
    const MORE_N = ${MORE_N};
    const OPEN_TRACE = ${OPEN_TRACE};
    const FILTER_META = ${FILTER_META};
    // —— 边敲边筛（0.11.5）：判定逻辑在 src/rowFilter.ts，原样注入，见那边的文件头。——
    ${rowTextHit.toString()}
    ${filterMarks.toString()}
    let locateAfter = null;  // 「待接手」点过来、要等宿主重画（退出搜索、展开plan行）的会话：下一个全量帧画完再定位
    let lastFull = true;    // 最近一帧是不是全量帧。搜索结果帧不筛：那批已经由 grep 筛过
    let activeStatusFilter = "";
    let selectionRows = new Map();
    let lastMeta = "";      // 最近一帧的 search-meta，筛选关掉时还原
    let lastTodo;           // 最近一次画上的「待接手N」小签，没变就不重画（见收帧那里）
    // 「待看N」与它展开的那一段：开合与两个小段（更早、已结束的线）的开合记在 state；
    // 点了「看过了」「不用看」的行在宿主回 delivDone 之前灰掉、点不了（标记请求在途），不记 state
    let lastDelivChip, lastDeliv;
    let billingOpen = !!(vscode.getState() || {}).billingOpen;
    function applyBilling() {
      const button = document.querySelector('[data-act="billingDetails"]');
      const details = document.getElementById("cost-details");
      if (button && details) {
        button.setAttribute("aria-expanded", String(billingOpen));
        button.textContent = button.getAttribute(billingOpen ? "data-open" : "data-closed");
        details.hidden = !billingOpen;
      }
    }
    let delivOpen = !!(vscode.getState() || {}).delivOpen;
    const dvSub = new Set((vscode.getState() || {}).dvSub || []);
    const dvFiles = new Set((vscode.getState() || {}).dvFiles || []);   // 展开了文件列表的行（按行的最新交付ID）
    const delivBusy = new Set();
    function applyDeliv() {
      const box = document.getElementById("deliv");
      const has = !!(box && box.firstElementChild);
      if (box) box.hidden = !(delivOpen && has);
      const chip = document.querySelector("#delivChip .dv-chip");
      if (chip) chip.setAttribute("aria-expanded", String(delivOpen && has));
      document.querySelectorAll("#deliv .dv-sub").forEach((el) => {
        const open = dvSub.has(el.getAttribute("data-dvsub"));
        el.classList.toggle("open", open);
        const b = el.querySelector(".dv-sh");
        if (b) b.setAttribute("aria-expanded", String(open));
      });
      document.querySelectorAll("#deliv .dv-item").forEach((el) => {
        const open = dvFiles.has(el.getAttribute("data-dvitem"));
        el.classList.toggle("open", open);
        const b = el.querySelector(".dv-fx[data-act]");
        if (b) b.setAttribute("aria-expanded", String(open));
      });
      document.querySelectorAll("#deliv .dv-row").forEach((el) => el.classList.toggle("dv-busy", delivBusy.has(el.getAttribute("data-dvid"))));
      document.querySelectorAll("#deliv .dv-item").forEach((el) => el.classList.toggle("dv-busy", delivBusy.has(el.getAttribute("data-dvitem"))));
    }
    function toggleDvFiles(k) {
      if (!k) return;
      if (dvFiles.has(k)) dvFiles.delete(k); else dvFiles.add(k);
      // 只留本帧还在的行，state 不随看过的行越攒越多
      const live = new Set([...document.querySelectorAll("#deliv .dv-item")].map((el) => el.getAttribute("data-dvitem")));
      vscode.setState({ ...(vscode.getState() || {}), dvFiles: [...dvFiles].filter((x) => live.has(x)) });
      applyDeliv();
    }
    function setDelivOpen(v) {
      delivOpen = v;
      vscode.setState({ ...(vscode.getState() || {}), delivOpen: v });
      applyDeliv();
    }
    function toggleDvSub(k) {
      if (!k) return;
      if (dvSub.has(k)) dvSub.delete(k); else dvSub.add(k);
      vscode.setState({ ...(vscode.getState() || {}), dvSub: [...dvSub] });
      applyDeliv();
    }
    let filterOn = false;
    // 只加减 class（f-hit / f-miss），不碰 style.display。组收起、链收起写的是行上的内联
    // display，CSS 里这两个 class 带 !important 压过它们：于是点组头、点链头不会冲掉筛选，
    // 折叠组里的匹配照显；清空查询只要摘掉 class，两种收起原样生效（没有 data-gid 的平铺行
    // 也一样）。新帧、▸N 回包都会重插行，所以 applyView 末尾调一次；打字时直接调。
    // 在声明处就定义好，因为 applyView 可能早于搜索框那段脚本跑到。
    // 筛完重画车道：藏掉的行不画边（见 drawLanes），打字时也走这里。
    function applyFilter() {
      const box = document.getElementById("search");
      const q = box && lastFull ? box.value : "";
      // 树头、plan行、收起行、「单独的会话」头不筛：边敲边筛只管组头、会话行与跟着它的 agent 行
      const trs = [...document.querySelectorAll(
        "#board tr.group-header, #board tr.s-row, #board tr.agent-row, #board tr.none-active")];
      const rows = trs.map((r) => ({
        kind: r.classList.contains("group-header") ? "head"
          : r.classList.contains("s-row") ? "row"
          : r.classList.contains("agent-row") ? "agent" : "other",
        title: r.getAttribute("data-title") || "",
        proj: r.getAttribute("data-proj") || "",
        sid: r.getAttribute("data-sid") || "",
      }));
      const res = filterMarks(rows, q);
      trs.forEach((r, i) => {
        r.classList.toggle("f-hit", res.marks[i] === "hit");
        r.classList.toggle("f-miss", res.marks[i] === "miss");
      });
      // 没敲查询时搜索框后面写宿主给的那句（search-meta），敲了查询换成筛出几个
      const on = !!q.trim();
      const meta = document.getElementById("search-meta");
      if (meta && on) meta.textContent = FILTER_META.replace("{n}", String(res.hits));
      else if (meta && filterOn) meta.innerHTML = lastMeta;
      filterOn = on;
      drawLanes();
    }
    /** 把一行滚进视野（只在它不在视野里时），再闪一下。藏着的行（收着的组、筛掉的）不动。
     *  可见区从吸顶的几样里最低的那条底边算起：头部、列名行，有编排会话时还有它的段头（0.28.0起吸顶；编排会话钉在最上面，
     *  没吸顶时它的底边也在所有会话行上面，取最大值两种情况都对）。 */
    function revealRow(sid) {
      const tr = document.querySelector('#board tr.s-row[data-sid="' + sid + '"]');
      if (!tr || !tr.getClientRects().length) return;
      const top = Math.max(0, ...["#head", "#board th"].map((q) => {
        const el = document.querySelector(q);
        return el ? el.getBoundingClientRect().bottom : 0;
      }));
      const r = tr.getBoundingClientRect();
      const topPin = top + document.querySelectorAll("#board tr.pin").length * PIN_H;
      if (r.top < topPin || r.bottom > innerHeight) {
        const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
        scrollBy({ top: r.top - topPin - Math.max(0, (innerHeight - topPin - r.height) / 2), behavior: reduce ? "auto" : "smooth" });
      }
      tr.classList.remove("revealed");
      void tr.offsetWidth;
      tr.classList.add("revealed");
      setTimeout(() => tr.classList.remove("revealed"), 1600);
    }
    /** 「待接手」里点了一行（0.23.0）：宿主发来 locate。先放开要宿主重画的：在看全历史搜索就退出搜索（同按 Esc；
     *  空查询已经发过、全量帧在路上时不再发，免得宿主杀掉在取的那一帧重取。只看框空不空不够：搜完把框里的字删光、
     *  没按回车也没按 Esc，宿主仍在搜索态、自动刷新停着，不发就永远等不到全量帧），你点过收起的plan行先展开
     *  （它改整块的车道号，同点开plan行一样要宿主重画）。这两样有一样发生了、或手上最近一帧不是全量帧，就等下一个全量帧
     *  画完再定位；否则直接定位。 */
    function locate(m) {
      const box = document.getElementById("search");
      let wait = !lastFull;
      if (activeStatusFilter) { vscode.postMessage({ type: "statusFilter", filter: activeStatusFilter }); wait = true; }
      if (m.clearSearch && box && (box.value || !emptySent)) { box.value = ""; applyFilter(); submitSearch(""); wait = true; }
      if (m.proj && laneFold[m.proj] === false) { setLaneFold(m.proj, true); wait = true; }
      if (wait) { locateAfter = m.sid; return; }
      locateRow(m.sid);
    }
    /** 定位到一行：这是明确的点击，凡是在 webview 里就能放开的都放开并持久化（同你手点开它）：所在组收着、
     *  所在的「单独的会话N」收着、被边敲边筛筛掉了。已经在可见区里就只标记；否则滚到可见区三分之一高处，滚动停下再标
     *  （平滑滚动要几百毫秒，同时开始的话停稳时标记已经褪了）。放开之后仍量不到盒子（两帧之间刚变了）就不动。 */
    function locateRow(sid) {
      const sel = '#board tr.s-row[data-sid="' + sid + '"]';
      const tr = document.querySelector(sel);
      if (!tr) return;
      let opened = false;
      for (const k of [tr.getAttribute("data-gid"), tr.getAttribute("data-solo")]) {
        if (k !== null && collapsed.has(k)) { collapsed.delete(k); opened = true; }
      }
      if (opened) { persistCollapse(); applyView(); }
      const box = document.getElementById("search");
      if (box && box.value && tr.classList.contains("f-miss")) { box.value = ""; applyFilter(); }
      requestAnimationFrame(() => {
        const row = document.querySelector(sel);
        if (!row || !row.getClientRects().length) return;
        const head = document.getElementById("head");
        const top = head ? head.getBoundingClientRect().bottom : 0;
        const r = row.getBoundingClientRect();
        const mark = () => markLocated(sid);
        if (r.top >= top && r.bottom <= innerHeight) { mark(); return; }
        const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
        scrollBy({ top: r.top - top - (innerHeight - top) / 3, behavior: reduce ? "auto" : "smooth" });
        if (reduce) { mark(); return; }
        let done = false;
        const fin = () => { if (done) return; done = true; removeEventListener("scrollend", fin); mark(); };
        addEventListener("scrollend", fin, { once: true });
        setTimeout(fin, 900);   // scrollend 没触发（已经滚到底、滚不动）时兜底
      });
    }
    /** 标出定位到的那一行，2.4秒后撤掉。看板每5秒一帧整块重画 #board，标着的那一行会被换成新画的、不带标记的行，
     *  所以每帧画完调 reMarkLocated 接着标：animation-delay 取负值，从原来褪到的地方接着褪，不会半路消失或从头再闪。 */
    let locatedMark = null, locatedT = 0;
    function markLocated(sid) {
      document.querySelectorAll("#board tr.located").forEach((r) => r.classList.remove("located"));   // 上一次点的还没褪完
      locatedMark = { sid, at: Date.now() };
      reMarkLocated();
      clearTimeout(locatedT);
      locatedT = setTimeout(() => {
        locatedMark = null;
        document.querySelectorAll("#board tr.located").forEach((r) => r.classList.remove("located"));
      }, 2400);
    }
    function reMarkLocated() {
      if (!locatedMark) return;
      const row = document.querySelector('#board tr.s-row[data-sid="' + locatedMark.sid + '"]');
      if (!row) return;
      row.classList.remove("located"); void row.offsetWidth;
      row.style.animationDelay = -(Date.now() - locatedMark.at) + "ms";
      row.classList.add("located");
    }
    // 自动定位只在人没在看板上动的时候滚：指针在看板上（多半是刚点了一行）、搜索框有焦点、2秒内滚过，都不抢位置
    let boardHover = false, searchHasFocus = false, lastWheel = 0;
    document.addEventListener("wheel", () => { lastWheel = Date.now(); }, { passive: true });
    const boardEl = document.getElementById("board");
    if (boardEl) {
      boardEl.addEventListener("mouseenter", () => { boardHover = true; });
      boardEl.addEventListener("mouseleave", () => { boardHover = false; });
    }
    // —— 车道图（0.13.0）：画线的路径算法在 src/laneDraw.ts，原样注入。——
    ${lanePaths.toString()}
    const LANE_W = 11;
    // —— 总台树吸顶：滚到哪个事务组、哪个plan块，就把它们的头行贴在列名行下面（至多两行）。——
    // 取「列名行下面第一行没被盖住的行」的祖先链里的组与plan；被吸住的行自己占掉一行高度，要重算到稳定（至多4轮）。
    // 搜索筛选与搜索帧里不吸（行被筛掉、父子关系不全）。连线不用改：drawLanes 每帧量节点的屏幕位置，吸住的节点和它的线一起落在吸住的位置，
    // 被盖在吸住行下面的子节点连线也被不透明的格子盖住。
    const PIN_H = 26;
    function pinBase() {
      const head = document.getElementById("head"), th = document.querySelector("#board th");
      return (head ? head.offsetHeight : 0) + (th ? th.offsetHeight : 0);
    }
    function updatePins() {
      for (const r of document.querySelectorAll("#board tr.pin")) { r.classList.remove("pin"); r.style.removeProperty("--pt"); }
      if (!lastFull || filterOn) return;
      const rows = [...document.querySelectorAll('#board tr[data-tree="desk"]')].filter((r) => r.getClientRects().length);
      if (!rows.length) return;
      const base = pinBase();
      const byId = new Map(rows.map((r) => [r.getAttribute("data-lv"), r]));
      const isNode = (r) => { const k = r.getAttribute("data-lk"); return k === "group" || k === "proj"; };
      let P = [];
      for (let it = 0; it < 4; it++) {
        const T = base + P.length * PIN_H;
        const first = rows.find((r) => r.getBoundingClientRect().bottom > T + 0.5);
        let next = [];
        if (first) {
          const chain = [];
          let c = first, p;
          while ((p = byId.get(c.getAttribute("data-lp")))) { chain.unshift(p); c = p; }
          // 第一行本身是组头或plan头、且上半截已经滚到列名行后面：它也要吸住
          if (isNode(first) && first.getBoundingClientRect().top < T - 0.5) chain.push(first);
          next = chain.filter(isNode).slice(0, 2);
        }
        if (next.length === P.length && next.every((r, i) => r === P[i])) break;
        P = next;
      }
      P.forEach((r, i) => { r.classList.add("pin"); r.style.setProperty("--pt", (base + i * PIN_H) + "px"); });
    }
    /** 点吸住的组头或plan头：滚回它本来的位置，不折叠（吸住时点它折叠，折完整块从视野里消失，不知道发生了什么）。 */
    function scrollToPinned(tr) {
      const i = [...document.querySelectorAll("#board tr.pin")].indexOf(tr);
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      scrollBy({ top: tr.getBoundingClientRect().top - (pinBase() + Math.max(0, i) * PIN_H), behavior: reduce ? "auto" : "smooth" });
    }
    /** 量每个节点的中心、按块交给 lanePaths，结果用 DOM API 画进 #board 里那张 SVG（id 不经 HTML 解析）。
     *  藏着的行（组收起、筛掉）量不到盒子，不画；它们的边一起不画。 */
    function drawLanes() {
      updatePins();
      const board = document.getElementById("board");
      // 编排会话段头吸在列名行下面（0.28.0），要列名行的高度；每帧整表重画，在这里量
      const th = board && board.querySelector("th");
      if (th) document.documentElement.style.setProperty("--th-h", th.getBoundingClientRect().height + "px");
      const ov = board && board.querySelector("svg.lane-ov");
      if (!ov) return;
      const br = board.getBoundingClientRect();
      // scrollHeight含上帧绝对定位SVG的溢出，折叠后会把旧高度反复量回去。只量当前表格。
      const table = board.querySelector("table");
      const extent = table ? table.getBoundingClientRect() : br;
      const width = Math.ceil(extent.right - br.left), height = Math.ceil(extent.bottom - br.top);
      ov.setAttribute("width", String(width));
      ov.setAttribute("height", String(height));
      const blocks = new Map();
      const rowHeights = new Map();
      for (const tr of board.querySelectorAll("tr[data-lv]")) {
        const node = tr.querySelector("td.state .dot, .ln");
        const r = node && node.getBoundingClientRect();
        if (!r || (!r.width && !r.height)) continue;
        const k = tr.getAttribute("data-lb");
        // 根头可换行，不能作为会话行高；每块量自己的普通会话行。
        if (tr.getAttribute("data-lk") === "s" && !tr.classList.contains("said-hit") && !rowHeights.has(k))
          rowHeights.set(k, tr.getBoundingClientRect().height);
        if (!blocks.has(k)) blocks.set(k, []);
        blocks.get(k).push({
          id: tr.getAttribute("data-lv"), p: tr.getAttribute("data-lp") || "", e: tr.getAttribute("data-le") || "",
          k: tr.getAttribute("data-lk") || "s", lane: Number(tr.style.getPropertyValue("--lane")) || 0,
          bus: tr.hasAttribute("data-lbus") ? Number(tr.getAttribute("data-lbus")) : -1,
          onBus: tr.hasAttribute("data-lonbus"), via: tr.hasAttribute("data-lvia"),
          bk: tr.hasAttribute("data-lbk") ? Number(tr.getAttribute("data-lbk")) : -1,
          x: r.left - br.left + r.width / 2, y: r.top - br.top + r.height / 2, r: r.width / 2,
        });
      }
      ov.textContent = "";
      // 边从节点中心画起，圆点是半透明的（idle、已了结的行），线会透出来：用遮罩在每个节点处挖掉一个圆，边止于圆点边缘
      const NS = "http://www.w3.org/2000/svg";
      const mk = (tag, at) => { const el = document.createElementNS(NS, tag); for (const a in at) el.setAttribute(a, at[a]); return el; };
      const mask = mk("mask", { id: "lane-cut", maskUnits: "userSpaceOnUse", x: "0", y: "0",
        width: String(width), height: String(height) });
      mask.appendChild(mk("rect", { x: "0", y: "0", width: String(width), height: String(height), fill: "#fff" }));
      const g = mk("g", { mask: "url(#lane-cut)" });
      for (const [k, ns] of blocks) {
        for (const n of ns) mask.appendChild(mk("circle", { cx: String(n.x), cy: String(n.y), r: String(n.r), fill: "#000" }));
        for (const P of lanePaths(ns, rowHeights.get(k) || 26, LANE_W)) {
          g.appendChild(mk("path", { class: P.cls, d: P.d, "data-k": k, "data-a": P.a, "data-z": P.z }));
        }
      }
      const defs = mk("defs", {});
      defs.appendChild(mask);
      ov.appendChild(defs);
      ov.appendChild(g);
    }
    // 悬停一行不再铺上下游的蓝底（0.28.0删）：鼠标往别处挪的路上每停0.2秒就点亮另一组行，一闪一闪；上下游关系左边的线
    // 已经画着，蓝底是第二遍。悬停只剩那一行自己的灰底，同VS Code列表
    let laneFrame = 0;
    function scheduleLanes() {
      if (laneFrame) return;
      laneFrame = requestAnimationFrame(() => { laneFrame = 0; drawLanes(); });
    }
    window.addEventListener("resize", scheduleLanes);
    window.addEventListener("scroll", scheduleLanes, { passive: true });
    // 列名行吸在固定头部下面（0.17.1）：头部高度随宽度、告警条、搜索提示变，量实际高度写给 th 的 top
    const head = document.getElementById("head");
    const setHeadH = () => { document.documentElement.style.setProperty("--head-h", head.offsetHeight + "px"); updatePins(); };
    if (head && typeof ResizeObserver !== "undefined") new ResizeObserver(setHeadH).observe(head);
    if (head) setHeadH();
    if (document.fonts) document.fonts.ready.then(() => requestAnimationFrame(drawLanes));
    // 折叠态（data-gid 集合），所有段落都能折（need 只给组头挂 ●）。【持久化】到 vscode.getState()：原来只存
    // 内存，webview 一重载（切窗口、重启 VS Code）就全展开，用户得把几十行 done 再折一遍。
    // vgSeen 一并存——否则重载后"首见即折叠"会再触发一次，把用户展开过的组又合上。
    const collapsed = new Set((vscode.getState() || {}).collapsed || []);
    const vgSeen = new Set((vscode.getState() || {}).vgSeen || []);
    function persistCollapse() {
      vscode.setState({ ...(vscode.getState() || {}), collapsed: [...collapsed], vgSeen: [...vgSeen] });
    }
    // 车道图的开合（0.13.0）：收起的「N棒已了结 / N条线已了结」展开了哪几行、编排会话里的plan你点过的开合。
    // 车道号由宿主按它算（开合会改整块的布局），所以存在这里、就绪时和每次点开关时整份发给宿主，宿主重渲染。
    // 0.11.30 的 chainsOpen / fansOpen 随列表树一起退役，state 里留着的旧键不再读。
    // 开合只在同一次窗口加载里留着（0.51.1）：Reload Window 之后展开过的已了结不再残留成「展开」，回到默认收起。
    // 组头的折叠（collapsed）是反方向的、存了也不撑长列表，照旧持久化
    const laneFold = (vscode.getState() || {}).laneBoot === HOST_BOOT ? (vscode.getState() || {}).laneFold || {} : {};
    function putLaneFold(key, open) {
      if (key.startsWith("proj:")) laneFold[key] = open;
      else if (open) laneFold[key] = true;
      else delete laneFold[key];
    }
    function sendLaneFold() {
      vscode.setState({ ...(vscode.getState() || {}), laneFold, laneBoot: HOST_BOOT });
      vscode.postMessage({ type: "laneFold", fold: laneFold });
    }
    function setLaneFold(key, open) { putLaneFold(key, open); sendLaneFold(); }
    // 一律删键回到默认：plan行置 false 会把它钉成收着，以后冒出要露的会话（新回报没读）也不再自己展开
    function foldAll(keys) { if (!keys.length) return; keys.forEach((k) => { delete laneFold[k]; }); sendLaneFold(); }
    // ── ▸N 内联展开 ───────────────────────────────────────────────
    // 展开集**持久化**（同 collapsed 的理由：切窗口回来不该全合上）；agent 行本身
    // 只放内存缓存，它是派生数据、随时能重取，没必要塞进 setState。
    //
    // **必须在每帧重放**：下面那个 message 监听器每 5 秒把 #board 的 innerHTML 整个
    // 换掉，不重放的话展开的行会在 5 秒后自己消失 —— 这个坑本文件已经踩过两次
    // （vgSeen、sel 都是为它加的重放）。
    const expanded = new Set((vscode.getState() || {}).expanded || []);
    const agentCache = new Map();      // sid -> {agents, more, setup}
    function persistExpanded() {
      vscode.setState({ ...(vscode.getState() || {}), expanded: [...expanded] });
    }
    /** 把展开的 agent 行注入到各自父行之后。整表重渲染之后必须再跑一次。
     *
     *  **行的 HTML 由扩展侧渲染**（renderAgentRows），这里只负责注入 —— 那边有 esc()
     *  和 t()，而 webview 脚本里两者都没有。字符串拼接直进 insertAdjacentHTML 的写法
     *  已经被复核判为注入点（agent 的 desc 来自 Task 的 description，不可信）。
     *
     *  注入后**把父行的 data-gid 抄到新行上**：applyCollapse 按 gid 控 display，
     *  没有 gid 的行永远不会被折叠 —— 折起一个组，组里展开着的 agent 行会变成孤儿
     *  挂在折叠了的组头下面。
     *
     *  **只管插行，不管显隐**。新插的行一律是可见的，显隐由紧跟着的 applyCollapse 算
     *  （agent 行跟它上面那一行走）。所以别单独调本函数，一律走 applyView。 */
    function applyExpanded() {
      document.querySelectorAll("tr.agent-row").forEach((r) => r.remove());
      for (const sid of expanded) {
        const tr = document.querySelector('tr.s-row[data-sid="' + sid + '"]');
        if (!tr) continue;                       // 这一帧里这行不在（被搜索/折叠过滤掉）
        const html = agentCache.get(sid);
        if (html) tr.insertAdjacentHTML("afterend", html);
        else tr.after(loadingRow(sid, tr.children.length));
        const gid = tr.getAttribute("data-gid");
        // 车道图（0.13.0）：agent 行的标题跟着父行所在那一块的车道宽度缩进（--gut），再缩一级
        const gut = tr.style.getPropertyValue("--gut");
        let n = tr.nextElementSibling;
        while (n && n.classList.contains("agent-row")) {
          if (gid !== null) n.setAttribute("data-gid", gid);
          // 总台树里subagent是会话的下一层：比父行再缩一道车道
          if (gut) n.style.setProperty("--gut", tr.getAttribute("data-tree") === "desk" && !isNaN(+gut) ? String(+gut + 1) : gut);
          for (const key of ["data-tree", "data-depth"]) {
            if (tr.hasAttribute(key)) n.setAttribute(key, tr.getAttribute(key));
          }
          n = n.nextElementSibling;
        }
      }
    }
    /** 数据还没回来时的占位行。**用 DOM API 造，不拼字符串**：这里没有 esc()，
     *  sid 走 setAttribute、文字走 textContent，都不经 HTML 解析。
     *  【踩过】2026-08-29 起这里引用一个从没定义过的 LOADING_ROW 常量（拼字符串那版被删时漏了它），
     *  展开过 ▸N、而这一帧还没缓存的会话一出现就抛 ReferenceError。webview 每次重载后的
     *  头几帧都是这种情况：同一帧里后面的显隐、勾选重放、回执全被跳过，扩展收不到回执就
     *  每三拍重注入一次骨架，重注入后缓存又是空的，于是整块看板约 15 秒刷新一遍、停不下来。 */
    function loadingRow(sid, ncols) {
      const r = document.createElement("tr");
      r.className = "agent-row loading";
      r.setAttribute("data-collab-sid", sid);
      r.setAttribute("data-lk", "agent");
      r.setAttribute("data-lp", sid);
      const td = document.createElement("td");
      td.colSpan = Math.max(1, ncols);
      td.textContent = "…";
      r.appendChild(td);
      return r;
    }
    /** 看板的显隐只从这里算：先插 agent 行，再按组收起、链收起统一定 display。
     *  【顺序要紧】反过来的话新插的 agent 行躲过收起，变成孤儿露在收起的组或链下面。
     *  【所有改动展开态的路径都走它】整表刷新、▸N 数据回包、点 ▸N、点链头、点组头。
     *  0.11.2 之前回包与点 ▸N 只调了 applyExpanded：被链收起的那一棒，它的 agent 行
     *  每次回包都重新露出来挂在链头下面，下一帧整表刷新又藏回去，看着像在不停刷新。 */
    function applyView() {
      applyExpanded();
      applyCollapse();
      applyFilter();   // 新插的行不带筛选 class；筛选只加减 class、不碰 display，排最后
    }
    const inflight = new Set();            // 防重复取数：同一 sid 只留一个在途请求
    function requestAgents(sid) {
      if (inflight.has(sid)) return;
      inflight.add(sid);
      vscode.postMessage({ action: "expandAgents", sessionId: sid });
    }
    function toggleAgents(sid) {
      if (expanded.has(sid)) expanded.delete(sid);
      else { expanded.add(sid); requestAgents(sid); }   // 有旧缓存先用旧的，回来再覆盖（不闪）
      persistExpanded();
      applyView();
    }

    const search = document.getElementById("search");
    let emptySent = false;   // 发过空查询、全量帧还没回来（「待接手」退出搜索时据此不重发，见 locate）
    function submitSearch(q) {
      const m = document.getElementById("search-meta");
      if (m) m.textContent = SEARCHING;
      emptySent = !q;
      vscode.postMessage({ action: "search", query: q });
    }
    if (search) {
      search.addEventListener("focus", () => { searchHasFocus = true; vscode.postMessage({ action: "searchFocus", on: true }); });
      search.addEventListener("blur", () => { searchHasFocus = false; vscode.postMessage({ action: "searchFocus", on: false }); });
      search.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submitSearch(search.value.trim());
        // 脚本给 value 赋值不触发 input 事件，筛选要在这里自己撤
        else if (e.key === "Escape") {
          e.stopPropagation();
          search.value = ""; applyFilter(); submitSearch("");
        }
      });
      search.addEventListener("input", applyFilter);
    }
    // —— 多选批量：选中态【必须持久化】。看板默认 5s 自动刷新，存在内存里的话用户
    // 选到一半就被刷没了（作者第一版翻的车）。存 vscode.getState()，跨帧跨重载都在。——
    const SEL_LABEL = ${JSON.stringify(t("sel.btn"))};
    let sel = new Set((vscode.getState() || {}).sel || []);
    let selAnchor = null;                       // shift 区间选的锚点
    function persistSel() { vscode.setState({ ...(vscode.getState() || {}), sel: [...sel] }); }
    function refreshSelBtn() {
      const b = document.getElementById("selBtn");
      if (!b) return;
      b.disabled = sel.size === 0;
      b.title = sel.size ? SEL_LABEL.replace("{n}", String(sel.size)) : ${JSON.stringify(t("sel.none"))};
    }
    function applySel() {
      // 两段 prune：① 已不在当前列表里的旧 id（会话被删/被筛掉）② 重放选中样式。
      // 不 prune 的话选中数会虚高，批量操作打到不存在的 id 上。
      const alive = new Set(activeStatusFilter ? selectionRows.keys() : []);
      document.querySelectorAll("tr[data-sid]").forEach((tr) => {
        const sid = tr.getAttribute("data-sid");
        alive.add(sid);
        tr.classList.toggle("sel", sel.has(sid));
      });
      let changed = false;
      for (const sid of [...sel]) if (!alive.has(sid)) { sel.delete(sid); changed = true; }
      if (changed) persistSel();
      refreshSelBtn();
    }
    function toggleSel(tr, shift) {
      const sid = tr.getAttribute("data-sid");
      if (!sid) return;
      // ⚠️ **区间选要排除远端行**（它们没有 data-link、点不中，但仍带 data-sid）。
      // 不排除的话 shift 跨选会把它们一起加进 sel、让「已选 N 个」报一个假数字 ——
      // 批量写操作那侧有一道 filter(x => x.proj) 挡着（远端 data-proj 为空）不会真打到它们，
      // 但用户看到的数字是错的，而那正是这次要消除的「谎报已处理 N 个」。
      // ⚠️ 本段住在模板字符串里，注释中**不许出现反引号**（会提前闭合它）。
      // 也排除被搜索框筛掉的行（f-miss）：看不见的行不该被区间选进去。
      // 收着的组、收着的「单独的会话」里的行同样看不见（0.22.0）：只取量得到盒子的行。
      // 上次点的那行（锚点）被收起来了，就退回成只切换这一行、锚点换成这一行；原来区间不选、这一行也不切，点了没反应。
      const rows = [...document.querySelectorAll("tr[data-sid]:not(.remote):not(.f-miss)")]
        .filter((r) => r.getClientRects().length);
      const a = shift && selAnchor ? rows.findIndex((r) => r.getAttribute("data-sid") === selAnchor) : -1;
      const b = rows.indexOf(tr);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) sel.add(rows[i].getAttribute("data-sid"));
      } else {
        if (sel.has(sid)) sel.delete(sid); else sel.add(sid);
        selAnchor = sid;
      }
      persistSel();
      applySel();
    }
    // 单一事件委托：innerHTML 增量替换后仍生效（元素级监听会随替换失效——这是重构必须的）。
    // 键盘（0.44.0）：带 role="button" 的行（编排会话段的小段头、「等外部N条」）获得焦点时，Enter / 空格同点击
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const el = e.target && e.target.closest && e.target.closest('tr[role="button"][data-act]');
      if (!el || el !== e.target) return;
      e.preventDefault();
      el.click();
    });
    document.addEventListener("click", (e) => {
      const act = e.target.closest("[data-act]");
      if (act) {
        e.stopPropagation();
        const a = act.getAttribute("data-act");
        // 顶栏的「一键修复」不在任何 tr 里，**必须在这儿早退**：底下的通用分支靠
        // closest("tr[data-link]") 解 sid，解不出来 handleMessage 静默 return ——
        // 紧挨着的 collab 那两条出口就是这么点了完全没反应的，别再踩一次。
        if (a === "billingDetails") {
          billingOpen = !billingOpen;
          vscode.setState({ ...(vscode.getState() || {}), billingOpen });
          applyBilling();
          requestAnimationFrame(setHeadH);
          return;
        }
        if (a === "fix-perm-hook") { vscode.postMessage({ action: "fixPermHook" }); return; }
        // collab 有三个发射点：标题旁的 ▸N 角标（展开/收起）、展开块里的
        // 「还有 N 个」和「在协作树里打开」（跳标签）。**三者统一在这里解 sid**。
        // 【踩过】原来让后两者落到下面的通用分支，那边用 closest("tr[data-link]") 解 sid
        // —— 而 agent 行没有 data-link，解出 null，handleMessage 里静默 return，
        // 于是两条出口点了完全没反应，而 README 已经写了"末行才跳标签页"。
        if (a === "collab") {
          const host = act.closest("tr.s-row[data-sid], tr.agent-row[data-collab-sid]");
          const sid = host && (host.getAttribute("data-sid") || host.getAttribute("data-collab-sid"));
          if (!sid) return;
          if (act.classList && act.classList.contains("mates")) toggleAgents(sid);
          else vscode.postMessage({ action: "collab", sessionId: sid });
          return;
        }
        if (a === "batchSelected") {
          if (!sel.size) return;
          // 不乐观清空选择集——quick-pick 和 modal 都可能被取消。让它执行完 refresh，
          // 已删的行会在重渲染时被上面那段 prune 自动剔掉。
          const items = [...sel].map((sid) => {
            const tr = document.querySelector('tr[data-sid="' + sid + '"]');
            if (activeStatusFilter && selectionRows.has(sid)) return selectionRows.get(sid);
            return { id: sid, proj: tr && tr.getAttribute("data-proj"),
                     targetRef: tr && tr.hasAttribute("data-target-ref") ? JSON.parse(tr.getAttribute("data-target-ref")) : undefined,
                     live: tr && tr.getAttribute("data-live") === "1" };
          }).filter((x) => x.proj);
          vscode.postMessage({ action: "batchSelected", items });
          return;
        }
        if (a === "groupOff") return;   // 不可点的归组按钮：说明在悬停提示里，点了也不打开会话
        if (a === "rerun") { submitSearch(search ? search.value.trim() : ""); return; }
        if (a === "clear") { if (search) search.value = ""; submitSearch(""); return; }
        if (a === "statusFilter") { vscode.postMessage({ type: "statusFilter", filter: act.getAttribute("data-filter") }); return; }
        if (a === "toggleGroup") { toggleGroup(act.getAttribute("data-gid")); return; }
        // 「单独的会话」那一行头（0.22.0）：键 solo:<段键> 记在同一个 collapsed 集合里，同组收起
        if (a === "toggleSolo") { toggleGroup(act.getAttribute("data-solo")); return; }
        // 编排会话段的小段头（0.44.0）：键 ogrp:<段> 同样记在 collapsed 集合里
        if (a === "toggleOgrp") {
          const pinned = act.closest("tr.pin");
          if (pinned) scrollToPinned(pinned); else toggleGroup(act.getAttribute("data-ogk"));
          return;
        }
        // 车道图（0.13.0）：收起行、「收起N」、plan行。data-open 是点了之后要的开合
        if (a === "laneFold") { const k = act.getAttribute("data-key"); if (k) setLaneFold(k, act.getAttribute("data-open") === "1"); return; }
        // 块头「收起已了结」（0.15.5）：这一块里展开过的一次收回，只发一次给宿主
        if (a === "laneFoldAll") {
          let ks = [];
          try { ks = JSON.parse(act.getAttribute("data-keys") || "[]"); } catch (e) { ks = []; }
          foldAll(Array.isArray(ks) ? ks.filter((k) => typeof k === "string") : []);
          return;
        }
        if (a === "openLink") { e.preventDefault(); vscode.postMessage({ link: act.getAttribute("data-link") }); return; }
        if (a === "openHandoff") {
          vscode.postMessage({ action: "openHandoff", path: act.getAttribute(e.altKey ? "data-handoff" : "data-path"),
            handoff: act.getAttribute("data-handoff") });
          return;
        }
        if (a === "orchDecide") { vscode.postMessage({ action: "orchDecide", group: act.getAttribute("data-group") || undefined }); return; }
        if (a === "openPending") { vscode.postMessage({ action: "openPending" }); return; }
        if (a === "todoPick") { vscode.postMessage({ action: "todoPick" }); return; }
        // 「待你看的交付物」：只回传交付ID，路径由宿主从自己这一帧的数据里查（不走 data-link）
        if (a === "delivToggle") { setDelivOpen(!delivOpen); return; }
        if (a === "delivSub") { toggleDvSub(act.getAttribute("data-k")); return; }
        if (a === "delivFiles") { toggleDvFiles(act.getAttribute("data-k")); return; }
        if (a === "delivCopy") { vscode.postMessage({ action: "delivCopy", id: act.getAttribute("data-id") }); return; }
        if (a === "delivMark") {
          const ids = (act.getAttribute("data-ids") || "").split(",").filter(Boolean);
          if (!ids.length) return;
          ids.forEach((id) => delivBusy.add(id));
          applyDeliv();
          vscode.postMessage({ action: "delivMark", ids, state: act.getAttribute("data-state") });
          return;
        }
        if (a === "orchSwitch") { vscode.postMessage({ action: "orchSwitch", to: act.getAttribute("data-to") }); return; }
        if (a === "graph") { vscode.postMessage({ action: "graph", sessionId: act.getAttribute("data-sid") }); return; }
        if (a === "openReport") {
          const tr = act.closest("tr.s-row[data-sid]");
          if (tr) vscode.postMessage({ action: "openReport", sessionId: tr.getAttribute("data-sid"),
            targetRef: tr.hasAttribute("data-target-ref") ? JSON.parse(tr.getAttribute("data-target-ref")) : undefined });
          return;
        }
        if (a === "newSession") { vscode.postMessage({ action: "newSession" }); return; }
        if (a === "migrateEnv") { vscode.postMessage({ action: "migrateEnv" }); return; }
        if (a === "cleanupStale") { vscode.postMessage({ action: "cleanupStale" }); return; }
        // 组管理：closest("[data-act]") 先命中 ✏/🗑 这两个 span（它们在组头 tr 内层），
        // 所以点它们不会连带触发组头的 toggleGroup——不用额外挡折叠。
        if (a === "renameGroup" || a === "deleteGroup") {
          const h = act.closest("tr.group-header");
          if (h) vscode.postMessage({
            action: a,
            groupId: h.getAttribute("data-grpid"),
            groupName: h.getAttribute("data-grpname"),
            groupN: Number(h.getAttribute("data-grpn") || 0),
          });
          return;
        }
        const tr = act.closest("tr[data-link]");
        vscode.postMessage({
          action: a,
          link: tr && tr.getAttribute("data-link"),
          sessionId: tr && tr.getAttribute("data-sid"),
          targetRef: tr && tr.hasAttribute("data-target-ref") ? JSON.parse(tr.getAttribute("data-target-ref")) : undefined,
          projectDir: tr && tr.getAttribute("data-proj"),
          title: tr && tr.getAttribute("data-title"),
          group: tr && tr.getAttribute("data-grp"),
          groupId: tr && tr.getAttribute("data-gpid"),
          // 「更多」菜单要按行的两个属性裁剪条目：worktree 行才给嫁接、活着的不给删。
          worktree: tr && tr.getAttribute("data-wt") === "1",
          live: tr && tr.getAttribute("data-live") === "1",
          // 「选中此行」那一条按这一行此刻选没选中，写成「选中」或「取消选中」。
          selected: !!(tr && tr.classList.contains("sel")),
        });
        return;
      }
      // 整行点击。多选同官方侧边栏（0.11.6 起，之前是每行最左一颗勾选圈）：
      // Ctrl/Cmd + 点击切换这一行，Shift + 点击从锚点选一段；普通点击先清空选择，再打开会话。
      // 必须判 metaKey：Mac 上 Ctrl + 点击会弹右键菜单、根本不派发 click。
      // 带 data-act 的元素（▸N、可点的链头、uuid 格、行内按钮）在上面那条分支里先处理并 return，
      // 按着修饰键点它们执行的仍是它们自己的动作。远端行没有 data-link，选不中。
      // preventDefault 只是顺手：挡住 Shift 选区的是 tr[data-sid] 上的 user-select:none。
      const tr = e.target.closest("tr[data-link]");
      if (!tr) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        e.preventDefault();
        toggleSel(tr, e.shiftKey);
        return;
      }
      if (sel.size) { sel.clear(); selAnchor = null; persistSel(); applySel(); }
      vscode.postMessage({ link: tr.getAttribute("data-link"),
        targetRef: tr.hasAttribute("data-target-ref") ? JSON.parse(tr.getAttribute("data-target-ref")) : undefined });
    });
    // 派生段落（虚拟组 / 未分组·沉寂）首次出现时自动折叠一次，之后完全听用户的——
    // 每帧都强制折叠会让"展开捞回来"这个动作 5s 后被刷没。vgSeen 已持久化（见上）。
    function applyDefaultCollapse() {
      let dirty = false;
      document.querySelectorAll('tr.group-header[data-defcol="1"]').forEach((h) => {
        const g = h.getAttribute("data-gid");
        if (!vgSeen.has(g)) { vgSeen.add(g); collapsed.add(g); dirty = true; }
      });
      if (dirty) persistCollapse();
    }
    function applyCollapse() {
      applyDefaultCollapse();
      document.querySelectorAll("tr.group-header").forEach((h) => {
        const g = h.getAttribute("data-gid");
        // 【2026-08-25 取消强制展开】原来含"该你动手"的段落会被锁死展开，理由是
        // "不藏该你接管的"。三档重构后 ready 几乎人人有份 → 每一段都命中 → 全焊住，
        // 连「冷 41 条」都折不起来。现在一律可折：里面有事靠 ● 角标说，看不看你决定。
        const isC = lastFull && collapsed.has(g);
        const arrow = h.querySelector(".grp-arrow");
        if (arrow) arrow.className = "codicon grp-arrow " + (isC ? "codicon-chevron-right" : "codicon-chevron-down");
      });
      document.querySelectorAll("tr.solo-head").forEach((h) => {
        const isC = lastFull && collapsed.has(h.getAttribute("data-solo"));
        h.classList.toggle("folded", isC);
        const c = h.querySelector(".solo-chev");
        if (c) c.className = "codicon solo-chev " + (isC ? "codicon-chevron-right" : "codicon-chevron-down");
      });
      // 编排会话段的小段头（0.44.0）：箭头、aria-expanded、收起时底边的分界。搜索帧里不收（命中的行不能藏在收起的段里）
      document.querySelectorAll("tr[data-ogk]").forEach((h) => {
        const isC = lastFull && collapsed.has(h.getAttribute("data-ogk"));
        h.classList.toggle("folded", isC);
        h.setAttribute("aria-expanded", isC ? "false" : "true");
        const c = h.querySelector(".og-chev");
        if (c) c.className = "codicon og-chev " + (isC ? "codicon-chevron-right" : "codicon-chevron-down");
      });
      // 【每行一遍算完显隐】组收起与链收起是两个条件，分两遍各设一次 display 的话，
      // 后一遍会把前一遍藏起来的行又露出来（链展开 ⇒ 组收起的行冒出来）。
      // 没有 data-gid 的行（整表只有未分组、不出组头时）按「组没收起」算。
      // ▸N 注入的 agent 行跟着它上面那一行走：父行被链收起，子行不能孤零零露在外面。
      // 【组里带 data-gid 的行全认，组头除外】0.21.0 之前只认会话行，车道图的树头、收起行、plan行
      // 也带 data-gid 却不在里面，组收起后它们照样露着（0.21.1）。没有 data-gid 的会话行照旧认。
      // 「单独的会话」（0.22.0）：成员行带 data-solo，这一条收起也藏；头这一行只跟着组走。
      let prevHidden = false;
      document.querySelectorAll("tr[data-gid]:not(.group-header), tr.s-row, tr.agent-row").forEach((r) => {
        if (r.classList.contains("agent-row")) { r.style.display = prevHidden ? "none" : ""; return; }
        const g = r.getAttribute("data-gid");
        const sk = r.classList.contains("s-row") ? r.getAttribute("data-solo") : null;
        const og = r.getAttribute("data-ogm");
        // data-ogm 可以是空格隔开的多个段键：plan块里的行同时属于plan段和它所在的组
        const hide = lastFull && ((g !== null && collapsed.has(g)) || (sk !== null && collapsed.has(sk))
          || (og !== null && og.split(" ").some((k) => collapsed.has(k))));
        // 值没变就不写：每次重画都给不用藏的车道行写一遍空 display，ui-states 基线里表头文字的抗锯齿
        // 会按概率变样（0.21.1实测：完整基线10轮3次，改成不写后10轮0次；机理没查到底）
        const v = hide ? "none" : "";
        if (r.style.display !== v) r.style.display = v;
        prevHidden = hide;
      });
      // ▸N 的 .open 在这里按状态设，开和关两个方向都设（箭头朝向由 CSS 跟着 .open 转）。
      // 0.11.8 之前它只在 applyExpanded 里加、从不摘，收起后底色要等下一帧整表刷新才掉。
      document.querySelectorAll("tr.s-row .mates").forEach((b) => {
        const row = b.closest("tr.s-row");
        b.classList.toggle("open", !!row && expanded.has(row.getAttribute("data-sid")));
      });
    }
    function toggleGroup(g) {
      if (collapsed.has(g)) collapsed.delete(g); else collapsed.add(g);
      persistCollapse();
      applyView();
    }
    // —— 组顺序拖拽：全部走事件委托挂在 document 上（增量替换 innerHTML 后仍生效，
    // 不给每个组头单独绑事件）。【只有 .grp-grip 把手 draggable】，整行可拖会跟
    // 「点组头折叠」误触打架。拖完 postMessage 整序，扩展调 CLI 落盘再 refresh。——
    let dragId = null;
    document.addEventListener("dragstart", (e) => {
      const grip = e.target.closest && e.target.closest(".grp-grip");
      if (!grip) return;
      const h = grip.closest("tr.group-header");
      dragId = h && h.getAttribute("data-grpid");
      if (!dragId) return;
      h.classList.add("dragging");
      if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragId); }
    });
    document.addEventListener("dragend", () => {
      dragId = null;
      document.querySelectorAll("tr.group-header").forEach((h) => h.classList.remove("dragging", "drag-over"));
    });
    document.addEventListener("dragover", (e) => {
      if (!dragId) return;
      const h = e.target.closest && e.target.closest("tr.group-header[data-grpid]");
      if (!h) return;
      e.preventDefault();   // 不 preventDefault 就不会触发 drop
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      document.querySelectorAll("tr.group-header.drag-over").forEach((x) => x.classList.remove("drag-over"));
      if (h.getAttribute("data-grpid") !== dragId) h.classList.add("drag-over");
    });
    document.addEventListener("drop", (e) => {
      if (!dragId) return;
      const h = e.target.closest && e.target.closest("tr.group-header[data-grpid]");
      if (!h) return;
      e.preventDefault();
      const target = h.getAttribute("data-grpid");
      // 当前渲染顺序（只含真实组，未分组/虚拟组无 data-grpid 天然不参与）
      const ids = [...document.querySelectorAll("tr.group-header[data-grpid]")]
        .map((x) => x.getAttribute("data-grpid"));
      const from = ids.indexOf(dragId);
      if (from < 0 || target === dragId) { dragId = null; return; }
      ids.splice(from, 1);
      ids.splice(ids.indexOf(target), 0, dragId);   // 插到目标之前
      dragId = null;
      vscode.postMessage({ action: "reorderGroups", order: ids });
    });
    // 增量刷新：只替换动态区 innerHTML，head/字体/CSS/脚本不动 → 零闪烁。替换后重放折叠态。
    window.addEventListener("message", (e) => {
      const m = e.data;
      if (m && m.type === "agents") {     // 扩展侧渲染好的 agent 行 HTML，落缓存重画
        inflight.delete(m.sessionId);
        agentCache.set(m.sessionId, m.html);
        applyView();
        return;
      }
      if (m && m.type === "clearSel") {   // 批量操作成功后、或批量菜单里选了「取消全部选中」，由扩展侧通知清空
        sel.clear(); selAnchor = null; persistSel(); applySel();
        return;
      }
      if (m && m.type === "setSel") {     // 「更多」菜单里的「选中此行 / 取消选中此行」：结果同 Ctrl + 点击这一行
        // 只认 tr[data-link]：远端行没有它，选进去就是本机查无此人的假 id（同 toggleSel 排除远端行的理由）。
        const tr = [...document.querySelectorAll("tr[data-link]")]
          .find((r) => r.getAttribute("data-sid") === m.sessionId);
        if (!tr) return;
        if (m.on) sel.add(m.sessionId); else sel.delete(m.sessionId);
        selAnchor = m.sessionId;
        persistSel();
        applySel();
        return;
      }
      if (m && m.type === "locate") { locate(m); return; }
      if (m && m.type === "delivDone") { (m.ids || []).forEach((id) => delivBusy.delete(id)); applyDeliv(); return; }
      if (m && m.type === "reveal") {
        if (!boardHover && !searchHasFocus && Date.now() - lastWheel > 2000) revealRow(m.sid);
        return;
      }
      if (!m || m.type !== "data") return;
      document.body.classList.toggle("scheme-traffic", m.scheme === "trafficLight");
      const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
      const billingFocus = document.activeElement?.getAttribute("data-act") === "billingDetails";
      set("topbar", m.topbar);
      applyBilling();
      if (billingFocus) document.querySelector('[data-act="billingDetails"]')?.focus();
      set("deskbar", m.desk || "");
      set("summary", m.summary);
      // 「待接手N」（0.46.0）是个按钮：内容没变就不换，换了会冲掉它身上的键盘焦点和正在显示的悬停提示
      if (m.todo !== lastTodo) { set("todoChip", m.todo || ""); lastTodo = m.todo; }
      if (m.delivChip !== lastDelivChip) { set("delivChip", m.delivChip || ""); lastDelivChip = m.delivChip; }
      if (m.deliv !== lastDeliv) { set("deliv", m.deliv || ""); lastDeliv = m.deliv; }
      applyDeliv();
      set("search-meta", m.searchMeta);
      lastMeta = m.searchMeta || "";
      lastFull = m.full !== false;
      if (lastFull) emptySent = false;
      activeStatusFilter = m.statusFilter || "";
      selectionRows = new Map((m.selectionRows || []).map((s) => [s.id, s]));
      document.querySelectorAll("#status-filters button").forEach((b) => {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-filter") === m.statusFilter));
      });
      const result = document.getElementById("filter-result");
      if (result) result.textContent = m.statusFilter ? ${JSON.stringify(t("filter.result"))}.replace("{n}", String(m.filterCount)) : "";
      set("board", m.board);
      // 展开块的**内容**也要跟着刷，不只是"别被合上"。它回答的是「有没有谁停下等我」
      // 这种每分钟都在变的问题 —— 一个冻结在展开那一刻的状态灯比没有更糟，
      // 它会让人以为自己已经看过了。in-flight 去重防叠加。
      // 【排在重放前面】它只依赖刚换上的 #board，不依赖显隐；放在后面的话，重放一抛错
      // 它就永远轮不到，缓存永远是空的（LOADING_ROW 那次就是这么卡死的）。
      const alive = new Set([...document.querySelectorAll("tr.s-row[data-sid]")]
        .map((r) => r.getAttribute("data-sid")));
      let pruned = false;
      for (const sid of [...expanded]) {
        // prune：会话被删/改 id 之后 sid 会永远躺在 setState 里累积。**只在全量帧里剪**
        // ——搜索过滤帧里父行不在 DOM 是正常的，照剪会误伤（applySel 同款处理）。
        if (m.full && !m.filtered && !alive.has(sid)) { expanded.delete(sid); pruned = true; continue; }
        if (alive.has(sid)) requestAgents(sid);
      }
      if (pruned) persistExpanded();
      try {
        applyView();
        applySel();    // 重放选中态：5s 自动刷新不能把用户勾的清掉
        reMarkLocated();
        if (lastFull && locateAfter) { const sid = locateAfter; locateAfter = null; locateRow(sid); }
      } finally {
        // 回执：告诉扩展「这一帧我收到并画上了」。挪面板会让 VSCode 悄悄换掉 iframe、
        // 文档当场消失且**不给扩展任何回调**，扩展只能靠回执断流判断自己在对着空气说话。
        // 少了这一句，扩展侧的 ACK_MISS_LIMIT 判活会一直收不到应答、每 3 拍（≈15s）重注入一次骨架。
        // 【放在 finally 里】回执回答的是「文档还活着吗」，重放抛错时文档是活的；
        // 不回执的话扩展会去重注入骨架，而重注入治不了脚本错误，只会让看板反复整块重载。
        // 错误本身照样抛出，在 webview 开发者工具里看得到。
        vscode.postMessage({ type: "ack" });
      }
    });
    refreshSelBtn();   // webview 重载后从 vscode.getState() 恢复的选中数，先把按钮态摆对
    // 首帧握手：webview 就绪后通知扩展，扩展收到才 postMessage 首帧（早发会被静默丢）。
    vscode.postMessage({ type: "ready", laneFold });
  </script>
</body></html>`;
}

// WebviewView provider：把看板注册成底部 panel 的一个视图（与 terminal/problems 同容器，
// 可上下叠 / 并排 / 拖到侧栏）。VSCode 在视图首次可见时调 resolveWebviewView。
const VIEW_ID = "cutletBro.view";

// 归组 QuickPick（行内 📁 与批量菜单共用）：已有组（含空组、带会话数）+ ＋新建组… + 移出分组。
// 换掉原来的 InputBox 是为了治老结构「靠拼写对齐」——手打多一个空格就分裂出一个长得一样的
// 新组，选列表就不会。返回 {gid,label}；gid 为空串 = 移出分组；返回 null = 用户取消。
async function pickGroup(curId: string): Promise<{ gid: string; label: string } | null> {
  const listed = await runScript(["--list-groups"]);
  if (!listed.ok) {
    vscode.window.showErrorMessage(t("grp.fail", { e: listed.error || "?" }));
    return null;
  }
  const groups = (listed.groups as Group[]) || [];
  const NEW = "\u0000new", NONE = "\u0000none";   // 哨兵值，不可能撞上真实组 id
  // 会话数按本帧各行所在单位的组数（0.18.0），和组头的数字一致；存储里的成员数会漏掉随单位进组、没写过组的会话
  const shown = lastBoard ? groupCounts(lastBoard) : null;
  const items: Array<vscode.QuickPickItem & { gid: string }> = groups.map((g) => ({
    label: g.name,
    description: g.id === curId ? t("grp.cur") : "",
    detail: t("grp.count", { n: shown ? shown.get(g.id) || 0 : g.count }),
    gid: g.id,
  }));
  items.push({ label: t("grp.new"), gid: NEW });
  // 「移出分组」只在【真的在某个组里】时才给。它做的唯一一件事是把会话从组成员表里
  // 摘掉（set_group_id 的 members.pop），对本来就没归组的会话是空转——而 pop 一个不存在
  // 的 key 照样返回成功，于是弹窗报「已移出分组」、界面纹丝不动，用户只能看出"点了没用"。
  // worktree / 无头是派生的虚拟组，压根不在那张表里，正是撞上这条的高发场景。
  if (curId) items.push({ label: t("grp.none"), description: t("grp.noneDesc"), gid: NONE });
  const pick = await vscode.window.showQuickPick(items, {
    title: t("grp.pick"),
    placeHolder: curId ? t("grp.pick") : t("grp.pickUngrouped"),
    matchOnDetail: false,
  });
  if (!pick) return null;
  if (pick.gid === NEW) {
    const nm = await vscode.window.showInputBox({ prompt: t("grp.newPrompt"), ignoreFocusOut: true });
    if (nm === undefined || nm.trim() === "") return null;
    const created = await runScript(["--create-group", `--group-name=${nm}`]);
    if (!created.ok) {
      vscode.window.showErrorMessage(t("grp.fail", { e: created.error || "?" }));
      return null;
    }
    return { gid: String(created.group_id || ""), label: nm.trim() };
  }
  if (pick.gid === NONE) return { gid: "", label: "" };
  return { gid: pick.gid, label: pick.label };
}

// 处理 webview 来的消息：跳转 / 改名 / 删除。改名删除走 runScript 调 Python（SSOT），完后 refresh。
// export 供测试：「更多」菜单是删除动作的**唯一前端闸**，不导出就一条断言都写不了。
// 只在 pickAnswer=null（用户取消）与 live=true（删除项被禁）两条路径上被测，
// 这两条都在弹窗处 return，不会真的起子进程。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleMessage(msg: any, captured?: CapturedSessionAction): Promise<void> {
  if (!msg) return;
  // 首帧握手：webview 就绪 → 置 ready 并立即补发一帧（覆盖 resolve 时因未就绪被丢的首发）。
  if (msg.type === "ready") {
    webviewReady = true;
    unacked = 0;              // 新文档起来了，判活计数从头算
    setLaneFold(msg.laneFold);   // 车道图的开合存在 webview 里，首帧之前先拿到（0.13.0）
    postData();
    return;
  }
  // 车道图点了收起行、「收起N」或plan行：开合改了整块的车道，按缓存的这一帧重渲染，不重新取数。
  if (msg.type === "laneFold") {
    setLaneFold(msg.fold);
    postData();
    return;
  }
  if (msg.type === "statusFilter") {
    toggleStatusFilter(msg.filter);
    postData();
    return;
  }
  // webview 收到并画上了这一帧 → 判活计数清零。收不到就是文档已死，见 postData()。
  if (msg.type === "ack") {
    unacked = 0;
    return;
  }
  // 顶栏「一键修复」：把 Notification hook 注册写进 settings，并从此允许自愈。
  if (msg.action === "fixPermHook") {
    // **`fixable` 在这儿现算，绝不从 message payload 读** —— 命令面板那个
    // `cutletBro.fixPermHook` 调进来时不带 payload，读 payload 会让它永远走
    // 「只出报告」这条路，等于把唯一的逃生口做成永久空转。
    const folders = (vscode.workspace.workspaceFolders || [])
      .filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
    const alive = globalHookAlive();
    const banners = wireBanners(lastBoard?.wiring?.perm, { folders, globalHookAlive: alive });
    // 没有任何一条横幅说得出「写一份注册能解决」→ 不写盘，只出诊断。
    // 重写一份一模一样的注册不会让 silent 变好，而空写还会顺手把自愈打开（见下）。
    const dryRun = !banners.some((b) => b.fixable);
    try {
      const wrote = dryRun ? [] : fixPermHookWiring();
      if (!dryRun) {
        // 自愈的 opt-in **只在真写盘那条路上设**：用户点了一下、什么都没发生，
        // 却被悄悄开启一个会反复改他配置的后台行为，是最差的一种「没反应」。
        await memento?.update(HEAL_OPT_IN_KEY, true);
        // 全局那份此刻确实带着注册 → 记一笔时刻。之后它要是没了，就是被平台冲掉了，
        // 这是 `globalHookAlive()` 唯一的证据来源（不嗅平台、不看主机名）。
        if (hookCommandsIn(globalSettingsFile()).length) {
          await memento?.update(GLOBAL_WRITE_TS_KEY, Date.now());
        }
      }
      const rep = fixReport({
        wrote, banners, projects: lastBoard?.wiring?.perm?.projects || {},
        folders, globalFile: globalSettingsFile(), globalHookAlive: alive, dryRun,
      });
      // modal：点击是用户主动、频次极低，而「点了没反应」正是这次要修的那条 ——
      // 非 modal 的小气泡在多显示器 / 折叠通知中心的环境里根本不保证被看见。
      vscode.window.showInformationMessage(rep.headline, { modal: true, detail: rep.detail });
      refresh();
    } catch (e: any) {
      vscode.window.showErrorMessage(t("wire.fixFail", { err: String(e?.message || e) }));
    }
    return;
  }
  // 下钻：主看板某行 → 该会话的协作树（会话内多 agent）
  // 点 ▸N 角标：**就地展开这个会话派过的 agent**，不切标签。
  //
  // 为什么是展开而不是直接跳：主看板与协作树答的是两个
  // 不同频次的问题 —— 「派了几个人、有没有谁停下等我」是高频、瞥一眼就够；
  // 「谁 spawn 谁、谁跟谁写冲突、并行度多少」是低频、要专门看。原来两个都塞进协作树，
  // 等于让高频问题付「切标签」的成本。现在：点角标就地展开，展开块里再给一条去协作树的路。
  //
  // **数据来自 agent-trace 的 --collab-json，复用 collabView 的 resolveAgentTrace +
  // fetchCollab，不另写一份。** 这是主看板第一次依赖 agent-trace（此前 has_teammates /
  // teammates_total 都是 session_board 自己数文件得到的）—— 探不到时**只降级这一块**，
  // 角标与跳转照常，展开处显示同一句引导。
  //
  // 只投影出行内要用的六个字段再 postMessage：76 个 agent 的完整 payload 是 177 KiB，
  // 而这里一行只用到 id/type/desc/state/running/tokens。
  if (msg.action === "expandAgents" && msg.sessionId) {
    const sid = String(msg.sessionId);
    // 竞态与并发两道守卫（collabView 自己有 sessionGen，这边此前一条都没有）：
    //  ① 同一 sid 只留一个在途 —— webview 侧也有 inflight 去重，但那边一重载就清空，
    //     而这边的 python3 子进程还活着；两侧都挡才不会叠。
    //  ② 序号比对 —— 快速展开→收起→再展开会有多个请求乱序 resolve，晚发早到的旧结果
    //     会覆盖新结果。只认自己那一发的序号。
    if (expandInflight.has(sid)) return;
    const gen = (expandGen.get(sid) ?? 0) + 1;
    expandGen.set(sid, gen);
    expandInflight.add(sid);
    const stale = () => expandGen.get(sid) !== gen;
    const ncols = lastBoard ? visibleCols(lastBoard.sessions).ncols : 2;
    const post = (d: Parameters<typeof renderAgentRows>[2]) => {
      expandInflight.delete(sid);
      if (stale()) return;
      view?.webview.postMessage({ type: "agents", sessionId: sid, html: renderAgentRows(sid, ncols, d) });
    };
    const at = resolveAgentTrace();
    if (!at.path) { post({ setup: t("mates.needTrace") }); return; }
    const d = await fetchCollab(at.path, sid);
    // 有边车目录却取不到（agent-trace 版本旧 / 解析失败）也要给话，不能留个空壳。
    if (!d) { post({ setup: t("mates.fetchFail") }); return; }
    const all = Object.values(d.agents ?? {});
    post({
      // 上限 12 行：76 个 agent 内联展开会把主看板彻底冲垮，超出的给一条「去协作树」。
      agents: all.slice(0, INLINE_AGENT_CAP).map((a) => ({
        id: a.id, type: a.type, desc: a.desc,
        state: a.state, running: a.running, tokens: a.tokens,
      })),
      more: Math.max(0, all.length - INLINE_AGENT_CAP),
    });
    return;
  }
  if (msg.action === "collab" && msg.sessionId) {
    collabProvider?.openFor(msg.sessionId);
    return;
  }
  // 搜索框聚焦/失焦：只记状态供 autoRefresh 判断，不取数不重渲染。
  if (msg.action === "searchFocus") {
    searchFocused = !!msg.on;
    return;
  }
  // 提交搜索（Enter / ↻ / ✕清除）：空 query → 回默认 live 视图；非空 → grep 全扫快照。
  if (msg.action === "search") {
    const q = (msg.query || "").trim();
    setSearchQuery(q || null);
    searchFocused = false;
    // 换查询：上一个 grep 的结果没人要了，杀掉它（唯一传 cancelPrevious 的地方）。
    refresh(true);
    return;
  }
  // 回报徽章（0.11.29）：打开子会话交回的回报。路径**从本机这一帧的数据里取**，不信 webview 传来的：
  // 只认本机行、文件名 report-*.md、文件还在。打开不算已读（已读只由派出者 `spawn-session read` 记）。
  if (msg.action === "openReport") {
    const s = localActionRow(String(msg.sessionId || ""), undefined, msg.targetRef);
    const p = s?.report_path || "";
    if (!p || !/^report-[^\\/]+\.md$/.test(path.basename(p)) || !fs.existsSync(p)) {
      vscode.window.showWarningMessage(t("rep.missing"));
      return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(p), { preview: true });
    return;
  }
  // 总台台账（0.54.7）：只认本帧本机会话的有效交接路径及同目录orch-inflight.md。
  // 台账在渲染后消失也退回交接；Alt/Option点击直接走交接路径，不接受其他Markdown文件。
  if (msg.action === "openHandoff") {
    const p = typeof msg.path === "string" ? msg.path : "";
    // 同目录可能有多棒交接，图标带回的交接路径仍须命中本帧本机会话，才作为退回目标。
    const handoff = typeof msg.handoff === "string" ? msg.handoff : undefined;
    const known = lastBoard.sessions.find((x) => {
      if (x.__remote || (handoff !== undefined && x.handoff_ref !== handoff)) return false;
      const ledger = orchLedgerPath(x.handoff_ref || "");
      return !!ledger && (p === x.handoff_ref || p === ledger);
    });
    if (!known) return;
    const target = fs.existsSync(p) ? p : known.handoff_ref!;
    if (!fs.existsSync(target)) return;
    await vscode.window.showTextDocument(vscode.Uri.file(target), { preview: true });
    return;
  }
  // 编排会话段头的「等你拍板N」（0.15.0）：巡检摘要里停下等拍板的线，选一条打开它的回报。路径来自本帧后端给的摘要，
  // 照回报徽章的判法再核一遍（文件名 report-*.md、文件还在）。
  // 摘要行的「待接手N」（0.46.0）：列出名单，选一行在看板里定位
  if (msg.action === "todoPick") {
    await pickTodo();
    return;
  }
  // 「待你看的交付物」：webview 只传交付ID，路径与工作根取本机这一帧的数据
  if (msg.action === "delivCopy") {
    await delivCopy(msg.id);
    return;
  }
  if (msg.action === "delivMark") {
    await delivMark(msg.ids, msg.state);
    return;
  }
  if (msg.action === "orchDecide") {
    // 组段头的小签带 group（0.41.0）：只列本组的
    await pickDecision(lastBoard.work?.orch_digest, typeof msg.group === "string" && msg.group ? msg.group : undefined);
    return;
  }
  // 段头的待决文件告警图标（0.47.0）：打开待决文件改错。路径取本帧后端给的摘要，不收 webview 传的，照回报的判法核一遍
  if (msg.action === "openPending") {
    await openPendingFile(lastBoard.work?.orch_digest?.pending?.path || "");
    return;
  }
  // 编排会话段头的等待开关（0.17.0）：开关文件只经脚本写（格式只在 session_board.py），写完刷新
  if (msg.action === "orchSwitch") {
    if (msg.to !== "on" && msg.to !== "off") return;
    const r = await runScript([`--orch-switch=${msg.to}`]);
    if (typeof r.on !== "boolean") vscode.window.showErrorMessage(t("lane.patrolFail", { e: r.error || "?" }));
    refresh();
    return;
  }
  // 树头的会话图图标（0.14.0）：同右键「在会话图里显示」
  if (msg.action === "graph") {
    showSessionGraph(typeof msg.sessionId === "string" ? msg.sessionId : undefined);
    return;
  }
  // Creation uses registered application authority, retaining the verified legacy entry.
  if (msg.action === "newSession") {
    await pickNewSession();
    return;
  }
  // 点顶栏右上角的到期日：开新会话、预填迁移命令（Claude Code 的 /open 认 prompt 参数，只填不发，
  // 同 task-board 的 startTask）。迁移本身在 tools/cc-migrate/spawn_successor.py，这里不碰。
  if (msg.action === "migrateEnv") {
    openMigrate();
    return;
  }
  // 🧹 批量归档古老已结束会话：dry-run 预览 → modal 确认 → apply。destructive+bulk 三道闸。
  if (msg.action === "cleanupStale") {
    const d = staleDays();
    // ① dry-run 全扫 ~5s，包进度提示防像卡死
    const preview = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t("cleanup.scanning") },
      () => runScript([`--trash-stale=${d}`, `--stale-days-machine=${staleDaysMachine()}`])
    );
    if (!preview.ok) { vscode.window.showErrorMessage(t("cleanup.fail", { e: preview.error || "?" })); return; }
    type Cand = { title: string; age_days: number };
    const cands = (preview.candidates as Cand[]) || [];
    const candsM = (preview.candidates_machine as Cand[]) || [];
    const dm = Number(preview.days_machine ?? staleDaysMachine());
    if (cands.length === 0 && candsM.length === 0) {
      vscode.window.showInformationMessage(t("cleanup.none", { d })); return;
    }
    // ② 预览 modal【分两栏】：你亲手标过的（d 天线）/ 机器判定的（dm 天线，默认不清）。
    // 删东西哪怕可恢复也该由用户授权，机器猜的那栏必须让他显式点第二个按钮。
    const fmt = (arr: Cand[]) => arr.length
      ? arr.slice(0, 6).map((c) => `· ${c.title}（${c.age_days}d）`).join("\n")
        + (arr.length > 6 ? `\n… +${arr.length - 6}` : "")
      : "—";
    const yesManual = t("cleanup.yesManual", { n: cands.length });
    const yesBoth = t("cleanup.yesBoth", { n: cands.length + candsM.length });
    const buttons = [] as string[];
    if (cands.length) buttons.push(yesManual);
    if (candsM.length) buttons.push(yesBoth);
    const pick = await vscode.window.showWarningMessage(
      t("cleanup.confirmTwo", {
        d, n: cands.length, list: fmt(cands),
        dm, nm: candsM.length, listm: fmt(candsM),
      }), { modal: true }, ...buttons
    );
    if (pick !== yesManual && pick !== yesBoth) return; // 取消
    // ③ apply（两栏都要清时才带 --include-machine）
    const args = [`--trash-stale=${d}`, `--stale-days-machine=${dm}`, "--apply"];
    if (pick === yesBoth) args.push("--include-machine");
    const r = await runScript(args);
    if (r.ok) { vscode.window.showInformationMessage(t("cleanup.done", { n: Number(r.trashed ?? 0) })); refresh(); }
    else vscode.window.showErrorMessage(t("cleanup.fail", { e: r.error || "?" }));
    return;
  }
  // “列”按钮：多选 QuickPick 勾选显示哪些列 → 写回 cutletBro.columns 配置 → 刷新。
  // 勾选=显示；全不勾=只剩 state/title。
  //
  // 【写完必须回读比对，不能写完就当成了】2026-09-15 用户报「取消勾选了 CPU/mem/total
  // 但列还在」。原来这里是裸 `await update(..., Global)`：不 try/catch、不校验，于是
  // **两条静默失败路径**都表现为「点了没反应」，用户无从分辨自己是没点 OK 还是写挂了：
  //   ① 写入抛异常 —— 用户设置 settings.json 有语法错、或该文件只读。异常在消息处理器里
  //      变成一个没人看的 unhandled rejection。
  //   ② 写成功但【被更高优先级作用域盖掉】—— 工作区/文件夹设置里有显式值时，Global 写了
  //      也不生效。这条尤其阴：配置文件里确实多了一行，回看设置还以为存上了。
  // 解法不是去枚举成因，而是**认生效值**：先把 target 选在真正会赢的那一层（inspect 找
  // 显式值，跟 migrateNewColumns 同一套判据），写完再 `enabledColumns()` 回读，比对不上
  // 就说出来。回读是确定性的，不依赖我们有没有想全失败模式。
  if (msg.action === "columns") {
    const opts: Array<{ id: string; label: string }> = [
      { id: "branch", label: t("col.branch") },
      { id: "project", label: t("col.proj") },
      { id: "uuid", label: t("col.uuid") },
      { id: "mem", label: t("col.mem") },
      { id: "cpu", label: t("col.cpu") },
      { id: "total", label: t("col.total") },
      { id: "ctx", label: t("col.ctx") },
      { id: "cost", label: t("col.cost") },
      { id: "ago", label: t("col.ago") },
    ];
    const cur = enabledColumns();
    const items = opts.map((o) => ({ label: o.label, id: o.id, picked: cur.has(o.id) }));
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: t("act.columnsTip"),
      // placeHolder 不再复读 title —— 用它讲「怎么才算保存」。失焦即取消是 QuickPick 的
      // 原生行为，没法改，只能把它说出来（用户就是在这上面栽的）。
      placeHolder: t("act.columnsHint"),
    });
    if (picked === undefined) return; // 取消（不改）
    const ids = (picked as Array<{ id: string }>).map((p) => p.id);
    const cfg = vscode.workspace.getConfiguration("cutletBro");
    const insp = cfg.inspect<string[]>("columns");
    // 写在【会赢的那一层】：谁有显式值就写谁，都没有才写 Global。否则工作区里躺着一个旧值，
    // 我们往 Global 写一辈子也不生效。
    const target = insp?.workspaceFolderValue !== undefined
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : insp?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    try {
      await cfg.update("columns", ids, target);
    } catch (e) {
      vscode.window.showErrorMessage(t("cols.fail", { e: String((e as Error)?.message ?? e) }));
      return;
    }
    // 回读生效值。写进去了 ≠ 生效了 —— 还有可能被更高优先级作用域盖掉（远程窗口的
    // Machine 设置就折进 globalValue 之外的那一层，inspect 看不全）。集合比对，不看顺序。
    const eff = enabledColumns();
    const want = new Set(ids);
    if (eff.size !== want.size || [...want].some((c) => !eff.has(c))) {
      vscode.window.showWarningMessage(t("cols.shadowed", { c: [...eff].join(", ") || "—" }));
    }
    refresh();
    return;
  }
  // 多选批量（Ctrl/Cmd/Shift + 点整行选中）：一次 quick-pick 五选一（结束 / 暂停 / 加入分组 / 取消全部选中 / 删除），
  // 删除再加一道 modal。
  // 【不乐观清空选择集】——两个弹窗都可能被取消；执行完 refresh，已处理的行由
  // webview 侧的 prune 自动剔掉。
  if (msg.action === "batchSelected") {
    const items = (msg.items as Array<{ id: string; proj: string; live?: boolean; targetRef?: SessionRef }>) || [];
    if (!items.length) return;
    const n = items.length;
    // 搜索帧不放归组（0.18.0）：只含命中的行，算不全一整块。QuickPick 没有禁用态，只能不放、在 placeHolder 说原因
    const inSearch = !!lastBoard?.__query;
    const OPTS = [
      { label: t("sel.done"), description: t("sel.doneDesc"), act: "done" },
      // 勾了一批之后最自然的下一步就是归组，否则得一条条点（Ona 侧提的建议，确实）
      ...(inSearch ? [] : [{ label: t("sel.group"), description: t("sel.groupDesc"), act: "group" }]),
      // 取消全部选中（0.11.12，owner 要的）：原来想清空只能一条条 Ctrl + 点击、或普通点一下某行（那会顺带打开它）。
      // 排在删除前面：删除仍然最后（破坏性动作别挨着常用项）。
      { label: t("sel.clear"), description: t("sel.clearDesc", { n }), act: "clear" },
      { label: t("sel.trash"), description: t("sel.trashDesc"), act: "trash" },
    ];
    const pick = await vscode.window.showQuickPick(OPTS, {
      title: t("sel.pick", { n }), placeHolder: inSearch ? t("sel.pickSearch", { n }) : t("sel.pick", { n }),
    });
    if (!pick) return;
    // 只动 webview 里的选中态，不碰任何会话，所以不走 runScript、不弹「已处理 N 个」。
    if (pick.act === "clear") {
      if (view && webviewReady) view.webview.postMessage({ type: "clearSel" });
      return;
    }
    let r: { ok: boolean; error: string | null; [k: string]: unknown };
    if (pick.act === "trash") {
      const validTargets = () => items.every((item) => {
        const row = localActionRow(item.id, undefined, item.targetRef);
        return row && engineOf(row) === "claude-code" && row.project_dir === item.proj;
      });
      if (!validTargets()) { vscode.window.showWarningMessage(t("act.archiveUnavailable")); return; }
      const yes = t("sel.trashYes", { n });
      // 预告会被跳过几个。判据用 state 不用 pid：pid=0 的活会话正是 P0 的根源
      // （新开的会话 argv 没有 --resume，进不了 proc_map）。后端还会再拦一道。
      const liveN = items.filter((i) => i.live).length;
      const detail = liveN
        ? t("sel.trashDetail") + "\n\n" + t("sel.trashLive", { k: liveN })
        : t("sel.trashDetail");
      const ok = await vscode.window.showWarningMessage(
        t("sel.trashConfirm", { n }), { modal: true, detail }, yes
      );
      if (ok !== yes) return;
      if (!validTargets()) { vscode.window.showWarningMessage(t("act.archiveUnavailable")); return; }
      // id:proj 成对传；「运行中不删」的真保护在 Python 侧再查一次 proc_map
      r = await runScript([`--trash-many=${items.map((i) => `${i.id}:${i.proj}`).join(",")}`]);
    } else if (pick.act === "group") {
      // 写整块（0.18.0）：选中会话所在的单位并起来、去重；编排会话段里的行跳过。核对写入数和这条提示都只在归组这一支，
      // 下面那段「已处理 N 个」是了结、暂停、删除共用的，不动。批量菜单没有「移出分组」（pickGroup("")），这次不补
      if (!lastBoard || lastBoard.__query) return;
      const tg = groupTargets(items.map((i) => i.id), lastBoard);
      if (!tg.ids.length) { vscode.window.showWarningMessage(t("sel.groupNone")); return; }
      const g = await pickGroup("");
      if (!g) return;                       // 取消
      const gr = await runScript([`--group-many=${tg.ids.join(",")}`, `--group-id=${g.gid}`]);
      if (!gr.ok || Number(gr.count) !== tg.ids.length) {
        vscode.window.showErrorMessage(t("sel.fail", { e: gr.error || t("act.groupShort", { n: Number(gr.count ?? 0), m: tg.ids.length }) }));
        refresh();
        return;
      }
      vscode.window.showInformationMessage(
        t(g.gid ? "sel.groupOk" : "sel.groupCleared", { t: g.label, n, m: tg.ids.length })
        + (tg.skipped ? t("sel.groupSkip", { k: tg.skipped }) : ""));
      if (view && webviewReady) view.webview.postMessage({ type: "clearSel" });
      refresh();
      return;
    } else {
      r = await runScript([`--done-many=${items.map((i) => i.id).join(",")}`]);
    }
    if (r.ok) {
      const skipped = ((r.skipped as unknown[]) || []).length;
      vscode.window.showInformationMessage(
        skipped ? t("sel.okSkipped", { n: Number(r.count ?? 0), k: skipped })
                : t("sel.ok", { n: Number(r.count ?? 0) })
      );
      // 【成功后】清空选择：这一批已经处理完了，还全选着既碍眼又容易误操作第二次。
      // 注意只在成功分支清——取消 quick-pick / 取消 modal 时必须原样保留（那是作者的坑 3）。
      if (view && webviewReady) view.webview.postMessage({ type: "clearSel" });
      refresh();
    } else {
      vscode.window.showErrorMessage(t("sel.fail", { e: r.error || "?" }));
    }
    return;
  }
  // 组头 ✏ 改组名：只改组这个实体，成员归属挂 id 所以一个都不动。
  if (msg.action === "renameGroup") {
    const gid = String(msg.groupId || "");
    if (!gid) return;
    const next = await vscode.window.showInputBox({
      prompt: t("grp.renamePrompt"), value: String(msg.groupName || ""), ignoreFocusOut: true,
    });
    if (next === undefined || next.trim() === "") return;   // 取消 / 空名 → 不改
    const r = await runScript([`--rename-group=${gid}`, `--group-name=${next}`]);
    if (r.ok) { vscode.window.showInformationMessage(t("grp.renameOk", { t: next.trim() })); refresh(); }
    else vscode.window.showErrorMessage(t("grp.fail", { e: r.error || "?" }));
    return;
  }
  // 组头 🗑 删组：destructive 但只删「组」这个标签，会话一个不动 → modal 里把这点说死。
  if (msg.action === "deleteGroup") {
    const gid = String(msg.groupId || "");
    if (!gid) return;
    const nm = String(msg.groupName || "");
    const yes = t("grp.deleteYes");
    const pick = await vscode.window.showWarningMessage(
      t("grp.deleteConfirm", { t: nm }),
      { modal: true, detail: t("grp.deleteDetail", { n: Number(msg.groupN || 0) }) },
      yes
    );
    if (pick !== yes) return;
    const r = await runScript([`--delete-group=${gid}`]);
    if (r.ok) { vscode.window.showInformationMessage(t("grp.deleteOk", { t: nm })); refresh(); }
    else vscode.window.showErrorMessage(t("grp.fail", { e: r.error || "?" }));
    return;
  }
  // 拖拽排序落盘：整序覆盖（比 move-to-index 抗并发）。失败只提示，不回滚 UI——下一帧
  // refresh 会用磁盘上的真顺序重渲染，自然纠正。
  if (msg.action === "reorderGroups") {
    const order = (msg.order as string[] | undefined) || [];
    if (!order.length) return;
    const r = await runScript([`--reorder-groups=${order.join(",")}`]);
    if (r.ok) refresh();
    else vscode.window.showErrorMessage(t("grp.reorderFail", { e: r.error || "?" }));
    return;
  }
  // Preserve the legacy open entry during the P2 migration. Rebuild its URI
  // from the session key; the webview cannot choose an arbitrary destination.
  if (!msg.action && msg.link) {
    let id: string;
    try { id = new URL(String(msg.link)).searchParams.get("session") || ""; }
    catch { return; }
    const row = localActionRow(id, undefined, msg.targetRef);
    const prompt = promptOf(String(msg.link));
    if (!id) return;
    if (!row && (msg.targetRef !== undefined || lastBoard.sessions.some((s) => s.session_id === id))) {
      vscode.window.showWarningMessage(missingActionContext());
      return;
    }
    if (row) {
      const router = actions(), legacy = candidateRegistrations.get(engineOf(row));
      // Compatibility applies only to the unchanged original registration.
      // Replacing it or updating its context opts this row into the new port;
      // unknown/unsupported never fall back to another harness's legacy route.
      if (!legacy?.legacyOpen || legacy.router !== router || legacy.token !== router.token(engineOf(row))) {
        await nativeSessionAction("open_existing", row, actionSource(), prompt === undefined ? {} : { prompt });
        return;
      }
    }
    await openNativeSession(row, deepLink(encodeURIComponent(id)) + (prompt === undefined ? "" : `&prompt=${encodeURIComponent(prompt)}`), id);
    return;
  }
  // The new action entry requires a qualified host row and P1 validation.
  if (msg.action === "openExisting") {
    const id = String(msg.sessionId || "");
    const row = localActionRow(id, undefined, msg.targetRef);
    if (!row) { vscode.window.showWarningMessage(missingActionContext()); return; }
    if (row.engine_run_dir) await handleMessage({ action: "openReport", sessionId: row.session_id, targetRef: row.session_ref });
    else await nativeSessionAction("open_existing", row, actionSource());
    return;
  }
  if (msg.action === "stop" || msg.action === "archive") {
    const row = localActionRow(String(msg.sessionId || ""), undefined, msg.targetRef);
    if (row) await nativeSessionAction(msg.action === "stop" ? "interrupt" : "archive", row, actionSource(), {}, captured);
    return;
  }
  const { sessionId, projectDir, title } = msg;
  if (!sessionId) return;
  // ✓ 标记 / 取消：只需 sessionId。立即 refresh 反映。⏸ 的 pin/unpin 0.65.0删除。
  if (msg.action === "done" || msg.action === "undone") {
    const r = await runScript([`--${msg.action}=${sessionId}`]);
    if (!r.ok) {
      vscode.window.showErrorMessage(`${msg.action} failed: ${r.error || "?"}`);
      return;
    }
    refresh();
    // 【✓ 走 undo，不走 confirm】误点 ✓ 之后撤销要三步：那行沉进折叠的「已了结」段 →
    // 展开去找 → 再点一次。直觉解法是给 ✓ 加确认弹窗，但**那是拿高频给低频上税**
    // ——当前 42 行标着 done，为拦住偶尔一次误点，让每一次正确操作都多一次点击。
    // undo 的成本分布正好反过来：对的操作零成本，错的一秒回退。
    //
    // 只给 done 挂，undone 不挂：撤销本身还要能撤销，就成了噪音。
    // 不 await —— 这条通知会挂到用户点或超时，await 会把整个 handleMessage 卡住。
    if (msg.action === "done") {
      const label = title || sessionId.slice(0, 8);
      const undo = t("act.undo");
      vscode.window.showInformationMessage(t("act.doneToast", { t: label }), undo)
        .then((pick) => { if (pick === undo) handleMessage({ ...msg, action: "undone" }); });
    }
    return;
  }
  // 「更多」菜单：把低频动作从行内浮层收进 quick-pick。
  //
  // **实现方式是「选完递归回本函数」而不是各写一遍**：每个动作的逻辑（确认弹窗、
  // runScript 参数、成功/失败文案）都已经在下面各自的分支里，菜单只负责挑一个 action
  // 名再走同一条路。复制一份 = 改一处漏一处。
  //
  // 两条排序规则：**删除永远排最后**（低频 + 破坏性，别让它挨着常用项）；
  // **嫁接只在 data-wt=1 的行出现**（0.45.0 起即 homeClass 判成 graft 的行：本仓库 `.claude/worktrees/` 下的 worktree；
  // 别的仓库的 worktree 不该嫁接进来，其余行选了也没有意义）。
  if (msg.action === "more") {
    // `blocked`: an entry that cannot run states why when selected, instead of closing silently.
    type Item = vscode.QuickPickItem & { act: string; blocked?: string };
    const items: Item[] = [
      // 选中此行（0.11.12，owner 要的）：多选原来只有 Ctrl/Cmd + 点击一个入口，不知道这个手势就选不了；
      // 结果同 Ctrl + 点击（选中态只在 webview 里，所以由 webview 带 selected 过来定文案，扩展回「要选中 / 要取消」）。
      msg.selected
        ? { act: "selectRow", label: `$(close) ${t("act.unselectRow")}` }
        : { act: "selectRow", label: `$(check) ${t("act.selectRow")}` },
      { act: "rename", label: `$(edit) ${t("act.rename")}` },
      { act: "copySid", label: `$(copy) ${t("act.copyId")}` },
      // ⏸ 稍后再说2026-08-31从行内下放到这里，0.65.0删除。
    ];
    if (msg.worktree) items.push({ act: "graft", label: `$(repo-clone) ${t("act.graft")}` });
    // 运行中不给删：判据与后端 _manage_trash 的守卫同源，别让菜单成为绕过它的后门
    // （行内那颗删除按钮这轮已移进本菜单，所以这里是前端唯一的闸）。
    const nativeRow = localActionRow(String(sessionId), undefined, msg.targetRef);
    const menuContext = nativeRow ? { router: actions(), harness: engineOf(nativeRow), token: actions().token(engineOf(nativeRow)) } : undefined;
    for (const [act, operation] of [["stop", "interrupt"]] as const) {
      // Listed only when this row's adapter declares the operation (a route, and
      // not a capability declared unsupported): an entry disabled for every
      // installed adapter carries no information.
      const harness = nativeRow && engineOf(nativeRow);
      if (!nativeRow || !harness || !actions().routes(operation, harness)) continue;
      let status = "unknown", reason = "", enabled = false;
      try {
        const context = await actionContext(harness);
        const profile = context?.profile, target = context && await actionTarget(nativeRow, context);
        ({ status, reason } = await actions().unbound(operation, harness, profile));
        if (status !== "unsupported" && profile && target) {
          const available = await actions().describe(operation, target, profile, actionSource());
          ({ enabled, reason } = available); status = available.capability.status;
        }
      } catch (e) { status = "unknown"; reason = String((e as Error).message || e); }
      if (status === "unsupported") continue;
      const why = availabilityText(operation, harness, status, reason) || `${actionLabel(operation)}: ${missingActionContext()}`;
      items.push(enabled ? { act, label: `$(primitive-square) ${actionLabel(operation)}` }
        : { act: "", label: `$(circle-slash) ${actionLabel(operation)}`, description: why, blocked: why });
    }
    // Unavailable delete: a short label and a short reason fit a 450px menu; selecting it shows the full sentence.
    const deleteHarness = nativeRow ? engineOf(nativeRow) : "";
    const deleteBlocked = !nativeRow ? [t("act.deleteNoRowShort"), t("act.deleteNoRow")]
      : deleteHarness !== "claude-code" ? [t("act.deleteOnlyCC"), t("act.deleteUnsupported", { h: harnessLabel(deleteHarness) })]
      : msg.live ? [t("act.liveNoDelete"), t("act.liveNoDeleteWhy")] : undefined;
    items.push(deleteBlocked
      ? { act: "", label: `$(trash) ${t("act.deleteShort")}`, description: deleteBlocked[0], blocked: deleteBlocked[1] }
      : { act: "delete", label: `$(trash) ${t("act.delete")}` });
    const pick = await vscode.window.showQuickPick(items, {
      title: title || sessionId,
      placeHolder: t("act.morePlaceholder"),
    });
    if (pick?.blocked) { vscode.window.showWarningMessage(pick.blocked); return; }
    if (!pick || !pick.act) return;
    return handleMessage({ ...msg, targetRef: nativeRow?.session_ref ?? msg.targetRef, action: pick.act }, menuContext);
  }
  // 选中 / 取消选中此行：选中态住在 webview（vscode.getState），扩展侧不持有，所以只回一条消息让它自己切。
  // 带上**要的结果**（on）而不是「切一下」：菜单文案是按打开那一刻的选中态写的，期间选中态若被别处改了，
  // 切一下就会做成和文案相反的事（独立复核 N4）。
  if (msg.action === "selectRow") {
    if (view && webviewReady) view.webview.postMessage({ type: "setSel", sessionId, on: !msg.selected });
    return;
  }
  // 复制会话 UUID：给 agent（Ona / 另一个 CC）喂会话时直接粘，不用自己去 ~/.claude/projects 里翻。
  if (msg.action === "copySid") {
    await vscode.env.clipboard.writeText(sessionId);
    vscode.window.showInformationMessage(t("act.copyIdOk", { t: sessionId }));
    return;
  }
  // 归组：QuickPick 选已有组（含空组）/ 新建 / 移出。只需 sessionId（分组存 ~/.config，
  // 不碰 transcript）。换掉原来的 InputBox 是为了治「靠拼写对齐」——手打多一个空格
  // 就分裂出一个长得一样的新组，选列表就不会。
  // 0.18.0 起写整块：这一行所在的单位（一个plan连同不在列表里的成员，或一棵会话树）一次写进同一个组，块不被拆开。
  // 搜索帧与编排会话段里的行，按钮本来画成不可点，这里再拦一道（宿主收到的消息不一定来自这一帧）。
  if (msg.action === "group") {
    if (!lastBoard) return;
    if (lastBoard.__query) { vscode.window.showWarningMessage(t("act.groupOffSearch")); return; }
    const tg = groupTargets([sessionId], lastBoard);
    if (!tg.ids.length) { vscode.window.showWarningMessage(t("act.groupOffOrch")); return; }
    const g = await pickGroup((msg.groupId as string) || "");
    if (!g) return; // 取消 / 取组列表失败
    const r = await runScript([`--group-many=${tg.ids.join(",")}`, `--group-id=${g.gid}`]);
    if (r.ok && Number(r.count) === tg.ids.length) {
      const m = tg.ids.length;
      vscode.window.showInformationMessage(g.label
        ? t(m > 1 ? "act.groupOkN" : "act.groupOk", { t: g.label, m })
        : t(m > 1 ? "act.groupClearedN" : "act.groupCleared", { m }));
    } else {
      vscode.window.showErrorMessage(t("act.groupFail", { e: r.error || t("act.groupShort", { n: Number(r.count ?? 0), m: tg.ids.length }) }));
    }
    refresh();
    return;
  }
  if (!projectDir) return;
  // ⤵ 嫁接：把 worktree 会话的 transcript 复制进本工作区，使其能在主窗口 resume。
  // 拿到的是一次性快照 → 确认弹窗必须把分叉风险说死（作者原实现没解决这一条）。
  if (msg.action === "graft") {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) { vscode.window.showWarningMessage(t("graft.noWs")); return; }
    // project 目录名 = cwd 路径把 / . _ 都换成 -（本机 267/273 实测吻合，
    // 不符的 6 个都是 cwd 已被切走的 worktree 会话，不影响这里用工作区根算目标）
    const toProject = ws.replace(/[/._]/g, "-");
    if (toProject === projectDir) return;   // 已经在本工作区，没有嫁接的意义
    const yes = t("graft.yes");
    const pick = await vscode.window.showWarningMessage(
      t("graft.confirm", { t: title || sessionId }), { modal: true, detail: t("graft.detail") }, yes
    );
    if (pick !== yes) return;
    const r = await runScript([`--graft=${sessionId}`, `--project=${projectDir}`, `--to-project=${toProject}`]);
    if (r.ok) { vscode.window.showInformationMessage(t("graft.ok")); refresh(); }
    else vscode.window.showErrorMessage(t("graft.fail", { e: r.error || "?" }));
    return;
  }
  if (msg.action === "rename") {
    const next = await vscode.window.showInputBox({
      prompt: t("act.renamePrompt"),
      value: title || "",
      ignoreFocusOut: true,
    });
    if (next === undefined || next.trim() === "") return; // 取消 / 空 → 不改
    // dash 开头的值必须用 --opt=value 形式（见 runScript 注释）
    const r = await runScript([`--rename=${sessionId}`, `--project=${projectDir}`, `--title=${next}`]);
    if (r.ok) {
      vscode.window.showInformationMessage(t("act.renameOk", { t: next.trim() }));
      refresh();
    } else {
      vscode.window.showErrorMessage(t("act.renameFail", { e: r.error || "?" }));
    }
  } else if (msg.action === "delete") {
    const sourceRow = () => {
      const row = localActionRow(String(sessionId), undefined, msg.targetRef);
      return row && engineOf(row) === "claude-code" && row.project_dir === projectDir ? row : undefined;
    };
    if (!sourceRow()) { vscode.window.showWarningMessage(t("act.archiveUnavailable")); return; }
    const pick = await vscode.window.showWarningMessage(
      t("act.deleteConfirm", { t: title || sessionId }),
      { modal: true, detail: t("act.deleteDetail") },
      t("act.deleteYes")
    );
    if (pick !== t("act.deleteYes")) return; // 取消
    if (!sourceRow()) { vscode.window.showWarningMessage(t("act.archiveUnavailable")); return; }
    const r = await runScript([`--trash=${sessionId}`, `--project=${projectDir}`]);
    if (r.ok) {
      vscode.window.showInformationMessage(t("act.deleteOk"));
      refresh();
    } else {
      vscode.window.showErrorMessage(t("act.deleteFail", { e: r.error || "?" }));
    }
  }
}

/** 看板webview放行的桌宠目录（换行拼接）；设置改了之后与它比，变了才提示重开。 */
let avatarRootsKey = "";
let avatarNotifiedKey = "";

class BoardViewProvider implements vscode.WebviewViewProvider {
  resolveWebviewView(v: vscode.WebviewView): void {
    view = v;
    webviewReady = false;   // 新 webview：等它 post {type:ready} 才能收数据
    unacked = 0;
    // 桌宠目录只在这里放行一次：重设 options 会让VS Code重载整个iframe，滚动位置和搜索框会丢。
    // 放行之外的图不出（avatarHtml 按 setAvatarUri 的第二个参数判），设置改了之后等Reload Window。
    // 放的是 pets/、avatars/、内置缓存与设置里的目录，不放 $CODEX_HOME 本身（auth.json、config.toml在那）。
    const roots = avatarRoots(codexHome(), avatarOverrides());
    avatarRootsKey = roots.join("\n");
    v.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extUri, "media"), ...roots.map((d) => vscode.Uri.file(d))],
    };
    setAvatarUri((f) => v.webview.asWebviewUri(vscode.Uri.file(f)).toString(), roots);
    cspSource = v.webview.cspSource;
    v.webview.html = renderShell();   // 静态骨架只设一次；数据走 postMessage 增量推送
    v.webview.onDidReceiveMessage((msg) => handleMessage(msg));
    // 视图可见时立即刷一次（之前隐藏期间没刷）；销毁时解引用
    v.onDidChangeVisibility(() => {
      if (v.visible) refresh();
    });
    v.onDidDispose(() => { view = undefined; webviewReady = false; setAvatarUri(undefined); });
    refresh();
  }
}

// 新增可选列的一次性迁移。
//
// 为什么必须有：用户**一旦点过右上角「列」按钮**，settings.json 里就会留下一份【显式】
// 数组，从此 package.json 里的 default 永远不再生效——之后任何新增的列对这些老用户
// **静默不出现**，他们只会觉得「新版本没这功能」。uuid 列实测就这么踩到了。
//
// 做法：对每个新列做一次性追加，用 globalState 记账（只做一次）；用户之后自己取消勾选
// 就永久生效，不会每次启动又被加回来。显式设成 `[]`（我全都不要）的人也不动——那是
// 明确表达过的意图，不是「没跟上新版本」。
const NEW_COLS_TO_MIGRATE = ["uuid", "cost"];

async function migrateNewColumns(ctx: vscode.ExtensionContext): Promise<void> {
  const done = ctx.globalState.get<string[]>("colsMigrated") ?? [];
  const todo = NEW_COLS_TO_MIGRATE.filter((c) => !done.includes(c));
  if (!todo.length) return;
  const cfg = vscode.workspace.getConfiguration("cutletBro");
  const insp = cfg.inspect<string[]>("columns");
  // 只管【显式设过】的；没设过的人吃 package.json 默认（新列开不开由那里的 default 决定）。
  const explicit = insp?.globalValue ?? insp?.workspaceValue;
  const target = insp?.globalValue !== undefined
    ? vscode.ConfigurationTarget.Global
    : vscode.ConfigurationTarget.Workspace;
  if (Array.isArray(explicit) && explicit.length) {
    const add = todo.filter((c) => !explicit.includes(c));
    if (add.length) {
      const next = [...explicit];
      const at = next.indexOf("project");   // 插在 project 之后，保持列序直觉
      next.splice(at >= 0 ? at + 1 : next.length, 0, ...add);
      try {
        await cfg.update("columns", next, target);
      } catch {
        return;      // 写不进去（只读配置等）就别记账，下次启动再试
      }
    }
  }
  await ctx.globalState.update("colsMigrated", [...done, ...todo]);
}

// ── 会话图的编辑器标签页（0.14.0）：只开一个，再点树头图标或右键菜单就复用它、定位到那棵树 ──
let graphPanel: vscode.WebviewPanel | undefined;
let graphFocusPending: string | undefined;

function graphText(): GraphText {
  const k = ["title", "fit", "fitTip", "zin", "zout", "all", "allOff", "allTip", "relay", "branch", "takeover", "hint",
    "empty", "closedTrees"] as const;
  return Object.fromEntries(k.map((x) => [x, t(`graph.${x}`)])) as unknown as GraphText;
}

function postGraph(focus?: string): void {
  if (!graphPanel) return;
  const m = graphModel(lastBoard.sessions, focus);
  // 定位时连同为了露出它而打开的收起行一起发，页面照收；平时只发树，页面的开合以它自己存的为准
  const scheme = colorScheme();   // 同看板，跟着每一帧走（0.39.0）
  void graphPanel.webview.postMessage(focus ? { type: "graph", scheme, trees: m.trees, fold: m.fold, all: m.all, focus }
    : { type: "graph", scheme, trees: m.trees });
}

/** 打开会话图（命令 cutletBro.showSessionGraph 的实现）。sid 是要定位的会话：本帧里的本机会话才认，
 *  其余（远端行、不在本帧）照常打开、不定位。 */
export function showSessionGraph(sid?: string): void {
  const focus = sid && lastBoard.sessions.some((x) => x.session_id === sid && !x.__remote) ? sid : undefined;
  if (graphPanel) {
    graphPanel.reveal(undefined, false);
    postGraph(focus);
    return;
  }
  graphPanel = vscode.window.createWebviewPanel("cutletBro.sessionGraph", t("graph.title"), vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true });
  graphFocusPending = focus;
  graphPanel.webview.html = graphHtml(graphText(), crypto.randomBytes(16).toString("base64"));
  graphPanel.webview.onDidReceiveMessage((m) => { void onGraphMessage(m); });
  graphPanel.onDidDispose(() => { graphPanel = undefined; });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function onGraphMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "graphReady" || msg.type === "graphFold") {
    setGraphFold(msg.fold, msg.all);
    const f = msg.type === "graphReady" ? graphFocusPending : undefined;
    graphFocusPending = undefined;
    postGraph(f);
    return;
  }
  // 点卡片打开会话、点信封打开回报：都走看板那条路（深链前的无头警示、未读的清法、回报路径的核对都在那里）
  const sid = String(msg.sid || msg.sessionId || "");
  if (!lastBoard.sessions.some((x) => x.session_id === sid && !x.__remote)) return;
  if (msg.type === "graphOpen") await handleMessage({ link: deepLink(sid) });
  else if (msg.action === "openReport") await handleMessage({ action: "openReport", sessionId: sid });
}

export function activate(ctx: vscode.ExtensionContext): { registerSessionActionAdapter: typeof registerSessionActionAdapter; getBoardSnapshot: typeof getBoardSnapshot } {
  extCtx = ctx;                    // 给懒创建的 OutputChannel 留个登记处，见 rlog()
  extUri = ctx.extensionUri;
  extVersion = (ctx.extension.packageJSON?.version as string) || "";
  checkPythonVersion(ctx);         // 不阻塞激活；未识别的失败只记输出面板
  noteAdapterState();             // 第一帧回来之前就把认领菜单的上下文键按本机配置设好（0.36.0）
  memento = ctx.globalState;      // hook 自愈的 opt-in 记账，见 maybeHealHookWiring
  // 扩展安装根（`…/extensions/`）。重指只敢动落在它底下的陈旧路径，见 repointStaleHook。
  extensionsRoot = ctx.extensionUri.scheme === "file" ? path.dirname(ctx.extensionUri.fsPath) : "";
  // 升级后旧注册指向 `…cutlet-bro-<旧版本>/scripts/`（目录名带版本号），hook 静默不跑，
  // 而自愈只治 unwired、治不到它 —— 那一类会全数掉进 silent，用户得自己再点一次按钮。
  // 这里在启动时把够得着的那几份就地重指，一次性通知，不重复吵。
  try {
    const repointed = repointStaleHookRegistrations();
    if (repointed.length) {
      vscode.window.showInformationMessage(t("wire.repointed", { files: repointed.join("、") }));
    }
  } catch {
    /* 重指失败不该拖垮 activate：横幅照旧会把问题说出来 */
  }
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "cutletBro.open";
  statusBar.text = `$(pulse) ${t("sb.loading")}`;
  statusBar.show();
  ctx.subscriptions.push(statusBar);
  // 环境快到期的提醒（0.11.24）：单独一项，只在红档出现，面板收起来也看得到。见 updateLifeStatus。
  lifeStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
  lifeStatus.command = "cutletBro.migrateEnv";
  ctx.subscriptions.push(lifeStatus);
  // 本人 Ona PAT 还剩几天（0.59.1 起，配了 PAT 就一直显示）。见 updatePatStatus。
  patStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 102);
  patStatus.command = "cutletBro.renewPat";
  ctx.subscriptions.push(patStatus);

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, new BoardViewProvider(), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // 点状态栏 = 聚焦/打开看板视图（panel 区）
    vscode.commands.registerCommand("cutletBro.open", () =>
      vscode.commands.executeCommand(`${VIEW_ID}.focus`)
    ),
    // 手动 ↻ 顺带**强制重列环境**：环境列表平时 5min 才重列一次，而「我刚开了一台 Ona」
    // 正是用户会去点 ↻ 的时刻。不强制的话他会点一下、什么也没变、以为功能坏了。
    vscode.commands.registerCommand("cutletBro.migrateEnv", () => openMigrate()),
    vscode.commands.registerCommand("cutletBro.renewPat", () => openPatPage()),
    vscode.commands.registerCommand("cutletBro.refresh", () => {
      if (remoteEnabled()) { envListTs = 0; void remoteTick(); }
      return refresh();
    }),
    // 顶栏横幅那颗按钮的命令面板等价入口 —— 走同一条 handleMessage 分支，别复制一份实现。
    vscode.commands.registerCommand("cutletBro.fixPermHook",
      () => handleMessage({ action: "fixPermHook" })),
    // 会话行原生右键菜单 → 复制会话 UUID。**复用既有的 copySid 那条路，不复制剪贴板
    // 逻辑** —— 与 ⋯ 菜单同构（那边也是选完递归回 handleMessage），复制一份就是
    // 改一处漏一处。
    //
    // 入参是宿主从 data-vscode-context 摊平后给的（顶层键直接落在第一个参数上）。
    // 这里的 ctx?.sessionId 不是冗余守卫：handleMessage 里那句 if (!sessionId) return
    // 在两百多行后的解构点上，不是入口守卫，将来谁在解构前插一个读 sessionId 的分支
    // 就没人挡了。命令面板入口已用 commandPalette when:false 从源头堵掉，所以空入参
    // 只可能来自右键落在非会话行上。
    vscode.commands.registerCommand("cutletBro.copySessionId",
      (menuCtx?: { sessionId?: string }) => menuCtx?.sessionId
        ? handleMessage({ action: "copySid", sessionId: menuCtx.sessionId })
        : undefined),
    // 右键「标为已读 / 标为未读」（功能与官方侧边栏的同名菜单一致）。哪条出现由行上的 cutletUnread 决定。
    vscode.commands.registerCommand("cutletBro.markRead",
      (menuCtx?: { sessionId?: string }) => markUnread(menuCtx?.sessionId, false)),
    vscode.commands.registerCommand("cutletBro.markUnread",
      (menuCtx?: { sessionId?: string }) => markUnread(menuCtx?.sessionId, true)),
    // 右键「设为编排会话」「归入plan…」（0.12.0）：远端行没有（when 要 cutletLocal），实现见 claimWork。
    vscode.commands.registerCommand("cutletBro.setOrch",
      (menuCtx?: { sessionId?: string }) => claimWork(menuCtx?.sessionId, true)),
    vscode.commands.registerCommand("cutletBro.claimPlan",
      (menuCtx?: { sessionId?: string }) => claimWork(menuCtx?.sessionId, false)),
    // 会话图（0.14.0）：右键带着会话ID进来就定位到它那棵树；命令面板里不带参数，照常打开
    vscode.commands.registerCommand("cutletBro.showSessionGraph",
      (menuCtx?: { sessionId?: string }) => showSessionGraph(menuCtx?.sessionId))
  );

  // 未读：存储在本扩展自己的 globalState（官方那份是它私有的，读不到）。两次观察隔超过
  // 2.5 个刷新周期就不判转变（搜索态期间不取数、取数失败）。
  const refreshSec = Math.max(2, vscode.workspace.getConfiguration("cutletBro").get<number>("refreshSeconds") || 5);
  unreadStore = new UnreadStore(ctx.globalState);   // 自动归档也要读全量未读，见 maybeAutoArchive
  setUnreadTracker(new UnreadTracker(unreadStore, Math.max(12000, refreshSec * 2500)));
  ctx.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(onTabsChanged),
    vscode.window.tabGroups.onDidChangeTabGroups(onTabsChanged),
    { dispose: () => tabsTimer && clearTimeout(tabsTimer) },
  );

  // 会话内协作树：独立 provider、独立轮询间隔。它取数走 agent-trace，
  // 未配置 agentTracePath 时显示引导而非白屏（见 collabView.ts 的 frame()）。
  collabProvider = new CollabViewProvider(ctx.extensionUri);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(COLLAB_VIEW_ID, collabProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("cutletBro.openCollab", () =>
      vscode.commands.executeCommand(`${COLLAB_VIEW_ID}.focus`)
    ),
    // 反方向：协作树 → 主看板。0.5.5 拆容器之后两者是 panel 区**并列的两个 tab**
    // （cutletBroPanel / agentTracePanel），谁也压不着谁；本命令的作用因此从「把被压
    // 下去的主看板顶回来」变成「切回主看板那个 tab」—— 仍要留：只给去程不给回程，
    // 用户下钻之后会以为自己迷路了（实测反馈）。
    // 命令是**唯一实现**：标题栏菜单与 webview 内的返回条都调它，不各写一份。
    vscode.commands.registerCommand("cutletBro.backToMain", () =>
      vscode.commands.executeCommand(`${VIEW_ID}.focus`)
    ),
    vscode.commands.registerCommand("cutletBro.collabFollowCurrent", () =>
      collabProvider?.followCurrent()
    )
  );
  collabProvider.start(ctx);

  // 迁移完再刷新：先补上新列，第一帧就是对的（否则用户要等下一次刷新才看见）
  migrateNewColumns(ctx).finally(() => refresh());
  autoRefreshSec = Math.max(2, vscode.workspace.getConfiguration("cutletBro").get<number>("refreshSeconds") || 5);
  timer = setInterval(autoRefresh, autoRefreshSec * 1000);
  // 轮询之外再加两条推送路：等授权标记一落盘就刷、CLI 会话注册表一变就刷，
  // 别让秒级信号等下一个 5 秒窗口。
  watchPermFlags(ctx);
  ensureRegistryWatch();
  // 远端多环境：**自己一条独立定时**（25s），不搭本机那 5s 的车 —— 远端整拍 4~5s，
  // 塞进 5s 周期会把本机也拖慢，而两者的时效要求本来就差一个数量级。
  startRemote(ctx);
  startSelfUpdate(ctx);
  ctx.subscriptions.push({ dispose: () => { if (timer) clearInterval(timer); if (backoffTimer) clearTimeout(backoffTimer); } });
  // 别的仓库的会话（0.45.0）：先算判据输入；认领别的窗口交过来的会话只在激活与变成聚焦时做，刷新时只清过期。
  void recomputeScope();
  claimPendingOpens();
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => { scopeAt = 0; void recomputeScope(); }),
    // 重新获焦时立刻刷一拍（后台可能已有 30 秒没取数）：走唤醒入口，复用它的去抖与在飞排队。
    vscode.window.onDidChangeWindowState((e) => { if (e.focused) { claimPendingOpens(); onWakeSignal(); } }),
  );
  // 改配色（0.39.0）：马上刷一帧，看板、会话图与「待接手」一起换色，不等下一个刷新周期
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("cutletBro.colorScheme")) void refresh();
    // 换桌宠（0.71.0）：清缓存马上重画；放行目录变了要Reload Window才读得到（看板开着
    // retainContextWhenHidden，关掉再开不会重走 resolveWebviewView），提示一次
    if (e.affectsConfiguration("cutletBro.harnessAvatars")) {
      avatarCache = undefined;
      const key = avatarRoots(codexHome(), avatarOverrides()).join("\n");
      if (view && key !== avatarRootsKey && key !== avatarNotifiedKey) {
        avatarNotifiedKey = key;
        void vscode.window.showInformationMessage(t("avatar.reopen"));
      }
      void refresh();
    }
  }));
  return { registerSessionActionAdapter, getBoardSnapshot };
}

export function deactivate(): void {
  if (timer) clearInterval(timer);
  stopSelfUpdate();
}
