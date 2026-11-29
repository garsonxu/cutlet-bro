// 顶栏压成两行（0.11.6）：预算一行，cpu / ram / disk 合一行；用量明细只在悬停提示里。
//
// **为什么值得钉**：顶栏越薄，下面的会话列表越长（官方侧边栏顶上没有资源条）。原来是四到五行：
// 预算、拆分子行、cpu、ram、disk，后面各跟一段「已用 · 可用」小字。这几条守的是三件事：
// 行数不回涨；百分比一直是可见文本（只看条的长度读不出准确值，只靠颜色区分正常和告警也不行）；
// 「已用 / 可用」只在 title 里、不在可见文本里。断的是**真调 `renderTopBar()` 后的输出**，
// 不扫源码（同 tool-labels.test.ts 头部那条教训）。
//
// 0.11.12 起两行外面包一层 `.bars`，宽面板（>560px）由 CSS 拍平成一行、四根条一样长。
// 那一条是纯 CSS，只能读源码断（同 narrow-panel.test.ts），放在本文件末尾。
// 同在 0.11.12，token 那一行把「· 今日 $X（今日按工具拆）」加回常显小字（.bar-dim，owner 要的写法），
// 请求数和本周拆分仍只在提示里。
// 0.11.24 起 token 的数值不再带「= X%」（owner 定的）：比例由条的长度和颜色表示，悬停提示里那句照旧。

import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

const USAGE = {
  budget_usd: 2000, week_cost_usd: 1481.4, week_pct: 74.1, week_requests: null,
  today_usd: null, estimated: true, est_tokens: 2391264729, week_by_tool: {},
};
const WSL = {
  mem_used_gb: 6.3, mem_total_gb: 30.8, mem_avail_gb: 24.5, mem_ceil_gb: 30.8, mem_pct: 20,
  cpu_pct: 0.5, disk_used_gb: 50.3, disk_ceil_gb: 245, disk_pct: 21, host: false, ncpu: 8,
};

/** 去掉标签和属性，只留看得见的文字。 */
const visible = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("顶栏只有两行：预算一行，资源一行（三项）", () => {
  const html: string = ext.renderTopBar(USAGE, WSL);
  assert.equal((html.match(/<div class="bar[ "]/g) || []).length, 2,
    "顶栏不是两行了 —— 拆分子行或资源行又各占一行？");
  assert.match(html, /<div class="bar res">/);
  assert.equal((html.match(/<span class="mini"/g) || []).length, 3);
  assert.doesNotMatch(html, /bar-sub/, "拆分又单独占了一行");
  // 这份夹具是估算态（today_usd 为 null）：没有今日数就不出小字，不能拼出「today $null」。
  assert.doesNotMatch(html, /bar-dim/, "估算态没有今日数，不该有那段小字");
});

test("资源项的百分比一直可见，「已用 / 可用」只在提示里；token 的百分比只在提示里", () => {
  const html: string = ext.renderTopBar(USAGE, WSL);
  const text = visible(html);
  for (const p of ["1%", "20%", "21%"]) assert.ok(text.includes(p), `可见文本里没有 ${p}`);
  assert.ok(!text.includes("74.1%"), "token 的数值又带上了「= X%」");
  assert.match(html, /class="bar-val est" title="[^"]*= 74\.1%/, "token 的百分比要留在悬停提示里");
  assert.doesNotMatch(text, /6\.3G|24\.5G|50G|195G/, "用量明细又成了常显文字");
  assert.match(html, /<span class="mini" title="[^"]*6\.3G[^"]*24\.5G">/, "ram 的已用 / 可用没进提示");
  assert.match(html, /<span class="mini" title="[^"]*50G[^"]*195G">/, "disk 的已用 / 可用没进提示");
});

test("后端拿不到整体资源（wsl 是空对象）时不画资源行，不出现 undefined", () => {
  // `wsl_stats()` 拿不到时给 `{}`；0.38 在 macOS 上只判真值，画出了「cpu 0% · ram undefined%」
  const html: string = ext.renderTopBar(USAGE, {});
  assert.doesNotMatch(html, /undefined/);
  assert.doesNotMatch(html, /class="bar res"/);
});

