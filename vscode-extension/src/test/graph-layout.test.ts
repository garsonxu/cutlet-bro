// 节点图布局与泳道层级的回归测试。对应 的 🟠1。
//
// ┌─────────────────────────────────────────────────────────────────────────┐
// │ **这个文件是孤例，不要照抄它的模式。**                                   │
// │                                                                         │
// │ 别的测试都是 require 编译产物、正常调函数（见 session-resolve.test.ts）。 │
// │ 只有这里在**从 .ts 源文件按文本切片 + new Function 运行时编译** —— 因为   │
// │ 被测的三个渲染函数住在 shell() 返回的模板字符串里（collabView.ts 的      │
// │ <script> 段，约 175 行）。对编译器来说那只是一个很长的字符串常量：不做   │
// │ 类型检查、也 import 不到。要测它，没有第二条路。                         │
// │                                                                         │
// │ **退役条件**：把那三个渲染函数抽成真模块（src/webview/render.ts），构建  │
// │ 时编成独立文件、shell() 改成外链 <script src>。那之后这里的切片魔法整个  │
// │ 消失、175 行进入类型检查、CSP 还能顺带去掉 'unsafe-inline'。             │
// │ 在那之前，新增测试请照 session-resolve.test.ts 写，别照这里。            │
// └─────────────────────────────────────────────────────────────────────────┘

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { findExtensionRoot, mkGraphFixture, flatFixture } from "./_fixture";

const SRC = path.join(findExtensionRoot(), "src", "collabView.ts");
const src = fs.readFileSync(SRC, "utf8");

/** 按文本锚点切一段源码出来。
 *
 *  **三种失败要分得开**（§10⑧），否则切片坏掉时报的是含糊错误，而含糊的红灯会训练
 *  人忽略红灯：
 *    ① 锚点找不到 —— 有人改了函数名/注释
 *    ② 锚点不唯一 —— 会静默切到错的区域，测试跑了但测的是别的代码，最阴险
 *    ③ 区域里出现 TS 类型标注 —— new Function 抛 SyntaxError（见下方 compile）
 *
 *  锚点刻意**不含任何数值**：写 `const GN_W=144` 的话，有人把 144 改成 160
 *  （完全正当的改动）锚点就断。 */
function slice(from: string, to: string): string {
  for (const [label, anchor] of [["起始", from], ["结束", to]] as const) {
    const n = src.split(anchor).length - 1;
    if (n === 0) throw new Error(`切片${label}锚点找不到：${anchor}\n  → 有人改了 collabView.ts 的函数名或注释，来这里更新锚点。`);
    if (n > 1) throw new Error(`切片${label}锚点出现 ${n} 次（必须唯一）：${anchor}\n  → 不唯一会静默切到错的区域，换一个更长的锚点。`);
  }
  const a = src.indexOf(from), b = src.indexOf(to);
  if (b <= a) throw new Error(`切片锚点顺序反了：${from} 在 ${to} 之后`);
  return src.slice(a, b);
}

// esc() 用 document.createElement，node 里没有，故 stub 一个。
//
// **这个 stub 只还原 innerHTML 本身的语义（& < >），引号由 esc() 自己补** ——
// 生产代码里 esc() 是 d.innerHTML 再 .replace 两次引号，切片进来的正是那一整句，
// 所以 stub 不要也去转引号，否则会转两遍（&quot; 里的 & 再被转成 &amp;）。
// 这条边界踩错的症状是断言里冒出 &amp;quot;，很难一眼看懂，故写在这里。
const DOC_STUB = `const document={createElement:()=>({set textContent(v){this._t=v==null?'':String(v);},`
  + `get innerHTML(){return this._t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}})};`;

