// Python 的 `est_reason` ↔ TS 的 `EST_WHY` ↔ 中英文案表 ↔ **渲染消费点**，四者必须对得上。
//
// **为什么需要这组断言**：这是一条**跨语言、跨文件**的契约，而它的两端由不同的人在不同的
// PR 里改。 给 Python 侧加了第三种成因（当时叫 `外部账单插件-no-data`，0.36.0 起叫 `provider-no-data`），
// 同时在 TS 侧建了 `EST_WHY` 查表并补了中英两条文案 —— 全对，但**一条自动化断言都没有**。下次谁在
// Python 侧加第四种成因、忘了改 TS，后果是 tooltip 静默退回默认文案「没有可用的账单来源」，而那对一台
// **有**账单来源的机器是句假话，会把排查的人往完全错误的方向带。
//
// 0.36.0：成因改成不点名具体账单来源的通用名，扩展另认旧名一个版本（`EST_REASON_LEGACY`，
// 旧名映射到新名，不进 EST_WHY）；账单插件可以在 `usage.est_text` 里给自己的说法，有就用它。
// Python 的产出点也从三元链内联改成了先算 `reason = (...)` 再 `"est_reason": reason`，产出侧扫描跟着顺藤摸瓜。
//
// 失败形态是**无声的**：没有异常、没有崩溃、界面照常渲染，只是那句解释是错的。
//
// ⚠️ **初版这组断言可被三种合法写法静默绕过**：
//   A. Python 侧新成因用单引号写 `'provider-throttled'` —— 初版正则只认双引号；
//   B. 名字里带下划线 `"provider_throttled"` —— 初版字符集是 `[a-z0-9-]`；
//   C. 把渲染消费点掏空成 `why: t("bar.estWhy.none")` —— `EST_WHY` 沦为死代码、三种成因
//      全糊成一句，**等于把这个 feature 整个还原**，而扫源码的断言毫无反应。
// A/B 靠「Python 侧收成 `_EST_REASONS` 元组、这里只解析那个固定形状」堵掉；
// C 扫文本永远守不住，只能**真调 `renderTopBar()`** —— 为此把它导出了（理由见那里）。
//
// **读 SSOT 而不是扩展里的副本**：`demos/cutlet-bro/scripts/` 是源，扩展的 `scripts/` 是
// `npm run sync-scripts` 拷过去的。两份逐字一致另有 CI 闸守着，这里读源才是读契约本身。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

function readSources(): { py: string; ts: string } {
  const root = findExtensionRoot();
  return {
    py: fs.readFileSync(path.join(root, "..", "scripts", "system_metrics.py"), "utf8"),
    ts: fs.readFileSync(path.join(root, "src", "extension.ts"), "utf8"),
  };
}

/** 从指向 `(` 的下标起做括号配对，返回括号内原文。比 `[^)]*` 稳：后者停在第一个右括号。 */
function insideParens(s: string, openIdx: number): { inner: string; endIdx: number } {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return { inner: s.slice(openIdx + 1, i), endIdx: i };
  }
  throw new Error("括号不配对 —— 解析失效了");
}

