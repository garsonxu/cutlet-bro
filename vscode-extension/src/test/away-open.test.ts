// 点「住在别处」的行怎么开（0.45.0）：经替身调 handleMessage / openClaimed。
//
// 顺序硬约束同其它文件：makeHome() → installVscodeStub() → 再 require 被测模块。
// makeHome 先跑，交接文件就只会落在临时 HOME 下，正在运行的真窗口认领不到。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, mkTranscript, projectDirName } from "./_fixture";
import { folderKey } from "../homeScope";   // 不依赖 vscode、没有随 HOME 求值的常量，静态 import 不受顺序约束

const HOME = makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

const HUB = path.join(HOME, "w", "hub");
const CAMEL = path.join(HOME, "w", "camel");
for (const d of [HUB, path.join(CAMEL, "src")]) fs.mkdirSync(d, { recursive: true });
const SCOPE = { root: HUB, real: HUB, wts: [HUB], folders: [HUB], reals: [HUB] };
const PENDING = path.join(HOME, ".cache", "cutlet-bro", "pending-open");

let n = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `0000000${n}-aaaa-bbbb-cccc-dddddddddddd`, title: `t${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: projectDirName(HUB), cwd: HUB, git_branch: "main", pid: 0, mtime: Date.now() / 1000,
    live: false, group: "", virtual_group: "", ...over,
  };
}
const link = (sid: string) => `vscode://Anthropic.claude-code/open?session=${sid}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setup(rows: any[], scheme = "file"): void {
  ctl.reset();
  ctl.roots = [HUB];
  ctl.scheme = scheme;
  ext.setLastBoard({ usage: null, wsl: null, sessions: rows });
  ext.setHomeScope(SCOPE);
  fs.rmSync(PENDING, { recursive: true, force: true });
}
const openFolderCalls = () => ctl.commands.filter((c) => c.cmd === "vscode.openFolder");

test("here 行仍走深链 openExternal，不开窗口、不写交接文件", async () => {
  const r = sess();
  setup([r]);
  await ext.handleMessage({ link: link(r.session_id) });
  assert.deepEqual(ctl.opened, [link(r.session_id)]);
  assert.equal(openFolderCalls().length, 0);
  assert.ok(!fs.existsSync(PENDING));
});

test("away 行：写交接文件（在临时 HOME 下）、forceNewWindow 开那个文件夹、不调 openExternal", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: path.join(CAMEL, "src") });
  setup([r]);
  await ext.handleMessage({ link: link(r.session_id) });
  assert.deepEqual(ctl.opened, [], "away 行在本窗口开了空 tab");
  const calls = openFolderCalls();
  assert.equal(calls.length, 1);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [uri, opts] = calls[0].args as any[];
  assert.equal(uri.fsPath, CAMEL);
  assert.deepEqual(opts, { forceNewWindow: true });
  const files = fs.readdirSync(PENDING);
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith(folderKey(CAMEL) + "-" + r.session_id));
  const p = JSON.parse(fs.readFileSync(path.join(PENDING, files[0]), "utf8"));
  assert.equal(p.sid, r.session_id);
  assert.equal(p.folder, CAMEL);
  assert.equal(p.project_dir, projectDirName(CAMEL));
  assert.equal(p.from, "stub-window");
  assert.ok(PENDING.startsWith(HOME));
  assert.equal(ctl.infos.length, 1, "本窗口要有一条提示");
});

test("远端窗口：目标 Uri 沿用首个工作区的 scheme 与 authority，只换 path", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: CAMEL });
  setup([r], "vscode-remote");
  await ext.handleMessage({ link: link(r.session_id) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const uri = openFolderCalls()[0].args[0] as any;
  assert.equal(uri.scheme, "vscode-remote");
  assert.equal(uri.authority, "ssh-remote+stub");
  assert.equal(uri.path, CAMEL);
});

test("多根窗口里的第二个文件夹：直接用那个工作区文件夹的 uri", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: "/elsewhere" });
  setup([r]);
  ctl.roots = [HUB, CAMEL];
  ext.setHomeScope({ ...SCOPE, folders: [HUB, CAMEL], reals: [HUB, CAMEL] });
  await ext.handleMessage({ link: link(r.session_id) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((openFolderCalls()[0].args[0] as any).fsPath, CAMEL);
});

test("行上的 cwd 不在那棵树里：点击时读 transcript 头部 cwd 找到文件夹", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: "/elsewhere/now" });
  mkTranscript({ home: HOME, cwd: CAMEL, id: r.session_id });
  setup([r]);
  await ext.handleMessage({ link: link(r.session_id) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal((openFolderCalls()[0].args[0] as any).fsPath, CAMEL);
});

test("找不到文件夹：警告、不开窗口、不开空 tab", async () => {
  const r = sess({ project_dir: "-nowhere-x", cwd: "/nowhere/x" });
  setup([r]);
  await ext.handleMessage({ link: link(r.session_id) });
  assert.equal(openFolderCalls().length, 0);
  assert.deepEqual(ctl.opened, []);
  assert.equal(ctl.warnings.length, 1);
  assert.ok(ctl.warnings[0].actions.length === 1, "要给「复制会话ID」按钮");
});

