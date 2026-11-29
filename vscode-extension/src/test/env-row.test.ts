// 「各环境」一行、顶栏各环境合计与外派线的「在哪」。
//
// 钉三件事，断的都是真调渲染函数后的输出：
// ① 没配白名单（`envs` 为 null / 缺这块）时顶栏与今天逐字一样：不多一行、数不变、悬停不多一段；
// ② 配了时顶栏下多一块，每个环境一行（0.59.0 起迷你仪表）：本机在前、不写CPU（上面一行就是），对端过期的
//    在线槽处写快照时刻；本机取看板此刻的读数（花费是合计前的本机数、线数按本机此刻运行的会话），永不算过期；
//    顶栏金额与条换成 `week_pace` 的合计，悬停逐环境列数、`peer_why` 非空时写出来；
// 按计费池合计时：名字后一列写区短名，末行按池小计（本机池在前）与图例，顶栏标签写池，
//    悬停逐池、池内逐台，条只按本池里的各台分段；
// ③ 外派线（`peer` 非空）的圆点悬停写「远端@<env前8位>·a<attempt>」和对端会话ID，不再写「没有进程」。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import * as fs from "fs";
import * as path from "path";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.locale = "zh";
const ext = loadExtension();

const ME = "01a1c881-5f66-7f2b-8eea-e9b69a1da8ea";
const PEER = "01a1a975-a4ca-7d17-8f39-301284d4a0e7";
const NOW = 1794400000;
const USAGE = {
  budget_usd: 2000, week_cost_usd: 28.49, week_pct: 1.4, week_requests: null,
  today_usd: null, estimated: true, est_tokens: 1000, week_by_tool: {},
};
const cell = (over: Record<string, unknown>) => ({
  env: ME, self: true, ts: NOW - 60, every: 600, stale: false, cpu_pct: 27.4, live_claude: 2, live_codex: 1,
  week_cost_usd: 28.49, estimated: true, ...over,
});
const BOTH = {
  me: ME,
  cells: [cell({}), cell({ env: PEER, self: false, cpu_pct: 97, live_claude: 3, live_codex: 6, week_cost_usd: 12.5 })],
  week: { week_cost_usd: 40.99, week_pct: 2.0, peer_cost_usd: 12.5 },
};
// 顶栏 CPU 的读数；与本机快照里的 27.4 刻意取同值，这条用例只钉格式。快照与此刻不同的情形见下面专门那条。
const WSL = { mem_used_gb: 4, mem_total_gb: 16, mem_avail_gb: 12, mem_pct: 25, cpu_pct: 27.4 };
const visible = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const unesc = (s: string) => s.replace(/&#10;/g, "\n").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const valTip = (html: string) => unesc((html.match(/class="bar-val[^"]*" title="([^"]*)"/) || [])[1] || "");

test("没配白名单：envs 为 null 或缺这块时，顶栏逐字同今天", () => {
  const base: string = ext.renderTopBar(USAGE, null);
  assert.equal(ext.renderTopBar(USAGE, null, null, { envs: null }), base);
  assert.equal(ext.renderTopBar(USAGE, null, null, {}), base);
  assert.equal(ext.renderEnvRow(null), "");
  assert.equal(ext.renderEnvRow(undefined), "");
  assert.doesNotMatch(base, /class="bar envs"/);
});

test("顶栏金额与条换成合计；悬停逐环境列数，本机那格用本机 usage 的数", () => {
  const html: string = ext.renderTopBar(USAGE, null, null, { envs: BOTH });
  assert.match(visible(html), /\$40\.99 \/ \$2000/, "主数值没换成合计");
  assert.match(html, /meter-fill ok" style="width:2%/, "条没换成合计的占比");
  const tip = valTip(html);
  assert.match(tip, /本周已用 \$40\.99 \/ 周上限 \$2000 = 2%\n剩余 \$1959\.01/);
  assert.match(tip, /01a1c881（本机） \$28\.49/);
  assert.match(tip, /01a1a975 \$12\.50/);
  assert.doesNotMatch(tip, /没加进合计/, "peer_why 为空时不写");
});

test("对端没加进合计：金额照旧是本机的，悬停写出 peer_why", () => {
  const envs = { ...BOTH, week: { week_cost_usd: 28.49, week_pct: 1.4, peer_why: "01a1a975的快照不是本周的" } };
  const html: string = ext.renderTopBar(USAGE, null, null, { envs });
  assert.match(visible(html), /\$28\.49 \/ \$2000/);
  assert.match(valTip(html), /没加进合计：01a1a975的快照不是本周的/);
});

test("外派线的「在哪」：远端@<env前8位>·a<attempt>，悬停给对端会话ID，不写「没有进程」", () => {
  const base = { session_id: "q1a2b3c4", title: "t", project_dir: "", cwd: "", git_branch: "", mtime: NOW,
                 live: false, group: "", virtual_group: "", pid: 0 };
  const run = { ...base, state: "RUN", bucket: "busy", peer: { env: PEER, session: "9f8e7d6c-0000-4000-8000-000000000001", attempt: 2 } };
  assert.equal(ext.whereOf(run, () => false), "elsewhere");
  const d1 = ext.dotSpec(run);
  assert.match(d1.title, /远端@01a1a975·a2 · 对端会话 9f8e7d6c-0000-4000-8000-000000000001/);
  const ended = { ...run, state: "DONE", bucket: "done", peer: { env: PEER, session: "", attempt: 1 } };
  const d2 = ext.dotSpec(ended);
  assert.match(d2.title, /远端@01a1a975·a1 · 对端还没领单/);
  assert.doesNotMatch(d2.title, /没有进程/);
  assert.equal(ext.peerWhere(run), "远端@01a1a975·a2 · 对端会话 9f8e7d6c-0000-4000-8000-000000000001");
});

const rowOf = (html: string, name: string) =>
  (html.match(new RegExp(`<span class="env-row[^"]*" title="([^"]*)"><span class="env-st [a-z]+"></span><span class="env-name">${name}</span>[\\s\\S]*?<span class="env-cost[^"]*">[^<]*</span></span>`)) || []);
const CAPS = { MAX_LIVE: 6, MAX_TOTAL: 8, CODEX_MAX_LIVE: 6 };

test("两台都新鲜：每个环境一行，本机在前且不写CPU；线槽按 Claude/Codex 着色、空槽按上限补齐", () => {
  const envs = { ...BOTH, cells: [cell({ caps: CAPS }), cell({ env: PEER, self: false, cpu_pct: 97, mem_pct: 58,
    live_claude: 3, live_codex: 4, week_cost_usd: 12.5, caps: CAPS })] };
  const html: string = ext.renderTopBar(USAGE, WSL, null, { envs });
  assert.ok(html.indexOf('class="bars"') < html.indexOf('class="bar envs"'), "「各环境」要在预算行下面");
  const self = rowOf(html, "本机"), peer = rowOf(html, "01a1a975");
  assert.ok(self[0] && peer[0], html);
  assert.ok(html.indexOf(self[0]) < html.indexOf(peer[0]), "本机那行要在前");
  assert.doesNotMatch(visible(self[0]), /CPU|27%/, "本机那行不重复上面一行的CPU");
  assert.equal((self[0].match(/sl-c/g) || []).length, 2);
  assert.equal((self[0].match(/sl-x/g) || []).length, 1);
  assert.equal((self[0].match(/sl-free/g) || []).length, 5, "空槽补到上限8");
  assert.match(visible(self[0]), /3\/8/);
  assert.match(visible(peer[0]), /7\/8 .*CPU .*97%.*内存 .*58%/);
  assert.match(visible(peer[0]), /\$12\.50/);
  assert.match(html, /env-legend"><i class="sl-c"><\/i>Claude<i class="sl-x"><\/i>Codex/, "有图例");
  assert.doesNotMatch(html, /env-row stale/);
});

test("本机取看板此刻的读数：花费是本机 usage 的数、线数取本机格，永不算过期", () => {
  const snap = { ...BOTH, cells: [cell({ ts: NOW - 4 * 3600, stale: true, live_claude: 1, live_codex: 1 }), BOTH.cells[1]],
                 week: { week_cost_usd: 47.24, week_pct: 2.4, peer_cost_usd: 12.5 } };
  const usage = { ...USAGE, week_cost_usd: 34.74, week_pct: 1.7 };
  assert.equal((ext as Record<string, unknown>).localRunByEngine, undefined, "扩展不另数线");
  const html: string = ext.renderTopBar(usage, { ...WSL, cpu_pct: 5.2 }, null, { envs: snap });
  const self = rowOf(html, "本机");
  assert.ok(self[0], html);
  assert.match(self[0], /^<span class="env-row self"/, "本机那行永不算过期");
  assert.match(visible(self[0]), /2 \$34\.74/, "花费是此刻的本机数、线数1+1");
  const tip = unesc(self[1] ?? "");
  assert.match(tip, /本机取看板此刻的读数/);
  assert.match(tip, /对端看到的是.*的快照/);
  assert.match(visible(html), /\$47\.24 \/ \$2000/, "合计 = 本机此刻的数 + 对端");
  const noSnap = { ...snap, cells: [cell({ ts: null, stale: true, cpu_pct: null, live_claude: 1, live_codex: 1 }), BOTH.cells[1]] };
  const r2: string = ext.renderTopBar(usage, WSL, null, { envs: noSnap });
  assert.doesNotMatch(unesc(rowOf(r2, "本机")[1] || ""), /对端看到的是/);
  assert.doesNotMatch(visible(rowOf(r2, "本机")[0] || ""), /还没有快照/);
});

test("一台过期：状态点空心、线槽处写快照是多久以前的、不画负载条，悬停说过期；没有快照的写「还没有快照」", () => {
  const envs = { ...BOTH, cells: [BOTH.cells[0], { ...BOTH.cells[1], ts: NOW - 4 * 3600, stale: true }] };
  const row: string = ext.renderEnvRow(envs, "Asia/Shanghai", NOW);
  assert.equal((row.match(/env-row stale/g) || []).length, 1);
  const stale = rowOf(row, "01a1a975").map((x) => x ?? "");
  assert.match(stale[0], /env-st stale/);
  assert.match(stale[0], /<span class="env-ts">快照·4小时前<\/span>/);
  assert.doesNotMatch(stale[0], /env-slots/, "过期的不画线槽");
  assert.doesNotMatch(stale[0], /env-meter/, "过期的负载只留灰色读数，不画条");
  assert.match(unesc(stale[1] ?? ""), /快照 2026年/, "绝对时刻在悬停里");
  assert.match(unesc(stale[1] ?? ""), /超过三个心跳间隔没更新/);
  const none = { ...BOTH, cells: [BOTH.cells[0], { ...BOTH.cells[1], ts: null, stale: true, cpu_pct: null }] };
  assert.match(visible(ext.renderEnvRow(none, "Asia/Shanghai", NOW)), /01a1a975 .*还没有快照/);
});

// —— 按计费池——
const US = "us-east-1", EU = "eu-central-1", OLD = "01a1d2e4-0c3b-7e51-9a26-5b8f1c7d3e90";
const POOLS = (p2: number) => ({
  me: ME,
  cells: [cell({ pool: US, by_pool: { [US]: 28.49 } }),
    cell({ env: PEER, self: false, pool: EU, week_cost_usd: 1890.25, by_pool: { [EU]: 1890.25 }, lockdown_at: NOW + 5.4 * 86400 }),
    cell({ env: OLD, self: false, pool: null, week_cost_usd: p2 || null, by_pool: p2 ? { [US]: p2 } : {} })],
  week: { pool: US, week_cost_usd: 28.49 + p2, week_pct: 1.4, ...(p2 ? { peer_cost_usd: p2 } : {}), peer_why: "EU池约$1890.25不计入本池",
    pools: { [US]: { cost_usd: 28.49 + p2, budget_usd: 2000, pct: 1.4, envs: { [ME]: 28.49, ...(p2 ? { [OLD]: p2 } : {}) } },
             [EU]: { cost_usd: 1890.25, budget_usd: 2000, pct: 94.5, envs: { [PEER]: 1890.25 } } } },
});

test("跨区：区短名一列、两个池时末行只剩图例、顶栏每池一根条（文字、色档、悬停逐池逐台）", () => {
  const html: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: POOLS(54.16) });
  assert.match(html, /<span class="env-pool">US<\/span>/);
  assert.match(html, /<span class="env-pool">EU<\/span>/);
  assert.match(html, /<span class="env-pool none">→US<\/span>/, "老快照没写池、钱按本机池算：区那一列写算进了哪个池");
  const foot = (html.match(/<span class="env-foot">[\s\S]*?<\/span><\/span>/) || [""])[0];
  assert.doesNotMatch(foot, /env-psum/, "顶栏已经每池一根条，末行不再重复池小计：" + foot);
  assert.match(foot, /env-legend/, "末行只剩线槽图例");
  // 顶栏：每池一根短条，本机池在前；文字「US $83/2k · EU $1890/2k（整数美元、上限写k）」，每池分母是它自己的预算
  const bars = html.split('<span class="pool-bar">').slice(1);
  assert.equal(bars.length, 2, "两个池两根条");
  assert.match(bars[0], /meter-fill ok" style="width:1\.40%/);
  assert.match(bars[1], /meter-fill danger" style="width:94\.50%/, "EU池94.5%走 tier() 的红档");
  assert.match(visible(html), /US \$83\/2k · EU \$1890\/2k/);
  assert.doesNotMatch(html, /4000/, "每池每周各有自己的额度，任何地方都不把两池写成一份额度");
  assert.doesNotMatch(html, /class="meter segs"/, "分池后不再有本池的分段条");
  assert.match(html, /<span class="bar-label" title="顶栏按计费池各画一根条[^"]*">token<\/span>/, "标签说明按池各画一根");
  assert.doesNotMatch(html, /bar-label" title="[^"]*别的池见/, "旧的「条只算本机池」说法已改");
  const tip = unesc((html.match(/class="pool-bars" title="([^"]*)"/) || [])[1] || "");
  assert.match(tip, /US池（us-east-1） \$82\.65 \/ \$2000\nEU池（eu-central-1） \$1890\.25 \/ \$2000\n各池本周花费相加 \$1972\.90/);
  assert.match(tip, /本周按计费池合计/);
  assert.match(tip, /US池（us-east-1） \$82\.65 \/ \$2000\n  01a1c881（本机） \$28\.49\n  01a1d2e4 \$54\.16（没写池，按本池算）/);
  assert.match(tip, /EU池（eu-central-1） \$1890\.25 \/ \$2000\n  01a1a975 \$1890\.25/);
  assert.ok(tip.indexOf("US池（") < tip.indexOf("EU池（"), "本机池在前");
  assert.doesNotMatch(tip, /4000|条只算本机所在/);
  const eu = rowOf(ext.renderEnvRow(POOLS(54.16), "Asia/Shanghai", NOW), "01a1a975")[0] || "";   // 剩余天数按 NOW 算
  assert.match(eu, /lf-warn lf-long">到期剩5天</);
  assert.match(eu, /lf-warn lf-short">剩5天</, "窄面板换短写");
  const hot = rowOf(ext.renderEnvRow({ ...POOLS(54.16), cells: POOLS(54.16).cells.map((c: any) => c.env === PEER ? { ...c, cpu_pct: 97, mem_pct: 58 } : c) },
    "Asia/Shanghai", NOW), "01a1a975")[0] || "";
  assert.match(hot, /<span class="env-slots hot">.*<span class="env-hot">CPU97%<\/span><\/span>/, "红档负载在窄面板给线槽让位的短读数");
  assert.doesNotMatch(eu, /env-hot/, "没到红档不写");
});

test("上周的快照一分没进池：区写「未知」、金额写「未计入」、悬停写原因；只剩一个池时末行不写小计；快照过期那台的池小计写下限", () => {
  const html: string = ext.renderEnvRow(POOLS(0), "Asia/Shanghai", NOW);
  const old = rowOf(html, "01a1d2e4").map((x) => x ?? "");
  assert.match(old[0], /<span class="env-pool none">未知<\/span>/);
  assert.match(old[0], /<span class="env-cost out">未计入<\/span>/);
  assert.match(unesc(old[1] ?? ""), /本周的钱没算进任何池/);
  const one = { ...POOLS(0), week: { ...POOLS(0).week, pools: { [US]: POOLS(0).week.pools[US] } } };
  const r1: string = ext.renderEnvRow(one, "Asia/Shanghai", NOW);
  assert.doesNotMatch(r1, /env-psum/, "一个池时顶栏的条就是它");
  assert.match(r1, /env-legend/);
  const st = { ...POOLS(0), cells: POOLS(0).cells.map((c: any) => c.env === PEER ? { ...c, stale: true, ts: NOW - 2 * 86400 } : c) };
  // 两个池时池小计在顶栏的条上：快照截至过期那刻，金额是下限
  assert.match(visible(ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: st })), /EU ≥\$1890\/2k/);
  // 认不出本机池、池名只剩一个时顶栏不分池，末行照旧列池小计
  const unk = { ...st, week: { ...st.week, pool: "?", pools: { "?": POOLS(0).week.pools[US], [EU]: POOLS(0).week.pools[EU] } } };
  const sum = visible((ext.renderEnvRow(unk, "Asia/Shanghai", NOW).match(/<span class="env-foot">[\s\S]*$/) || [""])[0]);
  assert.match(sum, /EU池 ≥\$1890\.25/, "快照截至过期那刻，池小计是下限");
});

test("对端到期取28天政策日，剩余天数、颜色与悬停共用政策到期时刻", () => {
  const created = Date.UTC(2026, 10, 1) / 1000;
  const now = created + 25 * 86400;
  const envs = { ...BOTH, cells: [BOTH.cells[0], { ...BOTH.cells[1],
    created_at: created, expires_at: created + 28 * 86400, lockdown_at: created + 30 * 86400 }] };
  const peer = rowOf(ext.renderEnvRow(envs, "UTC", now), PEER.slice(0, 8));
  assert.match(peer[0] || "", /lf-danger lf-long">到期剩3天</);
  assert.match(peer[0] || "", /lf-danger lf-short">剩3天</);
  assert.match(unesc(peer[1] || ""), /11月29日到期，剩3天/);
  assert.doesNotMatch(unesc(peer[1] || ""), /旧字段|12月1日锁定/);
  const expired = rowOf(ext.renderEnvRow(envs, "UTC", created + 29 * 86400), PEER.slice(0, 8));
  assert.match(expired[0] || "", /lf-danger lf-long">已超期</);
  assert.match(unesc(expired[1] || ""), /已于11月29日到期/);
});

test("对端缺创建时间时回退lockdown_at，悬停说明旧字段推算，中英文均覆盖", () => {
  const created = Date.UTC(2026, 10, 1) / 1000;
  const envs = { ...BOTH, cells: [BOTH.cells[0], { ...BOTH.cells[1], lockdown_at: created + 30 * 86400 }] };
  const peer = rowOf(ext.renderEnvRow(envs, "UTC", created + 25 * 86400), PEER.slice(0, 8));
  assert.match(peer[0] || "", /lf-warn lf-long">到期剩5天</);
  assert.match(unesc(peer[1] || ""), /12月1日到期，剩5天/);
  assert.match(unesc(peer[1] || ""), /缺少创建时间，按旧字段lockdown_at推算/);
  ctl.config.locale = "en";
  try {
    const tip = unesc(rowOf(ext.renderEnvRow(envs, "UTC", created + 31 * 86400), PEER.slice(0, 8))[1] || "");
    assert.match(tip, /Expired on Dec 1/);
    assert.match(tip, /Estimated from legacy lockdown_at \(creation time unavailable\)/);
  } finally { ctl.config.locale = "zh"; }
});

test("线槽上限、状态点、区短名与池排序的小函数", () => {
  assert.equal(ext.envUsable({ caps: CAPS }), 8);
  assert.equal(ext.envUsable({ caps: CAPS, codex: false }), 6, "没开 Codex 封顶到 Claude 的上限");
  assert.equal(ext.envUsable({ caps: { MAX_LIVE: 4 } }), 4);
  assert.equal(ext.envUsable({}), null, "老快照没有 caps");
  const c = { stale: false };
  assert.equal(ext.envState({ ...c, lockdown_at: NOW - 1 }, NOW), "locked");
  assert.equal(ext.envState({ stale: true }, NOW), "stale");
  assert.equal(ext.envState({ stale: true }, NOW, true), "ok", "本机取此刻读数时不算过期");
  assert.equal(ext.envState({ ...c, stop_eta: NOW + 600 }, NOW), "soon");
  assert.equal(ext.envState({ ...c, lockdown_at: NOW + 86400 }, NOW), "ok");
  assert.equal(ext.poolShort("eu-central-1"), "EU");
  assert.equal(ext.poolShort("ap-northeast-1"), "AP", "不写死三个区");
  assert.equal(ext.poolShort("?"), null);
  assert.equal(ext.poolShort(null), null);
  assert.equal(ext.poolShort("account"), "账号", "两区合并后的账号池");
  ctl.config.locale = "en";
  try { assert.equal(ext.poolShort("account"), "Account"); } finally { ctl.config.locale = "zh"; }
  assert.deepEqual(ext.poolOrder({ [EU]: {}, "ap-x": {}, [US]: {} }, US), [US, "ap-x", EU]);
});

test("英文界面：本机写 this env、过期写 snap N ago、图例与「在哪」有英文写法", () => {
  ctl.config.locale = "en";
  try {
    const envs = { ...BOTH, cells: [BOTH.cells[0], { ...BOTH.cells[1], ts: NOW - 4 * 3600, stale: true }] };
    const text = visible(ext.renderEnvRow(envs, "UTC", NOW));
    assert.match(text, /this env/);
    assert.match(text, /snap 4h ago/);
    assert.match(text, /Claude Codex/);
    const html: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: POOLS(54.16) });
    assert.match(html, /<span class="bar-label" title="One bar per billing pool[^"]*">token<\/span>/);
    assert.match(visible(html), /US \$83\/2k · EU \$1890\/2k/);
    assert.match(visible(html), /→US/);
    assert.doesNotMatch(html, /4000/);
    const row = { session_id: "q", title: "t", state: "DONE", bucket: "done", pid: 0, mtime: NOW, live: false,
                  peer: { env: PEER, session: "", attempt: 3 } };
    assert.equal(ext.peerWhere(row), "remote@01a1a975·a3 · not claimed by the peer yet");
  } finally { ctl.config.locale = "zh"; }
});

test("顶栏分子与底部run同源，不按RUN状态重数；chip与两处悬停一致", () => {
  const local = { claude: 1, codex: 1 };
  const envs = { ...BOTH, cells: [cell({ live_claude: local.claude, live_codex: local.codex, caps: { MAX_TOTAL: 8 } })] };
  const sessions = [
    { session_id: "desk", state: "RUN", pid: 10, live: true },
    { session_id: "manual", state: "RUN", pid: 11, live: true },
    { session_id: "headless", state: "RUN", pid: 12, live: true },
    { session_id: "tab", state: "TAKEOVER", pid: 13, live: true },
  ];
  const row: string = ext.renderEnvRow(envs, "UTC", NOW);
  const summary: string = ext.renderSummary(sessions, local, envs);
  assert.match(row, /class="env-cnt">2\/8<\/span>/);
  assert.match(summary, /sum-chip k-RUN[^]*?<\/span>2<\/span>/);
  assert.doesNotMatch(summary, /运行 3|run 3/);
  assert.match(unesc(summary), /标签页接管/);
  assert.match(unesc(row), /编排会话/);
  // 搜索结果为空仍使用同一读数；未读不改变派线进程数。
  assert.match(ext.renderSummary([], local, envs), /sum-chip k-RUN[^]*?<\/span>2<\/span>/);
  ext.setUnreadLookup((sid: string) => sid === "tab");
  try { assert.match(ext.renderSummary(sessions, local, envs), /sum-chip k-RUN[^]*?<\/span>2<\/span>/); }
  finally { ext.setUnreadLookup(() => false); }
  ctl.config.locale = "en";
  try {
    const english: string = ext.renderSummary(sessions, local, envs);
    assert.match(english, /run<\/span>2<\/span>/);
    assert.match(unesc(english), /Run counts only this environment/);
    assert.match(unesc(english), /Completed idle tabs still count/);
    assert.match(unesc(english), /VS Code tab takeovers.*excludes orchestrator sessions/);
    assert.doesNotMatch(unesc(english), /run 3/);
    assert.match(unesc(ext.renderEnvRow(envs, "UTC", NOW)), /VS Code tab takeovers.*excludes orchestrator sessions/);
  } finally { ctl.config.locale = "zh"; }
});

test("底部run只读本机分子，对端在跑、未知、过期或旧快照均不改变它", () => {
  const local = { claude: 1, codex: 1 };
  const envs = { ...BOTH, cells: [cell({ live_claude: 1, live_codex: 1 }), cell({ env: PEER, self: false, live_claude: 2, live_codex: 0 })] };
  assert.match(unesc(ext.renderSummary([], local, envs)), /运行数只取本机/);
  assert.match(ext.renderSummary([], local, envs), /sum-chip k-RUN[^]*?<\/span>2<\/span>/);
  for (const peer of [{ live_claude: null, live_codex: null }, { stale: true }, { ts: null }, { live_claude: 8, live_codex: 6 }]) {
    const unknown = { ...envs, cells: [envs.cells[0], { ...envs.cells[1], ...peer }] };
    assert.match(ext.renderSummary([], local, unknown), /sum-chip k-RUN[^]*?<\/span>2<\/span>/);
  }
  assert.match(ext.renderSummary([], local, { ...envs, cells: [envs.cells[1]] }), /sum-chip k-RUN[^]*?<\/span>2<\/span>/,
    "没有本机格时仍读取本机running_lines");
  const unknown = { ...envs, cells: [{ ...envs.cells[0], live_claude: null, live_codex: null }] };
  const row: string = ext.renderEnvRow(unknown, "UTC", NOW, { week_cost_usd: 1 });
  assert.match(row, /class="env-cnt">—\/8<\/span>|class="env-cnt">—<\/span>/);
  assert.doesNotMatch(row, /class="env-cnt">0/);
  assert.match(ext.renderSummary([], { claude: null, codex: null }), /sum-chip k-RUN[^]*?<\/span>—<\/span>/);
  assert.doesNotMatch(unesc(ext.renderSummary([], { claude: null, codex: null })), /或对端快照已过期/,
    "本机未知提示不能继续把对端快照列为原因");
});

test("对端计数未知时仍保留CPU和内存红档告警，窄面板隐藏负载条后也可见", () => {
  for (const load of [{ cpu_pct: 97, mem_pct: 58, text: "CPU97%" }, { cpu_pct: 20, mem_pct: 99, text: "内存99%" }]) {
    const envs = { ...BOTH, cells: [BOTH.cells[0], cell({ env: PEER, self: false, caps: CAPS,
      live_claude: null, live_codex: null, cpu_pct: load.cpu_pct, mem_pct: load.mem_pct })] };
    const peer = rowOf(ext.renderEnvRow(envs, "UTC", NOW), PEER.slice(0, 8))[0] || "";
    assert.match(peer, /class="env-cnt">—\/8<\/span>/);
    assert.ok(peer.includes(`<span class="env-slots hot"><span class="env-hot">${load.text}</span></span>`), peer);
  }
});

// 按模型拆的本周读数（0.63.2）：主数值悬停列本机的拆分、加起来是本机读数；各环境那一行悬停列那台的拆分
// （本机取此刻的 usage，对端取它快照的 `week.models`）。没有拆分（账单口径、老版本对端）时一行不多。
const SPLIT = {
  "claude-opus-5-5": { cost_usd: 24.87, pct: 87, i: 1200, o: 340000, cw5m: 0, cw1h: 2100000, cr: 41000000 },
  "claude-sonnet-5-5": { cost_usd: 3.62, pct: 13, i: 800, o: 52000, cw5m: 10000, cw1h: 300000, cr: 6000000 },
};

test("按模型拆：主数值悬停列本机各模型的金额、占比与五类 token，加起来是本机读数", () => {
  const html: string = ext.renderTopBar({ ...USAGE, est_cost_by_model: SPLIT }, null);
  const tip = valTip(html);
  assert.match(tip, /本机按模型（与读数同口径，加起来是本机的\$28\.49）：/);
  assert.match(tip, /Opus 5\.5 {2}\$24\.87（87%）\n {4}输入1\.2k · 输出340k · 缓存写入1小时2\.1M、5分钟0 · 缓存读取41M/);
  assert.match(tip, /Sonnet 5\.5 {2}\$3\.62（13%）/);
  assert.ok(tip.indexOf("Opus 5.5") < tip.indexOf("Sonnet 5.5"), "金额高的在前");
  assert.ok(tip.indexOf("Sonnet 5.5") < tip.indexOf("面板改口径"), "数据在帮助文字之前，原生提示截断时先丢帮助");
  assert.doesNotMatch(valTip(ext.renderTopBar(USAGE, null)), /按模型/, "没有拆分时不多一段");
  const real = { ...USAGE, estimated: false, est_cost_by_model: SPLIT };
  assert.doesNotMatch(valTip(ext.renderTopBar(real, null)), /按模型/, "账单口径不列估算的拆分（加不回账单数）");
});

test("按模型拆：各环境那一行悬停列那台的拆分，本机取此刻 usage，对端取快照，老版本对端不列", () => {
  const peerSplit = { "claude-opus-5-5": { cost_usd: 12.5, pct: 100, i: 1, o: 2, cw5m: 0, cw1h: 3, cr: 4 } };
  const envs = { ...BOTH, cells: [cell({ models: { stale: { cost_usd: 1, pct: 100 } } }),
    { ...BOTH.cells[1], models: peerSplit }] };
  const html: string = ext.renderTopBar({ ...USAGE, est_cost_by_model: SPLIT }, null, null, { envs });
  const self = unesc(rowOf(html, "本机")[1] || ""), peer = unesc(rowOf(html, "01a1a975")[1] || "");
  assert.match(self, /按模型（加起来是\$28\.49）：\n {2}Opus 5\.5 {2}\$24\.87（87%）/, "本机取此刻的 usage，不取快照");
  assert.doesNotMatch(self, /Stale/);
  assert.match(peer, /按模型（加起来是\$12\.50）：\n {2}Opus 5\.5 {2}\$12\.50（100%）/);
  const old = { ...envs, cells: [envs.cells[0], BOTH.cells[1]] };
  assert.doesNotMatch(unesc(rowOf(ext.renderTopBar(USAGE, null, null, { envs: old }), "01a1a975")[1] || ""), /按模型/);
});

test("按模型拆：模型名与英文写法", () => {
  assert.equal(ext.modelName("claude-opus-5-5"), "Opus 5.5");
  assert.equal(ext.modelName("claude-fable-5-2"), "Fable 5.2");
  assert.equal(ext.modelName("claude-opus-5"), "Opus 5");
  assert.equal(ext.modelName("gpt-x"), "gpt-x", "认不出的原样写");
  assert.equal(ext.modelSplitTip(null, "bar.modelHead"), "");
  ctl.config.locale = "en";
  try {
    const tip = valTip(ext.renderTopBar({ ...USAGE, est_cost_by_model: SPLIT }, null));
    assert.match(tip, /This environment by model \(same basis as the reading, adds up to its \$28\.49\):/);
    assert.match(tip, /Opus 5\.5 {2}\$24\.87 \(87%\)\n {4}input 1\.2k · output 340k · cache writes 1h 2\.1M, 5m 0 · cache reads 41M/);
  } finally { ctl.config.locale = "zh"; }
});

// —— 顶栏分池条（0.65.0）——

const GOLDEN = JSON.parse(fs.readFileSync(
  path.join(findExtensionRoot(), "src", "test", "fixtures", "topbar-one-pool.golden.json"), "utf8")) as { one: string; none: string };

test("单池或无分池数据：保留顶栏布局，悬停补充已用、周上限与余额", () => {
  const one = { ...POOLS(0), week: { ...POOLS(0).week, pools: { [US]: POOLS(0).week.pools[US] } } };
  const none = { ...POOLS(0), week: { ...POOLS(0).week, pools: undefined } };
  assert.equal(ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: one }), GOLDEN.one);
  assert.equal(ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: none }), GOLDEN.none);
  assert.doesNotMatch(GOLDEN.one, /pool-bar/);
});

test("两个池：两根条、本机池在前、不出现「4000」；本机池换成EU时顺序跟着换", () => {
  const html: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: POOLS(54.16) });
  assert.equal((html.match(/class="pool-bar"/g) || []).length, 2);
  assert.ok(html.indexOf(">US ") < html.indexOf(">EU "), "本机池在前");
  assert.doesNotMatch(html, /4000/);
  const eu = { ...POOLS(54.16), week: { ...POOLS(54.16).week, pool: EU } };
  const h2: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 1890.25 }, WSL, null, { envs: eu });
  assert.ok(h2.indexOf(">EU ") < h2.indexOf(">US "), "本机池是EU时EU在前");
  assert.match(visible(h2), /EU \$1890\/2k · US \$83\/2k/);
});

