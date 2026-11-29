// 本人 Ona PAT（ONA_USER_PAT）到期提醒（0.59.1）：配了 PAT 就在 VS Code
// 状态栏一直显示还剩几天，剩 15 天以内黄底，剩 7 天以内与已过期变红；剩 15 / 7 / 3 / 1 天和过期时各弹一次系统通知（7 天以内是错误级），按钮打开 Ona 的
// Personal access tokens 页。取数在 system_metrics.ona_pat_expiry()。
//
// 守这几件事：① 档位只此一处（patLevel），状态栏文字的形态与出现范围（没配 PAT 不出现，剩多少天都出现）；② 通知：
// 逐个跨门槛、一次跨几个只弹最小的、**过期也弹**（和环境到期不同：PAT 过期后没有横幅）、比已弹过的最小门槛大的
// 不倒回去弹；标记按 exp_at 区分是哪一张 PAT、先落标记再弹、文件名里没有令牌；红档走错误级；③ 按钮只开 https
// 链接，没有链接就不带按钮；④ 命令登记、状态栏接线、pat.* 文案中英两表都有。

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
const EXP = Date.UTC(2026, 10, 9, 2, 26, 35) / 1000;      // 2026-11-09T02:26:35Z
const URL = "https://console.example.com/?user-settings=personal-access-tokens";
const pat = (seconds_left: number, exp_at = EXP, console_url: string | null = URL) =>
  ({ exp_at, seconds_left, console_url });

test("patLevel：没配 PAT null，15 天以外 ok，15 天以内 warn，7 天以内与已过期 danger", () => {
  assert.equal(ext.patLevel(null), null);
  assert.equal(ext.patLevel(undefined), null);
  assert.equal(ext.patLevel(pat(80 * DAY)), "ok");
  assert.equal(ext.patLevel(pat(15 * DAY + 1)), "ok");
  assert.equal(ext.patLevel(pat(15 * DAY)), "warn");
  assert.equal(ext.patLevel(pat(7 * DAY + 1)), "warn");
  assert.equal(ext.patLevel(pat(7 * DAY)), "danger");
  assert.equal(ext.patLevel(pat(3600)), "danger");
  assert.equal(ext.patLevel(pat(-2 * DAY)), "danger");
});

test("patStatusText：没配 PAT 为空；剩多少天都显示；天 / 小时 / 不到1小时 / 已过期", () => {
  assert.equal(ext.patStatusText(null), "");
  assert.equal(ext.patStatusText(undefined), "");
  assert.equal(ext.patStatusText(pat(80.4 * DAY)), "PAT剩80天");
  assert.equal(ext.patStatusText(pat(15 * DAY + 1)), "PAT剩15天");
  assert.equal(ext.patStatusText(pat(14.5 * DAY)), "PAT剩14天");
  assert.equal(ext.patStatusText(pat(6.5 * DAY)), "PAT剩6天");
  assert.equal(ext.patStatusText(pat(5.5 * 3600)), "PAT剩5小时");
  assert.equal(ext.patStatusText(pat(1200)), "PAT剩不到1小时");
  assert.equal(ext.patStatusText(pat(0)), "PAT已过期");
  assert.equal(ext.patStatusText(pat(-2 * DAY)), "PAT已过期");
});

test("pickPatNotice：逐个跨门槛；一次跨几个只弹最小的、其余一起记掉；过期也弹一次", () => {
  assert.deepEqual(ext.pickPatNotice(pat(20 * DAY), []), { fire: null, mark: [] });
  assert.deepEqual(ext.pickPatNotice(pat(14.5 * DAY), []), { fire: 15, mark: [15] });
  assert.deepEqual(ext.pickPatNotice(pat(10 * DAY), [15]), { fire: null, mark: [] });
  assert.deepEqual(ext.pickPatNotice(pat(6.5 * DAY), [15]), { fire: 7, mark: [7] });
  assert.deepEqual(ext.pickPatNotice(pat(6.5 * DAY), [15, 7]), { fire: null, mark: [] });
  assert.deepEqual(ext.pickPatNotice(pat(2.5 * DAY), [15, 7]), { fire: 3, mark: [3] });
  assert.deepEqual(ext.pickPatNotice(pat(0.5 * DAY), []), { fire: 1, mark: [15, 7, 3, 1] });
  assert.deepEqual(ext.pickPatNotice(pat(-DAY), [15, 7, 3, 1]), { fire: 0, mark: [0] });
  assert.deepEqual(ext.pickPatNotice(pat(-DAY), []), { fire: 0, mark: [15, 7, 3, 1, 0] },
    "上线前就已过期：只弹「已过期」那一条");
  assert.deepEqual(ext.pickPatNotice(pat(-DAY), [15, 7, 3, 1, 0]), { fire: null, mark: [] });
  assert.deepEqual(ext.pickPatNotice(null, []), { fire: null, mark: [] });
});

