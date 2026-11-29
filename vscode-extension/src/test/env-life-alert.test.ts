// Ona 环境到期的升级提醒（0.11.24）：右上角的到期日改成「环境」标签 + 定宽小条 + 原来的文字；
// 红档（已用寿命 >80% 或已超期）在顶栏多一条横幅、VS Code 状态栏亮一项；剩 7 / 3 / 1 天各弹一次系统通知。
//
// 守这几件事：① 判档只此一处（lifeLevel），没有 pct_used 又没超期不着色、不出横幅（不拿 30 天去猜）；
// ② 环境条的结构 —— data-act 那个 span 仍是 .life-exp 的第一个直接子元素（CSS 让位规则靠它），小条不带
// .meter 类（会被一行布局与资源行的 .meter 规则压扁），没有 pct 不画条、超期封顶 100%，「到期日？」那一态
// 不加标签不画条；③ 横幅只在红档出现，不收缩的 .bar-val 里只有短读数（长句进可截断的 .bar-dim，否则窄侧栏
// 被撑出横向滚动条）；④ 状态栏文字四种形态；⑤ 通知：逐个跨门槛、一次跨几个只弹最小的、超期不弹、
// 标记文件去重（已存在不弹、先落标记）；⑥ life.* 新文案中英两表都有。

import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["locale"] = "zh";
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

const DAY = 86400;
const LOCKDOWN = Date.UTC(2026, 10, 17, 4) / 1000;    // 2026-11-17T04:00Z
const env = (seconds_left: number, pct: number | null, env_id = "01a14a62-d771-72ef-a396-70c82a8633c6") =>
  ({ env_id, created_at: pct === null ? null : LOCKDOWN - 30 * DAY, lockdown_at: LOCKDOWN, seconds_left, pct_used: pct });
