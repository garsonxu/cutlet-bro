// 协作树 panel 标签（context key `cutletBro.hasCollab`）判据的回归测试。
//
// 被测的问题：原实现是 `board.sessions.some((s) => s.has_teammates)` —— 每帧重算、
// 可升可降。降下来的那三条路里，第一条是**用户可触发、可无限期持续**的活 bug：
//   搜索框输一个词 → refresh() 带 `--grep=` 取数 → Python 侧把 infos 换成搜索结果集 →
//   结果集里恰好没有派过 agent 的会话 → some() 假 → 标签消失。而 autoRefresh() 在
//   searchQuery 存在时直接 return，**标签一直不回来**，直到用户想起来清空搜索框。
//   期间行内那个 ▸ 协作按钮还在（它按行判 has_teammates，不受结果集大小影响），
//   点下去 `cutletBro.collab.focus` 因为 view 不存在而静默失效 —— 按钮变死键。
// 修法是把判据单调化：只置 true、永不置 false。
//
// **本文件分三段，钉的东西不一样，别混着读**：
//   ① 跨帧接线（最前面那组）——驱动 updateCollabContext()，断言**真正写进 setContext 的
//      那个 boolean**。活 regression 的守卫在这里，模块级种子 false 也在这里钉。
//   ② 静态闸——盯住「context key 只有一个写入点、且它真的被调用」。跨帧那组测的是被导出
//      的接线函数，测不到「refresh() 有没有绕过它」；这道闸补的就是那一格。
//   ③ 纯判据（后半段）——nextCollabContext 的代数契约。便宜、好读，但**它单独挡不住这个
//      bug**：本文件第一版只有这一段，对抗复核把 refresh() 的调用点原样换回
//      `sessions.some(…)`，51 条用例全绿。教训记在这儿：被测的是三行自明的代数，没被测的
//      接线才是唯一会坏的地方。
//
// 取数失败 / 首帧那两条不是能演出来的现象，但同属一个判据，一并钉住。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { makeHome, findExtensionRoot } from "./_fixture";

// 调用顺序是硬约束（见 _stub.ts）：makeHome → installVscodeStub → 才 require。
// nextCollabContext 自己是纯函数不读盘，但 extension.js 会 require collabView.js，
// 那边的 PROJECTS_DIR / SPAWN_FLAG_DIR 在 require 那一刻就 os.homedir() 求值了 ——
// 少了 makeHome 就会去翻用户真实的 ~/.claude/projects。
makeHome();
const vs = installVscodeStub();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ext = require(path.join(findExtensionRoot(), "out", "extension.js")) as any;
const { nextCollabContext, updateCollabContext } = ext;

/** 派过 agent 的会话 / 没派过的会话。只有 has_teammates 一个字段进判据。 */
const withAgent = { has_teammates: true };
const noAgent = { has_teammates: false };

// ── ① 跨帧接线 ────────────────────────────────────────────────────
//
// updateCollabContext 读写模块级的 everHadCollab，**这一组用例因此是有状态、按顺序跑的**
// （node:test 的顶层同步用例按声明顺序执行）。单调性决定了这个状态**不可能重置**——没有
// 也不该有 reset 出口，那等于给单调性开后门。所以：
//   * 这一组必须留在文件最前，第一条必须是「首帧」；
//   * 新用例往**文件末尾**追加，别插到这一组前面（插进去会先把 everHadCollab 顶成 true，
//     首帧那条就永远绿不了/红得莫名其妙）。

/** 读最近一次真正写进 `cutletBro.hasCollab` 的值。
 *  刻意读 stub 记下的 args 而不是函数返回值——「算对了但没写进 context」也是一种坏法。 */
function lastCtxWrite(): unknown {
  const w = vs.commands.filter(
    (c) => c.cmd === "setContext" && c.args[0] === "cutletBro.hasCollab");
  assert.ok(w.length > 0, "这一帧根本没写 cutletBro.hasCollab");
  return w[w.length - 1].args[1];
}

test("跨帧①首帧：种子是 false —— 从没派过 agent 的机器不该亮标签", () => {
  // 钉的是模块级 `let everHadCollab = false` 那个**初值**，不是判据函数。
  // 对抗复核实测：只把种子改成 true，纯判据那 7 条一条都不会红。
  vs.reset();
  updateCollabContext([noAgent, noAgent]);
  assert.equal(lastCtxWrite(), false, "首帧没证据时宁可不显示（安全方向）");
});

test("跨帧②出现协作会话 → 写 true", () => {
  vs.reset();
  updateCollabContext([noAgent, withAgent]);
  assert.equal(lastCtxWrite(), true);
});

