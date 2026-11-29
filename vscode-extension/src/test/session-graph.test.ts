// 会话图：摆位置与画边的纯函数（原样注入页面）、宿主算的整份数据、
// 编辑器标签页的开法与复用、看板树头的入口，以及命令的注册。

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";
import type { GNode, GTree } from "../sessionGraph";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sg = require(path.join(findExtensionRoot(), "out", "sessionGraph.js"));
const C = sg.G_DIMS;

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `gsid${n}`, title: `g${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
const closed = { bucket: "done", manual_done: false };
const node = (id: string, p = "", m = false, e = "relay"): GNode => ({ id, k: "s", p, e: p ? e : "", m, cls: "card", tip: "", html: "" });
const tree = (id: string, nodes: GNode[], open = true): GTree => ({ id, open, head: "", nodes });

test("摆位置：主线同一行往右，别的子节点各起一行往下、找第一行没被占的；子孙跟着各自的父", () => {
  const T = tree("a", [node("a"), node("c", "a", false, "branch"), node("b", "a", true), node("d", "a", false, "branch"),
    node("e", "b", true), node("f", "c", false, "branch")]);
  const L = sg.graphLayout([T], {}, C);
  const cell = (id: string) => [(L.pos[id].x - C.pad) / (C.cw + C.gx), (L.pos[id].y - L.heads.a - C.head) / (C.ch + C.gy)];
  assert.deepEqual(cell("a"), [0, 0]);
  assert.deepEqual(cell("b"), [1, 0], "主线在父节点右边同一行");
  assert.deepEqual(cell("e"), [2, 0]);
  assert.deepEqual(cell("c"), [1, 1], "第一条派出去的线在下一行");
  assert.deepEqual(cell("f"), [2, 2], "它派出的线再往下一行，在它右边");
  assert.deepEqual(cell("d"), [1, 3], "下一条线往下找没被占的格子");
  assert.equal(L.heads.a, C.pad);
  assert.equal(L.W, C.pad * 2 + 3 * (C.cw + C.gx) - C.gx, "宽度按列数，不留空白");
  assert.equal(L.H, C.pad + C.head + 4 * (C.ch + C.gy) - C.gy + C.tgap + C.pad);
});

test("摆位置：收起的树只占树头；全了结的树前面插一条「已了结的树」分隔", () => {
  const A = tree("a", [node("a"), node("a2", "a", true)]);
  const B = tree("b", [node("b"), node("b2", "b", true)], false);
  const L = sg.graphLayout([A, B], { a: true }, C);
  assert.equal(L.pos.a, undefined, "收起的树不摆节点");
  assert.equal(L.heads.b - L.heads.a, C.head + C.tgap + C.sect);
  assert.equal(L.sect, L.heads.a + C.head + C.tgap);
  assert.ok(L.pos.b2);
  assert.equal(sg.graphLayout([A], {}, C).sect, -1, "没有全了结的树就没有分隔");
});

test("画边：同一行是直线；换行时在两列之间的空当拐两个圆角", () => {
  const p = { x: 24, y: 56 }, same = { x: 284, y: 56 }, below = { x: 284, y: 118 };
  assert.equal(sg.graphEdge(p, same, C), "M236,80 H284");
  assert.equal(sg.graphEdge(p, below, C), "M236,80 H253 Q260,80 260,87 V135 Q260,142 267,142 H284");
});

test("数据：只画有边的树，单个会话和远端行不进；有没了结的在前、按最近动静排，全了结的排在后面", () => {
  const solo = sess({ title: "solo" });
  const r1 = sess({ title: "old-root", ...closed });
  const k1 = sess({ title: "old-kid", chain_parent: r1.session_id, chain_id: "X", chain_pos: 2, chain_len: 2, ...closed });
  const r2 = sess({ title: "orch" });
  const k2 = sess({ title: "line", branch_of: r2.session_id });
  const r3 = sess({ title: "recent" });
  const k3 = sess({ title: "next", chain_parent: r3.session_id, mtime: T0 + 999 });
  const remote = sess({ title: "far", __remote: { env: "e" }, branch_of: r2.session_id });
  const m = ext.graphModel([solo, r1, k1, r2, k2, r3, k3, remote]);
  assert.deepEqual(m.trees.map((t: GTree) => t.id), [r3.session_id, r2.session_id, r1.session_id]);
  assert.deepEqual(m.trees.map((t: GTree) => t.open), [true, true, false]);
  const orch = m.trees[1];
  assert.deepEqual(orch.nodes.map((x: GNode) => x.id).sort(), [k2.session_id, r2.session_id].sort(), "远端行不连边");
  assert.match(orch.head, /class="nm" title="orch">orch</);
  assert.match(orch.head, /2 sessions · <b>2 open<\/b>/);
});

test("数据：主线是接力下一棒里子树最近有动静的那一个；派出去的线不当主线", () => {
  const r = sess({ title: "r" });
  const a = sess({ title: "a", chain_parent: r.session_id, mtime: T0 + 5 });
  const b = sess({ title: "b", chain_parent: r.session_id, mtime: T0 + 2 });
  const b2 = sess({ title: "b2", chain_parent: b.session_id, mtime: T0 + 900 });
  const br = sess({ title: "br", branch_of: r.session_id, mtime: T0 + 2000 });
  const nodes: GNode[] = ext.graphModel([r, a, b, b2, br]).trees[0].nodes;
  const by = (s: { session_id: string }) => nodes.find((x) => x.id === s.session_id)!;
  assert.equal(by(b).m, true, "b 的子树（b2）比 a 新");
  assert.equal(by(a).m, false);
  assert.equal(by(br).m, false);
  assert.equal(by(br).e, "branch");
  assert.equal(by(b2).p, b.session_id);
});

test("卡片：圆点同看板（dotSpec 的类），按状态上色的类、了结压暗、回报信封、棒次；链上去掉老标题的「⇢N 」", () => {
  const r = sess({ title: "⇢3 root", chain_id: "C", chain_pos: 1, chain_len: 2, state: "AWAIT_PERM", ...closed });
  const k = sess({ title: "kid", chain_parent: r.session_id, chain_id: "C", chain_pos: 2, chain_len: 2, state: "RUN" });
  const line = sess({ title: "line", branch_of: k.session_id, report_state: "unread", report_path: "/h/report-x.md", awaiting_user: true });
  const nodes: GNode[] = ext.graphModel([r, k, line]).trees[0].nodes;
  const by = (s: { session_id: string }) => nodes.find((x) => x.id === s.session_id)!;
  assert.match(by(r).cls, /^card s s-AWAIT_PERM done$/);
  assert.match(by(r).html, /<span class="tt">root<\/span>/);
  assert.match(by(r).tip, /^⇢3 root\n/, "悬停提示是原名");
  assert.match(by(r).html, /<span class="pos">1\/2<\/span>/);
  assert.match(by(k).cls, /s-RUN/);
  assert.match(by(line).cls, / asking$/);
  assert.match(by(line).html, /class="rep unread" data-act="openReport"/);
  assert.match(by(line).html, /<span class="dot[^"]*"><\/span>/);
});

test("收起：沿用车道图的规则，开合是会话图自己的一份；「展开已了结的」打开全部，单独收回的照收", () => {
  const c = [sess({ title: "c0" })];
  for (let i = 1; i < 5; i++) c.push(sess({ title: `c${i}`, chain_parent: c[i - 1].session_id, ...(i < 4 ? closed : {}) }));
  const kinds = () => ext.graphModel(c).trees[0].nodes.map((x: GNode) => x.k);
  const run = `run:${c[1].session_id}`;
  assert.deepEqual(kinds().filter((k: string) => k !== "s"), ["run"]);
  ext.setLaneFold({ [run]: true });
  try { assert.ok(kinds().includes("run"), "看板那份开合不牵动会话图"); } finally { ext.setLaneFold({}); }
  ext.setGraphFold({ [run]: true, "evil": true, "proj:plan 1": true }, false);
  assert.ok(!kinds().includes("run"));
  assert.match(ext.graphModel(c).trees[0].nodes.find((x: GNode) => x.id === c[1].session_id).html,
    /<span class="fold" data-fold="run:[^"]+"[^>]*>fold 3<\/span>/);
  assert.deepEqual(ext.graphModel(c).fold, { [run]: true }, "只收 run / lines 的键");
  ext.setGraphFold({}, true);
  assert.ok(!kinds().includes("run"), "全部展开");
  ext.setGraphFold({ [run]: false }, true);
  assert.ok(kinds().includes("run"), "全部展开时单独收回的照收");
  ext.setGraphFold({}, false);
});

test("收起（0.16.0）：末棒也收进「N棒已了结」；树根不当整条线的线头，全了结的树照旧整棵画出来", () => {
  const c = [sess({ title: "t0", ...closed })];
  for (let i = 1; i < 5; i++) c.push(sess({ title: `t${i}`, chain_parent: c[i - 1].session_id, ...closed }));
  const nodes = ext.graphModel(c).trees[0].nodes;
  assert.deepEqual(nodes.map((x: GNode) => x.k), ["s", "run"], "树根露着，后面四棒连末棒收成一行");
  assert.match(nodes[1].html, /4 closed links/);
  assert.ok(!nodes.some((x: GNode) => x.id.startsWith("line:")), "会话图产不出整条线");
});

test("定位：要找的会话收在收起行里，就把那一行打开，开合随数据发回", () => {
  const c = [sess({ title: "f0" })];
  for (let i = 1; i < 5; i++) c.push(sess({ title: `f${i}`, chain_parent: c[i - 1].session_id, ...(i < 4 ? closed : {}) }));
  ext.setGraphFold({}, false);
  const m = ext.graphModel(c, c[2].session_id);
  assert.ok(m.trees[0].nodes.some((x: GNode) => x.id === c[2].session_id));
  assert.deepEqual(m.fold, { [`run:${c[1].session_id}`]: true });
  ext.setGraphFold({}, false);
});

test("标签页：只开一个；页面就绪后发数据并定位，再打开就复用、照样定位；点卡片走看板的深链那条路", async () => {
  const r = sess({ title: "tab-root" });
  const k = sess({ title: "tab-kid", branch_of: r.session_id });
  const far = sess({ title: "far", __remote: { env: "e" } });
  ext.setLastBoard({ usage: null, wsl: null, sessions: [r, k, far] });
  ctl.panels.length = 0;
  ext.showSessionGraph(k.session_id);
  assert.equal(ctl.panels.length, 1);
  const p = ctl.panels[0];
  assert.equal(p.viewType, "cutletBro.sessionGraph");
  assert.match(p.html, /<script nonce="[^"]+">/);
  assert.equal(p.posted.length, 0, "页面没就绪前不发");
  await p.receive({ type: "graphReady", fold: {}, all: false });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const first = p.posted[0] as any;
  assert.equal(first.type, "graph");
  assert.equal(first.focus, k.session_id);
  assert.equal(first.trees[0].id, r.session_id);
  ext.showSessionGraph(r.session_id);
  assert.equal(ctl.panels.length, 1, "复用同一个标签页");
  assert.equal(p.revealed, 1);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((p.posted[1] as any).focus, r.session_id);
  ext.showSessionGraph(far.session_id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((p.posted[2] as any).focus, undefined, "远端行不定位，照常打开");
  ctl.reset();
  await p.receive({ type: "graphOpen", sid: "not-here" });
  assert.equal(ctl.commands.length, 0);
  p.dispose();
  ext.showSessionGraph();
  assert.equal(ctl.panels.length, 2, "关掉之后再开是新的");
});

test("页面：两个纯函数原样注入，CSP 用 nonce；状态色与看板样式表里的 .s-* 同色", () => {
  const html: string = sg.graphHtml({ title: "t" }, "NONCE");
  assert.match(html, /script-src 'nonce-NONCE'/);
  assert.ok(html.includes(sg.graphLayout.toString()) && html.includes(sg.graphEdge.toString()));
  assert.doesNotMatch(sg.graphLayout.toString() + sg.graphEdge.toString(), /`/, "注入的函数里不能有反引号");
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const color = (re: RegExp, s: string) => (re.exec(s) || [])[1];
  for (const [board, graph] of [
    [/\.s-RUN\s+td\.state \{ color: ([^;]+);/, /\.card\.s-RUN \.l1 \{ color: ([^;]+);/],
    [/\.s-AWAIT_PERM td\.state \{ color: ([^;]+);/, /\.card\.s-AWAIT_PERM \.l1, \.card\.asking \.l1 \{ color: ([^;]+);/],
    [/\.s-INTERRUPTED td\.state \{ color: ([^;]+);/, /\.card\.s-INTERRUPTED \.l1 \{ color: ([^;]+);/],
    [/\.s-STALLED\s+td\.state \{ color: ([^;]+);/, /\.card\.s-THINKING_STALL \.l1, \.card\.s-STALLED \.l1 \{ color: ([^;]+);/],
  ] as Array<[RegExp, RegExp]>) {
    assert.ok(color(board, SRC), String(board));
    assert.equal(color(graph, html), color(board, SRC), String(graph));
  }
});

test("看板入口：树头与总台抬头末尾挂会话图图标，点它带着会话ID发给宿主；右键命令注册了、两份nls都有", () => {
  const r = sess({ title: "head-root" });
  const k = sess({ title: "head-kid", chain_parent: r.session_id });
  const html: string = ext.renderTable({ usage: null, wsl: null, sessions: [r, k] });
  assert.match(html, new RegExp(`<span class="lh-graph" data-act="graph" data-sid="${r.session_id}"`));
  const d = sess({ title: "orch", work_item: "编排会话" });
  const d2 = sess({ title: "desk2", chain_parent: d.session_id, work_item: "编排会话" });
  const work = { root: "/p", orch_chain: [d.session_id, d2.session_id],
    items: [{ id: "编排会话", title: "", members: [d.session_id, d2.session_id], current: d2.session_id, under_orch: false, takeovers: [] }] };
  const dh: string = ext.renderTable({ usage: null, wsl: null, sessions: [d, d2], work });
  // 0.53.0：总台在抬头里（renderTable 之后立刻读），不再是表里的一行
  const hdr = ext.renderedDesk();
  assert.doesNotMatch(dh, /lane-orchhdr/, "表里没有总台根行");
  assert.match(hdr, new RegExp(`data-act="graph" data-sid="${d2.session_id}"`), "编排会话定位到当前这一棒");
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(SRC, /if \(a === "graph"\) \{ vscode\.postMessage\(\{ action: "graph", sessionId: act\.getAttribute\("data-sid"\) \}\); return; \}/);
  const root = findExtensionRoot();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(pkg.contributes.commands.some((x: { command: string }) => x.command === "cutletBro.showSessionGraph"));
  const m = pkg.contributes.menus["webview/context"].find((x: { command: string }) => x.command === "cutletBro.showSessionGraph");
  assert.match(m.when, /webviewSection == 'session' && cutletLocal$/);
  assert.ok(fs.readFileSync(path.join(root, "out", "extension.js"), "utf8").includes('registerCommand("cutletBro.showSessionGraph"'));
  for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
    assert.ok(JSON.parse(fs.readFileSync(path.join(root, f), "utf8"))["cmd.showSessionGraph"], f);
  }
});
