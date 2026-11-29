// homeScope.ts：项目目录匹配、三类判据、找文件夹、scope、跨窗口交接文件。
//
// 本文件不装 vscode 替身：homeScope 不依赖 vscode，fs 与 git 都经参数注入。
// 交接文件的用例照样先 makeHome()，临时目录都落在临时 HOME 下，正在运行的窗口认领不到。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "fs";
import * as path from "path";

import { makeHome } from "./_fixture";
import {
  HomeScope, PENDING_TTL_MS, PendingFs, PendingOpen, ProjectFs, claimPending, computeScope, findFolder, folderKey, homeClass,
  parseWorktrees, pendingDir, processPending, rawSlug, slugMatches, sweepPending, verifyClaim, writePending,
} from "../homeScope";

const HOME = makeHome();

// ── 目录匹配：期望值按逐字符替换、200字符边界与cwd核验规则写出 ──

test("短路径逐字符替换非ASCII字母数字，保留连续分隔符、数字与大小写", () => {
  const cases: Array<[string, string]> = [
    ["/home/user/project", "-home-user-project"],
    ["/home/user/my_project.v2", "-home-user-my-project-v2"],
    ["/home/user/with space/a@b+c", "-home-user-with-space-a-b-c"],
    ["/home/user/项目/演示", "-home-user------"],
    ["C:\\Users\\user\\repo", "C--Users-user-repo"],
    ["/home/user/Repo123/_-..", "-home-user-Repo123-----"],
  ];
  let reads = 0;
  const files: ProjectFs = { ...fs, readdirSync: () => { reads++; return []; } };
  for (const [cwd, expected] of cases) {
    assert.equal(rawSlug(cwd), expected, cwd);
    assert.equal(slugMatches(expected, cwd, files), true, cwd);
    assert.equal(slugMatches(expected + "-extra", cwd, files), false, cwd);
  }
  assert.equal(reads, 0, "短路径只比较目录名");
});

// 前200字符为11字符的`-home-user-`加189个a；第201字符以后不能用于推断后缀。
const LONG_CWD = "/home/user/" + "a".repeat(190) + "/repo";
const LONG_PREFIX = "-home-user-" + "a".repeat(189) + "-";

function transcript(projectDir: string, text: string, name = "session.jsonl", home = path.join(HOME, ".claude")): string {
  const dir = path.join(home, "projects", projectDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

/** 用真实文件系统量测同步分类的读取量，不替换被测匹配逻辑。 */
function projectIo<T>(run: () => T): { value: T; lists: number; opens: number; reads: number; bytes: number; stats: number } {
  const io = require("fs") as typeof fs;
  const names = ["readdirSync", "openSync", "readSync", "statSync"] as const;
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(io, name)!);
  const counts = { lists: 0, opens: 0, reads: 0, bytes: 0, stats: 0 };
  for (const [index, name] of names.entries()) {
    Object.defineProperty(io, name, { ...originals[index], value: (...args: unknown[]) => {
      const result = Reflect.apply(originals[index].value, io, args);
      if (name === "readdirSync") counts.lists++;
      if (name === "openSync") counts.opens++;
      if (name === "statSync") counts.stats++;
      if (name === "readSync") { counts.reads++; counts.bytes += result as number; }
      return result;
    } });
  }
  try { return { value: run(), ...counts }; }
  finally { names.forEach((name, index) => Object.defineProperty(io, name, originals[index])); }
}

test("缓存回归：同一项目的重复分类不重复枚举或打开会话", () => {
  const pd = LONG_PREFIX + "repeat-classification";
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  const scope: HomeScope = { root: LONG_CWD, real: LONG_CWD, folders: [LONG_CWD], wts: [] };
  const measured = projectIo(() => {
    for (let i = 0; i < 20; i++) assert.equal(homeClass({ project_dir: pd }, scope), "here");
  });
  assert.equal(measured.lists, 1);
  assert.equal(measured.opens, 1);
  assert.equal(measured.reads, 2, "只读短记录及其EOF一次");
  assert.equal(measured.stats, 2, "同次同步分类只核一次目录与文件元数据");
});

test("缓存回归：无cwd大文件在多行与多个同前缀工作树分类中只读一次且最多128KiB", async () => {
  const pd = LONG_PREFIX + "bounded-negative";
  transcript(pd, "x".repeat(512 * 1024) + "\n");
  const scope: HomeScope = { root: LONG_CWD, real: LONG_CWD + "-real", folders: [LONG_CWD],
    wts: [LONG_CWD + "-tree-a", LONG_CWD + "-tree-b"] };
  const measured = projectIo(() => {
    for (let i = 0; i < 20; i++) assert.equal(homeClass({ project_dir: pd }, scope), "away");
  });
  assert.equal(measured.lists, 1);
  assert.equal(measured.opens, 1);
  assert.equal(measured.bytes, 128 * 1024);
  assert.equal(measured.stats, 8, "四个不同路径各核一次，后续行复用查询结果");
  await Promise.resolve();
  const refreshed = projectIo(() => homeClass({ project_dir: pd }, scope));
  assert.equal(refreshed.value, "away");
  assert.equal(refreshed.lists, 0);
  assert.equal(refreshed.opens, 0);
  assert.equal(refreshed.bytes, 0, "下一次刷新复用未变化的大文件负结果");
  assert.equal(refreshed.stats, 8, "下次刷新仍核验元数据");
});

test("缓存回归：读取上限之后的cwd或被截断的记录不能命中，但继续检查其他会话", async () => {
  const pd = LONG_PREFIX + "read-limit";
  transcript(pd, " ".repeat(200_000) + JSON.stringify({ cwd: LONG_CWD }), "a-too-large.jsonl");
  const first = projectIo(() => slugMatches(pd, LONG_CWD));
  assert.equal(first.value, false);
  assert.equal(first.bytes, 128 * 1024);
  await Promise.resolve();
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }), "b-valid.jsonl");
  assert.equal(slugMatches(pd, LONG_CWD), true);
});