test("pickPatNotice：从只有「剩7天」以内门槛的旧版升上来、已弹过更小门槛的，不倒回去弹新加的「剩15天」", () => {
  assert.deepEqual(ext.pickPatNotice(pat(-DAY), [7, 3, 1, 0]), { fire: null, mark: [] }, "已过期且弹过");
  assert.deepEqual(ext.pickPatNotice(pat(5 * DAY), [7]), { fire: null, mark: [] }, "剩5天、弹过剩7天");
  assert.deepEqual(ext.pickPatNotice(pat(2 * DAY), [7]), { fire: 3, mark: [3] }, "往后的门槛照常");
});

test("maybeWarnPat：先落标记再弹；剩15天黄（警告级）、7天以内红（错误级）；同一门槛只弹一次；换了新 PAT 重新算", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-"));
  const sub = path.join(dir, "flags");      // 目录不存在也要能建
  ctl.reset();
  assert.equal(ext.maybeWarnPat(pat(14.5 * DAY), sub), 15);
  assert.ok(fs.existsSync(path.join(sub, `${EXP}-15d`)));
  assert.equal(ctl.warnings.length, 1);
  assert.equal(ctl.errors.length, 0, "剩15天还是黄档，不走错误级");
  assert.match(ctl.warnings[0].message, /^你的Ona PAT（ONA_USER_PAT）剩14天，11月9日到期/);
  assert.deepEqual(ctl.warnings[0].actions, ["打开PAT页面"]);
  assert.equal(ext.maybeWarnPat(pat(10 * DAY), sub), null, "同一个门槛第二次不弹");
  assert.equal(ext.maybeWarnPat(pat(6.5 * DAY), sub), 7);
  assert.equal(ctl.errors.length, 1, "7天以内变红：错误级");
  assert.match(ctl.errors[0].message, /剩6天，11月9日到期/);
  assert.deepEqual(ctl.errors[0].actions, ["打开PAT页面"]);
  // 过期：弹「已过期」，3/1 也一起落标记
  assert.equal(ext.maybeWarnPat(pat(-DAY), sub), 0);
  for (const d of [3, 1, 0]) assert.ok(fs.existsSync(path.join(sub, `${EXP}-${d}d`)), `${d}d 没落标记`);
  assert.equal(ctl.errors.length, 2);
  assert.match(ctl.errors[1].message, /已于11月9日过期/);
  assert.equal(ext.maybeWarnPat(pat(-2 * DAY), sub), null);
  // 换了一张 90 天后到期的新 PAT：剩 15 天时照常再弹
  const next = EXP + 90 * DAY;
  assert.equal(ext.maybeWarnPat(pat(80 * DAY, next), sub), null);
  assert.equal(ext.maybeWarnPat(pat(14 * DAY, next), sub), 15);
  assert.ok(fs.readdirSync(sub).every((f) => /^\d+-\d+d$/.test(f)), fs.readdirSync(sub).join(","));
  assert.equal(ctl.warnings.length, 2);
  // 没配 PAT、exp_at 不是有限数：不弹、不写文件
  const before = fs.readdirSync(sub).length;
  assert.equal(ext.maybeWarnPat(null, sub), null);
  assert.equal(ext.maybeWarnPat({ exp_at: NaN, seconds_left: -1, console_url: URL }, sub), null);
  assert.equal(fs.readdirSync(sub).length, before);
});

test("没有 https 链接：通知不带按钮；patPageUrl 只认 https", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-nourl-"));
  ctl.reset();
  assert.equal(ext.maybeWarnPat(pat(2 * DAY, EXP, null), dir), 3);
  assert.deepEqual(ctl.errors[0].actions, []);
  assert.equal(ext.patPageUrl(pat(1, EXP, URL)), URL);
  for (const u of [null, "", "http://console.example.com/", "javascript:alert(1)", "https://a b"]) {
    assert.equal(ext.patPageUrl(pat(1, EXP, u)), null, String(u));
  }
  assert.equal(ext.patPageUrl(null), null);
});

test("命令已登记；状态栏接到命令；每拍都调到；pat.* 文案中英两表都有", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"));
  assert.ok(pkg.contributes.commands.some((c: { command: string }) => c.command === "cutletBro.renewPat"));
  for (const nls of ["package.nls.json", "package.nls.zh-cn.json"]) {
    const m = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), nls), "utf8"));
    assert.ok(m["cmd.renewPat"], `${nls} 缺 cmd.renewPat`);
  }
  assert.match(SRC, /patStatus\.command = "cutletBro\.renewPat";/);
  // 15 天以外照常显示、不加底色：ok 档必须清掉底色，不能沿用上一拍的黄 / 红
  assert.match(SRC, /patStatus\.backgroundColor = lv === "ok" \? undefined : new vscode\.ThemeColor\(/);
  assert.match(SRC, /\n  updatePatStatus\(board\.pat_expiry\);\n  maybeWarnPat\(board\.pat_expiry\);\n/);
  for (const k of ["pat.sb", "pat.sbExpired", "pat.sbTip", "pat.notice", "pat.noticeExpired", "pat.renewBtn"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
});
