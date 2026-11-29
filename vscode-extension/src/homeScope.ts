// 「本窗口的 Claude 面板能不能打开这一行」—— 判据、找文件夹、跨窗口交接（0.45.0）。
//
// 本文件不依赖vscode模块：文件读取与git可经参数注入，测试在普通Node进程里直接调。
//
// ## 工作路径与项目目录
//
// 会话记录位于Claude配置目录的projects下，默认是`~/.claude/projects`。
// 路径中的每个非ASCII字母数字字符各换成一个`-`；换算结果不超过200字符时就是目录名。
// 更长的目录名只认前200字符加`-`这一候选前缀，再读候选目录内会话的cwd核对路径。
// 后缀不复算，目录名也不反推路径：`/home/user/my_repo`和`/home/user/my-repo`换算后相同。
// 本窗口按首个工作区文件夹、其realpath与活worktree分类，多根工作区的其他文件夹用于找目标窗口。
//
// ## 三类（homeClass）
//
//   here  首个文件夹、它的 realpath，以及不在本仓库 `.claude/worktrees/` 下的活 worktree：本窗口点开能读到；
//   graft 本仓库 `.claude/worktrees/` 下的 worktree：照 0.44 给嫁接，树还活着也一样；
//   away  住在别处：要到那个文件夹的窗口里开。
// 判不了（远端行、没有 project_dir、没有工作区、scope 还没算出来）返回 null，调用方照 0.44 的样子画、照旧开。
//
// ## 跨窗口交接文件
//
// 位置：`pendingDir()` = `~/.cache/cutlet-bro/pending-open/`，**每次调用现算**（测试先 makeHome() 再调，
// 写不进真实 HOME，正在运行的窗口也就认领不到测试写的文件）。
// 文件名：`<目标文件夹 realpath 的 sha1 前12位>-<会话ID>.json`；内容：
//   { sid, prompt?, title?, folder, project_dir, at（毫秒）, from（写它的窗口的 vscode.env.sessionId） }
// title 只用来写提示，可缺。
// 先写临时文件再改名。认领只认文件名前缀等于**首个文件夹** realpath 的那些，跳过 from 是自己的，
// 用 rename 抢，同一文件只有一个窗口抢得到。超过 120 秒的只删不执行。

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { StringDecoder } from "string_decoder";

/** 项目目录名保留的路径换算前缀上限。 */
const SLUG_MAX = 200;
/** cwd查找只读有限文件头；超限记录不能作为目录命中依据。 */
const CWD_READ_MAX_BYTES = 128 * 1024;
const DIRECTORY_CACHE_MAX = 128;
const DIRECTORY_FILES_MAX = 256;
const FILE_CACHE_MAX = 512;
const QUERY_CACHE_MAX = 512;
/** 本仓库 `.claude/worktrees/<名字>` 落成项目目录名后的那一段（`/` 和 `.` 各变一个 `-`）。 */
export const WT_MARK = "--claude-worktrees-";
/** 交接文件的有效期。过了只删不执行，免得以后某次开窗口时突然冒出旧会话。 */
export const PENDING_TTL_MS = 120_000;

/** 每个非ASCII字母数字字符各换成一个`-`，不合并、不截断。 */
export function rawSlug(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, "-");
}

const win = process.platform === "win32";
const fold = (s: string) => (win ? s.toLowerCase() : s);

/** 长路径核验所需的只读文件操作。 */
export interface ProjectFs {
  statSync(file: string): fs.Stats;
  readdirSync(dir: string, options: { withFileTypes: true }): fs.Dirent[];
  openSync(file: string, flags: "r"): number;
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: null): number;
  closeSync(fd: number): void;
}

interface CwdCache {
  directories: Map<string, { stamp: string; names: string[] }>;
  files: Map<string, { stamp: string; cwd?: string }>;
  queries: Map<string, boolean>;
}

// 后端与配置目录分别隔离；缓存不持有会话正文。
const cwdCaches = new WeakMap<ProjectFs, CwdCache>();

function remember<T>(cache: Map<string, T>, key: string, value: T, max: number): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > max) cache.delete(cache.keys().next().value!);
}

function fileStamp(stat: fs.Stats): string {
  return [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino, stat.dev].join(":");
}