/** 解析 Python 侧的 `_EST_REASONS = (...)` —— 形状固定，不引号敏感、不字符集敏感。 */
function pythonReasons(py: string): string[] {
  const m = /^_EST_REASONS\s*=\s*\(/m.exec(py);
  assert.ok(m, "在 system_metrics.py 里找不到 `_EST_REASONS = (...)`。"
    + " 它是 est_reason 全部取值的唯一登记处；改名或改形状了就要同步改本文件的解析。");
  const { inner, endIdx } = insideParens(py, m!.index + m![0].length - 1);
  // ⚠️ 右括号之后到行尾必须没有别的东西。初版用 `\(([^)]*)\)` 抠，停在第一个右括号，
  // 于是 `_EST_REASONS = (...) + ("provider-throttled",)` 照样解析出 3 项、全绿放行
  // （二次对抗复核 M3）。拼接上去的成因拿不到 EST_WHY 映射，tooltip 静默说假话。
  const tail = py.slice(endIdx + 1).split("\n")[0].replace(/#.*$/, "").trim();
  assert.equal(tail, "",
    `_EST_REASONS 的右括号之后还有 ${JSON.stringify(tail)} —— 元组被拼接/包装了。`
    + " 全部取值必须写在这一个字面量元组里，否则本文件解析不到，契约断了也不会红。");
  const vals = [...inner.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  assert.ok(vals.length >= 3,
    `_EST_REASONS 只解析出 ${vals.length} 项（${vals}），至少该有 3 项 —— 解析失效了`);
  return vals;
}

/** 从 `at` 起取一个右值表达式：括号开头取到配对的右括号，否则取到行尾（去掉行尾注释）。 */
function rhsAt(py: string, at: number): string {
  if (py[at] === "(") return insideParens(py, at).inner;
  return py.slice(at).split("\n")[0].replace(/#.*$/, "");
}

/**
 * 解析【产出侧】：`"est_reason": ...` 的值里出现的字符串字面量。
 *
 * 值有两种写法，都认：内联的 `"est_reason": ( 三元链 )`（0.35.0 及以前），以及先赋给一个局部名、
 * 再 `"est_reason": reason`（0.36.0 起）。后一种顺着名字找回**同一个函数里这个产出点之前**对它的
 * **全部**赋值，逐条扫：只看最近一条的话，在前面多赋一次 `reason = "provider-throttled"` 就绕过去了。
 *
 * 先剥掉所有函数调用（`shutil.which("外部账单插件")` 里的 `"外部账单插件"` 不是成因名，
 * 初版正则把它当成因，既漏报又误报），剩下的字面量才是真的在产出 reason。
 */
function producerLiterals(py: string): string[] {
  // ⚠️ 必须 matchAll 扫【全部】产出点。初版用 `exec` 只看第一个，于是在 usage_snapshot
  // 后面再加一个降级快照、里面写 `"est_reason": ("provider-degraded")`，112 条全绿
  // （三次对抗复核 R-5）。今天确实只有一个产出点，但「加一个降级快照」是显而易见的下一步。
  // 冒号限定了是字典条目：`cached.get("est_reason")` 这种读取不算产出点。
  const hits = [...py.matchAll(/"est_reason"\s*:\s*/g)];
  assert.ok(hits.length > 0,
    "在 system_metrics.py 里找不到 `\"est_reason\": ...` 这个产出点 —— 结构变了？");
  assert.equal(hits.length, 1,
    `找到 ${hits.length} 个 est_reason 产出点。多一个产出点就多一条契约边，`
    + " 请确认每一处都只用 `_R_*` 常量，然后把这里的期望个数改掉（这是一次有意的 review）。");
  const out: string[] = [];
  for (const m of hits) {
    const at = m.index! + m[0].length;
    const exprs: string[] = [];
    const name = py[at] === "(" ? "" : (/^[A-Za-z_]\w*/.exec(py.slice(at)) || [""])[0];
    if (!name) {
      exprs.push(rhsAt(py, at));                  // 内联：括号表达式或别的字面写法
    } else if (!name.startsWith("_R_")) {
      // 局部名：回到所在函数的 def，扫 def 到产出点之间对它的全部赋值
      const defAt = py.lastIndexOf("\ndef ", at);
      assert.ok(defAt >= 0, `est_reason 的值是 ${name}，但找不到它所在的函数 —— 结构变了？`);
      const body = py.slice(defAt, at);
      const asg = [...body.matchAll(new RegExp(`^[ \\t]*${name}\\s*=(?!=)\\s*`, "gm"))];
      assert.ok(asg.length > 0,
        `est_reason 的值是局部名 ${name}，但在它所在的函数里找不到对它的赋值 —— 结构变了？`);
      for (const a of asg) exprs.push(rhsAt(py, defAt + a.index! + a[0].length));
    }                                             // 直接写 `_R_*` 常量：登记过的名字，没有字面量可扫
    for (let expr of exprs) {
      for (let i = 0; i < 10; i++) {             // 由内向外反复剥最内层调用
        const stripped = expr.replace(/[\w.]+\([^()]*\)/g, "");
        if (stripped === expr) break;
        expr = stripped;
      }
      out.push(...[...expr.matchAll(/["']([^"']*)["']/g)].map((x) => x[1]));
    }
  }
  return out;
}

/** 解析 TS 侧的 `const EST_WHY = { ... }`。 */
function estWhyMap(ts: string): Record<string, string> {
  const m = ts.match(/const EST_WHY:[^=]*=\s*\{([^}]*)\}/);
  assert.ok(m, "在 extension.ts 里找不到 `const EST_WHY = { ... }` —— 它被改名或删了？");
  const out: Record<string, string> = {};
  for (const x of m![1].matchAll(/["']([^"']+)["']\s*:\s*["']([^"']+)["']/g)) out[x[1]] = x[2];
  assert.ok(Object.keys(out).length >= 3,
    `EST_WHY 只解析出 ${Object.keys(out).length} 项，至少该有 3 项 —— 解析失效了`);
  return out;
}

test("Python 侧每一种 est_reason 都必须在 EST_WHY 里有映射", () => {
  const { py, ts } = readSources();
  const map = estWhyMap(ts);
  for (const r of pythonReasons(py)) {
    assert.ok(map[r],
      `est_reason "${r}" 已登记进 _EST_REASONS，但 extension.ts 的 EST_WHY 里没有对应项。`
      + " 后果：tooltip 静默退回默认文案「没有可用的账单来源」——对一台有账单来源的"
      + " 机器那是假话。请在 EST_WHY 里补一项，并在中英两张文案表里都加上对应的 key。");
  }
});

test("产出侧不许出现未登记的成因（裸字面量塞进三元链）", () => {
  // ⚠️ 【这条只是第二道防线，别指望它】它是**文本扫描**，一层间接就绕得过：把三元链抽成
  // 模块级 `_pick_reason()`、或改成 `_REASON_TABLE[...]` 字典查表，本条照样全绿，而运行期
  // 真的产出了未登记的成因（三次对抗复核 R-4 实测）。这与消费侧 Y2 的教训完全同源——
  // 那次也是发现扫文本守不住，才把 `renderTopBar` 导出去真调。
  // **真正的闸在 `scripts/test_no_bill_verdict.py::test_每一种可达状态产出的est_reason都必须已登记`**：
  // 它真跑 `usage_snapshot()`、遍历三种可达状态、断言吐出来的值 ∈ `_EST_REASONS`。
  // 本条留着的价值只有一个：在最常见的那种写法下**报错更早、指向更准**。
  // 【本组断言原先只守消费侧，产出侧一个字没守】Y2 堵掉的是「把 EST_WHY 掏空」，
  // 但没有任何东西强制三元链只用 `_R_*`。二次对抗复核 N-2 实测：往链里塞一句
  //   "provider-throttled" if os.environ.get("X") else _R_PROVIDER_NO_DATA if ...
  // → 110 条断言全绿，而 tooltip 静默退回默认文案，正是这组断言写出来
  // 要防的那句假话。Python 侧那句「必须先往元组里加一项才拿得到名字」是**注释的一厢
  // 情愿**，不是机制；这条断言才是机制。
  const { py } = readSources();
  const registered = new Set(pythonReasons(py));
  for (const lit of producerLiterals(py)) {
    assert.ok(registered.has(lit),
      `产出点里出现了未登记的成因 ${JSON.stringify(lit)} —— 它不在 _EST_REASONS 里，`
      + " 因此 EST_WHY 不会有映射、中英文案表也不会有 key，tooltip 会静默退回"
      + "「没有可用的账单来源」。请把它加进 _EST_REASONS 并用 `_R_*` 常量引用，"
      + " 同时补 EST_WHY 与中英两张文案表。");
  }
});

test("缓存闸门的成因元组必须从 _R_* 派生，不许再抄一份字面量", () => {
  // 【第二份硬编码副本】`_EST_REASONS_PROVIDER_PRESENT`（0.36.0 前是另一个名字，同一件东西）曾把同样
  // 两个字符串又写死一遍，就在 `_EST_REASONS` 隔壁 6 行，且没有任何断言把两边绑起来。二次对抗复核 N-3
  // 实测：重命名其中一种成因（元组 / EST_WHY / 中英文案表全同步改到位、只漏这一处）
  // → 110 条断言全绿，而产出的 reason 不再命中闸门。
  // 后果不是文案错，是**估算缓存闸门静默失效**：账单来源在但取数失败的机器上，面板每
  // 5 秒刷新都全盘重扫 transcript（0.62s/次），正是这道闸要消灭的开销 —— 而且没有任何
  // 症状，只是变慢。所以这里断的是「不许出现字符串字面量」，比断值相等更难绕。
  const { py } = readSources();
  const m = /^_EST_REASONS_PROVIDER_PRESENT\s*=\s*\(/m.exec(py);
  assert.ok(m, "找不到 `_EST_REASONS_PROVIDER_PRESENT = (...)` —— 改名或删了？");
  const { inner } = insideParens(py, m!.index + m![0].length - 1);
  const lits = [...inner.matchAll(/["']([^"']*)["']/g)].map((x) => x[1]);
  assert.deepEqual(lits, [],
    `_EST_REASONS_PROVIDER_PRESENT 里出现了字面量 ${JSON.stringify(lits)}。`
    + " 它必须写成 `(_R_PROVIDER_FAILED, _R_PROVIDER_NO_DATA)` 这种从 _EST_REASONS 解包出来的常量，"
    + " 否则成因改名时这里会静默漂移，估算缓存闸门失效而无任何症状。");
});

test("EST_WHY 里不该有 Python 侧永远不会产生的死映射", () => {
  const { py, ts } = readSources();
  const reasons = new Set(pythonReasons(py));
  for (const k of Object.keys(estWhyMap(ts))) {
    assert.ok(reasons.has(k),
      `EST_WHY 里的 "${k}" 不在 _EST_REASONS 里 —— 成因被删/改名后忘了清这边。`
      + " 死映射本身不出错，但会让人以为还有这么一种情况，排查时白走一遍。");
  }
});

test("EST_WHY 映射到的每个文案 key，中英两张表都必须有", () => {
  const { ts } = readSources();
  for (const [reason, key] of Object.entries(estWhyMap(ts))) {
    // ⚠️ 必须限定在**对象条目位**（前面是 `{` 或 `,`）。初版只数 `"key":`，被三元
    // `cond ? "a" : "b"` 里的冒号撞出第 3 次命中，然后报「有重复定义」——错误诊断。
    const hits = [...ts.matchAll(
      new RegExp(`[{,]\\s*"${key.replace(/\./g, "\\.")}"\\s*:\\s*"`, "g"))].length;
    assert.equal(hits, 2,
      `文案 key "${key}"（由 est_reason "${reason}" 映射而来）作为对象条目出现 ${hits} 次，`
      + " 应为 2 次（中文表一次、英文表一次）。少一次 = 某个语言下会落回默认文案；"
      + " 多于两次 = 有重复定义，后写的会静默覆盖先写的。");
  }
});

test("三种成因必须渲染出三条不同的 tooltip（消费点不许被掏空）", () => {
  const { py } = readSources();
  const reasons = pythonReasons(py);

  const tipOf = (est_reason: string): string => {
    const html: string = ext.renderTopBar({
      budget_usd: 2000, week_cost_usd: 1.23, week_pct: 0.1, week_requests: null,
      today_usd: null, estimated: true, est_reason,
    }, null);
    const m = html.match(/class="bar-val est" title="([^"]*)"/);
    assert.ok(m, `est_reason=${est_reason} 没渲染出估算态的 title —— 结构变了？`);
    return m![1];
  };

  // 断的是**两两不同**，不是具体措辞 —— 与本仓既有约定一致（改一句文案不该让测试红），
  // 而这恰好是「消费点被掏空、三种成因全糊成一句」唯一躲不过的断言。
  const tips = reasons.map(tipOf);
  tips.forEach((t, i) => assert.ok(t.length > 0, `${reasons[i]} 的 tooltip 是空的`));
  for (let i = 0; i < tips.length; i++) {
    for (let j = i + 1; j < tips.length; j++) {
      assert.notEqual(tips[i], tips[j],
        `est_reason "${reasons[i]}" 与 "${reasons[j]}" 渲染出了**同一条** tooltip。`
        + " 三种成因说错一种，用户就按错误的方向排查 —— 这正是 EST_WHY 存在的理由。"
        + " 多半是消费点被改回了写死的单一文案，或某个 key 没进文案表。");
    }
  }
});

test("未登记的 est_reason 落回默认文案而不是崩溃", () => {
  // 契约的兜底半边：漏改 TS 只该**退化**，不该抛异常把整条预算条打没。
  const html: string = ext.renderTopBar({
    budget_usd: 2000, week_cost_usd: 1.23, week_pct: 0.1, week_requests: null,
    today_usd: null, estimated: true, est_reason: "brand-new-reason-nobody-mapped",
  }, null);
  assert.match(html, /class="bar-val est" title="[^"]+"/,
    "未知成因应落回默认文案并照常渲染");
});

test("悬停乘式的目录价是网关口径的那份（扣掉网关不计的1小时缓存写入），乘K等于本周读数（0.31.0，plan 334；0.63.1起网关计费、est_cw1h_usd为0）", () => {
  const tipOf = (extra: Record<string, unknown>): string => {
    const html: string = ext.renderTopBar({
      budget_usd: 2000, week_cost_usd: 2008.71, week_pct: 100.4, week_requests: null,
      today_usd: null, estimated: true, est_reason: "no-provider",
      est_list_usd: 3035, cost_k: 0.99, ...extra,
    }, null);
    const m = html.match(/class="bar-val est" title="([^"]*)"/);
    assert.ok(m, "没渲染出估算态的 title —— 结构变了？");
    return m![1];
  };
  const tip = tipOf({ est_cw1h_usd: 1006 });
  // 3035 − 1006 = 2029，2029 × 0.99 = 2008.71 = 本周读数
  assert.ok(tip.includes("2029.00"), `乘式的 $X 没扣掉 1 小时缓存写入：${tip}`);
  assert.ok(!tip.includes("3035.00"), "乘式里还是完整目录价，$X × K 对不上本周读数");
  assert.ok(tip.includes("1006.00"), "被扣掉的 1 小时缓存写入那一行没画出来");
  // 老快照没有 est_cw1h_usd：按 0 扣，那一行不画，也不留空行
  const old = tipOf({});
  assert.ok(old.includes("3035.00") && !old.includes("1006"), "老快照应退回完整目录价、不画那一行");
  assert.ok(!old.includes("{hourCacheLine}") && !/\n\n\n/.test(old), "占位符露出来了或留了空行");
});

// ——————————————— 中英文案表的占位符必须一一对应 ———————————————
//
// 现有断言只守「EST_WHY 映射到的 key 在两张表里各出现一次」，**一个字都没守占位符**。
// 于是「只改中文表、忘了英文」会静默上线：英文用户看到的那行要么少一段信息，要么
// 原样露出 `{pool}` 这种花括号。本文件通篇在守的就是这类跨语言契约，补上这一环。
//
// ⚠️ 覆盖面从源码里现取（`bar.` 开头的所有 key），不是手写名单 —— 手写名单等于第二个
// SSOT，新增 key 时它不会红，正好漏掉最需要被守的那个（本次的 `bar.poolLine`）。
test("文案表：每个 bar.* key 的占位符集合，中英必须相等", () => {
  const SRC = fs.readFileSync(
    path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const table = (lang: "zh" | "en"): Record<string, string> => {
    // 两张表分别以 `const STR: ... = { zh: {` / `en: {` 起头，取到该语言块的收尾。
    const start = SRC.indexOf(`\n  ${lang}: {`);
    assert.ok(start > 0, `找不到 ${lang} 文案表`);
    const end = SRC.indexOf("\n  },", start);
    const body = SRC.slice(start, end);
    const out: Record<string, string> = {};
    for (const m of body.matchAll(/"(bar\.[A-Za-z.]+)":\s*"((?:[^"\\]|\\.)*)"/g)) {
      out[m[1]] = m[2];
    }
    return out;
  };
  const zh = table("zh"), en = table("en");
  const keys = Object.keys(zh);
  assert.ok(keys.length >= 10, `zh 表里只抠到 ${keys.length} 个 bar.* key —— 正则失效了`);
  assert.ok(keys.includes("bar.poolLine") && keys.includes("bar.estTip"),
    "抠出来的 key 里少了关键项，正则跟文案表的写法对不上了");
  const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of keys) {
    assert.ok(en[k] !== undefined, `英文表缺 ${k}`);
    assert.deepEqual(ph(zh[k]), ph(en[k]),
      `${k} 的占位符中英不一致：zh=[${ph(zh[k])}] en=[${ph(en[k])}]`
      + " —— 只改一边会让另一种语言少信息或直接露出花括号");
  }
});

