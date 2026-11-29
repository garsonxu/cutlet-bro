// 未读与认 tab 的纯逻辑。
//
// 覆盖标签截断、标签比对、推断认领、未读存储与标记 / 清除，行为规格见 docs/CLEAN-ROOM.md。
// unread.ts 不 import vscode，这里也不装替身。
//
// 每条边界钉的都是与官方侧边栏一致的显示行为：这里红了，说明认 tab 或未读的行为变了。

import { test } from "node:test";
import { strict as assert } from "node:assert";

import {
  Binding, BindSession, DEFAULT_TAB_LABEL, TabInfo, UNREAD_CAP, UNREAD_KEY,
  UnreadStore, UnreadTracker, bindTabs, labelMatches, labelOf,
} from "../unread";

// ── 标签：截断与比对 ────────────────────────────────────────────────────────

test("labelOf：超过 25 个 UTF-16 码元截成前 24 个加「…」，空标题叫 Claude Code", () => {
  assert.equal(labelOf(""), DEFAULT_TAB_LABEL);
  assert.equal(labelOf(undefined), DEFAULT_TAB_LABEL);
  assert.equal(labelOf("x".repeat(25)), "x".repeat(25), "正好 25 不截");
  assert.equal(labelOf("x".repeat(26)), "x".repeat(24) + "…");
  const cjk = "一二三四五六七八九十".repeat(3);
  assert.equal(labelOf(cjk), cjk.slice(0, 24) + "…", "按码元数，CJK 不折算两列");
  // emoji 占两个码元：26 个码元 = 13 个 emoji，截到第 24 个码元 = 12 个 emoji（按码元截）
  assert.equal(labelOf("😀".repeat(13)), "😀".repeat(12) + "…");
});

test("labelMatches：全等、空白归一、「…」按前缀比", () => {
  assert.ok(labelMatches("鸡排哥会话状态同步", "鸡排哥会话状态同步"));
  assert.ok(labelMatches("a  b\tc", "a b c"), "两边先空白归一");
  const title = "看下teammate@example.com的chat dm，帮他批pr";
  assert.ok(labelMatches(labelOf(title), title), "截断的标签按前缀认回原标题");
  assert.ok(!labelMatches(labelOf(title), "看下teammate@example.com的c"), "标题正好等于前缀不算");
  assert.ok(!labelMatches("别的…", title));
  assert.ok(!labelMatches("…", title), "前缀为空不算");
  assert.ok(!labelMatches("", title) && !labelMatches(title, ""), "任一为空不算");
  assert.ok(!labelMatches("短", "短一点"), "没有「…」就必须全等");
});

// ── 认 tab：两步 ─────────────────────────────────────────────────────────────

const tab = (label: string, visible = false, focused = false): TabInfo => ({ label, visible, focused });
const sess = (sid: string, titles: string[], over: Partial<BindSession> = {}): BindSession =>
  ({ sid, titles, hosted: false, elsewhere: false, inPool: false, ...over });

test("宿主会话按标签认领，带上前台状态", () => {
  const b = bindTabs([tab("鸡排哥会话状态同步", true, true), tab("社区人数数据源切换")],
    [sess("a", ["鸡排哥会话状态同步"], { hosted: true }), sess("b", ["社区人数数据源切换"], { hosted: true })]);
  assert.deepEqual(b.get("a"), { label: "鸡排哥会话状态同步", k: 1, visible: true, focused: true });
  assert.deepEqual(b.get("b"), { label: "社区人数数据源切换", k: 1, visible: false, focused: false });
});

test("first_prompt 是第二个候选标题（候选依次是标题、首句）", () => {
  const b = bindTabs([tab("帮我查内网部署链为什么断了")],
    [sess("a", ["AI 起的名字", "帮我查内网部署链为什么断了"], { inPool: true })]);
  assert.equal(b.get("a")?.k, 1);
});

test("同名两个 tab、恰好两个候选：认领，但不知道哪个在前台", () => {
  const b = bindTabs([tab("继续吧", true), tab("继续吧")],
    [sess("a", ["继续吧"], { hosted: true }), sess("b", ["继续吧"], { hosted: true })]);
  assert.equal(b.get("a")?.k, 2);
  assert.equal(b.get("a")?.visible, undefined, "K=2 时前台未知 —— 不能拿来标或清未读");
  assert.equal(b.get("b")?.focused, undefined);
});

test("候选比 tab 多：整组放弃（撞名就不挑）", () => {
  const b = bindTabs([tab("继续吧")],
    [sess("a", ["继续吧"], { inPool: true }), sess("b", ["继续吧"], { inPool: true })]);
  assert.equal(b.size, 0);
});