test("顶栏分池条：金额取整美元、上限写k，精确值只在悬停里", () => {
  assert.equal(ext.compactBudget(2000), "2k");
  assert.equal(ext.compactBudget(2500), "2.5k");
  assert.equal(ext.compactBudget(1000), "1k");
  assert.equal(ext.compactBudget(500), "500");
  const html: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: POOLS(54.16) });
  const txt = [...html.matchAll(/<span class="bar-val[^"]*">([^<]*)<\/span><\/span>/g)].map((m) => m[1]);
  assert.deepEqual(txt.slice(0, 2), ["US $83/2k", "EU $1890/2k"], "整数美元；顶栏文字里没有小数");
  assert.doesNotMatch(txt.slice(0, 2).join(" "), /\./);
});

test("两个池时顶栏外壳多一个 bars-multi（一行布局里右上角更早让位），一个池时没有", () => {
  const two: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: POOLS(54.16) });
  assert.match(two, /<div class="bars bars-multi">/);
  const one = { ...POOLS(0), week: { ...POOLS(0).week, pools: { [US]: POOLS(0).week.pools[US] } } };
  const h1: string = ext.renderTopBar({ ...USAGE, week_cost_usd: 28.49 }, WSL, null, { envs: one });
  assert.doesNotMatch(h1, /bars-multi/);
});
