// 接力链的前端：无头棒挪段、段内成块、收起判据、徽章冒泡、
// 「等你」tooltip、交接出来的无头会话的未读与打开警示。
//
// 口径同 board-sections.test.ts：只看结构（class / data-* / 出现次序），不看文案。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, renderExpanded } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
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

/** 一条三棒的链：root ← mid ← tip。 */
function chain3(over: { root?: object; mid?: object; tip?: object } = {}) {
  const root = sess({ title: "root", chain_id: "R", chain_pos: 1, chain_len: 3, ...over.root });
  root.chain_id = "R";
  const mid = sess({ title: "mid", chain_id: "R", chain_pos: 2, chain_len: 3, chain_parent: root.session_id, ...over.mid });
  const tip = sess({ title: "tip", chain_id: "R", chain_pos: 3, chain_len: 3, chain_parent: mid.session_id, ...over.tip });
  return { root, mid, tip };
}

/** 这一行落在哪一段：它前面最近的那个段头的 data-gid（同 board-sections.test.ts 的同名助手）。 */
function sectionOfRow(html: string, title: string): string {
  const i = at(html, title);
  assert.ok(i >= 0, `表里没有 ${title} 这一行`);
  const j = html.lastIndexOf('class="group-header', i);
  return j < 0 ? "" : /data-gid="([^"]+)"/.exec(html.slice(j))![1];
}

/** 会话行的标题文本在 HTML 里的位置。0.13.0 起树头写树根标题、当前这一棒，按 title-txt 找才不会撞上。 */
const at = (html: string, title: string) => html.indexOf(`class="title-txt">${title}<`);
/** 行在 HTML 里的先后（按标题文本）。 */
const order = (html: string, titles: string[]) => titles.map((x) => at(html, x));
/** 会话行的 <tr …> 开头标签里某个属性的值。 */
const attrOf = (html: string, title: string, name: string) => {
  const s = html.lastIndexOf("<tr", at(html, title));
  return (new RegExp(`\\s${name}="([^"]*)"`).exec(html.slice(s, html.indexOf(">", s))) || [])[1];
};
/** 五棒的链：c0 ← c1 ← c2 ← c3 ← c4。车道图要连着三棒以上了结才收（LANE_MIN_RUN），三棒的链收不起来。 */
function chain5(over: Record<number, object> = {}) {
  const out: ReturnType<typeof sess>[] = [];
  for (let i = 0; i < 5; i++) {
    out.push(sess({ title: `c${i}`, chain_id: "F", chain_pos: i + 1, chain_len: 5,
                    chain_parent: i ? out[i - 1].session_id : undefined, ...over[i] }));
  }
  return out;
}
const pillIn = (html: string) => /<tr class="lane-pill[^"]*" data-act="laneFold" data-key="run:/.test(html);

test("段内成块：块出现在最靠前那个成员的位置，块里最新一棒在上（0.13.0 车道图：开场时刻相同时下一棒在上一棒上面）", () => {
  const { root, mid, tip } = chain3();
  const other = sess({ title: "other" });
  const xa = sess({ title: "xa" });
  const xb = sess({ title: "xb", chain_parent: xa.session_id });
  // 进来的顺序（模拟后端按状态排好的）：mid 最急，其次另一条链 xb、xa，然后 root、tip、other
  const html = ext.renderTable(board([mid, xb, xa, root, tip, other]));
  const [o, t, m, r, b, a] = order(html, ["other", "tip", "mid", "root", "xb", "xa"]);
  assert.ok(t < m && m < r, "块里 tip、mid、root");
  assert.ok(r < b && r < a, "整条链成块排在 mid 的位置：在另一条链前面，虽然 root、tip 进来得比它晚");
  assert.ok(o < t, "单独的会话收到段首（0.22.0）");
});