function candidateFiles(dir: string, f: ProjectFs, cache: CwdCache): string[] {
  try {
    const stat = f.statSync(dir);
    if (!stat.isDirectory()) { cache.directories.delete(dir); return []; }
    const stamp = fileStamp(stat), hit = cache.directories.get(dir);
    if (hit?.stamp === stamp) return hit.names;
    const names = f.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => entry.name);
    cache.directories.delete(dir);
    // 大目录仍完整遍历，只是不保留列表，避免把文件数放大成无界缓存。
    if (names.length <= DIRECTORY_FILES_MAX) remember(cache.directories, dir, { stamp, names }, DIRECTORY_CACHE_MAX);
    return names;
  } catch { cache.directories.delete(dir); return []; }
}

function recordCwd(line: string): string | undefined {
  try {
    const record = JSON.parse(line);
    return typeof record?.cwd === "string" && record.cwd ? record.cwd : undefined;
  } catch { return undefined; }
}

/** 在读取预算内找首个有效cwd；undefined表示I/O异常，不跨渲染缓存。 */
function transcriptCwd(file: string, sizeAtStart: number, f: ProjectFs): { cwd?: string } | undefined {
  let fd: number | undefined;
  try {
    fd = f.openSync(file, "r");
    const buffer = Buffer.alloc(16 * 1024);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let total = 0;
    while (total < CWD_READ_MAX_BYTES) {
      const size = f.readSync(fd, buffer, 0, Math.min(buffer.length, CWD_READ_MAX_BYTES - total), null);
      total += size;
      pending += size ? decoder.write(buffer.subarray(0, size)) : decoder.end();
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const cwd = recordCwd(pending.slice(0, end));
        if (cwd) return { cwd };
        pending = pending.slice(end + 1);
      }
      if (!size) return { cwd: recordCwd(pending) };
    }
    // 只有真实EOF可把无换行尾部当完整记录；预算截断的JSON前缀不能命中。
    return total >= sizeAtStart ? { cwd: recordCwd(pending + decoder.end()) } : {};
  } catch { return undefined; } finally {
    if (fd !== undefined) { try { f.closeSync(fd); } catch { /* 不影响其余候选 */ } }
  }
}

function cachedCwd(file: string, f: ProjectFs, cache: CwdCache): string | undefined {
  try {
    const stat = f.statSync(file);
    if (!stat.isFile()) { cache.files.delete(file); return undefined; }
    const stamp = fileStamp(stat), hit = cache.files.get(file);
    if (hit?.stamp === stamp) return hit.cwd;
    const result = transcriptCwd(file, stat.size, f);
    cache.files.delete(file);
    if (result) remember(cache.files, file, { stamp, cwd: result.cwd }, FILE_CACHE_MAX);
    return result?.cwd;
  } catch { cache.files.delete(file); return undefined; }
}

/** 同一同步调用链复用正负查询结果，下一次刷新重验目录和文件指纹。 */
function projectCwdMatches(dir: string, p: string, f: ProjectFs): boolean {
  let cache = cwdCaches.get(f);
  if (!cache) {
    cache = { directories: new Map(), files: new Map(), queries: new Map() };
    cwdCaches.set(f, cache);
  }
  const wanted = fold(p), key = JSON.stringify([dir, wanted]);
  const hit = cache.queries.get(key);
  if (hit !== undefined) return hit;
  if (!cache.queries.size) {
    const queries = cache.queries;
    queueMicrotask(() => queries.clear());
  }
  const matched = candidateFiles(dir, f, cache).some((name) => {
    const cwd = cachedCwd(path.join(dir, name), f, cache);
    return cwd !== undefined && fold(cwd) === wanted;
  });
  remember(cache.queries, key, matched, QUERY_CACHE_MAX);
  return matched;
}

/** 项目目录是否属于这条路径。短路径精确比；长路径先筛前缀，再用会话cwd核验。
 * Windows比较不分大小写；缺少可核验cwd时长路径不命中。 */
export function slugMatches(projectDir: string, p: string, f: ProjectFs = fs): boolean {
  const t = rawSlug(p);
  if (t.length <= SLUG_MAX) return fold(projectDir) === fold(t);
  const prefix = t.slice(0, SLUG_MAX) + "-";
  if (!fold(projectDir).startsWith(fold(prefix)) || projectDir.length <= prefix.length || /[/\\]/.test(projectDir)) return false;
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return projectCwdMatches(path.resolve(home, "projects", projectDir), p, f);
}