test("缓存回归：下一次刷新复用未变文件，等长改写且mtime不变和原子替换都使旧cwd失效", async () => {
  const pd = LONG_PREFIX + "file-invalidation", other = LONG_CWD.replace(/repo$/, "else");
  const file = transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  assert.equal(slugMatches(pd, LONG_CWD), true);
  await Promise.resolve();
  const unchanged = projectIo(() => slugMatches(pd, LONG_CWD));
  assert.equal(unchanged.value, true);
  assert.equal(unchanged.lists, 0);
  assert.equal(unchanged.opens, 0);
  const stat = fs.statSync(file);
  await Promise.resolve();
  fs.writeFileSync(file, JSON.stringify({ cwd: other }));
  fs.utimesSync(file, stat.atime, stat.mtime);
  assert.equal(slugMatches(pd, LONG_CWD), false);
  assert.equal(slugMatches(pd, other), true);
  await Promise.resolve();
  const replacement = transcript(pd, JSON.stringify({ cwd: LONG_CWD }), "replacement.tmp");
  fs.renameSync(replacement, file);
  assert.equal(slugMatches(pd, other), false);
  assert.equal(slugMatches(pd, LONG_CWD), true);
});

test("缓存回归：负结果随文件追加、新增与删除失效", async () => {
  const pd = LONG_PREFIX + "directory-invalidation";
  const file = transcript(pd, "{broken}\n");
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  fs.appendFileSync(file, JSON.stringify({ cwd: LONG_CWD }) + "\n");
  assert.equal(slugMatches(pd, LONG_CWD), true);
  await Promise.resolve();
  fs.unlinkSync(file);
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  const added = transcript(pd, JSON.stringify({ cwd: LONG_CWD }), "new-session.jsonl");
  assert.equal(slugMatches(pd, LONG_CWD), true);
  await Promise.resolve();
  fs.unlinkSync(added);
  assert.equal(slugMatches(pd, LONG_CWD), false);
});

test("缓存回归：128KiB恰EOF的完整记录可命中，预算截断的JSON前缀不能命中", () => {
  const record = JSON.stringify({ cwd: LONG_CWD });
  const text = " ".repeat(128 * 1024 - Buffer.byteLength(record)) + record;
  const complete = LONG_PREFIX + "exact-eof", truncated = LONG_PREFIX + "cut-json";
  transcript(complete, text);
  transcript(truncated, text + "invalid-tail");
  const yes = projectIo(() => slugMatches(complete, LONG_CWD));
  const no = projectIo(() => slugMatches(truncated, LONG_CWD));
  assert.equal(yes.value, true);
  assert.equal(no.value, false);
  assert.equal(yes.bytes, 128 * 1024);
  assert.equal(no.bytes, 128 * 1024);
});