/** 把切片拼起来编译。TS 源恰好是合法 JS 是这套手法成立的前提 —— 不成立时给人话。 */
function compile() {
  const body = DOC_STUB
    + slice("function esc(s)", "const FACES=")
    + slice("const GN_W=", "function backChip")
    // kpis 与 laneView 相邻，用后者的声明当结束锚点即可（锚点唯一性由 slice 自检）
    + slice("function kpis(m, ip)", "function laneView(d)")
    + slice("function laneView(d)", "function squadView")
    // 顺带把几何常量带出来。**断言里绝不要手抄它们的数值** —— 手抄的那份不会跟着
    // 常量走：把 GN_MW 从 104 改成别的（一个与被测行为毫无关系的正当改动），手抄
    // 的过滤器就会假红，而报错文案还指着 run 组节点，把排查方向指反。
    + "\nreturn { graphLayout, graphView, laneView, kpis, nodeOf,"
    + "\n         GEO: { GN_W, GN_H, GN_HGAP, GN_VGAP, GN_TOP, GN_PAD,"
    + "\n                GN_MW, GN_MH, GN_SLOT, GN_ROW } };";
  try {
    return new Function(body)();
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw new Error(
        `切片区域里出现了非 JS 语法，多半是有人给 webview 段的函数加了 TS 类型标注。\n`
        + `  这套测试要求那几段保持 annotation-free（它们本来就跑在浏览器里、不经 tsc）。\n`
        + `  原始错误：${e.message}`);
    }
    throw e;
  }
}

const { graphLayout, graphView, laneView, kpis, nodeOf, GEO } = compile();

// 两处 <rect> 的属性顺序一致（x y width height），故一条正则通吃；顺带取 height ——
// 只钉宽不钉高的话，把 run 组高度从 60 改成 140（会直接吃掉下一行，GN_ROW=104）
// 一条测试都不会红。
const rects = (svg: string) =>
  [...svg.matchAll(/<rect x="([-\d.]+)" y="([-\d.]+)" width="(\d+)" height="(\d+)"/g)]
    .map((m) => ({ x: +m[1], y: +m[2], w: +m[3], h: +m[4] }));
