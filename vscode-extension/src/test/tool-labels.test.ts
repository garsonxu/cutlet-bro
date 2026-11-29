// 预算条底下那行按工具拆分的**显示名**必须齐全 —— 少一个键就漏成小写裸键。
//
// **为什么值得钉**：`toolLabels` 是一张查表，消费点写的是 `toolLabels[k] || k`，
// 也就是**查不到就把账单里的原始键原样打到界面上**。这个兜底本身是对的（上游哪天加
// 第四种工具，界面不该空白），但它让「漏登记一个键」变成一种**无声故障**：不报错、
// 不崩溃、金额还是对的，只是那一格显示成 `ona-codex` 这样的机读名。
//
// 真实症状：同一行小字里一个写「Ona」、一个写「ona-codex」，
// 读起来像两个不同的东西，其实都是 Ona 容器，只是跑的模型不同。
//
// 失败形态是无声的，所以只能靠断言守。断的是**真调 `renderTopBar()` 后的输出**，
// 不是扫源码里那张表 —— 扫表守不住「表对了但消费点被改成不查表」。
// （同一条教训在 est-reason.test.ts 的头部注释里有完整版：扫文本永远守不住消费点。）

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

/** 取预算数值悬停提示里的拆分那一行（「本周拆分：…」/「This week's split: …」，0.11.12 前没有「本周」）。
 *  0.11.6 起拆分不再单占一行（原来的 `bar-sub`），只在提示里：顶栏压成两行。 */
function splitLine(byTool: Record<string, number>, estimated = false): string {
  const html: string = ext.renderTopBar({
    budget_usd: 2000, week_cost_usd: 1665.19, week_pct: 83.3, week_requests: 1,
    today_usd: null, estimated, week_by_tool: byTool,
  }, null);
  assert.doesNotMatch(html, /bar-sub/, "拆分又单独占了一行 —— 0.11.6 起它只在提示里");
  const tip = html.match(/class="bar-val[^"]*" title="([^"]*)"/);
  assert.ok(tip, "预算数值上没有悬停提示");
  const m = tip![1].match(/(?:拆分：|[Ss]plit: )([^\n]*)/);
  assert.ok(m, "提示里没有拆分那一行。提示：" + tip![1]);
  return m![1];
}

// 0.11.12 起显示名按 owner 指定改成 Local / ONA-Claude / ONA-codex（原来是 本机 / Ona-Claude / Ona-codex）。
test("三条线必须显示成 Local / ONA-Claude / ONA-codex，不许漏成小写裸键", () => {
  // 金额照 owner 那张截图取，方便对照。
  const line = splitLine({ "local-claude": 1293.38, "ona-claude": 344.40, "ona-codex": 27.41 });

  assert.match(line, /Local \$1293\.38/,
    "`local-claude` 应显示成 Local。得到：" + line);
  assert.match(line, /ONA-Claude \$344\.40/,
    "`ona-claude` 应显示成 ONA-Claude。得到：" + line);
  assert.match(line, /ONA-codex \$27\.41/,
    "`ona-codex` 应显示成 ONA-codex（不是小写裸键）。得到：" + line);

  // 兜底方向的总闸：任何小写 `ona-` 出现在界面上，都说明那个键没进 toolLabels。
  // 这一条比上面两条更耐改 —— 上游加 `ona-gemini` 之类的新工具时它会直接红。
  assert.doesNotMatch(line, /(^|[^-\w])ona-/,
    "拆分行里出现了小写裸键 `ona-*` —— 该键没登记进 toolLabels，走了原名兜底。"
    + " 加一行映射，别让机读名打到用户脸上。得到：" + line);
});

test("没登记的工具仍要原名兜底显示，不许整格消失", () => {
  // 兜底的另半边：显示名缺失只该**退化成机读名**，不能把这一格连金额一起吞掉 ——
  // 少一格金额比难看的名字严重得多（用户会以为那笔钱不存在）。
  const line = splitLine({ "local-claude": 10, "brand-new-tool": 3.5 });
  assert.match(line, /brand-new-tool \$3\.50/,
    "未登记的工具应原名兜底并带上金额。得到：" + line);
});

test("估算态有拆分时也进提示，没有拆分时不留空行", () => {
  assert.match(splitLine({ "ona-claude": 12.5 }, true), /ONA-Claude \$12\.50/);
  const html: string = ext.renderTopBar({
    budget_usd: 2000, week_cost_usd: 10, week_pct: 0.5, week_requests: null,
    today_usd: null, estimated: true, week_by_tool: {},
  }, null);
  const tip = html.match(/class="bar-val est" title="([^"]*)"/)![1];
  assert.doesNotMatch(tip, /拆分：|[Ss]plit: /);
  assert.doesNotMatch(tip, /\n\n\n/, "没有拆分时留了空行");
});
