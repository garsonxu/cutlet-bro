// harness头像（0.71.0）：找图规则、拒图规则、状态到帧号，以及会话行上出不出头像。
// 测试用图是这里现写的1×1 PNG，不进任何第三方图。
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";
import * as HA from "../harnessAvatar";

const home = makeHome();
const ctl = installVscodeStub();
ctl.config.columns = ["cost"];
ctl.config.locale = "zh";
const ext = loadExtension();
const C = { cost: true, ncols: 3 };
const CX = process.env.CODEX_HOME!;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

function write(p: string, data: string | Buffer): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}
function reset(): void {
  fs.rmSync(CX, { recursive: true, force: true });
  fs.rmSync(path.join(home, "elsewhere"), { recursive: true, force: true });
  delete ctl.config.harnessAvatars;
}
function logs(): { log: (m: string) => void; seen: string[] } {
  const seen: string[] = [];
  return { log: (m) => seen.push(m), seen };
}
const row = (engine: string, extra: Record<string, unknown> = {}) => ({
  session_id: `sid-${engine}`, title: "合成会话", engine, cost_usd: 1, state: "RUN", bucket: "busy", mtime: 100,
  cwd: "/w/demo", project_dir: "", git_branch: "", ...extra,
});

test("夹具把 CODEX_HOME 钉在临时HOME里", () => {
  assert.equal(CX, path.join(home, ".codex"));
  assert.equal(HA.codexHome(), CX);
});

test("config.toml 只认 [tui] 下的 pet", () => {
  assert.equal(HA.tuiPet('[tui]\npet = "codex"\n'), "codex");
  assert.equal(HA.tuiPet("model = 'x'\ntui.pet = 'dewey'"), "dewey");
  assert.equal(HA.tuiPet('# [tui]\n[tui] # 桌宠\n  pet="custom:mine"  # 注释\n'), "custom:mine");
  assert.equal(HA.tuiPet('[other]\npet = "codex"\n'), undefined);
  assert.equal(HA.tuiPet('[tui.sub]\npet = "codex"\n'), undefined);
  assert.equal(HA.tuiPet('[tui]\npet = ""\n'), undefined);
  assert.equal(HA.tuiPet(""), undefined);
});

test("会话状态到桌宠动作", () => {
  const want: Record<string, string> = {
    RUN: "running", PENDING: "waiting", AWAIT_PERM: "waiting", TAKEOVER: "review",
    STALLED: "failed", THINKING_STALL: "failed", INTERRUPTED: "failed", DONE: "idle", UNKNOWN: "idle", WHATEVER: "idle",
  };
  for (const [st, track] of Object.entries(want)) assert.equal(HA.trackFor(st), track, st);
});

test("什么都没装：三个harness都找不到", () => {
  reset();
  for (const e of ["claude-code", "codex", "dsh"]) assert.equal(HA.resolveAvatar(e, { home: CX }), undefined);
  write(path.join(CX, "config.toml"), "[tui]\n");
  assert.equal(HA.resolveAvatar("codex", { home: CX }), undefined);
});

test("内置桌宠读Codex缓存里版本最大的一张；没下载过就不显示", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "codex"\n');
  assert.equal(HA.resolveAvatar("codex", { home: CX }), undefined);
  const dir = path.join(CX, "cache", "tui-pets", "assets");
  write(path.join(dir, "codex-spritesheet-v3.webp"), PNG);
  write(path.join(dir, "codex-spritesheet-v12.webp"), PNG);
  write(path.join(dir, "dewey-spritesheet-v99.webp"), PNG);
  const av = HA.resolveAvatar("codex", { home: CX })!;
  assert.equal(path.basename(av.file), "codex-spritesheet-v12.webp");
  assert.equal(av.name, "Codex");
  assert.deepEqual([av.fw, av.fh, av.cols, av.rows], [192, 208, 8, 9]);
  assert.equal(av.frames.running, 56);
  assert.equal(av.frames.review, 64);
  assert.equal(HA.loadBuiltin("codex", CX, "not-builtin"), undefined);
  assert.equal(HA.loadBuiltin("codex", CX, ""), undefined);
});

test("内置缓存里指出去的软链不认", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "rocky"\n');
  const outside = write(path.join(home, "elsewhere", "x.webp"), PNG);
  const dir = path.join(CX, "cache", "tui-pets", "assets");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(dir, "rocky-spritesheet-v4.webp"));
  const l = logs();
  assert.equal(HA.resolveAvatar("codex", { home: CX, log: l.log }), undefined);
  assert.match(l.seen.join("\n"), /leaves the cache directory/);
});

