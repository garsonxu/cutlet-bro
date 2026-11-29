// Ona 环境到期日（0.11.16；0.11.18 起挂在顶栏右上角、版本号左边），数据是 `--json-full` 的 `env_lifetime`
// （`system_metrics.ona_env_lifetime()`）。
//
// 守七件事：不在 Ona 里什么都不画（外部账单插件 用户不该看见一块空框）；在 Ona 里却取不到要
// 看得出来、悬停说成因（不能和「不在 Ona」长得一样）；颜色按 pct_used 走看板统一的 tier()、
// 超期恒为 danger、没有 pct_used 不着色；剩余时间按天、不足一天按小时、不到一小时不往上凑成
// 「1小时」、过期换成「已超期」；日期按传进来的时区算、提示里的时刻带时区名；宽度不够时先藏的
// 是日期那半句（.life-date），绿档才会连「剩N天」一起藏、黄红档一直看得见；它真的经 boardData
// 交给 renderTopBar 挂进顶栏，摘要行里不再有它。
//
// 凡是断言日期的用例都显式传时区：不传就跟着跑测试那台机器的时区走，美西时区下 Nov 8 会变成
// Nov 7（独立复核实测 TZ=America/Los_Angeles 时原来的用例 2 条红），CI 跑在 UTC 看不出来。

import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