test("缓存回归：后端隔离，读取异常在下一次刷新恢复，负缓存不永久屏蔽会话", async () => {
  const pd = LONG_PREFIX + "io-recovery";
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  let fail = true;
  const files: ProjectFs = { ...fs, readSync: (fd, buffer, offset, length, position) => {
    if (fail) throw new Error("fixture:temporary-read-failure");
    return fs.readSync(fd, buffer, offset, length, position);
  } };
  assert.equal(slugMatches(pd, LONG_CWD, files), false);
  assert.equal(slugMatches(pd, LONG_CWD), true, "另一个后端不复用失败结果");
  await Promise.resolve();
  fail = false;
  assert.equal(slugMatches(pd, LONG_CWD, files), true);
});

test("缓存回归：超大候选列表和文件缓存淘汰后仍能命中，不截断后部会话", async () => {
  const pd = LONG_PREFIX + "many-sessions";
  for (let i = 0; i < 513; i++) {
    transcript(pd, JSON.stringify({ cwd: i === 512 ? LONG_CWD : LONG_CWD + "-" + i }), `${String(i).padStart(3, "0")}.jsonl`);
  }
  assert.equal(slugMatches(pd, LONG_CWD), true);
  await Promise.resolve();
  const first = projectIo(() => slugMatches(pd, LONG_CWD + "-0"));
  assert.equal(first.value, true, "文件缓存淘汰不影响命中");
  assert.equal(first.lists, 1, "超过256份候选的目录不持久缓存列表");
  assert.equal(slugMatches(pd, LONG_CWD), true);
});

test("缓存回归：目录和同步查询缓存淘汰后仍可重新匹配", async () => {
  const first = LONG_PREFIX + "cache-directory-0";
  for (let i = 0; i < 129; i++) {
    const pd = LONG_PREFIX + "cache-directory-" + i;
    transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
    assert.equal(slugMatches(pd, LONG_CWD), true);
  }
  await Promise.resolve();
  const evicted = projectIo(() => slugMatches(first, LONG_CWD));
  assert.equal(evicted.value, true);
  assert.equal(evicted.lists, 1, "超过128份目录后旧列表可重新枚举");
  for (let i = 0; i < 513; i++) assert.equal(slugMatches(first, LONG_CWD + "-" + i), false);
  assert.equal(slugMatches(first, LONG_CWD), true, "查询结果淘汰不产生错误负结果");
});

test("199和200字符精确匹配；201字符必须有后缀并核对cwd", () => {
  for (const length of [199, 200]) {
    const cwd = "/" + "a".repeat(length - 1), expected = "-" + "a".repeat(length - 1);
    assert.equal(slugMatches(expected, cwd), true);
    assert.equal(slugMatches(expected + "-suffix", cwd), false);
  }
  const cwd = "/" + "a".repeat(200), prefix = "-" + "a".repeat(199) + "-";
  transcript(prefix + "boundary", JSON.stringify({ cwd }));
  assert.equal(slugMatches(prefix + "boundary", cwd), true);
  assert.equal(slugMatches(prefix, cwd), false, "空后缀不构成候选目录");
  assert.equal(slugMatches("-" + "a".repeat(200), cwd), false, "不能按未截断的目录名比较");
});

test("长路径接受任意非空后缀，但前缀相同而cwd不同不能命中", () => {
  const pd = LONG_PREFIX + "opaque-A", other = LONG_CWD + "-other";
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  transcript(LONG_PREFIX + "suffix-not-derived", JSON.stringify({ cwd: LONG_CWD }));
  assert.equal(slugMatches(pd, LONG_CWD), true);
  assert.equal(slugMatches(LONG_PREFIX + "suffix-not-derived", LONG_CWD), true);
  assert.equal(slugMatches(pd, other), false, "前200字符相同仍需核对完整cwd");
});

test("长路径前缀不符、空后缀或目录名含分隔符时不读文件", () => {
  let reads = 0;
  const files: ProjectFs = { ...fs, readdirSync: () => { reads++; return []; } };
  for (const pd of ["other-" + LONG_PREFIX, LONG_PREFIX, LONG_PREFIX + "x/../y", LONG_PREFIX + "x\\y"]) {
    assert.equal(slugMatches(pd, LONG_CWD, files), false);
  }
  assert.equal(reads, 0);
});