test("lastBoard 里找不到的行（快速选择里的游离会话）按 here，照旧深链", async () => {
  setup([]);
  await ext.handleMessage({ link: link("99999999-aaaa-bbbb-cccc-dddddddddddd") });
  assert.equal(ctl.opened.length, 1);
  assert.equal(openFolderCalls().length, 0);
});

test("后台无头会话的警示仍在最前：没点「照开」就什么都不做", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: CAMEL, entrypoint: "sdk-cli", state: "RUN", cli_status: "busy" });
  setup([r]);
  await ext.handleMessage({ link: link(r.session_id) });
  assert.equal(ctl.warnings.length, 1);
  assert.equal(openFolderCalls().length, 0);
  assert.ok(!fs.existsSync(PENDING));
});

test("openFolder 抛错：报错，不开空 tab", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: CAMEL });
  setup([r]);
  ctl.rejectCommands = ["vscode.openFolder"];
  try {
    await ext.handleMessage({ link: link(r.session_id) });
  } finally {
    ctl.rejectCommands = [];
  }
  assert.deepEqual(ctl.opened, []);
  assert.equal(ctl.infos.length, 0);
});

test("交接文件写不了：照样开窗口，提示要在那个窗口里再点一次", async () => {
  const r = sess({ project_dir: projectDirName(CAMEL), cwd: CAMEL });
  setup([r]);
  fs.mkdirSync(path.dirname(PENDING), { recursive: true });
  fs.writeFileSync(PENDING, "not a directory");      // 交接目录的位置被一个文件占了
  try {
    await ext.handleMessage({ link: link(r.session_id) });
  } finally {
    fs.rmSync(PENDING, { force: true });
  }
  assert.equal(openFolderCalls().length, 1);
  assert.equal(ctl.infos.length, 1);
  assert.match(ctl.infos[0], /couldn't hand the session over/);
});

// ── 目标窗口认领之后 ──

const claimed = (over: Record<string, unknown> = {}) => ({
  sid: "12345678-aaaa", folder: CAMEL, project_dir: projectDirName(CAMEL), at: Date.now(), from: "win-A", ...over,
});

test("认领后复核过了：调官方 primaryEditor.open，带 sid 与 prompt", async () => {
  ctl.reset();
  await ext.openClaimed(claimed({ prompt: "hi" }), CAMEL, CAMEL);
  const c = ctl.commands.find((x) => x.cmd === "claude-vscode.primaryEditor.open");
  assert.ok(c);
  assert.deepEqual(c!.args, ["12345678-aaaa", "hi"]);
  assert.deepEqual(ctl.opened, []);
});

test("官方命令出错：退回深链", async () => {
  ctl.reset();
  ctl.rejectCommands = ["claude-vscode.primaryEditor.open"];
  try {
    await ext.openClaimed(claimed(), CAMEL, CAMEL);
  } finally {
    ctl.rejectCommands = [];
  }
  assert.deepEqual(ctl.opened, ["vscode://Anthropic.claude-code/open?session=12345678-aaaa"]);
});

test("复核不过：只提示，不调官方命令、不开空 tab", async () => {
  ctl.reset();
  await ext.openClaimed(claimed({ project_dir: "-w-other" }), CAMEL, CAMEL);
  await ext.openClaimed(claimed({ project_dir: projectDirName(CAMEL) + "--claude-worktrees-x" }), CAMEL, CAMEL);
  assert.equal(ctl.commands.length, 0);
  assert.deepEqual(ctl.opened, []);
  assert.equal(ctl.infos.length, 2);
});


test("qualified original CC route survives the actual away writer and formal pending consumer", async () => {
  const ref = { harness: "claude-code", id: "qualified-legacy", env: "fixture-env",
    source: { ref: "fixture:legacy-reader", observed_at: Date.now() / 1000, adapter_version: "1" } };
  const r = sess({ session_id: ref.id, session_ref: ref, project_dir: projectDirName(CAMEL), cwd: CAMEL });
  setup([r, { ...r, __remote: true, session_ref: { ...ref, env: "remote-env" } }]); ext.setSessionActions(undefined);
  await ext.handleMessage({ link: link(ref.id), targetRef: ref });
  const files = fs.readdirSync(PENDING); assert.equal(files.length, 1);
  const pending = JSON.parse(fs.readFileSync(path.join(PENDING, files[0]), "utf8"));
  assert.deepEqual(pending.targetRef, ref);
  const { processPending } = require("../homeScope");
  const count = await processPending(PENDING,
    { firstFolderReal: CAMEL, self: "other-window", now: Date.now(), focused: true },
    (p: any) => ext.preparePendingOpen(p, CAMEL, CAMEL));
  assert.equal(count, 1); assert.ok(ctl.commands.some((c) => c.cmd === "claude-vscode.primaryEditor.open" && c.args[0] === ref.id));
});