test("链上的行在同一块里，接力边连着上一棒；不是链成员的行没有父节点", () => {
  const { root, mid, tip } = chain3({ root: { manual_done: true, bucket: "done", state: "DONE" } });
  const html = ext.renderTable(board([tip, mid, root, sess({ title: "plain" })]));
  assert.equal(attrOf(html, "tip", "data-lb"), attrOf(html, "root", "data-lb"));
  assert.equal(attrOf(html, "tip", "data-lp"), mid.session_id);
  assert.equal(attrOf(html, "mid", "data-lp"), root.session_id);
  assert.equal(attrOf(html, "mid", "data-le"), "relay");
  assert.equal(attrOf(html, "plain", "data-lp"), undefined);
  assert.doesNotMatch(html, /data-chain=|chain-link|toggleChain/, "0.11.30 的链徽章与缩进都退役了");
});

test("只收你收过的：连着三棒点过 ✓ 收成一行；中间那棒在等你就不收（永远露着）", () => {
  const done = { manual_done: true, bucket: "done", state: "DONE" };
  const c = chain5({ 1: done, 2: done, 3: done });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  const html = renderExpanded(ext, board(c));
  assert.ok(pillIn(html), "三棒了结：收成一行");
  for (const t of ["c1", "c2", "c3"]) assert.ok(at(html, t) < 0, `${t} 收起了`);
  assert.ok(at(html, "c0") > 0 && at(html, "c4") > 0, "链根和最新一棒露着");
  const w = chain5({ 1: done, 2: { ...done, state: "AWAIT_PERM", cli_status: "waiting" }, 3: done });
  assert.ok(!pillIn(renderExpanded(ext, board(w))), "收过但在等你：露着，连带打断收起");
  assert.ok(!pillIn(ext.renderTable(board(chain5()))), "没收尾的不收");
});

test("无头的棒跟着非无头的上一棒进未分组，不留在无头组；行上的 virtual_group 不改", () => {
  const parent = sess({ title: "parent", chain_id: "P", chain_pos: 1, chain_len: 2 });
  const child = sess({ title: "child", chain_id: "P", chain_pos: 2, chain_len: 2,
                       chain_parent: parent.session_id, virtual_group: "headless", entrypoint: "sdk-cli" });
  const lone = sess({ title: "lonely-headless", virtual_group: "headless", entrypoint: "sdk-cli" });
  const html = ext.renderTable(board([parent, child, lone]));
  const vgAt = html.indexOf('data-gid="__vg:headless"');
  assert.ok(vgAt > 0, "无头组还在（装着那个不在链里的）");
  assert.ok(html.indexOf(">child<") < vgAt, "child 排在无头组头之前，也就是跟着 parent");
  assert.ok(html.indexOf(">lonely-headless<") > vgAt);
  assert.equal(child.virtual_group, "headless");
});

test("整条链都是无头的：留在无头组里照样成块", () => {
  const a = sess({ title: "ha", chain_id: "H", chain_pos: 1, chain_len: 2, virtual_group: "headless", ...{ manual_done: true, bucket: "done", state: "DONE" } });
  const b = sess({ title: "hb", chain_id: "H", chain_pos: 2, chain_len: 2, virtual_group: "headless",
                   chain_parent: a.session_id });
  const html = ext.renderTable(board([sess({ title: "x" }), a, b]));
  const vgAt = html.indexOf('data-gid="__vg:headless"');
  assert.ok(at(html, "ha") > vgAt && at(html, "hb") > vgAt);
  assert.equal(attrOf(html, "hb", "data-lp"), a.session_id, "成块：hb 接在 ha 上");
});

test("前几棒点过 ✓：挪到最新一棒所在的活跃段、排在它下面，仍是了结的样子", () => {
  const a = sess({ title: "old1", chain_id: "D", chain_pos: 1, chain_len: 3, bucket: "done", state: "DONE", manual_done: true });
  const b = sess({ title: "old2", chain_id: "D", chain_pos: 2, chain_len: 3, chain_parent: a.session_id,
                   bucket: "done", state: "DONE", manual_done: true });
  const c = sess({ title: "head", chain_id: "D", chain_pos: 3, chain_len: 3, chain_parent: b.session_id });
  const other = sess({ title: "other-closed", bucket: "done", state: "DONE", manual_done: true });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  const html = renderExpanded(ext, board([c, a, b, other]));
  const doneAt = html.indexOf('data-gid="__done"');
  const [h, o1, o2] = order(html, ["head", "old1", "old2"]);
  assert.ok(h < o2 && o2 < o1 && o1 < doneAt, "两棒旧的跟在最新一棒后面，都在已了结段之前");
  assert.ok(at(html, "other-closed") > doneAt, "不在链里的了结行照旧留在已了结段");
  assert.equal(attrOf(html, "old1", "data-lb"), attrOf(html, "head", "data-lb"), "同一块");
  const tr = html.slice(html.lastIndexOf("<tr", at(html, "old1")), at(html, "old1"));
  assert.match(tr, /\bidle tucked\b/, "仍是了结的样子（压暗）");
});