test("长路径跳过坏记录、非会话文件与目录，继续找任一会话的有效cwd", async () => {
  const pd = LONG_PREFIX + "mixed";
  transcript(pd, "{broken}\nnull\n" + JSON.stringify({ cwd: 1 }), "a-invalid.jsonl");
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }), "ignored.txt");
  fs.mkdirSync(path.join(HOME, ".claude", "projects", pd, "directory.jsonl"));
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  transcript(pd, JSON.stringify({ cwd: LONG_CWD + "-other" }), "b-other.jsonl");
  transcript(pd, "{broken}\n" + JSON.stringify({ type: "summary" }) + "\n" + JSON.stringify({ cwd: LONG_CWD }), "c-match.jsonl");
  assert.equal(slugMatches(pd, LONG_CWD), true);
});

test("长路径缺目录、空目录、空记录、缺cwd或读取失败均不命中，并关闭已打开文件", async () => {
  const pd = LONG_PREFIX + "unreadable";
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  const dir = path.join(HOME, ".claude", "projects", pd);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  transcript(pd, "");
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  transcript(pd, JSON.stringify({ type: "summary" }));
  assert.equal(slugMatches(pd, LONG_CWD), false);
  await Promise.resolve();
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  let closed = 0;
  const broken: ProjectFs = { ...fs,
    readSync: () => { throw new Error("fixture:unreadable"); },
    closeSync: (fd) => { closed++; fs.closeSync(fd); },
  };
  assert.equal(slugMatches(pd, LONG_CWD, broken), false);
  assert.equal(closed, 1);
});

test("长记录分块读取跨块UTF-8，跳过无cwd头部并接受没有末尾换行的记录", () => {
  const cwd = LONG_CWD + "/项目", pd = LONG_PREFIX + "utf8";
  const head = JSON.stringify({ type: "summary", text: "s".repeat(70_000) }) + "\n";
  const record = JSON.stringify({ cwd });
  const beforeChinese = Buffer.byteLength(head + record.slice(0, record.indexOf("项目")));
  const padding = " ".repeat((16 * 1024 - 1 - beforeChinese % (16 * 1024) + 16 * 1024) % (16 * 1024));
  transcript(pd, head + padding + record);
  assert.equal(slugMatches(pd, cwd), true);
});

test("找到cwd后停止读取并关闭文件", () => {
  const pd = LONG_PREFIX + "early-stop";
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }) + "\n" + "x".repeat(100_000));
  let reads = 0, closed = 0;
  const files: ProjectFs = { ...fs,
    readSync: (fd, buffer, offset, length, position) => { reads++; return fs.readSync(fd, buffer, offset, length, position); },
    closeSync: (fd) => { closed++; fs.closeSync(fd); },
  };
  assert.equal(slugMatches(pd, LONG_CWD, files), true);
  assert.equal(reads, 1);
  assert.equal(closed, 1);
});

