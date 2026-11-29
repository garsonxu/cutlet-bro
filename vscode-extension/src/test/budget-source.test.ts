import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
const ext = loadExtension();
const usage = { budget_usd: 2000, week_cost_usd: 185.64, week_pct: 9.3, estimated: true, today_usd: null };
const visible = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("兜底预算：中英顶栏明示上限未知，悬停解释本人档位与设置，不画占比", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const html = ext.renderTopBar({ ...usage, budget_source: "fallback" }, null);
    assert.match(visible(html), lang === "zh" ? /\$185\.64.*周上限未知/ : /\$185\.64.*Weekly limit unknown/);
    assert.match(html, lang === "zh" ? /本人档位/ : /your.*tier/);
    assert.match(html, /cutletBro\.budgetUsd/);
    assert.doesNotMatch(html, /meter-fill|2000|2k|9\.3%|剩余|Remaining/);
  }
});

test("显式设置与账单来源保留预算分母、进度与余额", () => {
  ctl.config.locale = "en";
  for (const budget_source of ["override", "billing"]) {
    const html = ext.renderTopBar({ ...usage, budget_source }, null);
    assert.match(visible(html), /\$185\.64 \/ \$2000/);
    assert.match(html, /meter-fill/);
    assert.match(html, /Remaining \$1814\.36/);
    assert.doesNotMatch(visible(html), /limit unknown/);
  }
});

test("分池顶栏：账号上限未知不借旧分母，独立出口池额度保持可用", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const envs = { me: "local", cells: [], week: { pool: "account", billing: { pools: {
      account: { cost_usd: 185.64, budget_usd: 2000, pct: 9.3, envs: { local: 185.64 } },
      "route:fixture": { cost_usd: 50, budget_usd: 500, pct: 10, envs: { local: 50 } },
    } } } };
    const before = JSON.stringify(envs);
    const html = ext.renderTopBar({ ...usage, budget_source: "fallback" }, null, null, { envs });
    assert.match(visible(html), lang === "zh" ? /账号.*周上限未知/ : /Account.*Weekly limit unknown/);
    assert.match(visible(html), /\$50\/500/);
    assert.doesNotMatch(html, /2000|2k|9\.3%/);
    assert.match(html, lang === "zh" ? /本人档位/ : /your.*tier/);
    assert.match(html, /cutletBro\.budgetUsd/);
    assert.equal((html.match(/class="meter-fill/g) || []).length, 1);
    assert.equal(JSON.stringify(envs), before);
    Object.assign(envs.week.billing.pools["route:fixture"], { budget_usd: null, pct: null });
    const unknownExit = ext.renderTopBar({ ...usage, budget_source: "fallback" }, null, null, { envs });
    const exitTip = [...unknownExit.matchAll(/class="pool-bar"[^>]*title="([^"]*)"/g)]
      .map((m: RegExpMatchArray) => m[1]).find((tip: string) => tip.includes("route:fixture"));
    assert.ok(exitTip);
    assert.doesNotMatch(exitTip, /cutletBro\.budgetUsd|assigned tier|本人档位/, "出口池额度由路由配置提供，不能提示修改账号额度");
  }
});

test("周预算设置说明通过manifest本地化提供中英文", () => {
  const root = findExtensionRoot();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const description = pkg.contributes.configuration.properties["cutletBro.budgetUsd"].description;
  assert.match(description, /^%[^%]+%$/);
  const key = description.slice(1, -1);
  const en = JSON.parse(fs.readFileSync(path.join(root, "package.nls.json"), "utf8"))[key];
  const zh = JSON.parse(fs.readFileSync(path.join(root, "package.nls.zh-cn.json"), "utf8"))[key];
  assert.match(en, /weekly limit/i);
  assert.match(en, /unknown/i);
  assert.match(en, /tier/i);
  assert.doesNotMatch(en, /[一-鿿]/);
  assert.match(zh, /周上限未知/);
  assert.match(zh, /本人档位/);
});