test("估算态的本周 token 量挪进了数值提示", () => {
  const html: string = ext.renderTopBar(USAGE, null);
  const tip = html.match(/class="bar-val est" title="([^"]*)"/)![1];
  assert.match(tip, /2391\.3M tok/);
});

test("估算态只靠斜体标出来：金额前没有 ≈、后面没有「估算」标签（0.11.18 owner 嫌多余）", () => {
  const html: string = ext.renderTopBar(USAGE, null);
  assert.match(html, /class="bar-val est" title="[^"]*">\$1481\.40 \/ \$2000<\/span>/);
  assert.doesNotMatch(html, /est-tag/);
  // 斜体是唯一的可见标记，样式丢了就读不出这是估算；右内边距给末位数字的右倾留地方（0.11.24 起金额落在格子右缘）
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /\n  \.bar-val\.est \{ font-style: italic; padding-right: \.15em; \}/);
});

test("真账单态：week_requests 为 null 时不再拼出「null req」", () => {
  const html: string = ext.renderTopBar({ ...USAGE, estimated: false }, null);
  assert.doesNotMatch(visible(html), /null/);
});

test("没有磁盘数据时资源行只画两项", () => {
  const { disk_pct, ...noDisk } = WSL;
  void disk_pct;
  const html: string = ext.renderTopBar(null, noDisk);
  assert.equal((html.match(/<span class="mini"/g) || []).length, 2);
});

test("预算行和资源行包在同一个 .bars 里，宽面板才能拍平成一行", () => {
  const html: string = ext.renderTopBar(USAGE, WSL);
  assert.match(html, /<div class="bars"><div class="bar">[\s\S]*<div class="bar res">[\s\S]*<\/div><\/div><\/div>$/,
    "两行没有一起包进 .bars —— 宽屏时拍不成一行");
  assert.equal((html.match(/<div class="bars">/g) || []).length, 1);
});

test("只有一行时也包 .bars（没有账单 / 没有资源数据）", () => {
  for (const html of [ext.renderTopBar(USAGE, null), ext.renderTopBar(null, WSL)] as string[]) {
    assert.equal((html.match(/<div class="bars">/g) || []).length, 1);
    assert.equal((html.match(/<div class="bar[ "]/g) || []).length, 1);
  }
});

test("CSS：>560px 把两行拍平成一行，且排在资源行规则之后", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const at = src.indexOf("@media (min-width: 561px) {");
  assert.ok(at > 0, "宽面板那一级没了");
  const block = src.slice(at, src.indexOf("\n  }", at));
  assert.match(block, /\.bars \{ flex-direction: row;/, "宽屏下 .bars 没改成横排");
  assert.match(block, /\.bars > \.bar \{ display: contents; \}/,
    "两个 .bar 没拍平 —— 四根条不会一样长");
  // 分界线必须和会话表的窄屏降级是同一条（<=560px 算侧边栏、>560px 算底栏）：第一版写 720，
  // 笔记本上开着右侧栏时底栏只有 600 多像素宽，底栏里照样是两行（owner 指出）。
  // 会话表的窄屏块（0.13.0 起里面只剩归属标记去图标那一条）
  const narrow = Number(src.match(/@media \(max-width: (\d+)px\) \{\n    \.wk \.codicon \{ display: none; \}/)![1]);
  assert.equal(narrow, 560, "会话表的窄屏分界变了 —— 顶栏的单行分界要跟着改");
  assert.ok(at > 0, "顶栏单行的分界不再是 561px（窄屏分界 + 1）");
  const base = src.indexOf(".bar.res .mini + .mini .bar-label {");
  assert.ok(base > 0 && at > base,
    "宽面板块跑到资源行规则前面去了：同特异性靠源码顺序，cpu 的标签会被盖回 36px 定宽");
});

// —— 0.11.12：token 那一行的「· 今日 $X（今日按工具拆）」 ——
const REAL = {
  budget_usd: 2000, week_cost_usd: 135.03, week_pct: 6.8, week_requests: 833, today_usd: 41.5,
  estimated: false,
  week_by_tool: { "local-claude": 111.36, "ona-claude": 23.67 },
  today_by_tool: { "ona-claude": 2.5, "local-claude": 39 },
};
const dimOf = (html: string) => {
  const m = html.match(/<span class="bar-dim"[^>]*>([^<]*)<\/span>/);
  assert.ok(m, "token 那一行没有小字");
  return m![1];
};

test("真账单：小字是「· 今日 $X（今日按工具拆，大的在前）」，仍然只有两行", () => {
  const html: string = ext.renderTopBar(REAL, WSL);
  assert.equal((html.match(/<div class="bar[ "]/g) || []).length, 2, "小字不该另起一行");
  assert.match(dimOf(html), /^· (today|今日) \$41\.50 \(Local \$39\.00 · ONA-Claude \$2\.50\)$/);
  // 请求数不回到常显（悬停提示里有）
  assert.doesNotMatch(visible(html), /833/);
});

