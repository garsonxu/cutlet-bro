// 「开在哪」与未读的渲染。
//
// 圆点的形状与官方侧边栏一致：实心 = 本窗口开着；空心环 = 在别处运行；不画 = 哪都没在跑；
// 橙 = 跑完了你还没看。状态判断只有 IDLE_STATES 一张表（isIdle），这里逐条钉它驱动的四件事。

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { installVscodeStub, TabInputWebview } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";
import * as fs from "fs";
import * as path from "path";
// unread.ts 不 import vscode，可以照常 import（_stub.ts 那条「必须 require」只管会碰 vscode 的模块）
import { UnreadStore, UnreadTracker } from "../unread";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

const COLS = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
               total: false, ctx: false, cost: false, ago: false, ncols: 2 };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid1", title: "t1", state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    pid: 0, mtime: Date.now() / 1000, live: false,
    group: "", virtual_group: "", ...over,
  };
}
const here = (over = {}) => sess({ pid: 4242, in_host: true, cli_holder: "vscode", live: true, ...over });
const noBind = () => false;

function withUnread<T>(sids: string[], fn: () => T): T {
  ext.setUnreadLookup((sid: string) => sids.includes(sid));
  try { return fn(); } finally { ext.setUnreadLookup(() => false); }
}

// ── whereOf ──────────────────────────────────────────────────────────────────

test("whereOf：本窗口宿主起的官方会话 = here", () => {
  assert.equal(ext.whereOf(here(), noBind), "here");
  assert.equal(ext.whereOf(here({ cli_holder: "" }), noBind), "here", "argv 认出的老会话没有 holder，算");
});

test("whereOf：宿主里别的扩展起的无头进程（holder 不是 vscode）= elsewhere", () => {
  assert.equal(ext.whereOf(here({ cli_holder: "other" }), noBind), "elsewhere");
});

test("whereOf：进程认得出但不是本窗口起的 = elsewhere；不知道宿主（null）也按不是", () => {
  assert.equal(ext.whereOf(here({ in_host: false, cli_holder: "terminal" }), noBind), "elsewhere");
  assert.equal(ext.whereOf(here({ in_host: null }), noBind), "elsewhere");
});

test("whereOf：认不出进程时，本窗口有它的 tab（重载后没启动的）= here", () => {
  assert.equal(ext.whereOf(sess(), (sid: string) => sid === "sid1"), "here");
});

test("whereOf：认不出进程、刚动过、状态在写 = elsewhere；停着或已中断 = none", () => {
  assert.equal(ext.whereOf(sess({ live: true, state: "RUN" }), noBind), "elsewhere");
  assert.equal(ext.whereOf(sess({ live: true, state: "TAKEOVER" }), noBind), "none",
    "刚关掉的会话不该多画两分钟环");
  assert.equal(ext.whereOf(sess({ live: true, state: "INTERRUPTED" }), noBind), "none",
    "刚崩溃的会话不该多画两分钟红环");
  assert.equal(ext.whereOf(sess({ live: false, state: "RUN" }), noBind), "none");
});

test("whereOf：远端行按 live 判", () => {
  assert.equal(ext.whereOf(sess({ __remote: true, live: true }), noBind), "elsewhere");
  assert.equal(ext.whereOf(sess({ __remote: true, live: false }), noBind), "none");
});

// ── isIdle / isBusyNow ───────────────────────────────────────────────────────

test("isIdle：提问框开着只在会话还活着时算在等你", () => {
  assert.equal(ext.isIdle(sess({ awaiting_user: true, live: true })), false);
  assert.equal(ext.isIdle(sess({ awaiting_user: true, live: false })), true,
    "停在提问框时被关掉的会话，不能永远亮蓝点");
  assert.equal(ext.isIdle(sess({ state: "AWAIT_PERM", live: false })), false,
    "等授权没有这个条件：没有注册表时它来自有时限的 hook 标记");
  assert.equal(ext.isIdle(sess({ state: "将来的状态名" })), false, "契约外的状态名照画实心");
});

