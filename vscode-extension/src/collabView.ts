// 会话内多 agent 协作树 —— cutlet-bro 的第二个量程。
//
// 主看板回答「我开着的 N 个会话里，哪个该我接管」（跨会话）；本视图回答「**这一个**
// 会话里，我派出去的几个 agent 谁在干嘛、谁跟谁在对话、谁失败了」（会话内）。同一块
// 仪表盘的两个量程，故并入同一个扩展而不是再发一个。
//
// **数据全部来自 agent-trace，本文件不解析任何 transcript。** 单向依赖：
// cutlet-bro → agent-trace，反过来没有。TS 侧只负责取数与渲染。
//
// **刻意不复用 extension.ts 的模块级单例**（view / webviewReady / codiconCss /
// cspSource 那一组）：那些是 per-webview 的值却存成了全局，第二个视图共用会串首帧
// 握手与 CSP。这里全部收进实例字段，主看板一行不用改。
//
// 三种视觉（泳道 / 节点图 / 角色小队）共用同一份 state、同一套 token 映射，各自只是
// 一个纯函数 render(state)->html，跑在 webview 里。要加第四种得先问自己是不是设计错了。

import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { codiconStyle } from "./codiconInline";

export const COLLAB_VIEW_ID = "cutletBro.collab";

// 与 scripts/session_state.py 的 `_CLAUDE_HOME` 同口径，改一处必须改另一处：
// `CLAUDE_CONFIG_DIR` 一设，Claude Code 的 transcript 就全写进它下面的 projects/，
// 写死 `~/.claude` 会读到一棵【停止更新但仍然存在】的旧树 —— 不报错，只是永远停在
// 切换那一刻。协作树这边的症状是「扇出了却一个 agent 都画不出来」。
export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const PROJECTS_DIR = path.join(CLAUDE_HOME, "projects");

// 富 schema 比看板 JSON 大（含逐工具事件），默认 1MB 会静默截断 → JSON.parse 失败
// → 面板莫名空白。主看板的 fetchBoard 设了 8MB，这里同口径。
const MAX_BUFFER = 8 * 1024 * 1024;

// 「值得打断你」的三态。判据是**还有人可以操作**，不是「会话在跑」。
//
// 这三态**就是评审者给的建议**（#832 评审：「建议只对 RUN / DISPATCHED /
// STOPPED_AWAITING 弹窗，TERMINAL 的只进面板红条不弹窗」），实现与它一字不差。
// 下面这段解释的是另一件事：为什么不图省事直接用 payload 里现成的 in_progress 字段。
//
// 刻意不用 in_progress：它 = any(state in RUN|DISPATCHED)
// （collab_metrics.py:250/287），**不含 STOPPED_AWAITING**，而那恰恰是
// 「它停下等你回话」最该亮灯的时刻（agent_state.py 模块 docstring 的反例②）。
// 是白名单不是黑名单（不写 state !== "TERMINAL"）：state 来自 Python 侧
// st.get("state")，理论上可能读不出；白名单让「状态未知」默认落到不弹 ——
// 弹窗是打断性通道，该 fail-quiet，面板红条仍在、信息不丢。
const ACTIONABLE_STATES = new Set(["RUN", "DISPATCHED", "STOPPED_AWAITING"]);

// collab/3 起，Python 侧不再把 writes / reads / cmds / notify_count /
// duration_ms / state_reason 放进 payload。剥它们的**共同依据**是：本文件与
// extension.ts（主看板 ▸N 行内展开）两个 TS 消费方对它们都只有声明、零处消费，
// 而它们占掉整份 payload 的八成（实测 1962 KB → 369 KB）。
//
// ⚠️ 这六个**不是一类东西**，将来要找回信息时别一概而论：
//   · writes / reads / cmds 是算料 —— 聚合成 conflicts / dup_reads / dup_cmds /
//     artifacts 四项，那四项原样保留，信息仍在，走它们即可。
//   · notify_count / duration_ms / state_reason **不进任何聚合**，剥了就是彻底
//     没了。要用得回 Python 侧把它们放回 payload（并升 schema）。
//
// 口径的 SSOT 在 collab_metrics.PAYLOAD_DROP。
interface CollabAgent {
  id: string; type: string; desc: string;
  state: string;
  t0: number | null; t1: number | null; running: boolean;
  tokens: number | null; tool_uses: number | null;
  // events[].command 由 Python 侧截断到 collab_metrics.EVENT_CMD_MAX（40）。
  // 本文件显示它的唯一去处是 squadView 的 cut(…, 36)，故截断不影响任何渲染。
  events: Array<{ ts?: string; name: string; file_path?: string; command?: string; to?: string }>;
  sends: Array<{ to: string; ok: boolean | null }>;
}

interface CollabData {
  schema: string; session: string; in_progress: boolean;
  agents: Record<string, CollabAgent>;
  metrics: Record<string, number | boolean | null>;
  anchors: Array<{ ts: string | null; ms: number | null; text: string }>;
  conflicts: Array<{ agents: string[]; files: string[] }>;
  dup_reads: Array<{ value: string; agents: string[] }>;
  dup_cmds: Array<{ value: string; agents: string[] }>;
  artifacts: Record<string, string[]>;
  tree: { roots: string[]; children: Record<string, string[]> };
  // 一次 Workflow 编排。**不是 agent**，故 Python 侧刻意不放进 agents（放进去会被
  // 并行度 / 冲突 / 重复劳动当成一个参与者算）。但 tree 的 roots/children 里会出现
  // 它的 id（形如 workflow:<runId>），要来这张表解析 —— 这正是 collab/2 升版的原因。
  // 它也是 workflow 会话里 token 的**唯一**载体：逐 agent 回执对 workflow 派的
  // agent 不存在。旧版 agent-trace 不发这个字段，故可选，消费处一律 fail-soft。
  workflows?: Record<string, {
    run_id: string; node_id: string; name: string; summary: string;
    task_id: string | null; tokens: number | null; agent_ids: string[];
  }>;
}

/** 会话是怎么定下来的。三态而不是原来的二值 `guessed`，因为「用户手动选的」和
 *  「hook 精确信号」都不该标「推测」，但前者还要额外阻止自动跟随覆盖它。 */
type SessionOrigin = "user" | "hook" | "guess";

// ── 定位 agent-trace ──────────────────────────────────────────────
//
// `.vsix` **刻意不打包 agent-trace 的副本**：那会造成 SSOT 双写（agent-trace 的
// README 与 manifest 都把它定位成独立 SSOT），而副本必然滞后。代价是不配置时本视图
// 不可用 —— 所以必须给引导，不能白屏。下面先自动探测，探不到才要求手配。

export function resolveAgentTrace(): { path?: string; how: string } {
  const cfg = vscode.workspace.getConfiguration("cutletBro").get<string>("agentTracePath");
  if (cfg && fs.existsSync(cfg)) return { path: cfg, how: "配置项 cutletBro.agentTracePath" };
  for (const f of vscode.workspace.workspaceFolders || []) {
    const guess = path.join(f.uri.fsPath, "demos", "agent-trace", "agent_trace.py");
    if (fs.existsSync(guess)) return { path: guess, how: "在工作区里自动探测到" };
  }
  return { how: "未找到" };
}

// ── 定位「本会话」──────────────────────────────────────────────
//
// **扩展本身并不知道你此刻坐在哪个会话里**（它是个纯磁盘扫描器，只有 deepLink 是
// 单向往外跳的）。没有 hook 时只能启发式：取当前工作区目录下 mtime 最新的会话。
// 这是**推测**，UI 必须如实标注，不能装作确定。

const SPAWN_FLAG_DIR = path.join(os.homedir(), ".config", "session-board", "spawn");

// 读侧自己判新鲜，不指望写侧清理。`spawn_hook.py` 的 `_sweep()` 只挂在**写入路径**上
// （main() 里 record() 成功之后才跑），所以「没有新扇出」= 永不 GC —— 陈旧标记会一直
// 躺在盘上被采信，而且因为它是 hook 信号，UI 上还不标「推测」，等于用一个几天前的
// 会话冒充你此刻坐的那个。
//
// 这个窗口与 `spawn_hook.FLAG_TTL`（15min）同量级但**语义不同**：那条管「文件还留不
// 留」，这条管「还信不信它代表你此刻的会话」。写侧清不掉的时候读侧仍要自保，所以是
// 独立常量而非引用，不构成 SSOT 双写。
const HOOK_TRUST_MS = 15 * 60 * 1000;

