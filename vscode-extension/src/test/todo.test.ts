// 「待接手」与自动定位（0.20.0）的宿主侧：名单与种类、所在块、
// 小签、下拉的每一行、点小签与选一行、点一行发给看板的消息、前台会话怎么认、自动定位的接线、树头的块号。
// webview 里怎么放开、滚动在 webview-script.test.ts。0.23.0–0.45.x的原生树形视图换成小签时，树的那几条改成了小签与下拉的；
// 0.20.0–0.22.x的「待处理」筛选更早就退了，原来的 pending.test.ts 改名成本文件，仍有效的三条留着。
//
// 口径同 lane.test.ts：只看结构（class / data-* / 出现次序），文案只核插值进去的数。

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `psid${n}`, title: `p${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work?: any, query?: string) => ({ usage: null, wsl: null, sessions, work, ...(query ? { __query: query } : {}) });
const ids = (ss: Array<{ session_id: string }>) => ss.map((s) => s.session_id);
function withUnread<T>(sids: string[], fn: () => T): T {
  ext.setUnreadLookup((sid: string) => sids.includes(sid));
  try { return fn(); } finally { ext.setUnreadLookup(() => false); }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const item = (id: string, members: string[], over: Record<string, any> = {}) =>
  ({ id, title: "", members, current: members[members.length - 1] || "", under_orch: false, takeovers: [], ...over });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const work = (items: any[], orch_chain: string[] = []) => ({ root: "/p", items, orch_chain });
const trOf = (html: string, title: string) => {
  const i = html.indexOf(`class="title-txt">${title}<`);
  assert.ok(i > 0, `表里没有 ${title}`);
  const s = html.lastIndexOf("<tr", i);
  return html.slice(s, html.indexOf(">", s) + 1);
};
const attr = (tag: string, name: string) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag) || [])[1];

// —— 名单 ——

test("名单：只收组头 ● 同一份判据（attnRow）的会话；说完话停着、在跑、远端、无头、已了结的不收", () => {
  const yes = [sess({ state: "AWAIT_PERM" }), sess({ awaiting_user: true }), sess({ state: "INTERRUPTED", live: false }),
    sess({ state: "STALLED" }), sess({ state: "THINKING_STALL" })];
  const no = [sess(), sess({ state: "RUN" }), sess({ state: "PENDING" }), sess({ state: "AWAIT_PERM", __remote: true }),
    sess({ state: "AWAIT_PERM", virtual_group: "headless", handler: "agent" }), sess({ state: "INTERRUPTED", bucket: "done", live: false })];
  assert.deepEqual(ids(ext.todoList(board([...no, ...yes]))).sort(), ids(yes).sort());
});

test("名单：会话外判定说等拍板的游离会话，不是例外态也不是未读就不收（交给编排会话巡检）；未读的收", () => {
  const stray = sess({ title: "游离" });
  const unread = sess({ title: "跑完了" });
  const w = { ...work([]), orch_digest: { lines: [], counts: { lines: 0, open: 0, decide: 1 },
    strays: [{ sid: stray.session_id, title: "", verdict: "等拍板", reason: "", pending: "", judged_at: 1, tab: false, work: "" }] } };
  withUnread([unread.session_id], () => {
    assert.deepEqual(ids(ext.todoList(board([stray, unread], w))), [unread.session_id]);
  });
});

test("排序：等授权、提问框 > 卡住、无响应 > 已中断 > 未读；同档新的在前", () => {
  const u = sess({ mtime: T0 + 900 });
  const broken = sess({ state: "INTERRUPTED", live: false, mtime: T0 + 800 });
  const stuck = sess({ state: "STALLED", mtime: T0 + 100 });
  const quiet = sess({ state: "THINKING_STALL", mtime: T0 + 200 });
  const ask = sess({ awaiting_user: true, mtime: T0 + 10 });
  const perm = sess({ state: "AWAIT_PERM", mtime: T0 + 20 });
  withUnread([u.session_id], () => {
    assert.deepEqual(ids(ext.todoList(board([u, broken, stuck, quiet, ask, perm]))),
      ids([perm, ask, quiet, stuck, broken, u]));
  });
});

test("种类：看板画字形的态各自一种、都不落进未读；提问框认 ask；等授权带着 awaiting_user 仍是等授权；排序档与小签配色档覆盖它们", () => {
  for (const st of ext.ROW_GLYPH_STATES as Set<string>) {
    assert.equal(ext.todoKind(sess({ state: st })), st, `${st} 落进了别的种类`);
    assert.ok(st in ext.TODO_RANK, `排序档里没有 ${st}`);
    assert.ok(st in ext.TODO_TONE, `小签配色档里没有 ${st}`);
  }
  assert.equal(ext.todoKind(sess({ awaiting_user: true })), "ask");
  assert.equal(ext.todoKind(sess({ state: "AWAIT_PERM", awaiting_user: true })), "AWAIT_PERM", "权限弹窗要画钥匙，不画铃铛");
  assert.equal(ext.todoKind(sess()), "unread");
  for (const k of ["ask", "unread"]) assert.ok(k in ext.TODO_RANK && k in ext.TODO_TONE, k);
});

// —— 所在块 ——

test("所在块：plan写「编号 · 短名」（去掉打头的编号、取第一个冒号逗号括号前、超过14字截断），没标题只写编号", () => {
  const w = work([item("plan 284", [], { title: "284 · 会话图：主会话当编排者" }),
    item("plan 272", [], { title: "Plan 272：PROJECT可验证状态的补充与说明" }),
    item("plan 301", [], { title: "301 鸡排哥（待接手）" })]);
  assert.equal(ext.todoWhere(sess({ work_item: "plan 284" }), w), "284 · 会话图");
  assert.equal(ext.todoWhere(sess({ work_item: "plan 272" }), w), "272 · PROJECT可验证状态的补…");
  assert.equal(ext.todoWhere(sess({ work_item: "plan 301" }), w), "301 · 鸡排哥");
  assert.equal(ext.todoWhere(sess({ work_item: "plan 310" }), w), "310", "归属里没有这个plan");
  assert.equal(ext.todoWhere(sess({ work_item: "plan 310" }), undefined), "310");
});

test("所在块：编排会话写「编排会话」，其余写所在那一段的组名，没有组写「未分组」", () => {
  assert.equal(ext.todoWhere(sess({ work_item: "编排会话" }), work([])), "Orchestrator");
  assert.equal(ext.todoWhere(sess({ group: "重构" }), undefined), "重构");
  assert.equal(ext.todoWhere(sess(), undefined), "Ungrouped");
});

test("所在块按看板的分段算：树里没归组的成员跟着树进组，编排会话派出、没有归属的画在编排会话段里", () => {
  const root = sess({ title: "根", group: "g1", group_id: "g1" });
  const kid = sess({ title: "派出的线", branch_of: root.session_id, state: "AWAIT_PERM" });
  const orch = sess({ title: "编排", work_item: "编排会话" });
  const line = sess({ title: "编排派出的", branch_of: orch.session_id, state: "STALLED" });
  const w = work([item("编排会话", [orch.session_id])], [orch.session_id]);
  const snap = ext.todoSnapOf(board([root, kid, orch, line], w));
  assert.equal(snap.where.get(kid.session_id), "g1", "只看自己存的组会写成未分组");
  assert.equal(snap.where.get(line.session_id), "Orchestrator");
});

// —— 下拉的每一行（0.46.0；内容同0.23.0–0.45.x树形视图的每一行）——

test("下拉每一行：快照里的名单原样排；标题（没有标题写会话ID前8位）、看板的字形、淡色写「状态词 · 所在块」、行尾一个打开会话的按钮；没快照、名单空都是空", () => {
  assert.deepEqual(ext.todoPicks(undefined), [], "第一帧到达之前");
  const perm = sess({ title: "等授权的", state: "AWAIT_PERM", group: "g2", mtime: T0 + 5000 });
  const ask = sess({ title: "", awaiting_user: true });
  const u = sess({ title: "跑完了" });
  const picks = withUnread([u.session_id], () => ext.todoPicks(ext.todoSnapOf(board([perm, ask, u, sess()]))));
  assert.deepEqual(picks.map((p: { sid: string }) => p.sid), ids([perm, ask, u]));
  const [a, b, c] = picks;
  assert.equal(a.label, "等授权的");
  assert.equal(a.description, "perm? · g2", "QuickPick 的行没有悬停：状态词写在淡色说明里，所在块跟在后面");
  assert.equal(a.iconPath.id, ext.STATE_ICON.AWAIT_PERM);
  assert.equal(a.iconPath.color, undefined, "QuickPick 不画图标颜色，不传");
  assert.equal(a.detail, undefined);
  assert.equal(a.buttons.length, 1);
  assert.deepEqual([a.buttons[0].iconPath.id, a.buttons[0].tooltip], ["link-external", "Open session"]);
  assert.equal(b.label, ask.session_id.slice(0, 8), "没有标题写会话ID前8位");
  assert.equal(`codicon codicon-${b.iconPath.id}`, ext.iconClass("TAKEOVER", true), "提问框同看板的字形");
  assert.equal(b.description, "question open · Ungrouped");
  assert.deepEqual([c.iconPath.id, c.description], ["circle-filled", "finished, unread · Ungrouped"]);
  assert.deepEqual(ext.todoPicks(ext.todoSnapOf(board([sess()]))), []);
});

test("判定那一行（0.28.0）：会话外判定说等拍板或没做完时，下拉那一行的第二行写待定的事；判定之后又说过话就不写", () => {
  const u = sess({ title: "跑完了", mtime: T0, verdict: "等拍板", verdict_reason: "r", verdict_upto: T0, verdict_pending: "选A还是B" });
  const [p] = withUnread([u.session_id], () => ext.todoPicks(ext.todoSnapOf(board([u]))));
  assert.equal(p.detail, "pending: 选A还是B");
  const stale = { ...u, verdict_upto: T0 - 100 };
  const [q] = withUnread([u.session_id], () => ext.todoPicks(ext.todoSnapOf(board([stale]))));
  assert.equal(q.detail, undefined, "判定之后又说过话：不挂");
});

// —— 小签（0.46.0）——

test("小签：没有快照、名单空都不画；有就一颗 button，写条数、点了发 todoPick，配色档取最急的那个，悬停按急的在前写各种多少个", () => {
  assert.equal(ext.renderTodoChip(undefined), "", "第一帧到达之前不画，免得没取数就说0");
  assert.equal(ext.renderTodoChip(ext.todoSnapOf(board([sess(), sess({ state: "RUN" })]))), "", "0条不画：空的时候不占地方");
  const u1 = sess({ title: "u1" });
  const u2 = sess({ title: "u2" });
  const broken = sess({ state: "INTERRUPTED", live: false });
  const stuck = sess({ state: "STALLED" });
  const html = withUnread([u1.session_id, u2.session_id], () => ext.renderTodoChip(ext.todoSnapOf(board([u1, broken, u2, stuck]))));
  assert.match(html, /^<button class="todo-chip tk-stall" data-act="todoPick" title="[^"]*">4 to take over<\/button>$/);
  assert.match(attr(html, "title"), /^Sessions that need you: 4 \(stuck\? 1 · broken 1 · finished, unread 2\)\n\S/);
  const tone = (ss: unknown[], unread: string[] = []) =>
    /tk-(\w+)/.exec(withUnread(unread, () => ext.renderTodoChip(ext.todoSnapOf(board(ss)))))?.[1];
  assert.equal(tone([u1], [u1.session_id]), "unread");
  assert.equal(tone([broken, sess({ state: "AWAIT_PERM" })]), "attn", "等授权排在已中断前面，颜色跟它");
  assert.equal(tone([sess({ awaiting_user: true })]), "attn");
  assert.equal(tone([broken]), "broken");
  try {
    ctl.language = "zh";
    assert.match(ext.renderTodoChip(ext.todoSnapOf(board([broken]))), />待接手1<\/button>$/);
  } finally {
    ctl.language = "en";
  }
});

test("小签的样式：颜色与行上的状态色同值，每档都有；红绿灯下要你介入的红、只有未读时绿；空的时候整格不占位、有的时候不收缩", () => {
  assert.match(SRC, /\.todo-chip\.tk-attn \{ color: #3b82f6; \}/);
  assert.match(SRC, /\.s-AWAIT_PERM td\.state \{ color: #3b82f6; \}/, "行上的蓝改了，小签跟着改");
  assert.match(SRC, /\.todo-chip\.tk-unread \{ color: #d97757; \}/);
  assert.match(SRC, /td\.state \.dot\.unread \{ background: #d97757;/, "行上的橙改了，小签跟着改");
  for (const t of new Set(Object.values(ext.TODO_TONE as Record<string, string>))) {
    assert.match(SRC, new RegExp(`\\.todo-chip\\.tk-${t} \\{ color: `), `配色档 ${t} 没有样式`);
  }
  assert.match(SRC, /body\.scheme-traffic \.todo-chip\.tk-attn, body\.scheme-traffic \.todo-chip\.tk-stall \{ color: var\(--vscode-errorForeground, #f85149\); \}/);
  assert.match(SRC, /body\.scheme-traffic \.todo-chip\.tk-unread \{ color: #89d185; \}/);
  assert.match(SRC, /#todoChip \{ flex: 0 0 auto;/, "窄面板里先截摘要，不截小签");
  assert.match(SRC, /#todoChip:empty \{ display: none; \}/, "空的那一格不能占 h2 的 gap");
  assert.match(SRC, /<span class="h2-txt" id="summary"><\/span><span id="todoChip"><\/span><span id="delivChip"><\/span><button id="selBtn"/,
    "小签在摘要右边、按钮左边；「待看N」（0.69.0）紧跟在「待接手N」后面");
  assert.match(SRC, /#delivChip:empty \{ display: none; \}/, "待看为0时那一格同样不占位");
});

test("红绿灯配色（0.39.0）：设置默认 official、认不出的值按默认；绿同行上未读的绿", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"));
  assert.equal(pkg.contributes.configuration.properties["cutletBro.colorScheme"].default, "official");
  assert.match(SRC, /body\.scheme-traffic td\.state \.dot\.unread \{ background: #89d185;/, "行上的绿改了，小签的绿一起改");
  assert.equal(ext.colorScheme(), "official");
  try {
    ctl.config["colorScheme"] = "trafficLight";
    assert.equal(ext.colorScheme(), "trafficLight");
    ctl.config["colorScheme"] = "rainbow";
    assert.equal(ext.colorScheme(), "official", "认不出的值按默认");
  } finally {
    delete ctl.config["colorScheme"];
  }
});

test("红绿灯配色：看板与会话图都按每一帧的 scheme 切 body 的 class，改设置马上刷一帧", () => {
  assert.match(SRC, /scheme: colorScheme\(\),/, "看板帧没带配色");
  assert.match(SRC, /document\.body\.classList\.toggle\("scheme-traffic", m\.scheme === "trafficLight"\);/);
  assert.match(SRC, /affectsConfiguration\("cutletBro\.colorScheme"\)\) void refresh\(\);/);
  const graph = fs.readFileSync(path.join(findExtensionRoot(), "src", "sessionGraph.ts"), "utf8");
  assert.match(graph, /document\.body\.classList\.toggle\("scheme-traffic", m\.scheme === "trafficLight"\);/);
  assert.match(graph, /body\.scheme-traffic \.dot\.unread \{ background: #89d185;/);
  assert.match(SRC, /\{ type: "graph", scheme, trees: m\.trees \}/, "会话图帧没带配色");
});

// —— 点一行 ——

test("点一行发给看板的消息：名单里有才发；plan挂在编排会话下时带收起键；看板在搜索里时带 clearSearch", () => {
  const a = sess({ state: "AWAIT_PERM", work_item: "plan 324" });
  const b = sess({ state: "STALLED", work_item: "plan 300" });
  const c = sess({ state: "INTERRUPTED", live: false, work_item: "编排会话" });
  const off = sess();
  const w = work([item("plan 324", [a.session_id], { under_orch: true }), item("plan 300", [b.session_id]),
    item("编排会话", [c.session_id])]);
  const snap = ext.todoSnapOf(board([a, b, c, off], w));
  assert.deepEqual(ext.locateMsg(a.session_id, snap, null), { type: "locate", sid: a.session_id, proj: "proj:plan 324" });
  assert.deepEqual(ext.locateMsg(b.session_id, snap, ""), { type: "locate", sid: b.session_id }, "不挂编排会话的plan不画plan行");
  assert.deepEqual(ext.locateMsg(c.session_id, snap, null), { type: "locate", sid: c.session_id });
  assert.deepEqual(ext.locateMsg(b.session_id, snap, "鸡排"), { type: "locate", sid: b.session_id, clearSearch: true });
  assert.equal(ext.locateMsg(off.session_id, snap, null), undefined, "不在名单里的不发");
  assert.equal(ext.locateMsg(a.session_id, undefined, null), undefined, "第一帧还没到");
});

test("接线：每帧先算未读再换名单；帧发出去之后再发排队的定位；看板没建好时排队、聚焦看板；命令拼消息只走 locateMsg", () => {
  assert.match(SRC, /updateUnread\(board\);\n\s+updateTodo\(board\);/);
  assert.match(SRC, /view\.webview\.postMessage\(boardData\(lastBoard\)\);\n\s+flushLocate\(\);/);
  assert.match(SRC, /locateQueued = \{ sid, at: Date\.now\(\) \};\n\s+await vscode\.commands\.executeCommand\(`\$\{VIEW_ID\}\.focus`\);/);
  assert.match(SRC, /const m = locateMsg\(sid, todoSnap, searchQuery \|\| lastBoard\.__query\);/,
    "看板上是不是搜索结果要连 lastBoard.__query 一起看：空查询发了、全量帧还没回来时仍是搜索结果");
  assert.doesNotMatch(SRC, /createTreeView|TODO_VIEW_ID|TodoProvider|registerCommand\("cutletBro\.(?:locate|todoOpen)"/,
    "原生树形视图与它的两条命令退了（0.46.0）");
});

test("小签的接线：每帧带上快照算出的小签；webview 只在小签变了时换（不冲掉焦点与悬停）、点了发 todoPick；宿主收到就开下拉", () => {
  assert.match(SRC, /todo: renderTodoChip\(todoSnap\),/);
  assert.match(SRC, /if \(m\.todo !== lastTodo\) \{ set\("todoChip", m\.todo \|\| ""\); lastTodo = m\.todo; \}/);
  assert.match(SRC, /if \(a === "todoPick"\) \{ vscode\.postMessage\(\{ action: "todoPick" \}\); return; \}/);
  assert.match(SRC, /if \(msg\.action === "todoPick"\) \{\n\s+await pickTodo\(\);/);
  assert.match(SRC, /view\.badge = n \? \{ value: n, tooltip: t\("todo\.badge", \{ n \}\) \} : undefined;/,
    "条数照旧写在面板标签的角标上，挪到看板视图上");
});

test("点小签：列出快照里的名单（搜索帧不换）、能按所在块与待定的事筛；选一行先关下拉再定位，看板没建好就排队、聚焦看板", async () => {
  ctl.reset();
  const perm = sess({ title: "等授权", state: "AWAIT_PERM", mtime: T0 + 7000 });
  const u = sess({ title: "未读的" });
  withUnread([u.session_id], () => ext.updateTodo(board([perm, u])));
  ext.updateTodo(board([sess({ state: "AWAIT_PERM" })], undefined, "x"));
  await ext.pickTodo();
  assert.equal(ctl.quickPicks.length, 1);
  const qp = ctl.quickPicks[0];
  assert.ok(qp.shown);
  assert.deepEqual(qp.items.map((i: { sid: string }) => i.sid), ids([perm, u]), "搜索帧不改名单");
  assert.match(qp.placeholder, /find it on the board/);
  assert.ok(qp.matchOnDescription && qp.matchOnDetail);
  qp.accept(0);
  assert.ok(qp.hidden && qp.disposed, "选完就关，不盖住要定位的那几行");
  await new Promise((r) => setImmediate(r));
  assert.ok(ctl.commands.some((c) => c.cmd === "cutletBro.view.focus"), "测试里没有 webview：排队并聚焦看板");
  assert.deepEqual(ctl.infos, []);
});

test("点小签：行尾按钮关下拉、打开会话（同点看板上那一行）；选的那个两帧之间已经不在名单里就说一句；点的时候名单空了也说一句、不开下拉", async () => {
  ctl.reset();
  const perm = sess({ title: "等授权", state: "AWAIT_PERM", mtime: T0 + 8000 });
  const stuck = sess({ title: "卡住", state: "STALLED" });
  ext.updateTodo(board([perm, stuck]));
  await ext.pickTodo();
  const qp = ctl.quickPicks[0];
  qp.trigger(1);
  assert.ok(qp.hidden);
  await new Promise((r) => setImmediate(r));
  assert.ok(ctl.opened.includes(`vscode://Anthropic.claude-code/open?session=${stuck.session_id}`), String(ctl.opened));
  await ext.pickTodo();
  ext.updateTodo(board([stuck]));   // 下拉开着时 perm 不用接手了
  ctl.quickPicks[1].accept(0);
  assert.deepEqual(ctl.infos, ["It no longer needs you"]);
  ext.updateTodo(board([sess()]));
  await ext.pickTodo();
  assert.equal(ctl.quickPicks.length, 2, "名单空了不开下拉");
  assert.equal(ctl.infos[1], "Nothing needs you right now");
});

