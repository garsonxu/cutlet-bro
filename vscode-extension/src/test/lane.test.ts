// 车道图的宿主侧：图怎么建、车道怎么排、什么收起、编排会话与plan怎么成块、
// 行上交给 webview 画线的属性。取代 0.11.30 列表树的 fan.test.ts（对照见 PR 说明）。
//
// 口径同 chain.test.ts：只看结构（class / data-* / 出现次序），文案只核插值进去的标题。

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome, renderExpanded } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// 开场时刻按建的先后递增：后建的会话更新，车道里排在上面
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `lsid${n}`, title: `l${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work?: any) => ({ usage: null, wsl: null, sessions, work });
const closed = { bucket: "done", manual_done: false };
/** 会话行的标题文本在 HTML 里的位置（树头和段头里的「当前这一棒」也写着标题，按 title-txt 找才不会撞上）。
 *  找不到会话行时退回任意 `>文本<`（plan行的名字）。 */
const at = (html: string, title: string) => {
  const i = html.indexOf(`class="title-txt">${title}<`);
  return i >= 0 ? i : html.indexOf(`>${title}<`);
};
/** 会话行的 <tr …> 开头标签。 */
const trOf = (html: string, title: string) => {
  const i = at(html, title);
  assert.ok(i > 0, `表里没有 ${title}`);
  const s = html.lastIndexOf("<tr", i);
  return html.slice(s, html.indexOf(">", s) + 1);
};
const rowOf = (html: string, title: string) =>
  html.slice(html.lastIndexOf("<tr", at(html, title)), html.indexOf("</tr>", at(html, title)));
const attr = (tag: string, name: string) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag) || [])[1];
const order = (html: string, titles: string[]) => titles.map((x) => at(html, x));
const has = (html: string, title: string) => html.includes(`class="title-txt">${title}<`);
/** 一条接力链：每棒的 chain_parent 指上一棒。over[i] 覆盖第 i 棒。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function chain(titles: string[], over: Record<number, object> = {}, base: object = {}): any[] {
  const id = `C${n}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: any[] = [];
  titles.forEach((t, i) => {
    out.push(sess({ title: t, chain_id: id, chain_pos: i + 1, chain_len: titles.length,
                    chain_parent: i ? out[i - 1].session_id : undefined, ...base, ...over[i] }));
  });
  return out;
}

test("图：父 = 派出它的会话，否则上一棒；父不在本帧就当树根；远端行不进图；环断开", () => {
  const o = sess({ title: "o" });
  const r = sess({ title: "r", chain_parent: o.session_id });
  const b = sess({ title: "b", branch_of: o.session_id, chain_parent: o.session_id });
  const away = sess({ title: "away", chain_parent: "not-here" });
  const rem = sess({ title: "rem", __remote: true, branch_of: o.session_id });
  const G = ext.laneGraph([o, r, b, away, rem]);
  assert.equal(G.parent.get(r.session_id), o.session_id);
  assert.equal(G.edge.get(r.session_id), "relay");
  assert.equal(G.edge.get(b.session_id), "branch");
  assert.ok(!G.parent.has(away.session_id), "父不在本帧：树根");
  assert.ok(!G.by.has(rem.session_id), "远端行不进图");
  assert.deepEqual(G.kids.get(o.session_id).map((x: { title: string }) => x.title), ["r", "b"], "子节点按开场时刻");
  const x = sess({ title: "x" });
  const y = sess({ title: "y", chain_parent: x.session_id });
  x.chain_parent = y.session_id;
  const G2 = ext.laneGraph([x, y]);
  assert.equal([x, y].filter((s) => G2.parent.has(s.session_id)).length, 1, "环在一处断开");
});

test("车道：主线第0道、最新在上；一个会话派出的线共用一条总线，只有一个会话的线画在总线上；分叉的接力另占一道", () => {
  const o = sess({ title: "o" });
  const a = sess({ title: "a", branch_of: o.session_id });             // 一个会话的线：画在 o 的总线上
  const c1 = sess({ title: "c1", branch_of: o.session_id });           // 两个会话的线：另占一道
  const c2 = sess({ title: "c2", chain_parent: c1.session_id });
  const f = sess({ title: "f", chain_parent: o.session_id, mtime: T0 - 100 });   // 分叉：没动静的那支
  const r = sess({ title: "r", chain_parent: o.session_id });           // 主线：开场晚的那支
  const all = [o, a, c1, c2, f, r];
  const G = ext.laneGraph(all);
  const t = ext.laneTree(o, new Set(all.map((x) => x.session_id)), G);
  const lay = ext.laneLayout(t.list, [t.root]);
  const v = (title: string) => t.list.find((x: { s?: { title: string } }) => x.s?.title === title);
  assert.deepEqual(lay.rows.map((x: { s: { title: string } }) => x.s.title), ["r", "f", "c2", "c1", "a", "o"], "最新在上");
  assert.equal(v("o").lane, 0);
  assert.equal(v("r").lane, 0, "主线沿开场晚的接力走");
  assert.equal(v("o").bus, 1, "总线在主线右边一道");
  assert.ok(v("a").onBus && v("a").lane === 1, "一个会话的线画在总线上");
  assert.ok(v("c1").lane > 1 && v("c2").lane === v("c1").lane, "两个会话的线另占一道，接力在同一道上");
  assert.ok(v("f").lane > 0 && v("f").lane !== v("c1").lane, "分叉的接力另占一道");
  assert.equal(lay.maxLane, Math.max(...t.list.map((x: { lane: number }) => x.lane)));
});

test("主线不按最近动静选（0.16.0）：接力两支取开场晚的，早的那支后来有动静也不换；plan行不抢会话的主线", () => {
  // 看板每次刷新都重排：按最近动静选，两支轮流有动静时主线来回换，整块时宽时窄
  const o = sess({ title: "o" });
  const early = sess({ title: "early", chain_parent: o.session_id, mtime: T0 + 5000 });   // 开场早，刚写过盘
  const late = sess({ title: "late", chain_parent: o.session_id });
  const all = [o, early, late];
  const G = ext.laneGraph(all);
  const t = ext.laneTree(o, new Set(all.map((x) => x.session_id)), G);
  ext.laneLayout(t.list, [t.root]);
  const v = (title: string) => t.list.find((x: { s?: { title: string } }) => x.s?.title === title);
  assert.equal(v("late").lane, 0, "开场晚的那支在主线上");
  assert.ok(v("early").lane > 0, "开场早的那支刚有动静，也不抢主线");
  // 编排会话段里前任链头下面：接任的那一棒（接手）和归了plan的下一棒（plan行，接力）。plan行开场更晚、动静更新也不当主线
  const h = sess({ title: "h" });
  const nx = sess({ title: "nx" });
  const ms = [sess({ title: "pm" })];
  const pv = { id: "proj:plan 9", kind: "proj", members: ms, parent: null, edge: "", kids: [], key: T0 + 9000,
               latest: T0 + 9000, row: 0, lane: 0, onBus: false, chips: [] };
  const G2 = ext.laneGraph([h, nx]);
  const t2 = ext.laneTree(h, new Set([h.session_id, nx.session_id]), G2, {
    extra: new Map([[h.session_id, [nx]]]), over: new Map([[nx.session_id, "takeover"]]),
    projAt: new Map([[h.session_id, [{ v: pv, edge: "relay" }]]]) });
  ext.laneLayout(t2.list, [t2.root]);
  assert.equal(t2.list.find((x: { s?: { title: string } }) => x.s?.title === "nx").lane, 0, "接任的那一棒在主线上");
  assert.ok(pv.lane > 0, "plan行另占一道");
});

