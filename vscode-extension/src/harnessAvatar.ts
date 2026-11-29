// harness的形象（0.71.0）：会话行由所在harness的桌宠出面，桌宠只读本机已经装好的。
//
// **为什么只读本机、不带图**：社区画的AI娘许可都是仅限非商业或授权未明，官方桌宠的图也不随源码
// 分发；鸡排哥在社区仓库里发版，任何一张都不能进仓库。所以扩展只认用户自己装在本机的桌宠，
// 没装就什么都不显示，看板与0.70.2逐字相同。
//
// **格式照Codex桌宠**（openai/codex `codex-rs/tui/src/pets/`）：目录里一份 `pet.json`
// （或 `avatar.json`）加一张精灵图，缺省每帧192×208、8列9行，9行依次是
// idle、running-right、running-left、waving、jumping、failed、waiting、running、review。
// petdex等社区工具做的桌宠也是这个格式。
//
// 找图顺序（每个harness找到即停）：
//   1. 设置 `cutletBro.harnessAvatars[<harness>]` 指的桌宠目录（绝对路径或 `~/`）。设置里写了就只认它，
//      目录坏了也不悄悄换成别的桌宠；
//   2. 只对codex：`$CODEX_HOME/config.toml` 的 `[tui] pet`（用户在Codex里选中的那只），
//      内置id读Codex自己的缓存 `$CODEX_HOME/cache/tui-pets/assets/<id>-spritesheet-v<N>.webp`，
//      `custom:<id>` 与其他id读 `$CODEX_HOME/pets/<id>/pet.json`，再 `avatars/<id>/avatar.json`。
//      Codex还认路径写法的 `pet = "~/x"`，这里不认（放行目录得在看板打开时就定下），记一行日志。
//      没选就不显示，不替用户挑。
//
// 本模块不依赖 vscode，便于在 node 里测；转成webview地址、放进 localResourceRoots 在 extension.ts。

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface Avatar {
  engine: string;
  /** 精灵图的绝对路径（已核过在桌宠目录内、是普通文件、大小与后缀合规）。 */
  file: string;
  /** 桌宠目录（或内置缓存目录），给 localResourceRoots 用。 */
  dir: string;
  name: string;
  fw: number;
  fh: number;
  cols: number;
  rows: number;
  /** 动作名 → 精灵图里的帧号（行优先）。清单没写的动作用缺省行的第一帧。 */
  frames: Record<string, number>;
}

export const MAX_SHEET_BYTES = 8 * 1024 * 1024;
const SHEET_EXT = new Set([".webp", ".png"]);
const DEFAULT_FRAME = { width: 192, height: 208, columns: 8, rows: 9 };
/** Codex内置桌宠的id（`catalog.rs` 的 BUILTIN_PETS）。只用来判「是内置还是自定义」，图从Codex自己的缓存读。 */
export const BUILTIN_PET_IDS = ["codex", "dewey", "fireball", "rocky", "seedy", "stacky", "bsod", "null-signal"];
/** Codex缺省动画轨道的行号（`model.rs` 的 default_animations）。 */
export const DEFAULT_ROWS: Record<string, number> = {
  idle: 0, "running-right": 1, "running-left": 2, waving: 3, jumping: 4, failed: 5, waiting: 6, running: 7, review: 8,
};

