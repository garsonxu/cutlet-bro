// 跨plan派出的分支挂到父会话下面：自己的plan本帧只有它一个、是plan块成员派出的会话，画进那个块、
// 挂在派它的会话下面，行上照挂自己的plan号。原来它进「单独的会话」或「已了结」，和派它的会话隔着几屏
// 。
// 口径同 lane.test.ts：只看结构（data-lb / data-lp / data-gid / data-solo / 出现次序），文案只核插值进去的数。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, renderExpanded } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// 开场时刻按建的先后递增
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `asid${n}`, title: `a${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", group_id: "", virtual_group: "",
    ...over,
  };
}
const closed = { bucket: "done", manual_done: true, live: false };
const grp = (name: string) => ({ group: name, group_id: `id-${name}` });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work?: any) => ({ usage: null, wsl: null, sessions, work });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const plan = (id: string, members: any[], over: object = {}) => ({
  id, title: `${id.replace("plan ", "")} · 试验`, members: members.map((x) => x.session_id),
  current: members[members.length - 1].session_id, under_orch: false, takeovers: [], ...over,
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const work = (items: any[], over: object = {}) => ({ root: "/p", orch_chain: [], items, ...over });

const at = (html: string, title: string) => html.indexOf(`class="title-txt">${title}<`);
const trOf = (html: string, title: string) => {
  const i = at(html, title);
  assert.ok(i > 0, `表里没有 ${title}`);
  const s = html.lastIndexOf("<tr", i);
  return html.slice(s, html.indexOf(">", s) + 1);
};
const rowOf = (html: string, title: string) =>
  html.slice(html.lastIndexOf("<tr", at(html, title)), html.indexOf("</tr>", at(html, title)));
const attr = (tag: string, name: string) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag) || [])[1];
const sectionOf = (html: string, title: string) => {
  const h = html.lastIndexOf('<tr class="group-header', at(html, title));
  return h < 0 ? "" : attr(html.slice(h, html.indexOf(">", h) + 1), "data-gid");
};
const count = (html: string, title: string) => html.split(`class="title-txt">${title}<`).length - 1;

/** 段里的plan 7：a1 → a2 接力，a2 派出 b（plan 8，本帧只有它）。`bo` / `ao` 改 b、a2 的字段。 */
function sectionWorld(bo: object = {}, ao: object = {}) {
  const a1 = sess({ title: "a1", work_item: "plan 7" });
  const a2 = sess({ title: "a2", work_item: "plan 7", chain_parent: a1.session_id, ...ao });
  const b = sess({ title: "b", work_item: "plan 8", branch_of: a2.session_id, ...bo });
  const w = work([plan("plan 7", [a1, a2]), plan("plan 8", [b])]);
  return { a1, a2, b, w, all: [a1, a2, b] };
}

/** 编排会话O派出plan 7的线头 a1（plan 7 挂在编排会话下面），a1 → a2 接力，a2 派出 b（plan 8，本帧只有它）。 */
function orchWorld(bo: object = {}) {
  const O = sess({ title: "O", work_item: "编排会话" });
  const a1 = sess({ title: "a1", work_item: "plan 7", branch_of: O.session_id, ...closed });
  const a2 = sess({ title: "a2", work_item: "plan 7", chain_parent: a1.session_id, ...closed });
  const b = sess({ title: "b", work_item: "plan 8", branch_of: a2.session_id, state: "RUN", bucket: "busy", ...bo });
  const w = work([plan("编排会话", [O]), plan("plan 7", [a1, a2], { under_orch: true }), plan("plan 8", [b])],
    { orch_chain: [O.session_id], orch_digest: { lines: [], counts: { lines: 1, open: 1, decide: 0 } } });
  return { O, a1, a2, b, w, all: [O, a1, a2, b] };
}

test("段里的plan块：派出去做另一个plan的b挂在a2下面、同一块，不进「单独的会话」，行上照挂自己的plan号", () => {
  const { a2, w, all } = sectionWorld();
  const html = ext.renderTable(board(all, w));
  const b = trOf(html, "b");
  assert.equal(attr(b, "data-lb"), attr(trOf(html, "a2"), "data-lb"), "和a2同一块");
  assert.equal(attr(b, "data-lp"), a2.session_id, "挂在a2下面");
  assert.equal(attr(b, "data-le"), "branch");
  assert.equal(attr(b, "data-solo"), undefined);
  assert.doesNotMatch(html, /class="solo-head"/, "段里没有别的单独会话，这一条不长出来");
  assert.equal((html.match(/class="lane-head"/g) || []).length, 1, "只有plan 7一块");
  assert.ok(html.indexOf('class="lane-head"') < at(html, "b"));
  assert.match(rowOf(html, "b"), /class="wk"[^>]*>.*?8<\/span>/, "行上的plan号是它自己的8");
  assert.doesNotMatch(rowOf(html, "a2"), /class="wk"/, "与块相同的归属照旧不挂");
});

test("b已了结、a2还在跑：b跟着块留在活跃段，「已了结」里没有它", () => {
  const { w, all } = sectionWorld(closed);
  const html = ext.renderTable(board(all, w));
  assert.equal(count(html, "b"), 1);
  assert.equal(attr(trOf(html, "b"), "data-lb"), attr(trOf(html, "a2"), "data-lb"));
});

test("传递与接回：b派出的c（plan 9，本帧只有它）也挂进来；plan 7的a3从b接力时画在b后面", () => {
  const { a1, a2, b, w, all } = sectionWorld();
  const c = sess({ title: "c", work_item: "plan 9", branch_of: b.session_id });
  const a3 = sess({ title: "a3", work_item: "plan 7", chain_parent: b.session_id });
  w.items = [plan("plan 7", [a1, a2, a3]), plan("plan 8", [b]), plan("plan 9", [c])];
  const html = ext.renderTable(board([...all, c, a3], w));
  const blk = attr(trOf(html, "a2"), "data-lb");
  for (const k of ["b", "c", "a3"]) assert.equal(attr(trOf(html, k), "data-lb"), blk, `${k} 在plan 7块里`);
  assert.equal(attr(trOf(html, "c"), "data-lp"), b.session_id);
  assert.equal(attr(trOf(html, "a3"), "data-lp"), b.session_id);
  assert.equal(attr(trOf(html, "a3"), "data-le"), "relay");
});

test("不挂：只靠接力接在a2后面、归属为空、自己的plan本帧有两个会话的，照旧画法", () => {
  const relay = sectionWorld({ branch_of: undefined, chain_parent: undefined });
  relay.b.chain_parent = relay.a2.session_id;
  let html = ext.renderTable(board(relay.all, relay.w));
  assert.equal(attr(trOf(html, "b"), "data-solo"), "solo:__flat", "接力进别的plan的不挂");
  const bare = sectionWorld({ work_item: "" });
  html = ext.renderTable(board(bare.all, bare.w));
  assert.equal(attr(trOf(html, "b"), "data-solo"), "solo:__flat", "你解除过归属的不挂");
  const two = sectionWorld();
  const b2 = sess({ title: "b2", work_item: "plan 8", chain_parent: two.b.session_id });
  two.w.items[1] = plan("plan 8", [two.b, b2]);
  html = ext.renderTable(board([...two.all, b2], two.w));
  assert.notEqual(attr(trOf(html, "b"), "data-lb"), attr(trOf(html, "a2"), "data-lb"), "plan 8自成一块");
  assert.equal((html.match(/class="lane-head"/g) || []).length, 2);
});

test("块头的当前这一棒：plan的current不在本帧、挂进来的b开场最晚时，取plan自己的成员", () => {
  const { w, all } = sectionWorld();
  w.items[0].current = "gone";
  const html = ext.renderTable(board(all, w));
  const head = html.slice(html.indexOf('class="lane-head"'), html.indexOf("</tr>", html.indexOf('class="lane-head"')));
  assert.match(head, /class="lh-now"[\s\S]*>a2<\/span>/);
});

test("总台中的跨plan挂靠：成员仍只显示一次，属于边挂总台直管、标题保留派出关系", () => {
  const { a2, b, w, all } = orchWorld();
  // a1、a2都了结：0.30.0起收进「其余…已了结」、b改挂那一行；这里核点开之后
  const html = renderExpanded(ext, board(all, w));
  const tb = trOf(html, "b");
  assert.equal(attr(tb, "data-gid"), "__orch");
  assert.match(tb, /data-tree="desk"/);
  assert.equal(attr(tb, "data-lp"), "orch:group:__direct", "没有事务组：挂在总台直管下面（0.52.0，plan 401）");
  assert.equal(count(html, "b"), 1);
  assert.doesNotMatch(html, /lane-proj/);
  assert.match(html, /class="lane-label plan-tag" title="[^"]*">8</);
  assert.match(rowOf(html, "b"), /Sent by: a2/);
  const D = ext.laneOrch(w, ext.laneGraph(all));
  assert.equal(D.attached.get(b.session_id)?.id, "plan 7");
  assert.equal(ext.laneUnits(w, ext.laneGraph(all), D).has(b.session_id), false, "编排会话里挂了的不再进段里的块");
});

test("父在总台树本身：仍归总台，不算plan挂靠，按属于边挂总台直管", () => {
  const { O, w, all } = orchWorld();
  const x = sess({ title: "x", work_item: "plan 9", branch_of: O.session_id });
  w.items.push(plan("plan 9", [x]));
  const html = ext.renderTable(board([...all, x], w));
  assert.equal(attr(trOf(html, "x"), "data-gid"), "__orch");
  assert.equal(attr(trOf(html, "x"), "data-lp"), "orch:group:__direct", "父是总台根的会话挂在总台直管下（0.52.0，plan 401）");
  assert.equal(ext.laneOrch(w, ext.laneGraph([...all, x])).attached.has(x.session_id), false);
});

test("分组：归组b或a1都写整块加b；a1归组时b跟着块进组、计数含b", () => {
  const { a1, b, w, all } = sectionWorld();
  w.items[0].members.push("far-away");
  const want = [...all.map((x) => x.session_id), "far-away"].sort();
  assert.deepEqual(ext.groupTargets([b.session_id], board(all, w)).ids.sort(), want);
  assert.deepEqual(ext.groupTargets([a1.session_id], board(all, w)).ids.sort(), want);
  Object.assign(a1, grp("G1"));
  const html = ext.renderTable(board(all, w));
  assert.equal(sectionOf(html, "b"), "g:G1");
  assert.equal(ext.groupCounts(board(all, w)).get("id-G1"), 3);
});

test("分组反向：挂进来的会话不决定整块去哪，它自己存的组拖不走宿主plan，也不把全员无头的宿主拖出「无头」", () => {
  const one = sectionWorld(grp("X"));
  const z = sess({ title: "z", ...grp("X") });   // 组X里另有一个会话，组头才画得出来
  let html = ext.renderTable(board([...one.all, z], one.w));
  assert.equal(sectionOf(html, "z"), "g:X");
  assert.equal(sectionOf(html, "a1"), "__ungrouped");
  assert.equal(sectionOf(html, "b"), "__ungrouped", "b跟着块，不留在组X");
  const hl = sectionWorld({}, { virtual_group: "headless" });
  hl.a1.virtual_group = "headless";
  html = ext.renderTable(board(hl.all, hl.w));
  assert.equal(sectionOf(html, "a1"), "__vg:headless");
  assert.equal(sectionOf(html, "b"), "__vg:headless");
});

test("待接手：挂进编排会话plan的b，定位带宿主plan的收起键、所在块写宿主plan；段里挂进来的也写宿主；没有新字段的快照照旧", () => {
  const o = orchWorld({ state: "AWAIT_PERM", bucket: "ready" });
  const snap = ext.todoSnapOf(board(o.all, o.w));
  assert.deepEqual(ext.locateMsg(o.b.session_id, snap, null), { type: "locate", sid: o.b.session_id, proj: "proj:plan 7" });
  assert.equal(snap.where.get(o.b.session_id), "7 · 试验");
  const s = sectionWorld({ state: "AWAIT_PERM" });
  assert.equal(ext.todoSnapOf(board(s.all, s.w)).where.get(s.b.session_id), "7 · 试验");
  const bare = { list: [o.b], work: o.w, where: new Map() };
  assert.deepEqual(ext.locateMsg(o.b.session_id, bare, null), { type: "locate", sid: o.b.session_id }, "按它自己的plan 8，不挂编排会话");
});