// ——————————————— 0.36.0：旧成因名、插件文案、没有预算 ———————————————

const estTipOf = (u: Record<string, unknown>): string => {
  const html: string = ext.renderTopBar({
    budget_usd: 2000, week_cost_usd: 1.23, week_pct: 0.1, week_requests: null,
    today_usd: null, estimated: true, ...u,
  }, null);
  const m = html.match(/class="bar-val est" title="([^"]*)"/);
  assert.ok(m, `没渲染出估算态的 title：${JSON.stringify(u)}`);
  return m![1];
};

test("旧成因名（0.35.0 及以前的远端脚本）映射到新名：渲染出与新名同一条 tooltip", () => {
  // 远端环境可能还跑旧脚本，扩展认旧名一个版本。旧名落回默认文案的话，有账单来源但取数失败的远端
  // 会被说成「没有账单来源」——正是 EST_WHY 要防的那句假话。
  const legacy = ext.EST_REASON_LEGACY as Record<string, string>;
  const reasons = new Set(pythonReasons(readSources().py));
  assert.equal(Object.keys(legacy).length, 3, "旧名就三个：no-billing / billing-failed / billing-no-data");
  for (const [old, now] of Object.entries(legacy)) {
    assert.ok(reasons.has(now), `旧名 ${old} 映射到的 ${now} 不在 _EST_REASONS 里`);
    assert.ok(!reasons.has(old), `${old} 又出现在 _EST_REASONS 里了：它是旧名，不该再被产出`);
    assert.equal(estTipOf({ est_reason: old }), estTipOf({ est_reason: now }), `${old} 没有映射到 ${now}`);
  }
});

