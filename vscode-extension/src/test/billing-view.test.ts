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


function registeredBoard(): any {
  const e: any = board();
  const now = Date.parse("2026-11-29T03:44:00Z") / 1000;
  e.week.billing = { pools: {
    account: { ...pool(2008.01, { local: 2008.01 }), order: 0, scope: "account", status: "active", day_usd: 0, forecast: "runs_out", exhaust_at: now },
    "route:fixture": { ...pool(1570, { local: 1570 }), order: 1, scope: "container", day_usd: 163.95, forecast: "runs_out", exhaust_at: now + 8*3600 },
    "route:orch": { ...pool(8.85, { local: 8.85 }), order: 2, scope: "session", day_usd: 8.85, forecast: "enough", who: { kind: "orchestrator", sessions_1h: 1 } },
    "route:reserve": { ...pool(0, {}), budget_usd: 200, order: 3, scope: "standby", shared: true, registered_only: true, day_usd: null },
  }, at: now, week_start: Date.parse("2026-11-23T00:00:00Z")/1000,
  runway: { order: ["account", "route:fixture", "route:reserve"], basis: "rate", exhaust_at: now + 9*3600, skipped: [] } };
  return e;
}

test("登记表计费视图（0.74.0）：第一行本周合计与最要紧的一条风险，每个账号一个环只写名字与花费/额度", () => {
  const e = registeredBoard();
  const html = ext.renderTopBar(usage, null, null, { envs: e });
  const v = visible(html);
  assert.match(v, /本周已花≥\$3,587/, "合计是各池花费相加；共享池只知道下界，合计跟着写≥");
  assert.match(v, /周一8时重置/);
  assert.match(v, /备选一约周日19时用完/, "要在重置前用完排在已用完之前");
  assert.equal((html.match(/class="cost-chip /g) || []).length, 4);
  assert.match(v, /本人 \$2,008 \/2k/);
  assert.match(v, /备选三 ≥\$0 \/200/);
  assert.match(html, /class="cost-chip danger"/);
  assert.match(html, /class="cost-chip muted connecting"/);
  assert.doesNotMatch(html, /billingDetails|cost-details|cost-toggle/, "没有展开明细：长句都进悬停");
  assert.doesNotMatch(v, /编排会话|总台|近1小时|够用到周一|剩余|今日|route:fixture|route:reserve|undefined/);
  assert.doesNotMatch(html, /class="pool-bar"/);
});

test("本机认不出账号池时：本机那份未归属显示成本人，对端认不出的仍记未归属（只改显示）", () => {
  for (const locale of ["zh", "en"]) {
    ctl.config.locale = locale;
    const e = registeredBoard();
    delete e.week.billing.pools.account;
    e.week.budget_usd = 2000;
    e.week.billing.unattributed = { cost_usd: 2017.8, envs: { local: 2012.8, peer: 5 }, why: ["本机认不出账号池（网关地址不是区名、也没有池台账）"] };
    const html = ext.renderTopBar(usage, null, null, { envs: e });
    const v = visible(html);
    assert.match(v, locale === "zh" ? /本人 \$2,013 \/2k/ : /Own \$2,013 \/2k/);
    assert.match(v, locale === "zh" ? /未归属 \$5/ : /Unattributed \$5/);
    assert.match(v, locale === "zh" ? /本周已花≥\$3,597/ : /≥\$3,597 this week/, "本人这份只算一次");
    assert.match(html, locale === "zh" ? /含本机\$2012\.80/ : /Includes \$2012\.80 from this env/);
    e.week.billing.unattributed.envs = { local: 2017.8 };
    assert.doesNotMatch(visible(ext.renderTopBar(usage, null, null, { envs: e })), /未归属|Unattributed/);
  }
  ctl.config.locale = "zh";
});

test("登记表计费视图下各环境块只讲容器负载：每台线槽与分色条数、CPU内存，不写计费池与金额", () => {
  const e = registeredBoard();
  e.cells[0].live_claude = 2; e.cells[0].live_codex = 1; e.cells[0].caps = { MAX_LIVE: 6, MAX_TOTAL: 8 };
  e.cells[1].stale = false; e.cells[1].cpu_pct = 26; e.cells[1].mem_pct = 12; e.cells[1].live_claude = 0; e.cells[1].live_codex = 1;
  const wsl = { mem_pct: 39, cpu_pct: 60, disk_pct: 70, mem_used_gb: 1, mem_total_gb: 2, mem_avail_gb: 1, ncpu: 4 };
  const html = ext.renderTopBar(usage, wsl, null, { envs: e });
  const block = html.slice(html.indexOf('class="bar envs envs-load"'));
  assert.ok(block.length > 0 && html.includes("env-load-grid"));
  assert.match(block, /主容器/);
  assert.match(block, /EU僚机/, "对端按区名写僚机");
  assert.match(block, /<b class="n-c">2<\/b>\+<b class="n-x">1<\/b>\/8/);
  assert.match(block, /CPU<\/span>.*60%/);
  assert.match(block, /磁盘/);
  assert.doesNotMatch(visible(block), /\$/, "容器块里不出现金额");
  assert.doesNotMatch(block, /env-cost|env-pool|env-colhead/);
  assert.doesNotMatch(html, /class="bar res"/, "本机的CPU、内存、磁盘在主容器那一行，不另起资源行");
});

test("登记表金额未知：不说刚开始或未使用，部分花费不判用完", () => {
  const e = registeredBoard(), now = e.week.billing.at;
  const v = e.week.billing.pools["route:fixture"];
  Object.assign(v, { cost_known: false, forecast: "insufficient", budget_usd: 2000 });
  for (const [cost, day] of [[10, 5], [0, 0], [2500, 5]]) {
    v.cost_usd = cost; v.day_usd = day;
    const s = ext.registeredPoolState("route:fixture", v, e, now);
    assert.equal(s.key, "costUnknown");
    assert.match(s.text, /余额未知/);
  }
  v.budget_usd = null; v.cost_usd = 0;
  const nb = ext.registeredPoolState("route:fixture", v, e, now);
  assert.equal(nb.key, "costUnknown", "周上限也未知时仍记金额未知");
  assert.doesNotMatch(nb.text, /\$/, "金额未知不显示部分金额");
  v.budget_usd = 2000;
  v.registered_only = true;
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "connecting", "接入中仍先于金额未知");
});

test("登记表各状态：足够、速率快、失联、未知额度、刚开始、未使用与暂停", () => {
  const e = registeredBoard(), now = e.week.billing.at;
  const v = e.week.billing.pools["route:fixture"];
  v.forecast = "enough";
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "enough");
  v.forecast = "runs_out";
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "runsOut");
  e.cells[0].route.alive = false;
  v.exit_env = "exit-env";
  e.cells.push({ env: "exit-env", ts: now - 720, stale: false, self: false });
  assert.match(ext.registeredPoolState("route:fixture", v, e, now).text, /分钟前失联/);
  e.cells[0].route.alive = true;
  v.budget_usd = null;
  assert.match(ext.registeredPoolState("route:fixture", v, e, now).text, /周上限未知/);
  v.budget_usd = 2000; v.forecast = "starting";
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "starting");
  v.cost_usd = 0; v.day_usd = 0;
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "unused");
  for (const [status, key] of [["paused", "paused"], ["retired", "retired"]]) {
    v.status = status;
    assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, key);
  }
  v.status = "active"; v.until = now - 1;
  assert.equal(ext.registeredPoolState("route:fixture", v, e, now).key, "expired");
});