/** 会话状态 → 桌宠动作。没列的状态按 idle。 */
export function trackFor(state: string): string {
  switch (state) {
    case "RUN": return "running";
    case "PENDING":
    case "AWAIT_PERM": return "waiting";
    case "TAKEOVER": return "review";
    case "STALLED":
    case "THINKING_STALL":
    case "INTERRUPTED": return "failed";
    default: return "idle";
  }
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** `config.toml` 里的 `[tui] pet`（也认根上的 `tui.pet = …`）。只为这一个键，不引TOML库。 */
export function tuiPet(toml: string): string | undefined {
  let table = "";
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const head = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (head) { table = head[1].replace(/["']/g, "").trim(); continue; }
    const kv = /^([A-Za-z0-9_.\-"' ]+?)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (!kv) continue;
    const key = (table ? `${table}.` : "") + kv[1].replace(/["'\s]/g, "");
    if (key === "tui.pet") return (kv[2] ?? kv[3] ?? "").trim() || undefined;
  }
  return undefined;
}

type Log = (msg: string) => void;

function intIn(v: unknown, lo: number, hi: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined;
}

/** 图文件合不合规：普通文件、后缀是webp/png、8 MB以内。 */
function sheetOk(file: string, log: Log): boolean {
  if (!SHEET_EXT.has(path.extname(file).toLowerCase())) { log(`skip ${file}: not .webp/.png`); return false; }
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) { log(`skip ${file}: not a regular file`); return false; }
  if (st.size > MAX_SHEET_BYTES) { log(`skip ${file}: ${st.size} bytes > ${MAX_SHEET_BYTES}`); return false; }
  return true;
}

/** `p` 在 `dir` 里面（按真实路径算，软链指出去的不算）。 */
function inside(dir: string, p: string): boolean {
  let d: string, f: string;
  try { d = fs.realpathSync(dir); f = fs.realpathSync(p); } catch { return false; }
  const rel = path.relative(d, f);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Codex缺省动画按固定8列算首帧（`DEFAULT_FRAME_COLUMNS`），自定义网格也一样，这里照抄。 */
function framesFrom(anims: unknown, total: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, row] of Object.entries(DEFAULT_ROWS)) out[name] = row * DEFAULT_FRAME.columns;
  if (anims && typeof anims === "object") {
    for (const [name, spec] of Object.entries(anims as Record<string, unknown>)) {
      const first = Array.isArray((spec as { frames?: unknown })?.frames) ? (spec as { frames: unknown[] }).frames[0] : undefined;
      const i = intIn(first, 0, total - 1);
      if (i !== undefined) out[name] = i;
    }
  }
  for (const k of Object.keys(out)) if (out[k] >= total) out[k] = 0;
  return out;
}

/** 读一个桌宠目录（按 `names` 的顺序找清单）。不合规返回 undefined，原因写进 log。 */
export function loadPetDir(engine: string, dir: string, log: Log = () => {}, names = ["pet.json", "avatar.json"]): Avatar | undefined {
  let manifest: Record<string, unknown> | undefined;
  for (const name of names) {
    const f = path.join(dir, name);
    try {
      if (!fs.statSync(f).isFile()) continue;
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (j && typeof j === "object" && !Array.isArray(j)) { manifest = j; break; }
      log(`skip ${f}: not a JSON object`);
      return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      log(`skip ${f}: ${(e as Error).message}`);
      return undefined;
    }
  }
  if (!manifest) return undefined;
  const rel = typeof manifest.spritesheetPath === "string" && manifest.spritesheetPath ? manifest.spritesheetPath : "spritesheet.webp";
  if (path.isAbsolute(rel)) { log(`skip ${dir}: spritesheetPath must be relative`); return undefined; }
  const file = path.resolve(dir, rel);
  if (!inside(dir, file)) { log(`skip ${dir}: spritesheetPath leaves the pet directory`); return undefined; }
  if (!sheetOk(file, log)) return undefined;
  const fr = (manifest.frame && typeof manifest.frame === "object" ? manifest.frame : {}) as Record<string, unknown>;
  const fw = intIn(fr.width, 1, 4096) ?? DEFAULT_FRAME.width;
  const fh = intIn(fr.height, 1, 4096) ?? DEFAULT_FRAME.height;
  const cols = intIn(fr.columns, 1, 64) ?? DEFAULT_FRAME.columns;
  const rows = intIn(fr.rows, 1, 64) ?? DEFAULT_FRAME.rows;
  const name = typeof manifest.displayName === "string" && manifest.displayName.trim()
    ? Array.from(manifest.displayName.trim()).slice(0, 40).join("")
    : path.basename(dir);
  return { engine, file, dir, name, fw, fh, cols, rows, frames: framesFrom(manifest.animations, cols * rows) };
}

/** Codex内置桌宠：只读Codex自己下好的缓存，取版本号最大的那张。 */
export function loadBuiltin(engine: string, home: string, id: string, log: Log = () => {}): Avatar | undefined {
  if (!BUILTIN_PET_IDS.includes(id)) return undefined;
  const dir = path.join(home, "cache", "tui-pets", "assets");
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return undefined; }
  const re = new RegExp(`^${id}-spritesheet-v(\\d+)\\.webp$`);   // 内置id只有小写字母、数字与连字符
  const hit = names.map((n) => [n, re.exec(n)] as const).filter(([, m]) => m)
    .sort((a, b) => Number(b[1]![1]) - Number(a[1]![1]))[0];
  if (!hit) return undefined;
  const file = path.join(dir, hit[0]);
  if (!inside(dir, file)) { log(`skip ${file}: symlink leaves the cache directory`); return undefined; }
  if (!sheetOk(file, log)) return undefined;
  const name = id === "bsod" ? "BSOD" : id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  const { width: fw, height: fh, columns: cols, rows } = DEFAULT_FRAME;
  return { engine, file, dir, name, fw, fh, cols, rows, frames: framesFrom(undefined, cols * rows) };
}

export interface ResolveOpts {
  home?: string;
  overrides?: Record<string, unknown>;
  log?: Log;
}

/** 找某个harness的形象；找不到返回 undefined。 */
export function resolveAvatar(engine: string, opts: ResolveOpts = {}): Avatar | undefined {
  const log = opts.log || (() => {});
  const o = opts.overrides?.[engine];
  if (typeof o === "string" && o.trim()) {
    const d = expandHome(o.trim());
    if (!path.isAbsolute(d)) { log(`skip cutletBro.harnessAvatars.${engine}: "${o}" is not an absolute or ~/ path`); return undefined; }
    return loadPetDir(engine, path.normalize(d), log);
  }
  if (engine !== "codex") return undefined;
  const home = opts.home || codexHome();
  let toml: string;
  try { toml = fs.readFileSync(path.join(home, "config.toml"), "utf8"); } catch { return undefined; }
  const sel = tuiPet(toml);
  if (!sel) return undefined;
  if (/[\\/]/.test(sel) || /^(\.\.?|~)([\\/]|$)/.test(sel)) {
    log(`skip codex pet "${sel}": path-form [tui] pet is not read; point cutletBro.harnessAvatars.codex at the folder instead`);
    return undefined;
  }
  const custom = sel.startsWith("custom:");
  const id = custom ? sel.slice("custom:".length) : sel;
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id.startsWith(".")) { log(`skip codex pet "${sel}": bad id`); return undefined; }
  if (!custom && BUILTIN_PET_IDS.includes(id)) return loadBuiltin(engine, home, id, log);
  return loadPetDir(engine, path.join(home, "pets", id), log, ["pet.json"])
    || loadPetDir(engine, path.join(home, "avatars", id), log, ["avatar.json"]);
}

/** 给 localResourceRoots 的目录：Codex的三处固定位置，加设置里指的目录。不存在的也放，装上就能读。 */
export function avatarRoots(home: string, overrides: Record<string, unknown> = {}): string[] {
  const out = [path.join(home, "pets"), path.join(home, "avatars"), path.join(home, "cache", "tui-pets", "assets")];
  for (const v of Object.values(overrides)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const e = expandHome(v.trim());
    if (!path.isAbsolute(e)) continue;
    const d = path.normalize(e);
    out.push(d);
    try { const r = fs.realpathSync(d); if (r !== d) out.push(r); } catch { /* 还没装 */ }
  }
  return [...new Set(out)];
}

/** 头像的内联样式：按高度缩放整张精灵图，定位到该状态的那一帧。背景只定宽、高度跟原图比例走：
 *  Codex内置图集各版行数不同（v2是8列11行，v4是8列9行），行偏移只靠帧高，不靠总行数。 */
export function avatarStyle(av: Avatar, state: string, url: string, height = 16): string {
  const k = height / av.fh;
  const w = av.fw * k;
  const i = av.frames[trackFor(state)] ?? 0;
  const col = i % av.cols, row = Math.floor(i / av.cols);
  const n = (x: number) => Number(x.toFixed(2));
  return `width:${n(w)}px;height:${height}px;background-image:url('${url.replace(/['\\]/g, "")}');`
    + `background-size:${n(av.cols * av.fw * k)}px auto;`
    + `background-position:${n(-col * w)}px ${n(-row * height)}px`;
}
