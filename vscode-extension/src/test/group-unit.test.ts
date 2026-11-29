// 分组装整块：分组的单位是列表上画出来的那一块（单独成块的plan、或一棵会话树），
// 整块进一个组，归组时整块一起写。原来逐个会话按自己存的组分段，一次归组就能把一块拆到两段（实测：
// 已关闭的树根归进组「1」，接力下来的那一棒留在未分组，两段各剩一个，块头没了）。
//
// 口径同 lane.test.ts：只看结构（data-gid / data-grp / data-act / 出现次序），文案只核插值进去的标题。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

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
    session_id: `gsid${n}`, title: `g${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", group_id: "", virtual_group: "",
    ...over,
  };
}
const grp = (name: string) => ({ group: name, group_id: `id-${name}` });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work?: any, extra: object = {}) => ({ usage: null, wsl: null, sessions, work, ...extra });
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
/** 这一行落在哪一段：它前面最近的那个组头的 data-gid。 */
const sectionOf = (html: string, title: string) => {
  const h = html.lastIndexOf('<tr class="group-header', at(html, title));
  return h < 0 ? "" : attr(html.slice(h, html.indexOf(">", h) + 1), "data-gid");
};

test("plan块里一个会话归组：整块进组，未分组里不留残块（plan 299 的复现）", () => {
  const a = sess({ title: "root", ...grp("1"), bucket: "done", manual_done: true });
  const b = sess({ title: "relay", chain_id: "C1", chain_pos: 2, chain_len: 2, chain_parent: a.session_id });
  a.chain_id = "C1"; a.chain_pos = 1; a.chain_len = 2;
  const html = ext.renderTable(board([a, b], work([plan("plan 299", [a, b])])));
  assert.equal(sectionOf(html, "root"), "g:1");
  assert.equal(sectionOf(html, "relay"), "g:1", "接力下来的那一棒没写组，也跟着整块进组");
  assert.equal((html.match(/class="lane-head"/g) || []).length, 1, "块头还在、只有一个");
  assert.equal(attr(trOf(html, "relay"), "data-grp"), "1");
  assert.equal(attr(trOf(html, "relay"), "data-gpid"), "id-1", "随单位进组的行，归组列表里标「当前」认的是单位的组");
});

test("组里会话接力、派出出来的新会话没写组，渲染时也进组；存储不动", () => {
  const a = sess({ title: "a", ...grp("项目") });
  const b = sess({ title: "b", chain_parent: a.session_id });
  const k = sess({ title: "k", branch_of: b.session_id });
  const html = ext.renderTable(board([a, b, k]));
  for (const x of ["a", "b", "k"]) assert.equal(sectionOf(html, x), "g:项目", x);
  assert.equal(b.group, "", "渲染不改会话本身");
});

test("一个单位的成员分在两个组：按最早开场的已归组成员定，交换两人的最后活动，组不变", () => {
  const a = sess({ title: "a", ...grp("早") });
  const b = sess({ title: "b", chain_parent: a.session_id, ...grp("晚") });
  const mk = () => ext.renderTable(board([a, b]));
  assert.equal(sectionOf(mk(), "b"), "g:早");
  [a.mtime, b.mtime] = [b.mtime + 100, a.mtime];
  assert.equal(sectionOf(mk(), "a"), "g:早");
  assert.equal(sectionOf(mk(), "b"), "g:早", "最后活动变了，组不跟着跳");
});

test("plan和plan不合并：一个会话给两个plan各派一条线，两个plan可以分进两个组", () => {
  const o = sess({ title: "o" });
  const a1 = sess({ title: "a1", branch_of: o.session_id, ...grp("甲") });
  const a2 = sess({ title: "a2", chain_parent: a1.session_id });
  const b1 = sess({ title: "b1", branch_of: o.session_id, ...grp("乙") });
  const b2 = sess({ title: "b2", chain_parent: b1.session_id });
  const html = ext.renderTable(board([o, a1, a2, b1, b2], work([plan("plan 1", [a1, a2]), plan("plan 2", [b1, b2])])));
  assert.equal(sectionOf(html, "a2"), "g:甲");
  assert.equal(sectionOf(html, "b2"), "g:乙");
  assert.equal(sectionOf(html, "o"), "__ungrouped", "派出者自成一棵树，留在未分组");
});

test("没归组的plan：一个成员是无头链的一棒、锚在别的组里的会话上，整块跟它走，不拆成两段", () => {
  const x = sess({ title: "x", ...grp("锚"), chain_id: "C9", chain_pos: 1, chain_len: 2 });
  const p1 = sess({ title: "p1" });
  const p2 = sess({ title: "p2", virtual_group: "headless", entrypoint: "sdk-cli",
                    chain_id: "C9", chain_pos: 2, chain_len: 2, chain_parent: x.session_id });
  const html = ext.renderTable(board([x, p1, p2], work([plan("plan 7", [p1, p2])])));
  assert.equal(sectionOf(html, "p1"), sectionOf(html, "p2"), "plan的两个成员在同一段");
  assert.equal(sectionOf(html, "p1"), "g:锚");
  assert.equal(attr(trOf(html, "p1"), "data-lb"), attr(trOf(html, "p2"), "data-lb"), "同一块");
  assert.equal(attr(trOf(html, "p1"), "data-gpid"), "", "组是跟着锚点来的、不是这块自己存的：行上不标，归组列表里不给点了没用的「移出分组」");
});

test("全员无头的单位进虚拟组；有一个不是无头的就留在未分组", () => {
  const h1 = sess({ title: "h1", virtual_group: "headless" });
  const h2 = sess({ title: "h2", virtual_group: "headless", chain_parent: h1.session_id });
  const m1 = sess({ title: "m1", virtual_group: "headless" });
  const m2 = sess({ title: "m2", branch_of: m1.session_id });
  const html = ext.renderTable(board([h1, h2, m1, m2]));
  assert.equal(sectionOf(html, "h2"), "__vg:headless");
  assert.equal(sectionOf(html, "m1"), sectionOf(html, "m2"));
  assert.notEqual(sectionOf(html, "m1"), "__vg:headless");
});

/** 编排会话D（带着组「Z」，当编排会话前也在plan 5里干过，所以也是plan 5的成员），D派出的线X在编排会话树里；
 *  plan 5（不在编排会话下面）的线头u1从D派出。编排会话的根不管在不在plan里都在编排会话树里（laneOrch 的 heads）。 */
function orchWorld() {
  const D = sess({ title: "D", work_item: "编排会话", ...grp("Z") });
  const X = sess({ title: "X", branch_of: D.session_id, work_item: "编排会话" });
  const u1 = sess({ title: "u1", branch_of: D.session_id, work_item: "plan 5" });
  const u2 = sess({ title: "u2", chain_parent: u1.session_id, work_item: "plan 5" });
  const w = work([
    { id: "编排会话", title: "", members: [D.session_id, X.session_id], current: D.session_id, under_orch: false, takeovers: [] },
    plan("plan 5", [D, u1, u2], { current: u2.session_id }),
  ], { orch_chain: [D.session_id] });
  return { D, X, u1, u2, w, all: [D, X, u1, u2] };
}

test("线头从编排会话树派出的plan：归组只写plan自己，编排会话树不被带进组；编排会话行的组也不拉走plan", () => {
  const { D, X, u1, u2, w, all } = orchWorld();
  const tg = ext.groupTargets([u1.session_id], board(all, w));
  assert.deepEqual(tg.ids.sort(), [u1.session_id, u2.session_id].sort(), "混在plan成员里的编排会话行不写");
  assert.equal(tg.skipped, 0);
  const html = ext.renderTable(board(all, w));
  assert.equal(sectionOf(html, "u1"), "__ungrouped", "D身上的组「Z」不把plan拉过去");
  assert.doesNotMatch(html, /data-gid="g:Z"/);
  assert.ok(at(html, "D") < html.indexOf('class="lane-head"'), "编排会话段照旧在最上面");
  assert.deepEqual(ext.groupTargets([D.session_id, X.session_id], board(all, w)), { ids: [], skipped: 2 },
    "编排会话段里的行写不了，算跳过");
});

test("编排会话段里的行，行内归组画成不可点、悬停说原因；别的行照常", () => {
  const { w, all } = orchWorld();
  const html = ext.renderTable(board(all, w));
  assert.match(rowOf(html, "X"), /class="act off" data-act="groupOff"/);
  assert.doesNotMatch(rowOf(html, "X"), /data-act="group"/);
  assert.match(rowOf(html, "u1"), /data-act="group"/);
});

test("搜索帧（帧上记着查询）：所有行的归组都不可点；全局查询已清空也一样，boardData 不标完整帧", () => {
  const a = sess({ title: "a" });
  const b = sess({ title: "b", chain_parent: a.session_id });
  ext.setSearchQuery(null);
  const html = ext.renderTable(board([a, b], undefined, { __query: "foo" }));
  assert.match(rowOf(html, "a"), /data-act="groupOff"/);
  assert.match(rowOf(html, "b"), /data-act="groupOff"/);
  assert.doesNotMatch(html, /data-act="group"/);
  assert.match(ext.renderTable(board([a, b])), /data-act="group"/, "完整帧照常");
});

test("归组写哪些会话：plan取归属里的全部成员（含不在本帧的），只有一个成员在图里的plan按它所在的树，同一单位只写一次", () => {
  const p1 = sess({ title: "p1" });
  const p2 = sess({ title: "p2", chain_parent: p1.session_id });
  const far = "gsid-far-away";
  const w1 = work([plan("plan 8", [p1, p2], { members: [p1.session_id, p2.session_id, far] })]);
  assert.deepEqual(ext.groupTargets([p1.session_id, p2.session_id], board([p1, p2], w1)).ids.sort(),
    [p1.session_id, p2.session_id, far].sort());
  const r = sess({ title: "r" });
  const s1 = sess({ title: "s1", branch_of: r.session_id });
  const w2 = work([plan("plan 9", [s1], { members: [s1.session_id, far] })]);
  assert.deepEqual(ext.groupTargets([s1.session_id], board([r, s1], w2)).ids.sort(), [r.session_id, s1.session_id].sort(),
    "plan 9 在图里只有一个成员，不成块：写它所在的树，不写列表外的那个成员");
  assert.deepEqual(ext.groupTargets(["nope"], board([r, s1], w2)), { ids: [], skipped: 1 });
});

test("归组列表的会话数按本帧各行所在单位的组数，和组头数字一致", () => {
  const a = sess({ title: "a", ...grp("项目") });
  const b = sess({ title: "b", chain_parent: a.session_id });
  const c = sess({ title: "c" });
  const B = board([a, b, c]);
  assert.equal(ext.groupCounts(B).get("id-项目"), 2);
  assert.match(ext.renderTable(B), /data-grpn="2"|<span class="grp-count">2<\/span>/);
});

test("宿主：搜索帧与编排会话段里的行，归组消息直接回提示、不弹组列表", async () => {
  const a = sess({ title: "a" });
  ext.setLastBoard(board([a], undefined, { __query: "foo" }));
  ctl.reset();
  await ext.handleMessage({ action: "group", sessionId: a.session_id, projectDir: "-w-repo" });
  assert.equal(ctl.picks.length, 0);
  assert.equal(ctl.warnings.length, 1);
  const { D, w, all } = orchWorld();
  ext.setLastBoard(board(all, w));
  ctl.reset();
  await ext.handleMessage({ action: "group", sessionId: D.session_id, projectDir: "-w-repo" });
  assert.equal(ctl.picks.length, 0);
  assert.equal(ctl.warnings.length, 1);
});

test("宿主：搜索帧里的批量菜单不放「加入分组」", async () => {
  const a = sess({ title: "a" });
  ext.setLastBoard(board([a], undefined, { __query: "foo" }));
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "batchSelected", items: [{ id: a.session_id, proj: "-w-repo" }] });
  assert.ok(!ctl.picks[0].some((i: { label: string }) => /add to group|加入分组/.test(i.label)));
  ext.setLastBoard(board([a]));
  ctl.reset(); ctl.pickAnswer = null;
  await ext.handleMessage({ action: "batchSelected", items: [{ id: a.session_id, proj: "-w-repo" }] });
  assert.ok(ctl.picks[0].some((i: { label: string }) => /add to group|加入分组/.test(i.label)));
});