const paths = (svg: string) => [...svg.matchAll(/<path d="M([-\d.]+),([-\d.]+) C/g)]
  .map((m) => ({ sx: +m[1], sy: +m[2] }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function minSlotGapByDepth(L: any): Record<number, number> {
  const byD: Record<number, number[]> = {};
  for (const p of Object.values(L.pos) as Array<{ depth: number; slot: number }>) {
    (byD[p.depth] ||= []).push(p.slot);
  }
  const out: Record<number, number> = {};
  for (const [d, ss] of Object.entries(byD)) {
    ss.sort((a, b) => a - b);
    let m = Infinity;
    for (let i = 1; i < ss.length; i++) m = Math.min(m, ss[i] - ss[i - 1]);
    out[+d] = ss.length > 1 ? m : Infinity;
  }
  return out;
}

/** 4 个根 + 一个挂在首根下的孙 agent —— 复现真实会话 28a6198c 的拓扑。 */
const twoLevel = () => mkGraphFixture({
  roots: ["r0", "r1", "r2", "r3"],
  children: { r0: ["g0"] },
});

test("孙 agent 挂在它真正的父亲下，不是 main", () => {
  const d = twoLevel();
  const L = graphLayout(d);
  assert.equal(L.pos.g0.depth, 2, "改动前所有 agent 都被摊平到同一层");
  assert.equal(L.parent.g0, "r0");
});

test("渲染出的边起点 == 父方块底边中点（改动前恒为 main 的底边中点）", () => {
  const d = twoLevel();
  const L = graphLayout(d);
  const svg = graphView(d);
  const i = Object.keys(d.agents).indexOf("g0");
  const edge = paths(svg)[i];
  assert.equal(edge.sx, L.xOf("r0"));
  assert.equal(edge.sy, L.yOf("r0") + 60, "GN_H=60，父方块下沿");
});

test("main 的出边条数 == 根数，不是 agent 总数", () => {
  const d = twoLevel();
  const svg = graphView(d);
  const fromMain = paths(svg).filter((p) => p.sy === 14 + 40).length;  // GN_TOP + GN_MH
  assert.equal(fromMain, 4, `4 个根应有 4 条；agent 总共 ${Object.keys(d.agents).length} 个`);
});

test("tree 缺失时退回平铺，不白屏 —— 与 Python 侧 build_tree 的 fail-soft 同口径", () => {
  const d = mkGraphFixture({ roots: ["a", "b", "c", "d", "e"], withTree: false });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let L: any, svg = "";
  assert.doesNotThrow(() => { L = graphLayout(d); svg = graphView(d); });
  assert.ok(Object.values(L.pos).every((p) => (p as { depth: number }).depth === 1));
  assert.equal(paths(svg).filter((p) => p.sy === 54).length, 5, "5 条边全部起自 main");
});

test("环 + 孤儿：有限时间返回、每个 agent 恰好放置一次、不重复画", () => {
  const d = mkGraphFixture({ roots: ["A"], children: { A: ["B"], B: ["A"] } });
  d.agents.C = { ...d.agents.A, id: "C", desc: "C" };      // 既不在 roots 也不在任何 children
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let L: any, svg = "";
  const t0 = Date.now();
  assert.doesNotThrow(() => { L = graphLayout(d); svg = graphView(d); });
  assert.ok(Date.now() - t0 < 2000, "环不能把它转晕");
  assert.equal(Object.keys(L.pos).length, 3);
  assert.equal(rects(svg).length, 4, "3 个 agent + main，没有谁被画两次");
  assert.equal(L.pos.C.depth, 1, "孤儿补挂到根层");
});

test("n=29 全平铺：画布按内容算，没有方块越界", () => {
  const d = flatFixture(29);
  const L = graphLayout(d);
  assert.equal(L.W, 29 * (144 + 24) + 24, "leaves*GN_SLOT + 2*GN_PAD");
  assert.equal(L.H, 170, "单层");
  const bad = rects(graphView(d)).filter((r) => r.x < 0 || r.x + r.w > L.W);
  assert.deepEqual(bad, [], "改动前 n=29 时首块 x=-38.67、末块右缘 1038.67，两端各被裁一角");
});

test("30 个三层：层高与宽度按内容算，同层槽距恒 >= 1", () => {
  const roots: string[] = [], children: Record<string, string[]> = {};
  for (let r = 0; r < 6; r++) {
    const R = `r${r}`; roots.push(R); children[R] = [];
    for (let c = 0; c < 3; c++) {
      const C = `c${r}_${c}`; children[R].push(C);
      if (c === 0) children[C] = [`g${r}`];
    }
  }
  const d = mkGraphFixture({ roots, children });
  const L = graphLayout(d);
  assert.equal(Object.keys(d.agents).length, 30);
  assert.equal(L.W, 18 * (144 + 24) + 24, "18 个叶子");
  assert.equal(L.H, 378, "maxDepth=3");
  for (const [depth, gap] of Object.entries(minSlotGapByDepth(L))) {
    assert.ok(gap >= 1, `depth ${depth} 的同层槽距 ${gap} < 1 会导致重叠`);
  }
  assert.deepEqual(rects(graphView(d)).filter((r) => r.x < 0 || r.x + r.w > L.W), []);
});

test("泳道行序 = tree 前序，且子 agent 紧跟其父 —— 只缩进不排序会给错信息", () => {
  // r0 有个孩子 g0。按 agents 字典序排的话行序是 g0,r0,r1,r2,r3 —— g0 会画在它父亲
  // **上面**，读的人会把缩进理解成「缩在谁下面就是谁派的」，于是读到一个错的父子关系。
  const d = twoLevel();
  const L = graphLayout(d);
  const lanes = laneView(d).split('<div class="lane">').slice(1);

  assert.deepEqual(L.order, ["r0", "g0", "r1", "r2", "r3"], "前序：父先于子");
  assert.notDeepEqual(L.order, Object.keys(d.agents).sort(),
    "字典序会把 g0 排到 r0 前面 —— 这条对照钉住「行序确实换了」");

  L.order.forEach((id: string, i: number) => {
    const pad = Number((lanes[i].match(/padding-left:(\d+)px/) || [])[1] ?? 0);
    assert.equal(pad, (L.pos[id].depth - 1) * 12, `${id} 的缩进要等于 (depth-1)*12`);
  });
  const gi = L.order.indexOf("g0");
  assert.ok(lanes[gi].includes('class="dep"'), "子 agent 要带 └ 标记");
  assert.equal(L.order[gi - 1], L.parent.g0, "带 └ 的行，上一行必须就是它的父节点");
});

test("会话有效但 0 个 agent 时给明确文案，不是一排 — 加三个空视图", () => {
  // 这个状态和「取数失败」在视觉上必须分得开 —— 原来两者都是一片空白。
  // 注意 kind:'empty' 只在**完全找不到会话**时才产出（collabView.ts 的 frame()），
  // 「找到了但是空的」走的是正常 data 分支，所以文案得加在这一支里。
  const body = slice("function render()", "window.addEventListener");
  assert.ok(body.includes("协作树待命中"), "空状态文案不在 render 的 data 分支里");
  assert.ok(/Object\.keys\(d\.agents\)\.length === 0/.test(body),
    "判据应当是 agents 为空，而不是别的什么");
});

test("面向用户的整句提示必须是中文 —— 这个 webview 不走 nls", () => {
  // #832 第三轮评审的 C6：空状态文案一度写成英文，而同一份模板里「泳道 / 节点图 /
  // 小队 / 并行度 / 加载中… / ↩ 主看板」清一色硬编码中文，混一句英文进来纯属不一致。
  //
  // **刻意不做全量文案扫描**：那会把 CSS 类名、data-* 属性、以及 tooltip 里正当的
  // 英文术语（agent / tok）全扫进来，误报多到没人看。只钉 .setup 这一类整句提示 ——
  // 它是实际踩过的那处，也是最容易被随手写成英文的那处。
  const setups = src.match(/class="setup">[^<+']*/g) || [];
  assert.ok(setups.length > 0, "一个 .setup 字面文案都没找到，选择器大概过时了");
  setups.forEach((s) => {
    const text = s.replace('class="setup">', "");
    if (!text.trim()) return;                       // 后面拼变量的（如 esc(S.msg)）不是字面文案
    assert.ok(/[一-龥]/.test(text), `setup 提示没有中文：${text}`);
  });
});

test("webview 模板区间内不许出现反引号（否则当场终止模板字符串）", () => {
  // 这段代码住在 shell() 返回的模板字面量里。注释里写一个反引号就会终止模板，
  // 后面的 JS 变成真 TS 被编译器当代码读 —— 报出来的错（比如「Property 'gwrap'
  // does not exist on type 'string'」）跟真正的原因隔着十万八千里。
  // 2026-08-27 一次改动里踩了两次，故立此守卫。
  const lines = src.split("\n");
  const a = lines.findIndex((l) => l.includes("return /* html */ `"));
  const b = lines.findIndex((l) => l.includes("</script></body></html>`"));
  assert.ok(a >= 0 && b > a, "模板边界锚点没找到，去更新这条测试");
  const inner = lines.slice(a + 1, b).join("\n");
  assert.equal(inner.split("`").length - 1, 0,
    "模板区间内出现了反引号 —— 找注释里的 `xxx`，去掉它");
});

test("切片锚点自检本身是有效的（阴性对照）", () => {
  assert.throws(() => slice("这个锚点不存在", "function backChip"), /找不到/);
  assert.throws(() => slice("const ", "function backChip"), /必须唯一/);
});

// ── Workflow 编排分组────────────────────────────────────────────
//
// 实测背景（真实会话 d011297e，138 个 agent）：
//   tree.roots = ['workflow:wf_a6a11984-8aa']
//   → 旧代码 roots.filter(r => ags[r]) 把它滤成 []（虚拟节点**刻意**不在 agents 里）
//   → 一个根都不剩，138 个 agent 全走「孤儿补挂」平铺到第 1 层
//   → 层级消失、138 条父子边一条都画不出来
//   同时全部 12,750,007 token 都挂在 run 级，per-agent 合计为 0 —— 面板一个数字都拿不到。
//
// 下面这组夹具把那个拓扑缩到 3 个 agent。关键在于虚拟节点 id **不在 agents 里**
// （mkGraphFixture 的 wfIds 那段保证了这点），否则测的就不是线上那个形状。

const WF = "workflow:wf_1";
const wfTopo = () => mkGraphFixture({
  roots: [WF],
  children: { [WF]: ["a0", "a1", "a2"] },
  // 编排名刻意取短名：graphView 对标签走 cut(…, 13)，用长名会让下面的断言变成
  // 在测截断行为，而不是在测「run 组有没有被画出来」。截断另有专门的既有覆盖。
  workflows: { [WF]: { name: "wf-review", tokens: 12750007 } },
});

test("夹具自检：Workflow 虚拟节点不能出现在 agents 里（否则整组测试是空转）", () => {
  const d = wfTopo();
  assert.ok(!d.agents[WF], "虚拟节点混进了 agents —— 线上不是这样，缺陷复现不出来");
  assert.ok(d.workflows[WF], "workflows 表里应当有它");
  assert.deepEqual(d.tree.roots, [WF], "根应当只有虚拟节点，这正是线上的形状");
});

test("Workflow 虚拟节点能当根挂住 —— 改动前 roots 被滤空，agent 全平铺到第 1 层", () => {
  const d = wfTopo();
  const L = graphLayout(d);
  assert.equal(L.pos[WF].depth, 1, "run 组应当是第 1 层");
  for (const a of ["a0", "a1", "a2"]) {
    assert.equal(L.pos[a].depth, 2, `${a} 应当挂在 run 组下面（改动前是 1）`);
    assert.equal(L.parent[a], WF, `${a} 的父亲应当是 run 组（改动前无父亲）`);
  }
});

test("run 组的每个 agent 都有一条真的父子边，不再全从 main 出发", () => {
  const d = wfTopo();
  const L = graphLayout(d);
  const fromRun = paths(graphView(d)).filter((p) => p.sx === L.xOf(WF) && p.sy === L.yOf(WF) + 60);
  assert.equal(fromRun.length, 3, "3 个 agent 应有 3 条自 run 组出发的边（改动前 0 条）");
  const fromMain = paths(graphView(d)).filter((p) => p.sy === 14 + 40).length;
  assert.equal(fromMain, 1, "main 只应连到 run 组这 1 个根（改动前是 3 个平铺 agent）");
});

test("run 组节点渲染成独立形态，并托住运行级 token", () => {
  const svg = graphView(wfTopo());
  assert.ok(/class="gn wf/.test(svg), "run 组要有区分于 agent 的 class");
  assert.ok(svg.includes("wf-review"), "run 组要显示编排名");
  assert.ok(svg.includes("3 agent"), "run 组要显示名下 agent 数");
  assert.ok(svg.includes("12,750,007 tok"),
    "run 级 token 是 workflow 会话里 token 的唯一载体，必须显示出来");
});

test("run 组节点与 agent 方块尺寸一致 —— 换尺寸会破坏同层间隙的保证", () => {
  const d = wfTopo();
  // 排掉顶上那块 main（它本来就是另一个尺寸 GN_MW×GN_MH）。**用常量不手抄数值**：
  // 手抄 104 的话，改 GN_MW 这个与 run 组毫无关系的正当改动会让本条假红，而报错
  // 文案指着「run 组节点尺寸」，把排查方向指反。
  const rs = rects(graphView(d)).filter((r) => !(r.w === GEO.GN_MW && r.h === GEO.GN_MH));
  assert.ok(rs.length >= 4, "应有 1 个 run 组 + 3 个 agent 方块");

  assert.equal(new Set(rs.map((r) => r.w)).size, 1,
    "所有节点方块必须同宽；graphLayout 的「同层净间隙恒 = GN_HGAP」建立在槽宽统一上");
  // 高度同样要钉：run 组变高会直接吃掉下一行（行距 GN_ROW = GN_H + GN_VGAP），
  // 而同层间隙那条断言只看 x，察觉不到。
  assert.equal(new Set(rs.map((r) => r.h)).size, 1,
    "所有节点方块必须同高；run 组一旦比 agent 高，就会压进下一层的行位");
  assert.deepEqual(
    { w: rs[0].w, h: rs[0].h }, { w: GEO.GN_W, h: GEO.GN_H },
    "run 组与 agent 都必须用 GN_W×GN_H —— 尺寸是布局不变量的输入，不能各写各的");
});

test("泳道里 run 组自成一行 —— 缺了它，子行的缩进就指向一个不存在的父亲", () => {
  const d = wfTopo();
  const L = graphLayout(d);
  const lanes = laneView(d).split('<div class="lane">').slice(1);

  assert.equal(lanes.length, L.order.length,
    `泳道行数应与布局节点数一致（含 run 组）；实得 ${lanes.length} 行 / ${L.order.length} 个节点`);
  assert.equal(L.order[0], WF, "前序遍历下 run 组是第一行");
  assert.ok(lanes[0].includes("wf-review"), "第一行应当就是 run 组");
  assert.ok(lanes[0].includes("12,750,007 tok"), "run 组那行要托住运行级 token");

  // 与既有那条同形：每个带 └ 的行，上一行必须就是它的父节点。
  // run 行缺席时这条会连带失败 —— 行与 L.order 会整体错位一格。
  L.order.forEach((id: string, i: number) => {
    const pad = Number((lanes[i].match(/padding-left:(\d+)px/) || [])[1] ?? 0);
    assert.equal(pad, (L.pos[id].depth - 1) * 12, `${id} 的缩进要等于 (depth-1)*12`);
  });
  const gi = L.order.indexOf("a0");
  assert.ok(lanes[gi].includes('class="dep"'), "子 agent 要带 └ 标记");
  assert.equal(L.order[gi - 1], L.parent.a0, "带 └ 的行，上一行必须就是它的父节点");
});

test("fail-soft：tree 里的虚拟节点在 workflows 表里查不到时退回平铺，不白屏不抛错", () => {
  // 扩展装机后对着的是用户自己 clone 的 agent-trace（agentTracePath 可配），版本
  // 不一定跟得上。这里造的是最坏形状：tree.roots 引用了一个两张表里都解析不到的 id。
  //
  // **必须先用 workflows 造出来再删掉。** 直接写 mkGraphFixture({roots:[WF]}) 不带
  // workflows 是造不出这个场景的 —— 夹具会把 WF 当成一个普通 agent 建出来（没声明
  // 是 workflow 就不是 workflow，这是对的），于是它照样解析得到，测的不是同一件事。
  const d = wfTopo();
  delete d.workflows;
  delete d.agents.a2;
  d.tree.children[WF] = ["a0", "a1"];
  assert.ok(!d.workflows && !d.agents[WF], "WF 必须两张表里都查不到");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let L: any, svg = "", lanes = "";
  assert.doesNotThrow(() => { L = graphLayout(d); svg = graphView(d); lanes = laneView(d); });
  assert.deepEqual(Object.keys(L.pos).sort(), ["a0", "a1"], "解析不到的虚拟节点不该进布局");
  assert.ok(!svg.includes(WF) && !lanes.includes(WF), "解析不到的 id 不该被画出来");
  assert.equal((lanes.match(/class="lane"/g) || []).length, 2, "两个 agent 平铺成两行");
});

test("nodeOf 对未知 id 返回 null —— 三个视图的 fail-soft 都建立在这条上", () => {
  const d = wfTopo();
  assert.equal(nodeOf(d, "不存在的 id"), null);
  assert.equal(nodeOf(d, "a0").kind, "agent");
  assert.equal(nodeOf(d, WF).kind, "run");
});

// ── KPI 的 token 口径 ───────────────────────────────────────────────────────

test("token 合计直接取 Python 侧的 tokens_total，不在前端把两张表相加", () => {
  // 相加只在「agents 与 workflows 两侧不相交」时成立，而那不是被保证的不变量。
  // 判据与防双计的构造都在 collab_metrics（那边有夹具钉住），前端只显示。
  const body = slice("function kpis(m, ip)", "function laneView(d)");
  assert.ok(/m\.tokens_total/.test(body), "kpis 应当直接读 metrics.tokens_total");
  assert.ok(!/d\.agents[\s\S]{0,80}reduce/.test(body),
    "kpis 里出现了对 agents 求和的迹象 —— token 口径必须留在 Python 侧");
});

test("token 显示：有数就显示，null 显示「—」而不是 0", () => {
  const base = { parallelism: 0.5, union_sec: 10, serial_only_sec: 1, msg_fail_rate: null };
  const withTok = kpis({ ...base, tokens_total: 12750007, tokens_runs: 12750007, tokens_agents: 0 }, false);
  assert.ok(withTok.includes("12,750,007"), "总计应当显示出来");
  assert.ok(withTok.includes("run 级 12,750,007"),
    "全 workflow 的会话 tokens_agents 是 0，要标出构成，免得被读成漏数");

  const noTok = kpis({ ...base, tokens_total: null, tokens_runs: null, tokens_agents: null }, false);
  const cell = (noTok.match(/<b>[^<]*<\/b><span>token[^<]*<\/span>/) || [])[0] || "";
  assert.ok(cell.includes("—"), `没拿到任何回执时应显示「—」，实得：${cell}`);
  assert.ok(!/<b>0<\/b>/.test(noTok), "不能把「没拿到回执」显示成一个假的 0");
});