test("每次按CLAUDE_CONFIG_DIR或当前HOME定位项目记录", async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR, pd = LONG_PREFIX + "config-location";
  const custom = path.join(HOME, "custom-config");
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }), "session.jsonl", custom);
  try {
    process.env.CLAUDE_CONFIG_DIR = custom;
    assert.equal(slugMatches(pd, LONG_CWD), true);
    delete process.env.CLAUDE_CONFIG_DIR;
    assert.equal(slugMatches(pd, LONG_CWD), false);
    await Promise.resolve();
    transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
    assert.equal(slugMatches(pd, LONG_CWD), true);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test("Windows的目录名与cwd比较不分大小写，POSIX区分；只模拟比较规则", () => {
  const script = `
    Object.defineProperty(process, "platform", { value: process.argv[2] });
    const assert = require("node:assert/strict");
    const { slugMatches } = require(process.argv[1]);
    const insensitive = process.platform === "win32";
    assert.equal(slugMatches("-HOME-USER-REPO", "/home/user/repo"), insensitive);
    const cwd = "/home/user/" + "a".repeat(190) + "/repo";
    const content = Buffer.from(JSON.stringify({ cwd: cwd.toUpperCase() }));
    let sent = false;
    const files = {
      statSync: () => ({ size: content.length, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1,
        isDirectory: () => true, isFile: () => true }),
      readdirSync: () => [{ name: "session.jsonl", isFile: () => true }], openSync: () => 1,
      readSync: (_fd, buffer) => { if (sent) return 0; sent = true; return content.copy(buffer); }, closeSync: () => {},
    };
    assert.equal(slugMatches("-HOME-USER-" + "A".repeat(189) + "-suffix", cwd, files), insensitive);
    sent = false;
    assert.equal(slugMatches("-home-user-" + "a".repeat(189) + "-suffix", cwd, files), insensitive);
  `;
  for (const platform of ["win32", "linux"]) {
    const result = spawnSync(process.execPath, ["-e", script, require.resolve("../homeScope"), platform], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
});

test("长路径真实会话cwd约束homeClass、findFolder与目标窗口复核，不信同前缀路径或行上的cwd", () => {
  const pd = LONG_PREFIX + "callers", other = LONG_CWD + "-other";
  transcript(pd, JSON.stringify({ cwd: LONG_CWD }));
  const scopeFor = (root: string): HomeScope => ({ root, real: root, wts: [], folders: [root] });
  assert.equal(homeClass({ project_dir: pd, cwd: other }, scopeFor(LONG_CWD)), "here");
  assert.equal(homeClass({ project_dir: pd, cwd: other }, scopeFor(other)), "away");
  assert.equal(homeClass({ project_dir: pd }, { ...scopeFor("/home/user/project"), wts: [other] }), "away");
  assert.equal(homeClass({ project_dir: pd }, { ...scopeFor("/home/user/project"), wts: [LONG_CWD] }), "here");
  assert.deepEqual(findFolder(pd, { folders: [other, LONG_CWD], exists: () => true }), { folder: LONG_CWD, wsIndex: 1 });
  assert.equal(findFolder(pd, { folders: [other], cwd: other, exists: () => true }), null);
  assert.deepEqual(findFolder(pd, { folders: [], cwd: LONG_CWD, exists: () => true }), { folder: LONG_CWD });
  const pending = pend({ project_dir: pd, folder: other });
  assert.equal(verifyClaim(pending, LONG_CWD, LONG_CWD), "ok");
  assert.equal(verifyClaim(pending, other, other), "mismatch");
});

// ── homeClass：十种情况 ──

const ROOT = "/home/user/project";
const scope = (over: Partial<HomeScope> = {}): HomeScope => ({
  root: ROOT, real: "/data/project", wts: [ROOT, `${ROOT}/.claude/worktrees/live`, "/home/user/worktree"],
  folders: [ROOT], ...over,
});
const row = (cwd: string, over: Record<string, unknown> = {}) => ({ project_dir: rawSlug(cwd), cwd, ...over });

test("homeClass：首个文件夹、它的 realpath、不在 .claude/worktrees 下的活 worktree 都是 here", () => {
  assert.equal(homeClass(row(ROOT), scope()), "here");
  assert.equal(homeClass(row("/data/project"), scope()), "here");
  assert.equal(homeClass(row("/home/user/worktree"), scope()), "here");
});

test("homeClass：本仓库 .claude/worktrees 下的是 graft，树还活着也算（同 0.44）；首个文件夹 realpath 下的也算", () => {
  assert.equal(homeClass(row(`${ROOT}/.claude/worktrees/live`), scope()), "graft");
  assert.equal(homeClass(row(`${ROOT}/.claude/worktrees/gone`), scope()), "graft");
  assert.equal(homeClass(row("/data/project/.claude/worktrees/gone"), scope()), "graft");
});

test("homeClass：别的仓库的 worktree、兄弟仓库、首个文件夹的子目录都是 away", () => {
  assert.equal(homeClass(row("/home/user/other/.claude/worktrees/x"), scope()), "away");
  assert.equal(homeClass(row("/home/user/other"), scope()), "away");
  assert.equal(homeClass(row(`${ROOT}/demos`), scope()), "away", "面板不认子目录，点开同样是空的");
});

test("homeClass：判不了的一律 null —— 没有 scope、远端行、没有 project_dir", () => {
  assert.equal(homeClass(row("/home/user/other"), null), null);
  assert.equal(homeClass(row("/home/user/other", { __remote: true }), scope()), null);
  assert.equal(homeClass({ cwd: "/home/user/other" }, scope()), null);
});

test("homeClass：wts 为 null（git 不知道）时本仓库的 worktree 一律 graft，别的照判；为 [] 时只认首个文件夹", () => {
  assert.equal(homeClass(row(`${ROOT}/.claude/worktrees/live`), scope({ wts: null })), "graft");
  assert.equal(homeClass(row("/home/user/other"), scope({ wts: null })), "away");
  assert.equal(homeClass(row(ROOT), scope({ wts: [] })), "here");
  assert.equal(homeClass(row("/home/user/worktree"), scope({ wts: [] })), "away");
});

test("homeClass：只看 project_dir —— worktree 那份赢了去重、主区有更旧的副本，仍判 graft 不判 here", () => {
  const r = row(`${ROOT}/.claude/worktrees/gone`, { alt_project_dirs: [rawSlug(ROOT)] });
  assert.equal(homeClass(r, scope()), "graft");
});

// ── findFolder ──

function tmpTree(): string {
  const base = fs.mkdtempSync(path.join(HOME, "tree-"));
  for (const d of ["repo/src", "repo2", "sub dir/x"]) fs.mkdirSync(path.join(base, d), { recursive: true });
  return base;
}
const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

test("findFolder 第1步：本窗口的工作区文件夹（多根里的第二个），带上它的下标；realpath 也认", () => {
  const b = tmpTree();
  const repo = path.join(b, "repo");
  const hit = findFolder(rawSlug(repo), { folders: ["/home/user/project", repo], exists: isDir });
  assert.deepEqual(hit, { folder: repo, wsIndex: 1 });
  const viaReal = findFolder(rawSlug(repo), { folders: ["/home/user/project", "/link/repo"], reals: ["/home/user/project", repo], exists: isDir });
  assert.equal(viaReal?.wsIndex, 1);
  assert.equal(viaReal?.folder, "/link/repo", "开窗口用工作区里那个路径");
});

test("findFolder 第2步：行上的 cwd 逐级往上，取项目目录名对得上且存在的那一层", () => {
  const b = tmpTree();
  const repo = path.join(b, "repo");
  const hit = findFolder(rawSlug(repo), { folders: ["/home/user/project"], cwd: path.join(repo, "src"), exists: isDir });
  assert.deepEqual(hit, { folder: repo });
  const spaced = path.join(b, "sub dir");
  assert.equal(findFolder(rawSlug(spaced), { folders: [], cwd: path.join(spaced, "x"), exists: isDir })?.folder, spaced);
});

test("findFolder 第3步：行上的 cwd 不在那棵树里时，点击才读头部 cwd；渲染时（不给 headCwd）找不到", () => {
  const b = tmpTree();
  const repo2 = path.join(b, "repo2");
  const pd = rawSlug(repo2);
  assert.equal(findFolder(pd, { folders: [], cwd: "/elsewhere/now", exists: isDir }), null);
  let reads = 0;
  const hit = findFolder(pd, { folders: [], cwd: "/elsewhere/now", headCwd: () => { reads++; return repo2; }, exists: isDir });
  assert.deepEqual(hit, { folder: repo2 });
  assert.equal(reads, 1);
  // 第2步已经找到就不读文件
  findFolder(pd, { folders: [], cwd: repo2, headCwd: () => { reads++; return undefined; }, exists: isDir });
  assert.equal(reads, 1, "第2步找到了还去读头部 cwd");
});

// ── scope ──

test("parseWorktrees：空列表与只有空行时没有工作树", () => {
  assert.deepEqual(parseWorktrees(""), []);
  assert.deepEqual(parseWorktrees("\n\n"), []);
});

test("parseWorktrees：按空行分段，保留路径内和末尾的空格，忽略其他属性", () => {
  const porcelain = [
    "worktree /home/user/project", "bare", "", "",
    "worktree /home/user/work tree ", "HEAD abc123", "branch refs/heads/main", "locked a reason", "",
    "worktree C:\\Users\\user\\work tree", "HEAD def456", "detached", "prunable a reason",
  ].join("\n");
  const expected = ["/home/user/project", "/home/user/work tree ", "C:\\Users\\user\\work tree"];
  assert.deepEqual(parseWorktrees(porcelain), expected);
  assert.deepEqual(parseWorktrees(porcelain.replace(/\n/g, "\r\n") + "\r\n\r\n"), expected);
});

test("parseWorktrees：只接受段首worktree属性，不从其他记录中途提取路径", () => {
  assert.deepEqual(parseWorktrees("HEAD abc123\nworktree /home/user/ignored\n\nworktree /home/user/project\n"), ["/home/user/project"]);
  assert.deepEqual(parseWorktrees("worktree \n\n"), []);
});

test("computeScope：git 成功取活 worktree；不是仓库记 []；git 缺失或超时记 null；没有文件夹返回 null", async () => {
  const porcelain = "worktree /home/user/project\nHEAD abc\nbranch refs/heads/main\n\nworktree /home/user/project/.claude/worktrees/a\nHEAD def\ndetached\n";
  assert.deepEqual(parseWorktrees(porcelain), ["/home/user/project", "/home/user/project/.claude/worktrees/a"]);
  const rp = (p: string) => p.replace("/link", "/home/user");
  const ok = await computeScope(["/link/project", "/link/repo"], rp, async () => ({ stdout: porcelain }));
  assert.deepEqual(ok, { root: "/link/project", real: "/home/user/project", wts: ["/home/user/project", "/home/user/project/.claude/worktrees/a"],
    folders: ["/link/project", "/link/repo"], reals: ["/home/user/project", "/home/user/repo"] });
  assert.deepEqual((await computeScope(["/a"], (p) => p, async () => ({ notRepo: true })))?.wts, []);
  assert.deepEqual((await computeScope(["/a"], (p) => p, async () => ({ stdout: "" })))?.wts, []);
  assert.equal((await computeScope(["/a"], (p) => p, async () => ({})))?.wts, null);
  assert.equal((await computeScope(["/a"], (p) => p, async () => { throw new Error("ENOENT"); }))?.wts, null);
  const badReal = await computeScope(["/a"], () => { throw new Error("x"); }, async () => ({ notRepo: true }));
  assert.equal(badReal?.real, "/a", "realpath 失败就用原路径");
  assert.equal(await computeScope([], (p) => p, async () => ({ stdout: "" })), null);
});

// ── 交接文件 ──

function pend(over: Partial<PendingOpen> = {}): PendingOpen {
  return { sid: "11111111-aaaa", folder: "/home/user/repo", project_dir: "-home-user-repo", at: Date.now(), from: "win-A", ...over };
}
function freshDir(): string {
  return fs.mkdtempSync(path.join(HOME, "pending-"));
}

test("pendingDir 每次调用按当前 HOME 现算 —— 测试写不进真实 HOME", () => {
  assert.ok(pendingDir().startsWith(HOME), pendingDir());
  assert.equal(pendingDir(), path.join(HOME, ".cache", "cutlet-bro", "pending-open"));
});

test("写入后被首个文件夹对得上的聚焦窗口认领，认领完文件就没了", () => {
  const dir = freshDir();
  const f = writePending(dir, pend());
  assert.ok(path.basename(f).startsWith(folderKey("/home/user/repo") + "-11111111-aaaa"));
  assert.equal(claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: false }).length, 0,
    "没聚焦就认领了：后台窗口会抢走前台窗口的交接");
  const got = claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true });
  assert.deepEqual(got.map((p) => p.sid), ["11111111-aaaa"]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("别的文件夹的不认；自己写的不认（多根窗口写给自己第二个文件夹的也不会被自己认走）", () => {
  const dir = freshDir();
  writePending(dir, pend({ folder: "/home/user/repo", from: "win-A" }));
  // 窗口A是多根[project, repo]：首个文件夹是project，按首个文件夹匹配就认不到写给repo的
  assert.equal(claimPending(dir, { firstFolderReal: "/home/user/project", self: "win-A", now: Date.now(), focused: true }).length, 0);
  // 即使首个文件夹对得上，from 是自己也不认、也不删
  assert.equal(claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-A", now: Date.now(), focused: true }).length, 0);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal(claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true }).length, 1);
});

test("两个窗口同时认领同一份：rename 只有一个成功", () => {
  const dir = freshDir();
  writePending(dir, pend());
  // 第二个认领者看到同一个文件名，但 rename 时文件已被第一个拿走
  const names = fs.readdirSync(dir);
  const a = claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true });
  const lagging: PendingFs = { ...(fs as unknown as PendingFs), readdirSync: () => names,
    readFileSync: (() => JSON.stringify(pend())) as PendingFs["readFileSync"] };
  const b = claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-C", now: Date.now(), focused: true }, lagging);
  assert.equal(a.length + b.length, 1);
});

test("过期的删掉、不执行；sweep 只删过期的；同一文件夹两份按 at 依次", () => {
  const dir = freshDir();
  const now = Date.now();
  writePending(dir, pend({ sid: "old-1", at: now - PENDING_TTL_MS - 1 }));
  writePending(dir, pend({ sid: "b-2", at: now - 2000 }));
  writePending(dir, pend({ sid: "a-1", at: now - 5000 }));
  const got = claimPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now, focused: true });
  assert.deepEqual(got.map((p) => p.sid), ["a-1", "b-2"], "过期那份被执行了，或顺序不对");
  assert.deepEqual(fs.readdirSync(dir), []);
  writePending(dir, pend({ sid: "stale", folder: "/home/user/other", at: now - PENDING_TTL_MS - 1 }));
  writePending(dir, pend({ sid: "fresh", folder: "/home/user/other", at: now }));
  assert.equal(sweepPending(dir, now), 1);
  assert.deepEqual(fs.readdirSync(dir).map((n) => n.includes("fresh")), [true]);
  assert.equal(sweepPending(path.join(dir, "missing"), now), 0, "目录不在不该抛");
});