/** hook 落的精确信号（可选加速器）。装了就不用猜；没装就退回下面的启发式。 */
function sessionFromHook(): string | undefined {
  let names: string[];
  try { names = fs.readdirSync(SPAWN_FLAG_DIR); } catch { return undefined; }
  const cwds = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
  let best: { id: string; ts: number } | undefined;
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const b = JSON.parse(fs.readFileSync(path.join(SPAWN_FLAG_DIR, n), "utf8"));
      // 只认当前工作区的会话，免得别的窗口的扇出把这块面板拽走。这里是**粗筛**：
      // 调用方会再用 inWorkspace() 做一次 cwd 严格相等校验。
      if (cwds.length && b.cwd && !cwds.some(c => String(b.cwd).startsWith(c))) continue;
      // spawn_hook.py:74/87 写的 ts 是 time.time()，**秒**，别忘了 ×1000
      const ts = Number(b.ts) * 1000;
      if (!isFinite(ts) || Date.now() - ts > HOOK_TRUST_MS) continue;
      if (!best || ts > best.ts) best = { id: b.session_id, ts };
    } catch { /* 半截文件/坏 JSON 忽略；hook 用原子替换写，正常读不到半截 */ }
  }
  return best?.id;
}

// **不要从工作区路径反推项目目录名。** 这里曾经是 `fsPath.replace(/\//g, "-")`，
// 漏了 `.`：Claude Code 把 `/` 和 `.` **都**换成 `-`，所以 `.claude/worktrees/x`
// 落地成 `--claude-worktrees-x`（两个连字符：一个来自 `/`、一个来自 `.`）。算错的
// 目录不存在 → readdir 抛错 → 面板显示「没找到会话」，全程不报错。命中面是**所有
// worktree 工作区**，而 AGENTS.md 恰恰要求改代码开 worktree。
//
// 换算规则的 SSOT 在 Python 侧：`session_state.py:128` 的注释、以及 main 的
// `_WORKTREE_MARK = "--claude-worktrees-"`。但正解不是在 TS 里补一个 `.` ——
// 那是把同一条规则抄成第二份、等着下次再漂移。`session_state.py` 从不做
// cwd→目录名换算，它扫 `projects/*/*.jsonl` 读记录里的 `cwd`。这里照它做。
const cwdCache = new Map<string, { mtime: number; cwd?: string }>();

/** 读 transcript 头部拿 `cwd`。transcript 可达几十 MB，为一个字段整读不划算，只取文件头。
 *  extension.ts 点「住在别处」的行时也用它找文件夹（0.45.0），别另写一份。 */
export function cwdOf(file: string, mtime: number): string | undefined {
  const hit = cwdCache.get(file);
  if (hit && hit.mtime === mtime) return hit.cwd;   // 内容没变就不重读，免得每轮全盘扫

  let cwd: string | undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      if (!line.includes("\"cwd\"")) continue;      // 首条常是 summary，没有 cwd
      try {
        const rec = JSON.parse(line);
        if (typeof rec.cwd === "string" && rec.cwd) { cwd = rec.cwd; break; }
      } catch { /* 末行可能被 64KB 切断，跳过 */ }
    }
  } catch { /* 读不到就当没有，不影响其它候选 */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 关不上也没别的可做 */ } }
  }
  cwdCache.set(file, { mtime, cwd });
  return cwd;
}

/** cwd 必须**等于**工作区根，不接受「在其下」。
 *
 * 试过放宽成 startsWith，被夹具当场证伪：`.claude/worktrees/x` 物理上嵌在仓库里，
 * 于是父仓库的面板会把 worktree 里**别人的**会话认成自己的——而 worktree 里通常
 * 正在干活、mtime 最新，必赢。精确匹配相对旧行为零回归（旧的按目录名精确拼，等价
 * 于精确匹配），只是把「目录名怎么拼」换成了「cwd 是什么」。 */
function sameWorkspace(cwd: string, root: string): boolean {
  return path.resolve(cwd) === path.resolve(root);
}

export interface Candidate { id: string; file: string; mtime: number }

/** 枚举所有项目目录下的 transcript，按 mtime 新→旧。**不解析 cwd**——那按需做，
 *  因为读 cwd 要开文件，而调用方通常只关心最前面命中的那一个。 */
export function listCandidates(): Candidate[] {
  const cands: Candidate[] = [];
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return cands; }
  for (const d of dirs) {
    // 跳过点开头的目录：`.trash` 是归档区，被归档的会话不该再被认成「本会话」
    if (!d.isDirectory() || d.name.startsWith(".")) continue;
    const dir = path.join(PROJECTS_DIR, d.name);
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const e of entries) {
      if (!e.endsWith(".jsonl")) continue;
      const file = path.join(dir, e);
      try {
        cands.push({ id: e.slice(0, -6), file, mtime: fs.statSync(file).mtimeMs });
      } catch { /* 单个文件读不到不影响整体 */ }
    }
  }
  cands.sort((a, b) => b.mtime - a.mtime);
  return cands;
}

/** 该候选的 cwd 是否**等于**某个工作区根。走 cwdCache，重复调用近乎免费。 */
export function inWorkspace(c: Candidate): boolean {
  const roots = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
  if (!roots.length) return false;
  const cwd = cwdOf(c.file, c.mtime);
  return !!cwd && roots.some(r => sameWorkspace(cwd, r));
}

/** 取数子进程的超时。抽成常量是因为 `CollabViewProvider` 的在途兜底要拿它算门槛
 *  （见 `BUSY_STUCK_MS`）—— 两个数字必须联动，不能各写各的。 */
export const FETCH_TIMEOUT_MS = 20000;

/** 在途标志的兜底门槛：超过这么久还没回来，就当它永远不会回来了，强制放行下一拍。
 *  取 `超时 + 10s` 余量 —— 正常的超时路径（20s 到点、回调必来）绝不会踩到它，
 *  只有「回调根本不来」才会。余量是给 SIGTERM 之后子进程收尾、事件循环排队留的。 */
export const BUSY_STUCK_MS = FETCH_TIMEOUT_MS + 10000;

export function fetchCollab(script: string, sessionId: string): Promise<CollabData | null> {
  return new Promise((resolve) => {
    cp.execFile("python3", [script, sessionId, "--collab-json"],
      { timeout: FETCH_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try { resolve(JSON.parse(stdout) as CollabData); } catch { resolve(null); }
      });
  });
}

// ── Provider（所有状态都是实例字段）──────────────────────────────

