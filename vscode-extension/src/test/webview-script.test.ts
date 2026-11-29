// 主看板 webview 内联脚本的三条结构闸（0.11.4）。
//
// 为什么是扫源码文本：这段脚本住在 renderShell() 的模板字符串里，只在 VS Code 的 webview 里跑，
// node 测试里没有 DOM，也没人执行过它 —— 所以 2026-08-29 引入的 `LOADING_ROW` 悬空引用
// （一个从没定义过的常量）在仓里躺了五周，没有任何测试变红。它一旦触发，同一帧的显隐、勾选重放、
// 回执全被跳过，扩展收不到回执就每三拍重注入一次骨架，看板整块反复重载。
// 口径同 csp-nonce.test.ts：只看源码结构，不跑脚本。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { findExtensionRoot } from "./_fixture";

const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

/** renderShell() 里那段内联 <script> 的正文。锚在函数体里，免得命中别处的 <script>。 */
function shellScript(src: string): string {
  const fn = src.indexOf("function renderShell(");
  assert.ok(fn > 0, "找不到 renderShell");
  const open = src.indexOf("<script nonce=", fn);
  const body = src.indexOf(">", open) + 1;
  const close = src.indexOf("</script>", body);
  assert.ok(open > 0 && close > body, "renderShell 里找不到内联 <script>");
  return src.slice(body, close);
}

/** 去掉注释和字符串字面量，只留代码。粗糙但够用：脚本里没有正则字面量里嵌引号这种写法。 */
function codeOnly(js: string): string {
  return js
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
}