test("渲染：块里的行带块号、父节点、进来的边、车道号与块宽；树头写树根标题与当前这一棒；一个会话的树不画树头", () => {
  const o = sess({ title: "orch" });
  const a = sess({ title: "lineA", branch_of: o.session_id });
  const r = sess({ title: "next", chain_parent: o.session_id });
  const solo = sess({ title: "solo" });
  const html = ext.renderTable(board([a, solo, o, r]));
  const [ir, ia, io, is] = order(html, ["next", "lineA", "orch", "solo"]);
  assert.ok(is < ir && ir < ia && ia < io, "单独的会话收到段首（0.22.0）；树里最新在上");
  const ta = trOf(html, "lineA"), to = trOf(html, "orch"), tr = trOf(html, "next");
  assert.equal(attr(ta, "data-lb"), attr(to, "data-lb"));
  assert.equal(attr(ta, "data-lp"), o.session_id);
  assert.equal(attr(ta, "data-le"), "branch");
  assert.equal(attr(tr, "data-le"), "relay");
  assert.equal(attr(to, "data-lp"), undefined, "树根没有父");
  assert.equal(attr(to, "data-lbus"), "1", "派出过线的节点记着总线");
  assert.match(ta, /data-lonbus="1"/);
  assert.match(to, /style="--lane:0;--gut:1"/);
  // 树头：树根标题、当前这一棒（沿接力走到 next，点它打开）、几个没了结
  const head = html.slice(html.lastIndexOf('<tr class="lane-head"', ir), ir);
  assert.match(head, /<span class="lh-nm" title="orch">orch<\/span>/);
  assert.match(head, new RegExp(`data-act="openLink" data-link="[^"]*session=${r.session_id}"`));
  assert.match(head, /3 open/);
  assert.equal((html.match(/class="lane-head"/g) || []).length, 1, "solo 没有树头");
  assert.match(trOf(html, "solo"), /style="--lane:0;--gut:0"/);
  // 当前这一棒就是树根（派出者没往下接力）：树头不再把同一个标题写第二遍
  const o2 = sess({ title: "orch2" });
  const k2 = sess({ title: "kid2", branch_of: o2.session_id });
  const h2 = ext.renderTable(board([o2, k2]));
  const head2 = h2.slice(h2.indexOf('<tr class="lane-head"'), h2.indexOf("</tr>", h2.indexOf('<tr class="lane-head"')));
  assert.match(head2, /class="lh-nm" title="orch2">orch2</);
  assert.doesNotMatch(head2, /lh-now/);
});

test("收起：接力上连着三棒以上了结、中间没派出线也没分叉的收成一行；展开后挂「收起N」；要露的那一棒打断收起", () => {
  const c = chain(["c0", "c1", "c2", "c3", "c4"], { 1: closed, 2: closed, 3: closed });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  let html = renderExpanded(ext, board(c));
  for (const t of ["c1", "c2", "c3"]) assert.ok(!has(html, t), `${t} 收起了`);
  const pill = /<tr class="lane-pill" data-act="laneFold" data-key="run:([^"]+)" data-open="1"/.exec(html);
  assert.ok(pill && pill[1] === c[1].session_id, "收起行的键是这一串最早那棒");
  assert.match(html, /3 closed links · c1 → c3/);
  assert.equal(attr(trOf(html, "c4"), "data-lp"), `run:${c[1].session_id}`, "下一棒接在收起行上");
  assert.match(html, /<span class="ln ln-pill" title="[^"]+"><\/span>/, "收起行在车道上有节点，悬停节点也说它是什么（0.14.1）");
  html = renderExpanded(ext, board(c), { [`run:${c[1].session_id}`]: true });
  for (const t of ["c1", "c2", "c3"]) assert.ok(has(html, t), `${t} 展开了`);
  assert.match(rowOf(html, "c1"), new RegExp(`class="lane-chip" data-act="laneFold" data-key="run:${c[1].session_id}" data-open="0"[^>]*>fold 3<`));
  // 不够三棒不收；中间那棒有例外字形、在跑或本窗口开着时打断；回报没读不打断
  const short = chain(["s0", "s1", "s2", "s3"], { 1: closed, 2: closed });
  assert.doesNotMatch(renderExpanded(ext, board(short)), /lane-pill/);
  for (const brk of [{ state: "AWAIT_PERM" }, { state: "RUN", cli_status: "busy" }]) {
    const k = chain(["k0", "k1", "k2", "k3", "k4"], { 1: closed, 2: { ...closed, ...brk }, 3: closed });
    assert.doesNotMatch(renderExpanded(ext, board(k)), /lane-pill/, JSON.stringify(brk));
  }
  for (const report_state of ["unread", "changed"]) {
    const k = chain(["r0", "r1", "r2", "r3", "r4"], { 1: closed, 2: { ...closed, report_state }, 3: closed });
    assert.match(renderExpanded(ext, board(k)), /3 closed links/, "回报徽章不决定折叠");
  }
  const op = chain(["p0", "p1", "p2", "p3", "p4"], { 1: closed, 2: closed, 3: closed });
  ext.setTabBindings(new Map([[op[2].session_id, {} as never]]));
  try { assert.doesNotMatch(renderExpanded(ext, board(op)), /lane-pill/, "本窗口开着"); }
  finally { ext.setTabBindings(new Map()); }
});

test("收起：派出的线整条了结、合计两个会话以上收成一行；只一个会话不收；有没了结的线不收它；搜索态一律展开", () => {
  const o = sess({ title: "orch" });
  const d1 = sess({ title: "done1", branch_of: o.session_id, ...closed });
  const d2 = sess({ title: "done2", branch_of: o.session_id, ...closed });
  const open = sess({ title: "openLine", branch_of: o.session_id });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  let html = renderExpanded(ext, board([o, d1, d2, open]));
  assert.ok(!has(html, "done1") && !has(html, "done2"));
  assert.match(html, /data-key="lines:[^"]+" data-open="1"/);
  assert.match(html, /2 closed lines · 2 sessions/);
  assert.ok(has(html, "openLine"), "没了结的线永不收起");
  html = renderExpanded(ext, board([o, d1, d2, open]), { [`lines:${o.session_id}`]: true });
  assert.ok(has(html, "done1"));
  assert.match(rowOf(html, "orch"), new RegExp(`data-key="lines:${o.session_id}" data-open="0"[^>]*>fold 2<`));
  const o2 = sess({ title: "orch2" });
  const one = sess({ title: "onlyDone", branch_of: o2.session_id, ...closed });
  assert.ok(has(ext.renderTable(board([o2, one])), "onlyDone"), "只有一个会话：收起行不比它省地方");
  const o3 = sess({ title: "orch3" });
  const l1 = sess({ title: "leg1", branch_of: o3.session_id, chain_id: "L", chain_pos: 1, chain_len: 2, ...closed });
  const l2 = sess({ title: "leg2", chain_parent: l1.session_id, chain_id: "L", chain_pos: 2, chain_len: 2, ...closed });
  assert.match(renderExpanded(ext, board([o3, l1, l2])), /1 closed line · 2 sessions/, "一条线两棒：照收，英文用单数");
  ext.setSearchQuery("x");
  try {
    html = ext.renderTable(board([o, d1, d2, open]));
    assert.ok(has(html, "done1") && !/lane-pill/.test(html), "搜索态全部展开");
  } finally { ext.setSearchQuery(null); }
});

test("块头「收起已了结」（0.15.5）：块里有展开过的已了结才画，一次收回本块展开过的收起行；搜索帧不画", () => {
  const btn = (html: string) => /<span class="lh-foldall" data-act="laneFoldAll" data-keys="([^"]*)"/.exec(html);
  const keysOf = (m: RegExpExecArray) => JSON.parse(m[1].replace(/&quot;/g, '"'));
  const c = chain(["f0", "f1", "f2", "f3", "f4"], { 1: closed, 2: closed, 3: closed });
  const o = sess({ title: "fo" });
  const d1 = sess({ title: "fd1", branch_of: c[4].session_id, ...closed });
  const d2 = sess({ title: "fd2", branch_of: c[4].session_id, ...closed });
  const all = [...c, o, d1, d2];
  assert.equal(btn(ext.renderTable(board(all))), null, "都收着：不画");
  const run = `run:${c[1].session_id}`, lines = `lines:${c[4].session_id}`, rest = `rest:${c[0].session_id}`;
  ext.setLaneFold({ [rest]: true, [run]: true, [lines]: true });
  try {
    const html = ext.renderTable(board(all));
    const b = btn(html);
    assert.ok(b, "展开过：画");
    assert.deepEqual(keysOf(b!).sort(), [lines, rest, run].sort(), "三种收起行的键都在（0.30.0起多了「其余…已了结」）");
    const head = html.lastIndexOf('<tr class="lane-head"', at(html, "f4"));
    assert.ok(head >= 0 && b!.index > head && b!.index < at(html, "f4"), "画在这棵树的树头上");
    assert.ok(html.indexOf('class="lh-foldall"') < html.indexOf('class="lh-graph"', head), "在会话图图标前面");
    ext.setSearchQuery("f");
    try { assert.equal(btn(ext.renderTable(board(all))), null, "搜索帧一律展开，不画"); }
    finally { ext.setSearchQuery(null); }
  } finally { ext.setLaneFold({}); }
  // 总台里plan没有块头；展开历史的原rest键仍由总台抬头的一键收起处理（0.53.0：抬头不在表里，renderTable 之后立刻读）。
  const quiet = orchWorld({ P1: closed });
  ext.setLaneFold({ "rest:plan 284": true });
  try {
    const html = ext.renderTable(board(quiet.all, quiet.work));
    const b = btn(ext.renderedDesk());
    assert.ok(b);
    assert.deepEqual(keysOf(b!), ["rest:plan 284"]);
    assert.doesNotMatch(html, /lane-proj/);
  } finally { ext.setLaneFold({}); }
});

