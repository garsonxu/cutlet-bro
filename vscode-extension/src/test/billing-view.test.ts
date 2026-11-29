import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.locale = "zh";
const ext = loadExtension();
const usage = { budget_usd: 2000, week_cost_usd: 100, week_pct: 5, estimated: true, today_usd: null };
const pool = (cost: number, envs: Record<string, number>) => ({ cost_usd: cost, budget_usd: 2000, pct: cost / 20, envs });
const board = () => ({ me: "local", cells: [
  { env: "local", self: true, ts: 100, every: 600, stale: false, pool: null, week_cost_usd: 100,
    live_claude: 1, live_codex: 0, run: { region: "us2", account: "ona-user", runner: "runner-1" },
    route: { pool_id: "route:fixture", peer: "exit-env", alive: true }, by_pool: { account: 100, "route:fixture": 75 },
    unregistered: { cost_usd: 2, why: ["unmatched fixture"] } },
  { env: "peer", self: false, ts: 100, every: 600, stale: true, pool: "account", week_cost_usd: 40,
    live_claude: 1, live_codex: 0, run: { region: "eu1" }, by_pool: { account: 40 } },
], week: { pool: null, pools: { "?": pool(1140, { local: 1100, peer: 40 }) },
  billing: { pools: { account: pool(140, { local: 100, peer: 40 }), "route:fixture": pool(75, { local: 75 }) },
    unattributed: { cost_usd: 0, envs: {} as Record<string, number>, why: [] as string[] },
    unregistered: { cost_usd: 2, envs: { local: 2 }, why: ["unmatched fixture"] }, missing: [] as object[] } } });
const visible = (html: string) => html.replace(/<span class="bill-short">[^<]*<\/span>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("顶栏只读billing：两条各自的额度，过期保留下界，不出现跨池合计", () => {
  const envs = board();
  assert.deepEqual(ext.topbarPools(envs), ["account", "route:fixture"]);
  const html = ext.renderTopBar(usage, null, null, { envs });
  assert.equal((html.match(/class="pool-bar"/g) || []).length, 2);
  assert.match(visible(html), /账号.*≥\$140\/2k/);
  assert.match(visible(html), /出口fixture.*\$75\/2k/);
  assert.doesNotMatch(html, /1140|各池金额相加|Sum of pool|\$215/);
  assert.match(html, /unmatched fixture/);
  assert.match(visible(html), /账号池含未登记 \$2\.00/, "未登记会话留在账号池，只作小注");
  assert.doesNotMatch(visible(html), /未归属/, "未归属为0时不出");
});

test("对端快照没写池时仍出未归属小注，与未登记分开", () => {
  const envs = board();
  envs.week.billing.unattributed = { cost_usd: 30, envs: { old: 30 }, why: ["old快照没写计费池"] };
  const html = ext.renderTopBar(usage, null, null, { envs });
  assert.match(visible(html), /未归属 \$30\.00/);
  assert.match(html, /未归<\/span> \$30\.00/);
  assert.match(visible(html), /账号池含未登记 \$2\.00/);
});

test("一个billing池也写池名，只有未归属或缺失也不退回旧合计", () => {
  const envs = board();
  delete (envs.week.billing.pools as any)["route:fixture"];
  assert.deepEqual(ext.topbarPools(envs), ["account"]);
  assert.match(visible(ext.renderTopBar(usage, null, null, { envs })), /账号/);
  envs.week.billing.pools = {} as any;
  envs.week.billing.missing = [{ env: "absent", why: "no weekly snapshot", ts: null }];
  const html = ext.renderTopBar(usage, null, null, { envs });
  assert.match(visible(html), /未知/);
  assert.doesNotMatch(visible(html), /\$0|\$1140|≥.*未知|≥.*未归/);
  assert.match(html, /no weekly snapshot/);
});

test("billing缺失或error时逐字回退旧版", () => {
  const envs: any = board();
  delete envs.week.billing;
  const legacy = ext.renderTopBar(usage, null, null, { envs });
  envs.week.billing = { error: "fixture failure" };
  assert.equal(ext.renderTopBar(usage, null, null, { envs }), legacy);
});

test("环境行分运行位置与计费池，出口ID可收进悬停；本机未识别池与对端未报池分开", () => {
  const envs = board();
  const html = ext.renderEnvRow(envs, "UTC", 86400, usage);
  assert.match(html, /class="env-colhead env-run"[^>]*>运行于/);
  assert.match(html, /class="env-colhead env-bill"[^>]*>计费于/);
  assert.match(html, /ona-user/);
  assert.match(html, /runner-1/);
  assert.match(html, /exit-env/);
  assert.match(html, /出口fixture/);
  assert.match(html, /us2/);
});

test("中文与英文的计费文案均有值", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const envs = board();
    const html = ext.renderTopBar(usage, null, null, { envs });
    assert.match(visible(html), lang === "zh" ? /账号池含未登记/ : /Account pool incl\. unregistered/);
    assert.match(visible(html), lang === "zh" ? /运行于.*计费于/ : /Runs on.*Billed to/);
    assert.match(visible(html), lang === "zh" ? /出口fixture/ : /Exit fixture/);
  }
  ctl.config.locale = "zh";
});