/** 脚本里用到、却没在脚本里声明的全大写常量（含下划线的那种，如 LOADING_ROW）。 */
export function undeclaredConsts(script: string): string[] {
  const code = codeOnly(script);
  const used = new Set([...code.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)].map((m) => m[0]));
  const declared = new Set([...code.matchAll(/\b(?:const|let|var|function)\s+([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1]));
  return [...used].filter((x) => !declared.has(x)).sort();
}

test("webview 脚本里用到的全大写常量都有定义（LOADING_ROW 那类悬空引用）", () => {
  assert.deepEqual(undeclaredConsts(shellScript(SRC)), []);
});

test("阴性对照：检测器认得出 LOADING_ROW 那种写法", () => {
  const bad = 'const MORE_N = "x";\n// 注释里的 FOO_BAR 不算\nfunction f() { return html || LOADING_ROW.replace("{sid}", sid); }';
  assert.deepEqual(undeclaredConsts(bad), ["LOADING_ROW"]);
});

test("applyExpanded 只在 applyView 里调：别的路径单独调它会漏掉显隐（agent 行露在收起的链下面）", () => {
  const code = codeOnly(shellScript(SRC));
  const calls = [...code.matchAll(/\bapplyExpanded\(\)\s*;/g)].length;
  assert.equal(calls, 1, `applyExpanded() 被调了 ${calls} 次，应只在 applyView 里调一次`);
  assert.match(code, /function applyView\(\)\s*\{\s*applyExpanded\(\);\s*applyCollapse\(\);/,
    "applyView 先插 agent 行、再算显隐");
  for (const fn of ["toggleAgents", "toggleGroup"]) {
    const at = code.indexOf(`function ${fn}(`);
    assert.ok(at > 0, `找不到 ${fn}`);
    const body = code.slice(at, code.indexOf("\n    }", at));
    assert.match(body, /applyView\(\)/, `${fn} 要走 applyView`);
  }
});

test("整表刷新帧的回执写在 finally 里：重放抛错时文档是活的，不该触发重注入骨架", () => {
  const code = codeOnly(shellScript(SRC));
  assert.match(code, /finally\s*\{\s*vscode\.postMessage\(\{\s*type:\s*""\s*\}\);?\s*\}/,
    "回执要在 finally 里");
  const fin = code.search(/finally\s*\{\s*vscode\.postMessage/);
  const req = code.lastIndexOf("requestAgents(sid)", fin);
  const tryAt = code.lastIndexOf("try {", fin);
  assert.ok(req > 0 && req < tryAt, "取 agent 数据排在重放（try）之前，重放抛错也不会卡住取数");
});

test("▸N 的 .open 按状态设、开和关两个方向都设，箭头跟着 .open 转（0.11.8）", () => {
  // 0.11.8 之前 ▸N 的 .open 只在 applyExpanded 里加、从不摘，箭头也不转：收起后底色要等下一帧整表刷新才掉。
  const code = shellScript(SRC);   // 不用 codeOnly：要看字符串字面量里的类名
  const body = (name: string) => {
    const at = code.indexOf(`function ${name}(`);
    assert.ok(at > 0, `找不到 ${name}`);
    return code.slice(at, code.indexOf("\n    }", at));
  };
  const coll = body("applyCollapse");
  assert.match(coll, /\.mates[\s\S]*?classList\.toggle\("open", [^)]*expanded\.has\(/, "▸N 的 .open 没按 expanded 设");
  assert.doesNotMatch(body("applyExpanded"), /"open"/, "applyExpanded 又自己加 open 了：只加不摘，收起后摘不掉");
  assert.match(SRC, /\n  \.open > \.twistie \{ transform: rotate\(90deg\); \}/, "箭头不跟着 .open 转");
});

test("子 agent 行跟着父行那一块的车道宽度缩进：applyExpanded 把父行的 --gut 抄过去（0.13.0）", () => {
  const code = shellScript(SRC);   // 不用 codeOnly：要看的就是字符串字面量里的变量名
  const at = code.indexOf("function applyExpanded(");
  assert.ok(at > 0, "找不到 applyExpanded");
  const body = code.slice(at, code.indexOf("\n    }", at));
  assert.match(body, /tr\.style\.getPropertyValue\("--gut"\)/, "没读父行的 --gut");
  assert.match(body, /n\.style\.setProperty\("--gut", [^\n]*String\(\+gut \+ 1\)[^\n]*: gut\)/, "没抄到 agent 行上；总台树里（data-tree=desk）要比父行再缩一道（0.52.0，plan 401）");
  assert.match(body, /tr\.getAttribute\("data-tree"\) === "desk"/, "只有总台树里的subagent行多缩一道，别的树照旧抄父行");
  assert.match(SRC, /table tr\.agent-row > td\.title,[^{]*\{ padding-left: calc\(var\(--x0\) \+ var\(--tree-indent, 0px\) \+ \d+px \+ var\(--gut, 0\)/,
    "样式表里 agent 行的缩进没按 --gut 算");
  assert.doesNotMatch(body, /under-link|fan-d|tree-d/, "0.11.30 列表树的缩进类都退役了");
});

test("车道图：画线的路径算法原样注入；开合存在 webview 里、点开关与就绪时整份发给宿主；画线在筛选之后", () => {
  const script = shellScript(SRC);
  assert.match(script, /\$\{lanePaths\.toString\(\)\}/, "lanePaths 没注入");
  const code = codeOnly(script);
  assert.match(code, /type: "", fold: laneFold/, "点开关没把开合发给宿主");
  assert.match(code, /type: "", laneFold \}/, "就绪消息没带开合：宿主首帧会按默认开合画");
  const filt = code.slice(code.indexOf("function applyFilter("), code.indexOf("\n    }", code.indexOf("function applyFilter(")));
  assert.match(filt, /drawLanes\(\);\s*$/, "筛完没重画车道（藏掉的行还连着线）");
  assert.match(code, /document\.createElementNS\(NS, tag\)/, "边要用 DOM API 画，id 不经 HTML 解析");
  assert.match(code, /mask: ""/, "边要挂遮罩：圆点半透明，线从节点中心画起会透出来");
  assert.doesNotMatch(code, /chainsOpen|fansOpen|toggleChain|toggleFan|data-fold/, "0.11.30 列表树的开关都退役了");
});


test("「单独的会话」那一行头（0.22.0）：点它走 toggleSolo、收起认 data-solo；区间选只取量得到盒子的行", () => {
  const code = shellScript(SRC);   // 不用 codeOnly：要看字符串字面量里的类名与属性名
  const body = (name: string) => {
    const at = code.indexOf(`function ${name}(`);
    assert.ok(at > 0, `找不到 ${name}`);
    return code.slice(at, code.indexOf("\n    }", at));
  };
  assert.match(code, /if \(a === "toggleSolo"\) \{ toggleGroup\(act\.getAttribute\("data-solo"\)\); return; \}/, "点头这一行没分发");
  const coll = body("applyCollapse");
  assert.match(coll, /getAttribute\("data-solo"\)/, "applyCollapse 不认成员行上的 data-solo");
  assert.match(coll, /querySelectorAll\("tr\.solo-head"\)/, "头这一行的箭头与分界没跟着收起态设");
  const ts = body("toggleSel");
  assert.match(ts, /\.filter\(\(r\) => r\.getClientRects\(\)\.length\)/, "区间选会把收着的行一起选进去");
  assert.match(ts, /if \(a >= 0 && b >= 0\) \{[\s\S]*?\} else \{\s*if \(sel\.has\(sid\)\)/, "锚点量不到时没退回单行切换");
  // 样式：字色与内边距同树头，收起时底边画块尾那条分界
  assert.match(SRC, /#board tr\.lane-head td, #board tr\.solo-head td \{ padding-top: 8px;/);
  assert.match(SRC, /#board tr\.solo-head\.folded::after \{[^}]*var\(--vscode-tree-indentGuidesStroke/);
});

test("「待接手」点过来的定位（0.23.0）：locate 消息有分发；要宿主重画的先放开再等全量帧；webview 里能放开的就地放开；滚动停下再标", () => {
  const code = shellScript(SRC);   // 不用 codeOnly：要看字符串字面量里的类名与属性名
  const body = (name: string) => {
    const at = code.indexOf(`function ${name}(`);
    assert.ok(at > 0, `找不到 ${name}`);
    return code.slice(at, code.indexOf("\n    }", at));
  };
  assert.match(code, /if \(m && m\.type === "locate"\) \{ locate\(m\); return; \}/, "locate 消息没分发");
  const lo = body("locate");
  assert.match(lo, /let wait = !lastFull;/, "手上不是全量帧（还是搜索结果）时要等");
  assert.match(lo, /if \(m\.clearSearch && box && \(box\.value \|\| !emptySent\)\) \{ box\.value = ""; applyFilter\(\); submitSearch\(""\); wait = true; \}/,
    "在搜索里要退出搜索（同 Esc）；空查询已经发过才不重发，框里的字删光了却没提交时照样要发");
  assert.match(body("submitSearch"), /emptySent = !q;/);
  assert.match(code, /lastFull = m\.full !== false;\n\s+if \(lastFull\) emptySent = false;/, "全量帧回来了，下次退出搜索要重新发");
  assert.match(lo, /if \(m\.proj && laneFold\[m\.proj\] === false\) \{ setLaneFold\(m\.proj, true\); wait = true; \}/,
    "你点过收起的plan行里的会话不在 DOM 里，要先展开、宿主重画");
  assert.match(lo, /if \(wait\) \{ locateAfter = m\.sid; return; \}/);
  const row = body("locateRow");
  assert.match(row, /\[tr\.getAttribute\("data-gid"\), tr\.getAttribute\("data-solo"\)\]/, "组收起与「单独的会话N」收起都要放开");
  assert.match(row, /collapsed\.delete\(k\)/);
  assert.match(row, /persistCollapse\(\); applyView\(\);/, "放开要持久化，同手点开");
  assert.match(row, /tr\.classList\.contains\("f-miss"\)/, "被边敲边筛筛掉的要清掉查询");
  assert.match(row, /\(innerHeight - top\) \/ 3/, "滚到可见区三分之一高处");
  assert.match(row, /addEventListener\("scrollend", fin, \{ once: true \}\);\s*setTimeout\(fin, 900\);/, "等滚动停下，要有兜底");
  assert.match(row, /if \(reduce\) \{ mark\(\); return; \}/, "减弱动效时直接标");
  // 每帧画完先把标着的那一行接着标上（整块重画会换掉它），再消费 locateAfter（排在 applyView 之后、回执之前）
  assert.match(code, /applyView\(\);\n\s+applySel\(\);[^\n]*\n\s+reMarkLocated\(\);\n\s+if \(lastFull && locateAfter\) \{ const sid = locateAfter; locateAfter = null; locateRow\(sid\); \}/);
  const rem = body("reMarkLocated");
  assert.match(rem, /row\.style\.animationDelay = -\(Date\.now\(\) - locatedMark\.at\) \+ "ms";/, "重画后要从褪到的地方接着褪，不是从头再闪");
  assert.match(body("markLocated"), /setTimeout\(\(\) => \{\s*locatedMark = null;/, "2.4秒后要撤，撤的是此刻画着的那一行");
  assert.match(SRC, /#board tr\.located \{ animation: cb-locate 2\.4s ease-out 1; \}/);
  assert.match(SRC, /@media \(prefers-reduced-motion: reduce\) \{[^@]*#board tr\.located \{ animation: none;/);
});