export class CollabViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private ready = false;
  private timer?: NodeJS.Timeout;
  private sessionId?: string;
  /** 会话是怎么定下来的。'user' = 主看板手动下钻（显式选择，自动跟随永不覆盖）；
   *  'hook' = spawn_hook 落的精确信号；'guess' = mtime 启发式。UI 上只有 'guess' 标「推测」。 */
  private origin: SessionOrigin = "guess";
  /** 上一轮枚举到的会话 id。用来识别「这轮才第一次出现的 transcript」= 新开的会话。
   *  只用 id 不用 cwd，所以是白拿的——listCandidates() 本来就要 readdir。 */
  private knownIds?: Set<string>;
  /** 会话代次。每换一次会话 +1，用来丢弃上一个会话在途的 fetch 响应。 */
  private sessionGen = 0;
  /** 取数子进程在途。**它与 `sessionGen` 是两件事**：那个守的是「换会话后丢弃陈旧
   *  响应」的**正确性**，管不住**进程堆叠** —— 轮询默认 2s 一拍、`fetchCollab` 超时
   *  20s，取数一旦变慢（慢盘 / 大扇出 / 机器负载高）最坏同时挂 10 个子进程，而它们扫的
   *  是同一批文件：越叠越慢、越慢越叠，是个正反馈。#832 第二轮评审专门点过这半条。 */
  private busy = false;
  /** 这一轮取数是什么时候起的（墙钟）。**给下面那个兜底用，不参与正常路径。** */
  private busySince = 0;
  /** 在途槽位的占有者编号。两处都要认它：`finally` 清标志前认一次（否则被兜底放行的
   *  那次取数**迟到落地**时会把「新那一拍」的闸一起解掉，守卫悄悄变弱），`await`
   *  回来之后再认一次（否则那份陈旧数据照样往下走、盖掉新的）。**只做前一半不算数** ——
   *  那只是「不误解别人的闸」，不是「作废」。 */
  private busyToken = 0;
  private lastAgentIds = new Set<string>();
  private lastData?: CollabData;
  private warned = new Set<string>();
  /** 用户刚点了「回到自动跟随」。**一次性**：resolveSession 读完立刻清掉，
   *  只让紧接着的那一轮绕过「当前会话还在就不动」的防乒乓短路。 */
  private refollow = false;

  constructor(private readonly extUri: vscode.Uri) {}

  resolveWebviewView(v: vscode.WebviewView): void {
    this.view = v;
    this.ready = false;
    v.webview.options = { enableScripts: true, localResourceRoots: [this.extUri] };
    // 图标用 codicon，不用 emoji（emoji 是彩色位图，不随主题 tint、在浅色主题下发糊，且各平台字形不一）。
    // 样式表连同字体内联进页面（0.11.9，见 codiconInline.ts），不再按 URI 另取。
    v.webview.html = shell(v.webview.cspSource);
    v.webview.onDidReceiveMessage((m) => this.onMessage(m));
    v.onDidChangeVisibility(() => { if (v.visible) void this.refresh(); });
    v.onDidDispose(() => { this.view = undefined; this.ready = false; });
    void this.refresh();
  }

  start(ctx: vscode.ExtensionContext): void {
    const sec = vscode.workspace.getConfiguration("cutletBro")
      .get<number>("collabRefreshSeconds") ?? 2;
    this.timer = setInterval(() => void this.refresh(), Math.max(1, sec) * 1000);
    ctx.subscriptions.push({ dispose: () => this.timer && clearInterval(this.timer) });
  }

  /** 每轮都跑的会话判据。返回 true 表示这轮换了会话。
   *
   *  三条通路，优先级从高到低：①用户手动下钻锁定 ②新鲜的 hook 精确信号
   *  ③冷启动 / 当前会话的 transcript 没了 ④同工作区**新开**的会话。
   *
   *  **刻意没有第⑤条「老会话之间按 mtime 迟滞接管」。** 本仓库的常态运行方式是
   *  「同容器并行多会话共享一棵工作树」（AGENTS.md），实测本机 9 份 transcript 的
   *  cwd 全部等于同一个工作区根 —— 它们对 inWorkspace() 是等价合法的跟随目标。
   *  有了⑤，面板会在别人的会话之间持续跳，再叠加 notifyIssues 就把**别人的**冲突和
   *  失败消息弹给你。④「这个 id 头一次出现」对每个会话只发生一次，既够用又不会乒乓。 */
  private resolveSession(): boolean {
    // 用户刚点了「回到自动跟随」。读完即清：只影响紧接着的这一轮。
    const refollow = this.refollow;
    this.refollow = false;

    if (this.origin === "user") return false;          // ① 显式选择，自动跟随不碰

    const cands = listCandidates();
    const byId = new Map(cands.map(c => [c.id, c]));
    const firstScan = this.knownIds === undefined;
    const fresh = firstScan ? [] : cands.filter(c => !this.knownIds!.has(c.id));
    this.knownIds = new Set(cands.map(c => c.id));     // 白拿：不需要读 cwd

    // ② hook 精确信号：随时能顶掉猜测；hook 消失则自然落回启发式（origin 变回 'guess'）
    const hookId = sessionFromHook();
    const hc = hookId ? byId.get(hookId) : undefined;
    if (hc && inWorkspace(hc)) return this.adopt(hc.id, "hook");

    const cur = this.sessionId ? byId.get(this.sessionId) : undefined;

    // ③ 冷启动 / 当前会话的 transcript 没了（归档进 .trash、被删）/ 用户刚解锁
    //    → 重挑最新命中的。
    //    **一个都没命中时返回 false 并保持 sessionId 不动**（cwdOf 是 fail-soft，
    //    读不到 cwd 就当不命中）—— 停在旧会话远好过把面板打成「什么都没有」。
    if (!this.sessionId || !cur || refollow) {
      const top = cands.find(inWorkspace);
      return top ? this.adopt(top.id, "guess") : false;
    }

    // ④ 新开的会话：第一次在候选表里见到这个 id 且 cwd 命中 → 立刻跟过去。
    //    「新开一个会话」是明确意图不是抖动；「第一次见」对每个 id 只发生一次，
    //    所以这条快路径天然不会造成 A/B 乒乓，cwd 解析也只对真·新文件付钱。
    for (const c of fresh) if (inWorkspace(c)) return this.adopt(c.id, "guess");

    return false;
  }

  /** 切到某个会话。返回 true 表示 id 真的变了（变了才清 per-session 状态）。 */
  private adopt(id: string, origin: SessionOrigin): boolean {
    const changed = id !== this.sessionId;
    this.sessionId = id;
    this.origin = origin;              // id 没变也要更新来源：对当前会话再点一次下钻 = 锁定
    if (!changed) return false;
    this.sessionGen++;                 // 丢弃上一个会话在途的 fetch 响应
    this.lastAgentIds.clear();         // 否则 B 的全部 agent 会被当「新扇出」弹面板
    this.lastData = undefined;         // 否则新 id 底下会显示上一个会话的数字
    // **不清 warned**：它的 key 已带 session 前缀（见 notifyIssues），清了反而会让
    // 「切走再切回」把同一条旧告警重弹一遍 —— 正是 🟠2 的去重要防的那件事。
    return true;
  }

  /** 主看板行点击 → 下钻到该会话的协作树。这是**显式选择**，此后自动跟随不再覆盖它，
   *  直到用户点标题栏的「跟随当前会话」解锁。 */
  openFor(sessionId: string): void {
    this.adopt(sessionId, "user");
    // 显式下钻一律重置：adopt 在 id 未变时不清，但用户的意图是「重新看这一个」，
    // 与改动前的 openFor 行为保持一致。
    this.lastAgentIds.clear();
    void vscode.commands.executeCommand(`${COLLAB_VIEW_ID}.focus`);
    // **先把新 id 推出去，再去取数。** 这一句不能省：`adopt()` 已经在这儿把 id 换好了，
    // 所以 `refresh()` 里的 `resolveSession()` 会返回 false ⇒ 它那句
    // `if (switched) this.post()` 不会触发；而取数在途时 `busy` 又会把这一拍拦掉。
    // 两下一凑，用户点一行 → 面板被 focus 弹到前台 → 显示的还是**上一个会话**的树，
    // 最长要等到下一拍（正常 ≤2s，取数卡住时就是 10–20s）。
    // `adopt()` 换了 id 就已经把 `lastData` 清成 undefined，所以这一推是「新 id +
    // 加载中」，不是拿旧数据冒充新会话。
    this.post();
    void this.refresh();
  }

  /** 解除锁定，回到自动跟随。命令与 webview chip 两个入口共用这一处实现。 */
  followCurrent(): void {
    this.origin = "guess";
    // **只把 origin 改回 guess 是不够的 —— 那就是「点了没反应」的成因。**
    // resolveSession 的③④两条都建立在「当前 sessionId 还在候选表里就别动」之上
    // （防乒乓，见它的 docstring）：解锁后 cur 仍然命中、fresh 也早就空了，
    // 于是四条判据一条都不触发，面板纹丝不动地停在刚解锁的那个会话上。
    // 而解锁的语义是「回到**现在**这个会话」，不是「从下一个新会话起才跟随」。
    //
    // 这个一次性标记让紧接着那一轮重判绕过上述短路，用完即清 —— 防乒乓的性质不变。
    //
    // **刻意不在这里直接清 sessionId**（那是最直觉的写法）：清了之后若
    // cands.find(inWorkspace) 一个都没命中（cwdOf() 读不到 cwd 时是 fail-soft），
    // sessionId 会停在 undefined，frame() 落进 kind:"empty"，面板从「停在旧会话」
    // 变成「什么都没有」—— 比不动更糟。用标记则天然安全：算不出候选就原地不动。
    this.refollow = true;
    void this.refresh();               // refresh 里的 resolveSession 会立刻重判
  }

  private onMessage(m: { type?: string }): void {
    if (m?.type === "ready") { this.ready = true; this.post(); return; }
    if (m?.type === "unpin") { this.followCurrent(); return; }
    // 内容区返回条。**走已注册的命令，不 import extension.ts 的 VIEW_ID** —— 那个常量
    // 是模块私有的，为它开个 export 会把两个视图从单向依赖拧成互相引用。标题栏菜单调的
    // 也是同一条命令，两个入口一个实现。
    if (m?.type === "back") void vscode.commands.executeCommand("cutletBro.backToMain");
  }

  private post(payload?: unknown): void {
    if (this.view && this.ready) void this.view.webview.postMessage(payload ?? this.frame());
  }

  private frame(): unknown {
    const at = resolveAgentTrace();
    if (!at.path) {
      return {
        kind: "setup",
        // 未配置时给引导，不是白屏、也不是报错 —— 这是 A 方案（不打包副本）的已知代价，
        // 缓解手段就是这条引导。
        msg: "协作树需要 agent-trace（不随扩展打包，避免 SSOT 双写）",
        hint: "在设置里填 cutletBro.agentTracePath 指向 agent_trace.py，"
            + "或把含 demos/agent-trace/agent_trace.py 的仓库加入工作区后自动探测",
      };
    }
    if (!this.sessionId) return { kind: "empty", msg: "当前工作区下没找到会话" };
    return {
      kind: "data", data: this.lastData, origin: this.origin,
      source: at.how,
    };
  }

  private async refresh(): Promise<void> {
    if (!this.view) return;
    // ══ 在途守卫分两段，位置都是故意的 ══════════════════════════════════
    // ① **卡死兜底**：放在最顶上、且**只放行不 return**。
    //   `finally` 只挡得住「promise 被 reject」，挡不住「promise 永不 settle」——
    //   而那正是这个守卫的本命场景。`execFile` 的 `timeout` 到点只发 SIGTERM，
    //   子进程赖着不死、或孙进程继承了 stdout 管道不关，回调就可以一直不来。
    //   整个 provider 没有第二处会清 `busy`，那样面板就永久停更，用户唯一出路是
    //   Reload Window —— 比原来的「多叠几个进程」**更差**。
    //   一句话：这个改动不许把「慢」换成「死」。
    //   放最顶上是因为下面有两条早退（`!at.path` / `!this.sessionId`）：放它们后面，
    //   卡死状态下只要恰好撞上早退，这一拍就连「放行」都做不了。
    //
    //   ⚠️ `elapsed < 0` 也要放行：`Date.now()` 是**墙钟不是单调钟**，笔记本挂起恢复、
    //   NTP 校正都能让它往回跳。真往回跳一小时而不判负，`elapsed` 就永远小于门槛，
    //   兜底彻底失效 —— 正好变回上一段亲手禁止的那个结局。
    //   这里**故意不换 `process.hrtime`**：单调钟在部分平台上挂起期间不走，反而会把
    //   兜底往后推；而墙钟往前跳只会让兜底提前触发，是安全的那个方向。
    if (this.busy) {
      const elapsed = Date.now() - this.busySince;
      if (elapsed < 0 || elapsed >= BUSY_STUCK_MS) {
        this.busy = false;              // 认赔放行；迟到的那次靠 busyToken 作废
      }
    }
    const at = resolveAgentTrace();
    if (!at.path) { this.post(); return; }
    // **每轮都重判**，不再「认定一次就焊死」。判据自己保证「该换才换」。
    const switched = this.resolveSession();
    if (!this.sessionId) { this.post(); return; }
    if (switched) this.post();          // 先把新 id 推出去，别让 UI 停在旧会话上
    // ② **真正的闸**：放在 post 之后、只拦「再发一次子进程」这一件事。
    //   放函数最顶上会连「换会话」一起吞掉 —— `followCurrent()` 是
    //   `void this.refresh()`，取数在途时用户点一下就既不重判会话也不 post 任何东西，
    //   面板纹丝不动地停在旧会话上，正好撞上它自己 docstring 里那句
    //   「**那就是「点了没反应」的成因**」。（`openFor()` 另有一处显式 post，见那儿。）
    //   上面那几步全是同步的（`resolveAgentTrace` / `resolveSession` 都不 await），
    //   每拍多跑一遍本来就是「每轮都重判」这条设计要的，不是额外开销。
    if (this.busy) return;
    const gen = this.sessionGen;
    // **只把「取数子进程在途」这一段圈起来**，早退路径不进闸（它们是同步的，圈了也没用）。
    // `finally` 不能省：`fetchCollab` 抛出时若不清标志，轮询就被永久焊死 —— 那是比
    // 堆叠更糟的失败。（「永不 settle」那一半 `finally` 管不着，由上面的墙钟兜底管。）
    const token = ++this.busyToken;     // 占号：晚于我的那一拍会把我作废
    this.busy = true;
    this.busySince = Date.now();
    let data: CollabData | null;
    try { data = await fetchCollab(at.path, this.sessionId); }
    finally { if (this.busyToken === token) this.busy = false; }
    // 被墙钟兜底放行、然后由更晚一拍接管的那次取数，落地时这里已经不是当值的号了。
    // **这一句不能省**：只在 `finally` 里认号，只保证「不误解别人的闸」，拦不住这份
    // ≥30s 前的旧树覆盖 `lastData` / 重置 `lastAgentIds` —— 后者还会让下一拍把一批
    // 老 agent 当成「新扇出」，可能触发 `collabAutoReveal` 把面板弹到前台。
    // 注意与下一行的分工：`sessionGen` 管「换了会话」，`busyToken` 管「同一会话里
    // 被更晚的一拍接管」，两者互不覆盖，缺一条就漏一类陈旧响应。
    if (this.busyToken !== token) return;
    if (gen !== this.sessionGen) return;  // 期间换了会话 → 这份是上一个会话的，丢掉
    if (!data) { this.post({ kind: "error", msg: "取数失败（脚本报错或超时）" }); return; }
    this.lastData = data;

    const ids = new Set(Object.keys(data.agents));
    const fresh = [...ids].filter((i) => !this.lastAgentIds.has(i));
    const firstFill = this.lastAgentIds.size === 0;
    this.lastAgentIds = ids;

    // 扇出瞬间自动展开 —— **不夺焦点**。正在敲字时面板跳到前台是打断。
    const auto = vscode.workspace.getConfiguration("cutletBro")
      .get<boolean>("collabAutoReveal") ?? true;
    if (auto && fresh.length && !firstFill && !this.view.visible) {
      this.view.show(true);   // preserveFocus
    }

    this.notifyIssues(data);
    this.post();
  }

  /** 告警走 VS Code 原生通道。**不复用 cutlet-bro 的 toast hook** —— 那个硬编码
   *  /mnt/c/.../powershell.exe，是 WSL 专用，Ona 容器里根本不存在。 */
  private notifyIssues(d: CollabData): void {
    // 谁还能被你操作。整会话都终结（live 为空）与个别 agent 终结，是同一条规则的
    // 两个端点：前者所有 issue 都走 seed 分支、一个窗都不弹；后者只放行「至少沾一个
    // 活人」的那几条。**不做会话级 early-return** —— 那会跳过 seed，等老 agent 被
    // 续跑（TERMINAL→RUN，官方 note 明写 agent 停下后可被继续）时，一个月前的旧警报
    // 会诈尸。
    const live = new Set(
      Object.values(d.agents).filter(a => ACTIONABLE_STATES.has(a.state)).map(a => a.id));

    const conflicts: string[] = [];
    for (const c of d.conflicts) {
      // key 带 session：warned 是跨会话常驻的实例字段，不带前缀时两个会话的同名
      // issue 会互相吞掉。
      const key = d.session + "|conflict:" + c.agents.join("+") + "|" + c.files.join(",");
      if (this.warned.has(key)) continue;
      this.warned.add(key);                     // 先记账：见过就永不再弹（含被下面挡掉的）
      if (!c.agents.some(id => live.has(id))) continue;   // 双方都收尾了 = 木已成舟
      conflicts.push(`${c.agents.map(s => s.slice(0, 8)).join(" ↔ ")} 同时写 `
        + c.files.map(f => path.basename(f)).join(", "));
    }

    const fails: string[] = [];
    for (const a of Object.values(d.agents)) {
      for (const s of a.sends || []) {          // 补 || []，与 webview 侧同口径
        if (s.ok !== false) continue;
        const key = d.session + "|msg:" + a.id + ":" + s.to;
        if (this.warned.has(key)) continue;
        this.warned.add(key);
        // 只按发信方判活：s.to 是 SendMessage 的原始 `to` 入参，是自由文本的 teammate
        // 名（真数据里 "main" / "general-purpose" 与 agent id 混用），映不回 agents 的
        // key，收信方的状态查不了。
        if (!live.has(a.id)) continue;
        fails.push(`${a.id.slice(0, 8)} → ${s.to}`);
      }
    }

    this.toast("写入冲突", conflicts);
    this.toast("消息发送失败", fails);
  }

  /** 一类问题至多一个窗：通知只负责「现在去看」，明细归面板那条红框。
   *  评审实测一个会话 3 冲突 + 3 失败消息 = 6 个原生 toast，把编辑器右下角糊满。
   *  单条时文案与改动前逐字不变，只有 ≥2 条才换成汇总式，回归面最小。 */
  private toast(label: string, items: string[]): void {
    if (!items.length) return;
    const msg = items.length === 1
      ? `${label}：${items[0]}`
      : `${label} ${items.length} 处：${items[0]} 等`;
    void vscode.window.showWarningMessage(msg, "查看面板").then(pick => {
      if (pick) void vscode.commands.executeCommand(`${COLLAB_VIEW_ID}.focus`);
    });
  }
}

