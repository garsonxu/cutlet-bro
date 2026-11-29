// 测试夹具工厂 —— 造假的 `~/.claude/projects` 目录树、假的 hook 标记、合成的 collab payload。
//
// **为什么不用真实会话导出的 payload**：试过，被否了。真 payload（5 个 agent、142KB）里有
// 96 处工作数据目录名（违反 AGENTS.md §9）、25 条主对话原文摘录、1 个邮箱、149 条真实命令行。
// 而被测的 graphLayout **只读 `d.agents` 的 key 与 `d.tree`**，几何全由固定常量算出；
// 19 条断言解析的是 rect/path 坐标，从不读标签文本 —— 真数据对断言的贡献是 0。
// 脱敏要逐条读 50KB 命令文本且无法保证漏没漏，而收益为零。故：合成。

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** 从本文件位置向上找扩展根（含 package.json 的那一层）。
 *
 *  **不要用 `__dirname` 相对跳**：源码在 `src/test/`、编译产物在 `out/test/`，
 *  两处到扩展根的层数不同；写 `../..` 在源码里看着对、编译后就错一层。 */
export function findExtensionRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`找不到扩展根（从 ${__dirname} 向上 8 层都没有 package.json）`);
}

/** require 编译后的 collabView。**必须在 makeHome() + installVscodeStub() 之后调用**
 *  —— 被测模块的 PROJECTS_DIR / SPAWN_FLAG_DIR 在 require 那一刻就求值了。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadCollabView(): any {
  return require(path.join(findExtensionRoot(), "out", "collabView.js"));
}

/** require 编译后的 extension。同 loadCollabView 的前提：**必须在 makeHome() +
 *  installVscodeStub() 之后调用**。
 *
 *  extension.ts 原本只 export activate/deactivate，渲染函数都是模块私有 —— 于是
 *  「主看板渲染成什么样」这件事一条自动化断言都没有（四套既有测试全在 collabView）。
 *  2026-08-29 把 renderRow / renderTable 显式导出，理由：它们是**纯函数**
 *  （Session[] → HTML 字符串，不碰 vscode API、不碰磁盘），导出零风险，
 *  而不导出就只能靠肉眼冒烟守「角标在不在、段落顺序对不对」这类最易回归的东西。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadExtension(): any {
  return require(path.join(findExtensionRoot(), "out", "extension.js"));
}

/** 0.30.0 起看板的一块里只露要露的会话，其余已了结的收成一行「其余…已了结」（键 `rest:<树根会话ID|plan编号>`）。
 *  核点开那一行之后的画法（也就是 0.29.x 及以前的收起规则）时用它渲染：本帧每个会话与plan的 `rest:` 键都设成展开，
 *  `fold` 是另外要展开的键；渲染完把收起状态清空。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function renderExpanded(ext: any, board: any, fold: Record<string, boolean> = {}): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ids: string[] = [...board.sessions.map((x: any) => x.session_id), ...(board.work?.items ?? []).map((w: any) => w.id)];
  ext.setLaneFold({ ...Object.fromEntries(ids.map((k) => [`rest:${k}`, true])), ...fold });
  try { return ext.renderTable(board); } finally { ext.setLaneFold({}); }
}

/** 建一个临时 HOME 并让 `os.homedir()` 指过去。
 *
 *  §10⑨「配置定位在所有运行时都成立吗」：社区成员有三档 runtime。
 *  - `os.homedir()` 在 POSIX 读 `HOME`、在 **Windows 读 `USERPROFILE`** —— 只设 HOME
 *    的话 Windows 上夹具静默失效，测试会去读用户的真实 `~/.claude/projects`。
 *  - 不用 `/tmp` 字面量：Windows 上不是有效路径。走 `os.tmpdir()`。
 *  - **`CLAUDE_CONFIG_DIR` 也得钉**：它一设就【优先于】HOME 决定 transcript 根
 *    （collabView 与 session_state.py 都跟 Claude Code 同口径），只设 HOME 的话，
 *    设了该变量的环境（本仓库的 Ona 容器就是）会让夹具静默失效、测试去读真实的
 *    transcript 树。症状不是「找不到文件」而是**读到别人的真会话**：断言拿到的 sid
 *    不是夹具写的那个，炸在看起来毫不相干的地方。与上面两条是同一类漏洞的第三个变量。
 *  - **`CODEX_HOME` 是第四个**（0.71.0）：harness头像读 `$CODEX_HOME/config.toml` 选中的桌宠，
 *    起Python子进程的测试也经它读Codex会话记录；Ona容器设了它，只钉HOME的话本机会读到真实的
 *    `~/.codex`，CI上没这个变量照样绿。钉成 `<home>/.codex`，与CI效果相同。 */