test("目标窗口复核：首个文件夹或它的 realpath 对得上才 ok；其余不开", () => {
  assert.equal(verifyClaim(pend({ project_dir: "-home-user-repo" }), "/home/user/repo", "/home/user/repo"), "ok");
  assert.equal(verifyClaim(pend({ project_dir: "-data-repo" }), "/home/user/repo", "/data/repo"), "ok");
  assert.equal(verifyClaim(pend({ project_dir: "-home-user-repo--claude-worktrees-x" }), "/home/user/repo", "/home/user/repo"), "mismatch");
  assert.equal(verifyClaim(pend({ project_dir: "-home-user-other" }), "/home/user/repo", "/home/user/repo"), "mismatch");
});


test("pending preparation cancellation preserves the complete original request", async () => {
  const dir = freshDir(), request = pend({ prompt: "Original prompt" });
  const file = writePending(dir, request), raw = fs.readFileSync(file, "utf8");
  assert.equal(await processPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true },
    async () => undefined), 0);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
});

test("pending replacement during preparation is retained and never opened", async () => {
  const dir = freshDir(), request = pend({ prompt: "Original prompt" });
  const file = writePending(dir, request); let opens = 0;
  await processPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true }, async () => {
    writePending(dir, { ...request, prompt: "Replacement prompt" });
    return async () => { opens++; };
  });
  assert.equal(opens, 0); assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).prompt, "Replacement prompt");
});

