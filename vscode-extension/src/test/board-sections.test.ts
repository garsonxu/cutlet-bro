// 主看板渲染的回归守卫 —— 2026-08-29 那轮改动（常驻 ▸N 角标 / 取消冷段落 / 无头沉底）
// 之前，`extension.ts` 一条自动化断言都没有：渲染函数是模块私有，四套既有测试全在
// collabView。于是「角标在不在、段落什么顺序」这类最容易被下一个人改回去的东西，
// 只能靠肉眼冒烟。这套补上。
//
// 断言口径刻意只看**结构**（class / data-act / 段头 gid / 出现次序），不看文案 ——
// 文案属于 i18n，改一句措辞不该让测试红。stub 的 env.language 固定 "en" 也是这个理由。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadExtension, makeHome, findExtensionRoot, projectDirName } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];          // 关掉可选列，断言只围绕 state/title 两列
const ext = loadExtension();

let n = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `sid${n}`, title: `t${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: Date.now() / 1000,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[]) => ({ usage: null, wsl: null, sessions });

/** 段头出现的先后 —— 顺序断言只认这个，不认行。 */
function sectionOrder(html: string): string[] {
  return [...html.matchAll(/class="group-header[^"]*"[^>]*data-gid="([^"]+)"/g)].map((m) => m[1]);
}

// ── ▸N 角标：判据、两态、以及"它就是下钻入口" ──────────────────────────

test("没派过 agent 的行不挂角标", () => {
  assert.ok(!ext.matesBadge(sess({ has_teammates: false })).includes("mates"));
});

test("派过但都结束了照样挂 —— 这是本轮的核心回归点", () => {
  // 旧判据是 teammates_running，跑完角标就消失。而"回看一次已完成的扇出"
  // 恰恰是最该看见的场景（社区实测：自动拉起 30 个 agent，跑完毫无痕迹）。
  const h = ext.matesBadge(sess({ has_teammates: true, teammates_running: 0, teammates_total: 5 }));
  assert.match(h, /twistie"><\/i>5</);
  assert.ok(!h.includes("live"), "都结束了不该走 .live 高亮");
});

test("还在跑显示 在跑/派过 两个数，不相加", () => {
  const h = ext.matesBadge(sess({ has_teammates: true, teammates_running: 2, teammates_total: 5 }));
  assert.match(h, /twistie"><\/i>2\/5</);          // 不是 ▸7
  assert.match(h, /class="mates live"/);
});

test("跑完的角标退到次级前景色，在跑的仍是 RUN 绿（0.11.5）", () => {
  // 本机 29 行里 19 行挂着 ▸N，原来一律蓝字，一列蓝色压过了真在跑的那几个。
  // 角标仍然常驻（上一条用例守着），只是跑完那态不再抢眼。
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const base = src.match(/\n  \.mates \{([^}]+)\}/);
  assert.ok(base, ".mates 的基础规则找不到了 —— 先修锚点别删断言");
  assert.match(base![1], /color: var\(--vscode-descriptionForeground\)/);
  assert.doesNotMatch(base![1], /charts-blue/);
  assert.match(src, /\.mates\.live \{ color: #89d185;/, ".mates.live 要与 .s-RUN 同色");
});

test("数不出来时只画 ▸，绝不编 0", () => {
  // 0 会被读成"没派过"，与 has_teammates=true 自相矛盾。
  const h = ext.matesBadge(sess({ has_teammates: true, teammates_total: 0 }));
  assert.match(h, /twistie"><\/i><\/span>/);
  assert.ok(!/>0</.test(h));
});

test("角标带 data-act=collab —— 它是下钻协作树的唯一入口", () => {
  const h = ext.matesBadge(sess({ has_teammates: true, teammates_total: 1 }));
  assert.match(h, /data-act="collab"/);
});

test("行内操作条里不再有第二个 collab 入口", () => {
  // 一个动作两个入口，改一处漏一处。旧的那颗藏在 opacity:0 的 .row-actions 里，
  // 不悬停整行根本看不见 —— 移走的正是它。
  const html = ext.renderRow(sess({ has_teammates: true, teammates_total: 3 }),
                             { branch: false, proj: false, uuid: false, mem: false, cpu: false,
                               total: false, ctx: false, ago: false, ncols: 2 });
  assert.equal((html.match(/data-act="collab"/g) || []).length, 1);
  assert.ok(!/row-actions[^]*codicon-type-hierarchy/.test(html));
});

// ── 段落：冷不再独立成段、无头沉底 ─────────────────────────────────

test("没到久未动天数的会话不单独成段、不压暗：冷标记（7天）已删", () => {
  const hot = sess({ title: "hot" });
  // 停了 10 天：0.65.0 之前过了冷的阈值（7 天）会压暗；现在只认久未动（默认 14 天），不到就和热行一样
  const idle10 = sess({ title: "idle10", live: false, mtime: Date.now() / 1000 - 10 * 86400 });
  const html = ext.renderTable(board([hot, idle10]));
  assert.ok(!sectionOrder(html).includes("__cold"), "冷段落应该已经取消");
  assert.ok(!sectionOrder(html).includes("__inactive"), "不满 14 天的行不进久未动");
  assert.doesNotMatch(html, /class="[^"]*\btucked\b[^"]*"/, "不满 14 天的行不弱化（.tucked）");
});

test("段落顺序：用户组 → 未分组 → 久未动 → 已了结 → 无头（无头最后）", () => {
  const html = ext.renderTable(board([
    sess({ group: "我的组" }),
    sess({}),
    sess({ live: false, mtime: Date.now() / 1000 - 20 * 86400 }),
    sess({ bucket: "done", state: "DONE" }),
    sess({ virtual_group: "headless" }),
  ]));
  const order = sectionOrder(html);
  const idx = (g: string) => order.findIndex((x) => x === g);
  assert.ok(idx("__ungrouped") < idx("__inactive"), "未分组在久未动之前");
  assert.ok(!order.includes("__snoozed"), "「静音」段已随 ⏸ 一起删除");
  assert.ok(idx("__inactive") < idx("__done"), "久未动在已了结之前：没收尾的排在了结的前面");
  assert.equal(order[order.length - 1], "__vg:headless",
               "无头组必须排在最后 —— 里面没有一条是你能接管的");
});

test("无头组头带自己的解释，不是所有虚拟组共用的那句", () => {
  // 诉求「headless 到底是什么」的落点。这一段标题全是会议名、最像正经工作会话。
  const html = ext.renderTable(board([sess({ virtual_group: "headless" })]));
  assert.match(html, /data-gid="__vg:headless"[^>]*title="[^"]*SDK/);
});

test("整段一键 ✓ 随冷段落一起下线，没有残留入口", () => {
  const html = ext.renderTable(board([sess({ live: false, mtime: Date.now() / 1000 - 20 * 86400 }), sess({ bucket: "done", state: "DONE" })]));
  assert.ok(!html.includes("closeSection"));
});

// ── 行内图标精简（6 → 3）与「更多」菜单 ────────────────────────────
//
// 这一段守的是**破坏性动作的前端闸**：删除已经从行内挪进菜单，菜单成了它唯一的前端
// 拦截点。上一轮 review 指出这块零覆盖，补上。

const COLS = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
               total: false, ctx: false, ago: false, ncols: 2 };

test("行内四颗：结束 / 改名 / 归组 / 更多", () => {
  const html = ext.renderRow(sess({}), COLS);
  const strip = /<span class="row-actions"[^]*?<\/span>\s*$/.exec(html)?.[0] ?? html;
  // 守的是**破坏性与低频动作不许回到行内**。改名 2026-08-31 从这份名单里移出去了
  // （理由见 extension.ts 的 slot2）；归组 2026-10-03 也移出去了
  // （悬停整列盖住 ctx + 花费之后宽度够第四颗），其余三颗仍然锁着。
  for (const gone of ["codicon-copy",
                      "codicon-trash", "codicon-repo-clone"]) {
    assert.ok(!strip.includes(gone), `${gone} 应该已经收进「更多」菜单`);
  }
  assert.match(html, /data-act="more"/);
  assert.match(html, /codicon-ellipsis/);
  assert.match(strip, /data-act="done"[^]*data-act="rename"[^]*data-act="group"[^]*data-act="more"/,
               "顺序是 ✓ / 改名 / 归组 / 更多");
  assert.match(strip, /codicon-folder/, "归组用文件夹图标，和原来菜单里那条一致");
  assert.ok(!strip.includes('data-act="pin"'),
            "⏸ 已删，行内不该有 pin 那一格");
  // 恰好四颗 —— 这条是宽度预算的闸（每颗多盖 26px，见 HOVER_ACTIONS_PX），别让它悄悄涨上去。
  assert.equal((strip.match(/class="act[ "]/g) || []).length, 4, "行内动作恰好四颗");
  // 归组回到行内后菜单里就不该再有它：一个动作两个入口，改一处漏一处。
  // 改名两处都在是有意的（菜单是兜底），归组没有这种情况。
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const menu = SRC.match(/if \(msg\.action === "more"\) \{[^]*?showQuickPick/)![0];
  assert.ok(!menu.includes('act: "group"'), "「更多」菜单里不该还有归组");
});

test("行内第二颗恒为改名：不再有 ▶ 取消槽", () => {
  const strip = (h: string) => /<span class="row-actions"[^]*?<\/span>\s*$/.exec(h)?.[0] ?? h;
  const html = strip(ext.renderRow(sess({}), COLS));
  assert.match(html, /data-act="rename"/);
  assert.ok(!html.includes('data-act="unpin"') && !html.includes('data-act="pin"'), "⏸ 已删，行内没有 pin/unpin");
  assert.equal((html.match(/class="act[ "]/g) || []).length, 4, "仍然恰好四颗");
});

test("data-wt 出在行上 —— 「更多」菜单靠它决定给不给嫁接", () => {
  assert.match(ext.renderRow(sess({ worktree: "wt-x" }), COLS), /data-wt="1"/);
  assert.match(ext.renderRow(sess({}), COLS), /data-wt="0"/);
});

// ── 守不住的改名要亮出来 ────────────────────────────────────────────
//
// 后端替用户追写 RENAME_DEFEND_MAX 次仍被 CLI 盖回时会吐 `rename_lost`。
// 这一态的**用户症状就是「我改的名被刷回去了」** —— 不亮在行上，他只会以为改名功能坏了，
// 而实际是 CLI 内存里那份 summary 还攥着旧名。
// 口径同本文件其余用例：只断结构（class 在不在），不断文案。
test("rename_lost 非空 → 行上出现角标；为空 → 一个字都不多", () => {
  assert.match(ext.renderRow(sess({ rename_lost: "我要的名" }), COLS),
               /class="rename-lost"/, "守不住了必须看得见");
  assert.ok(!ext.renderRow(sess({}), COLS).includes("rename-lost"),
            "没这回事的行不该多出任何东西");
});

// ── ⑂ 徽章：两个字段答两个问题 ────────────────────────────────
// 断言只看结构（class / 图标 / data-wt），不看文案 —— 文案属 i18n。

test("在 worktree 里干活的会话要出徽章 —— 哪怕它出生在主工作区", () => {
  const html = ext.renderRow(sess({ worktree_seen: "wt-live" }), COLS);
  assert.match(html, /class="wt"/, "只干活不落户 → 普通徽章");
  assert.match(html, /wt-live/);
  assert.doesNotMatch(html, /wt graft/, "会话根在本工作区，resume 正常，不该标成要嫁接");
});

test("**data-wt 只跟 worktree 走** —— 干活的树不能凭空长出嫁接资格", () => {
  // 这条是整块改动最容易被下一个人改坏的地方：把 data-wt 顺手改成认
  // worktree_seen，菜单里就会给「transcript 明明在本地」的行冒出一个
  // 点了没反应的 ⤵ 嫁接项。
  assert.match(ext.renderRow(sess({ worktree_seen: "wt-live" }), COLS), /data-wt="0"/);
  assert.match(ext.renderRow(sess({ worktree: "wt-home" }), COLS), /data-wt="1"/);
});

test("transcript 住在别处 → 徽章标成要嫁接，图标与菜单项对得上", () => {
  const html = ext.renderRow(sess({ worktree: "wt-home" }), COLS);
  assert.match(html, /class="wt graft"/);
  assert.match(html, /codicon-repo-clone/, "跟「更多」菜单里嫁接项同一个图标");
});

test("出生在 A、干活在 B：显示 B，但嫁接资格仍由 A 给", () => {
  const html = ext.renderRow(sess({ worktree: "wt-home", worktree_seen: "wt-live" }), COLS);
  assert.match(html, />wt-live</, "徽章文本是干活的那棵");
  assert.match(html, /class="wt graft"/);
  assert.match(html, /data-wt="1"/);
});

test("两个字段都空 → 一个徽章都不出", () => {
  assert.doesNotMatch(ext.renderRow(sess({}), COLS), /class="wt/);
});

// ── 0.45.0：有了 scope（宿主侧算好的首个文件夹与活 worktree）之后按三类画 ──
// 上面几条是 scope 为 null 的画法（截图替身与旧测试走的路），这里经 setHomeScope 喂 scope。
// 首个文件夹 /w/repo（sess() 默认 project_dir "-w-repo" 就落在它上面）。

function withScope<T>(sc: unknown, f: () => T): T {
  ext.setHomeScope(sc);
  try { return f(); } finally { ext.setHomeScope(null); }
}
const SCOPE = { root: "/w/repo", real: "/w/repo", wts: ["/w/repo", "/w/repo/.claude/worktrees/live"], folders: ["/w/repo"] };

test("本仓库已删的 worktree 仍是橙色、给嫁接；主区有更旧的副本也一样", () => {
  const html = withScope(SCOPE, () => ext.renderRow(sess({
    worktree: "gone", project_dir: "-w-repo--claude-worktrees-gone", cwd: "/w/repo/.claude/worktrees/gone",
    alt_project_dirs: ["-w-repo"],
  }), COLS));
  assert.match(html, /class="wt graft"/);
  assert.match(html, /data-wt="1"/);
});

test("别的仓库的 worktree：紫色 away，不给嫁接（不再提议把别的仓库的会话嫁接进来）", () => {
  const html = withScope(SCOPE, () => ext.renderRow(sess({
    worktree: "x", project_dir: "-w-camel--claude-worktrees-x", cwd: "/w/camel/.claude/worktrees/x",
  }), COLS));
  assert.match(html, /class="wt away unk"/, "仓库根 /w/camel 不存在，应是找不到文件夹的弱化档");
  assert.match(html, /codicon-multiple-windows/);
  assert.match(html, /data-wt="0"/);
  assert.doesNotMatch(html, /codicon-repo-clone/);
});

test("住在兄弟仓库：紫徽章写文件夹名，悬停写全路径；找不到文件夹写 elsewhere", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "away-row-"));
  const camel = path.join(base, "camel");
  fs.mkdirSync(camel);
  const pd = projectDirName(camel);
  const html = withScope(SCOPE, () => ext.renderRow(sess({ project_dir: pd, cwd: camel }), COLS));
  assert.match(html, /<span class="wt away" title="[^"]*camel[^"]*"><i class="codicon codicon-multiple-windows"><\/i><span class="wt-txt">camel<\/span><\/span>/);
  const gone = withScope(SCOPE, () => ext.renderRow(sess({ project_dir: "-nowhere-x", cwd: "/nowhere/x" }), COLS));
  assert.match(gone, /class="wt away unk"/);
  assert.match(gone, />elsewhere</);
});

test("首个文件夹本身的行：有了 scope 也一个徽章都不多", () => {
  const html = withScope(SCOPE, () => ext.renderRow(sess({}), COLS));
  assert.doesNotMatch(html, /class="wt/);
});

// ── 内联展开的 agent 行 ──────────────────────────────────────────

test("agent 的 desc 必须转义 —— 它来自 Task 的 description，不可信", () => {
  // CSP 的 img-src 放行 https:，一行没转义的 <img> 就是可用的外发信标。
  const html = ext.renderAgentRows("sid1", 2, {
    agents: [{ id: "a1", type: "x", desc: '<img src=x onerror=1>', state: "TERMINAL",
               running: false, tokens: 1 }],
    more: 0,
  });
  assert.ok(!html.includes("<img"), "desc 里的标签必须被转义掉");
  assert.match(html, /&lt;img/);
});

test("token 小于 1000 不显示成 0k", () => {
  const html = ext.renderAgentRows("s", 2, {
    agents: [{ id: "a", type: "t", desc: "d", state: "TERMINAL", running: false, tokens: 400 }],
  });
  assert.ok(!html.includes("0k"), "400 token 显示成 0k 等于说它什么都没干");
  assert.match(html, />400 tok</);
});

test("超出上限给「还有 N 个」，且它和末行都能跳协作树", () => {
  const html = ext.renderAgentRows("s", 2, { agents: [], more: 64 });
  assert.equal((html.match(/data-act="collab"/g) || []).length, 2, "「还有N个」+「打开」两条出口");
  // 两条出口都必须带 data-collab-sid —— 点击分流靠它解 sid。
  // 【回归点】它们曾经只有 data-act 没有 sid 来源，于是点了完全没反应。
  assert.equal((html.match(/data-collab-sid="s"/g) || []).length, 2);
});

test("agent 行的 colspan 用真实列数，不写魔数", () => {
  assert.match(ext.renderAgentRows("s", 7, { setup: "x" }), /colspan="7"/);
});

test("取不到数据时给引导文案，不是空壳", () => {
  assert.match(ext.renderAgentRows("s", 2, { setup: "需要 agent-trace" }), /agent-trace/);
  assert.match(ext.renderAgentRows("s", 2, null), /loading/);
});

test("「更多」菜单：运行中的会话，删除项被禁用且选不动", async () => {
  ctl.reset();
  ctl.pickAnswer = null;                       // 用户取消，不触发任何真动作
  await ext.handleMessage({ action: "more", sessionId: "s1", title: "t", live: true });
  const items = ctl.picks[0];
  const del = items.find((i) => i.label.includes("trash"));
  assert.ok(del, "菜单里要有删除项（禁用态也要显示，否则用户以为功能没了）");
  assert.ok(del.description, "运行中要给出为什么点不动的说明");
});

test("「更多」菜单：非 worktree 行不给嫁接", async () => {
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "more", sessionId: "s1", live: false, worktree: false });
  assert.ok(!ctl.picks[0].some((i) => i.label.includes("repo-clone")));
  ctl.reset();
  await ext.handleMessage({ action: "more", sessionId: "s1", live: false, worktree: true });
  assert.ok(ctl.picks[0].some((i) => i.label.includes("repo-clone")));
});

test("「更多」菜单：第一条是「选中此行」，已选中的行写成「取消选中此行」（0.11.12）", async () => {
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "more", sessionId: "s1", live: false, selected: false });
  // 替身只记 label / description，所以按图标 + 文案断（中英两种文案都认，不绑语种）。
  const first = ctl.picks[0][0];
  assert.match(first.label, /^\$\(check\) (选中此行|select this row)$/);
  ctl.reset();
  await ext.handleMessage({ action: "more", sessionId: "s1", live: false, selected: true });
  assert.match(ctl.picks[0][0].label, /^\$\(close\) (取消选中此行|deselect this row)$/,
    "已选中的行还写「选中此行」—— 点了反而取消，名不副实");
  assert.notEqual(ctl.picks[0][0].label, first.label);
});

test("「选中此行」：webview 发「更多」时带上这一行选没选中，扩展回「要的结果」，webview 只认本机行", () => {
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(SRC, /selected: !!\(tr && tr\.classList\.contains\("sel"\)\),/,
    "webview 没把选中态带给扩展 —— 菜单分不清该写「选中」还是「取消选中」");
  // 回的是要的结果，不是「切一下」：菜单开着期间选中态被别处改了，切一下会做成和文案相反的事。
  assert.match(SRC, /if \(msg\.action === "selectRow"\) \{\n    if \(view && webviewReady\) view\.webview\.postMessage\(\{ type: "setSel", sessionId, on: !msg\.selected \}\);/);
  const h = SRC.match(/if \(m && m\.type === "setSel"\) \{[^]*?\n        return;\n      \}/);
  assert.ok(h, "webview 里没有 setSel 的处理 —— 菜单点了没反应");
  assert.match(h![0], /querySelectorAll\("tr\[data-link\]"\)/, "没限定本机行 —— 远端行的 id 会被选进去");
  assert.match(h![0], /if \(m\.on\) sel\.add\(m\.sessionId\); else sel\.delete\(m\.sessionId\);/);
  assert.match(h![0], /persistSel\(\);\n        applySel\(\);/, "没持久化 / 没重放 —— 5 秒一刷就没了，批量按钮也不亮");
});

test("批量按钮：菜单里有「取消全部选中」，排在删除前面，选了只清选中态、不跑脚本（0.11.12）", async () => {
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "batchSelected", items: [{ id: "s1", proj: "-w" }, { id: "s2", proj: "-w" }] });
  const labels = ctl.picks[0].map((i) => i.label);
  const at = labels.findIndex((l) => /取消全部选中|deselect all/.test(l));
  assert.ok(at >= 0, "批量菜单里没有「取消全部选中」：" + labels.join(" / "));
  assert.equal(at, labels.length - 2, "「取消全部选中」应排在删除前面、删除仍然最后");
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const clear = SRC.match(/if \(pick\.act === "clear"\) \{([\s\S]*?)\n {4}\}\s*let r:/);
  assert.ok(clear, "「取消全部选中」的分支不在跑脚本之前 —— 会落进 --pin-many 那个兜底分支，把选中的会话全暂停");
  assert.match(clear![1], /postMessage\(\{ type: "clearSel" \}\)/);
  assert.match(clear![1], /return;/, "没 return —— 落进 --pin-many 兜底分支");
  // webview 收到 clearSel 要持久化，否则 5 秒一刷 / 重载时选中又从 getState 里复活（独立复核 M10）。
  const h = SRC.match(/if \(m && m\.type === "clearSel"\) \{[^\n]*\n([^\n]*)\n/)![1];
  assert.match(h, /sel\.clear\(\);/);
  assert.match(h, /persistSel\(\);/, "清空后没持久化");
  assert.match(h, /applySel\(\);/, "清空后没重放 —— 批量按钮不会变回不可点");
});

test("「更多」菜单：删除永远排最后 —— 别让破坏性动作挨着常用项", async () => {
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "more", sessionId: "s1", live: false, worktree: true });
  const labels = ctl.picks[0].map((i) => i.label);
  assert.ok(labels[labels.length - 1].includes("trash"));
});


// ── 久未动：超过 N 天没动的收进默认折叠的段 ─────────────

const daysAgo = (d: number) => Date.now() / 1000 - d * 86400;
/** 这一行落在哪一段：它前面最近的那个段头的 data-gid；前面没有段头 = 未分组（无组头时）。 */
function sectionOfRow(html: string, title: string): string {
  const i = html.indexOf(`>${title}<`);
  assert.ok(i >= 0, `表里没有 ${title} 这一行`);
  const j = html.lastIndexOf('class="group-header', i);
  return j < 0 ? "" : /data-gid="([^"]+)"/.exec(html.slice(j))![1];
}

test("久未动：超过 14 天、停着、哪都没开着的未分组会话收进去，默认折叠", () => {
  const html = ext.renderTable(board([sess({ title: "fresh" }), sess({ title: "old", mtime: daysAgo(20) })]));
  assert.equal(sectionOfRow(html, "old"), "__inactive");
  assert.equal(sectionOfRow(html, "fresh"), "", "新鲜的照旧在未分组");
  assert.match(html, /data-gid="__inactive"[^>]*data-defcol="1"/, "首见即折叠，同静音 / 已了结");
  assert.match(html, /inactive — over 14 days/);
});

test("久未动：13 天的不收、15 天的收；天数设 0 就没有这一段", () => {
  const rows = [sess({ title: "d13", mtime: daysAgo(13) }), sess({ title: "d15", mtime: daysAgo(15) })];
  const html = ext.renderTable(board(rows));
  assert.equal(sectionOfRow(html, "d13"), "");
  assert.equal(sectionOfRow(html, "d15"), "__inactive");
  ctl.config["foldInactiveDays"] = 0;
  try {
    assert.ok(!sectionOrder(ext.renderTable(board(rows))).includes("__inactive"), "0 = 关掉");
  } finally { delete ctl.config["foldInactiveDays"]; }
  ctl.config["foldInactiveDays"] = 7;
  try {
    const h7 = ext.renderTable(board(rows));
    assert.equal(sectionOfRow(h7, "d13"), "__inactive", "天数跟设置走");
    assert.match(h7, /inactive — over 7 days/);
  } finally { delete ctl.config["foldInactiveDays"]; }
});

test("久未动：开着的、在跑的、等你的、未读的、已中断的、你表过态的、组里的、远端的、搜索态的都不收", () => {
  const old = { mtime: daysAgo(30) };
  const tab = sess({ title: "tab-here", ...old });
  const unread = sess({ title: "unread", ...old });
  const rows = [
    sess({ title: "base", ...old }),
    tab, unread,
    sess({ title: "proc-elsewhere", ...old, pid: 4321 }),
    sess({ title: "running", ...old, state: "RUN" }),
    sess({ title: "asking", ...old, awaiting_user: true }),
    sess({ title: "broken", ...old, state: "INTERRUPTED" }),
    sess({ title: "closed", ...old, bucket: "done", state: "DONE", manual_done: true }),
    // 交接完的老会话（0.11.13）：后端只改 bucket，状态照旧是 TAKEOVER，也没有 manual_done
    sess({ title: "handed", ...old, bucket: "done", state: "TAKEOVER", manual_done: false }),
    sess({ title: "grouped", ...old, group: "G" }),
    sess({ title: "remote", ...old, __remote: true, __envId: "e1", __envName: "pmm" }),
    sess({ title: "nan", mtime: NaN }),
  ];
  ext.setTabBindings(new Map([[tab.session_id, {} as never]]));
  ext.setUnreadLookup((sid: string) => sid === unread.session_id);
  try {
    const html = ext.renderTable(board(rows));
    assert.equal(sectionOfRow(html, "base"), "__inactive", "阳性对照：同样的老会话没有豁免条件时要收");
    for (const t of ["tab-here", "unread", "proc-elsewhere", "running", "asking", "broken",
                     "closed", "handed", "grouped", "remote", "nan"]) {
      assert.notEqual(sectionOfRow(html, t), "__inactive", `${t} 不该进久未动`);
    }
    assert.equal(sectionOfRow(html, "closed"), "__done", "你点过 ✓ 的照旧在已了结");
    assert.equal(sectionOfRow(html, "handed"), "__done", "交接完的跟点过 ✓ 的同在已了结，不能因为又老又冷掉进久未动");
    // 搜索态：搜到的老会话不能收进默认折叠的段，否则搜到了又看不见
    ext.setSearchQuery("base");
    try {
      assert.ok(!sectionOrder(ext.renderTable(board(rows))).includes("__inactive"));
    } finally { ext.setSearchQuery(null); }
  } finally {
    ext.setTabBindings(new Map());
    ext.setUnreadLookup(() => false);
  }
});

// ── 段内顺序：本窗口开着的提前；组头 ● 只在真有事时亮（0.11.6）──────────────

const posOf = (html: string, titles: string[]) => titles.map((x) => {
  const i = html.indexOf(`>${x}<`);
  assert.ok(i >= 0, `表里没有 ${x} 这一行`);
  return i;
});
const ascending = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] < x);
/** 这一行的 `<tr ...>` 到标题之间那段，只用来看行上的 class。 */
const rowTagOf = (html: string, title: string) => {
  const i = html.indexOf(`>${title}<`);
  assert.ok(i >= 0, `表里没有 ${title} 这一行`);
  return html.slice(html.lastIndexOf("<tr", i), i);
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withOpen<T>(rows: any[], fn: () => T): T {
  ext.setTabBindings(new Map(rows.map((s) => [s.session_id, {} as never])));
  try { return fn(); } finally { ext.setTabBindings(new Map()); }
}

test("段内单独的会话：按开始时间新的在上（缺了退到最后活动时间）；开不开着、状态都不影响位置（0.22.0）", () => {
  // 进来的顺序模拟后端 --sort mtime。标题别取 ready / run 这类词：状态列里的状态词也是 `>ready<`
  const perm = sess({ title: "perm", state: "AWAIT_PERM", mtime: daysAgo(0.1) });
  const runElse = sess({ title: "runElse", state: "RUN", pid: 4321, mtime: daysAgo(0.2) });
  const idle = sess({ title: "idleNone", mtime: daysAgo(1) });
  const oldHere = sess({ title: "oldHere", state: "RUN", first_user_ts: daysAgo(9), mtime: daysAgo(0.05) });
  const newHere = sess({ title: "newHere", first_user_ts: daysAgo(2), mtime: daysAgo(5) });
  const rows = [oldHere, perm, runElse, idle, newHere];
  const want = ["perm", "runElse", "idleNone", "newHere", "oldHere"];
  assert.ok(ascending(posOf(ext.renderTable(board(rows)), want)), "按开始时间，等授权不额外提前");
  // 0.21 之前开着的提到段首：点一行就开了它的标签页，它立刻跳上去，关掉又落回去
  const html = withOpen([oldHere, newHere], () => ext.renderTable(board(rows)));
  assert.ok(ascending(posOf(html, want)), "开着标签页不挪位置");
});

test("段内顺序不随状态变：一轮结束、弹出授权框时行不挪（0.11.8 低频排序）", () => {
  const a = sess({ title: "aaa", state: "RUN", first_user_ts: daysAgo(3) });
  const b = sess({ title: "bbb", state: "RUN", first_user_ts: daysAgo(2) });
  const c = sess({ title: "ccc", first_user_ts: daysAgo(1) });
  const order = (rows: unknown[]) => withOpen([a, b, c], () => {
    const h = ext.renderTable(board(rows));
    return ["aaa", "bbb", "ccc"].sort((x, y) => h.indexOf(`>${x}<`) - h.indexOf(`>${y}<`));
  });
  const before = order([a, b, c]);
  // 在跑的那条写了一次盘（mtime 变新、取数顺序跟着变）、另一条弹了授权框、第三条跑完停下
  const after = order([{ ...c, state: "TAKEOVER" }, { ...b, state: "AWAIT_PERM", mtime: Date.now() / 1000 },
                       { ...a, state: "TAKEOVER" }]);
  assert.deepEqual(after, before, "开着的行只按开始时间排，状态与写盘时间都不该挪动它们");
  assert.deepEqual(before, ["ccc", "bbb", "aaa"]);
});

test("用户组里同样：单独的会话按开始时间，开着标签页不挪位置", () => {
  const broken = sess({ title: "gBroken", group: "G", state: "INTERRUPTED", mtime: daysAgo(9) });
  const idle = sess({ title: "gIdle", group: "G", mtime: daysAgo(1) });
  const here = sess({ title: "gHere", group: "G", mtime: daysAgo(4) });
  assert.ok(ascending(posOf(ext.renderTable(board([idle, here, broken])), ["gIdle", "gHere", "gBroken"])));
  const html = withOpen([here], () => ext.renderTable(board([idle, here, broken])));
  assert.ok(ascending(posOf(html, ["gIdle", "gHere", "gBroken"])));
});

test("久未动但本窗口开着（重载后恢复的 tab）：不收、不压暗、位置不动；没开着时收进久未动", () => {
  const hot = sess({ title: "hotA" });
  const idleTab = sess({ title: "idleTab", live: false, mtime: daysAgo(20) });
  const plain = ext.renderTable(board([hot, idleTab]));
  assert.equal(sectionOfRow(plain, "idleTab"), "__inactive", "对照：没开着的久未动行收进久未动");
  assert.match(rowTagOf(plain, "idleTab"), /\btucked\b/, "对照：没开着的久未动行压暗");
  const open = withOpen([idleTab], () => ext.renderTable(board([hot, idleTab])));
  assert.equal(sectionOfRow(open, "idleTab"), "", "开着的不收，留在未分组");
  assert.ok(ascending(posOf(open, ["hotA", "idleTab"])), "单独的会话按开始时间，开着也不提上去（0.22.0）");
  assert.doesNotMatch(rowTagOf(open, "idleTab"), /\btucked\b/);
});

/** 某个段头那一整行。 */
const headerOf = (html: string, gid: string) => {
  const m = new RegExp(`<tr class="group-header[^"]*"[^>]*data-gid="${gid}"[^>]*>[\\s\\S]*?</tr>`).exec(html);
  assert.ok(m, `没有段头 ${gid}`);
  return m![0];
};
/** 段头 ● 提示里的行数；没有 ● 时为 0。 */
const badgeCount = (hdr: string) => {
  const m = /class="grp-badge" title="(\d+) /.exec(hdr);
  return m ? Number(m[1]) : 0;
};

