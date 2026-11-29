import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.locale = "zh";
const ext = loadExtension();

const row = (id: string, engine: string, cost_usd: number, own_cost_usd?: number | "" | null) =>
  ({ session_id: id, engine, cost_usd, own_cost_usd });
const comparison = () => ({
  week_start: "2026-11-09 00:00", week_start_ts: 1794182400, week_tz: "Asia/Shanghai",
  "claude-code": { input_tokens: 100, cached_input_tokens: 200, cache_write_input_tokens: 300,
    output_tokens: 400, tokens: 1000, cost_usd: 84 },
  codex: { input_tokens: 1000000, cached_input_tokens: 800000, output_tokens: 10000,
    tokens: 1010000, cost_usd: 9999, lines: 2, excluded_running_lines: 3, missing_lines: 0, unknown_models: [] as string[] },
});
const budget = { budget_usd: 2000, week_cost_usd: 42, week_pct: 2.1, week_requests: 10,
  today_usd: 5, estimated: false };
const visible = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("引擎汇总按ID去重，Claude调用金额与Codex自身金额分列", () => {
  const cc = row("cc", "claude-code", 2), cx = row("cx", "codex", 3.23, 1.2);
  const html = ext.nodeEngineSummary([cc, cx, cx]);
  assert.match(html, /CC 1条 \$2\.00 · Codex 1条 \$3\.23 · 自身≈\$1\.20/);
  assert.match(html, /试点workspace无账单，不计入每周预算/);
  assert.doesNotMatch(visible(html), /\$4\.43|\$6\.43/);
});

test("自身用量区分空串、null与有效零，旧快照仍可渲染", () => {
  for (const own of [undefined, ""] as const) {
    assert.doesNotMatch(visible(ext.nodeEngineSummary([row("cx", "codex", 0, own)])), /自身/);
  }
  assert.match(visible(ext.nodeEngineSummary([row("cx", "codex", 0, 0)])), /自身≈\$0\.00/);
  const html = ext.nodeEngineSummary([row("a", "codex", 1, 3), row("b", "codex", 2, null)]);
  assert.match(visible(html), /自身未计价/);
  assert.doesNotMatch(visible(html), /自身≈/);
});

test("本周引擎比较只进悬停，Codex大额估算不改变预算数字或条宽", () => {
  const html = ext.renderTopBar(budget, null, null, undefined, comparison());
  assert.match(html, /class="bar-val" title="[^"]*">\$42\.00 \/ \$2000<\/span>/);
  assert.match(html, /style="width:2\.1%"/);
  assert.match(html, /目录价估算≈\$84\.00/);
  assert.match(html, /公开标价估算≈\$9999\.00/);
  assert.match(html, /不含在跑的3条/);
  assert.match(html, /含缓存800k/);
  assert.doesNotMatch(visible(html), /9999|84\.00|本周引擎用量/);
});

test("无Claude读数时仍可查看Codex周汇总，不虚构预算金额", () => {
  const html = ext.renderTopBar(null, null, null, undefined, comparison());
  assert.match(visible(html), /本周引擎用量/);
  assert.doesNotMatch(visible(html), /\$2000|\$0\.00/);
});

test("缺失与未定价模型在悬停说明，零Token不显示成缺失", () => {
  const week = comparison();
  week.codex = { ...week.codex, cost_usd: null as any, input_tokens: 0, cached_input_tokens: 0,
    output_tokens: 0, tokens: 0, missing_lines: 1, unknown_models: ["unpriced<&"] };
  const html = ext.renderTopBar(budget, null, null, undefined, week);
  assert.match(html, /Codex：0Token；输入0（含缓存0），输出0；公开标价估算—/);
  assert.match(html, /1条结束线缺少完整用量/);
  assert.match(html, /unpriced&lt;&amp;/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test("英文周汇总与自身说明完整，远端裁剪丢弃自身金额", () => {
  ctl.config.locale = "en";
  try {
    const html = ext.renderTopBar(budget, null, null, undefined, comparison());
    assert.match(html, /Weekly engine usage/);
    assert.match(html, /Excludes 3 running lines/);
    assert.match(html, /public list-price estimate ≈\$9999\.00/);
    assert.match(ext.nodeEngineSummary([row("cx", "codex", 1, 2)]), /own ≈\$2\.00/);
    assert.equal(ext.scrub(row("cx", "codex", 1, 2)).own_cost_usd, undefined);
  } finally { ctl.config.locale = "zh"; }
});