// 取标签之间的文字，不用 replace(/<[^>]*>/g) 剥标签：CodeQL 把那种写法判成不完整的 HTML 清洗（同 where-dot.test.ts）
const visible = (html: string) =>
  [...`>${html}<`.matchAll(/>([^<]*)</g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim();

test("lifeLevel：有 pct 走 tier()，超期恒红，没有 pct 又没超期是 null", () => {
  assert.equal(ext.lifeLevel(env(26 * DAY, 12.4)), "ok");
  assert.equal(ext.lifeLevel(env(10 * DAY, 66)), "warn");
  assert.equal(ext.lifeLevel(env(3 * DAY, 90)), "danger");
  assert.equal(ext.lifeLevel(env(-DAY, 103)), "danger");
  assert.equal(ext.lifeLevel(env(-DAY, null)), "danger", "超期不需要 pct");
  assert.equal(ext.lifeLevel(env(2 * DAY, null)), null, "没有 pct 不拿 30 天去猜");
  assert.equal(ext.lifeLevel({ error: "cli-failed" }), null);
  assert.equal(ext.lifeLevel(null), null);
});

test("环境条：标签 + 定宽小条 + 原来的文字，都在 data-act 那个 span 里", () => {
  const html: string = ext.renderEnvLifetime(env(26 * DAY, 12.4), "UTC");
  assert.match(html, /^<span class="life-ok" data-act="migrateEnv" title="[^"]*"><span class="life-lbl">环境<\/span><span class="life-bar"><span class="meter-fill ok" style="width:12\.4%"><\/span><\/span>/);
  assert.doesNotMatch(html, /class="meter[ "]/, "小条不能带 .meter 类：一行布局与资源行的 .meter 规则会把它压扁");
  assert.match(visible(html), /^环境11月17日到期 · 剩26天$/);
  // 挂进顶栏后仍是 .life-exp 的第一个直接子元素
  const top: string = ext.renderTopBar(null, null, null, { life: html });
  assert.match(top, /<span class="life-exp"><span class="life-ok" data-act="migrateEnv"/);
});

test("环境条：没有 pct 不画条；超期封顶 100%；「到期日？」不加标签不画条", () => {
  assert.doesNotMatch(ext.renderEnvLifetime(env(2 * DAY, null), "UTC"), /life-bar/);
  assert.match(ext.renderEnvLifetime(env(-DAY, 103.3), "UTC"), /class="meter-fill danger" style="width:100%"/);
  const unk: string = ext.renderEnvLifetime({ error: "cli-failed" });
  assert.doesNotMatch(unk, /life-lbl|life-bar/);
  assert.equal(visible(unk), "到期日？");
});

test("红档横幅：只在红档出现；不收缩的读数只有「剩3天」，长句进可截断的小字，按钮开迁移会话", () => {
  for (const e of [env(26 * DAY, 12.4), env(10 * DAY, 66), env(2 * DAY, null), null, { error: "x" }]) {
    assert.equal(ext.renderLifeBanner(e, "UTC"), "", JSON.stringify(e));
  }
  const b: string = ext.renderLifeBanner(env(3.4 * DAY, 88.7), "UTC");
  assert.match(b, /^<div class="bar bar-warn life-alert">/);
  assert.match(b, /<span class="bar-val">剩3天<\/span>/);
  assert.match(b, /<span class="bar-dim" title="[^"]*">Ona环境11月17日到期，到期前迁到新容器<\/span>/);
  assert.match(b, /<button class="wire-fix" data-act="migrateEnv">迁移到新容器<\/button>/);
  const x: string = ext.renderLifeBanner(env(-DAY, 103.3), "UTC");
  assert.match(x, /<span class="bar-val">已超期<\/span>/);
  assert.match(x, />Ona环境已于11月17日到期</);
});

test("红档横幅挂进顶栏：排在读数行之前；绿档没有", () => {
  const usage = { budget_usd: 2000, week_cost_usd: 838, week_pct: 41.9, week_requests: null,
    today_usd: null, estimated: true, est_tokens: 1, week_by_tool: {} };
  const red: string = ext.renderTopBar(usage, null, null, { env: env(3 * DAY, 90) });
  assert.ok(red.indexOf("life-alert") >= 0 && red.indexOf("life-alert") < red.indexOf('class="bars"'));
  assert.doesNotMatch(ext.renderTopBar(usage, null, null, { env: env(26 * DAY, 12.4) }), /life-alert/);
});

test("状态栏文字：非红档为空；天 / 小时 / 不到1小时 / 已超期", () => {
  assert.equal(ext.lifeStatusText(env(10 * DAY, 66)), "");
  assert.equal(ext.lifeStatusText(env(2 * DAY, null)), "");
  assert.equal(ext.lifeStatusText(env(3.4 * DAY, 88.7)), "环境剩3天");
  assert.equal(ext.lifeStatusText(env(5.5 * 3600, 99)), "环境剩5小时");
  assert.equal(ext.lifeStatusText(env(1200, 99.9)), "环境剩不到1小时");
  assert.equal(ext.lifeStatusText(env(-60, 100.1)), "环境已超期");
});

test("pickLifeNotice：逐个跨门槛；一次跨几个只弹最小的、其余一起记掉；超期不弹", () => {
  assert.deepEqual(ext.pickLifeNotice(env(10 * DAY, 66), []), { fire: null, mark: [] });
  assert.deepEqual(ext.pickLifeNotice(env(6.5 * DAY, 78), []), { fire: 7, mark: [7] });
  assert.deepEqual(ext.pickLifeNotice(env(6.5 * DAY, 78), [7]), { fire: null, mark: [] });
  assert.deepEqual(ext.pickLifeNotice(env(2.5 * DAY, 92), [7]), { fire: 3, mark: [3] });
  assert.deepEqual(ext.pickLifeNotice(env(0.5 * DAY, 98), []), { fire: 1, mark: [7, 3, 1] });
  assert.deepEqual(ext.pickLifeNotice(env(0.5 * DAY, 98), [7, 3, 1]), { fire: null, mark: [] });
  assert.deepEqual(ext.pickLifeNotice(env(-DAY, 103), []), { fire: null, mark: [] });
  assert.deepEqual(ext.pickLifeNotice({ error: "x" }, []), { fire: null, mark: [] });
});

test("maybeWarnEnvLife：先落标记再弹；已有标记不弹；跨几个门槛其余也落标记；超期与取不到不写文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-life-"));
  const sub = path.join(dir, "flags");      // 目录不存在也要能建
  ctl.reset();
  assert.equal(ext.maybeWarnEnvLife(env(6.5 * DAY, 78), sub), 7);
  assert.ok(fs.existsSync(path.join(sub, "01a14a62-d771-72ef-a396-70c82a8633c6-7d")));
  assert.equal(ctl.warnings.length, 1);
  assert.match(ctl.warnings[0].message, /Ona环境剩6天，11月17日到期/);
  assert.deepEqual(ctl.warnings[0].actions, ["迁移到新容器"]);
  assert.equal(ext.maybeWarnEnvLife(env(6.4 * DAY, 78.5), sub), null, "同一个门槛第二次不弹");
  assert.equal(ctl.warnings.length, 1);
  // 别的窗口抢先落了标记 → 这边不弹
  fs.writeFileSync(path.join(sub, "01a14a62-d771-72ef-a396-70c82a8633c6-3d"), "");
  assert.equal(ext.maybeWarnEnvLife(env(2.5 * DAY, 92), sub), null);
  // 换一台环境，一次跨过三个门槛：只弹「剩1天」，7 和 3 也落标记
  const other = "01b00000-0000-7000-8000-000000000002";
  assert.equal(ext.maybeWarnEnvLife(env(0.5 * DAY, 98, other), sub), 1);
  for (const d of [7, 3, 1]) assert.ok(fs.existsSync(path.join(sub, `${other}-${d}d`)), `${d}d 没落标记`);
  assert.equal(ctl.warnings.length, 2);
  assert.match(ctl.warnings[1].message, /剩12小时/, "不足一天用小时，不写「剩0天」");
  // 超期、取不到、env_id 不像 ID：都不弹、不写文件
  const third = "01c00000-0000-7000-8000-000000000003";
  assert.equal(ext.maybeWarnEnvLife(env(-DAY, 103, third), sub), null);
  assert.equal(ext.maybeWarnEnvLife({ error: "cli-failed" }, sub), null);
  assert.equal(ext.maybeWarnEnvLife(env(0.5 * DAY, 98, "../evil"), sub), null);
  assert.ok(!fs.readdirSync(sub).some((f) => f.startsWith(third) || f.includes("evil")));
  assert.equal(ctl.warnings.length, 2);
});