test("整条链都了结了：整块留在已了结段", () => {
  const a = sess({ title: "d1", chain_id: "E", chain_pos: 1, chain_len: 2, bucket: "done", state: "DONE", manual_done: true });
  const b = sess({ title: "d2", chain_id: "E", chain_pos: 2, chain_len: 2, chain_parent: a.session_id,
                   bucket: "done", state: "DONE", manual_done: true });
  const all = [sess({ title: "live" }), a, b];
  let html = ext.renderTable(board(all));
  const doneAt = html.indexOf('data-gid="__done"');
  // doneAt 必须先断言存在：已了结段不渲染时 indexOf 是 -1，下面的 > 比较照样成立
  assert.ok(doneAt >= 0, "已了结段要在 —— 整条链都了结了，它就该整块留在这里");
  assert.ok(!html.includes('data-gid="__inactive"'), "不能被搬进久未动段");
  // 0.16.0 起整条线都了结收成一行：收起行在已了结段，展开后两棒照旧接成一块
  const pill = html.indexOf(`data-key="line:${a.session_id}"`);
  assert.ok(pill > doneAt, "收起行在已了结段");
  ext.setLaneFold({ [`line:${a.session_id}`]: true });
  try { html = ext.renderTable(board(all)); } finally { ext.setLaneFold({}); }
  assert.ok(at(html, "d1") > html.indexOf('data-gid="__done"') && at(html, "d2") > html.indexOf('data-gid="__done"'));
  assert.equal(attrOf(html, "d2", "data-lp"), a.session_id, "整块：d2 接在 d1 上");
});

test("最新一棒久未动、前几棒了结：整条链在久未动段", () => {
  const a = sess({ title: "q1", chain_id: "Q", chain_pos: 1, chain_len: 2, bucket: "done", state: "DONE", manual_done: true });
  const b = sess({ title: "q2", chain_id: "Q", chain_pos: 2, chain_len: 2, chain_parent: a.session_id,
                   live: false, mtime: Date.now() / 1000 - 20 * 86400 });
  const html = ext.renderTable(board([sess({ title: "live" }), b, a]));
  const at = html.indexOf('data-gid="__inactive"');
  assert.ok(at >= 0);
  assert.ok(html.indexOf(">q1<") > at && html.indexOf(">q2<") > at, "链取成员里最靠前的那一段：久未动在已了结前面");
  assert.ok(!html.includes('data-gid="__done"'), "链被整块挪走之后，已了结段里没有别的行，就不该出现");
});

test("链里只有一棒归了组：整条链跟它进组、连成一块（0.18.0 分组装整块），标题悬停只写标题（0.28.0）", () => {
  const a = sess({ title: "a", chain_id: "S", chain_pos: 1, chain_len: 2, group: "我的组" });
  const b = sess({ title: "b", chain_id: "S", chain_pos: 2, chain_len: 2, chain_parent: a.session_id });
  const html = ext.renderTable(board([a, b]));
  assert.ok(attrOf(html, "b", "data-lp"), "上一棒在同一段：b 接在 a 下面");
  assert.equal(attrOf(html, "a", "data-lb"), attrOf(html, "b", "data-lb"));
  assert.match(html, /<td class="title" title="a">/);
  assert.match(html, /<td class="title" title="b">/);
});

test("远端行没有链：带了链字段也不认", () => {
  const html = ext.renderTable(board([
    sess({ __remote: true, __envId: "e1", chain_id: "X", chain_pos: 1, chain_len: 2 }),
    sess({ __remote: true, __envId: "e1", chain_id: "X", chain_pos: 2, chain_len: 2 }),
  ]));
  assert.doesNotMatch(html, /data-chain=/);
});