test("自定义桌宠：frame 与 animations 生效，越界帧回落到第0帧", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "custom:mine"\n');
  const dir = path.join(CX, "pets", "mine");
  write(path.join(dir, "sheet.png"), PNG);
  write(path.join(dir, "pet.json"), JSON.stringify({
    displayName: "小<&\"宠", spritesheetPath: "sheet.png",
    frame: { width: 10, height: 20, columns: 2, rows: 3 }, animations: { running: { frames: [5, 4] }, waiting: { frames: [99] } },
  }));
  const av = HA.resolveAvatar("codex", { home: CX })!;
  assert.equal(av.name, "小<&\"宠");
  assert.deepEqual([av.fw, av.fh, av.cols, av.rows], [10, 20, 2, 3]);
  assert.equal(av.frames.running, 5);
  assert.equal(av.frames.idle, 0);
  assert.equal(av.frames.waiting, 0, "清单里越界的帧号不认，缺省第6行在6帧的图里也越界");
  assert.equal(av.frames.failed, 0);
});

test("pets/ 只认 pet.json，avatars/ 只认 avatar.json；裸id不是内置的当自定义找", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "mine"\n');
  write(path.join(CX, "pets", "mine", "spritesheet.webp"), PNG);
  write(path.join(CX, "pets", "mine", "avatar.json"), "{}");
  assert.equal(HA.resolveAvatar("codex", { home: CX }), undefined);
  write(path.join(CX, "avatars", "mine", "spritesheet.webp"), PNG);
  write(path.join(CX, "avatars", "mine", "avatar.json"), "{}");
  const av = HA.resolveAvatar("codex", { home: CX })!;
  assert.equal(av.dir, path.join(CX, "avatars", "mine"));
  assert.equal(av.name, "mine");
});

test("拒图：越界、绝对路径、软链指出去、非图片后缀、超大、清单不是对象", () => {
  const cases: Array<[string, (dir: string) => void, RegExp]> = [
    ["../", (d) => { write(path.join(d, "..", "up.png"), PNG); write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: "../up.png" })); }, /leaves the pet directory/],
    ["绝对路径", (d) => write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: path.join(d, "s.png") })), /must be relative/],
    ["软链", (d) => {
      const out = write(path.join(home, "elsewhere", "s.png"), PNG);
      fs.mkdirSync(d, { recursive: true }); fs.symlinkSync(out, path.join(d, "s.png"));
      write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: "s.png" }));
    }, /leaves the pet directory/],
    ["gif", (d) => { write(path.join(d, "s.gif"), PNG); write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: "s.gif" })); }, /not \.webp\/\.png/],
    ["超大", (d) => {
      write(path.join(d, "s.png"), PNG); fs.truncateSync(path.join(d, "s.png"), HA.MAX_SHEET_BYTES + 1);
      write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: "s.png" }));
    }, /bytes >/],
    ["目录当图", (d) => { fs.mkdirSync(path.join(d, "s.png"), { recursive: true }); write(path.join(d, "pet.json"), JSON.stringify({ spritesheetPath: "s.png" })); }, /not a regular file/],
    ["数组清单", (d) => write(path.join(d, "pet.json"), "[]"), /not a JSON object/],
    ["坏JSON", (d) => write(path.join(d, "pet.json"), "{"), /pet\.json/],
  ];
  for (const [name, setup, why] of cases) {
    reset();
    write(path.join(CX, "config.toml"), '[tui]\npet = "custom:bad"\n');
    setup(path.join(CX, "pets", "bad"));
    const l = logs();
    assert.equal(HA.resolveAvatar("codex", { home: CX, log: l.log }), undefined, name);
    assert.match(l.seen.join("\n"), why, name);
  }
});

test("设置覆盖优先于Codex配置；写了就只认它，坏了不回落；只认绝对路径与 ~/", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "codex"\n');
  write(path.join(CX, "cache", "tui-pets", "assets", "codex-spritesheet-v4.webp"), PNG);
  const mine = path.join(home, "elsewhere", "pet");
  write(path.join(mine, "spritesheet.webp"), PNG);
  write(path.join(mine, "pet.json"), JSON.stringify({ displayName: "Mine" }));
  assert.equal(HA.resolveAvatar("codex", { home: CX, overrides: { codex: mine } })!.name, "Mine");
  assert.equal(HA.resolveAvatar("claude-code", { home: CX, overrides: { "claude-code": "~/elsewhere/pet" } })!.name, "Mine");
  assert.equal(HA.resolveAvatar("dsh", { home: CX, overrides: { codex: mine } }), undefined);
  assert.equal(HA.resolveAvatar("codex", { home: CX, overrides: { codex: path.join(home, "nope") } }), undefined, "坏了不回落到内置");
  const l = logs();
  assert.equal(HA.resolveAvatar("codex", { home: CX, overrides: { codex: "elsewhere/pet" }, log: l.log }), undefined);
  assert.match(l.seen.join("\n"), /not an absolute or ~\/ path/);
  assert.equal(HA.resolveAvatar("codex", { home: CX, overrides: { codex: 42 } })!.name, "Codex", "非字符串值忽略");
});