test("最新快照没写池、钱只落在一个池的那台：计费于与本周花费取那个池，不写未报", () => {
  const envs = board();
  const cells = envs.cells as unknown as Record<string, unknown>[];
  cells[1] = { ...cells[1], pool: null, week_cost_usd: null, by_pool: { account: 40 } };
  const html = visible(ext.renderEnvRow(envs, "UTC", 86400, usage));
  assert.doesNotMatch(html, /未报/);
  assert.match(html, /\$40\.00/);
  cells[1] = { ...cells[1], by_pool: {} };
  assert.match(visible(ext.renderEnvRow(envs, "UTC", 86400, usage)), /未报/, "一个池都没进的仍写未报");
});

test("对端看板拉来的会话：悬停写对端的运行位置，计费于写对端未报", () => {
  ext.renderTable({ sessions: [], envs: board() } as never);
  const tip = ext.sessionBillingTip({ __remote: true, __envId: "peer" } as never);
  assert.match(tip, /运行于 eu1 peer/);
  assert.match(tip, /对端未报/);
});

test("顶栏池条悬停写当前出口环境与分池原因：换出口后池名不变时看得出钱现在走哪台、数为什么是这样", () => {
  const envs: any = board();
  envs.week.billing.pools["route:fixture"].exit_env = "exit-now";
  envs.week.billing.why = ["hub的tools/model_route.py是旧版（fixture）"];
  const html = ext.renderTopBar(usage, null, null, { envs });
  const tips = [...html.matchAll(/class="pool-bar"[^>]*title="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(tips.length, 2);
  assert.match(tips.find((x) => x.includes("route:fixture"))!, /出口环境: exit-now/);
  assert.doesNotMatch(tips.find((x) => !x.includes("route:fixture"))!, /出口环境/);
  assert.ok(tips.every((x) => x.includes("旧版（fixture）")), "原因关乎两池的数，两条都写");
  delete envs.week.billing.why;
  assert.doesNotMatch(ext.renderTopBar(usage, null, null, { envs }), /旧版（fixture）/);
});


test("分档预算：中英悬停按实报上限给剩余，非标准额度也适用", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    for (const budget of [200, 500, 750, 1000, 2000]) {
      const html = ext.renderTopBar({ ...usage, estimated: false, budget_usd: budget,
        week_cost_usd: budget / 4, week_pct: 25 }, null);
      const balance = (budget * 0.75).toFixed(2);
      assert.ok(html.includes(lang === "zh" ? `剩余 $${balance}` : `Remaining $${balance}`));
      assert.doesNotMatch(html, /\{balance\}|NaN/);
    }
  }
  ctl.config.locale = "zh";
});

test("超额与未知上限分开显示，不虚构剩余或2000美元额度", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const over = ext.renderTopBar({ ...usage, estimated: false, budget_usd: 200,
      week_cost_usd: 225, week_pct: 112.5 }, null);
    assert.ok(over.includes(lang === "zh" ? "超出 $25.00" : "Over budget $25.00"));
    const unknown = ext.renderTopBar({ ...usage, budget_usd: null, week_pct: null }, null);
    assert.ok(unknown.includes(lang === "zh" ? "周上限未知" : "Weekly limit unknown"));
    assert.doesNotMatch(unknown, /Remaining|剩余|2000|2k|NaN/);
  }
  ctl.config.locale = "zh";
});

test("分池预算：每池单独计算余额，缺失上限不报余额", () => {
  ctl.config.locale = "zh";
  const envs: any = board();
  envs.cells[1].stale = false;
  Object.assign(envs.week.billing.pools.account, { budget_usd: 200, pct: 70 });
  Object.assign(envs.week.billing.pools["route:fixture"], { budget_usd: 1000, pct: 7.5 });
  let html = ext.renderTopBar(usage, null, null, { envs });
  const tips = [...html.matchAll(/class="pool-bar"[^>]*title="([^"]*)"/g)].map((m) => m[1]);
  assert.match(tips.find((x) => x.includes("account"))!, /剩余 \$60\.00/);
  assert.match(tips.find((x) => x.includes("route:fixture"))!, /剩余 \$925\.00/);
  envs.week.billing.pools.account.budget_usd = null;
  html = ext.renderTopBar(usage, null, null, { envs });
  const tip = [...html.matchAll(/class="pool-bar"[^>]*title="([^"]*)"/g)].map((m) => m[1]).find((x) => x.includes("account"))!;
  assert.match(tip, /周上限未知/);
  assert.doesNotMatch(tip, /剩余/);
});


test("过期快照的花费只是下界，余额显示上界", () => {
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const envs = board();
    const html = ext.renderTopBar(usage, null, null, { envs });
    assert.ok(html.includes(lang === "zh" ? "剩余至多 $1860.00" : "At most $1860.00 remaining"));
    Object.assign(envs.week.billing.pools.account, { cost_usd: 2100, pct: 105 });
    const over = ext.renderTopBar(usage, null, null, { envs });
    assert.ok(over.includes(lang === "zh" ? "至少超出 $100.00" : "At least $100.00 over budget"));
  }
  ctl.config.locale = "zh";
});


test("单池兼容路径：过期对端计入花费时，余额同样显示上界", () => {
  ctl.config.locale = "zh";
  const envs: any = board();
  delete envs.week.billing;
  Object.assign(envs.week, { pool: "account", week_cost_usd: 140, week_pct: 70, peer_cost_usd: 40,
    pools: { account: { ...pool(140, { local: 100, peer: 40 }), budget_usd: 200 } } });
  const html = ext.renderTopBar({ ...usage, budget_usd: 200 }, null, null, { envs });
  assert.match(html, /剩余至多 \$60\.00/);
  assert.doesNotMatch(html, /剩余 \$60\.00/);
});