test("isBusyNow：有注册表时 busy 与 waiting 都算 busy（一轮之内弹权限框不算跑完）", () => {
  assert.equal(ext.isBusyNow(here({ cli_status: "waiting", state: "AWAIT_PERM" })), true);
  assert.equal(ext.isBusyNow(here({ cli_status: "idle", state: "TAKEOVER" })), false);
  assert.equal(ext.isBusyNow(sess({ state: "RUN" })), true, "没有注册表时按状态推");
  assert.equal(ext.isBusyNow(sess({ state: "INTERRUPTED" })), false, "进程没了，那一轮不会再走完");
});

// ── 圆点 ─────────────────────────────────────────────────────────────────────

test("圆点：本窗口停着 = 灰点，在跑 = 实心状态色", () => {
  assert.equal(ext.dotSpec(here()).cls, "dot idle");
  assert.equal(ext.dotSpec(here({ state: "RUN" })).cls, "dot");
});

test("圆点：别处 = 空心环，tooltip 说在哪", () => {
  const d = ext.dotSpec(here({ in_host: false, cli_holder: "terminal", state: "RUN" }));
  assert.equal(d.cls, "dot ring");
  assert.match(d.title, /Open in a terminal/);
  assert.equal(ext.dotSpec(here({ in_host: false, cli_holder: "vscode" })).cls, "dot ring idle");
  assert.match(ext.dotSpec(sess({ live: true, state: "RUN" })).title, /unrecognized/);
});

test("圆点：哪都没在跑的停着态画灰环（同停在别处，0.14.1），tooltip 写没有进程；非停着态永远是实心点", () => {
  const d = ext.dotSpec(sess());
  assert.equal(d.cls, "dot ring idle");
  assert.match(d.title, /no process$/);
  for (const st of ["RUN", "AWAIT_PERM", "STALLED", "THINKING_STALL", "INTERRUPTED"]) {
    assert.equal(ext.dotSpec(sess({ state: st })).cls, "dot", `${st} 认不出进程也得有可见圆点`);
  }
});

test("圆点：未读 = 橙，状态词换成 unread；在跑、在等你的行不显示未读（官方优先级）", () => {
  withUnread(["sid1"], () => {
    const d = ext.dotSpec(here());
    assert.equal(d.cls, "dot unread");
    assert.equal(d.label, "unread");
    assert.equal(ext.dotSpec(sess()).cls, "dot unread", "tab 关了、进程没了，未读照样亮（官方同）");
    assert.equal(ext.dotSpec(here({ state: "RUN" })).cls, "dot");
    assert.equal(ext.dotSpec(here({ awaiting_user: true })).cls, "dot");
    assert.equal(ext.dotSpec(sess({ __remote: true })).cls, "dot ring idle", "远端行不算未读");
  });
});

test("行：只因久未动而压暗的未读行不压暗；你 ✓ 过的照旧折叠，但圆点照样是橙的", () => {
  // 0.65.0 起没有冷标记：压暗只认久未动（停着、超过 foldInactiveDays 天没新消息）
  const idle = sess({ mtime: Date.now() / 1000 - 20 * 86400 });
  assert.match(ext.renderRow(idle, COLS), /class="s-row s-TAKEOVER idle tucked/);
  withUnread(["sid1"], () => {
    const row = ext.renderRow(idle, COLS);
    assert.match(row, /class="s-row s-TAKEOVER unread"/);   // 0.20.0–0.22.x这里还带「待处理」用的 attn，0.23.0随它退役
    assert.match(row, /<span class="dot unread"/);
    const done = ext.renderRow(sess({ state: "DONE", bucket: "done", manual_done: true }), COLS);
    assert.match(done, /<span class="dot unread"/);
    assert.match(done, /idle tucked/, "✓ 是你的显式动作，未读不替你撤销");
  });
});

test("右键菜单的 when 依据：本机行带 cutletLocal / cutletUnread，远端行没有本机标记", () => {
  const ctxOf = (row: string) => JSON.parse(
    (/data-vscode-context="([^"]*)"/.exec(row)?.[1] || "{}").replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  assert.deepEqual([ctxOf(ext.renderRow(sess(), COLS)).cutletLocal, ctxOf(ext.renderRow(sess(), COLS)).cutletUnread],
    [true, false]);
  withUnread(["sid1"], () => assert.equal(ctxOf(ext.renderRow(sess(), COLS)).cutletUnread, true));
  assert.equal(ctxOf(ext.renderRow(sess({ __remote: true }), COLS)).cutletLocal, false);
});