test("括号里是今日的拆分，不是本周的（本周拆分加起来对不上今日金额）", () => {
  const dim = dimOf(ext.renderTopBar(REAL, null));
  assert.doesNotMatch(dim, /111\.36|23\.67/, "括号里填成了本周拆分：" + dim);
});

test("旧 Python 副本没有 today_by_tool：只写今日金额，不带空括号", () => {
  const { today_by_tool, ...old } = REAL;
  void today_by_tool;
  const dim = dimOf(ext.renderTopBar(old, null));
  assert.match(dim, /^· (today|今日) \$41\.50$/);
  assert.doesNotMatch(dim, /\(/);
});

test("小字也挂着金额那份悬停提示（截断后要能看全），提示里的拆分标明是本周的", () => {
  const html: string = ext.renderTopBar(REAL, null);
  const valTip = html.match(/class="bar-val" title="([^"]*)"/)![1];
  const dimTip = html.match(/class="bar-dim" title="([^"]*)"/)![1];
  assert.equal(dimTip, valTip);
  // 常显小字的括号是今日拆分，提示里的是本周拆分：不写「本周」，紧挨着「今日」那行读起来像今日的数。
  assert.match(valTip, /(本周拆分：|This week's split: )[^\n]*111\.36/, "提示里的拆分没标「本周」：" + valTip);
});

test("CSS：宽面板四根条定长、不铺满；小字按内容宽，不把资源项推到最右", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  const at = src.indexOf("@media (min-width: 561px) {");
  const block = src.slice(at, src.indexOf("\n  }", at));
  const m = block.match(/\.bars \.bar \.meter \{[^}]*max-width: (\d+)px;/);
  assert.ok(m, "宽面板的条没有长度上限 —— 底栏一宽四根条就跟着无限拉长");
  const dim = block.match(/\.bars \.bar-dim \{ flex: (\d+) 1 0; max-width: max-content; \}/);
  assert.ok(dim, "小字在宽面板里不封顶的话，剩下的宽度全给它，把 cpu / ram / disk 推到最右边");
  // 一行时剩下的宽度先给小字、再给条（owner 选 A）：条优先的话「· 今日 …」底栏 900px 以下根本看不到。
  const meterGrow = Number(block.match(/\.bars \.bar \.meter \{ flex: (\d+) 1 0;/)![1]);
  // grow 为 0 时上面那条比较恒成立，可条就永远停在最窄 16px（独立复核变异 M6：整行止于 859px）。
  assert.ok(meterGrow > 0, "一行时条不伸展了 —— 小字显示完整之后剩下的宽度没人要，四根条永远 16px");
  assert.ok(Number(dim![1]) >= 100 * meterGrow, "一行时小字的 grow 没比条大两个数量级 —— 底栏窄时又看不到今日拆分");
  assert.ok(Number((block.match(/\.bars \.bar \.meter \{[^}]*min-width: (\d+)px;/) || [])[1]) > 0,
    "宽面板的条最窄是 0 —— 挤的时候条会整根消失");
  // 资源行那条（窄屏铺满、去掉上限）与这里同特异性，必须排在这个块前面，否则宽屏下它把上限盖掉、
  // 三根资源条又跟着底栏无限拉长（独立复核变异 M29：1600px 时三根各 249.7px，用例原先全绿）。
  const res = src.indexOf("  .bar.res .meter {");
  assert.ok(res > 0 && res < at, ".bar.res .meter 跑到宽面板块后面去了 —— 宽屏的条上限会被它盖掉");
  assert.match(src.slice(res, src.indexOf("}", res)), /max-width: none;/,
    "资源行没去掉 token 条的 120px 上限 —— 窄屏下那一行右端会空一截");
});