// —— 退役 ——

test("退役：「待处理」按钮与筛选整套删干净（0.23.0），rowFilter 只剩边敲边筛", () => {
  for (const x of ["pendingBtn", 'action === "pending"', "attnMarks", "pendingRow", "pendingCount", "decideSids",
    "decideNow", "pendingOn", '"pend.', "pend-empty", "revealAfter"]) {
    assert.ok(!SRC.includes(x), `extension.ts 里还有 ${x}`);
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rf = require("../rowFilter");
  assert.deepEqual(Object.keys(rf).filter((k) => k !== "__esModule").sort(), ["filterMarks", "rowTextHit"]);
});

// —— 留下的三条（0.20.0）——

test("树头带块号：和它块里会话行的 data-lb 是同一个（悬停高亮的 tr[data-lb] 也选得到树头）", () => {
  const root = sess({ title: "根" });
  const kid = sess({ title: "派出的线", branch_of: root.session_id, state: "AWAIT_PERM" });
  const html = ext.renderTable(board([root, kid]));
  const i = html.indexOf('<tr class="lane-head"');
  assert.ok(i >= 0, "两个会话的树要画树头");
  const head = html.slice(i, html.indexOf(">", i) + 1);
  assert.ok(attr(head, "data-lb") !== undefined, "树头上要有 data-lb");
  assert.equal(attr(head, "data-lb"), attr(trOf(html, "派出的线"), "data-lb"));
  assert.equal(attr(head, "data-lb"), attr(trOf(html, "根"), "data-lb"));
  assert.doesNotMatch(attr(trOf(html, "派出的线"), "class"), /\battn\b/, "行上的 attn 随「待处理」退役");
});

test("前台会话：取 focused 的那一个；认不出前台（同名标签多个、焦点在别的组）时为空", () => {
  assert.equal(ext.focusedSession(new Map([["a", { label: "x", k: 1, visible: true, focused: false }],
    ["b", { label: "y", k: 1, visible: true, focused: true }]])), "b");
  assert.equal(ext.focusedSession(new Map([["a", { label: "x", k: 2 }]])), "");
  assert.equal(ext.focusedSession(new Map()), "");
});

test("自动定位的接线：搜索栏保留结果数与筛选读屏区；宿主切标签页后发 reveal；人在看板上动时不滚；设置项 autoReveal 默认开", () => {
  assert.match(SRC, /<span id="search-meta"><\/span>\n\s*<span id="filter-result" class="sr-only" role="status" aria-live="polite"><\/span>\n\s*<\/div>/,
    "0.66.0搜索结果数之后是筛选读屏区，旧「待处理」按钮没有恢复");
  assert.match(SRC, /postData\(\);\n(?:\s*\/\/[^\n]*\n)*\s*const focus = focusedSession\(b\);/, "reveal 发在新帧之后");
  assert.match(SRC, /m\.type === "reveal"\) \{\n\s+if \(!boardHover && !searchHasFocus && Date\.now\(\) - lastWheel > 2000\) revealRow\(m\.sid\);/,
    "人在看板上动的时候不滚");
  const pkg = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"));
  assert.equal(pkg.contributes.configuration.properties["cutletBro.autoReveal"].default, true);
});


test("派出者接手的行不进待接手；旧后端缺字段仍提醒", () => {
  const agent = sess({ state: "AWAIT_PERM", handler: "agent" });
  const legacy = sess({ state: "AWAIT_PERM" });
  assert.equal(ext.needRow(agent), false);
  assert.equal(ext.needRow(legacy), true);
  withUnread([agent.session_id], () => {
    assert.deepEqual(ids(ext.todoList(board([agent, legacy]))), [legacy.session_id]);
  });
});
