// 「待你看的交付物」：摘要行的「待看N」小签与点开的那一段。
//
// 数据只来自本机这一帧 `--json-full` 的顶层 `deliveries`（宿主仓库插件 `deliveries_board.py` 算，口径在宿主仓库
// `tools/placement/deliveries.py` 的 `fold`），这里只排版，不算计数、不判状态。对端环境的帧也带这一键（原始帧先跨机再裁剪），
// 扩展不读它：远端帧只经 `acceptRemoteBoard` 取会话行。
//
// 点击安全：webview 只回传交付ID（`data-id` / `data-ids`），宿主拿自己手上这一帧的数据查出路径再动手（`delivItem`），
// 不经通用的 `data-link` → `openExternal`（那条路不校验scheme）。
//
// 文案键在 extension.ts 的内联i18n表里（`dv.*`），`t` 由调用方传进来。

/** 一行 = 同一落点目录里待看、没被取代的记录；`id` 与时间、来源、说明取最新一条。 */
export interface Delivery {
  id: string;
  ids?: string[];           // 这一行的全部交付ID（新到旧）；0.69.x的旧帧没有，退回 [id]
  deliveries?: number;      // 这一行并了几次送达
  at: string;
  at_ts: number;
  dest: string;
  name: string;
  files: string[];          // 前20个相对路径（行展开时列出）
  file_count: number;
  note: string;
  topic: string | null;
  batch: string | null;
  session: string;
  line: string;
  line_title: string;
  group: string;
  group_name: string;
  source: "orch" | "session" | "offframe" | "unknown";
  line_from?: "frame" | "index" | null;
  orch_decided: boolean;
  replied: boolean | null;  // null = 来源不在本帧，不知道
  ended: boolean;
  version: number;
}

/** `--json-full` 顶层 `deliveries`。null / 缺 = 未配置（没有工作根、没有登记表或宿主仓库台账模块），不画。 */
export interface DeliveryBlock {
  pending: number;
  ended: number;
  partial?: boolean;
  index?: { state: "ok" | "absent" | "bad"; at: number | null; resolved: number } | null;
  items: Delivery[];
  warnings: string[];
  error?: string;
}

type T = (key: string, vars?: Record<string, string | number>) => string;