// ── webview 骨架 ────────────────────────────────────────────────
//
// 配色全部走 --vscode-* 变量。charts.* 是 VS Code 专为数据可视化提供的一组主题色，
// 随明暗主题自动切换 —— 这正是「IDE 内跟随 VS Code」那半套 token 映射。
// 导出 HTML（Phase 3）用同一批角色名映到固定暗色表，故此处只用角色不写死颜色。

function shell(csp: string): string {
  // **font-src 要放行 data:**：codicon 字体内联成 data: URI（0.11.9），少了这条 CSP 会静默拦下它，
  // 结果是一格一格的豆腐块而不是报错。
  //
  // 内联脚本走 nonce 而非 'unsafe-inline'，与主看板（extension.ts 的 renderShell）口径一致。
  // 只收窄了主看板那半边，协作树这半边一直还是全放行 —— 半上锁比全敞着更容易让人
  // 误判「已经收干净了」，所以补齐。理由同主看板：本文件也往 innerHTML 拼会话标题 /
  // agent 名，安全性全靠每个调用点都记得转义；收窄后漏转义注进来的脚本也不会执行。
  // ⚠️ style-src 那半【保持 'unsafe-inline'】不动 —— 页面里有大量内联 style，收它会全花。
  const nonce = crypto.randomBytes(16).toString("base64");
  return /* html */ `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${csp} 'unsafe-inline'; font-src data:; script-src 'nonce-${nonce}';">
<style>${codiconStyle()}</style>
<style>
:root{
  --bg: var(--vscode-editor-background);
  --panel: var(--vscode-editorWidget-background, var(--vscode-editor-background));
  --ink: var(--vscode-foreground);
  --muted: var(--vscode-descriptionForeground);
  --line: var(--vscode-panel-border, rgba(128,128,128,.35));
  --bar: var(--vscode-charts-blue);
  --good: var(--vscode-charts-green);
  --bad: var(--vscode-charts-red);
  --warn: var(--vscode-charts-yellow);
  --s1: var(--vscode-charts-blue);   --s2: var(--vscode-charts-orange);
  --s3: var(--vscode-charts-green);  --s4: var(--vscode-charts-yellow);
  --s5: var(--vscode-charts-purple);
  --mono: var(--vscode-editor-font-family, monospace);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
     font-family:var(--vscode-font-family);font-size:var(--vscode-font-size,13px)}
.wrap{padding:10px 12px}
.bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.tab{font-family:var(--mono);font-size:11px;padding:3px 9px;border-radius:4px;
     border:1px solid var(--line);cursor:pointer;color:var(--muted)}
.tab.on{background:var(--bar);border-color:var(--bar);color:var(--vscode-button-foreground,#fff)}
/* 返回条 —— 与三个视图 tab 同一套外形，但用实心前景色区分「导航」与「切视图」。
   标题栏那条 view/title 菜单在窄面板下会被折进溢出菜单，故内容区这条是主路径。 */
.tab.back{color:var(--ink)}
.tab.back:hover{border-color:var(--bar);color:var(--bar)}
.pin{cursor:pointer;text-decoration:underline dotted}
/* 竖线把「导航」和「切视图」分开：不加的话返回条和三个 tab 外形一致，读起来
   像第四个视图而不是退路 —— 而退路读不出来正是这次要修的毛病。 */
.sep{width:1px;align-self:stretch;background:var(--line);margin:0 4px}
.sp{margin-left:auto;color:var(--muted);font-size:11px;font-family:var(--mono)}
.kpi{display:flex;gap:20px;flex-wrap:wrap;margin-bottom:10px}
.kpi div b{display:block;font-size:17px;font-weight:600}
.kpi div span{color:var(--muted);font-size:10px}
.alert{border:1px solid var(--bad);color:var(--bad);border-radius:5px;
       padding:6px 9px;margin-bottom:9px;font-size:12px}
.setup{border:1px solid var(--line);border-radius:6px;padding:14px;color:var(--muted);
       font-size:12px;line-height:1.8}
.setup b{color:var(--ink)}
/* 泳道 */
.lane{display:grid;grid-template-columns:150px 1fr 74px;gap:9px;align-items:center;
      padding:5px 0;border-bottom:1px solid var(--line)}
.lane .nm b{display:block;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lane .nm i{font-style:normal;font-family:var(--mono);font-size:10px;color:var(--muted)}
.lane .nm .dep{float:left;margin:-1px 3px 0 -10px;color:var(--muted);font-size:11px}
.strip{position:relative;height:22px;background:var(--panel);border-radius:4px;overflow:hidden}
.tk{position:absolute;top:0;bottom:0;width:3px;background:var(--bar);opacity:.6}
.tk.ok{background:var(--good);opacity:1}.tk.no{background:var(--bad);opacity:1;width:4px}
.tk.an{background:var(--warn);opacity:.9;width:2px}
.st{font-family:var(--mono);font-size:10px;text-align:right;color:var(--muted)}
.st.RUN{color:var(--bar)}.st.STOPPED_AWAITING{color:var(--warn)}
.st.TERMINAL{color:var(--muted)}.st.DISPATCHED{color:var(--s5)}
/* 小队 */
.squad{display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:9px}
.mate{border:1px solid var(--line);border-radius:8px;padding:10px;background:var(--panel)}
.mate.RUN{border-color:var(--bar)}.mate.STOPPED_AWAITING{border-color:var(--warn)}
.face{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;
      justify-content:center;font-size:17px;margin-bottom:7px}
/* .face 的底色是 --s1..--s5（= charts-blue/orange/green/yellow/purple）。这几个在
   **浅色主题下本身就是深色**（charts-green #388A34、charts-purple #652D90），
   压黑字会看不见 —— 硬编码 #1a1a1a 是净回退。用按钮前景色，同文件 .tab.on 已解过同题。 */
.face .codicon{font-size:17px;color:var(--vscode-button-foreground,#fff)}
.alert .codicon,.pin .codicon{font-size:12px;vertical-align:-2px;margin-right:2px}
.mate .who{font-weight:600;font-size:12px;line-height:1.3}
.mate .role{font-family:var(--mono);font-size:10px;color:var(--muted);margin:2px 0 6px}
.bub{background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:5px 7px;
     font-family:var(--mono);font-size:10px;color:var(--muted);min-height:36px}
/* 节点图：真实像素排版 + 横向滚动。**不要再用 width:100% + 固定 viewBox**——那不是
   自适应，是等比缩放：viewBox 恒 1000×270，n≥14 时最左方块的 x 已经是负数
   （n=29 时 x=-38.67、末块右缘 1038.67），直接被 svg 的 overflow:hidden 裁掉一角，
   这与容器多宽无关。另外把 panel 拖到左右侧栏（约 300px 宽）时，xMidYMid meet 会把
   整张图缩到 0.276 倍，11px 标题渲染成 3px——默认落在底部 panel 时不会发生，但一旦
   有人挪走就必现。改成图按自然尺寸画、宽度自适应交给 overflow-x:auto：装得下没滚动条，
   装不下就滚，字号恒定。
   **不要**给 .gwrap 加 justify-content:center —— flex 居中在内容溢出时会把左侧裁掉
   且滚不回去。左对齐即可。 */
.gwrap{overflow-x:auto;overflow-y:hidden;padding-bottom:4px}
.gwrap svg{display:block}
.gn{fill:var(--panel);stroke:var(--line)}
.gn.RUN{stroke:var(--bar);stroke-width:2}
/* Workflow 编排的虚拟节点：**不是 agent**，故不用 agent 的状态配色，改虚线描边区分。
   几何尺寸刻意与 agent 方块完全一致 —— graphLayout 的「同层净间隙恒 = GN_HGAP」
   保证建立在槽宽统一之上，给某一类节点换尺寸会当场破坏它。 */
.gn.wf{stroke-dasharray:4 3;stroke:var(--muted)}
.gn.wf.on{stroke:var(--bar);stroke-dasharray:4 3}
.lane .nm .wf{color:var(--muted);font-style:italic}
.gl{fill:var(--ink);font-size:11px;text-anchor:middle}
.gs{fill:var(--muted);font-size:9px;text-anchor:middle;font-family:var(--mono)}
.ge{stroke:var(--line);fill:none}.ge.on{stroke:var(--bar)}
</style></head><body><div class="wrap" id="root">加载中…</div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
let view = "lane", S = null;
// textContent→innerHTML 只转 & < >，**不转引号**。本文件有三处把 esc() 的结果拼进
// HTML 属性值里（class="… '+esc(x)+'"），那三处一旦拿到带引号的 x 就会提前闭合属性。
//
// **这不是安全修复，别当成漏洞读**：那三处的入参今天全是 a.state / 自家字面量，
// 前者来自 Python agent_state 的四值枚举（DISPATCHED/RUN/STOPPED_AWAITING/TERMINAL），
// 注不进任何东西。补上引号是纵深防御 —— 哪天有人把一个用户可控的字段拼进属性位，
// 不至于同时踩两个坑；而且 CSP 已经是 nonce 白名单，注进去的脚本本来也跑不起来。
function esc(s){const d=document.createElement('div');d.textContent=s??'';
  return d.innerHTML.replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function cut(s,n){s=String(s||'');return s.length>n?s.slice(0,n-1)+'…':s;}
// 小队头像：codicon 类名，不用 emoji。emoji 是彩色位图 —— 不随主题 tint、浅色主题下
// 发糊、各平台字形还不一样；codicon 是单色字体图标，跟着 --vscode-foreground 走。
// 六个对应六种常见 agent 气质（工具人/侦察/资料/裁决/领路/试验），只是视觉区分，
// 不承载语义（真正的 agent type 就写在下面那行 .role 里）。
const FACES=['tools','search','book','law','compass','beaker'];

function kpis(m, ip){
  const pct = m.parallelism==null ? '—' : (m.parallelism*100).toFixed(1)+'%';
  const fr  = m.msg_fail_rate==null ? '—' : (m.msg_fail_rate*100).toFixed(0)+'%';
  // token 总量由 Python 侧算（collab_metrics 的 tokens_total）。**刻意不在这里
  // 自己把 agents 和 workflows 加起来** —— 那两者是不同量纲的两份回执，只有在
  // 「不相交」时相加才对，而这个前提今天成立、明天未必。判据连同防双计的构造
  // 一起放在 Python 侧，那边有夹具能钉住；这里只负责显示一个现成的数字。
  //
  // null 表示「一个回执都没拿到」，与「确实是 0」不同，故显示「—」。
  const tok = m.tokens_total==null ? '—' : m.tokens_total.toLocaleString();
  // 全 workflow 的会话 tokens_agents 会是 0、数字全在 run 级；把构成标出来，
  // 免得看的人以为面板漏读了逐 agent 的数。
  const tokSub = (m.tokens_total==null || !m.tokens_runs) ? 'token 合计'
    : 'token 合计（其中 run 级 '+m.tokens_runs.toLocaleString()+'）';
  return '<div class="kpi">'
    + '<div><b>'+pct+(ip?' <span style="font-size:10px">进行中</span>':'')+'</b><span>并行度（真并行÷活动并集）</span></div>'
    + '<div><b>'+Math.round(m.union_sec)+'s</b><span>活动并集</span></div>'
    + '<div><b>'+Math.round(m.serial_only_sec)+'s</b><span>串行独占</span></div>'
    + '<div><b>'+tok+'</b><span>'+tokSub+'</span></div>'
    + '<div><b>'+fr+'</b><span>消息失败率</span></div></div>';
}

function laneView(d){
  // **行序与缩进都取自同一个 graphLayout**，不另算一套。
  //
  // 只加缩进不改行序是**给错信息**：行按 agents 的字典序排时，带 └ 的行上面那一行
  // 往往不是它的父节点，子节点甚至会画在父节点上面 —— 读的人一定会把缩进理解成
  // 「缩在谁下面就是谁派的」。二维的节点图没这个毛病（位置本身就是关系），一维的
  // 泳道里缩进不配排序就没有意义。所以按 tree 前序遍历重排。
  //
  // 注意：本函数住在 shell() 的模板字符串里，**这一整段不能出现反引号** —— 它会
  // 当场终止模板字符串。写这条注释时就踩了一次。
  const L=graphLayout(d);
  // **按 L.order 遍历 id，不是遍历 d.agents。** 以前这里写
  // L.order.map(id=>d.agents[id]).filter(Boolean)，Workflow 的虚拟节点在 d.agents
  // 里查不到，被 filter(Boolean) 静默丢掉 —— 于是它名下 agent 的缩进照常渲染，
  // 而那一级缩进所指的父行根本不存在。缩进的含义是「缩在谁下面就是谁派的」，
  // 父行缺席时这个含义就断了。
  const ids=L.order.filter(id=>nodeOf(d,id));
  // 时间轴范围只由**真 agent** 决定：run 节点没有自己的 t0/t1，掺进来会算出 NaN。
  const ags=ids.map(id=>(d.agents||{})[id]).filter(Boolean);
  const ind=id=>((L.pos[id]&&L.pos[id].depth||1)-1)*12;
  const lo=Math.min(...ags.map(a=>a.t0).filter(Boolean), ...(d.anchors.map(a=>a.ms).filter(Boolean)));
  const hi=Math.max(...ags.map(a=>a.t1).filter(Boolean), ...(d.anchors.map(a=>a.ms).filter(Boolean)));
  const span=Math.max(hi-lo,1);
  const pos=ms=>((ms-lo)/span*100).toFixed(2);
  return ids.map(id=>{
    const n=nodeOf(d,id);
    const px=ind(id);
    const indent='<div class="nm"'+(px?' style="padding-left:'+px+'px"':'')+'>'
      + (px?'<span class="dep">└</span>':'');
    if(n.kind==='run'){
      // 编排本身没有事件，故 strip 留空 —— 它的时间线就是紧随其下那批子行。
      // 这一行存在的意义是「让下面那级缩进有个真的父亲」，外加托住运行级 token。
      return '<div class="lane">'+indent
        + '<b class="wf">'+esc(n.label)+'</b><i>'+esc(n.sub)+'</i></div>'
        + '<div class="strip"></div>'
        + '<div class="st">Workflow<br>'
        + (n.tokens==null?'—':n.tokens.toLocaleString())+' tok</div></div>';
    }
    const a=d.agents[id];
    const ticks=(a.events||[]).map(e=>{
      if(!e.ts) return '';
      const ms=Date.parse(e.ts); if(isNaN(ms)) return '';
      const cls = e.name==='SendMessage' ? 'ok' : '';
      return '<div class="tk '+cls+'" style="left:'+pos(ms)+'%"></div>';
    }).join('')
    + (a.sends||[]).filter(s=>s.ok===false).map(()=>
        '<div class="tk no" style="left:'+pos(a.t1)+'%"></div>').join('');
    return '<div class="lane">'+indent
      + '<b>'+esc(a.desc||a.id)+'</b><i>'+esc(a.id.slice(0,9))+'</i></div>'
      + '<div class="strip">'+ticks+'</div>'
      + '<div class="st '+esc(a.state)+'">'+esc(a.state)+'<br>'+(a.tool_uses??'—')+' 步</div></div>';
  }).join('')
  + (d.anchors.length ? '<div style="margin-top:8px;color:var(--muted);font-size:10px">'
      + '⌁ 你说过的话（时间轴锚点）：' + d.anchors.slice(-3).map(a=>esc(cut(a.text,28))).join(' · ')
      + '</div>' : '');
}

function squadView(d){
  return '<div class="squad">'+Object.values(d.agents).map((a,i)=>{
    const bad=(a.sends||[]).filter(s=>s.ok===false).length;
    const last=(a.events||[]).slice(-1)[0]||{};
    return '<div class="mate '+esc(a.state)+'">'
      + '<div class="face" style="background:var(--s'+((i%5)+1)+')">'
      + '<i class="codicon codicon-'+FACES[i%6]+'"></i></div>'
      + '<div class="who">'+esc(a.desc||a.id)+'</div>'
      + '<div class="role">'+esc(a.type)+' · '+esc(a.id.slice(0,9))+'</div>'
      + '<div class="bub">'+esc(last.name||'—')+'<br>'+esc(cut(last.file_path||last.command||last.to||'',36))+'</div>'
      + '<div style="margin-top:6px;font-family:var(--mono);font-size:10px;color:var(--muted)">'
      + (a.tokens? a.tokens.toLocaleString():'—')+' tok'
      + (bad? ' · <span style="color:var(--bad)"><i class="codicon codicon-close"></i>'+bad+'</span>':'')+'</div></div>';
  }).join('')+'</div>';
}

// 节点图按 spawn 树分层。**布局只认 d.tree**（Python 侧 build_tree 的产物），不认
// agent.depth —— 后者只说「第几层」、不说「父亲是谁」，画不出边；两者若不一致，以
// tree 为准，保证图自身自洽。tree 缺失（旧版 agent-trace）时全部当根平铺，与 Python
// 侧 build_tree 的 fail-soft 同口径：树是增强不是前提。
const GN_W=144, GN_H=60, GN_HGAP=24, GN_VGAP=44, GN_TOP=14, GN_PAD=12,
      GN_MW=104, GN_MH=40;
const GN_SLOT=GN_W+GN_HGAP, GN_ROW=GN_H+GN_VGAP;

// ── 节点解析：agent 与 Workflow run 是两张表、一套 id 空间 ──────────────────
//
// payload 里 d.agents 与 d.workflows 是分开的两张表，但 d.tree 的 roots/children
// 用的是**同一套 id**：run 的 id 形如 workflow:<runId>（Python 侧 collab_metrics 的
// workflows 键）。虚拟节点刻意不进 agents —— 进去会被并行度/冲突/重复劳动当成一个
// 参与者算，是跨量纲相加。
//
// 于是三个视图都要回答同一个问题「给我一个 id，它是什么、怎么画」。以前各写各的
// ags[id]，虚拟节点在三处被各自静默丢掉一次。收敛成这一个函数：
//   graphLayout 用它判「这个 id 存不存在」
//   graphView / laneView 用它拿标签、状态、token
//
// 用 function 声明而不是 const —— laneView 在本文件里位于它上方，靠函数提升才取得到
// （测试那边的切片拼接顺序恰好相反，两种顺序都得成立）。
function nodeOf(d,id){
  const a=(d.agents||{})[id];
  if(a) return {kind:'agent', id:id, label:a.desc||id, sub:String(id).slice(0,9),
                cls:a.state, running:!!a.running, tokens:a.tokens, state:a.state};
  const w=(d.workflows||{})[id];
  if(!w) return null;
  // run 自己没有状态；「在跑」= 名下还有 agent 在跑。这样边的高亮与 agent 一致。
  const kidIds=w.agent_ids||[];
  const ags=d.agents||{};
  const on=kidIds.some(function(k){ return ags[k] && ags[k].running; });
  return {kind:'run', id:id,
          label:w.name||w.summary||'Workflow',
          sub:kidIds.length+' agent',
          cls:'wf'+(on?' on':''), running:on, tokens:w.tokens, state:'WORKFLOW'};
}

/** 合并后的 id 全集，agents 在前、仅存在于 workflows 的虚拟节点在后。
 *  顺序对既有测试有意义（graphView 的绘制顺序、孤儿补挂顺序），故不打乱 agents 那段。*/
function allIds(d){
  const ags=d.agents||{}, wfs=d.workflows||{};
  return Object.keys(ags).concat(Object.keys(wfs).filter(function(k){ return !ags[k]; }));
}

function graphLayout(d){
  const ids=allIds(d);
  const has=id=>!!nodeOf(d,id);
  const t=(d.tree&&d.tree.children)?d.tree:{roots:ids,children:{}};
  // has() 而不是 ags[c]：虚拟节点 workflow:<runId> 不在 agents 里，按 agents 判存在
  // 会把它滤掉。
  //
  // ⚠️ 但**这一处今天是空转**，真正治好「138 个 agent 全平铺」的是下面 roots 那行。
  // 原因：build_tree 末尾把虚拟节点统统 extend 进 roots，它们**从不作为 children
  // 出现**，所以对今天 build_tree 能产出的每一种拓扑，这里用 has 与用 ags 结果逐字
  // 相同。
  // 改成 has 是为了两处判据一致、防将来 build_tree 改成把 run 挂在别的节点下面 ——
  // 不要把当前那个症状归因到这里。
  const kids=id=>(t.children[id]||[]).filter(c=>has(c)&&c!==id);
  const seen=new Set(), pos={}, parent={}, order=[];
  let cursor=0, maxDepth=1;
  // 后序「叶子占槽、内部节点取首末子女中点」——经典 tidy-tree 第一趟。
  // 同层任意两点的槽距 ≥1（各自的叶子区间不相交），故净像素间隙恒 = GN_HGAP，
  // 与 n 无关：这就是「29 个也不重叠」的保证，不是调参调出来的。
  function walk(id, depth){
    if(seen.has(id)) return null;              // 环 / 一子多父：只认第一次挂载
    seen.add(id);
    order.push(id);                            // 前序：父先于子，供泳道排行用
    if(depth>maxDepth) maxDepth=depth;
    const cs=[];
    for(const c of kids(id)){
      const s=walk(c, depth+1);
      if(s!==null){ parent[c]=id; cs.push(s); }  // 边只画 walk 真正挂上的那条
    }
    const slot = cs.length ? (cs[0]+cs[cs.length-1])/2 : cursor++;
    pos[id]={slot:slot, depth:depth};
    return slot;
  }
  // filter(has) 而不是 filter(r=>ags[r])：Workflow 会话的 tree.roots **只有**虚拟
  // 节点（实测 138 agent 的会话，roots = ['workflow:wf_…']），按 agents 过滤后是空
  // 数组 —— 于是整棵树一个根都不剩，138 个 agent 全走下面那行「孤儿补挂」平铺到
  // 第 1 层，层级与边全部消失。
  const roots=((t.roots&&t.roots.length)?t.roots:ids).filter(has);
  roots.forEach(r=>walk(r,1));
  ids.forEach(i=>{ if(!seen.has(i)) walk(i,1); });  // 孤儿 / 被环挡住的补挂到根层
  const leaves=Math.max(cursor,1);
  const W=leaves*GN_SLOT+GN_PAD*2;
  const H=GN_TOP+GN_MH+GN_VGAP+(maxDepth-1)*GN_ROW+GN_H+GN_PAD;
  const xOf=id=>GN_PAD+pos[id].slot*GN_SLOT+GN_W/2;      // 方块中心
  const yOf=id=>GN_TOP+GN_MH+GN_VGAP+(pos[id].depth-1)*GN_ROW;  // 方块上沿
  return {pos:pos, parent:parent, order:order, W:W, H:H, xOf:xOf, yOf:yOf};
}

function graphView(d){
  const ids=allIds(d);
  const L=graphLayout(d);
  // main 居中于它的直接下级之上（不是画布正中）——否则一棵偏在左边的树会拖出一条
  // 横跨全图的斜线。夹在画布内避免探出去被裁。
  const tops=ids.filter(i=>!L.parent[i]).map(i=>L.xOf(i));
  let mx = tops.length ? (Math.min.apply(null,tops)+Math.max.apply(null,tops))/2 : L.W/2;
  mx = Math.max(GN_PAD+GN_MW/2, Math.min(L.W-GN_PAD-GN_MW/2, mx));
  const K=GN_VGAP*0.6;                       // 贝塞尔控制点的垂直伸出量
  let h='<rect x="'+(mx-GN_MW/2)+'" y="'+GN_TOP+'" width="'+GN_MW+'" height="'+GN_MH+'" rx="8" class="gn"/>'
       +'<text x="'+mx+'" y="'+(GN_TOP+GN_MH/2+4)+'" class="gl">main</text>';
  // 先画全部边再画全部方块，边才不会压在方块上（原版逐 agent 交替画，边会横穿方块）
  ids.forEach(function(id){
    const n=nodeOf(d,id); if(!n) return;
    const p=L.parent[id];
    const px = p ? L.xOf(p) : mx, py = p ? L.yOf(p)+GN_H : GN_TOP+GN_MH;
    const cx = L.xOf(id), cy = L.yOf(id);
    h+='<path d="M'+px+','+py+' C'+px+','+(py+K)+' '+cx+','+(cy-K)+' '+cx+','+cy+'" '
      +'class="ge '+(n.running?'on':'')+'"/>';
  });
  ids.forEach(function(id){
    const n=nodeOf(d,id); if(!n) return;
    const x=L.xOf(id), y=L.yOf(id);
    // 第三行：agent 显示状态，run 组显示官方运行级 token（那是 workflow 会话里
    // token 的**唯一**载体 —— 逐 agent 回执对 workflow agent 不存在，实测 138 个
    // agent 的 per-agent 合计为 0，全部 12.75M 都在这一级）。
    const third = n.kind==='run'
      ? (n.tokens==null ? '— tok' : n.tokens.toLocaleString()+' tok')
      : n.state;
    h+='<rect x="'+(x-GN_W/2)+'" y="'+y+'" width="'+GN_W+'" height="'+GN_H+'" rx="9" class="gn '+esc(n.cls)+'"/>'
      +'<text x="'+x+'" y="'+(y+20)+'" class="gl">'+esc(cut(n.label,13))+'</text>'
      +'<text x="'+x+'" y="'+(y+36)+'" class="gs">'+esc(n.sub)+'</text>'
      +'<text x="'+x+'" y="'+(y+52)+'" class="gs">'+esc(third)+'</text>';
  });
  return '<div class="gwrap"><svg width="'+L.W+'" height="'+L.H+'" '
       + 'viewBox="0 0 '+L.W+' '+L.H+'">'+h+'</svg></div>';
}

// 返回条只有这一处实现。有数据时并进已有的工具条（不多占一行高度，面板本来就矮），
// 没数据时自成一行 —— **四个分支都要有**：setup/empty/error 才是最需要退路的状态，
// 用户是从主看板下钻进来的，进来发现没东西可看，却连回去的路都找不到。
function backChip(){ return '<span class="tab back" id="back">↩ 主看板</span>'; }
function backBar(){ return '<div class="bar">'+backChip()+'</div>'; }

function render(){
  const r=document.getElementById('root');
  let html;
  // 「加载中」是**第五、第六个分支**，不是两个可以抄近路的特例。
  //
  // 上面那句「四个分支都要有返回条」说的是 setup / empty / error / data 四个。但这里
  // 原本各写着 r.textContent='加载中…' 然后 return —— 既没有返回条，又**绕过了函数末尾
  // 统一挂事件的那一段**（就算把返回条拼进字符串，点它也不会有反应）。于是整个面板塌成
  // 一行裸文字：返回条、tab、会话 id 全没。用户是从主看板下钻进来的，此刻连回去的路
  // 都找不到。
  //
  // 第二处（S.data 为空）在**每次切换会话时必然经过**：adopt() 会清 lastData，紧接着
  // frame() 就返回 kind:"data" + data:undefined，一直持续到下一次取数回来。
  //
  // 故改成设 html 再往下走，与其余分支同一条出口。
  const loading = !S || (S.kind!=='setup' && S.kind!=='empty' && S.kind!=='error' && !S.data);
  if(loading){
    html=backBar()+'<div class="setup">加载中…</div>';
  } else if(S.kind==='setup'){
    html=backBar()+'<div class="setup"><b>'+esc(S.msg)+'</b><br>'+esc(S.hint)+'</div>';
  } else if(S.kind==='empty'||S.kind==='error'){
    html=backBar()+'<div class="setup">'+esc(S.msg)+'</div>';
  } else {
    const d=S.data;
    const tabs=[['lane','泳道'],['graph','节点图'],['squad','小队']]
      .map(([k,n])=>'<span class="tab'+(view===k?' on':'')+'" data-v="'+k+'">'+n+'</span>').join('');
    const conf=d.conflicts.length
      ? '<div class="alert"><i class="codicon codicon-warning"></i> 写入冲突 '+d.conflicts.length+' 处：'
        + d.conflicts.map(c=>esc(c.agents.map(x=>x.slice(0,8)).join(' ↔ '))+' → '
        + esc(c.files.map(f=>f.split('/').pop()).join(', '))).join('；')+'</div>' : '';
    const body = view==='lane'?laneView(d): view==='graph'?graphView(d): squadView(d);
    html='<div class="bar">'+backChip()+'<span class="sep"></span>'+tabs+'<span class="sp">'+esc(d.session.slice(0,8))
      + (S.origin==='user'
        ? ' · <span class="pin" id="unpin" title="已锁定到你手动选的会话；点此回到自动跟随"><i class="codicon codicon-pinned"></i> 已锁定</span>'
        : S.origin==='guess' ? ' · 会话为推测' : '')+' · '+Object.keys(d.agents).length+' agent</span></div>'
      // 会话有效但从没派过 agent：原本会渲染成「并行度 — / 活动并集 0s / 串行独占 0s /
      // 消息失败率 —」+ 三个空视图，和「取数失败」在视觉上分不开，读起来像坏了。
      // 给一句明确文案把「没东西可显示」和「出错了」分开。
      // **文案用中文**：这个 webview 不走 nls，同一份里「泳道 / 节点图 / 小队 / 并行度 /
      // 加载中… / ↩ 主看板」全是硬编码中文，混一句英文进来是纯粹的不一致。
      + conf + (Object.keys(d.agents).length === 0
          ? '<div class="setup">协作树待命中 —— 这个会话还没有派出子 agent。</div>'
          : kpis(d.metrics, d.in_progress) + body);
  }
  // **重排前存住横向滚动位置，重排后写回。**
  // render() 每轮（默认 2s）整块重设 innerHTML，.gwrap 每次都是新建元素、scrollLeft 恒为 0。
  // 这个缺陷一直都在，但老版节点图是固定 1000 的 viewBox 拉伸到 width:100%、永远不需要
  // 横向滚动，所以无害；4fa87f30 把画布改成随 agent 数增长（25 个 agent → 4000+px）之后，
  // 滚动第一次成为必需品，它就从无害变成了阻断：往右拖到一半就被弹回最左，右侧十几个
  // agent 根本够不着 —— 节点图从「画得挤但看得见」变成「画得对但够不着」。
  const keepScroll = (r.querySelector('.gwrap')||{}).scrollLeft || 0;
  r.innerHTML=html;
  if(keepScroll){ const g=r.querySelector('.gwrap'); if(g) g.scrollLeft=keepScroll; }
  // 事件统一在这里挂：四个分支都汇到这一行，加第五种状态也不会漏掉返回条。
  const u=r.querySelector('#unpin');
  if(u) u.addEventListener('click',()=>vs.postMessage({type:'unpin'}));
  const b=r.querySelector('#back');
  if(b) b.addEventListener('click',()=>vs.postMessage({type:'back'}));
  // 选择器带 [data-v]，否则会把返回条也当成切视图的 tab（它共用 .tab 外形）。
  r.querySelectorAll('.tab[data-v]').forEach(t=>t.addEventListener('click',()=>{
    view=t.getAttribute('data-v'); render(); }));
}
window.addEventListener('message',e=>{ S=e.data; render(); });
vs.postMessage({type:'ready'});
</script></body></html>`;
}
