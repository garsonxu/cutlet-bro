// 窄面板（停靠到侧边）的响应式降级闸，与车道图（0.13.0）的列与圆点布局。
//
// 背景：面板停在底部时宽 ~1000px，标题看得清；一旦停到侧边就只剩 230–500px，而状态列
// 是死宽 7.5em，直接吃掉两成，标题被截到认不出是哪个会话。0.11.6 起 <=560px 藏状态【词】、
// 圆点浮到行首；0.13.0 车道图把这一套推到各个宽度：状态列 0 宽，圆点画在它那条车道上，
// 窄于 420px 再收 UUID 列，<=380px 收首末格的外侧内边距与车道起点。
//
// 这套断言守几件**回退了不会有任何症状**的事：
//   ① 状态词必须包在 <span class="st-txt"> 里。它今天看着像多余的一层 ——
//      「直接 ${label} 拼进去不就行了」—— 但 CSS 只能藏元素、藏不了裸文本节点，
//      拆掉这层包裹，状态词就藏不掉。
//   ② @media 块必须排在被它覆盖的基础规则**之后**。媒体查询不加特异性，同特异性靠源码顺序
//      定胜负 —— 把它挪到基础规则前面，降级静默失效。这条是纯源码顺序的约束，只能源码级地守。
//
// 还顺带钉住圆点上的 title：状态词藏起来之后，圆点颜色是**有歧义**的
//（红 = 已中断/卡住、橙 = 无响应/接管，各两态同色），tooltip 和字形是兜底。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];          // 只留 state/title 两列，断言围着它俩转
const ext = loadExtension();

const COLS = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
               total: false, ctx: false, ago: false, ncols: 2 };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid1", title: "t1", state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: Date.now() / 1000,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}