test("「等你」tooltip：忙着的行写出卡在哪个工具上，停着的不写（那个工具多半是被杀时剩下的）", () => {
  const busy = sess({ state: "AWAIT_PERM", cli_status: "waiting",
                      pending_tool: { name: "Bash", brief: "date > when.txt" } });
  assert.equal(ext.waitText(busy), " · Bash: date > when.txt");
  const reg = sess({ state: "TAKEOVER", cli_status: "waiting", cli_waiting_for: "input needed" });
  assert.equal(ext.waitText(reg), " · input needed");
  const idle = sess({ state: "DONE", cli_status: "idle", pending_tool: { name: "Bash", brief: "ls" } });
  assert.equal(ext.waitText(idle), "");
  assert.match(ext.dotSpec(busy).title, /Bash: date > when\.txt/);
});

test("后台运行时的打开警示", () => {
  assert.ok(ext.headlessRunning(sess({ entrypoint: "sdk-cli", state: "RUN", cli_status: "busy" })));
  assert.ok(!ext.headlessRunning(sess({ entrypoint: "sdk-cli", state: "DONE", cli_status: "idle" })));
  assert.ok(!ext.headlessRunning(sess({ entrypoint: "claude-vscode", state: "RUN", cli_status: "busy" })));
  assert.ok(!ext.headlessRunning(undefined));

});

test("未读：done与agent每帧清掉；ready的人、远端与没记未读的不动", () => {
  const rows = [sess({ session_id: "pl", handler: "agent", bucket: "ready" }), sess({ session_id: "pl2", handler: "agent" }),
    sess({ session_id: "dn", bucket: "done", manual_done: true }), sess({ session_id: "ho", bucket: "done" }),
    sess({ session_id: "hd", handler: "human", entrypoint: "sdk-cli", chain_parent: "p", bucket: "ready" }),
    sess({ session_id: "rm", bucket: "done", __remote: "peer" })];
  const marked = new Set(["pl", "dn", "ho", "hd", "rm"]);
  assert.deepEqual(ext.unreadToClear(rows, (sid: string) => marked.has(sid)), ["pl", "dn", "ho"],
    "了结不分走哪条路（✓、交接完都只看 bucket）");
});

// ——————————————— 0.11.6：交接出去的上一棒自动收起、标题去重 ———————————————

/** 行的 <tr …> 开头到标题文本之间那一段。 */
const rowOf = (html: string, title: string) => {
  const i = at(html, title);
  assert.ok(i > 0, `找不到 ${title} 这一行`);
  return html.slice(html.lastIndexOf("<tr", i), i);
};

test("交接完的上一棒自动收起：不用再手动点 ✓", () => {
  // 2026-10-02 实测：homepage 那条链的第 1 棒交接后停在 ready、进程已退出，链头却收不起它，
  // 只能手动点 ✓。0.11.13 起「交接完」由后端判（下一棒开场后没再干活），到前端是 bucket done，
  // 状态照旧是 TAKEOVER、没有 manual_done。
  const handed = { bucket: "done", state: "TAKEOVER", manual_done: false };
  const c = chain5({ 0: handed, 1: handed, 2: handed, 3: handed, 4: { state: "RUN", bucket: "busy" } });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  const html = renderExpanded(ext, board(c));
  assert.ok(pillIn(html), "交接完的几棒收成一行");
  assert.match(html, /3 closed links · c1 → c3/, "链根不收（它是树根），收的是中间三棒");
});

test("没交接完的上一棒照旧露着：后端没判 done 的、或有事要你看的", () => {
  const handed = { bucket: "done", state: "TAKEOVER", manual_done: false };
  // 交接后自己又接着干的（实测那个干了 51 小时的老会话），后端不给 done，前端不再按「没进程」替它收
  const kept = chain5({ 1: handed, 2: { live: false }, 3: handed, 4: { state: "RUN", bucket: "busy" } });
  assert.ok(!pillIn(ext.renderTable(board(kept))), "bucket 不是 done：不收");
  // 交接完，但已中断：要你看的走 chainAttention（未读，或画字形的例外状态），与 ✓ 过的棒同一条规矩
  const broken = chain5({ 1: handed, 2: { bucket: "done", state: "INTERRUPTED" }, 3: handed, 4: { state: "RUN", bucket: "busy" } });
  assert.ok(!pillIn(ext.renderTable(board(broken))), "已中断的上一棒不收");
});

