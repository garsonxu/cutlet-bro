// 会话行的原生右键菜单（`webview/context` 贡献点）。
//
// 背景：看板是 webview，用户在会话行上右键看到的 Cut/Copy/Paste 是**宿主给 webview 的
// 默认菜单**，而整行 `user-select: none`，那个 Copy 什么都复制不到。改成挂
// `data-vscode-context` + 贡献一条「复制会话 ID」，窄窗口下不用开 uuid 列也能拿到 UUID。
//
// 这套断言守的东西分两类，**第二类才是重点**：
//   ① 声明面（属性内容 / when 表达式 / 两份 nls）—— 三行自明的数据，本来不太会坏。
//   ② **接线面**（命令真的被注册了、属性真的挂在 <tr> 开标签上）—— 唯一会坏的地方。
//      同仓 collab-context.test.ts 的文件头逐字记着这个教训：「被测的是三行自明的
//      代数，没被测的接线才是唯一会坏的地方」。⑤⑦⑧ 是照它的范式写的。
//
// 尤其 ⑦：它不点名任何一条命令，只断言**声明面的 id 集合 === 接线面的 id 集合**。
// 以后谁加了菜单项忘了注册（或删了注册忘了删声明），不用再写第二条断言就会红 ——
// 这是本文件里唯一一条会随项目生长而继续起作用的断言。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();

// 显式给全八项，别吃默认 —— 两个理由：
//  ① 列配置的默认值将来变了，不该让本套测试红；
//  ② 断言⑧（ncols 不变量）需要尽可能多的列真的被渲染出来。visibleCols() 对
//     branch/project/mem/cpu 有**自动隐藏**（全表同值、或没有 live 会话就不渲染），
//     所以光设 columns 还不够，夹具那边还要把 git_branch / project_dir 造得互不相同。
ctl.config["columns"] = ["branch", "project", "uuid", "mem", "cpu", "total", "ctx", "ago"];
const ext = loadExtension();

const ROOT = findExtensionRoot();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const CMD = "cutletBro.copySessionId";

/** package.json 里 view 的 id —— 不写第二份 'cutletBro.view' 字面量（同 ⑤ 的做法）。
 *  面板里不止看板一个视图（0.23.0起「待接手」树形视图排在它前面），按类型取看板那个 webview。 */
const VIEW_ID: string = pkg.contributes.views.cutletBroPanel.find((v: { type?: string }) => v.type === "webview").id;

let n = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `11111111-2222-3333-4444-00000000000${n}`,
    title: `t${n}`, state: "TAKEOVER", bucket: "ready",
    // branch / project 逐行不同，否则 visibleCols() 的自动隐藏会把这两列摘掉
    project_dir: `-w-repo${n}`, cwd: `/w/repo${n}`, git_branch: `br${n}`,
    mem_mb: null, rss_mb: 10, cpu_pct: 1, pid: 100 + n, mtime: Date.now() / 1000,
    total_tokens: 1000, ctx_tokens: 500, ctx_pct: 5,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[]) => ({ usage: null, wsl: null, sessions });

// renderRow 直接调时要手喂一个 Cols（visibleCols() 未导出）—— 同 board-sections.test.ts 的做法。
// 只有 ①② 用它；⑥⑧ 走 renderTable，那条路会自己调 visibleCols() 读上面设的 columns 配置。
const COLS = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
               total: false, ctx: false, ago: false, ncols: 2 };

/** extension.ts 里 esc() 的逆运算，也是 innerHTML 实际会做的事。
 *
 *  **esc() 没有 export**，所以这里只能手写一份，两边没有编译期链接 ——
 *  **改 esc() 必须同步改这里**。
 *
 *  `&amp;` 必须放在最后一步：先替它的话 `&amp;quot;` 会先变成 `&quot;`、
 *  再被下一步变成 `"`，凭空多解一层。 */
const unesc = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** 取出属性值本身。**不能拿整行 HTML 当 raw** —— 断言② 会因为行里别处
 *  （被转义过的 title 等）随便一个 `&amp;` 而恒成立，断言还在、保护没了。
 *
 *  `[^"]*` 是可证明成立的：esc() 把 `"` 转成了 `&quot;`，属性值里不可能有裸双引号。 */
function ctxAttr(html: string): string {
  const m = html.match(/data-vscode-context="([^"]*)"/);
  assert.ok(m, "会话行上没有 data-vscode-context —— 右键菜单整条链的挂点没了");
  return m[1];
}

test("① 行上的 context 属性带 preventDefaultContextMenuItems 与本行 sessionId", () => {
  const s = sess();
  const raw = ctxAttr(ext.renderRow(s, COLS));
  const ctx = JSON.parse(unesc(raw));
  assert.equal(ctx.preventDefaultContextMenuItems, true,
    "少了这个键，Cut/Copy/Paste 三项不会被干掉（它们在宿主里挂同一个 when）");
  assert.equal(ctx.sessionId, s.session_id);
  assert.equal(ctx.webviewSection, "session");
});