test("末棒也收（0.16.0）：接力连着了结一直走到末棒，末棒一起收进「N棒已了结」；末棒没孩子不抛错；老 run: 键照用", () => {
  const c = chain(["m0", "m1", "m2", "m3", "m4"], { 1: closed, 2: closed, 3: closed, 4: closed });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  let html = renderExpanded(ext, board(c));
  for (const t of ["m1", "m2", "m3", "m4"]) assert.ok(!has(html, t), `${t} 收起了`);
  assert.match(html, /4 closed links · m1 → m4/);
  assert.ok(has(html, "m0"), "树根没了结：整条线不收，树根露着");
  html = renderExpanded(ext, board(c), { [`run:${c[1].session_id}`]: true });
  assert.match(rowOf(html, "m1"), />fold 4</, "键还是这一串最早那棒");
});

/** ：A1 派出 B、接力到 A2；C1 接手 A2、接力到 C2。两条线各自成一条（不跨接手边）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lineWorld(over: Record<string, object> = {}): { s: Record<string, any>; work: any; all: any[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, work_item: "plan 300", ...closed, ...o, ...over[k] }); };
  mk("A1", {});
  mk("B", { branch_of: s.A1.session_id });
  mk("A2", { chain_parent: s.A1.session_id });
  mk("C1", {});
  mk("C2", { chain_parent: s.C1.session_id });
  const id = (k: string) => s[k].session_id;
  const work = { root: "/p", orch_chain: [], items: [{ id: "plan 300", title: "300 · 收起规则", members: Object.values(s).map((x) => x.session_id),
    current: id("C2"), under_orch: false, takeovers: [[id("A2"), id("C1")]] }] };
  return { s, work, all: Object.values(s) };
}

test("整条线（0.16.0）：线头连同接力、派出的都了结、至少两个会话收成一行；接手出去的线挂在后面画接手；不跨接手边", () => {
  const { s, work, all } = lineWorld();
  let html = ext.renderTable(board(all, work));
  for (const k of ["A1", "A2", "B", "C1", "C2"]) assert.ok(!has(html, k), `${k} 收起了`);
  assert.match(html, new RegExp(`<tr class="lane-pill(?: lane-end)?" data-act="laneFold" data-key="line:${s.A1.session_id}" data-open="1"`), "键是线头");
  assert.ok(html.indexOf(`line:${s.C1.session_id}"`) < html.indexOf(`line:${s.A1.session_id}"`), "接手出去的线更新，排在上面");
  assert.match(html, /whole line closed · 3 sessions · A1 → A2/, "首棒 → 主线末棒，派出的 B 算在会话数里");
  const l2 = new RegExp(`<tr class="lane-pill"[^>]*data-key="line:${s.C1.session_id}"[^>]*>`).exec(html);
  assert.ok(l2, "接手出去的另成一条线");
  assert.equal(attr(l2![0], "data-lp"), `line:${s.A1.session_id}`, "挂在前一条线的收起行后面");
  assert.equal(attr(l2![0], "data-le"), "takeover");
  assert.match(html, /whole line closed · 2 sessions · C1 → C2/);
  assert.match(html, /<tr class="lane-head"/, "plan块照画树头");
  // 接手出去的线上有没了结的：只有那条不收，前一条照收；接手进来的那一棒画接手边（0.27.x之前悬停还写真实的上一棒，0.28.0起只写标题）
  const half = lineWorld({ C2: { bucket: "ready" } });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  html = renderExpanded(ext, board(half.all, half.work));
  assert.ok(has(html, "C1") && has(html, "C2"));
  assert.ok(!has(html, "A1") && /3 sessions · A1 → A2/.test(html), "不跨接手边：前一条线照收");
  assert.equal(attr(trOf(html, "C1"), "data-lp"), `line:${half.s.A1.session_id}`);
  assert.equal(attr(trOf(html, "C1"), "data-le"), "takeover");
  assert.match(html, /<td class="title" title="C1">/);
  // 派出去的 B 没了结：整条线不收
  const brk = lineWorld({ B: { bucket: "ready" } });
  html = renderExpanded(ext, board(brk.all, brk.work));
  assert.ok(has(html, "A1") && has(html, "B") && has(html, "A2"));
  // 展开后线头挂「收起N」，一键收起收得到
  ext.setLaneFold({ [`line:${s.A1.session_id}`]: true });
  try {
    html = ext.renderTable(board(all, work));
    assert.ok(has(html, "A1") && has(html, "B") && has(html, "A2"));
    assert.match(rowOf(html, "A1"), new RegExp(`class="lane-chip" data-act="laneFold" data-key="line:${s.A1.session_id}" data-open="0"[^>]*>fold 3<`));
    assert.match(html, new RegExp(`data-act="laneFoldAll" data-keys="[^"]*line:${s.A1.session_id}`));
  } finally { ext.setLaneFold({}); }
});

test("整条线（0.16.0）：单独成块的会话树整棵收成一行时照画树头；只一个会话不收；搜索帧一律展开", () => {
  const g0 = sess({ title: "g0", ...closed });
  const g1 = sess({ title: "g1", chain_parent: g0.session_id, ...closed });
  let html = ext.renderTable(board([g0, g1]));
  assert.ok(!has(html, "g0") && !has(html, "g1"));
  assert.match(html, /whole line closed · 2 sessions · g0 → g1/);
  const head = html.lastIndexOf('<tr class="lane-head"', html.indexOf("lane-pill"));
  assert.ok(head >= 0, "收成一行也有树头");
  assert.match(html.slice(head, html.indexOf("</tr>", head)), /class="lh-graph"/, "会话图图标留在树头上");
  const lone = sess({ title: "lone", ...closed });
  assert.ok(has(ext.renderTable(board([lone])), "lone"), "一个会话：收起行不比它省地方");
  const o = sess({ title: "o1", ...closed });
  const b = sess({ title: "o1b", branch_of: o.session_id, ...closed });
  assert.match(ext.renderTable(board([o, b])), /whole line closed · 2 sessions · o1</, "只有派出的线、没有接力：首棒末棒同一个，只写一个");
  ext.setSearchQuery("g");
  try { assert.ok(has(ext.renderTable(board([g0, g1])), "g0"), "搜索帧展开"); } finally { ext.setSearchQuery(null); }
});

test("总台根不重复各任链，孤儿线仍用原关闭规则收起", () => {
  const { s, work, all } = formerWorld();
  for (const k of ["FB", "N", "NR", "NX", "O"]) Object.assign(s[k], closed);
  const o2 = sess({ title: "O2", branch_of: s.O.session_id, work_item: "编排会话", ...closed });
  work.items[0].members.push(o2.session_id);
  const html = ext.renderTable(board([...all, o2], work));
  for (const k of ["F", "FR1", "N", "NR"]) assert.ok(!has(html, k));
  assert.ok(!has(html, "O") && !has(html, "O2"));
  assert.match(html, /class="lane-pill/);
  assert.equal((html.match(/lane-orchhdr/g) || []).length, 0, "表里没有总台根行（0.53.0）");
  const desk = ext.renderedDesk();
  assert.equal((desk.match(/class="dh-nm"/g) || []).length, 1, "抬头只有一份");
  assert.match(desk, new RegExp(`session=${s.NR.session_id}`), "当前这一棒在抬头里");
});

test("总台plan块：父线全了结也不会把活跃plan成员藏掉，成员挂在plan块下（0.52.0，plan 401）", () => {
  const w = orchWorld();
  const o = sess({ title: "OR", work_item: "编排会话", ...closed });
  const o2 = sess({ title: "OR2", branch_of: o.session_id, work_item: "编排会话", ...closed });
  w.s.P1.branch_of = undefined; w.s.P1.chain_parent = o2.session_id;
  w.work.items[0].members.push(o.session_id, o2.session_id);
  const html = ext.renderTable(board([...w.all, o, o2], w.work));
  for (const k of ["P1", "P3"]) {
    assert.ok(has(html, k));
    assert.equal(attr(trOf(html, k), "data-lp"), "orch:plan:plan 284");
  }
  assert.doesNotMatch(html, /lane-proj/, "plan块的头是 orch-plan，不是旧的 lane-proj 方块");
});

test("块头上方的分界（0.18.1）：块头紧跟块外会话时顶边画细线、不加空白，上一行是块尾或分组头时不画；块头与会话行是兄弟行", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /#board tr:not\(\.lane-end\):not\(\.group-header\) \+ tr\.lane-head::after \{[^}]*height: 1px;/);
  // 0.17.1的20px空白撤掉了：块头上内边距只剩通用的8px
  assert.doesNotMatch(src, /\+ tr\.lane-head td \{ padding-top/);
  // 选择器靠相邻兄弟：块外会话行后面紧跟的就是块头那一行，中间没有别的包装。
  // 用户组与未分组里单独的会话收在段首、最后一行带 lane-end（0.22.0），块头前面紧跟不带 lane-end 的会话行
  // 只剩久未动、已了结这两条折叠带（照取数顺序排）；这里用久未动：停着、超过 14 天没新消息
  const idle = { live: false, mtime: Date.now() / 1000 - 20 * 86400 };
  const o = sess({ title: "go", ...idle });
  const r = sess({ title: "gr", chain_parent: o.session_id, ...idle });
  const solo = sess({ title: "gsolo", ...idle });
  const rowsOf = (h: string) => [...h.matchAll(/<tr class="([^"]*)"/g)].map((m) => m[1]);
  let rows = rowsOf(ext.renderTable(board([solo, o, r])));
  let i = rows.findIndex((c) => /\blane-head\b/.test(c));
  assert.ok(i > 0 && /\bs-row\b/.test(rows[i - 1]) && !/\blane-end\b/.test(rows[i - 1]), `块头前一行是块外会话：${rows[i - 1]}`);
  // 段首那一条后面紧跟块头：前一行带 lane-end，块头顶边不再画第二条线
  const [o2, r2, solo2] = [o, r, solo].map((x) => ({ ...x, live: true, mtime: Date.now() / 1000 }));
  rows = rowsOf(ext.renderTable(board([solo2, o2, r2])));
  i = rows.findIndex((c) => /\blane-head\b/.test(c));
  assert.ok(i > 0 && /\blane-end\b/.test(rows[i - 1]), `块头前一行是单独的会话那一条的最后一行：${rows[i - 1]}`);
});

test("块尾分界（0.16.0）：plan块与有树头的会话树最后一行带 lane-end；单个会话、编排会话段不带；搜索帧照加", () => {
  const endRows = (html: string) => [...html.matchAll(/<tr class="([^"]*\blane-end\b[^"]*)"[^>]*>[\s\S]*?<\/tr>/g)].map((m) => m[0]);
  const isEnd = (html: string, title: string) => /\blane-end\b/.test(attr(trOf(html, title), "class") || "");
  const { work, all } = orchWorld();
  const o = sess({ title: "eo" });
  const r = sess({ title: "er", chain_parent: o.session_id });
  const solo = sess({ title: "esolo" });
  let html = ext.renderTable(board([...all, o, r, solo], work));
  assert.ok(isEnd(html, "U1"), "plan块的最后一行（最早那个）");
  assert.ok(!isEnd(html, "U2"));
  assert.ok(isEnd(html, "eo") && !isEnd(html, "er"), "会话树的最后一行是树根");
  // 单独的会话（0.22.0）收在段首、新开的在上，最后一行带 lane-end 与后面的块隔开
  assert.ok(!isEnd(html, "esolo") && isEnd(html, "other"), "单独的会话那一条：最后一行（开始最早的）带");
  for (const k of ["X", "Y", "P1", "P2", "P3"]) assert.ok(!isEnd(html, k), `${k} 在编排会话段：不带`);
  assert.equal(endRows(html).length, 3);
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /#board tr\.lane-end::after \{[^}]*var\(--vscode-tree-indentGuidesStroke/, "细线同缩进参考线的颜色");
  // 整棵收成一行的树：那一行就是最后一行
  const g0 = sess({ title: "eg0", ...closed });
  const g1 = sess({ title: "eg1", chain_parent: g0.session_id, ...closed });
  assert.match(ext.renderTable(board([g0, g1])), /<tr class="lane-pill lane-end" data-act="laneFold" data-key="line:/);
  ext.setSearchQuery("e");
  try {
    html = ext.renderTable(board([o, r, solo]));
    assert.ok(isEnd(html, "eo"), "搜索帧照加");
    assert.ok(!isEnd(html, "esolo"), "搜索帧不收单独的会话，单个会话照旧不带");
  } finally { ext.setSearchQuery(null); }
});

test("setLaneFold 只收认得的键与布尔值", () => {
  ext.setLaneFold({ "run:a": true, "proj:plan 284": false, "lines:b": "yes", "evil": true });
  const c = chain(["a0", "a1", "a2", "a3", "a4"], { 1: closed, 2: closed, 3: closed });
  assert.match(ext.renderTable(board(c)), /lane-pill/, "别的键不影响");
  ext.setLaneFold(null);
  ext.setLaneFold({});
});

/** 编排会话场景：D 认领为编排会话、接力到 D2；D2 派 X（编排会话）与 Y；D 派 P1 做 ，
 * P1 接力到 P2，P3 是你直接开的、接手 P2；U1、U2 是 （不在编排会话下面），U2 接手 U1。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function orchWorld(over: Record<string, object> = {}): { s: Record<string, any>; work: any; all: any[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, ...o, ...over[k] }); };
  mk("D", { work_item: "编排会话" });
  mk("P1", { branch_of: s.D.session_id, work_item: "plan 284" });
  mk("P2", { chain_parent: s.P1.session_id, work_item: "plan 284", ...closed });
  mk("D2", { chain_parent: s.D.session_id, work_item: "编排会话", also_on: "plan 288" });
  mk("X", { branch_of: s.D2.session_id, work_item: "编排会话" });
  mk("Y", { branch_of: s.D2.session_id, work_item: "plan 290" });
  mk("P3", { work_item: "plan 284" });
  mk("U1", { work_item: "plan 286", ...closed, manual_done: true, state: "DONE" });
  mk("U2", { work_item: "plan 286" });
  mk("other", {});
  const id = (k: string) => s[k].session_id;
  const work = {
    root: "/p", orch_chain: [id("D"), id("D2")],
    items: [
      { id: "编排会话", title: "", members: ["D", "D2", "X"].map(id), current: id("D2"), under_orch: false, takeovers: [] },
      { id: "plan 284", title: "284 · 会话图：主会话当派出者", members: ["P1", "P2", "P3"].map(id), current: id("P3"),
        under_orch: true, takeovers: [[id("P2"), id("P3")]] },
      { id: "plan 290", title: "290 · 社区内容整理", members: [id("Y")], current: id("D2"), under_orch: true, takeovers: [] },
      { id: "plan 286", title: "286 · 画图能力合并", members: ["U1", "U2"].map(id), current: id("U2"),
        under_orch: false, takeovers: [[id("U1"), id("U2")]] },
    ],
    // 巡检摘要（0.15.0）：段头的计数读它。这里照后端会算出来的写：X、 三条，都没了结
    orch_digest: { lines: [], counts: { lines: 3, open: 3, decide: 0 } },
  };
  return { s, work, all: Object.values(s) };
}

test("编排会话：钉在最上面、段头不折叠，编排会话的树和挂在它下面的plan从各段里抽出来", () => {
  const { s, work, all } = orchWorld({ X: { group: "我的组" }, other: { group: "我的组" } });
  const html = ext.renderTable(board(all, work));
  const desk = ext.renderedDesk();
  assert.doesNotMatch(html, /lane-orchhdr/, "总台不再是表里的一行（0.53.0）");
  const hdr = html.indexOf('data-gid="__orch"');
  assert.ok(desk && hdr >= 0 && hdr < html.indexOf('data-gid="g:'), "编排会话在你的组前面，总台在抬头里");
  assert.doesNotMatch(desk, /toggleOgrp|toggleGroup/, "抬头点了什么都不做（不折叠）");
  const tail = html.indexOf('data-gid="g:');
  for (const k of ["X", "Y", "P1", "P2", "P3"]) {
    const i = at(html, k);
    assert.ok(i > hdr && i < tail, `${k} 在编排会话里`);
    assert.equal(attr(trOf(html, k), "data-gid"), "__orch");
  }
  assert.ok(at(html, "other") > tail, "同组的 other 留在你的组里");
  assert.match(html.slice(tail), /<span class="grp-count">1<\/span>/, "X 被抽进编排会话，你的组只剩一行");
  // 抬头：当前这一棒是 D2，几条线
  assert.match(desk, new RegExp(`session=${s.D2.session_id}`));
  assert.match(desk, /3 lines · 3 open/);
});

test("总台plan块：头行是plan节点（编号与名称），成员挂它、行上不再重复编号签，树外plan仍有块头", () => {
  const { work, all } = orchWorld();
  const html = ext.renderTable(board(all, work));
  assert.doesNotMatch(html, /lane-proj|lane-band/);
  assert.match(html, /<tr [^>]*data-lk="proj"[^>]*class="lane-head orch-grp orch-plan"[^>]*data-ogplan="plan 284"/);
  for (const k of ["P1", "P2", "P3"]) {
    assert.equal(attr(trOf(html, k), "data-lp"), "orch:plan:plan 284");
    assert.equal(attr(trOf(html, k), "data-le"), "membership");
    assert.doesNotMatch(rowOf(html, k), /class="lane-label plan-tag"/, "在自己的plan块里不再写编号签，头行已经写了");
  }
  const positions = order(html, ["P3", "P2", "P1"]);
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2]);
  assert.match(html, /<span class="lh-nm" title="286 · 画图能力合并">/);
  ext.setLaneFold({ "proj:plan 284": false });
  try { assert.ok(has(ext.renderTable(board(all, work)), "P3"), "旧plan块键不再藏活跃线"); }
  finally { ext.setLaneFold({}); }
});

test("总台中已了结父线与活跃plan互不遮蔽，属于边不再指向派出者", () => {
  const w = orchWorld();
  const z1 = sess({ title: "Z1", branch_of: w.s.D.session_id, work_item: "编排会话", ...closed });
  const z2 = sess({ title: "Z2", branch_of: w.s.D.session_id, work_item: "编排会话", ...closed });
  w.s.P1.branch_of = undefined; w.s.P1.chain_parent = z1.session_id;
  w.work.items[0].members.push(z1.session_id, z2.session_id);
  const html = ext.renderTable(board([...w.all, z1, z2], w.work));
  assert.ok(has(html, "P1") && has(html, "P3"));
  assert.equal(attr(trOf(html, "P1"), "data-lp"), "orch:plan:plan 284");
  assert.match(rowOf(html, "P1"), /Relay from: Z1/);
  assert.doesNotMatch(html, /lane-proj/);
});

test("总台plan成员挂plan块，根的兼做信息仍在原数据，树外标记不变", () => {
  const { s, work, all } = orchWorld();
  const html = ext.renderTable(board(all, work));
  assert.ok(!has(html, "D") && !has(html, "D2"));
  assert.equal(s.D2.also_on, "plan 288");
  assert.equal(attr(trOf(html, "Y"), "data-lp"), "orch:plan:plan 290");
  assert.equal(attr(trOf(html, "P1"), "data-lp"), "orch:plan:plan 284");
  assert.doesNotMatch(rowOf(html, "X"), /class="wk orch"/);
  assert.match(ext.renderTable(board([sess({ title: "lone", work_item: "plan 284" })], work)), /class="wk"/);
});

test("plan块：不在编排会话下面、两个会话以上的plan单独成块，树头写plan名与当前这一棒；成员跟着跨段收拢", () => {
  const { s, work, all } = orchWorld();
  const html = ext.renderTable(board(all, work));
  const head = /<tr class="lane-head"[^>]*>[\s\S]*?<\/tr>/.exec(html.slice(html.indexOf('data-gid="__ungrouped"')));
  assert.ok(head, "未分组里有plan块的树头");
  assert.match(head![0], /<span class="lh-nm" title="286 · 画图能力合并">286 · 画图能力合并<\/span>/);
  assert.match(head![0], new RegExp(`session=${s.U2.session_id}`));
  assert.ok(!html.includes('data-gid="__done"'), "了结的 U1 跟着 U2 收拢进未分组，已了结段就空了");
  assert.equal(attr(trOf(html, "U2"), "data-le"), "takeover");
  assert.equal(attr(trOf(html, "U1"), "data-lb"), attr(trOf(html, "U2"), "data-lb"));
  assert.doesNotMatch(rowOf(html, "U2"), /class="wk/, "块就是那个plan");
});

test("没有工作数据目录（work 为空）或编排会话不在本帧：照旧按边成树，没有编排会话那一段", () => {
  const { all, work } = orchWorld();
  assert.doesNotMatch(ext.renderTable(board(all)), /lane-orchhdr|lane-proj/);
  const gone = { ...work, orch_chain: ["not-here"] };
  const html = ext.renderTable(board(all, gone));
  assert.doesNotMatch(html, /lane-orchhdr/);
  assert.match(html, /286 · 画图能力合并/, "plan块照样成块");
  assert.match(html, /284 · 会话图/, "编排会话不在时，编排会话下面的plan也单独成块");
});

test("回报徽章：四种状态与兜底，未回报不可点；接力下去共用一份回报的只挂在线头那一棒", () => {
  const o = sess({ title: "orch" });
  const mk = (title: string, over: object) => sess({ title, branch_of: o.session_id, ...over });
  const none = mk("rNone", { report_state: "none" });
  const unread = mk("rUnread", { report_state: "unread", report_path: "/s/report-a.md", report_status: "完成" });
  const read = mk("rRead", { report_state: "read", report_path: "/s/report-b.md" });
  const changed = mk("rChanged", { report_state: "changed", report_path: "/s/report-c.md" });
  const fb = mk("rFallback", { report_state: "unread", report_path: "/s/report-d.md", report_status: "未完成（兜底）" });
  const next = sess({ title: "rNext", chain_parent: unread.session_id, report_state: "unread", report_path: "/s/report-a.md" });
  const html = ext.renderTable(board([o, none, unread, read, changed, fb, next]));
  assert.match(rowOf(html, "rNone"), /<span class="rep none" title="[^"]*"><i class="codicon codicon-mail"><\/i><\/span>/);
  assert.match(rowOf(html, "rUnread"), /<span class="rep unread" data-act="openReport"/);
  assert.match(rowOf(html, "rRead"), /<span class="rep read" data-act="openReport"[^>]*><i class="codicon codicon-mail-read">/);
  assert.match(rowOf(html, "rChanged"), /<span class="rep changed" data-act="openReport"/);
  assert.match(rowOf(html, "rFallback"), /<span class="rep unread fallback"/);
  assert.doesNotMatch(rowOf(html, "rNext"), /class="rep/, "同一份回报只挂一次");
  assert.doesNotMatch(rowOf(html, "orch"), /class="rep/);
});

test("标题悬停只写标题（0.28.0）：第几棒、派出它的会话、接在谁后面都不写了，浮框不再盖住下面的行", () => {
  // 派它的在别的组、kid 是另一个plan块的线头（0.18.0 起同一棵树整棵进组，跨段只剩plan块这一种）
  const o = sess({ title: "orch", group: "别处" });
  const b = sess({ title: "kid", branch_of: o.session_id });
  const b2 = sess({ title: "kid2", chain_parent: b.session_id });
  const c = chain(["x1", "x2"]);
  const pw = { root: "/p", orch_chain: [], items: [{ id: "plan 7", title: "7 · 线", members: [b.session_id, b2.session_id],
    current: b2.session_id, under_orch: false, takeovers: [] }] };
  const html = ext.renderTable(board([o, b, b2, ...c], pw));
  assert.notEqual(attr(trOf(html, "orch"), "data-lb"), attr(trOf(html, "kid"), "data-lb"), "派它的不在这一块");
  assert.match(html, /<td class="title" title="kid">/);
  assert.match(html, /<td class="title" title="x2">/);
  const { work, all } = orchWorld();
  assert.match(ext.renderTable(board(all, work)), /<td class="title" title="P3">/);
});

test("远端行：带了 branch_of 也不连边，圆点在第0道、没有车道属性", () => {
  const o = sess({ title: "R1" });
  const r = sess({ title: "remoteKid", branch_of: o.session_id, __remote: true, __envId: "e1" });
  const html = ext.renderTable(board([o, r]));
  assert.doesNotMatch(trOf(html, "remoteKid"), /data-lv=/);
  assert.match(trOf(html, "remoteKid"), /style="--lane:0;--gut:0"/);
  const blocks = ext.fanBlocks([sess({ session_id: "R1x" }), sess({ branch_of: "R1x", __remote: true })]);
  assert.equal(blocks.size, 0);
});

test("环：时间戳缺失时理论上可能，断开后每个会话照样输出一次", () => {
  const a = sess({ title: "cycA" });
  const b = sess({ title: "cycB", branch_of: a.session_id });
  a.branch_of = b.session_id;
  const html = ext.renderTable(board([a, b]));
  assert.equal(html.split('class="title-txt">cycA<').length - 1, 1);
  assert.equal(html.split('class="title-txt">cycB<').length - 1, 1);
});

test("表后面跟着一张空的 SVG：webview 量好位置往里画线", () => {
  assert.match(ext.renderTable(board([sess()])), /<\/table><svg class="lane-ov" aria-hidden="true"><\/svg>$/);
});

test("编排会话段头：计数读巡检摘要；「待你决定N条」只在N>0时画、点开走 orchDecide；没有摘要就不写计数", () => {
  const { work, all } = orchWorld();
  const head = (w: object) => {
    ext.renderTable(board(all, w));
    return ext.renderedDesk();
  };
  const h = head({ ...work, orch_digest: { lines: [], counts: { lines: 5, open: 2, decide: 2 } } });
  assert.match(h, /<span class="lh-meta">5 lines · 2 open<\/span>/, "数是后端给的，不是 TS 自己数的 3");
  assert.match(h, /<span class="lane-decide" data-act="orchDecide" title="[^"]+">2 to decide<\/span>/);
  assert.ok(h.indexOf("lane-decide") < h.indexOf("lh-graph"), "拍板签在会话图图标前面");
  assert.doesNotMatch(head(work), /lane-decide/, "0 不画");
  const { orch_digest: _d, ...old } = work;
  assert.doesNotMatch(head(old), /lh-meta/, "老后端没有摘要：不写计数");
});

test("编排会话段头的等待开关（0.17.0）：三种样子与点了发什么；没有 patrol（旧脚本）或现任是远端行不画", () => {
  const { work, all } = orchWorld();
  const head = (patrol?: object) => {
    ext.renderTable(board(all, { ...work, orch_digest: { lines: [], counts: { lines: 3, open: 3, decide: 1 }, patrol } }));
    return ext.renderedDesk();
  };
  const cur = all.find((x: { session_id: string }) => x.session_id === work.orch_chain[work.orch_chain.length - 1]);
  const off = head({ waiting: false, on: true, last_check: 0 });
  assert.match(off, /<span class="lane-patrol off" data-act="openLink" data-link="([^"]+)" title="[^"]+"><i class="codicon codicon-debug-disconnect"><\/i><\/span>/);
  const link = /lane-patrol off" data-act="openLink" data-link="([^"]+)"/.exec(off)![1].replace(/&amp;/g, "&");
  assert.equal(link, `vscode://Anthropic.claude-code/open?session=${cur.session_id}&prompt=%2Forchestrate`, "打开现任这一棒，把 /orchestrate 填进输入框");
  assert.ok(off.indexOf("lane-decide") < off.indexOf("lane-patrol") && off.indexOf("lane-patrol") < off.indexOf("lh-graph"),
    "在拍板签之后、会话图图标之前");
  const on = head({ waiting: true, on: true, last_check: Date.now() / 1000 - 120 });
  assert.match(on, /<span class="lane-patrol" data-act="orchSwitch" data-to="off" title="waiting · last checked 2m ago[^"]*"><i class="codicon codicon-debug-pause">/);
  const paused = head({ waiting: true, on: false, last_check: Date.now() / 1000 });
  assert.match(paused, /<span class="lane-patrol" data-act="orchSwitch" data-to="on" title="paused[^"]*"><i class="codicon codicon-debug-start">/);
  assert.doesNotMatch(head(undefined), /lane-patrol/, "旧脚本没有 patrol：不画");
  assert.equal(ext.orchPatrolBtn({ waiting: false, on: true, last_check: 0 }, { ...cur, __remote: true }), "", "远端行不画");
});

test("等待开关点了：认不出的值不调脚本（写开关走脚本 --orch-switch，见 test_orch_wait.py）", async () => {
  const f = path.join(process.env.HOME!, ".cache", "claude-auto-handoff", "orch-switch.json");
  for (const to of ["rm -rf", undefined, true]) await ext.handleMessage({ action: "orchSwitch", to });
  assert.ok(!fs.existsSync(f));
});

test("待你决定的选项：只取等拍板的线，标题 — 回报里阻塞的第一句；标题空了用线头ID前8位", () => {
  const ln = (o: object) => ({ kind: "line", head: "h", last: "l", title: "", work: "编排会话", report: "/p/handoffs/report-a.md",
    report_status: "", blocker: "", state: "decide", ...o });
  const picks = ext.decisionPicks({ counts: { lines: 3, open: 3, decide: 2 }, lines: [
    ln({ title: "社区贡献盘点", blocker: "等张三定署名。" }), ln({ state: "done", title: "不列" }),
    ln({ head: "abcdef0123456789", report: "/p/handoffs/report-b.md" })] });
  assert.deepEqual(picks.map((p: { label: string; detail?: string; report: string }) => [p.label, p.detail, p.report]), [
    ["社区贡献盘点", "等张三定署名。", "/p/handoffs/report-a.md"], ["abcdef01", undefined, "/p/handoffs/report-b.md"]]);
  assert.deepEqual(ext.decisionPicks(undefined), []);
});

test("待你决定的选项（0.19.0）：游离会话里判成等拍板的排在线后面，带会话ID、详情写待定的事；未完成的不列", () => {
  const st = (o: object) => ({ sid: "s0000000-1", title: "", verdict: "等拍板", reason: "r", pending: "", judged_at: 1, tab: false, work: "", ...o });
  const picks = ext.decisionPicks({ counts: { lines: 0, open: 0, decide: 1, strays: 2 }, lines: [],
    strays: [st({ title: "改写历史", pending: "强推还是新开分支？建议新开" }), st({ sid: "u1234567-x", verdict: "未完成" })] });
  assert.deepEqual(picks.map((p: { label: string; detail?: string; report: string; sid?: string }) => [p.label, p.detail, p.report, p.sid]),
    [["改写历史", "强推还是新开分支？建议新开", "", "s0000000-1"]]);
});

test("判定那一行（0.28.0，原在标题悬停）：只写覆盖到现在的那次；做完了的不写；有待定写待定，没有写判定与理由", () => {
  const s = sess({ mtime: 1000, verdict: "等拍板", verdict_reason: "问答答完了", verdict_upto: 1000, verdict_pending: "x" });
  // 测试跑在英文界面（_stub 的 vscode.env.language），判定值本身是后端给的中文闭集，原样显示
  assert.equal(ext.verdictNote(s), "pending: x");
  assert.equal(ext.verdictNote({ ...s, verdict: "未完成", verdict_pending: "" }), "judged: 未完成 · 问答答完了");
  assert.equal(ext.verdictNote({ ...s, verdict: "未完成", verdict_pending: "", verdict_reason: "" }), "judged: 未完成");
  assert.equal(ext.verdictNote({ ...s, verdict: "完成" }), "", "做完了的已经进了已了结");
  assert.equal(ext.verdictNote({ ...s, verdict_upto: 900 }), "", "判定之后又说过话：不写");
  assert.equal(ext.verdictNote({ ...s, verdict: "" }), "");
  assert.equal(ext.verdictNote({ ...s, __remote: true }), "");
  assert.doesNotMatch(ext.renderTable(board([s])), /pending: x/, "看板的标题悬停里不再写");
});

/** 换过编排会话：F 前任（在任时接力到 FR1、派出 FB），之后 N 设为编排会话（接力到 NR、派出 NX）；卸任后 FR1 又接力到 FR2、
 * 派出 FL，这两个不归编排会话。O 归编排会话，派它的 P 在 里（两个会话，单独成块）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formerWorld(): { s: Record<string, any>; work: any; all: any[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, ...o }); };
  mk("F", { work_item: "编排会话", ...closed });
  mk("FR1", { chain_parent: s.F.session_id, work_item: "编排会话", ...closed });
  mk("FB", { branch_of: s.FR1.session_id, work_item: "编排会话" });
  mk("P", { work_item: "plan 284" });
  mk("P2", { chain_parent: s.P.session_id, work_item: "plan 284" });
  mk("N", { work_item: "编排会话" });
  mk("FL", { branch_of: s.FR1.session_id, work_item: "" });
  mk("FR2", { chain_parent: s.FR1.session_id, work_item: "" });
  mk("O", { branch_of: s.P.session_id, work_item: "编排会话" });
  mk("NR", { chain_parent: s.N.session_id, work_item: "编排会话" });
  mk("NX", { branch_of: s.NR.session_id, work_item: "编排会话" });
  const id = (k: string) => s[k].session_id;
  const work = {
    root: "/p", orch_chain: [id("N"), id("NR")], orch_former: [{ chain: [id("F"), id("FR1")], until: s.N.first_user_ts }],
    items: [
      { id: "编排会话", title: "", members: ["F", "FR1", "FB", "N", "O", "NR", "NX"].map(id), current: id("NR"), under_orch: false,
        takeovers: [[id("FR1"), id("N")]] },
      { id: "plan 284", title: "284 · 会话图", members: ["P", "P2"].map(id), current: id("P2"), under_orch: false, takeovers: [] },
    ],
    orch_digest: { lines: [], counts: { lines: 3, open: 3, decide: 0 } },
  };
  return { s, work, all: Object.values(s) };
}

test("换任后归属仍按原任期；总台抬头只出现一次、表里无根行，前任派线与孤儿线挂主干", () => {
  const { s, work, all } = formerWorld();
  const html = ext.renderTable(board(all, work));
  for (const k of ["FB", "NX", "O"]) {
    assert.equal(attr(trOf(html, k), "data-gid"), "__orch");
    assert.equal(attr(trOf(html, k), "data-lp"), "orch:group:__direct");
  }
  for (const k of ["F", "FR1", "N", "NR"]) assert.ok(!has(html, k));
  for (const k of ["FL", "FR2", "P", "P2"]) assert.notEqual(attr(trOf(html, k), "data-gid"), "__orch");
  assert.match(ext.renderedDesk(), new RegExp(`session=${s.NR.session_id}`), "当前这一棒在抬头里（0.53.0）");
  const D = ext.laneOrch(work, ext.laneGraph(all));
  assert.deepEqual(D.roots.map((x: any) => x.title), ["F", "N", "O"]);
  assert.equal(D.over.get(s.N.session_id), "takeover", "归属/会话图的接手资料仍保留");
});

test("前任末棒后来归进了编排会话下面的plan（卸任的一种）：接手边改从前任链上还在编排会话树里的最后一棒画起", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, ...o }); };
  mk("F", { work_item: "编排会话", ...closed });
  mk("FR1", { chain_parent: s.F.session_id, work_item: "plan 289" });
  mk("FX", { branch_of: s.FR1.session_id, work_item: "plan 289" });
  mk("N", { work_item: "编排会话" });
  mk("NX", { branch_of: s.N.session_id, work_item: "编排会话" });
  const id = (k: string) => s[k].session_id;
  const work = {
    root: "/p", orch_chain: [id("N")], orch_former: [{ chain: [id("F"), id("FR1")], until: s.N.first_user_ts }],
    items: [
      { id: "编排会话", title: "", members: ["F", "N", "NX"].map(id), current: id("N"), under_orch: false,
        takeovers: [[id("FR1"), id("N")]] },
      { id: "plan 289", title: "289 · 合规框架", members: ["FR1", "FX"].map(id), current: id("FX"), under_orch: true, takeovers: [] },
    ],
    orch_digest: { lines: [], counts: { lines: 2, open: 2, decide: 0 } },
  };
  const all = Object.values(s);
  const html = ext.renderTable(board(all, work));
  const D = ext.laneOrch(work, ext.laneGraph(all));
  assert.equal(D.over.get(id("N")), "takeover");
  assert.ok(!has(html, "F") && !has(html, "N"));
  for (const k of ["FR1", "FX", "NX"]) {
    assert.equal(attr(trOf(html, k), "data-gid"), "__orch");
    assert.equal(attr(trOf(html, k), "data-lp"), k === "NX" ? "orch:group:__direct" : "orch:plan:plan 289");
  }
  assert.equal((html.match(/lane-orchhdr/g) || []).length, 0, "表里没有总台根行（0.53.0）");
  assert.equal((ext.renderedDesk().match(/class="dh-nm"/g) || []).length, 1, "抬头只有一份");
});

test("同链换任：现任链头本来就是前任末棒的接力，照旧画接力、不另起树；没有前任时与以前一样", () => {
  const c = chain(["S0", "S1", "S2", "S3"], {}, { work_item: "编排会话" });
  const id = (i: number) => c[i].session_id;
  const work = { root: "/p", orch_chain: [id(2), id(3)], orch_former: [{ chain: [id(0), id(1)], until: c[2].first_user_ts + 0.5 }],
    items: [{ id: "编排会话", title: "", members: c.map((x) => x.session_id), current: id(3), under_orch: false, takeovers: [] }] };
  const html = ext.renderTable(board(c, work));
  for (const k of ["S0", "S1", "S2", "S3"]) assert.ok(!has(html, k));
  const desk = ext.renderedDesk();
  assert.match(desk, new RegExp(`session=${id(3)}`), "现任这一棒在抬头里");
  assert.equal((desk.match(/class="dh-nm"/g) || []).length, 1, "抬头只有一份");
  assert.equal((html.match(/data-lk="root"/g) || []).length, 0, "表里没有根行（0.53.0）");
  const { work: w0, all } = orchWorld();
  const D = ext.laneOrch(w0, ext.laneGraph(all));
  assert.deepEqual(D.roots.map((x: { title: string }) => x.title), ["D"]);
  assert.equal(D.over.size, 0);
});

test("悬停一行不点亮上下游（0.28.0）：页面脚本里没有 mouseover 驱动的车道高亮", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.doesNotMatch(src, /applyLaneHl|clearLaneHl|tr\.lane-hl|"lane-hl"|ldim/, "0.15.4到0.27.x的悬停蓝底又回来了");
});

// ── 0.30.0：块里只露要露的会话，其余已了结的会话与已了结的plan收成一行「其余…已了结」 ──

const restRow = (html: string, key = "rest:[^\"]+") =>
  // `<tr` 后面可以先有 data-ogm、data-lb 这些属性（0.52.0：总台树里的行带段键与树坐标）
  new RegExp(`<tr(?: [^>]*?)? class="lane-pill[^"]*" data-act="laneFold" data-key="(${key})" data-open="1"[^>]*>`).exec(html);

test("其余已了结（0.30.0）：深处一个要露的，到它这一路的已了结会话收进一行；那一行当树根、排在块底，要露的点线挂在它下面", () => {
  const c = chain(["r0", "r1", "r2", "r3", "r4", "r5"], { 0: closed, 1: closed, 2: closed, 3: closed, 4: closed });
  const html = ext.renderTable(board(c));
  for (const t of ["r0", "r1", "r2", "r3", "r4"]) assert.ok(!has(html, t), `${t} 收起了`);
  const p = restRow(html);
  assert.ok(p, "有「其余」那一行");
  assert.equal(p![1], `rest:${c[0].session_id}`, "键是树根");
  assert.equal(attr(p![0], "data-lp"), undefined, "树根不露：那一行就是树根");
  assert.match(html, /5 more closed sessions/);
  assert.doesNotMatch(html, /data-key="(run|lines|line):/, "旧的三种收起行不出现");
  const r5 = trOf(html, "r5");
  assert.equal(attr(r5, "data-lp"), p![1]);
  assert.equal(attr(r5, "data-lvia"), "1", "中间隔着收起的会话：点线");
  assert.ok(at(html, "r5") < html.indexOf(p![0]), "那一行开场最早，排在块底");
});

test("其余已了结（0.30.0）：树根要露时那一行挂在树根下面；要露的后代挂最近的要露祖先，挨着的不画点线", () => {
  const c = chain(["q0", "q1", "q2", "q3", "q4"], { 1: closed, 2: closed });
  const html = ext.renderTable(board(c));
  const p = restRow(html);
  assert.ok(p);
  assert.equal(attr(p![0], "data-lp"), c[0].session_id);
  assert.match(html, /2 more closed sessions/);
  assert.equal(attr(trOf(html, "q3"), "data-lp"), c[0].session_id, "q1、q2 收起：q3 挂到 q0");
  assert.equal(attr(trOf(html, "q3"), "data-le"), "relay");
  assert.equal(attr(trOf(html, "q3"), "data-lvia"), "1");
  assert.equal(attr(trOf(html, "q4"), "data-lp"), c[3].session_id);
  assert.equal(attr(trOf(html, "q4"), "data-lvia"), undefined, "挨着的不画点线");
});

test("其余已了结（0.30.0）：要藏的不到两个不收；一个都不露的照旧整条线收成一行；搜索帧全展开；点开回到旧画法、第一个会话行挂「收起N」", () => {
  let html = ext.renderTable(board(chain(["u0", "u1", "u2"], { 1: closed })));
  assert.ok(!restRow(html) && has(html, "u1"), "只藏一个：收起行不比它省地方");
  html = ext.renderTable(board(chain(["v0", "v1"], { 0: closed, 1: closed })));
  assert.ok(!restRow(html) && /whole line closed · 2 sessions/.test(html), "没有要露的：照旧整条线已了结");
  const c = chain(["w0", "w1", "w2", "w3"], { 0: closed, 1: closed, 2: closed });
  ext.setSearchQuery("w");
  try { html = ext.renderTable(board(c)); } finally { ext.setSearchQuery(null); }
  assert.ok(!restRow(html) && has(html, "w0") && has(html, "w2"), "搜索帧展开");
  const key = `rest:${c[0].session_id}`;
  ext.setLaneFold({ [key]: true });
  try { html = ext.renderTable(board(c)); } finally { ext.setLaneFold({}); }
  assert.ok(!restRow(html) && has(html, "w0") && has(html, "w1") && has(html, "w2"), "rest: 键存得住，点开就是旧画法");
  assert.match(rowOf(html, "w0"), new RegExp(`class="lane-chip" data-act="laneFold" data-key="${key}" data-open="0"[^>]*>fold 3<`));
  assert.match(html, new RegExp(`data-act="laneFoldAll" data-keys="[^"]*${key}`), "块头「收起已了结」收得回去");
});

test("其余已了结（0.30.0）：单独成块的plan几棵树共用一行；树根都了结时块的根只有那一行，各棵树里要露的挂在它下面", () => {
  const a0 = sess({ title: "a0", work_item: "plan 400", ...closed });
  const a1 = sess({ title: "a1", work_item: "plan 400", chain_parent: a0.session_id, ...closed });
  const a2 = sess({ title: "a2", work_item: "plan 400", chain_parent: a1.session_id });
  const b0 = sess({ title: "b0", work_item: "plan 400", ...closed });
  const b1 = sess({ title: "b1", work_item: "plan 400", chain_parent: b0.session_id });
  const all = [a0, a1, a2, b0, b1];
  const work = { root: "/p", orch_chain: [], items: [{ id: "plan 400", title: "400 · 试", members: all.map((x) => x.session_id),
    current: b1.session_id, under_orch: false, takeovers: [] }] };
  let html = ext.renderTable(board(all, work));
  assert.equal([...html.matchAll(/data-key="rest:plan 400" data-open="1"/g)].length, 1, "几棵树共用一行");
  const p = restRow(html, "rest:plan 400");
  assert.equal(attr(p![0], "data-lp"), undefined);
  assert.match(html, /3 more closed sessions/);
  for (const k of ["a0", "a1", "b0"]) assert.ok(!has(html, k), `${k} 收起了`);
  for (const k of ["a2", "b1"]) {
    assert.equal(attr(trOf(html, k), "data-lp"), "rest:plan 400", `${k} 挂在那一行下面`);
    assert.equal(attr(trOf(html, k), "data-lb"), attr(p![0], "data-lb"), "同一块");
  }
  ext.setLaneFold({ "rest:plan 400": true });
  try { html = ext.renderTable(board(all, work)); } finally { ext.setLaneFold({}); }
  for (const k of ["a0", "a1", "a2", "b0", "b1"]) assert.ok(has(html, k), `点开：${k} 回来`);
  assert.match(html, /data-key="rest:plan 400" data-open="0"[^>]*>fold 3</, "第一个会话行挂「收起3」");
});

test("总台plan历史仍按原rest键折叠；可见成员与历史行均属于plan块", () => {
  const { work, all } = orchWorld({ P1: closed });
  const html = ext.renderTable(board(all, work));
  const p = restRow(html, "rest:plan 284");
  assert.ok(p);
  assert.equal(attr(p![0], "data-le"), "membership");
  assert.equal(attr(p![0], "data-lp"), "orch:plan:plan 284");
  assert.equal(attr(trOf(html, "P3"), "data-lp"), "orch:plan:plan 284");
  assert.ok(!has(html, "P1") && !has(html, "P2"));
  ext.setLaneFold({ "rest:plan 284": true });
  try {
    const open = renderExpanded(ext, board(all, work), { "rest:plan 284": true, [`line:${all.find((m) => m.title === "P1").session_id}`]: true });
    for (const k of ["P1", "P2", "P3"]) assert.ok(has(open, k));
    assert.match(open, /data-key="rest:plan 284" data-open="0"/);
  } finally { ext.setLaneFold({}); }
});

test("总台多个plan分别保留原线折叠键；整个已了结的plan并成节点下一行（键 rest:plans:<段>），点开后各plan的线摊在节点下", () => {
  const w = orchWorld({ X: closed, P1: closed, P3: closed });
  const z = sess({ title: "Z", branch_of: w.s.D.session_id, work_item: "plan 291", ...closed });
  const z2 = sess({ title: "Z2", chain_parent: z.session_id, work_item: "plan 291", ...closed });
  w.work.items.push({ id: "plan 291", title: "291 · 试", members: [z.session_id, z2.session_id], current: z2.session_id, under_orch: true, takeovers: [] });
  const all = [...w.all, z, z2];
  let html = ext.renderTable(board(all, w.work));
  assert.ok(!has(html, "Z") && !has(html, "Z2"));
  // 整个已了结的plan并成一行（0.51.1），点开后才看得到各自的整线收起行
  assert.match(html, /data-key="rest:plans:__direct"/);
  assert.doesNotMatch(html, new RegExp(`data-key="line:${z.session_id}"`));
  ext.setLaneFold({ "rest:plans:__direct": true });
  try { html = ext.renderTable(board(all, w.work)); } finally { ext.setLaneFold({}); }
  assert.match(html, new RegExp(`data-key="line:${z.session_id}"`));
  ext.setLaneFold({ "rest:plans:__direct": true, [`line:${z.session_id}`]: true });
  try { html = ext.renderTable(board(all, w.work)); } finally { ext.setLaneFold({}); }
  for (const k of ["Z", "Z2"]) {
    assert.ok(has(html, k));
    assert.match(rowOf(html, k), /class="lane-label plan-tag"[^>]+>291</);
    assert.equal(attr(trOf(html, k), "data-lp"), "orch:group:__direct");
  }
  assert.doesNotMatch(html, /lane-proj/);
});