const SRC = fs.readFileSync(
  path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

/** 从源码里读设计比例。
 *
 * **为什么不在测试里抄一份常量**：抄了就是第二个 SSOT —— 改 FLEX_RATIO 时测试会红，
 * 而红的原因不是"归一化坏了"，只是"两处常量没同步"。那种红是税不是信号。
 * 这里读源码，测试守的就变成**归一化这件事本身**：无论设计比例是多少，
 * 输出都必须是它按比例映射到 100% 的结果。 */
function flexRatio(): { title: number; branch: number; proj: number } {
  const m = SRC.match(/const FLEX_RATIO = \{ title: (\d+), branch: (\d+), proj: (\d+) \};/);
  assert.ok(m, "源码里找不到 FLEX_RATIO —— 归一化测试失去依据");
  return { title: +m![1], branch: +m![2], proj: +m![3] };
}

const pctOf = (g: string, col: string) =>
  Number(g.match(new RegExp(`c-${col}" style="width:([\\d.]+)%`))![1]);

test("会话行：状态词包在 .st-txt 里（裸文本节点 CSS 藏不掉）", () => {
  const html = ext.renderRow(sess(), COLS);
  assert.match(html, /<span class="st-txt">[^<]+<\/span>/,
    "状态词没包 .st-txt —— 窄屏降级会静默失效");
});

test("会话行：圆点带 title，窄屏藏词后还能悬浮读出状态", () => {
  const html = ext.renderRow(sess(), COLS);
  // 圆点 class 是 dot / dot hollow，title 里应是那一行的状态词
  const m = html.match(/<span class="dot[^"]*" title="([^"]+)"><\/span>/);
  assert.ok(m, "圆点上没有 title —— 窄屏下状态就真的读不出来了");
  // tooltip 以状态词开头；后面可能跟「 · 开在哪」或「 · 没有进程」（0.14.1）
  assert.match(html, new RegExp(`<span class="st-txt">${m![1].split(" · ")[0]}</span>`),
    "圆点 tooltip 和状态词对不上");
});

test("agent 行：同一套（.adot 带 title + 词包 .st-txt）", () => {
  const html = ext.renderAgentRows("sid1", 2, {
    agents: [{ id: "a1", type: "Explore", desc: "d", state: "RUN",
               running: true, tokens: 1200 }],
  });
  assert.match(html, /<span class="adot [^"]*" title="[^"]+"><\/span>/);
  assert.match(html, /<span class="st-txt">[^<]+<\/span>/);
});

// —— 弹性列百分比归一化 —— 这一组守的是本轮的**主要**收益。
// 现象：table-layout:fixed 下，百分比列拿走自己那份，剩余空间整份归定宽列。
// 所以 50/22/20 这套写死的百分比一旦隐藏 branch/proj，空出的 42% 会被 7.5em 的
// 状态列吞掉（实测 488px 面板 state=240/title=240，状态列白占半屏）。
test("列宽：只剩 state/title 时，标题百分比归一化到 100%", () => {
  const g = ext.colgroup(COLS);
  assert.match(g, /class="c-title" style="width:100\.00%"/,
    "标题没吃满剩余份额 —— 空出来的百分比又会被定宽的状态列吞掉");
});

test("列宽：全列可见时归一化是恒等变换（保持源码里的设计比例）", () => {
  const g = ext.colgroup({ ...COLS, branch: true, proj: true, ncols: 4 });
  const R = flexRatio();
  const sum = R.title + R.branch + R.proj;
  const [ti, br, pr] = ["title", "branch", "proj"].map((c) => pctOf(g, c));
  assert.ok(Math.abs(ti - (R.title / sum) * 100) < 0.01, "标题份额不等于按设计比例归一化的结果");
  assert.ok(Math.abs(br - (R.branch / sum) * 100) < 0.01, "分支份额同上");
  assert.ok(Math.abs(pr - (R.proj / sum) * 100) < 0.01, "项目份额同上");
  assert.ok(Math.abs(ti + br + pr - 100) < 0.01,
    "三列没加满 100%，剩余份额仍会漏给定宽的状态列");
});

test("列宽：只隐藏其中一条弹性列也要归一化（部分配置不能漏）", () => {
  const g = ext.colgroup({ ...COLS, branch: true, ncols: 3 });
  const R = flexRatio();
  const sum = R.title + R.branch;          // proj 隐藏，只在这两列间重新分配
  const [ti, br] = ["title", "branch"].map((c) => pctOf(g, c));
  assert.ok(Math.abs(ti - (R.title / sum) * 100) < 0.01, "隐藏 proj 后标题没吃满应得份额");
  assert.ok(Math.abs(ti + br - 100) < 0.01, "两列没加满 100%");
});

test("CSS：百分比不许搬回样式表（搬回去就又写死了）", () => {
  assert.doesNotMatch(SRC, /col\.c-title\s*\{\s*width:\s*[\d.]+%/,
    "c-title 的百分比回到 CSS 里了 —— 它必须按可见列在 colgroup() 里算");
  assert.doesNotMatch(SRC, /col\.c-branch\s*\{\s*width:\s*[\d.]+%/);
  assert.doesNotMatch(SRC, /col\.c-proj\s*\{\s*width:\s*[\d.]+%/);
});

// 这条**故意钉死具体值**，与本文件其余"守意图不守实现"的原则相反，理由是它 load-bearing：
// 状态列的死宽是**别的设计决策的依据**。2026-09-02 给 done 行加"← 原状态"时实测，
// "done ← ready" 需要 119px，放进状态列会被 overflow:hidden 静默裁掉，正因如此那个徽章
// 才改挂到标题格。有人把这个值调大到 119px 以上，那次权衡就悄悄失效了（徽章塞回状态列也不会红）。
// 0.11.6 删了勾选圈，7.5em（98px）-> 6.3em（≈82px）：最宽的「broken ?」连左右内边距约 79px。
// 真要改：连同 renderRow 里那段注释和 .prev-state 的落位一起重新论证。
test("CSS：状态列各宽度都是 0 宽（0.13.0 车道图）：状态由圆点和字形说，.prev-state 只能挂在标题格", () => {
  assert.match(SRC, /\n  col\.c-state  \{ width: 0; \}/, "状态列的基础宽度不是 0");
  assert.doesNotMatch(SRC, /col\.c-state\s*\{\s*width:\s*[\d.]+em/,
    "状态列又有宽度了 —— 0.13.0 起状态文字列去掉，圆点画在车道上");
});

test("CSS：状态词各宽度都藏、状态格不留内边距，藏的是词不是整格；UUID 列窄于 420px 收起；380px 收首末格与车道起点", () => {
  // 两个空格缩进 = 基础规则（媒体查询里的是四个空格）
  assert.match(SRC, /\n  td\.state \.st-txt, td\.state \.st-blind \{ display: none; \}/, "状态词没在基础规则里藏掉");
  assert.match(SRC, /\n  table tr > td\.state, table tr > th\.th-state \{ padding: 0; \}/,
    "状态格内边距没清 —— 0 宽的列照样占 8px，所有标题右移");
  assert.doesNotMatch(SRC, /td\.state \{ display: none/, "藏的是词，不是整个状态格 —— 圆点住在里面");
  const m420 = SRC.match(/@media \(max-width: 420px\) \{[\s\S]*?\n  \}/);
  assert.ok(m420, "420px 那级（收 UUID 列）没了");
  assert.match(m420![0], /col\.c-uuid \{ width: 0; \}/);
  assert.match(m420![0], /table tr > td\.uuid, table tr > th\.th-uuid \{ padding: 0; font-size: 0; \}/);
  const m380 = SRC.match(/@media \(max-width: 380px\) \{[\s\S]*?\n  \}/);
  assert.ok(m380, "380px 那级降级没了");
  assert.match(m380![0], /tr > th:first-child, tr > td:first-child \{ padding-left: 4px; \}/,
    "380px 这级要把首格外侧内边距收到 4px");
  assert.match(m380![0], /tr > th:last-child, tr > td:last-child \{ padding-right: 4px; \}/,
    "380px 这级要把末格外侧内边距收到 4px");
  assert.match(m380![0], /#board \{ --x0: 4px; \}/, "车道起点跟着首格内边距收 4px");
});

test("配色：常态 TAKEOVER 的状态文字不上色（占 95%，涂了等于没涂）", () => {
  assert.doesNotMatch(SRC, /\.s-TAKEOVER\s+td\.state \{[^}]*color:/,
    "TAKEOVER 又被上色了 —— 它是 95% 的常态，上色会把真异常淹掉");
});

// ── 0.10.0：圆点的形状说「开在哪」。src/test 里没有解析 CSS 层叠的工具，
// 所以下面几条是**结构性**断言：守住「圆点的不透明度只由它自己的类决定」这件事本身。
// 第二轮复核实测过那个乘法：压暗写在 tr / td.state 上时，冷行的橙点剩 0.3、环几乎看不见。

/** 样式表里每条规则的（选择器各分支, 声明）。只取 renderShell 那段 <style>。 */
function cssRules(): Array<{ sels: string[]; decl: string }> {
  const i = SRC.indexOf("function renderShell()");
  const css = SRC.slice(SRC.indexOf("<style>", i), SRC.indexOf("</style></head><body>", i))
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ sels: string[]; decl: string }> = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // 只按括号外的逗号拆：:where(a, b) 是一个分支（0.14.2）
    out.push({ sels: m[1].split(/,(?![^()]*\))/).map((x) => x.trim()).filter(Boolean), decl: m[2] });
  }
  return out;
}

test("圆点：没有任何规则给会话行或状态格本身设 opacity（只许压文字）", () => {
  // 这几种行里没有 .dot：组头、agent 展开行、空表占位。远端数据过期的 tr.stale 是**有意**整行压暗
  // （那一行的数据本身就旧了，圆点也该一起淡），单独放行。
  const exempt = /group-header|agent-row|none-active|tr\.stale/;
  const bad: string[] = [];
  for (const r of cssRules()) {
    // 只管**压暗**的：选中行那条 `tr.sel td { opacity: 1 !important }` 是复位，不算
    const op = /opacity:\s*([0-9.]+)/.exec(r.decl);
    if (!op || Number(op[1]) >= 1) continue;
    for (const sel of r.sels) {
      if (exempt.test(sel)) continue;
      const last = sel.split(/\s+/).pop() || "";
      if (/^tr(\.|:|\[|$)/.test(last) || /^td\.state(:|$)/.test(last) || /^td$/.test(last)) bad.push(sel);
    }
  }
  assert.deepEqual(bad, [], "这些规则压在圆点的祖先上，会把圆点自己的类定的不透明度一路乘下去");
});

/** 选择器的优先级 [id, 类/属性/伪类, 元素]。:where(...) 整段算 0，够核本表用到的写法。 */
function specificity(sel: string): number[] {
  let x = sel.replace(/:where\([^)]*\)/g, " ");
  const a = (x.match(/#[\w-]+/g) || []).length;
  x = x.replace(/#[\w-]+/g, " ");
  const b = (x.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g) || []).length;
  x = x.replace(/\.[\w-]+|\[[^\]]*\]|::?[\w-]+/g, " ");
  return [a, b, (x.match(/[a-zA-Z][\w-]*/g) || []).length];
}

test("行底色的叠放次序：plan行紫底 < 选中 < 悬停，块里的行也亮得出来（0.14.2；0.28.0删了上下游蓝底）", () => {
  const rules = cssRules();
  const at = (sel: string) => {
    const i = rules.findIndex((r) => r.sels.includes(sel) && /background:/.test(r.decl));
    assert.ok(i >= 0, `找不到给 ${sel} 设底色的规则`);
    return { sel, i, sp: specificity(sel) };
  };
  const wins = (hi: ReturnType<typeof at>, lo: ReturnType<typeof at>) => {
    const d = hi.sp.map((v, k) => v - lo.sp[k]).find((v) => v !== 0);
    return d === undefined ? hi.i > lo.i : d > 0;
  };
  const band = at("#board :where(tr.lane-proj.open)");
  const layers = [band, at("#board tr.sel"),
    at("#board tr[data-link]:hover"), at("#board tr.lane-pill:hover"), at("#board tr.lane-proj:hover")];
  for (let h = 1; h < layers.length; h++) {
    for (let l = 0; l < Math.min(h, 2); l++) {
      assert.ok(wins(layers[h], layers[l]), `${layers[h].sel} 要压过 ${layers[l].sel}`);
    }
  }
  // 别再有一条更具体的紫底规则把上面的次序盖掉（0.14.1 的 #board tr.lane-band 就是这样）
  const stray = rules.flatMap((r) => /background:/.test(r.decl) ? r.sels : [])
    .filter((x) => /tr\.lane-(band|proj\.open)$/.test(x) && x !== band.sel);
  assert.deepEqual(stray, []);
  // 0.15.5 方案A：plan里的会话行不铺紫底，只有展开的plan那一行铺（两个展开的plan挨着时紫底连成一片）
  const bandBg = rules.flatMap((r) => /background:/.test(r.decl) ? r.sels : []).filter((x) => /lane-band/.test(x));
  assert.deepEqual(bandBg, [], "plan里的会话行又铺上了底色");
  // 0.28.0：悬停一行不再给上下游铺底色
  assert.deepEqual(rules.flatMap((r) => r.sels).filter((x) => /lane-hl/.test(x)), [], "上下游蓝底又回来了");
});

test("圆点：所有圆点规则都以 td.state .dot 开头（裸写 .dot.unread 优先级输给基础规则）", () => {
  const bad = cssRules().flatMap((r) => r.sels)
    .filter((sel) => /(^|[\s.])dot\b/.test(sel) && !/\badot\b/.test(sel) && !/td\.state \.dot/.test(sel));
  assert.deepEqual(bad, []);
});

test("圆点：旧的按状态写的灰点规则删掉了（它会把未读的橙点压成 40% 灰）", () => {
  const sels = cssRules().flatMap((r) => r.sels);
  assert.ok(!sels.some((x) => /s-TAKEOVER[^,]*\.dot|s-PENDING[^,]*\.dot/.test(x)),
    "灰点要由圆点函数输出 .dot.idle，不能再按状态写选择器");
  assert.ok(!sels.some((x) => /\.dot\.hollow/.test(x)), "hollow 已退役，空心环叫 .ring");
});

test("圆点：各类的声明与官方侧边栏一致（idle 次级前景色 40%、unread 橙、ring 透明描边）；没在跑的画灰环、不另设规则（0.14.1）", () => {
  const decl = (cls: string) => {
    const r = cssRules().find((x) => x.sels.includes(`td.state .dot.${cls}`));
    assert.ok(r, `找不到 td.state .dot.${cls}`);
    return r!.decl;
  };
  assert.match(decl("idle"), /descriptionForeground/);
  assert.match(decl("idle"), /opacity: \.4/, "官方 idle 是次级前景色 40% 不透明度");
  assert.match(decl("unread"), /#d97757/, "官方 unread 是 Claude 橙");
  assert.match(decl("unread"), /opacity: 1/);
  // 0.13.0 画成缩小一圈的暗点，8px 与 6px 只差 2 像素，看着像没对齐；0.14.1 起 dotSpec 给 ring idle，同停在别处
  assert.ok(!cssRules().some((x) => x.sels.includes("td.state .dot.none")), "没在跑的不再单设一条，走 ring + idle");
  assert.match(decl("ring"), /background: transparent/);
  assert.match(decl("ring"), /border: 1\.5px solid currentColor/);
});

test("配色：运行、等授权、提问框用与官方侧边栏一致的固定色值", () => {
  const pick = (re: RegExp) => {
    const m = SRC.match(re); assert.ok(m, String(re)); return m![1].trim();
  };
  assert.equal(pick(/\.s-RUN\s+td\.state \{ color: ([^;]+);/), "#89d185", "官方 running");
  assert.equal(pick(/\.s-AWAIT_PERM td\.state \{ color: ([^;]+);/), "#3b82f6", "官方 waiting");
  assert.equal(pick(/tr\.s-row\.asking td\.state \{ color: ([^;]+);/), "#3b82f6",
    "提问框与等授权同为官方 waiting —— 同色同义");
});

test("配色：卡住?与无响应同用警告色；红只留给已中断；不用官方「未读」的橙", () => {
  const pick = (re: RegExp) => {
    const m = SRC.match(re); assert.ok(m, String(re)); return m![1].trim();
  };
  const quiet = pick(/\.s-THINKING_STALL td\.state \{ color: ([^;]+);/);
  const stuck = pick(/\.s-STALLED\s+td\.state \{ color: ([^;]+);/);
  const broken = pick(/\.s-INTERRUPTED td\.state \{ color: ([^;]+);/);
  assert.equal(stuck, quiet, "卡住? 与无响应是同一个意思（活着但安静得可疑），颜色该一样");
  assert.match(quiet, /editorWarning/);
  assert.doesNotMatch(quiet, /#d97757|charts-orange/i,
    "橙在官方侧边栏是「跑完了你还没看」，同一个颜色不能在两个面板上是两个意思");
  assert.match(broken, /errorForeground/, "已中断对应官方 failed");
  assert.notEqual(broken, quiet, "红一旦也给了卡住?，就分不清「确定坏了」与「可能卡了」");
});

test("配色：RUN 有颜色且不是暖色警示族（它是唯一不用你动手的活跃态）", () => {
  const m = SRC.match(/\.s-RUN\s+td\.state \{ color: ([^;]+); \}/);
  assert.ok(m, ".s-RUN 规则不见了");
  assert.doesNotMatch(m![1], /charts-yellow|charts-orange|charts-red|ansiYellow\b/,
    "RUN 落回暖色警示族 —— 它恰恰是唯一**不需要你动手**的活跃态");
});

// —— done 行显示「点 ✓ 前是什么状态」 ——
// 换掉原来那个绿 ✓ 角标：它是同一个事实的第三遍（分组标题 + 状态词 + 角标），
// 而 DONE 只有 manual_done 一个来源。real_state 里存着「你点 ✓ 那一刻它是什么」，
// 从来没显示过 —— 而那正是**误点时唯一能让你当场发现**的信息。
test("done 行：显示点 ✓ 前的状态，而不是再重复一遍 done", () => {
  const html = ext.renderRow(sess({ state: "DONE", manual_done: true, real_state: "RUN" }), COLS);
  assert.match(html, /<span class="prev-state"[^>]*>← [^<]+<\/span>/, "没渲染 .prev-state");
  assert.doesNotMatch(html, /done-badge/, "旧的 ✓ 角标还在 —— 说明是加了一层而不是换掉");
  const m = html.match(/<span class="prev-state"[^>]*>← ([^<]+)<\/span>/);
  assert.equal(m![1], "run", "显示的应是 real_state 的状态词（RUN → run）");
});

test("done 行：.prev-state 的 tooltip 带上撤销办法与归档线", () => {
  const html = ext.renderRow(sess({ state: "DONE", manual_done: true, real_state: "RUN" }), COLS);
  const m = html.match(/<span class="prev-state" title="([^"]+)"/);
  assert.ok(m, ".prev-state 没有 tooltip");
  assert.match(m![1], /run/, "tooltip 里没有原状态");
});

test("done 行：点 ✓ 时本来就停着的（ready / done）不画 ← ready，那是每行都有的零信息", () => {
  for (const real of ["TAKEOVER", "DONE"]) {
    const html = ext.renderRow(sess({ state: "DONE", manual_done: true, real_state: real }), COLS);
    assert.doesNotMatch(html, /prev-state/, `real_state=${real} 不该画`);
  }
  for (const real of ["AWAIT_PERM", "INTERRUPTED"]) {
    const html = ext.renderRow(sess({ state: "DONE", manual_done: true, real_state: real }), COLS);
    assert.match(html, /class="prev-state"/, `real_state=${real} 要画：误点时靠它当场发现`);
  }
});

test("非 done 行：不渲染 .prev-state", () => {
  assert.doesNotMatch(ext.renderRow(sess(), COLS), /prev-state/);
});

// .prev-state 必须挂在**标题格**：状态列是 table-layout:fixed 的死宽 6.3em(≈82px) 且
// overflow:hidden 无省略号，实测 "done ← ready" 要 119px，放那儿会被静默裁掉。
// 标题格是弹性列 + 既有徽章区（.wt / .mates / ↻），被挤时先省略标题文本、不丢信息。
test("done 行：.prev-state 在标题格里，不在死宽的状态格里", () => {
  const html = ext.renderRow(sess({ state: "DONE", manual_done: true, real_state: "RUN" }), COLS);
  const stateCell = html.match(/<td class="state">[\s\S]*?<\/td>/);
  assert.ok(stateCell, "状态格没了");
  assert.doesNotMatch(stateCell![0], /prev-state/,
    ".prev-state 跑回死宽状态格 —— 会被 overflow:hidden 静默裁掉");
  const titleCell = html.match(/<td class="title"[\s\S]*?<\/td>/);
  assert.ok(titleCell && /prev-state/.test(titleCell[0]), ".prev-state 不在标题格里");
});

test("配色：.prev-state 不抢眼（无颜色、不参与收缩）", () => {
  const m = SRC.match(/\.prev-state \{([^}]+)\}/);
  assert.ok(m, ".prev-state 样式没了");
  assert.doesNotMatch(m![1], /color:/, ".prev-state 被上了颜色 —— 它是注解不是状态");
  assert.match(m![1], /flex: 0 0 auto/, "没设 flex:0 0 auto，会跟着标题一起被压扁");
});

test("配色：三处「还在跑」必须同色（状态格 / agent 行圆点 / ▸N 角标）", () => {
  const pick = (re: RegExp) => {
    const m = SRC.match(re); assert.ok(m, String(re)); return m![1].trim();
  };
  const run = pick(/\.s-RUN\s+td\.state \{ color: ([^;]+);/);
  const adot = pick(/\.adot\.run \{ background: ([^;]+);/);
  const live = pick(/\.mates\.live \{ color: ([^;]+);/);
  assert.equal(adot, run, ".adot.run 与 .s-RUN 脱节 —— 同一件事显示成两种黄");
  assert.equal(live, run, ".mates.live 与 .s-RUN 脱节（源码注释写明它就是呼应 RUN 态）");
});

// 预算条与上下文占用是**同一档"用量告警"**，跟状态色是两套体系。
// 原断言钉死 charts-yellow，理由写的是"跟 RUN 同色只是巧合、别顺手一起改" ——
// 那个理由 2026-09-02 起已过期（RUN 换成绿了，不存在巧合）。现在守两条真不变量：
// 两处必须同色（它们是同一档），且不许跟 RUN 挂钩（那才是"被顺手改"的形态）。
test("配色：两处用量告警档同色，且不与状态色挂钩", () => {
  const pick = (re: RegExp) => {
    const m = SRC.match(re); assert.ok(m, String(re)); return m![1].trim();
  };
  const meter = pick(/\.meter-fill\.warn \{ background: ([^;]+);/);
  const ctx = pick(/td\.ctx \.ctx-warn \{ color: ([^;]+);/);
  assert.equal(meter, ctx, "同一档告警却用了两个颜色 —— 读者会以为是两回事");
  assert.match(meter, /yellow/i, "用量告警不是黄了？黄=警告是跨工具的通用约定，改之前想清楚");
  const run = pick(/\.s-RUN\s+td\.state \{ color: ([^;]+); \}/);
  assert.notEqual(meter, run, "告警档跟 RUN 同色 —— 多半是改 RUN 时顺手带上的");
});

// —— 顶栏（预算/CPU/内存/磁盘四条 bar）不许把整页顶出横向滚动条 ——
// .bar 没有 overflow:hidden，里面任何一个不可缩的 nowrap 元素撑破容器，都会让**整页**
// 出现横向滚动条，而且数值会滚到看不见的地方 —— 实测视口 <322px 必现。
// 下面两条守的是 flex 参数本身：改回去不会有任何测试变红、宽屏也毫无症状。
test("顶栏：次要信息的 flex-basis 必须是 0（不能是 auto）", () => {
  const m = SRC.match(/\.bar-dim \{([^}]*)\}/);
  assert.ok(m, ".bar-dim 规则不见了");
  assert.match(m![1], /flex:\s*1\s+1\s+0\s*;/,
    "basis 改回 auto 的话，次要信息会以完整内容宽参与收缩计算，"
    + "空间不足时把主数值一起拖下水（实测 488px 面板主数值差 0.3px 就被打省略号）");
});

test("顶栏：主数值可缩且自带省略号（否则整页横向滚）", () => {
  const m = SRC.match(/\.bar-val \{([^}]*)\}/);
  assert.ok(m, ".bar-val 规则不见了");
  assert.match(m![1], /flex:\s*0\s+1\s+auto\s*;/, "shrink 被改回 0 了 —— 会撑破整页");
  assert.match(m![1], /min-width:\s*0/);
  assert.match(m![1], /text-overflow:\s*ellipsis/);
});

test("顶栏：新会话按钮的文案包在 .btn-txt 里（窄屏要收成纯图标）", () => {
  assert.match(SRC, /codicon-add"><\/i><span class="btn-txt">/,
    "裸文本节点 CSS 藏不掉 —— 同 .st-txt 那条的教训");
  const m380 = SRC.match(/@media \(max-width: 380px\) \{[\s\S]*?\n  \}/)!;
  assert.match(m380[0], /#newSession \.btn-txt \{ display: none; \}/);
});

// 0.11.6 起进度条铺满整宽；0.11.12 起 token 条改回定长（owner：侧边栏拉宽时条跟着无限变长、
// 金额被推到很远）。资源行三根小条仍然铺满它那一行。
// 守四件事：token 条有长度上限（max-width），面板再宽也不跟着变长；basis 0 —— 条只分文字剩下的宽度，
// 不跟金额按比例分摊收缩（basis 写成 120px 时 300px 面板里金额被截 4px，实测）；grow 远大于 .bar-dim 的 1，
// 剩下的宽度先给条、条到顶才给小字；最窄有下限。
test("顶栏：token 条有长度上限、不随面板变宽，从不跟金额抢宽度", () => {
  const m = ruleBody(".meter");
  const f = m.match(/flex: (\d+) 1 0;/);
  assert.ok(f, "token 条不是「grow 1 0」的写法了（basis 必须是 0）：" + m);
  assert.ok(Number(f![1]) >= 100, "条的 grow 不比 .bar-dim 的 1 大两个数量级 —— 剩下的宽度会被小字分走一半，条到不了上限");
  const max = Number((m.match(/max-width: (\d+)px;/) || [])[1]);
  assert.ok(max >= 60 && max <= 160, `token 条上限 ${max}px —— 没有上限的话面板一宽它就跟着无限变长`);
  const min = Number((m.match(/min-width: (\d+)px;/) || [])[1]);
  assert.ok(min > 0 && min <= 30, `进度条最窄 ${min}px —— 太宽会在窄屏先把数值挤成省略号`);
  assert.match(ruleBody(".bar.res .meter"), /flex: 1 1 0;/, "资源行三根条不铺满了 —— 那一行右端会空一截");
});

test("顶栏：资源行三根条一样长，cpu 条的左缘和 token 条对齐，数字收在右边缘", () => {
  assert.match(SRC, /\n  \.bar\.res \.mini \{ display: contents; \}/,
    ".mini 自己当 flex 项的话，标签宽的那一项条就短，三根条不一样长");
  // cpu 是第一项：它的标签必须沿用基础 .bar-label 的定宽，间距沿用 .bar 的，条才和 token 条左缘对齐。
  assert.doesNotMatch(SRC, /\.bar\.res \{[^}]*gap/, ".bar.res 另设了间距 —— cpu 条的左缘会和 token 条错开");
  assert.doesNotMatch(SRC, /\n  \.bar\.res \.bar-label \{/, "资源行的标签整体改了宽度 —— 第一项要沿用 36px 定宽");
  assert.match(SRC, /\n  \.bar\.res \.mini \+ \.mini \.bar-label \{ flex: 0 0 auto; margin-left: \d+px; \}/);
  const v = ruleBody(".bar.res .bar-val");
  assert.match(v, /min-width: [\d.]+ch;/, "百分比不定宽的话，cpu 每拍一跳三根条就跟着伸缩");
  assert.match(v, /text-align: right;/, "最后一项的数字不右对齐，就收不到右边缘");
});

test("CSS：媒体查询必须排在被它覆盖的基础规则之后（同特异性，顺序定胜负）", () => {
  const baseCol = SRC.indexOf("col.c-state  { width: 0; }");
  const basePad = SRC.indexOf("tr > th:first-child, tr > td:first-child { padding-left: 8px; }");
  const baseX0 = SRC.indexOf("#board { position: relative; --x0: 8px;");
  const mq420 = SRC.indexOf("@media (max-width: 420px)");
  const mq380 = SRC.indexOf("@media (max-width: 380px)");
  assert.ok(baseCol > 0 && basePad > 0 && baseX0 > 0 && mq420 > 0 && mq380 > 0, "锚点找不着了");
  assert.ok(mq420 > SRC.indexOf("col.c-uuid   { width: 7em; }"), "420px 块跑到 col.c-uuid 前面去了，收不起来");
  assert.ok(mq380 > basePad, "380px 块跑到首末格内边距前面去了，覆盖不生效");
  assert.ok(mq380 > baseX0, "380px 块跑到车道起点前面去了，覆盖不生效");
});

// ——————————————— 窄屏字形（.st-icon）：圆点信息量不够的那一层补救 ———————————————
//
// 2026-09-06 被咬：屏幕上摆着 "Allow write to …? 1 Yes / 2 No" 的会话，看板那行是绿点，
// 用户据此以为不用管。当时圆点只有颜色 + 实/空心两维，而「该你动手」有五个状态、红橙各带
// 两态、TAKEOVER 干脆无色 —— 于是 v0.7.18 给九态各配了一个字形。
// 0.9.0 配色对齐官方之后每种颜色只剩一个意思，字形收窄到误读代价最高的例外上
// （等授权、提问框、已中断、卡住? / 无响应）：转圈图标把视线拉向最不需要你管的行，
// 铃铛挂在 95% 的行上等于没挂；而红绿色盲分不开绿「运行」与红「已中断」，字形是那几行
// 唯一不靠颜色的线索。
// 下面几条守的是**回退了不会有任何症状**的事：markup 少了字形、或 CSS 顺序反了，
// 宽屏一切正常，只有把面板拖窄的人才会发现，而那正是最不容易被复现的场景。

/** 从源码里读「该你动手」的状态名单。
 *
 * ⚠️ **不要遍历 `ext.STATE_ICON` 自己的 keys** —— 那样从表里删掉一个状态，循环就不再测它，
 * 断言静默失去覆盖（实测：摘掉 AWAIT_PERM 之后这条 markup 断言照绿，只有下面那条
 * 逐值断言逮到了）。要守的是「**这几个状态**必须有字形」，名单就得来自别处。
 * 同 flexRatio() 那条的理由：读源码，不抄第二份常量。 */
function needYouStates(): string[] {
  const m = SRC.match(/const NEED_YOU = new Set\(\[([^\]]+)\]\)/);
  assert.ok(m, "源码里找不到 NEED_YOU —— 字形覆盖测试失去依据");
  return m![1].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

/** 从源码里读「画字形的状态」。同 needYouStates() 的理由：读源码，不抄第二份常量。 */
function rowGlyphStates(): string[] {
  const m = SRC.match(/const ROW_GLYPH_STATES = new Set\(\[([^\]]+)\]\)/);
  assert.ok(m, "源码里找不到 ROW_GLYPH_STATES —— 字形覆盖测试失去依据");
  return m![1].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

const glyphOf = (html: string) =>
  html.match(/<span class="st-icon ([^"]+)" aria-hidden="true"><\/span>/)?.[1];

test("会话行：只有例外状态画字形，其余连 span 都不输出（.dot 仍是空 span）", () => {
  // 名单本身也钉住：从集合里摘掉一个，下面的循环就不再测它，断言会静默失去覆盖。
  assert.deepEqual(rowGlyphStates().sort(),
    ["AWAIT_PERM", "INTERRUPTED", "STALLED", "THINKING_STALL"]);
  const want: Record<string, string> = {
    AWAIT_PERM: "codicon codicon-key", INTERRUPTED: "codicon codicon-error",
    STALLED: "codicon codicon-warning", THINKING_STALL: "codicon codicon-warning",
  };
  for (const state of rowGlyphStates()) {
    const html = ext.renderRow(sess({ state }), COLS);
    assert.equal(glyphOf(html), want[state],
      `状态 ${state} 的字形不对 —— 窄屏下这一行只剩一个圆点，色盲分不出它`);
    // 圆点必须仍是空 span：字形是**并排**，不是替换/嵌套。
    assert.match(html, /<span class="dot[^"]*" title="[^"]+"><\/span>/,
      `状态 ${state} 把字形塞进圆点里了`);
  }
  const plain = [...new Set([...needYouStates(), "RUN", "STALLED", "DONE", "UNKNOWN"])]
    .filter((st) => !rowGlyphStates().includes(st));
  assert.deepEqual(plain.sort(), ["DONE", "PENDING", "RUN", "TAKEOVER", "UNKNOWN"]);
  for (const state of plain) {
    const html = ext.renderRow(sess({ state }), COLS);
    assert.doesNotMatch(html, /st-icon/,
      `状态 ${state} 还在画字形（或留着带边距的空 span）—— 常态行应当只有一个圆点`);
  }
});

test("会话行：提问框画铃铛；等授权一律钥匙（AbortError 那条路径也置 awaiting_user）", () => {
  assert.equal(glyphOf(ext.renderRow(sess({ state: "TAKEOVER", awaiting_user: true }), COLS)),
    "codicon codicon-bell-dot");
  assert.equal(glyphOf(ext.renderRow(sess({ state: "AWAIT_PERM", awaiting_user: true }), COLS)),
    "codicon codicon-key", "权限弹窗被画成了铃铛");
  assert.equal(ext.rowGlyph(sess({ state: "TAKEOVER" })), "");
});

test("字形：~ 修饰符要拆成 codicon-modifier-*（拼在名字里会得到不存在的类）", () => {
  // RUN 是唯一带修饰符的（sync~spin）。写成 codicon-sync~spin 图标直接不显示，
  // 而这属于「静默不转」——没有任何报错。
  assert.equal(ext.iconClass("RUN"), "codicon codicon-sync codicon-modifier-spin");
  assert.equal(ext.iconClass("AWAIT_PERM"), "codicon codicon-key");
  // 状态栏那一侧从同一张表派生，别让它漂走（两张表 + key 集合断言逮不到值漂移，
  // 所以这里直接断言值）。
  assert.equal(ext.stateBadge("RUN"), "$(sync~spin)");
  assert.equal(ext.stateBadge("AWAIT_PERM"), "$(key)");
});

test("CSS：字形（.t-flag）各宽度都显示（0.13.0 起状态词各宽度都藏，字形是不靠颜色的那条线索）", () => {
  assert.match(SRC, /\n  \.t-flag \{ display: inline-flex;/, "字形没在基础规则里打开 —— 状态就只剩一个圆点了");
  assert.doesNotMatch(SRC, /\.t-flag \{ display: none; \}/, "字形又被藏起来了");
});

test("窄屏：字形画在标题格的 .t-flag 里，状态格里不再有", () => {
  const html: string = ext.renderRow(sess({ state: "AWAIT_PERM" }), COLS);
  const stateCell = html.match(/<td class="state">[\s\S]*?<\/td>/)![0];
  const titleCell = html.match(/<td class="title"[\s\S]*?<\/td>/)![0];
  assert.doesNotMatch(stateCell, /st-icon/, "字形又回到状态格 —— 窄屏状态列就得给它留宽");
  assert.match(titleCell, /<span class="t-flag"><span class="st-icon codicon codicon-key"/);
  assert.doesNotMatch(ext.renderRow(sess({ state: "RUN" }), COLS), /t-flag/,
    "常态行不该输出空的 .t-flag（它带右边距）");
});

// 0.11.6 第二版与官方侧边栏一致：圆点在行首，有圆点的行标题在它右边，没圆点的行标题左缘对齐别的行的
// 圆点左缘（第一版留了一条窄圆点列，没圆点的行左边白空 16px，用户对照官方指出来）。
// 这条守的是**对齐关系本身**，数字全从样式表里读：圆点左缘 = 没圆点那行的标题左缘；
// 有圆点那行的标题左缘 = 圆点左缘 + 圆点宽 + 6px（0.11.12 起，原来 8px）；链里的上一棒不论带不带圆点，都比带圆点的链头标题
// 再缩 16px（0.11.8 起：徽章挪到标题后面，原来没圆点的棒缩在自己的起点上，跟链头标题齐了）；
// 内联的子 agent 行比它挂着的那一行再缩 16px。
test("车道：圆点画在它那条车道上，标题按块里最右那道缩进；圆点到标题 6px，子 agent 行再缩 16px（任何宽度）", () => {
  const dotW = Number(ruleBody("td.state .dot").match(/width: (\d+)px;/)![1]);
  assert.equal(dotW, 8, "圆点尺寸照官方的 8px（7px 时灰点的抗锯齿边融进底色，看着比彩色点小一圈）");
  const LANE_X = "calc(var(--x0) + var(--tree-indent, 0px) + var(--lane, 0) * var(--lw))";
  assert.ok(SRC.includes(`  tr.s-row td.state .dot { position: absolute; left: ${LANE_X}; top: 10px; margin: 0; }`),
    "圆点没按车道定位");
  assert.ok(SRC.includes(`  .ln { position: absolute; left: ${LANE_X}; top: 10px; width: ${dotW}px; height: ${dotW}px;`),
    "合成行的节点没和圆点放在同一个位置、同样大");
  const off = (re: RegExp) => { const m = SRC.match(re); assert.ok(m, `找不到 ${re}`); return Number(m![1]); };
  const title = off(/\n  table tr > td\.title \{ padding-left: calc\(var\(--x0\) \+ var\(--tree-indent, 0px\) \+ (\d+)px \+ var\(--gut, 0\) \* var\(--lw\)\); \}/);
  const agent = off(/\n  table tr\.agent-row > td\.title,[^{]*\{ padding-left: calc\(var\(--x0\) \+ var\(--tree-indent, 0px\) \+ (\d+)px \+ var\(--gut, 0\) \* var\(--lw\)\); \}/);
  assert.equal(title - dotW, 6, "第0道圆点到标题不是 6px（0.11.12 owner 要的）");
  assert.equal(agent - title, 16, "子 agent 行没比它挂着的那一行缩 16px");
  assert.match(SRC, /\n  table \.th-state \+ th \{ padding-left: var\(--x0\); \}/, "表头「标题」没对齐车道起点");
  const lw = off(/\n  #board \{ position: relative; --x0: 8px; --lw: (\d+)px; \}/);
  assert.equal(lw, 11, "车道间距 11px（0.16.0 从 14px 收窄）");
  assert.equal(off(/\n    const LANE_W = (\d+);/), lw, "webview 画线用的 LANE_W 要和 --lw 同值，否则边对不上圆点");
});

test("本机行不画环境竖杠，连透明占位也不画（0.11.12）", () => {
  // 远端会话各自收在自己的 Ona 分组里，本机行不需要标注；透明占位只会让圆点到标题平白多出 9px。
  assert.doesNotMatch(SRC, /envbar-none/, "透明占位又回来了");
  // 远端行状态是模块私有的 remoteSources，注入不进来，只能读这一行源码；断「本机行为空」和「远端行画 env-N」两半，
  // 后半不断的话把远端行的竖杠整个删掉也照样绿（独立复核 M8）。写法允许 !envIdx / envIdx === 0 两种。
  const line = SRC.match(/const envBar = ([^;]*);/)![1];
  assert.match(line, /(!envIdx|envIdx === 0) \? ""/, "本机行（envIdx 为 0）又画竖杠了");
  assert.match(line, /: `<span class="envbar env-\$\{envIdx\}"/, "远端行的环境色竖杠不画了");
});

test("圆点的垂直位置按文字的墨迹中心放（比行的几何中心低 1px）", () => {
  const top = Number(SRC.match(/\n  tr\.s-row td\.state \.dot \{[^}]*top: (\d+)px;/)![1]);
  const dotW = Number(ruleBody("td.state .dot").match(/width: (\d+)px;/)![1]);
  // 行高从基础规则读（上下内边距 + 行高），不写死 26。
  const td = SRC.match(/\n  th, td \{ text-align: left; padding: (\d+)px \d+px; line-height: (\d+)px;/)!;
  const rowH = 2 * Number(td[1]) + Number(td[2]);
  assert.equal(top + dotW / 2, rowH / 2 + 1,
    "圆点中心不在几何中心下面 1px —— 按几何中心放看着偏高（owner 截图），下 2px 在 100% 缩放下又偏低（独立复核）");
});

test("圆点和环境色竖杠都不挂到左边距（0.11.14 改回与官方侧边栏一致，任何宽度）", () => {
  // 0.11.12 第二版把它们挂进 body 的左内边距、所有标题对齐；用户要与官方侧边栏一致：圆点在行首、竖杠在标题前面占位。
  assert.doesNotMatch(SRC, /td\.state \.dot \{[^}]*left: -/, "圆点又挂到左边距了");
  assert.doesNotMatch(SRC, /td\.title \.envbar \{[^}]*(position: absolute|left: -)/, "环境色竖杠又挂到左边距了");
  assert.doesNotMatch(SRC, /td\.state::before|th\.th-state::before/, "挂边距时用的底色补丁还留着，删干净");
});

test("窄屏：.t-flag 的颜色逐个等于状态格的颜色（两处各写一遍，改一处要改两处）", () => {
  const pick = (re: RegExp) => SRC.match(re)?.[1];
  for (const [cell, flag] of [
    [/\.s-INTERRUPTED td\.state \{ ([^}]+) \}/, /\.s-INTERRUPTED \.t-flag \{ ([^}]+) \}/],
    [/\.s-THINKING_STALL td\.state \{ ([^}]+) \}/, /\.s-THINKING_STALL \.t-flag \{ ([^}]+) \}/],
    [/\.s-STALLED\s+td\.state \{ ([^}]+) \}/, /\.s-STALLED \.t-flag \{ ([^}]+) \}/],
    [/\.s-AWAIT_PERM td\.state \{ ([^}]+) \}/, /\.s-AWAIT_PERM \.t-flag \{ ([^}]+) \}/],
    [/tr\.s-row\.asking td\.state \{ ([^}]+) \}/, /tr\.s-row\.asking \.t-flag \{ ([^}]+) \}/],
    [/\.s-RUN\s+td\.state \{ ([^}]+) \}/, /\.s-RUN \.t-flag \{ ([^}]+) \}/],
  ] as const) {
    const a = pick(cell), b = pick(flag);
    assert.ok(a && b, `找不到 ${cell} 或 ${flag}`);
    assert.equal(b, a, `${flag} 与状态格颜色漂了`);
  }
});

// —— 列序：三处手写的列顺序必须一致 ——
// table-layout:fixed 下 <col> 的宽度按**位置**生效，不按内容。colgroup()、headerRow()、
// 行里的单元格各自手写了一遍列序；一旦不一致，表头和内容**都不错位**，只有宽度错配，
// 肉眼几乎看不出来。v0.8.0 就这么漏过一次：colgroup 发 total→cost→ctx，另两处是
// total→ctx→cost，cost 与 ctx 同时打开时两列宽度互换。
// 守的是源码顺序本身，所以只能源码级地守。
function returnOf(fn: string): string {
  const i = SRC.search(new RegExp(`function ${fn}\\(`));
  assert.ok(i >= 0, `源码里找不到 ${fn}() —— 闸抠不到东西就是坏了，不是通过`);
  const body = SRC.slice(i, SRC.indexOf("\n}\n", i));
  return body.slice(body.lastIndexOf("return "));
}
const guardSeq = (s: string) => [...s.matchAll(/\bC\.(\w+)\s*\?/g)].map((m) => m[1]);

test("列序：colgroup() 与表头按同一顺序发可选列", () => {
  const cols = guardSeq(returnOf("colgroup"));
  const head = guardSeq(returnOf("headerRow"));
  assert.ok(head.length >= 9, `表头只抠到 ${head.length} 个可选列 —— 正则失配了，不是通过`);
  assert.deepEqual(cols, head,
    "colgroup() 的列序和表头不一致 —— <col> 按位置给宽度，两列会互换宽度而不报任何错");
});

test("列序：行内单元格与表头按同一顺序发可选列", () => {
  const line = SRC.match(/\$\{branchCell\}[^\n]*/);
  assert.ok(line, "找不到行内单元格的拼接行 —— 闸抠不到东西就是坏了，不是通过");
  const cells = [...line![0].matchAll(/\$\{(\w+)Cell\}|\bC\.(ago)\b/g)].map((m) => m[1] ?? m[2]);
  assert.deepEqual(cells, guardSeq(returnOf("headerRow")),
    "行内单元格的列序和表头不一致 —— 内容会落到别的列头底下");
});

// —— 间距与行高（0.11.5）：同官方会话行的 8px 节奏，宽窄面板一套规则 ——
// 格内左右各 4px（相邻两列文字之间 8px），每行首末格外侧 8px；行高 18px + 上下 4px = 26px。
// 这几条回退了不报错，只是列表重新变松、行高重新上下跳，所以只能源码级地守。
const ruleBody = (sel: string) => {
  const i = SRC.indexOf("  " + sel + " {");
  assert.ok(i >= 0, `找不到规则 ${sel}`);
  return SRC.slice(i, SRC.indexOf("}", i));
};

test("间距：格内左右 4px、首末格外侧 8px、行高 18px，首末格两条紧跟在基础规则后面", () => {
  const base = "  th, td { text-align: left; padding: 4px 4px; line-height: 18px; white-space: nowrap; }\n";
  const i = SRC.indexOf(base);
  assert.ok(i >= 0, "基础 th, td 规则变了 —— 相邻两列文字之间不再是 8px，或行高又不固定了");
  const next = SRC.slice(i + base.length).split("\n").slice(0, 2);
  assert.deepEqual(next, [
    "  tr > th:first-child, tr > td:first-child { padding-left: 8px; }",
    "  tr > th:last-child, tr > td:last-child { padding-right: 8px; }",
  ], "首末格两条要紧跟在 th, td 之后、只写单项 padding —— 写成简写会和 tr.agent-row td 按源码顺序互相覆盖");
});

test("行高：小字号徽章固定 14px 行高，agent 行 16px", () => {
  const m = SRC.match(/\n  ([^\n{]+) \{ line-height: 14px; \}/);
  assert.ok(m, "小字号徽章的固定行高没了 —— 带徽章的行会比别的行高出 2px");
  const sels = m![1].split(",").map((x) => x.trim());
  for (const c of [".ctx-pct", ".mates", ".wt", ".prev-state", ".t-flag", ".inherited", ".rename-lost"]) {
    assert.ok(sels.includes(c), `${c} 不在固定行高那条里`);
  }
  assert.match(ruleBody("tr.agent-row td"), /line-height: 16px;/, "agent 行没设行高，会跟着基础规则变成 26px 高");
});

test("行高：徽章里 codicon 的字号规则带父类限定（单个类输给 codicon.css 的基础规则）", () => {
  assert.match(SRC, /\n  \.mates \.codicon \{ font-size: inherit; \}/);
  assert.doesNotMatch(SRC, /\n  \.(twistie|codicon-link|chain-arrow) \{/,
    "裸写单个类特异性 (0,1,0)，输给 .codicon[class*='codicon-'] 的 (0,2,0)，图标按 16px 画、带徽章的行被撑到 29px");
});

test("数字列：表头带 class=num 并右对齐，与数值同向", () => {
  assert.match(SRC, /\n  th\.num \{ text-align: right; \}/);
  const head = returnOf("headerRow");
  for (const c of ["mem", "cpu", "total", "ctx", "cost", "ago"]) {
    assert.match(head, new RegExp("C\\." + c + " \\? `<th class=\"num\""),
      `表头 ${c} 没带 class="num" —— 表头左对齐、数值右对齐，两者差出几十像素`);
  }
});

test("数字列：每列有自己的宽度类，CSS 里每个 <col> 类都有定宽规则", () => {
  const all = { branch: true, proj: true, uuid: true, mem: true, cpu: true,
                total: true, ctx: true, cost: true, ago: true, ncols: 11 };
  const g: string = ext.colgroup(all);
  const classes = [...g.matchAll(/<col class="([\w-]+)"(?! style)/g)].map((m) => m[1]);
  assert.deepEqual(classes, ["c-state", "c-uuid", "c-mem", "c-cpu", "c-total", "c-ctx", "c-cost", "c-ago"]);
  for (const c of classes.slice(1)) {
    assert.match(SRC, new RegExp("col\\." + c + "\\s+\\{ width: [\\d.]+em; \\}"), `${c} 没有定宽规则`);
  }
  assert.ok(!SRC.includes("c-num"), "c-num 又出现了 —— 内存、CPU、活动三列宽度不同，不能再共用一个类");
});

test("数字列：列宽按「常见最大值 + 格内边距」定（改数先改 col.c-mem 那条注释里的推导）", () => {
  const w = (c: string) => Number(SRC.match(new RegExp("col\\." + c + "\\s+\\{ width: ([\\d.]+)em; \\}"))![1]);
  assert.deepEqual(
    { mem: w("c-mem"), cpu: w("c-cpu"), ago: w("c-ago"), ctx: w("c-ctx"), cost: w("c-cost"), total: w("c-total") },
    { mem: 4.8, cpu: 4.5, ago: 3.4, ctx: 6.6, cost: 4.6, total: 5 });
});

test("组间距：组头上方 12px（同组 8px、组与组之间 12–16px）", () => {
  assert.match(ruleBody("tr.group-header td"), /padding-top: 12px;/);
});

test("组名不比会话行小：组头是导航锚点，用正文那一档字号并加粗（0.11.21）", () => {
  const hdr = ruleBody("tr.group-header td");
  assert.match(hdr, /font-size: var\(--fs-body\);/, "组名又退回 --fs-note 了 —— 比底下的会话标题还小，组一多就找不到");
  assert.match(ruleBody("body"), /font-size: var\(--fs-body\);/);
  assert.match(hdr, /font-weight: 600;/, "组名和会话标题一样大，只靠加粗区分 —— 去掉加粗就分不出层级");
});

test("组头顶格、会话行相对缩进：组头不吃首格内边距，箭头排最前、不负缩进，把手不排在箭头前面（0.11.21）", () => {
  const td = ruleBody("table tr.group-header > td");
  assert.match(td, /padding-left: 0;/);
  // 负缩进不只看这一条规则：写进别的组头规则、或给箭头加负的左外边距，箭头一样被推出表格。
  const rules = [...SRC.matchAll(/^  ([^\n{}]*(?:group-header|grp-arrow)[^\n{}]*) \{([^}]*)\}/gm)];
  const sels = rules.map((m) => m[1]);
  assert.ok(sels.includes("tr.group-header td") && sels.includes("tr.group-header .grp-arrow"),
    "抠不到组头的样式规则 —— 闸抠不到东西就是坏了，不是通过");
  for (const [, sel, body] of rules) {
    assert.doesNotMatch(body, /(text-indent|margin-left):\s*-/,
      `${sel} 用了负缩进 —— 会把折叠箭头推出表格、在面板里被裁掉（PR 初稿实测看不见箭头）`);
  }
  assert.match(SRC, /<td colspan="\$\{C\.ncols\}">\$\{arrow\} /, "组头第一个元素不是箭头了 —— 把手又排回最前面，组名会空出一截");
});

test("组头的折叠箭头跟着组名放大，把手离前面的徽章至少 10px（0.11.21）", () => {
  assert.match(ruleBody("tr.group-header .grp-arrow"), /font-size: var\(--fs-icon-btn\);/);
  const m = /margin-left: (\d+)px;/.exec(ruleBody(".grp-grip"));
  assert.ok(m && Number(m[1]) >= 10, "把手贴着前面的徽章，看着像被数字盖住一截（owner 截图）");
  assert.match(ruleBody("tr.group-header.need .grp-badge"), /font-size: var\(--fs-note\);/,
    "待办的 ● 没有自己的字号，会跟着组名变成 13px —— DESIGN.md 里徽章归 --fs-note");
});

test("行内按钮：24×24，HOVER_ACTIONS_PX 由按钮条的实际盒子算出来", () => {
  const act = ruleBody(".row-actions .act");
  for (const d of ["box-sizing: border-box;", "width: 24px;", "height: 24px;", "padding: 0;"]) {
    assert.ok(act.includes(d), `.row-actions .act 缺 ${d} —— .act 的 padding 1px 4px 会把按钮撑成 32×26`);
  }
  const bar = ruleBody(".row-actions");
  const px = (re: RegExp) => Number(bar.match(re)![1]);
  const n = (ext.renderRow(sess(), COLS).match(/<span class="row-actions"[\s\S]*?<\/span>\s*<\/td>/)![0]
    .match(/class="act[ "]/g) || []).length;
  assert.ok(n >= 1, "行里抠不到行内按钮 —— 闸抠不到东西就是坏了，不是通过");
  const need = n * 24 + (n - 1) * px(/gap: (\d+)px;/) + px(/right: (\d+)px;/);
  const pad: number = ext.HOVER_ACTIONS_PX;
  assert.ok(pad >= need + 4 && pad <= need + 8,
    `HOVER_ACTIONS_PX ${pad}px，按钮条实际 ${need}px（${n} 颗）—— 尾部列放不下时让位不够，▸N 会滑到按钮底下`);
});

test("窄屏：560px 那一级不再把状态格右内边距清零（圆点到标题 = 右 4 + 左 4）", () => {
  const m560 = SRC.match(/@media \(max-width: 560px\) \{[\s\S]*?\n  \}/)![0];
  assert.doesNotMatch(m560, /padding-right: 0/);
});

// ——————————————— 0.11.6：去掉勾选列、悬停按钮盖住数字列 ———————————————

test("多选：勾选圈整列删掉，本机行和远端行都不再输出 .sel-toggle", () => {
  assert.doesNotMatch(ext.renderRow(sess(), COLS), /sel-toggle|sel-spacer|selToggle/);
  assert.doesNotMatch(ext.renderRow(sess({ __remote: true, __envId: "e1" }), COLS), /sel-toggle|sel-spacer/);
  assert.doesNotMatch(SRC, /\.sel-toggle\b/, "样式表里还有 .sel-toggle 规则 —— 删干净，别留死规则");
});

test("多选：整行禁选的 user-select:none 必须留着（Shift + 点整行会拉出蓝色选区）", () => {
  assert.match(SRC, /tr\[data-sid\] \{ user-select: none; -webkit-user-select: none; \}/,
    "Shift 选区只能靠 CSS 挡，click 里的 preventDefault 来不及");
});

test("多选：整行点击在 Ctrl/Cmd/Shift 时切换选中，普通点击先清空选择再打开", () => {
  const i = SRC.indexOf('const tr = e.target.closest("tr[data-link]");\n      if (!tr) return;');
  assert.ok(i > 0, "整行点击分支找不着了");
  const body = SRC.slice(i, SRC.indexOf("vscode.postMessage({ link:", i) + 80);
  assert.match(body, /if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey\) \{[\s\S]*?toggleSel\(tr, e\.shiftKey\);[\s\S]*?return;/,
    "修饰键分支没调 toggleSel —— Mac 上必须判 metaKey（Ctrl + 点击在那边会弹右键菜单）");
  const clear = body.indexOf("sel.clear()");
  const post = body.indexOf("vscode.postMessage({ link:");
  assert.ok(clear > 0 && clear < post, "普通点击没在打开会话之前清空选择");
});

test("悬停按钮：定位基准是整行，标题格不再是包含块", () => {
  assert.match(SRC, /\n  tr\.s-row \{ position: relative; \}/);
  assert.doesNotMatch(ruleBody("td.title"), /position: relative/,
    "td.title 又成了包含块 —— 按钮条会回到标题格右缘、挤标题");
});

test("悬停按钮：画在数字上面、但压不过吸顶表头和 ▸N 之外的东西", () => {
  const z = (sel: string) => Number((ruleBody(sel).match(/z-index: (\d+);/) || [])[1]);
  const bar = z(".row-actions"), th = z("th"), mates = z(".mates");
  assert.ok(bar >= 1, ".row-actions 没 z-index —— td.num 的 opacity 自成层叠上下文，数字会画在按钮上面");
  assert.ok(th > bar && th > mates, `表头 z-index ${th} 不比按钮条 ${bar} 和 ▸N ${mates} 大 —— 滚到表头底下的行会压上表头`);
});

test("悬停盖列：从右往左整列整列地盖，盖到放得下按钮条为止", () => {
  const cover = (c: Record<string, boolean>) => {
    const r = ext.hoverCover({ ...COLS, ...c });
    return { cols: [...r.cols].sort().join(","), pad: r.pad };
  };
  assert.deepEqual(cover({ ctx: true, cost: true }), { cols: "cost,ctx", pad: 0 },
    "只开 ctx 和花费：花费一列放不下四颗按钮，这两列整列盖住");
  assert.deepEqual(cover({ ctx: true, cost: true, ago: true }), { cols: "ago,cost,ctx", pad: 0 },
    "三列都开：ago + 花费只有 104px，ctx 也一起盖");
  assert.deepEqual(cover({ ago: true }), { cols: "ago", pad: Math.ceil(ext.HOVER_ACTIONS_PX - 3.4 * 13) });
  assert.deepEqual(cover({}), { cols: "", pad: ext.HOVER_ACTIONS_PX }, "标题是最后一列时让满按钮条");
  assert.deepEqual(cover({ proj: true, ago: true }), { cols: "ago,proj", pad: Math.ceil(ext.HOVER_ACTIONS_PX - 3.4 * 13) },
    "定宽列全盖上也不够时，弹性列一起盖、标题照样让出差额");
});

test("悬停盖列：被盖的格子标 cov、不带提示和点击动作；远端行不标", () => {
  const C = { ...COLS, uuid: true, ctx: true, cost: true, ncols: 5 };
  const row: string = ext.renderRow(sess({ cost_usd: 1.5, ctx_tokens: 1000 }), C);
  assert.match(row, /<td class="num ctx cov">/);
  assert.match(row, /<td class="num cov">\$1\.50<\/td>/, "盖住的花费格还带着 title —— 空白上会弹提示");
  assert.match(row, /<td class="uuid" data-act="copySid"/, "没盖到的 uuid 格丢了复制动作");
  const onlyUuid: string = ext.renderRow(sess(), { ...COLS, uuid: true, ncols: 3 });
  assert.match(onlyUuid, /<td class="uuid cov">sid1<\/td>/, "盖住的 uuid 格还能点 —— 会复制出一个看不见的 id");
  assert.doesNotMatch(ext.renderRow(sess({ __remote: true, __envId: "e1" }), C), /\bcov\b/,
    "远端行没有操作条，格子不该藏");
});

test("悬停盖列：藏的是格子里的内容，不是格子本身（藏 td 会连行底色一起抹掉）", () => {
  assert.match(SRC, /tr\[data-link\]:hover > td\.cov \{ color: transparent;/);
  assert.match(SRC, /tr\[data-link\]:hover > td\.cov \* \{ visibility: hidden; \}/);
  assert.doesNotMatch(SRC, /td\.cov \{[^}]*visibility/, "td 上 visibility:hidden 会让那几格的悬停底色消失、点击落空");
  assert.doesNotMatch(ruleBody(".row-actions"), /background/,
    "按钮条又铺了底色 —— list.hoverBackground 在不少主题里半透明，数字会透过来和图标叠在一起");
});

test("悬停让位：只在尾部定宽列全盖上也放不下按钮条时才让，让出差额", () => {
  assert.match(SRC, /table\.yield tr\[data-link\]:hover td\.title \{ padding-right: var\(--hover-pad\); \}/);
  assert.doesNotMatch(SRC, /tr\[data-link\]:hover td\.title \{ padding-right: \d+px; \}/,
    "固定的让位规则还在 —— 默认列下悬停时标题又会白让 92px");
  ctl.config["columns"] = ["ago"];
  try {
    const html: string = ext.renderTable({ usage: null, wsl: null, sessions: [sess()] });
    assert.match(html, new RegExp(`<table class="yield" style="--hover-pad:${ext.hoverCover({ ...COLS, ago: true }).pad}px">`));
    ctl.config["columns"] = ["ctx", "cost"];
    assert.match(ext.renderTable({ usage: null, wsl: null, sessions: [sess()] }), /<table><colgroup>/);
  } finally {
    ctl.config["columns"] = [];
  }
});

test("悬停让位：COL_EM 逐列等于样式表里的 col 宽度（改了一边忘了另一边，让位会悄悄算错）", () => {
  for (const [k, em] of Object.entries(ext.COL_EM as Record<string, number>)) {
    const m = SRC.match(new RegExp(`col\\.c-${k}\\s+\\{ width: ([\\d.]+)em; \\}`));
    assert.ok(m, `样式表里找不到 col.c-${k} 的宽度`);
    assert.equal(Number(m![1]), em, `col.c-${k}：样式表 ${m![1]}em，COL_EM ${em}em`);
  }
});

// —— 0.11.12：标题格的让位顺序与对齐（owner 要的） ——
test("字形（.t-flag）排在标题文字后面，带字形的行标题不再被推右", () => {
  const html: string = ext.renderRow(sess({ state: "AWAIT_PERM" }), COLS);
  const cell = html.match(/<td class="title"[\s\S]*?<\/td>/)![0];
  const txt = cell.indexOf('class="title-txt"');
  const flag = cell.indexOf('class="t-flag"');
  assert.ok(txt >= 0 && flag > txt, "字形又画到标题前面去了 —— 这一行的标题会比别的行靠右：" + cell.slice(0, 300));
  assert.match(SRC, /\n  \.t-flag \{ display: inline-flex; flex: 0 0 auto; align-items: baseline; margin-left: \d+px; margin-right: auto; \}/,
    "字形挪到标题后面之后，间距要在左边，右边 auto 把徽章推到右端");
  // 标题文字是 flex-grow 1，不在有字形的行上关掉的话，字形会被推到格子右端、贴在 worktree 徽章左边（owner 截图）。
  assert.match(SRC, /\n  td\.title:has\(> \.t-flag\) > \.title-txt \{ flex-grow: 0; \}/, "字形离标题很远 —— 被伸展的标题推到右边去了");
});

test("worktree 徽章：图标在截断盒子外、名字单独截断，先于标题让位", () => {
  const html: string = ext.renderRow(sess({ worktree_seen: "worktree-abc-def" }), COLS);
  assert.match(html, /<span class="wt"[^>]*><i class="codicon codicon-repo-forked"><\/i><span class="wt-txt">worktree-abc-def<\/span><\/span>/,
    "名字没单独包 .wt-txt —— 省略号会连图标一起吃掉，「最差只剩图标」那一档保不住");
  const wt = ruleBody(".wt");
  assert.match(wt, /display: inline-flex;/, "徽章不是 flex 盒的话，图标和名字分不开截，名字被硬切、没有省略号");
  const shrink = Number((wt.match(/flex: 0 (\d+) auto;/) || [])[1]);
  const titleShrink = Number((ruleBody(".title-txt").match(/flex: \d+ (\d+) auto;/) || [])[1]);
  assert.ok(shrink >= 100 * titleShrink,
    `徽章 shrink ${shrink} 没比标题（${titleShrink}）大两个数量级 —— 变窄时会跟标题一起按比例缩，而不是先缩它`);
  const min = Number((wt.match(/min-width: (\d+)px;/) || [])[1]);
  assert.ok(min >= 10, `徽章最窄 ${min}px —— 小于图标宽度的话图标也会被裁掉`);
  assert.match(ruleBody(".wt .codicon"), /flex: 0 0 auto;/, "图标会被压缩");
  assert.match(ruleBody(".wt-txt"), /text-overflow: ellipsis;/);
});

test("头部固定（0.17.1，0.53.0 加总台抬头）：顶栏、总台抬头、摘要按钮行、搜索框包在 #head 里整块吸顶；列名行吸在它下面，不用 opacity 变淡", () => {
  const i = SRC.indexOf("function renderShell()");
  const body = SRC.slice(SRC.indexOf("</style></head><body>", i), SRC.indexOf('<div id="board">', i));
  assert.match(body, /<div id="head">\s*<div id="topbar"><\/div>\s*<div id="deskbar"><\/div>\s*<h2>[\s\S]*<div id="searchbar">[\s\S]*<\/div>\s*<\/div>\s*<!--/,
    "顶栏、总台抬头（#deskbar，0.53.0）、摘要按钮行、搜索框都在 #head 里，#board 在它外面");
  const rule = (sel: string) => cssRules().find((r) => r.sels.length === 1 && r.sels[0] === sel)?.decl || "";
  const head = rule("#head");
  assert.match(head, /position: sticky; top: 0;/);
  assert.match(head, /background: var\(--vscode-panel-background/, "底色同面板，不然整块头部比列表深一档");
  const th = rule("th");
  assert.match(th, /position: sticky; top: var\(--head-h, 0px\);/, "列名行吸在头部下面");
  assert.doesNotMatch(th, /opacity/, "opacity 连底色一起变透明，滚到下面的行会透出来");
  assert.match(SRC, /setProperty\("--head-h", head\.offsetHeight \+ "px"\)/, "脚本按头部实际高度写 --head-h");
});