test("登记表单池也画环，路由错误明确显示，中英完整", () => {
  for (const locale of ["zh", "en"]) {
    ctl.config.locale = locale;
    const e = registeredBoard();
    e.week.billing.pools = { account: { ...pool(1180, { local: 1180 }), order: 0, day_usd: 20, forecast: "enough" } };
    let html = ext.renderTopBar(usage, null, null, { envs: e });
    assert.match(visible(html), locale === "zh" ? /本周已花\$1,180 · 周一8时重置 本人 \$1,180 \/2k/ : /\$1,180 this week · resets Mon 08:00 Own \$1,180 \/2k/);
    assert.equal((html.match(/class="cost-chip /g) || []).length, 1);
    assert.doesNotMatch(visible(html), locale === "zh" ? /够用到周一|剩余/ : /Enough until Monday|Remaining/);
    e.week.billing.registry_error = "fixture invalid status";
    html = ext.renderTopBar(null, null, null, { envs: e });
    assert.match(visible(html), locale === "zh" ? /路由配置错/ : /Routing config error/);
    assert.match(html, /fixture invalid status/);
  }
  ctl.config.locale = "zh";
});

test("登记表：旧周停用池隐藏但后续池名保留序号，未登记花费仍可见", () => {
  const e = registeredBoard();
  e.week.billing.pools["route:fixture"].status = "retired";
  e.week.billing.pools["route:fixture"].until = e.week.billing.week_start - 1;
  e.week.billing.pools["route:removed"] = { ...pool(8, { local: 8 }) };
  const html = ext.renderTopBar(usage, null, null, { envs: e });
  assert.doesNotMatch(visible(html), /备选一/);
  assert.match(visible(html), /备选三/);
  assert.match(visible(html), /未登记池/);
  assert.doesNotMatch(visible(html), /undefined|总台/);
});


test("评审回归：无until的retired池按持久化时间跨周隐藏", () => {
  const e = registeredBoard();
  const v = e.week.billing.pools["route:fixture"];
  v.status = "retired";
  v.retired_at = e.week.billing.week_start + 86400;
  assert.match(visible(ext.renderTopBar(usage, null, null, { envs: e })), /备选一/);
  e.week.billing.week_start += 7 * 86400;
  e.week.billing.at = e.week.billing.week_start + 60;
  assert.doesNotMatch(visible(ext.renderTopBar(usage, null, null, { envs: e })), /备选一/);
  assert.match(visible(ext.renderTopBar(usage, null, null, { envs: e })), /备选三/);
});

test("评审回归：共享池悬停只写剩余上界", () => {
  const e = registeredBoard();
  const html = ext.renderTopBar(usage, null, null, { envs: e });
  const titles = [...html.matchAll(/title="([^"]*)"/g)].map((m) => m[1]).filter((s) => s.includes("route:reserve"));
  assert.ok(titles.length);
  for (const tip of titles) {
    assert.match(tip, /剩余至多/);
    assert.doesNotMatch(tip, /剩余 \$200/);
  }
});

test("容器负载块的名字：区名去尾部数字、同区两台加ID前4位、读不到区写ID前8位，长串数字不回溯", () => {
  const cell = (env: string, region?: string, self = false) => ({ env, self, run: region ? { region } : undefined } as any);
  const a = cell("01a1aaaa-1", "us01"), b = cell("01a2bbbb-2", "eu01"), c = cell("01a3cccc-3", "eu02"), d = cell("01a4dddd-4");
  const cells = [cell("me", "us01", true), a, b, c, d];
  assert.equal(ext.envName(cells[0], cells), "主容器");
  assert.equal(ext.envName(a, cells), "US僚机");
  assert.equal(ext.envName(b, cells), "EU僚机·01a2", "同区两台加ID前4位");
  assert.equal(ext.envName(d, cells), "01a4dddd", "读不到区写ID前8位");
  const t0 = Date.now();
  assert.equal(ext.envName(cell("x", "eu" + "0".repeat(50000) + "x"), [cell("x", "eu" + "0".repeat(50000) + "x")]).slice(0, 4), "EU00");
  assert.ok(Date.now() - t0 < 200, "长串数字线性时间");
});