export function makeHome(): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-bro-test-")));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  process.env.CODEX_HOME = path.join(home, ".codex");
  return home;
}

/** Claude Code 的项目目录名：把 cwd 里的 `/` 和 `.` **都**换成 `-`。
 *  所以 `/a/b/.claude/worktrees/x` → `-a-b--claude-worktrees-x`（双连字符）。
 *  SSOT 在 Python 侧（session_state.py 的注释与 `_WORKTREE_MARK`）；这里是夹具在
 *  **模仿**平台行为，不是第二份实现 —— 被测代码本身已经不做这个换算了。 */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[/.]/g, "-");
}

export interface TranscriptSpec {
  home: string;
  /** 会话的工作目录，决定它落在哪个项目目录、以及 inWorkspace 判定 */
  cwd: string;
  id: string;
  /** 相对现在的秒数偏移；越大越旧。默认 0 */
  ageSec?: number;
  /** 落进 `.trash/` 归档区（不该被认成「本会话」） */
  trashed?: boolean;
}

/** 写一份 transcript。首行刻意是没有 cwd 的 summary —— 真实文件就长这样，
 *  被测代码要能跳过它继续往下找。 */
export function mkTranscript(spec: TranscriptSpec): string {
  const base = path.join(spec.home, ".claude", "projects");
  const dir = spec.trashed
    ? path.join(base, ".trash", projectDirName(spec.cwd))
    : path.join(base, projectDirName(spec.cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${spec.id}.jsonl`);
  fs.writeFileSync(file,
    JSON.stringify({ type: "summary", summary: "首行没有 cwd" }) + "\n" +
    JSON.stringify({ type: "user", cwd: spec.cwd, sessionId: spec.id }) + "\n");
  const t = Date.now() / 1000 - (spec.ageSec ?? 0);
  fs.utimesSync(file, t, t);
  return file;
}

/** 写一个 spawn hook 标记。`ageSec` 用来测读侧的新鲜度窗口。 */
export function mkSpawnFlag(
  home: string, sessionId: string, cwd: string, ageSec = 0, tsOverride?: unknown,
): string {
  const dir = path.join(home, ".config", "session-board", "spawn");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.json`);
  // spawn_hook.py 写的 ts 是 time.time()，**秒**
  const ts = tsOverride !== undefined ? tsOverride : Math.floor(Date.now() / 1000) - ageSec;
  fs.writeFileSync(file, JSON.stringify({ session_id: sessionId, cwd, ts }));
  return file;
}

// ── 合成 collab payload ────────────────────────────────────────────

export interface AgentOverride {
  state?: string;
  running?: boolean;
  desc?: string;
  sends?: Array<{ to: string; ok: boolean | null }>;
}

export interface TopologySpec {
  /** 根 agent 的 id */
  roots: string[];
  /** 父 id → 子 id。这里出现的 id 会自动补进 agents。 */
  children?: Record<string, string[]>;
  /** 覆盖个别 agent 的字段 */
  overrides?: Record<string, AgentOverride>;
  /** 写入冲突 */
  conflicts?: Array<{ agents: string[]; files: string[] }>;
  session?: string;
  in_progress?: boolean;
  /** 设成 false 可以造「旧版 agent-trace 没有 tree」的 fail-soft 场景 */
  withTree?: boolean;
  /** Workflow 编排的虚拟节点。key 是 **node id**（形如 `workflow:<runId>`），
   *  与 roots/children 用的是同一套 id 空间。
   *
   *  这些 id **刻意不进 agents** —— 线上就是这样（Python 侧 collab_metrics 不把
   *  编排当参与者，否则并行度/冲突会把它算成一个成员）。夹具必须照实还原，
   *  否则测的是一个线上不存在的形状。
   *
   *  留空则**不发** `workflows` 字段，正好用来造「旧版 agent-trace」的 fail-soft 场景。 */
  workflows?: Record<string, { name?: string; summary?: string; tokens?: number | null }>;
}

/** 造一份 payload。**schema 跟随当前版本**（§10④）：版本变了这里要跟着改，
 *  改不动就说明契约真的变了，该让测试红。
 *
 *  真值的 SSOT 在 Python 侧：`demos/agent-trace/agent_trace.py` 的
 *  `data["schema"] = "collab/N"`。这里是副本，靠 `schema-contract.test.ts`
 *  与那头对账 —— 两边不一致就红，不必靠人记得。 */
export const COLLAB_SCHEMA = "collab/3";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mkGraphFixture(spec: TopologySpec): any {
  const children = spec.children ?? {};
  const ids = new Set<string>(spec.roots);
  for (const [p, cs] of Object.entries(children)) { ids.add(p); cs.forEach((c) => ids.add(c)); }

  // Workflow 的虚拟节点 id 会出现在 roots / children 里，但**绝不能被建成 agent**
  // —— 线上 Python 侧就是刻意把它排除在 agents 之外的。少了这一步，夹具会给每个
  // 虚拟节点凭空造一个 agent，于是「虚拟节点被 ags[id] 过滤掉」这个真实缺陷在
  // 测试里根本不会发生，断言全绿而线上照坏。
  const wfIds = new Set(Object.keys(spec.workflows ?? {}));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const agents: Record<string, any> = {};
  for (const id of ids) {
    if (wfIds.has(id)) continue;
    const o = spec.overrides?.[id] ?? {};
    agents[id] = {
      // 这里造的是**真实 payload 的子集**，不是全集，别把它当契约快照读：
      //
      //  · 被 collab/3 移除的六个字段（writes / reads / cmds / notify_count /
      //    duration_ms / state_reason）**刻意不造** —— 线上已经没有了，造了就是让
      //    测试跑在一个不存在的形状上。这一条是硬要求。
      //  · 真实 payload 还有 depth / run_id / spawned / tool_use_id 四个键，这里
      //    **也没造**：它们是 Python 侧 build_tree 的输入，webview 一处都不读
      //    （查过：collabView.ts 里的 `.depth` 全是 `L.pos[id].depth`，即布局自己
      //    算出来的层号，与 agent.depth 无关）。夹具只需覆盖 TS 真正消费的字段。
      //
      // 换句话说：**少造无人消费的字段是有意的，多造已被移除的字段是错误的。**
      id, type: "general-purpose", desc: o.desc ?? id,
      state: o.state ?? "TERMINAL",
      t0: null, t1: null, running: o.running ?? false,
      tokens: null, tool_uses: null,
      events: [], sends: o.sends ?? [],
    };
  }

  const d: Record<string, unknown> = {
    schema: COLLAB_SCHEMA,
    session: spec.session ?? "test-session",
    in_progress: spec.in_progress ?? false,
    agents,
    metrics: {}, anchors: [],
    conflicts: spec.conflicts ?? [],
    dup_reads: [], dup_cmds: [], artifacts: {},
  };
  if (spec.withTree !== false) d.tree = { roots: spec.roots, children };
  if (spec.workflows) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wfs: Record<string, any> = {};
    for (const [nodeId, w] of Object.entries(spec.workflows)) {
      // node id 形如 workflow:<runId>，与 Python 侧 subagent_store.wf_node_id 同构
      const runId = nodeId.replace(/^workflow:/, "");
      wfs[nodeId] = {
        run_id: runId, node_id: nodeId,
        name: w.name ?? "", summary: w.summary ?? "",
        task_id: "task-" + runId, tokens: w.tokens ?? null,
        // 名下 agent 从 tree 反查，免得夹具里写两遍还写岔
        agent_ids: (children[nodeId] ?? []).filter((c) => !wfIds.has(c)),
      };
    }
    d.workflows = wfs;
  }
  return d;
}

/** n 个全平铺的 agent —— 规模用例（旧版在 n>=6 就开始重叠、n>=14 越界）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function flatFixture(n: number): any {
  return mkGraphFixture({ roots: Array.from({ length: n }, (_, i) => `x${i}`) });
}

/** 旧看板状态配置补接手者。镜像后端判法；缺last_human_ts，只认无头、流水线、回报路径与总台链。
 *  真正的时刻判定及每帧复位由Python的test_handler.py覆盖，不改历史压缩文件。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function prepareHandlerFixture(board: any): any {
  const b = structuredClone(board);
  const orch = new Set<string>(b.work?.orch_chain || []);
  for (const f of b.work?.orch_former || []) for (const sid of f.chain || []) orch.add(sid);
  for (const s of b.sessions) {
    s.handler = !orch.has(s.session_id) && (s.virtual_group === "headless" || s.pipeline || s.report_path)
      ? "agent" : "human";
  }
  return b;
}