/** 宿主侧算好、缓存起来的判据输入。 */
export interface HomeScope {
  /** `workspaceFolders[0].fsPath` */
  root: string;
  /** root 的 realpath（失败时等于 root） */
  real: string;
  /** 活 worktree 的路径。不是 git 仓库记 `[]`；git 缺失、超时、报错记 null（不知道）。 */
  wts: string[] | null;
  /** 本窗口全部工作区文件夹（含首个），找文件夹第1步用 */
  folders: string[];
  /** folders 各自的 realpath（失败时等于原路径），同下标 */
  reals?: string[];
}

export type HomeKind = "here" | "graft" | "away";

/** 判据只读这几个字段。 */
export interface HomeRow {
  /** Legacy missing engine denotes the Claude observer only. */
  engine?: string;
  project_dir?: string;
  cwd?: string;
  __remote?: boolean;
}

function uniq(xs: string[]): string[] {
  return [...new Set(xs)];
}

/** 这一行在本窗口属于哪一类。判不了返回 null（调用方照旧画、照旧开）。
 *
 *  判序：先认首个文件夹和它的 realpath（here），再认本仓库 `.claude/worktrees/` 前缀（graft），
 *  最后才认活 worktree（here）。所以 `.claude/worktrees/` 下的树还活着也判 graft，橙色与嫁接同 0.44；
 *  活 worktree 那一步只为不把 `git worktree add` 开在别处的树误判成 away。
 *
 *  只看 `project_dir`，**不认 `alt_project_dirs`**：Python 去重「先比新鲜度，同样新鲜才偏爱主区」，
 *  worktree 那份赢了去重就说明它严格比主区那份新，主区副本是更旧的快照，打开看到的是旧内容 ——
 *  这种行该判 graft（再嫁接一次就是刷新快照），不能判 here。 */
export function homeClass(s: HomeRow, scope: HomeScope | null | undefined): HomeKind | null {
  if (s.engine && s.engine !== "claude-code") return null;
  if (!scope || s.__remote || !s.project_dir) return null;
  const pd = s.project_dir;
  const roots = uniq([scope.root, scope.real]);
  if (roots.some((p) => slugMatches(pd, p))) return "here";
  for (const r of roots) {
    if (fold(pd).startsWith(fold(rawSlug(r) + WT_MARK))) return "graft";
  }
  if ((scope.wts ?? []).some((p) => slugMatches(pd, p))) return "here";
  return "away";
}

/** 找到的文件夹。 */
export interface FolderHit {
  folder: string;
  /** 第1步命中时是本窗口第几个工作区文件夹（开窗口时直接用它的 uri） */
  wsIndex?: number;
}

