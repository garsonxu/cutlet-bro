// 协作树 webview 的 render() 分支覆盖 —— 每一种状态都必须留着回去的路。
//
// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 这个文件与 graph-layout.test.ts 一样用「源码切片 + new Function」的手法， │
// │ 原因相同：被测代码住在 collabView.ts 的 shell() 模板字符串里，tsc 眼中   │
// │ 那只是一个长字符串常量，import 不到。**不要照抄这个模式写新测试**，      │
// │ 普通模块请照 session-resolve.test.ts 写。                                │
// │                                                                         │
// │ 与 graph-layout.test.ts 的分工：那边测布局算出来的坐标，这边测 render()  │
// │ 到底进了哪个分支、渲出来的东西里有没有返回条、事件挂上没有。             │
// └─────────────────────────────────────────────────────────────────────────┘
//
// 守的是什么：
//
//   render() 里原本有两处 `r.textContent='加载中…'; return;`。它们
//   ① 不带返回条，② **绕过函数末尾统一挂事件的那一段** —— 所以哪怕把返回条拼进
//   字符串，点它也不会有反应。结果是整个面板塌成一行裸文字：返回条、tab、会话 id
//   全没。用户是从主看板下钻进来的，此刻连回去的路都找不到。
//
//   第二处（S.data 为空）**在每次切换会话时必然经过**：adopt() 清 lastData，
//   紧接着 frame() 就返回 kind:"data" + data:undefined，一直持续到下一次取数回来。
//   所以它不是罕见边角，是「解锁 / 下钻 / 自动跟随切走」这些动作的必经之路。
//
// 故这里**真的执行 render()**，而不是对源码做文本断言 —— 文本断言证明不了
// 「点得动」，而点不动正是这个缺陷最要命的那一半。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { findExtensionRoot, mkGraphFixture } from "./_fixture";

const SRC = path.join(findExtensionRoot(), "src", "collabView.ts");
const src = fs.readFileSync(SRC, "utf8");

/** 与 graph-layout.test.ts 同款：三种失败要分得开，含糊的红灯会训练人忽略红灯。 */
function slice(from: string, to: string): string {
  for (const [label, anchor] of [["起始", from], ["结束", to]] as const) {
    const n = src.split(anchor).length - 1;
    if (n === 0) throw new Error(`切片${label}锚点找不到：${anchor}\n  → 有人改了 collabView.ts，来这里更新锚点。`);
    if (n > 1) throw new Error(`切片${label}锚点出现 ${n} 次（必须唯一）：${anchor}`);
  }
  return src.slice(src.indexOf(from), src.indexOf(to));
}

/** 剔掉注释再做源码匹配。
 *
 * **不剔就会恒红**：render() 里那段解释缺陷的注释本身就写着「原本各写着
 * r.textContent='加载中…' 然后 return」，任何针对缺陷形状的正则都会命中它。
 * 这是 csp-nonce.test.ts 记过的同一个坑（那边恒绿、这边恒红）。
 *
 * **只剔整行 `//` 不够**：行尾注释与块注释同样会造假红 —— 复核实测，往
 * render() 里塞一句行尾注释就能让守卫红在一个根本不存在的代码问题上，而报错文案
 * 还言之凿凿地指着代码。
 *
 * 已知限制：字符串字面量里的 `//`（如 URL）会被误当成注释起点。被测的这段里没有；
 * 真出现了表现为「少匹配」而不是假红，方向是安全的。 */
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")   // 块注释
    .replace(/\/\/[^\n]*/g, "");        // 整行 + 行尾注释
}

/** 记录型 DOM。只实现 render() 真正用到的那几个成员，多一个都不加 ——
 *  stub 越像真 DOM 越容易在别处骗过断言。 */