test("政策到期早于平台锁定：横幅、状态栏和通知按到期显示，升级一拍最多一条通知", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-life-upgrade-"));
  const legacy = env(2.5 * DAY, 91.7);
  fs.writeFileSync(path.join(dir, `${legacy.env_id}-7d`), "");
  const upgraded = { ...legacy, expires_at: LOCKDOWN - 2 * DAY, seconds_left: 0.5 * DAY, pct_used: 98.2 };
  ctl.reset();
  assert.match(visible(ext.renderLifeBanner(upgraded, "UTC")), /Ona环境11月15日到期/);
  assert.equal(ext.lifeStatusText(upgraded), "环境剩12小时");
  assert.equal(ext.maybeWarnEnvLife(upgraded, dir), 1);
  assert.equal(ext.maybeWarnEnvLife(upgraded, dir), null);
  assert.equal(ctl.warnings.length, 1);
  assert.match(ctl.warnings[0].message, /11月15日到期/);
  for (const d of [7, 3, 1]) assert.ok(fs.existsSync(path.join(dir, `${legacy.env_id}-${d}d`)));
  const expired = { ...upgraded, seconds_left: -DAY, pct_used: 103.6 };
  assert.match(visible(ext.renderEnvLifetime(expired, "UTC")), /环境已于11月15日超期/);
  assert.match(visible(ext.renderLifeBanner(expired, "UTC")), /Ona环境已于11月15日到期/);
  assert.equal(ext.lifeStatusText(expired), "环境已超期");
  assert.equal(ext.maybeWarnEnvLife(expired, dir), null);
  assert.equal(ctl.warnings.length, 1);
});

test("CSS：小条定宽、资源行里不显示；窄宽度藏标签与小条；横幅换错误配色；命令已登记", () => {
  assert.match(SRC, /\n  \.life-bar \{ display: inline-block; width: 40px; height: 8px; flex: none;/);
  assert.match(SRC, /\n  \.bar\.res \.life-lbl, \.bar\.res \.life-bar \{ display: none; \}/);
  assert.match(SRC, /\.life-exp \.life-lbl, \.life-exp \.life-bar \{ display: none; \}/);
  assert.match(SRC, /\n  \.bar-warn\.life-alert \{ color: var\(--vscode-inputValidation-errorForeground/);
  const pkg = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"));
  assert.ok(pkg.contributes.commands.some((c: { command: string }) => c.command === "cutletBro.migrateEnv"));
  assert.match(SRC, /lifeStatus\.command = "cutletBro\.migrateEnv";/);
});

test("life.* 新文案中英两张表都有", () => {
  for (const k of ["life.label", "life.expiredShort", "life.alert", "life.alertExpired", "life.migrateBtn",
                   "life.sb", "life.sbExpired", "life.sbTip", "life.notice"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
});