test("组头 ●：只有说完话停着的行（接管）时不亮，也不标 need", () => {
  const h = headerOf(ext.renderTable(board([sess({ group: "G" }), sess({ group: "G", mtime: daysAgo(3) })])), "g:G");
  assert.doesNotMatch(h, /grp-badge/);
  assert.doesNotMatch(h, /class="group-header need/);
});

test("组头 ●：等授权、提问框、已中断、卡住、无响应、未读各自点亮，数字是这几种的行数", () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["perm", { state: "AWAIT_PERM" }, false],
    ["asking", { awaiting_user: true }, false],
    ["broken", { state: "INTERRUPTED" }, false],
    ["stalled", { state: "STALLED" }, false],
    ["quiet", { state: "THINKING_STALL" }, false],
    ["unread", {}, true],
  ];
  for (const [label, over, unread] of cases) {
    const row = sess({ group: "G", ...over });
    ext.setUnreadLookup((sid: string) => unread && sid === row.session_id);
    try {
      const h = headerOf(ext.renderTable(board([row, sess({ group: "G" })])), "g:G");
      assert.equal(badgeCount(h), 1, `${label} 应点亮 ●`);
    } finally { ext.setUnreadLookup(() => false); }
  }
  const two = headerOf(ext.renderTable(board([
    sess({ group: "G", state: "AWAIT_PERM" }), sess({ group: "G", state: "INTERRUPTED" }), sess({ group: "G" }),
  ])), "g:G");
  assert.equal(badgeCount(two), 2, "接管行不进数");
});