// ── 顶栏摘要 ─────────────────────────────────────────────────────────────────

test("顶栏：活跃会话仍取并集，运行数从后端派线读数取得", () => {
  const rows = [
    here({ session_id: "a", state: "RUN" }),
    here({ session_id: "b", state: "AWAIT_PERM" }),
    here({ session_id: "c" }),                                   // 停着、看过了
    here({ session_id: "d" }),                                   // 停着、未读
    sess({ session_id: "e", state: "INTERRUPTED" }),
    sess({ session_id: "f", state: "DONE", bucket: "done" }),
  ];
  const tipOf = (h: string) => (/title="([^"]*)"/.exec(h)?.[1] ?? "").replace(/&amp;/g, "&");
  withUnread(["d", "a"], () => {
    const s: string = ext.renderSummary(rows, { claude: 1, codex: 0 });
    assert.match(tipOf(s), /^active 4: /, "a 在跑又被标未读，只数一次；未读只数显示出来的 d");
    assert.match(tipOf(s), /\n6 total: .*ready 2/, "按状态的分项挪进提示、照旧：c 和 d 都还是 TAKEOVER");
  });
  assert.match(tipOf(ext.renderSummary(rows, { claude: 1, codex: 0 })), /^active 3: /);
});

test("顶栏摘要：活跃的其他分项与派线运行数照原顺序显示，共几个和停着的分项只在提示里", () => {
  const rows = [
    here({ session_id: "a", state: "RUN" }),
    here({ session_id: "a2", state: "RUN" }),
    here({ session_id: "b", state: "AWAIT_PERM" }),
    here({ session_id: "c" }),
    here({ session_id: "d" }),
    sess({ session_id: "e", state: "INTERRUPTED" }),
    sess({ session_id: "f", state: "DONE", bucket: "done" }),
  ];
  withUnread(["d"], () => {
    const s: string = ext.renderSummary(rows, { claude: 2, codex: 0 });
    const chips = [...s.matchAll(/<span class="sum-chip k-(\w+)">[^]*?<\/span>(\d+)<\/span>/g)].map((m) => `${m[1]}=${m[2]}`);
    assert.deepEqual(chips, ["INTERRUPTED=1", "AWAIT_PERM=1", "RUN=2", "unread=1"], "照摘要原来的状态顺序排，未读在后，为 0 的不画");
    // 取标签之间的文字，不用 replace(/<[^>]+>/g) 剥标签：CodeQL 把那种写法判成不完整的 HTML 清洗
    const visible = [...s.replace(/title="[^"]*"/, "").matchAll(/>([^<]*)</g)].map((m) => m[1]).join("");
    assert.doesNotMatch(visible, /total|ready|done/, "共几个、停着的分项不在行上");
    assert.match(s, /title="active 5: broken 1 · perm\? 1 · run 2 · unread 1\n7 total: /);
  });
  // 没有活跃的：老实说一句，不留空
  const idle = ext.renderSummary([here({ session_id: "c" }), sess({ session_id: "f", state: "DONE", bucket: "done" })], { claude: 0, codex: 0 });
  assert.match(idle, /<span class="sum-none">nothing active<\/span>/);
  // 远端的未知状态名：单独一颗 ⁇，不并进别的颜色
  assert.match(ext.renderSummary([sess({ session_id: "x", state: "WEIRD", __remote: true })]), /k-other/);
});

test("顶栏摘要：圆点颜色和行上同一个状态的圆点一致，窄面板只藏词", () => {
  const pairs: Array<[string, RegExp]> = [
    ["k-AWAIT_PERM", /\.s-AWAIT_PERM td\.state \{ color: (#[0-9a-f]+);/],
    ["k-TAKEOVER", /tr\.s-row\.asking td\.state \{ color: (#[0-9a-f]+);/],
    ["k-RUN", /\.s-RUN\s+td\.state \{ color: (#[0-9a-f]+);/],
    ["k-unread", /td\.state \.dot\.unread \{ background: (#[0-9a-f]+);/],
  ];
  for (const [k, re] of pairs) {
    const row = SRC.match(re)?.[1];
    assert.ok(row, `行上 ${k} 对应的颜色规则没抠到`);
    assert.match(SRC, new RegExp(`\\.${k} \\.sum-dot \\{ background: ${row};`), `${k} 的圆点要和行上同色`);
  }
  const m380 = SRC.match(/@media \(max-width: 380px\) \{[\s\S]*?\n  \}/)![0];
  assert.match(m380, /\.sum-lbl \{ display: none; \}/, "窄面板藏词、留圆点和数");
  assert.doesNotMatch(SRC, /h2 \.h2-txt \{[^}]*opacity/, "opacity 会把摘要里的彩色圆点一起压暗");
});

test("分组头的数画成主题徽章，同官方侧边栏", () => {
  assert.match(SRC, /tr\.group-header \.grp-count \{ background: var\(--vscode-badge-background[^;]*; color: var\(--vscode-badge-foreground/);
  assert.doesNotMatch(SRC, /class="grp-count">\(/, "不再带括号");
});

// ── 认 tab（接线）与未读的端到端 ─────────────────────────────────────────────

function useTabs(...groups: Array<Array<{ label: string; active?: boolean }>>) {
  ctl.tabGroups = groups.map((tabs, gi) => ({
    isActive: gi === 0,
    tabs: tabs.map((t) => ({ label: t.label, isActive: !!t.active,
                             input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") })),
  }));
}

test("认 tab：只认 Claude 的面板；第一组的活动 tab 是焦点", () => {
  useTabs([{ label: "甲", active: true }], [{ label: "乙", active: true }]);
  ctl.tabGroups[1].tabs.push({ label: "乙", isActive: false, input: new TabInputWebview("markdown.preview") });
  const b = ext.computeBindings([here({ session_id: "a", title: "甲" }), here({ session_id: "b", title: "乙" })]);
  assert.deepEqual(b.get("a"), { label: "甲", k: 1, visible: true, focused: true });
  assert.deepEqual(b.get("b"), { label: "乙", k: 1, visible: true, focused: false },
    "别的编辑器组里的活动 tab 看得见但不是焦点；markdown 预览不算 Claude 的 tab");
  ctl.tabGroups = [];
});

test("端到端：在后台 tab 里跑完 → 未读；切回去 → 清", () => {
  const box: { v: unknown } = { v: [] };
  const tr = new UnreadTracker(new UnreadStore({
    get: <T>() => box.v as T,
    update: (_k: string, v: unknown) => { box.v = v; return Promise.resolve(); },
  }), 60000);
  ext.setUnreadTracker(tr);
  try {
    const row = (cli: string) => here({ session_id: "s1", title: "后台那个", cli_status: cli,
                                        state: cli === "busy" ? "RUN" : "TAKEOVER" });
    useTabs([{ label: "前台这个", active: true }, { label: "后台那个" }]);
    ext.updateUnread({ sessions: [row("busy")] });
    ext.updateUnread({ sessions: [row("idle")] });
    assert.equal(ext.dotSpec(row("idle")).cls, "dot unread");
    useTabs([{ label: "前台这个" }, { label: "后台那个", active: true }]);
    ext.updateUnread({ sessions: [row("idle")] });
    assert.equal(ext.dotSpec(row("idle")).cls, "dot idle", "切到它的 tab，未读当场清掉");
  } finally {
    ext.setUnreadTracker(undefined);
    ctl.tabGroups = [];
  }
});