function mkDom() {
  const bound: string[] = [];
  const root = {
    _html: "", _text: null as string | null,
    set innerHTML(v: string) { this._html = v; },
    get innerHTML() { return this._html; },
    // 走到这条 setter 就说明进了「裸文字」的老路径，用例据此判定
    set textContent(v: string | null) { this._text = v; },
    get textContent(): string | null { return this._text; },
    querySelector(sel: string) {
      if (sel === ".gwrap") return null;              // 没有横向滚动容器
      const id = sel.replace(/^#/, "");
      if (!root._html.includes(`id="${id}"`)) return null;
      return { addEventListener: () => { bound.push(id); } };
    },
    querySelectorAll() { return [] as unknown[]; },
  };
  const document = {
    getElementById: () => root,
    createElement: () => ({
      _t: "",
      set textContent(v: unknown) { this._t = v == null ? "" : String(v); },
      get innerHTML() {
        // 只还原 innerHTML 本身的语义（& < >）。引号由 esc() 自己 replace ——
        // 这里再转一遍就会把 &quot; 里的 & 又转成 &amp;，症状很难看懂。
        return this._t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      },
    }),
  };
  return { root, document, bound };
}

/** 编译整段 webview 脚本。`vs` / `view` / `S` 在切片之外声明（就在 <script> 开头），
 *  故这里自己造，并把 S 做成可注入的。 */
function mkView() {
  const dom = mkDom();
  const body = "const vs={postMessage(){}};let view='lane';let S=null;"
    + "const document=arguments[0];"
    + slice("function esc(s)", "window.addEventListener")
    + "\nreturn { render, esc, setS(v){ S=v; } };";
  const api = new Function(body)(dom.document);
  return { ...api, ...dom };
}

/** 一份能正常渲染的 payload，用作对照组。 */
const okData = () => {
  const d = mkGraphFixture({ roots: ["a0"] });
  d.metrics = {
    parallelism: 0.5, union_sec: 10, serial_only_sec: 1, msg_fail_rate: null,
    tokens_total: null, tokens_runs: null, tokens_agents: null,
  };
  return d;
};

// ── 返回条：六个分支一个都不能少 ─────────────────────────────────────────

const BRANCHES: Array<[string, unknown]> = [
  ["S 还没到（webview 刚起来）", null],
  ["data 为空（切换会话的必经之路）", { kind: "data", data: undefined, origin: "guess" }],
  ["setup（没配 agentTracePath）", { kind: "setup", msg: "要配路径", hint: "去设置里填" }],
  ["empty（工作区里没会话）", { kind: "empty", msg: "没找到会话" }],
  ["error（取数失败）", { kind: "error", msg: "取数失败" }],
  ["data 正常", { kind: "data", data: okData(), origin: "guess" }],
];

for (const [name, S] of BRANCHES) {
  test(`返回条在「${name}」这个分支里存在，而且点得动`, () => {
    const v = mkView();
    v.setS(S);
    v.render();
    assert.equal(v.root.textContent, null,
      "走到了 r.textContent 那条裸文字老路 —— 面板会塌成一行，返回条/tab/会话 id 全没");
    assert.ok(v.root.innerHTML.includes('id="back"'),
      `这个分支渲出来的 HTML 里没有返回条：${v.root.innerHTML.slice(0, 120)}`);
    assert.ok(v.bound.includes("back"),
      "返回条渲出来了但没挂上点击事件 —— 早退会跳过函数末尾统一挂事件的那一段，"
      + "光把返回条拼进字符串是不够的，这正是本条断言要抓的那一半");
  });
}

test("加载中的两个分支给的是同一句人话，不是空白", () => {
  for (const S of [null, { kind: "data", data: undefined, origin: "guess" }]) {
    const v = mkView();
    v.setS(S);
    v.render();
    assert.ok(v.root.innerHTML.includes("加载中"),
      "加载态要明说在加载，别渲成空白 —— 空白和「坏了」分不开");
  }
});

test("阴性对照：正常 data 分支该有的东西一样都没少", () => {
  // 上面那组只查返回条。若有人把所有分支都改成只渲一个返回条，那组会全绿。
  const v = mkView();
  v.setS({ kind: "data", data: okData(), origin: "guess" });
  v.render();
  const h = v.root.innerHTML;
  assert.ok(h.includes('data-v="lane"'), "正常分支应当有视图切换 tab");
  assert.ok(h.includes("并行度"), "正常分支应当有 KPI");
  assert.ok(!h.includes("加载中"), "正常分支不该显示加载态");
});

test("阴性对照：render() 里不该出现任何早退", () => {
  // 上面的执行型断言只覆盖 S 的几种取值。这条守的是「别人又加一条新分支时顺手抄回
  // 老写法」—— 那种新分支不在 BRANCHES 里，执行型断言逮不到。
  //
  // **守的是「早退」这件事本身，不是某一种写法。** 上一版只匹配字面
  // `r.textContent=`， 复核实测两种绕法全绿：
  //     r.innerHTML='…'; return;                → pass 156 / fail 0
  //     const q=r; q.textContent='…'; return;   → pass 156 / fail 0
  // 缺陷形状与被修掉的那两处一模一样（不带返回条 + 早退绕过末尾统一挂事件那段），
  // 只是换了 DOM 属性或变量名。而 `r.textContent` 这个写法此刻在本文件里已经被删
  // 干净，恰恰是最不可能被抄回来的那一种 —— 守它等于没守。
  //
  // 早退是这类缺陷的**共同必要条件**：只要还从末尾那条统一出口走，事件就一定挂得上。
  // 剔掉注释后 render() 里一条 return 都没有，所以这条对现状恒绿，两种绕法都逮得住。
  const body = stripComments(slice("function render()", "window.addEventListener"));
  assert.ok(!/\breturn\s*;/.test(body),
    "render() 里出现了早退 —— 它绕过末尾统一挂事件那段，会让新分支再次没有可点的"
    + "返回条（就算把返回条拼进了 HTML 也点不动）。请改成设 html、走同一条出口。");
});

// ── esc()：属性位兜底──────────────────────────────────────────

test("esc() 连引号一起转 —— 属性位拼接靠它兜底", () => {
  const { esc } = mkView();
  assert.equal(esc('a"b'), "a&quot;b", "双引号会提前闭合 class=\"…\"");
  assert.equal(esc("a'b"), "a&#39;b");
  assert.equal(esc("<x>&"), "&lt;x&gt;&amp;", "原有的 & < > 转义不能坏");
  assert.equal(esc(null), "", "null 仍然转成空串，不是字面量 null");
});

test("esc() 不重复转义 —— & 只转一次", () => {
  // 这条抓的是「stub 或实现里把引号转了两遍」：&quot; 里的 & 再被转成 &amp;，
  // 界面上会冒出 &amp;quot;。改 esc() 时最容易踩的就是这个。
  const { esc } = mkView();
  assert.equal(esc("&quot;"), "&amp;quot;", "输入里的 & 转一次就够");
  assert.ok(!esc('"').includes("&amp;"), "输出的 &quot; 里的 & 不该再被转一遍");
});

test("三处属性位的实际入参：带引号也不会撑破 class 属性", () => {
  // 攻击面很窄 —— 那三处今天的入参都是 a.state（Python 侧的四值枚举）和自家字面量，
  // **注不进去**，所以这不是安全修复。但把不变量钉住，等哪天有人把一个可控字段
  // 拼进属性位时，不至于同时踩两个坑。
  const { esc } = mkView();
  const attr = 'class="st ' + esc('RUN" onload="boom()') + '"';
  assert.ok(!/onload="boom/.test(attr.replace(/&quot;/g, "")) || attr.includes("&quot;"),
    "引号必须被转义，否则属性提前闭合");
  assert.equal(attr.split('"').length - 1, 2, "整段里只应剩下界定属性值的那两个引号");
});