test("组头 ●：待答、远端的、无头的不点亮", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["pending", { state: "PENDING" }],
  ];
  for (const [label, over] of cases) {
    const h = headerOf(ext.renderTable(board([sess({ group: "G", ...over })])), "g:G");
    assert.doesNotMatch(h, /grp-badge/, `${label} 不该点亮 ●`);
  }
  const remote = ext.renderTable(board([sess({ state: "AWAIT_PERM", __remote: true, __envId: "e1", __envName: "pmm" })]));
  assert.doesNotMatch(headerOf(remote, "__ona:e1"), /grp-badge/, "远端行点不开，不提示");
  const headless = ext.renderTable(board([sess({ state: "AWAIT_PERM", virtual_group: "headless", handler: "agent" })]));
  assert.doesNotMatch(headerOf(headless, "__vg:headless"), /grp-badge/, "派出的线由派出者接手，不提示");
});

test("没手动排过组序：有等授权的组置顶，只有接管行的组不再置顶", () => {
  const html = ext.renderTable(board([sess({ group: "A" }), sess({ group: "B", state: "AWAIT_PERM" }), sess({ group: "C" })]));
  assert.deepEqual(sectionOrder(html).filter((g) => g.startsWith("g:")), ["g:B", "g:A", "g:C"]);
});
