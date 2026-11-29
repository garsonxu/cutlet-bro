// 单独的会话收成一条的宿主侧：哪些会话进这一条、怎么排、哪些段有、头这一行画不画。
//
// 0.21 之前段内「本窗口开着的在前」：点一行就开了它的标签页，它立刻跳到段首，关掉又落回去。现在不在任何plan或
// 接力树里的会话（laneSection 里不画树头的那些）收到段首、只按开始时刻排。
// 口径同 lane.test.ts：只看结构（class / data-* / 出现次序）。webview 侧的收起、Shift 区间选在 group-collapse.test.ts，
// 「待接手」定位时放开这一条在 webview-script.test.ts（0.23.0）。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

let n = 0;
const NOW = Date.now() / 1000;
const daysAgo = (d: number) => NOW - d * 86400;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `osid${n}`, title: `o${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: daysAgo(0.01), first_user_ts: daysAgo(1),
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], extra: Record<string, any> = {}) => ({ usage: null, wsl: null, sessions, ...extra });
const at = (html: string, title: string) => html.indexOf(`class="title-txt">${title}<`);
const trOf = (html: string, title: string) => {
  const i = at(html, title);
  assert.ok(i > 0, `表里没有 ${title}`);
  const s = html.lastIndexOf("<tr", i);
  return html.slice(s, html.indexOf(">", s) + 1);
};
const attr = (tag: string, name: string) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag) || [])[1];
const soloHeads = (html: string) => [...html.matchAll(/<tr class="solo-head"[^>]*>/g)].map((m) => m[0]);
const ascending = (xs: number[]) => xs.every((x, i) => i === 0 || (xs[i - 1] >= 0 && xs[i - 1] < x));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withOpen<T>(rows: any[], fn: () => T): T {
  ext.setTabBindings(new Map(rows.map((s) => [s.session_id, {} as never])));
  try { return fn(); } finally { ext.setTabBindings(new Map()); }
}
/** 一条两棒的接力链（有树头的块）。 */
function relay(prefix: string, over: object = {}) {
  const a = sess({ title: `${prefix}0`, ...over });
  const b = sess({ title: `${prefix}1`, chain_parent: a.session_id, ...over });
  return [b, a];
}

test("单独的会话收到段首：头一行在最上面，按开始时刻新的在上，块排在后面；最后一行带 lane-end", () => {
  const blk = relay("blk");
  const s1 = sess({ title: "mid", first_user_ts: daysAgo(3) });
  const s2 = sess({ title: "newest", first_user_ts: daysAgo(0.5) });
  const s3 = sess({ title: "oldest", first_user_ts: daysAgo(9), mtime: daysAgo(0.001) });   // 刚写过盘也不提前
  const html = ext.renderTable(board([s3, ...blk, s1, s2]));
  const heads = soloHeads(html);
  assert.equal(heads.length, 1);
  assert.equal(attr(heads[0], "data-solo"), "solo:__flat", "没有组头的平铺态用 __flat");
  assert.equal(attr(heads[0], "data-gid"), undefined);
  assert.equal(attr(heads[0], "data-act"), "toggleSolo");
  assert.equal(attr(heads[0], "data-lb"), undefined, "头这一行不带块号");
  assert.match(html, /<span class="solo-n">3<\/span>/);
  const head = html.indexOf('<tr class="solo-head"');
  const lh = html.indexOf('<tr class="lane-head"');
  assert.ok(ascending([head, at(html, "newest"), at(html, "mid"), at(html, "oldest"), lh, at(html, "blk1")]));
  for (const t of ["newest", "mid", "oldest"]) assert.equal(attr(trOf(html, t), "data-solo"), "solo:__flat");
  assert.equal(attr(trOf(html, "blk1"), "data-solo"), undefined, "块里的行不带");
  assert.match(attr(trOf(html, "oldest"), "class"), /\blane-end\b/);
  assert.doesNotMatch(attr(trOf(html, "mid"), "class"), /\blane-end\b/);
});

test("开关标签页、状态变了都不挪：同一帧把单独的会话设成开在本窗口，顺序逐个不变", () => {
  const blk = relay("ob");
  const ss = [0.3, 2, 5, 8].map((d, i) => sess({ title: `os${i}`, first_user_ts: daysAgo(d) }));
  const titles = ss.map((x) => x.title);
  const order = (h: string) => titles.slice().sort((x, y) => at(h, x) - at(h, y));
  const before = order(ext.renderTable(board([ss[2], ...blk, ss[0], ss[3], ss[1]])));
  assert.deepEqual(before, titles);
  for (const open of [[ss[3]], [ss[1], ss[2]], ss]) {
    assert.deepEqual(order(withOpen(open, () => ext.renderTable(board([ss[2], ...blk, ss[0], ss[3], ss[1]])))), before);
  }
  const busy = [{ ...ss[3], state: "RUN", pid: 99, mtime: NOW }, { ...ss[0], state: "AWAIT_PERM" }, ss[1], ss[2]];
  assert.deepEqual(order(ext.renderTable(board([...blk, ...busy]))), before, "最老那个在跑、写盘也不提前");
});

test("各占一个块号：悬停高亮按块号找上下游，指到一个单独的会话不会让别的行一起变暗", () => {
  const blk = relay("lb");
  const ss = [1, 2, 3].map((d) => sess({ title: `lb-s${d}`, first_user_ts: daysAgo(d) }));
  const html = ext.renderTable(board([...ss, ...blk]));
  const lbs = ss.map((x) => attr(trOf(html, x.title), "data-lb"));
  assert.ok(lbs.every(Boolean));
  assert.equal(new Set([...lbs, attr(trOf(html, "lb0"), "data-lb")]).size, 4);
  for (const x of ss) assert.match(trOf(html, x.title), /style="--lane:0;--gut:0"/);
});

test("单独的会话只按开始时刻排：停了 10 天的会话开始时刻比热行新时排在上面，也不压暗（冷标记已删）", () => {
  const blk = relay("cb");
  const hot = sess({ title: "hotOld", first_user_ts: daysAgo(6) });
  const idle10 = sess({ title: "idleNew", live: false, first_user_ts: daysAgo(2), mtime: daysAgo(10) });
  const html = ext.renderTable(board([hot, ...blk, idle10]));
  assert.ok(ascending([at(html, "idleNew"), at(html, "hotOld")]));
  assert.doesNotMatch(attr(trOf(html, "idleNew"), "class"), /\btucked\b/, "不满 14 天不压暗");
});

test("段里没有块时不画头，成员按开始时刻排、不带 data-solo（collapsed 里的旧键藏不掉它们）", () => {
  const a = sess({ title: "na", first_user_ts: daysAgo(4) });
  const b = sess({ title: "nb", first_user_ts: daysAgo(1) });
  const html = ext.renderTable(board([a, b]));
  assert.equal(soloHeads(html).length, 0);
  assert.ok(ascending([at(html, "nb"), at(html, "na")]));
  for (const t of ["na", "nb"]) {
    assert.equal(attr(trOf(html, t), "data-solo"), undefined);
    assert.doesNotMatch(attr(trOf(html, t), "class"), /\blane-end\b/);
  }
  // 用户组里同理：组里全是单独的会话，组头下面不再紧跟一行「单独的会话N」
  const g = [sess({ title: "ga", group: "G" }), sess({ title: "gb", group: "G" })];
  assert.equal(soloHeads(ext.renderTable(board(g, { groups: [{ name: "G", id: "g1" }] }))).length, 0);
});

test("用户组与未分组各有自己的一条：键是段键，头这一行带组的 data-gid", () => {
  const rows = [...relay("ug", { group: "G" }), sess({ title: "gs", group: "G" }),
    ...relay("uu"), sess({ title: "us" })];
  const html = ext.renderTable(board(rows, { groups: [{ name: "G", id: "g1" }] }));
  const heads = soloHeads(html);
  assert.deepEqual(heads.map((h) => attr(h, "data-solo")), ["solo:g:g1", "solo:__ungrouped"]);
  assert.deepEqual(heads.map((h) => attr(h, "data-gid")), ["g:g1", "__ungrouped"], "组收起时头这一行跟着组藏");
  assert.equal(attr(trOf(html, "gs"), "data-solo"), "solo:g:g1");
  assert.equal(attr(trOf(html, "us"), "data-solo"), "solo:__ungrouped");
});

test("plan成员在本段只有一个时进这一条，plan标记照挂", () => {
  const blk = relay("pb");
  const p = sess({ title: "planOne", work_item: "plan 9" });
  const work = { root: "/p", orch_chain: [], items: [{ id: "plan 9", title: "9 · 示例", members: [p.session_id, "gone"],
    current: p.session_id, under_orch: false, takeovers: [] }] };
  const html = ext.renderTable(board([...blk, p], { work }));
  assert.equal(attr(trOf(html, "planOne"), "data-solo"), "solo:__flat");
  assert.ok(at(html, "planOne") < html.indexOf('<tr class="lane-head"'));
  assert.match(html.slice(at(html, "planOne"), html.indexOf("</tr>", at(html, "planOne"))), /class="wk"/);
});

test("搜索结果帧不收：没有头，单个会话照旧排在取数顺序里", () => {
  const blk = relay("sq");
  const s = sess({ title: "sqs", first_user_ts: daysAgo(0.1) });
  ext.setSearchQuery("sq");
  try {
    const html = ext.renderTable(board([...blk, s]));
    assert.equal(soloHeads(html).length, 0);
    assert.equal(attr(trOf(html, "sqs"), "data-solo"), undefined);
    assert.ok(html.indexOf('<tr class="lane-head"') < at(html, "sqs"));
  } finally { ext.setSearchQuery(null); }
});

test("只在用户组与未分组：久未动、已了结、无头组、ONA组、编排会话段都不长这一行", () => {
  // 第二项：这一段确实画出来了（段头的 data-gid，编排会话段是钉住的段头），免得夹具没走到那一段、测试空跑
  const cases: Array<[string, RegExp, () => ReturnType<typeof board>]> = [
    ["久未动", /data-gid="__inactive"/, () => board([...relay("in", { mtime: daysAgo(20), live: false }), sess({ mtime: daysAgo(20), live: false })])],
    ["已了结", /data-gid="__done"/, () => board([...relay("dn", { bucket: "done", manual_done: true, state: "DONE" }),
      sess({ bucket: "done", manual_done: true, state: "DONE" })])],
    ["无头组", /data-gid="__vg:headless"/, () => board([...relay("vg", { virtual_group: "headless" }), sess({ virtual_group: "headless" })])],
    ["ONA组", /data-gid="__ona:env-1"/, () => board([1, 2, 3].map((i) => sess({ __remote: true, __envId: "env-1", __envName: "PMM", title: `r${i}` })))],
    ["编排会话段", /data-gid="__orch"/, () => {
      const d = sess({ title: "orchD", work_item: "编排会话" });
      const x = sess({ title: "orchX", work_item: "编排会话", branch_of: d.session_id });
      const y = sess({ title: "orchY", branch_of: d.session_id });
      const work = { root: "/p", orch_chain: [d.session_id], items: [{ id: "编排会话", title: "", members: [d.session_id, x.session_id],
        current: d.session_id, under_orch: false, takeovers: [] }], orch_digest: { lines: [], counts: { lines: 2, open: 2, decide: 0 } } };
      return board([d, x, y], { work });
    }],
  ];
  for (const [name, seg, mk] of cases) {
    const html = ext.renderTable(mk());
    assert.match(html, seg, `${name}：夹具没画出这一段`);
    assert.equal(soloHeads(html).length, 0, `${name}：不该有「单独的会话」那一行`);
    assert.doesNotMatch(html, /\sdata-solo="/, `${name}：行上不该带 data-solo`);
  }
});