test("宿主会话在侧边栏（没有 tab）+ 同名的恢复 tab 属于别人：整组放弃", () => {
  // 第一步：宿主会话 a 匹配，但 b（不在别处活着）也匹配 → 排他条件不满足；
  // 第二步：a 与 b 都在候选里，2 个对 1 个 tab → 放弃。认给 a 的话，a 跑完就被标未读，
  // 而你正在侧边栏里看着它。
  const b = bindTabs([tab("重构认证模块")],
    [sess("a", ["重构认证模块"], { hosted: true }), sess("b", ["重构认证模块"], { inPool: true })]);
  assert.equal(b.size, 0);
});

test("候选池外撞名也放弃（候选只有一个也不认）", () => {
  // b 在别的项目、本次也没经深链打开过，所以不在候选池里；但它可能正是这个恢复 tab 的主人。
  const b = bindTabs([tab("重构认证模块")],
    [sess("a", ["重构认证模块"], { hosted: true }), sess("b", ["重构认证模块"])]);
  assert.equal(b.size, 0);
});

test("在别处活着的会话不参与认领，也不算撞名", () => {
  const b = bindTabs([tab("重构认证模块", true)],
    [sess("a", ["重构认证模块"], { hosted: true }), sess("b", ["重构认证模块"], { elsewhere: true })]);
  assert.equal(b.get("a")?.k, 1);
  assert.ok(!b.has("b"));
});

test("「Claude Code」标签整组跳过；不在候选池里的会话不认", () => {
  const b = bindTabs([tab(DEFAULT_TAB_LABEL, true), tab("孤儿")],
    [sess("a", [DEFAULT_TAB_LABEL], { hosted: true }), sess("b", ["孤儿"])]);
  assert.equal(b.size, 0);
});

// ── 存储 ─────────────────────────────────────────────────────────────────────

/** globalState 的替身。`external` 模拟别的窗口在两次读写之间写了一份。 */
function memento(init: unknown = []) {
  const box: { v: unknown; writes: unknown[] } = { v: init, writes: [] };
  return {
    box,
    get<T>(key: string): T | undefined { assert.equal(key, UNREAD_KEY); return box.v as T; },
    update(key: string, value: unknown): PromiseLike<void> {
      assert.equal(key, UNREAD_KEY); box.v = value; box.writes.push(value); return Promise.resolve();
    },
  };
}

test("存储读法：只留非空字符串、去重、取最后 500 条", () => {
  const m = memento(["a", "", 3, "b", "a", null, "c"]);
  const st = new UnreadStore(m);
  assert.ok(st.has("a") && st.has("b") && st.has("c") && !st.has(""));
  const many = Array.from({ length: UNREAD_CAP + 10 }, (_, i) => `s${i}`);
  const st2 = new UnreadStore(memento(many));
  assert.ok(!st2.has("s0") && !st2.has("s9") && st2.has("s10") && st2.has(`s${UNREAD_CAP + 9}`));
});

test("标记满 500 按插入顺序删最早的；重复标记不挪位置（不是 LRU）", () => {
  const full = Array.from({ length: UNREAD_CAP }, (_, i) => `s${i}`);
  const m = memento(full);
  const st = new UnreadStore(m);
  assert.equal(st.set("s0", true), false, "已经是未读：不写");
  assert.equal(m.box.writes.length, 0);
  assert.equal(st.set("new", true), true);
  assert.ok(!st.has("s0"), "满了删最早插入的那个 —— s0 虽然刚被「重复标记」过，位置没挪");
  assert.ok(st.has("new") && st.has("s1"));
  assert.equal(st.set("new", false), true);
  assert.ok(!st.has("new"));
  assert.equal(st.set("new", false), false, "已经不是未读：不写");
});

test("写之前先重读：别的窗口写进去的不会被这边盖掉", () => {
  const m = memento(["a"]);
  const st = new UnreadStore(m);
  m.box.v = ["a", "b"];              // 另一个窗口在这之间标了 b
  st.set("c", true);
  assert.deepEqual(m.box.v, ["a", "b", "c"]);
});

// ── 追踪器：标记与清除 ───────────────────────────────────────────────────────

const GAP = 12000;
const one = (b: Partial<Binding> = {}): Map<string, Binding> =>
  new Map([["s", { label: "x", k: 1, visible: false, focused: false, ...b }]]);
const obs = (busy: boolean, hosted = true) => [{ sid: "s", busy, hosted }];
const tracker = (init: unknown = []) => {
  const m = memento(init);
  return { m, tr: new UnreadTracker(new UnreadStore(m), GAP) };
};

test("busy → 不 busy、tab 不可见：标未读", () => {
  const { tr } = tracker();
  tr.observe(obs(true), one(), 1000);
  assert.ok(tr.observe(obs(false), one(), 2000));
  assert.ok(tr.isUnread("s"));
});