const OLDER_SEC = 7 * 86400;
const MAX_IDS_PER_MARK = 500;   // 一行可能并了几次送达，组头「都看过了」带全组各行的全部ID
const FILES_INLINE = 3;          // 悬停说明里列几个文件名

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function age(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = Math.max(0, Math.floor(now - ts));
  if (d < 3600) return `${Math.max(1, Math.floor(d / 60))}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

export function delivOf(raw: unknown): DeliveryBlock | undefined {
  const d = raw as DeliveryBlock | null | undefined;
  if (!d || typeof d !== "object" || !Array.isArray(d.items) || typeof d.pending !== "number") return undefined;
  return d;
}

export function idsOf(x: Delivery): string[] {
  return Array.isArray(x.ids) && x.ids.length ? x.ids : [x.id];
}

/** 本帧里这个ID对应的交付物；webview 传来的别的字段一概不看。 */
export function delivItem(d: DeliveryBlock | undefined, id: unknown): Delivery | undefined {
  if (!d || typeof id !== "string" || !id) return undefined;
  return d.items.find((x) => x.id === id);
}

/** 组头「都看过了」等多ID的请求：只留本帧里认得的、去重，超过上限的截掉。 */
export function delivIds(d: DeliveryBlock | undefined, ids: unknown): string[] {
  if (!d || !Array.isArray(ids)) return [];
  const known = new Set(d.items.flatMap(idsOf));
  return [...new Set(ids.filter((x): x is string => typeof x === "string" && known.has(x)))].slice(0, MAX_IDS_PER_MARK);
}

/** 摘要行的「待看N」：N为0不画；台账有告警或读不了时另画一个告警图标（N为0也画，错要有人改）。 */
export function renderDelivChip(d: DeliveryBlock | undefined, t: T, open: boolean | undefined = undefined): string {
  if (!d) return "";
  const warn = d.error ? d.error : (d.warnings || [])[0] || "";
  const nWarn = (d.error ? 1 : 0) + (d.warnings || []).length;
  const icon = warn ? `<i class="codicon codicon-warning dv-bad" data-act="delivToggle" title="${esc(t("dv.warnTip", { n: nWarn, w: warn }))}"></i>` : "";
  if (d.pending <= 0) return icon;
  const tip = t("dv.chipTip", { n: d.pending }) + (d.ended > 0 ? t("dv.chipTipEnded", { m: d.ended }) : "");
  const exp = open === undefined ? "" : ` aria-expanded="${open}"`;
  return `<button class="todo-chip dv-chip" data-act="delivToggle"${exp} title="${esc(tip)}">${esc(t("dv.chip", { n: d.pending }))}</button>` + icon;
}

interface Bucket { key: string; name: string; tip: string; items: Delivery[] }

function groupOf(x: Delivery, t: T): { key: string; name: string; tip: string } {
  if (x.source === "orch") return x.group ? { key: `g:${x.group}`, name: x.group_name || x.group, tip: "" }
    : { key: "direct", name: t("dv.grpDirect"), tip: "" };
  if (x.source === "session") return { key: "solo", name: t("dv.grpOther"), tip: "" };
  if (x.source === "offframe") return { key: "away", name: t("dv.grpAway"), tip: t("dv.grpAwayTip") };
  return { key: "unknown", name: t("dv.grpUnknown"), tip: t("dv.grpUnknownTip") };
}

const GROUP_ORDER = (k: string) => (k.startsWith("g:") ? 0 : k === "direct" ? 1 : k === "solo" ? 2 : k === "away" ? 3 : 4);

/** 分组：事务组（编排线有组）→ 总台直管 → 不归总台的会话 → 来源会话不在看板上 → 来源不明；组内同一条线的挨着，线按最新一件排。 */
function buckets(items: Delivery[], t: T): Bucket[] {
  const by = new Map<string, Bucket>();
  for (const x of items) {
    const g = groupOf(x, t);
    if (!by.has(g.key)) by.set(g.key, { ...g, items: [] });
    by.get(g.key)!.items.push(x);
  }
  for (const b of by.values()) {
    const newest = new Map<string, number>();
    for (const x of b.items) newest.set(x.line || x.id, Math.max(newest.get(x.line || x.id) ?? 0, x.at_ts));
    b.items.sort((a, c) => (newest.get(c.line || c.id)! - newest.get(a.line || a.id)!) || (c.at_ts - a.at_ts));
  }
  return [...by.values()].sort((a, b) => GROUP_ORDER(a.key) - GROUP_ORDER(b.key)
    || Math.max(...b.items.map((x) => x.at_ts)) - Math.max(...a.items.map((x) => x.at_ts)));
}

function source(x: Delivery, t: T): string {
  if ((x.source === "orch" || x.source === "session" || x.line_from === "index") && x.line_title) return x.line_title;
  if (x.note) return x.note;
  return x.session ? t("dv.session", { s: x.session.slice(0, 8) }) : "";
}

function rowTip(x: Delivery, t: T): string {
  const shown = x.files.slice(0, FILES_INLINE);
  const more = x.file_count > shown.length ? t("dv.tipMore", { n: x.file_count }) : "";
  const times = x.deliveries ?? idsOf(x).length;
  return [t("dv.tipPath", { p: x.dest }),
    shown.length ? t("dv.tipFiles", { f: shown.join("、") + more }) : t("dv.files", { n: x.file_count }),
    times > 1 ? t("dv.tipTimes", { n: times }) : "",
    x.note ? t("dv.tipNote", { s: x.note }) : "",
    x.session ? t("dv.tipSession", { s: x.session }) : t("dv.grpUnknownTip"),
    x.version > 1 ? t("dv.versionTip", { n: x.version }) : ""].filter(Boolean).join("\n");
}

function row(x: Delivery, t: T, now: number): string {
  const tags = (x.version > 1 ? `<span class="dv-tag">${esc(t("dv.version", { n: x.version }))}</span>` : "")
    + (x.orch_decided ? `<span class="dv-tag dv-decided" title="${esc(t("dv.decidedTip"))}">${esc(t("dv.decided"))}</span>` : "")
    + (x.replied ? `<span class="dv-tag" title="${esc(t("dv.repliedTip"))}">${esc(t("dv.replied"))}</span>` : "");
  const id = esc(x.id);
  const ids = esc(idsOf(x).join(","));
  const btn = (act: string, icon: string, label: string, extra: string, tip = "") =>
    `<button class="dv-btn" data-act="${act}" ${extra} title="${esc(tip || label)}"><i class="codicon codicon-${icon}"></i><span class="dv-bt">${esc(label)}</span></button>`;
  // 多于一个文件的行，目录名前画展开箭头，点箭头或目录名在行下列出文件名；开合记在 webview 的 state（键 `dvFiles`）
  const many = x.files.length > 1 || x.file_count > 1;
  const name = many
    ? `<button class="dv-fx" data-act="delivFiles" data-k="${id}" aria-expanded="false" title="${esc(t("dv.filesToggle"))}">`
      + `<i class="codicon codicon-chevron-right dv-fchev"></i><span class="dv-nt">${esc(x.name || x.dest)}</span></button>`
    : `<span class="dv-fx dv-fx0"><span class="dv-nt">${esc(x.name || x.dest)}</span></span>`;
  const list = many ? `<div class="dv-fl" data-dvfl="${id}">`
    + x.files.map((f) => `<div class="dv-f"><i class="codicon codicon-file"></i><span class="dv-fn">${esc(f)}</span></div>`).join("")
    + (x.file_count > x.files.length ? `<div class="dv-f dv-fmore">${esc(t("dv.filesMore", { n: x.file_count - x.files.length }))}</div>` : "")
    + `</div>` : "";
  // 标签跟在来源后面、来源先截断：「几小时前 · 文件数」那一列不因有没有标签而左右错位
  return `<div class="dv-item" data-dvitem="${id}"><div class="dv-row" data-dvid="${id}" title="${esc(rowTip(x, t))}">`
    + `<span class="dv-nm">${name}</span>`
    + `<span class="dv-src"><span class="dv-st">${esc(source(x, t))}</span>${tags}</span>`
    + `<span class="dv-meta">${esc(age(x.at_ts, now))}<span class="dv-fc"> · ${esc(t("dv.files", { n: x.file_count }))}</span></span>`
    + `<span class="dv-acts">`
    + btn("delivCopy", "copy", t("dv.copy"), `data-id="${id}"`, t("dv.copyTip"))
    + btn("delivMark", "check", t("dv.seen"), `data-state="seen" data-ids="${ids}"`)
    + btn("delivMark", "circle-slash", t("dv.void"), `data-state="void" data-ids="${ids}"`)
    + `</span></div>${list}</div>`;
}

function bucketHtml(b: Bucket, t: T, now: number, allSeen: boolean): string {
  const ids = b.items.flatMap(idsOf).join(",");
  const btn = allSeen && b.items.length > 1
    ? `<button class="dv-btn dv-all" data-act="delivMark" data-state="seen" data-ids="${esc(ids)}" title="${esc(t("dv.allSeenTip", { n: b.items.length }))}">${esc(t("dv.allSeen"))}</button>` : "";
  return `<div class="dv-grp"><div class="dv-gh"${b.tip ? ` title="${esc(b.tip)}"` : ""}><span class="dv-gn">${esc(b.name)}</span>`
    + `<span class="dv-gc">${b.items.length}</span>${btn}</div>${b.items.map((x) => row(x, t, now)).join("")}</div>`;
}

/** 可收起的小段（「更早」「已结束的线」）：开合记在 webview 的 state（键 `dvSub`），这里一律画成收起，脚本按 state 打开。 */
function sub(key: string, label: string, tip: string, inner: string): string {
  return `<div class="dv-sub" data-dvsub="${key}"><button class="dv-sh" data-act="delivSub" data-k="${key}" aria-expanded="false" title="${esc(tip)}">`
    + `<i class="codicon codicon-chevron-right dv-chev"></i>${esc(label)}</button><div class="dv-sb">${inner}</div></div>`;
}

/** 点开的那一段。`now` 是epoch秒。没有可显示的内容时返回空串（webview 把段藏起来）。 */
export function renderDeliv(d: DeliveryBlock | undefined, t: T, now: number = Date.now() / 1000): string {
  if (!d) return "";
  const warns = [...(d.error ? [d.error] : []), ...(d.warnings || [])];
  const live = d.items.filter((x) => !x.ended);
  const fresh = live.filter((x) => now - x.at_ts <= OLDER_SEC);
  const older = live.filter((x) => now - x.at_ts > OLDER_SEC);
  const ended = d.items.filter((x) => x.ended);
  if (!d.items.length && !warns.length) return "";
  const indexedAt = d.index?.state === "ok" && typeof d.index.at === "number" && Number.isFinite(d.index.at)
    ? t("dv.indexAt", { at: new Date(d.index.at * 1000).toLocaleString() }) : "";
  const head = `<div class="dv-head"><span class="dv-ttl">${esc(t("dv.title"))}</span>`
    + `<span class="dv-cnt">${esc(d.pending > 0 ? t("dv.count", { n: d.pending }) : t("dv.empty"))}</span>`
    + (d.partial ? `<i class="codicon codicon-info dv-info" title="${esc(t("dv.partial", { at: indexedAt }))}"></i>` : "")
    + `<button class="dv-btn dv-x" data-act="delivToggle">${esc(t("dv.collapse"))}</button></div>`;
  const warnHtml = warns.length
    ? `<div class="dv-warn"><i class="codicon codicon-warning"></i>${esc(warns.length > 1 ? t("dv.warnMany", { n: warns.length, w: warns[0] }) : warns[0])}</div>` : "";
  const body = buckets(fresh, t).map((b) => bucketHtml(b, t, now, true)).join("");
  const olderHtml = older.length ? sub("older", t("dv.older", { n: older.length }), t("dv.olderTip"),
    buckets(older, t).map((b) => bucketHtml(b, t, now, true)).join("")) : "";
  const endedHtml = ended.length ? sub("ended", t("dv.ended", { n: ended.length }), t("dv.endedTip"),
    buckets(ended, t).map((b) => bucketHtml(b, t, now, true)).join("")) : "";
  return `<div class="dv-in">${head}${warnHtml}${body}${olderHtml}${endedHtml}</div>`;
}