/** 从 cwd 逐级往上，找项目目录名对得上、目录存在的那一层。 */
function climb(pd: string, cwd: string, exists: (p: string) => boolean): string | undefined {
  let d = cwd;
  for (let i = 0; i < 64; i++) {
    if (slugMatches(pd, d) && exists(d)) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return undefined;
}

/** away 行的真实文件夹，按顺序找第一个「项目目录名对得上、目录存在」的：
 *   1. 本窗口的工作区文件夹（`folders[i]` 与它的 realpath `reals[i]`）；
 *   2. 行上的 cwd（transcript 最后一条的 cwd）及其各级上级；
 *   3. 只在点击时（传了 `headCwd`）：transcript 头部的第一个 cwd，同样逐级往上。
 *
 *  渲染时只跑1、2；短路径不读文件，长路径匹配按需读取候选目录内的cwd。
 *  点击时从第1步重跑，第2步没找到才调`headCwd()`。
 *  长路径的会话文件可能在渲染后变化，点击时重新核验；头部cwd也可能补充找到目标，以点击时为准。 */
export function findFolder(
  pd: string,
  opts: {
    folders: string[];
    reals?: string[];
    cwd?: string;
    headCwd?: () => string | undefined;
    exists: (p: string) => boolean;
  },
): FolderHit | null {
  for (let i = 0; i < opts.folders.length; i++) {
    const f = opts.folders[i];
    const r = opts.reals?.[i];
    if (slugMatches(pd, f) || (r && slugMatches(pd, r))) return { folder: f, wsIndex: i };
  }
  if (opts.cwd) {
    const hit = climb(pd, opts.cwd, opts.exists);
    if (hit) return { folder: hit };
  }
  const head = opts.headCwd?.();
  if (head && head !== opts.cwd) {
    const hit = climb(pd, head, opts.exists);
    if (hit) return { folder: hit };
  }
  return null;
}

// ── scope ─────────────────────────────────────────────────────────

/** git 调用的结果：`stdout` 有值 = 成功；`notRepo` = 不是 git 仓库；其余（缺 git、超时、别的报错）= 不知道。 */
export interface GitResult { stdout?: string; notRepo?: boolean }
export type GitRunner = (cwd: string) => Promise<GitResult>;

/** 按Git的porcelain格式以空行分段，只取每段开头的`worktree <路径>`，保留路径空格。
 * https://git-scm.com/docs/git-worktree#_porcelain_format */
export function parseWorktrees(stdout: string): string[] {
  const trees: string[] = [];
  for (const record of stdout.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const first = record.split("\n", 1)[0];
    if (first.startsWith("worktree ") && first.length > 9) trees.push(first.slice(9));
  }
  return trees;
}

/** 宿主侧算 scope。folders 为空返回 null。realpath 与 git 注入。 */
export async function computeScope(
  folders: string[],
  realpath: (p: string) => string,
  runGit: GitRunner,
): Promise<HomeScope | null> {
  if (!folders.length) return null;
  const root = folders[0];
  let real = root;
  try { real = realpath(root); } catch { /* 拿不到就用原路径 */ }
  let wts: string[] | null;
  try {
    const r = await runGit(real);
    wts = r.stdout !== undefined ? parseWorktrees(r.stdout) : r.notRepo ? [] : null;
  } catch {
    wts = null;
  }
  const reals = folders.map((f, i) => {
    if (i === 0) return real;
    try { return realpath(f); } catch { return f; }
  });
  return { root, real, wts, folders, reals };
}

// ── 交接文件 ───────────────────────────────────────────────────────

export interface PendingOpen {
  sid: string;
  targetRef?: import("./generated/cutletContract").SessionRef;
  prompt?: string;
  /** 只用来写提示 */
  title?: string;
  /** 目标文件夹（找文件夹时拿到的路径） */
  folder: string;
  project_dir: string;
  /** 写入时刻，毫秒 */
  at: number;
  /** 写它的窗口的 `vscode.env.sessionId` */
  from: string;
}

/** 交接目录。**每次调用现算**，不做模块级常量（理由见文件头）。 */
export function pendingDir(): string {
  return path.join(os.homedir(), ".cache", "cutlet-bro", "pending-open");
}

/** 文件名前缀：文件夹 realpath 的 sha1 前12位。 */
export function folderKey(realFolder: string): string {
  return crypto.createHash("sha1").update(realFolder).digest("hex").slice(0, 12);
}

/** 交接用到的那几个 fs 操作。测试注入假的来造竞态。 */
export interface PendingFs {
  mkdirSync(p: string, o: { recursive: true }): unknown;
  writeFileSync(p: string, data: string): void;
  renameSync(a: string, b: string): void;
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: "utf8"): string;
  unlinkSync(p: string): void;
  statSync(p: string): { mtimeMs: number };
  realpathSync(p: string): string;
}
export const realFs: PendingFs = fs as unknown as PendingFs;

function realOr(f: PendingFs, p: string): string {
  try { return f.realpathSync(p); } catch { return p; }
}

/** 写一份交接文件，返回它的路径。写不了就抛，调用方照样开窗口、提示要再点一次。 */
export function writePending(dir: string, p: PendingOpen, f: PendingFs = realFs): string {
  f.mkdirSync(dir, { recursive: true });
  const name = `${folderKey(realOr(f, p.folder))}-${p.sid}.json`;
  const dst = path.join(dir, name);
  const tmp = `${dst}.tmp.${process.pid}.${Date.now()}`;
  f.writeFileSync(tmp, JSON.stringify(p));
  f.renameSync(tmp, dst);
  return dst;
}

function readPending(f: PendingFs, file: string): PendingOpen | null {
  try {
    const o = JSON.parse(f.readFileSync(file, "utf8"));
    if (o && typeof o.sid === "string" && typeof o.at === "number" && typeof o.project_dir === "string") return o;
  } catch { /* 坏文件按过期处理 */ }
  return null;
}