const DAY = 86400;
const LOCKDOWN = Date.UTC(2026, 10, 8, 3, 54) / 1000;   // 2026-11-08T03:54Z
const EXPIRES = LOCKDOWN - 2 * DAY;
const env = (seconds_left: number, created_at: number | null = LOCKDOWN - 30 * DAY) => ({
  env_id: "01a11ecc-987d-758b-ac7e-812e20bd6ad0", created_at, lockdown_at: LOCKDOWN,
  expires_at: created_at === null ? LOCKDOWN : EXPIRES, seconds_left,
  pct_used: created_at === null ? null : Math.round((1 - seconds_left / (EXPIRES - created_at)) * 1000) / 10,
});
// 外层 span 的 class（着色档位），没有 class 属性时为 ""
const cls = (html: string) => (html.match(/^<span(?: class="([^"]*)")?[^>]* title=/) || [])[1] || "";
// 看得见的文字：去标签、还原转义（「<1h left」在 HTML 里是 &lt;1h left）
const visible = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

test("不在 Ona 里（null / 旧 Python 副本没这块）什么都不画", () => {
  assert.equal(ext.renderEnvLifetime(null), "");
  assert.equal(ext.renderEnvLifetime(undefined), "");
  assert.equal(ext.renderEnvLifetime({ env_id: "x", created_at: null, lockdown_at: null, seconds_left: 5 }), "");
});

test("在 Ona 里却取不到：画一个弱化的「到期日？」，悬停按成因说话", () => {
  const cases: [string, RegExp][] = [
    ["no-cli", /neither the ona nor the gitpod CLI/],
    ["cli-failed", /returned nothing usable/],
    ["no-lockdown", /no lock time \(lockdownAt\)/],
  ];
  for (const [error, why] of cases) {
    const html: string = ext.renderEnvLifetime({ error });
    assert.match(html, /^<span class="life-unknown" title="/, error);
    assert.equal(visible(html), "expiry?", error);
    assert.match(html, why, error);
  }
  // Python 侧将来多一种成因，这边没跟上：照样说得出来，不显示 i18n 的 key 名
  const html: string = ext.renderEnvLifetime({ error: "made-up" });
  assert.match(html, /title="Environment expiry unavailable \(made-up\)\."/);
  assert.doesNotMatch(html, /life\.why/);
});

test("颜色走 tier()：<50% ok / 50–80% warn / >80% danger，超期恒为 danger", () => {
  assert.equal(cls(ext.renderEnvLifetime(env(20 * DAY), "UTC")), "life-ok");       // 用掉29%
  assert.equal(cls(ext.renderEnvLifetime(env(14 * DAY), "UTC")), "life-warn");     // 正好50%
  assert.equal(cls(ext.renderEnvLifetime(env(5.6 * DAY), "UTC")), "life-warn");    // 正好80%：同 tier() 的 >80 才红
  assert.equal(cls(ext.renderEnvLifetime(env(5 * DAY), "UTC")), "life-danger");
  assert.equal(cls(ext.renderEnvLifetime(env(-DAY), "UTC")), "life-danger");
  // 没有 created_at 就没有 pct_used：不着色，也不拿 30 天去猜
  assert.equal(cls(ext.renderEnvLifetime(env(DAY, null), "UTC")), "");
  assert.equal(cls(ext.renderEnvLifetime(env(-DAY, null), "UTC")), "life-danger");
  assert.match(ext.renderEnvLifetime(env(20 * DAY), "UTC"), /, 29% used\./);
});

test("剩一天以上按天，向下取整；日期那半句收在 .life-date 里", () => {
  const html: string = ext.renderEnvLifetime(env(24.33 * DAY), "UTC");
  assert.match(visible(html), /24d left$/);
  assert.match(html, /<span class="life-date">[^<]*Nov 6[^<]*<\/span>/);
  assert.match(html, /title="[^"]*created [^"]*expires at/);
});

test("悬停保留平台锁定时刻；旧Python缺expires_at时日期回退", () => {
  const html: string = ext.renderEnvLifetime(env(10 * DAY), "UTC");
  assert.match(html, /Platform lock time: Nov 8, 2026, 03:54 UTC/);
  const { expires_at, ...legacy } = env(10 * DAY);
  assert.match(visible(ext.renderEnvLifetime(legacy, "UTC")), /Expires Nov 8/);
  assert.match(visible(ext.renderEnvLifetime({ ...legacy, expires_at: null }, "UTC")), /Expires Nov 8/);
});

test("不足一天按小时、向下取整；不到一小时说「不到1小时」，不往上凑成 1 小时", () => {
  assert.match(visible(ext.renderEnvLifetime(env(5 * 3600 + 10), "UTC")), /5h left$/);
  assert.match(visible(ext.renderEnvLifetime(env(3600), "UTC")), /(^|\s)1h left$/);   // 左锚：「<1h left」不许蒙混过关
  assert.match(visible(ext.renderEnvLifetime(env(3599), "UTC")), /<1h left$/);
  assert.match(visible(ext.renderEnvLifetime(env(30), "UTC")), /<1h left$/);
});

test("过了政策到期时刻换成已超期，不再有「剩」", () => {
  const html: string = ext.renderEnvLifetime(env(-3 * DAY), "UTC");
  assert.match(visible(html), /expired Nov 6/);
  assert.doesNotMatch(html, /life-date|left/);
});

test("created_at 缺席时提示里不编创建日，也不编「创建后 N 天」", () => {
  const html: string = ext.renderEnvLifetime(env(10 * DAY, null), "UTC");
  assert.doesNotMatch(html, /created |after creation/);
});

test("提示里的寿命跨度按实际到期时刻计算", () => {
  assert.match(ext.renderEnvLifetime(env(10 * DAY), "UTC"), /\(28 days after creation\)/);
  assert.match(ext.renderEnvLifetime(env(10 * DAY, LOCKDOWN - 28 * DAY), "UTC"), /\(26 days after creation\)/);
});

test("日期按传进来的时区算，提示里的时刻带时区名", () => {
  // EXPIRES是2026-11-06T03:54Z：美西还是11月5日晚上，上海已是11月6日中午
  const la: string = ext.renderEnvLifetime(env(10 * DAY), "America/Los_Angeles");
  assert.match(la, /<span class="life-date">[^<]*Nov 5[^<]*<\/span>/);
  assert.match(la, /expires at Nov 5, 2026, 19:54 PST/);
  const sh: string = ext.renderEnvLifetime(env(10 * DAY), "Asia/Shanghai");
  assert.match(sh, /<span class="life-date">[^<]*Nov 6[^<]*<\/span>/);
  assert.match(sh, /expires at Nov 6, 2026, 11:54 GMT\+8/);
  assert.match(ext.renderEnvLifetime(env(10 * DAY), "UTC"), /expires at Nov 6, 2026, 03:54 UTC/);
});

test("时区名填错不抛，回落宿主时区，提示里照样带时区名", () => {
  const html: string = ext.renderEnvLifetime(env(10 * DAY), "Mars/Olympus_Mons");
  assert.match(visible(html), /10d left$/);
  assert.match(html, /expires at [^"]*\d{2}:\d{2} \S+/);
});

test.skip("点到期日：开新会话、预填迁移命令；取不到的那一态不可点（迁移命令在宿主仓库）", () => {
  assert.match(ext.renderEnvLifetime(env(20 * DAY), "UTC"), /^<span class="life-ok" data-act="migrateEnv" title="[^"]*Click: open a session/);
  assert.match(ext.renderEnvLifetime(env(-DAY), "UTC"), /data-act="migrateEnv"/);
  assert.doesNotMatch(ext.renderEnvLifetime({ error: "cli-failed" }), /data-act/);
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /if \(a === "migrateEnv"\) \{ vscode\.postMessage\(\{ action: "migrateEnv" \}\); return; \}/);
  assert.match(src, /"vscode:\/\/anthropic\.claude-code\/open\?prompt=" \+ encodeURIComponent\(t\("life\.prompt"\)\)/);
  // 预填的是 /ona-migrate：skill 名改了这里要跟
  assert.ok(fs.existsSync(path.join(findExtensionRoot(), "..", "..", "..", ".agents", "skills", "ona-migrate", "SKILL.md")));
});

test("接线：到期日经 boardData 交给 renderTopBar 挂进顶栏，摘要行与 webview 脚本里不再有它", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /topbar: renderTopBar\(board\.usage, board\.wsl, board\.wiring\?\.perm,\s*\{ version: extVersion, life: renderEnvLifetime\(board\.env_lifetime, envTz\(\)\), env: board\.env_lifetime[,\s]/);   // 0.12.0 起后面还跟着 workNoRoot
  assert.doesNotMatch(src, /id="lifeExpiry"/, "摘要行里又挂了一份到期日");
  assert.doesNotMatch(src, /set\("lifeExpiry"/);
  // 让位：日期半句、绿档整格各有一条藏的规则；黄 / 红档没有（owner 选的：快到期时任何宽度都显示）
  assert.match(src, /@media \(max-width: 759px\) \{ \.life-date \{ display: none; \} \}/);
  assert.match(src, /\.bars-meta:has\(> \.life-exp > \.life-ok\) \{ display: none; \}/);
  assert.doesNotMatch(src, /life-(warn|danger)\) \{ display: none/);
});

test("绿档带 life-ok、黄红档不带：CSS 的让位只认这个类名", () => {
  const html = (pct: number) => ext.renderTopBar(null, null, null,
    { life: ext.renderEnvLifetime({ ...env(10 * DAY), pct_used: pct }, "UTC") });
  assert.match(html(30), /<span class="life-exp"><span class="life-ok"/);
  assert.match(html(60), /<span class="life-exp"><span class="life-warn"/);
  assert.match(html(90), /<span class="life-exp"><span class="life-danger"/);
});