test("最后一棒点 ✓ 后，前几棒已交接完：整条链进已了结段", () => {
  // 0.11.13 之前：最后一棒 ✓ 了、前几棒没 ✓，链头换成倒数第二棒，整条链被拽在活跃段
  const handed = { bucket: "done", state: "TAKEOVER", manual_done: false };
  const { root, mid, tip } = chain3({ root: handed, mid: handed,
                                      tip: { bucket: "done", state: "DONE", manual_done: true } });
  ext.setLaneFold({ [`line:${root.session_id}`]: true });   // 整条线都了结会收成一行（0.16.0），展开了看各棒在哪段
  let html: string;
  try { html = ext.renderTable(board([tip, mid, root])); } finally { ext.setLaneFold({}); }
  for (const t of ["root", "mid", "tip"]) assert.equal(sectionOfRow(html, t), "__done", `${t} 该在已了结段`);
});

test("只有一棒还开着时，交接完的几棒跟着它留在活跃段", () => {
  const handed = { bucket: "done", state: "TAKEOVER", manual_done: false };
  const { root, mid, tip } = chain3({ root: handed, mid: handed });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  const html = renderExpanded(ext, board([tip, mid, root]));
  for (const t of ["root", "mid", "tip"]) assert.notEqual(sectionOfRow(html, t), "__done", `${t} 跟着最新一棒留在活跃段`);
});

test("标题去重：链行去掉 hook 写的「⇢N 」，悬停提示与 data-title 保留原名", () => {
  const a = sess({ title: "Motion-web 第一棒", chain_id: "T", chain_pos: 1, chain_len: 2, live: false });
  const b = sess({ title: "⇢2 homepage-starmap", chain_id: "T", chain_pos: 2, chain_len: 2,
                   chain_parent: a.session_id, state: "RUN", bucket: "busy" });
  const html = ext.renderTable(board([b, a]));
  assert.match(html, /<span class="title-txt">homepage-starmap<\/span>/, "显示的标题里还留着 ⇢2");
  assert.match(html, /class="title" title="⇢2 homepage-starmap"/, "悬停提示得是原名");
  assert.match(html, /data-title="⇢2 homepage-starmap"/, "改名、搜索读 data-title，得是原名");
  // 没被认成链的行：那个前缀是唯一的线索，不动
  const solo = ext.renderTable(board([sess({ title: "⇢3 orphan" })]));
  assert.match(solo, /<span class="title-txt">⇢3 orphan<\/span>/);
});

test("链头本窗口开着：整块排在没开的块之前；单独的会话不参与（0.22.0）", () => {
  const { root, mid, tip } = chain3({ root: { live: false }, mid: { live: false } });
  const ya = sess({ title: "ya" });
  const yb = sess({ title: "yb", chain_parent: ya.session_id });
  const other = sess({ title: "other" });
  const rows = [yb, ya, other, tip, mid, root];
  const [o0, b0, t0] = order(ext.renderTable(board(rows)), ["other", "yb", "tip"]);
  assert.ok(o0 < b0 && b0 < t0, "对照：都没开着时块按进来的顺序");
  ext.setTabBindings(new Map([[tip.session_id, {} as never]]));
  try {
    const [o, t, m, r, b] = order(ext.renderTable(board(rows)), ["other", "tip", "mid", "root", "yb"]);
    assert.ok(t < m && m < r && r < b, "整条链成块排在没开的块前面");
    assert.ok(o < t, "单独的会话照旧在段首");
  } finally { ext.setTabBindings(new Map()); }
});

test("已交接完、但本窗口开着 tab 的上一棒：照旧露着，连带打断收起", () => {
  // Reload Window 后恢复的 tab 还没起进程，live 为假；只认 isLive 的话它会被收起来。
  const handed = { bucket: "done", state: "TAKEOVER", manual_done: false, live: false };
  const c = chain5({ 1: handed, 2: handed, 3: handed, 4: { state: "RUN", bucket: "busy" } });
  // 核点开「其余…已了结」之后的收起规则（0.30.0起块里默认只露要露的）
  assert.ok(pillIn(renderExpanded(ext, board(c))), "对照：都没开着时收起");
  ext.setTabBindings(new Map([[c[2].session_id, {} as never]]));
  try {
    const html = renderExpanded(ext, board(c));
    assert.ok(!pillIn(html));
    assert.ok(at(html, "c2") > 0);
  } finally { ext.setTabBindings(new Map()); }
});