test("pending replacement at the atomic claim boundary is retained without overwriting another queued request", async () => {
  const dir = freshDir(), request = pend();
  const file = writePending(dir, request); let opens = 0, raced = false;
  const racing: PendingFs = { ...(fs as unknown as PendingFs), renameSync: (from, to) => {
    if (from === file && !raced) { raced = true; fs.writeFileSync(file, JSON.stringify({ ...request, prompt: "raced prompt" })); }
    fs.renameSync(from, to);
    if (from === file) fs.writeFileSync(file, JSON.stringify({ ...request, prompt: "new queued prompt" }));
  } };
  await processPending(dir, { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true },
    async () => async () => { opens++; }, racing);
  assert.equal(opens, 0);
  const prompts = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).prompt).sort();
  assert.deepEqual(prompts, ["new queued prompt", "raced prompt"]);
});

test("two prepared target windows still consume one pending request only once", async () => {
  const dir = freshDir(); writePending(dir, pend()); let opens = 0;
  const run = (self: string) => processPending(dir, { firstFolderReal: "/home/user/repo", self, now: Date.now(), focused: true },
    async () => async () => { opens++; });
  const counts = await Promise.all([run("win-B"), run("win-C")]);
  assert.equal(counts[0] + counts[1], 1); assert.equal(opens, 1); assert.deepEqual(fs.readdirSync(dir), []);
});

test("failed pending execution retains original prompt; expired requests never execute", async () => {
  const dir = freshDir(); writePending(dir, pend({ prompt: "Keep me" }));
  const options = { firstFolderReal: "/home/user/repo", self: "win-B", now: Date.now(), focused: true };
  await assert.rejects(processPending(dir, options, async () => async () => { throw new Error("fixture:context-changed"); }), /context-changed/);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8")).prompt, "Keep me");
  let calls = 0;
  assert.equal(await processPending(dir, { ...options, now: Date.now() + PENDING_TTL_MS + 1 },
    async () => { calls++; return async () => {}; }), 0);
  assert.equal(calls, 0); assert.deepEqual(fs.readdirSync(dir), []);
});