test("插件给了 est_text 就用它（按当前语言取），没给、给空串或缺这一语言时用内置说法", () => {
  const builtin = estTipOf({ est_reason: "provider-failed" });
  const own = estTipOf({ est_reason: "provider-failed", est_text: { zh: "插件自己的说法甲", en: "plugin says A" } });
  assert.notEqual(own, builtin);
  assert.ok(own.includes("插件自己的说法甲") || own.includes("plugin says A"), "插件文案没进悬停");
  // 只认当前语言那一份：两种语言各写一句不同的，悬停里只出现一句
  assert.ok(!(own.includes("插件自己的说法甲") && own.includes("plugin says A")), "两种语言的插件文案都进了悬停");
  assert.equal(estTipOf({ est_reason: "provider-failed", est_text: { zh: " ", en: " " } }), builtin, "空白文案该退回内置说法");
  assert.equal(estTipOf({ est_reason: "provider-failed", est_text: {} }), builtin);
});

test("没有预算（budget_usd 为 null）：只显示花费，不画条、不写分母与占比，悬停里也没有预算那一行", () => {
  for (const estimated of [true, false]) {
    const html: string = ext.renderTopBar({
      budget_usd: null, week_cost_usd: 812.4, week_pct: null, week_requests: 3,
      today_usd: estimated ? null : 1.5, estimated, est_reason: "no-provider",
      cost_k: 1, cost_k_measured: null, price_table_updated: "2026-08-12", week_start: "2026-09-28 00:00",
    }, null);
    const row = html.slice(html.indexOf('<div class="bar'), html.indexOf("</div>", html.indexOf('<div class="bar')));
    assert.match(row, /\$812\.40 <span class="bar-per">/, "花费与未知上限标注没显示");
    assert.match(row, /周上限未知|Weekly limit unknown/, "上限未知必须常显");
    assert.doesNotMatch(row, /\$812\.40 \//, "没有预算却写了分母");
    assert.doesNotMatch(row, /class="meter"/, "没有预算却画了条");
    assert.doesNotMatch(row, /undefined|NaN|null/, "空值漏进了界面");
    const tip = (row.match(/title="([^"]*)"/) || ["", ""])[1];
    assert.ok(tip.length > 0, "没有预算时悬停也要有");
    assert.doesNotMatch(tip, /= \d|%/, "悬停里还写着占比");
    assert.ok(tip.includes("812.40"), "悬停里没写本周花费");
    if (estimated) {
      assert.match(row, /class="bar-val est"/, "估算态的金额要斜体");
      assert.doesNotMatch(tip, /\?/, "K 没有标定日期时不该露出问号占位");
    }
  }
});

test("有预算时照旧：条、分母、悬停里的占比都在（没有预算那条改动不许波及这一态）", () => {
  const html: string = ext.renderTopBar({
    budget_usd: 2000, week_cost_usd: 812.4, week_pct: 40.6, week_requests: null,
    today_usd: null, estimated: true, est_reason: "no-provider", cost_k: 0.99, cost_k_measured: "2026-10-31",
  }, null);
  assert.match(html, /class="meter"><span class="meter-fill ok" style="width:40\.6%"/);
  assert.match(html, /\$812\.40 \/ \$2000</);
  const tip = (html.match(/class="bar-val est" title="([^"]*)"/) || ["", ""])[1];
  assert.match(tip, /= 40\.6%/);
  assert.ok(tip.includes("2026-10-31"), "K 的标定日期没进悬停");
});