/** 顺手删掉超过有效期的交接文件（只删不执行）。返回删了几个。读不出时间的按文件 mtime 算。 */
export function sweepPending(dir: string, now: number, f: PendingFs = realFs): number {
  let names: string[];
  try { names = f.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let at: number | undefined;
    if (name.endsWith(".json")) at = readPending(f, file)?.at;
    if (at === undefined) { try { at = f.statSync(file).mtimeMs; } catch { continue; } }
    if (now - at > PENDING_TTL_MS) { try { f.unlinkSync(file); n++; } catch { /* 删不掉留到下次 */ } }
  }
  return n;
}

/** 认领属于本窗口首个文件夹的交接文件，按 `at` 从旧到新返回。
 *  不聚焦时一个都不认（首个文件夹相同的窗口可能不止一个，后台窗口抢走了，前台窗口就什么都没有）；
 *  `from` 是自己的跳过不动；过期的删掉不执行；用 rename 抢，抢不到（别的窗口先拿了）就算了。 */
export function claimPending(
  dir: string,
  o: { firstFolderReal: string; self: string; now: number; focused: boolean },
  f: PendingFs = realFs,
): PendingOpen[] {
  if (!o.focused) return [];
  let names: string[];
  try { names = f.readdirSync(dir); } catch { return []; }
  const pre = folderKey(o.firstFolderReal) + "-";
  const got: PendingOpen[] = [];
  for (const name of names) {
    if (!name.startsWith(pre) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const p = readPending(f, file);
    if (!p) continue;
    if (p.from === o.self) continue;
    if (o.now - p.at > PENDING_TTL_MS) { try { f.unlinkSync(file); } catch { /* 留到下次清 */ } continue; }
    const mine = `${file}.claimed.${process.pid}`;
    try { f.renameSync(file, mine); } catch { continue; }    // 别的窗口先抢到了
    try { f.unlinkSync(mine); } catch { /* 删不掉也不要紧，不以 .json 结尾，不会再被认领 */ }
    got.push(p);
  }
  return got.sort((a, b) => a.at - b.at);
}

/** Prepare before claiming; retain cancelled, changed and failed requests.
 * Rename remains the atomic cross-window claim. Read back the claimed bytes,
 * since another writer can replace the original after the pre-claim check.
 * Crashed .claimed files are retained as unknown, never automatically replayed.
 */
export async function processPending(
  dir: string,
  o: { firstFolderReal: string; self: string; now: number; focused: boolean },
  prepare: (request: PendingOpen) => Promise<(() => Promise<void>) | undefined>,
  f: PendingFs = realFs,
): Promise<number> {
  if (!o.focused) return 0;
  let names: string[];
  try { names = f.readdirSync(dir); } catch { return 0; }
  const prefix = folderKey(o.firstFolderReal) + "-";
  let count = 0;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name), p = readPending(f, file);
    if (!p || p.from === o.self) continue;
    if (o.now - p.at > PENDING_TTL_MS) { try { f.unlinkSync(file); } catch { /* retain */ } continue; }
    let raw: string;
    try { raw = f.readFileSync(file, "utf8"); } catch { continue; }
    // The bytes prepared must be the same bytes later claimed.
    try { if (JSON.stringify(JSON.parse(raw)) !== JSON.stringify(p)) continue; } catch { continue; }
    const run = await prepare(p);
    if (!run) continue;
    try { if (f.readFileSync(file, "utf8") !== raw) continue; } catch { continue; }
    const mine = `${file}.claimed.${process.pid}.${crypto.randomUUID()}`;
    try { f.renameSync(file, mine); } catch { continue; }
    const retain = () => {
      // Never overwrite a newly queued request at the original path.
      f.renameSync(mine, `${file}.deferred.${crypto.randomUUID()}.json`);
    };
    try {
      if (f.readFileSync(mine, "utf8") !== raw) { retain(); continue; }
      await run();
    } catch (error) {
      retain();
      throw error;
    }
    // Cleanup failure keeps an unknown claimed file, not a replayable request.
    try { f.unlinkSync(mine); } catch { /* retain receipt bytes */ }
    count++;
  }
  return count;
}

/** 目标窗口认领后同步复核：首个文件夹的项目目录名对得上才打开。
 *  不走 homeClass：激活那一刻 scope 里的 worktree 列表多半还没算出来。 */
export function verifyClaim(p: PendingOpen, root: string, real: string): "ok" | "mismatch" {
  return slugMatches(p.project_dir, root) || slugMatches(p.project_dir, real) ? "ok" : "mismatch";
}