test("跑完时 tab 可见、没认出 tab、K=2、不是本窗口起的：都不标", () => {
  for (const [label, b, hosted] of [
    ["可见", one({ visible: true }), true],
    ["没认出 tab", new Map<string, Binding>(), true],
    // bindTabs 给 K=2 的组不填前台状态；这里故意填上「不可见」，钉住追踪器自己也认 K
    ["K=2 前台未知", one({ k: 2, visible: false, focused: false }), true],
    ["不是本窗口起的", one(), false],
  ] as Array<[string, Map<string, Binding>, boolean]>) {
    const { tr } = tracker();
    tr.observe(obs(true, hosted), b, 1000);
    tr.observe(obs(false, hosted), b, 2000);
    assert.ok(!tr.isUnread("s"), label);
  }
});

test("一直 busy（中途弹权限框也算 busy）：不标", () => {
  const { tr } = tracker();
  tr.observe(obs(true), one(), 1000);
  tr.observe(obs(true), one(), 2000);
  assert.ok(!tr.isUnread("s"));
});

test("两次观察隔太久、或刚重播种：不拿旧值判转变", () => {
  const a = tracker();
  a.tr.observe(obs(true), one(), 1000);
  a.tr.observe(obs(false), one(), 1000 + GAP + 1);
  assert.ok(!a.tr.isUnread("s"), "搜索态期间不取数、取数失败 —— 中间发生了什么不知道");
  const b = tracker();
  b.tr.observe(obs(true), one(), 1000);
  b.tr.reseed();
  b.tr.observe(obs(false), one(), 2000);
  assert.ok(!b.tr.isUnread("s"), "退出搜索时重播种");
});

test("本次运行标的：tab 一变可见就清", () => {
  const { tr } = tracker();
  tr.observe(obs(true), one(), 1000);
  tr.observe(obs(false), one(), 2000);
  assert.ok(tr.applyClears(one({ visible: true })));
  assert.ok(!tr.isUnread("s"));
});

test("别处来的标记（重载前标的）：只可见不清，变成焦点才清", () => {
  const { tr } = tracker(["s"]);
  tr.applyClears(one({ visible: false, focused: false }));
  tr.applyClears(one({ visible: true, focused: false }));
  assert.ok(tr.isUnread("s"), "分屏里看得见但没聚焦：官方宿主只在 active+visible 时清");
  tr.applyClears(one({ visible: true, focused: true }));
  assert.ok(!tr.isUnread("s"));
});

test("启动时前台那个 tab 的未读会清（对应官方面板 restore 时的清除）", () => {
  const { tr } = tracker(["s"]);
  tr.applyClears(one({ visible: true, focused: true }));
  assert.ok(!tr.isUnread("s"));
});

test("焦点一直在它身上不重复清：你在看的时候手动标未读，标记留得住", () => {
  const { tr } = tracker();
  tr.applyClears(one({ visible: true, focused: true }));
  tr.mark("s", true);
  tr.applyClears(one({ visible: true, focused: true }));
  assert.ok(tr.isUnread("s"));
});

test("右键手动标已读 / 未读", () => {
  const { tr } = tracker();
  assert.ok(tr.mark("s", true));
  assert.ok(tr.isUnread("s"));
  assert.ok(tr.mark("s", false));
  assert.ok(!tr.isUnread("s"));
});

test("ids 先重读再给全量：别的窗口刚标的也在（自动归档要整份递给后端）", () => {
  const m = memento(["a"]);
  const store = new UnreadStore(m);
  m.box.v = ["a", "b"];                       // 别的窗口写进来的
  assert.deepEqual(store.ids(), ["a", "b"]);
  const got = store.ids();
  got.push("x");
  assert.deepEqual(store.ids(), ["a", "b"], "给的是副本，调用方改不到存储");
});


test("agent行跑完不记未读；人接手与旧后端缺字段仍按tab规则", () => {
  for (const handler of ["agent", "human", undefined] as const) {
    const { tr } = tracker();
    const seen = (busy: boolean) => [{ sid: "s", hosted: true, busy, handler }];
    tr.observe(seen(true), one(), 1000);
    tr.observe(seen(false), one(), 2000);
    assert.equal(tr.isUnread("s"), handler !== "agent");
  }
});

test("派出期间不保留忙帧；归人后的首帧不误记未读", () => {
  const { tr } = tracker();
  tr.observe([{ sid: "s", hosted: true, busy: true, handler: "human" }], one(), 1000);
  tr.observe([{ sid: "s", hosted: true, busy: true, handler: "agent" }], one(), 2000);
  tr.observe([{ sid: "s", hosted: true, busy: false, handler: "human" }], one(), 3000);
  assert.equal(tr.isUnread("s"), false);
});