test("字形是标题格的直接子元素、紧跟标题文字，排在别的徽章前面（0.11.12）", () => {
  // 窄屏 CSS 靠 td.title:has(> .t-flag) 关掉标题伸展：字形外面多包一层就匹配不上，字形又被推到格子右端
  // （独立复核变异 M4，原先全绿）。
  const { root, mid, tip } = chain3({ tip: { state: "AWAIT_PERM", worktree_seen: "wt-x" } });
  const html = ext.renderTable(board([tip, mid, root]));
  const i = at(html, "tip");
  const cell = html.slice(html.lastIndexOf("<td class=\"title\"", i), html.indexOf("</td>", i));
  assert.match(cell, /<span class="title-txt">tip<\/span><span class="t-flag">/, "字形不是紧跟在标题文字后面的直接子元素：" + cell.slice(0, 300));
  assert.ok(cell.indexOf('class="wt') > cell.indexOf('class="t-flag"'), "worktree 徽章跑到字形前面去了");
});

test("链上每一棒：不挂链徽章，标题悬停只写原名（0.13.0到0.27.x还写第几棒，0.28.0起不写，左边的线画着）", () => {
  const { root, mid, tip } = chain3({ mid: { has_teammates: true, teammates_total: 3 } });
  const html = ext.renderTable(board([tip, mid, root]));
  for (const t of ["tip", "mid", "root"]) {
    const i = at(html, t);
    const row = html.slice(html.lastIndexOf("<tr", i), html.indexOf("</tr>", i));
    assert.doesNotMatch(row, /class="chain/, `${t} 还挂着链徽章`);
    assert.match(row, new RegExp(`<td class="title" title="${t}">`), `${t} 的悬停提示只写标题`);
    assert.match(row, new RegExp(`data-title="${t}"`), "data-title 得是原名，改名、搜索读它");
  }
});

test("前几棒的老标题照样去掉 hook 写的「⇢N 」：去重看的是在不在链里，不看有没有徽章", () => {
  const a = sess({ title: "⇢1 first-leg", chain_id: "T", chain_pos: 1, chain_len: 2, live: false });
  const b = sess({ title: "second", chain_id: "T", chain_pos: 2, chain_len: 2, chain_parent: a.session_id,
                   state: "RUN", bucket: "busy" });
  const html = ext.renderTable(board([b, a]));
  assert.match(html, /<span class="title-txt">first-leg<\/span>/);
  assert.match(html, /data-title="⇢1 first-leg"/);
});

test("分出来的链（分叉或交接时标了分支，plan 208）：链根接在分出它的那一棒下面，另占一道", () => {
  // 链根有上一棒、上一棒不在这条链里：后端对分支边保留 chain_parent、不连进链。
  const src = sess({ title: "fork-src" });
  const main = sess({ title: "main-next", chain_id: "M", chain_pos: 2, chain_len: 2, chain_parent: src.session_id });
  const root = sess({ title: "branch-root", chain_id: "B", chain_pos: 1, chain_len: 2, chain_parent: src.session_id,
                      bucket: "done", live: false });
  const tip = sess({ title: "branch-tip", chain_id: "B", chain_pos: 2, chain_len: 2, chain_parent: root.session_id });
  const html = ext.renderTable(board([tip, root, main, src]));
  assert.equal(attrOf(html, "branch-root", "data-lp"), src.session_id);
  assert.equal(attrOf(html, "branch-root", "data-lb"), attrOf(html, "fork-src", "data-lb"), "同一块");
  const lane = (t: string) => Number(/--lane:(\d+)/.exec(attrOf(html, t, "style") || "")![1]);
  assert.equal(lane("fork-src"), 0);
  assert.notEqual(lane("branch-root"), lane("main-next"), "分出来的那支另占一道");
  assert.equal(lane("branch-tip"), lane("branch-root"), "接力在同一道上");
});