test("路径写法的 [tui] pet 不认，记一行日志", () => {
  reset();
  for (const sel of ["~/pets/x", "./x", "../x", "/abs/x", "custom:a/b", "a\\\\b"]) {
    write(path.join(CX, "config.toml"), `[tui]\npet = '${sel}'\n`);
    const l = logs();
    assert.equal(HA.resolveAvatar("codex", { home: CX, log: l.log }), undefined, sel);
    assert.match(l.seen.join("\n"), /path-form/, sel);
  }
});

test("放行目录：Codex三处加设置里的目录，不含 CODEX_HOME 本身，相对路径不放", () => {
  const roots = HA.avatarRoots(CX, { codex: "~/elsewhere/pet", dsh: "rel/x", x: 3 });
  assert.ok(!roots.includes(CX));
  assert.ok(roots.every((r) => r.startsWith(CX + path.sep) || r === path.join(home, "elsewhere", "pet")), roots.join(","));
  assert.ok(roots.includes(path.join(CX, "pets")));
  assert.ok(roots.includes(path.join(CX, "avatars")));
  assert.ok(roots.includes(path.join(CX, "cache", "tui-pets", "assets")));
});

test("头像样式：16px高、按帧比例取宽、定位到该状态那一帧，地址里的引号剔掉", () => {
  const av: HA.Avatar = { engine: "codex", file: "/x", dir: "/", name: "x", fw: 192, fh: 208, cols: 8, rows: 9, frames: { running: 56, idle: 0, failed: 41 } };
  const run = HA.avatarStyle(av, "RUN", "https://a/b'c\\d.webp");
  assert.match(run, /^width:14\.77px;height:16px;/);
  assert.match(run, /url\('https:\/\/a\/bcd\.webp'\)/);
  assert.match(run, /background-size:118\.15px auto;/, "高度跟原图走：v2图集11行、v4图集9行");
  assert.match(run, /background-position:0px -112px$/);
  assert.match(HA.avatarStyle(av, "STALLED", "u"), /background-position:-14\.77px -80px$/);
});

test("会话行：没装地址转换时与旧版逐字相同，装了但没找到形象也相同", () => {
  reset();
  ext.setAvatarUri(undefined);
  const before = ["codex", "dsh", "claude-code"].map((e) => ext.renderRow(row(e), C));
  ext.setAvatarUri((f: string) => `vscode-resource:${f}`, HA.avatarRoots(CX));
  const after = ["codex", "dsh", "claude-code"].map((e) => ext.renderRow(row(e), C));
  assert.deepEqual(after, before);
  assert.ok(before.every((h: string) => !h.includes("engine-av")));
  ext.setAvatarUri(undefined);
});

test("会话行：找到形象时头像在标题之后、引擎签之前；Claude Code行只有头像；远端行不出", () => {
  reset();
  write(path.join(CX, "config.toml"), '[tui]\npet = "codex"\n');
  write(path.join(CX, "cache", "tui-pets", "assets", "codex-spritesheet-v4.webp"), PNG);
  const mine = path.join(home, "elsewhere", "pet");
  write(path.join(mine, "spritesheet.webp"), PNG);
  write(path.join(mine, "pet.json"), JSON.stringify({ displayName: "<b>&\"x" }));
  ctl.config.harnessAvatars = { "claude-code": mine };
  ext.setAvatarUri((f: string) => `vscode-resource:${f}`, HA.avatarRoots(CX, ctl.config.harnessAvatars as Record<string, unknown>));
  const cx = ext.renderRow(row("codex", { state: "TAKEOVER", bucket: "ready" }), C);
  assert.match(cx, /<span class="title-txt">合成会话<\/span><span class="engine-av" role="img" aria-label="Codex · Codex" title="Codex · Codex" style="[^"]*background-position:0px -128px"><\/span><span class="engine-tag"/);
  assert.match(cx, /codex-spritesheet-v4\.webp/);
  const cc = ext.renderRow(row("claude-code"), C);
  assert.match(cc, /aria-label="Claude Code · &lt;b&gt;&amp;&quot;x"/);
  assert.ok(!cc.includes("engine-tag"));
  assert.ok(!ext.renderRow(row("dsh"), C).includes("engine-av"));
  for (const remote of [true, "env-1"]) assert.ok(!ext.renderRow(row("codex", { __remote: remote }), C).includes("engine-av"));
  // 设置改了、看板还没Reload：新目录不在放行里，不出头像
  ext.setAvatarUri((f: string) => `vscode-resource:${f}`, HA.avatarRoots(CX));
  assert.ok(!ext.renderRow(row("claude-code"), C).includes("engine-av"));
  assert.ok(ext.renderRow(row("codex"), C).includes("engine-av"));
  // 地址转换抛错也不炸整行
  ext.setAvatarUri(() => { throw new Error("boom"); }, HA.avatarRoots(CX));
  assert.ok(!ext.renderRow(row("codex"), C).includes("engine-av"));
  ext.setAvatarUri(undefined);
  delete ctl.config.harnessAvatars;
});