test("② 属性值确实经过转义（拿掉 esc() 要红）", () => {
  const s = sess();
  const raw = ctxAttr(ext.renderRow(s, COLS));
  // 拿掉 esc() 后 raw 里是裸引号、JSON.parse 直接成功，断言① 仍会绿 —— 这条专门堵它。
  assert.notEqual(raw, unesc(raw), "属性值没被转义 —— esc() 被拿掉了？");
});

test("③ webview/context 的 when 同时限定 webviewId 与 webviewSection", () => {
  const items = pkg.contributes.menus["webview/context"];
  const it = items.find((x: { command: string }) => x.command === CMD);
  assert.ok(it, "webview/context 里没有这条命令");
  assert.ok(it.when.includes(`webviewId == '${VIEW_ID}'`),
    "没限定 webviewId：协作树那个独立 webview 会一起吃到这条菜单");
  assert.ok(it.when.includes("webviewSection == 'session'"),
    "没限定 webviewSection：右键顶栏/空白区也会冒出这条菜单");
});

test("④ 命令面板里被藏起来，且两份 nls 都有 key", () => {
  const cp = pkg.contributes.menus.commandPalette;
  const it = cp.find((x: { command: string }) => x.command === CMD);
  assert.ok(it, "commandPalette 里没挡它");
  assert.equal(it.when, "false",
    "不挡的话 Ctrl+Shift+P 会多一条，点了入参是 undefined → 静默 return → 点了没反应");
  for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
    const nls = JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));
    assert.ok(nls["cmd.copySessionId"], `${f} 缺 cmd.copySessionId`);
    assert.ok(nls["ext.displayName"], `${f} 缺 ext.displayName（category 用它）`);
  }
});

test("⑤【接线】命令真的被注册了", () => {
  const js = fs.readFileSync(path.join(ROOT, "out", "extension.js"), "utf8");
  // id 从 package.json 读出来拼，不写第二份字面量（否则改名两处一起漂）。
  assert.ok(js.includes(`registerCommand("${CMD}"`),
    "声明了但没注册 —— 菜单点了什么都不会发生，而 ③④ 照样绿");
});

test("⑤′ 标为已读 / 标为未读（0.10.0）：只在本机行出现、二选一、命令面板藏掉、真注册了", () => {
  const js = fs.readFileSync(path.join(ROOT, "out", "extension.js"), "utf8");
  const ctxItems = pkg.contributes.menus["webview/context"];
  const cp = pkg.contributes.menus.commandPalette;
  for (const [cmd, flag] of [["cutletBro.markRead", "cutletUnread"], ["cutletBro.markUnread", "!cutletUnread"]]) {
    const it = ctxItems.find((x: { command: string }) => x.command === cmd);
    assert.ok(it, `webview/context 里没有 ${cmd}`);
    assert.ok(it.when.includes(`webviewId == '${VIEW_ID}'`) && it.when.includes("webviewSection == 'session'"));
    assert.ok(/\bcutletLocal\b/.test(it.when), `${cmd} 没限定本机行 —— 远端行的未读不在本机算`);
    assert.ok(it.when.split("&&").map((x: string) => x.trim()).includes(flag),
      `${cmd} 的 when 要带 ${flag}，两条才是二选一`);
    assert.equal(cp.find((x: { command: string }) => x.command === cmd)?.when, "false", `${cmd} 要从命令面板藏掉`);
    assert.ok(js.includes(`registerCommand("${cmd}"`), `${cmd} 声明了但没注册`);
  }
  for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
    const nls = JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));
    assert.ok(nls["cmd.markRead"] && nls["cmd.markUnread"], `${f} 缺标已读 / 标未读的文案`);
  }
});

test("⑥【挂载位置】属性挂在每个 <tr> 开标签上，不是挂在祖先或 <td> 上", () => {
  const rows = [sess(), sess(), sess()];
  const b = board(rows);
  // 夹具别缩水：只放 1 行的话属性挪到 <table> 也是 1、1===1 照样绿；缩到 0 更是空转成立。
  assert.equal(b.sessions.length, 3);
  const html = ext.renderTable(b);
  // `<tr\b[^>]*` 钉住**行开标签**。只搜裸 data-vscode-context 的话，属性挂到每行某个
  // <td> 上时计数依然是 3、断言绿，而右键落在行内 <td> 之外的 padding 上就退回默认菜单
  // —— 最难复现的那种半死状态。（`[^>]` 匹配换行，开标签跨两行也吃得到。）
  const n2 = (html.match(/<tr\b[^>]*data-vscode-context=/g) || []).length;
  assert.equal(n2, 3, "带 context 的行开标签数 ≠ 会话行数");
});