test("跨帧③随后结果集不含协作会话 → 仍然写 true ← 活 regression 的守卫", () => {
  // 这三帧就是搜索态的真实序列：用户搜一个词 → 结果集里没有派过 agent 的会话。
  // 非单调实现在这里写 false，标签消失且**不会自己回来**（autoRefresh 在搜索态直接
  // return，只有清空搜索框才会再取一次数）。
  vs.reset();
  updateCollabContext([]);                    // 搜索一条没命中
  assert.equal(lastCtxWrite(), true, "搜索结果集变小不是「协作没发生过」");

  vs.reset();
  updateCollabContext([noAgent, noAgent]);    // 命中几条、但都没派过 agent（比空集更常见）
  assert.equal(lastCtxWrite(), true);

  vs.reset();
  updateCollabContext(null);                  // 顺带：取数失败也不该把已亮的标签抹掉
  assert.equal(lastCtxWrite(), true);
});

// ── ② 静态闸 ──────────────────────────────────────────────────────

test("静态闸：context key 只有一个写入点，且那个写入点真的被调用", () => {
  // 上面那组测的是「被导出的接线函数自己对不对」，测不到「refresh() 有没有绕过它」——
  // refresh 不导出、且要 spawn python + statusBar 才跑得起来，端到端驱动它的代价远超收益。
  // 这道闸从编译产物上把那一格补掉，两条变异都会被它抓住：
  //   * 把 refresh() 换回内联 setContext（updateCollabContext 还在）→ 写入点变 2 处 → 红
  //   * 连 updateCollabContext 一起删掉、只留内联 → 下面第二条断言 → 红
  // fail 方向是「多写一处就红」，宁可误报也不放行（§10⑧）。
  const js = fs.readFileSync(path.join(findExtensionRoot(), "out", "extension.js"), "utf8");

  // 注释里提到这个 key 不会误命中：这里要的是完整的调用语法，散文用的是反引号。
  const writes = js.match(/executeCommand\(\s*"setContext"\s*,\s*"cutletBro\.hasCollab"/g) ?? [];
  assert.equal(writes.length, 1,
    `cutletBro.hasCollab 的写入点应当只有 updateCollabContext 一处，实际 ${writes.length} 处。` +
    "多一处就意味着两条路径会互相覆盖，单调性不再成立。");

  // 定义算 1 处；≥2 说明模块内至少有一个调用点（即没被旁路成死代码）。
  // 本仓库没有 eslint、tsconfig 也没开 noUnusedLocals，未引用的导出没有别的闸能发现。
  const refs = js.match(/\bupdateCollabContext\(/g) ?? [];
  assert.ok(refs.length >= 2,
    "out/extension.js 里 updateCollabContext 只有定义没有调用 —— 接线被谁摘掉了。");
});

// ── ③ 纯判据契约 ──────────────────────────────────────────────────

test("从没派过 agent → 不显示标签", () => {
  assert.equal(nextCollabContext(false, [noAgent, noAgent]), false);
});

test("派过一次 → 显示标签", () => {
  assert.equal(nextCollabContext(false, [noAgent, withAgent]), true);
});

test("已显示后 sessions 变空（搜索结果集不含协作会话）→ 仍然显示", () => {
  // 跨帧③在判据层的对应条。**守 bug 的是跨帧③，不是这一条**——这一条只说明代数对，
  // 调用点绕过去它照样绿（第一版就是这么放过去的）。
  assert.equal(nextCollabContext(true, []), true, "搜索结果集变小不是「协作没发生过」");
});

test("已显示后结果集里全是没派过 agent 的会话 → 仍然显示", () => {
  // 上一条的近亲：搜索命中了几条、但都不带 agent。真实搜索比空集更常落在这里。
  assert.equal(nextCollabContext(true, [noAgent, noAgent]), true);
});

test("sessions=null 不抛异常 —— 这是 null 安全，保值不归它管", () => {
  // 名字别再写成「保持上一个值」（第一版就是，名不副实）：prev=true 在 `if (prev) return
  // true` 那一行就短路了，根本进不到 null 这一支；prev=false 时 `return prev` 与
  // `[].some()` 的结果不可区分。这两条断言实测钉住的只有「别让 null.some() 崩」。
  // 真正的保值由单调性负责，看跨帧③最后一帧。
  assert.equal(nextCollabContext(true, null), true);
  assert.equal(nextCollabContext(false, null), false);
});

test("首帧空列表（prev=false）→ 不显示（安全方向）", () => {
  // 单调化只保证不回落，不保证会亮。没证据时宁可不显示 —— 给从没派过 agent 的人一个
  // 点进去只有空面板的常驻标签，正是当初拆容器欠下的那笔账。
  assert.equal(nextCollabContext(false, []), false);
});

test("字段缺失（undefined）不算派过 agent", () => {
  // has_teammates 是可选字段：旧版 session_state.py 的 JSON 里可能整个没有这个 key。
  assert.equal(nextCollabContext(false, [{}, {}]), false);
});