test("⑦【防积木】声明的命令 id 集合 === 注册的命令 id 集合", () => {
  const js = fs.readFileSync(path.join(ROOT, "out", "extension.js"), "utf8");
  const decl = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));
  // **正则必须带 `\(\s*"([^"]+)"`**：tsconfig 没开 removeComments，源码注释原样进产物，
  // 而本仓注释密度极高 —— 散文里写 registerCommand 时用反引号、不带括号，才不会误命中。
  // 也别用 grep -c 复算：tsc 把多条注册压在同一行，数行数会得到 3 而不是 5。
  const wired = new Set<string>(
    [...js.matchAll(/registerCommand\(\s*"([^"]+)"/g)].map((m) => m[1]));
  assert.ok(decl.size >= 6, "命令声明面为空 —— 读错文件了？");
  assert.deepEqual([...decl].sort(), [...wired].sort(),
    "声明面与接线面对不上：要么声明了没注册（死菜单项），要么注册了没声明（野命令）");
  // 失效方向安全：out/collabView.js 是独立文件不会被内联（out/extension.js 里是
  // require("./collabView")），所以将来命令改到 collabView.ts 注册时这条会**红**、
  // 不是静默放过 —— 到时改成扫两份产物即可。
});

test("⑦′「待接手」（0.46.0起是摘要行上的小签）：面板里只剩看板一个视图；原生树、它的两条命令、行尾菜单与三种登记颜色都退了，两份 nls 也不留键", () => {
  const panel = pkg.contributes.views.cutletBroPanel as Array<{ id: string; type?: string; initialSize?: number }>;
  assert.deepEqual(panel.map((v) => v.id), [VIEW_ID], "空的时候不占地方：面板里不再有「待接手」视图");
  assert.equal(panel[0].initialSize, undefined, "只剩一个视图，不用比例");
  const cmds = (pkg.contributes.commands as Array<{ command: string }>).map((c) => c.command);
  const palette = (pkg.contributes.menus.commandPalette as Array<{ command: string }>).map((c) => c.command);
  for (const cmd of ["cutletBro.locate", "cutletBro.todoOpen"]) {
    assert.ok(!cmds.includes(cmd) && !palette.includes(cmd), `${cmd} 随树形视图退了`);
  }
  assert.equal(pkg.contributes.menus["view/item/context"], undefined, "行尾菜单只给树用");
  assert.equal(pkg.contributes.colors, undefined, "三种登记颜色只给树的图标用；QuickPick 不画图标颜色");
  for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
    const nls = JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));
    for (const k of ["view.todoTitle", "cmd.locate", "cmd.todoOpen", "color.attention", "color.unread", "color.doneUnread"]) {
      assert.ok(!(k in nls), `${f} 还留着 ${k}`);
    }
  }
});

test("⑧【ncols 不变量】colspan 的值 === 表头列数", () => {
  // 至少一个**命名分组**：没有分组时 renderTable 走扁平分支、整份 HTML 零个 colspan。
  const b = board([sess({ group: "g1", group_id: "gid1" }), sess(), sess()]);
  const html = ext.renderTable(b);
  // `<th\b` 不是 `<th>`：今天 10 个 <th> 全是裸的，两种写法都对；但这条要防的正是
  // 「有人加了一列」，而新列很可能写成 <th class="num">（同一行的 <td class="num">
  // 就是这么写的）——那时 /<th>/g 数不到它，**忘了加进 ncols 数组的情形会假绿**。
  const th = (html.match(/<th\b/g) || []).length;
  const m = html.match(/colspan="(\d+)"/);
  assert.ok(m, "没渲染出带 colspan 的组头 —— 夹具里没有命名分组？");
  assert.equal(Number(m[1]), th,
    "ncols 与表头列数脱钩 —— 宽屏一切正常，只有展开 agent 或折叠分组时才错位");
});


test("agent行保留本机权限，只隐藏标为未读；缺字段仍可标", () => {
  const menu = pkg.contributes.menus["webview/context"].find((x: { command: string }) => x.command === "cutletBro.markUnread");
  assert.ok(menu.when.split("&&").map((x: string) => x.trim()).includes("!cutletAgent"));
  for (const handler of ["agent", "human", undefined]) {
    const ctx = JSON.parse(unesc(ctxAttr(ext.renderRow(sess({ handler }), COLS))));
    assert.equal(ctx.cutletLocal, true);
    assert.equal(ctx.cutletAgent, handler === "agent");
  }
});


test("resource cells distinguish unsampled values, measured zero, exited and remote rows", () => {
  const cols = { ...COLS, mem: true, cpu: true };
  for (const source of ["codex", "claude", "dsh"]) {
    for (const missing of [null, undefined]) {
      const html = ext.renderRow(sess({ source, rss_mb: missing, cpu_pct: missing }), cols);
      assert.match(html, />\?<\/td>/);
      assert.match(html, />…<\/td>/);
      assert.doesNotMatch(html, />0MB<|>0\.0%<|NaN/);
    }
  }
  const zero = ext.renderRow(sess({ rss_mb: 0, cpu_pct: 0 }), cols);
  assert.match(zero, />0MB<\/td>/);
  assert.match(zero, />0\.0%<\/td>/);
  const exited = ext.renderRow(sess({ pid: 0, rss_mb: null, cpu_pct: null }), cols);
  assert.equal((exited.match(/>—<\/td>/g) || []).length, 2);
  const remote = ext.renderRow(sess({ __remote: true, rss_mb: null, cpu_pct: null }), cols);
  assert.doesNotMatch(remote, />\?<\/td>|>…<\/td>|>—<\/td>/);
});
