// 总台组「已了结的会话不折叠」第四次复发的回归闸，夹具是当晚的真实看板快照。
//
// 那次的根因在后端：总台读回报改用 `cat`，已读只有 `spawn-session.py read` 一个写入口，于是一份也没记上，
// 了结的会话全因「回报没读」摊开（总台段153行里99行）。0.54.9 让 `--done` / `--done-many` 顺手记已读，
// 写入那一半由 `scripts/test_done_marks_read.py` 钉住；这里钉前端这一半：拿真实形状的数据渲染，
// 0.64.0起，总台段只按没了结、在跑、例外字形、本窗口开着与搜索露出，不按回报是否已读。
// 再加一点结构余量（每条线的领头行，以及只剩一行、不值得收成「其余1个」的那行）。
//
// 夹具 `fixtures/desk-fold-1111.json.gz` 是补记已读之后的 `session_board.py --json` 输出，脱敏过：
// 标题、提问、回报正文换成占位，路径换成 /workspaces/demo，会话ID与状态字段原样保留。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";

import { installVscodeStub, TabInputWebview } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome, renderExpanded, prepareHandlerFixture } from "./_fixture";
import { UnreadStore, UnreadTracker } from "../unread";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

/** 不是 lanePinned 却照样露的行最多几行（领头行 + 收不成「其余N个」的单行）。这份快照实测6。 */
const STRUCT_SLACK = 6;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board: any = JSON.parse(zlib.gunzipSync(fs.readFileSync(
  path.join(findExtensionRoot(), "src", "test", "fixtures", "desk-fold-1111.json.gz"))).toString("utf8"));

/** 在夹具抓取的那一刻跑（取夹具里最新的 `mtime`）。`longIdle` 拿 `Date.now() - mtime` 比折叠天数，跟着真实时钟跑的话，
 *  夹具里的会话过了阈值会一个个被收起，计数随日期漂移：2026-11-22起「1115接手者」由89掉到88，与改动无关。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function atCapture(b: any, fn: () => void): () => void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const at = Math.max(...b.sessions.map((s: any) => s.mtime || 0)) * 1000;
  return () => {
    const real = Date.now;
    Date.now = () => at;
    try { fn(); } finally { Date.now = real; }
  };
}

function deskSids(html: string): string[] {
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [];
  const attr = (row: string, key: string) =>
    new RegExp(` ${key}="([^"]*)"`).exec(row.slice(0, row.indexOf(">")))?.[1];
  return rows.filter((r) => attr(r, "data-tree") === "desk").map((r) => attr(r, "data-sid") || "").filter(Boolean);
}

const closed = (s: any) => s.bucket === "done" || !!s.manual_done;   // eslint-disable-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function why(s: any): string[] {
  const r: string[] = [];
  if (ext.isBusyNow(s)) r.push("在跑");
  if (!closed(s) || ext.rowGlyph(s) !== "") r.push("在等你");
  if (ext.openHere(s)) r.push("本窗口开着");
  return r;
}

test("总台组只露事实需要的会话与结构余量（11-10真实快照）", atCapture(board, () => {
  const S = new Map(board.sessions.map((s: { session_id: string }) => [s.session_id, s]));
  const shown = deskSids(ext.renderTable(board));
  const bare = shown.filter((sid) => why(S.get(sid)).length === 0);
  const must = shown.length - bare.length;
  assert.ok(shown.length <= must + STRUCT_SLACK,
    `总台段露出${shown.length}行，要露的${must}行，没理由露的${bare.length}行：${bare.map((x) => x.slice(0, 8)).join(" ")}`);
  for (const sid of bare) assert.equal(ext.lanePinned(S.get(sid)), false);
  // 0.63.2露61行，0.64.0露57行；退役强制保留后，3条已了结的旧组长末棒按普通会话折叠，露54行。
  assert.equal(shown.length, 54);
  const retired = board.work.orch_digest.groups.map((g: any) => g.leader_last).filter(Boolean);
  assert.equal(retired.length, 3);
  for (const sid of retired) {
    assert.ok(closed(S.get(sid)) && !ext.lanePinned(S.get(sid)), sid);
    assert.ok(!shown.includes(sid), "已了结的旧身份不再强制展开");
  }
  const fold: Record<string, boolean> = {};
  for (const g of board.work.orch_digest.groups) fold[`rest:grp:${g.slug}`] = true;
  for (const s of board.sessions) for (const k of ["line", "lines", "run"]) fold[`${k}:${s.session_id}`] = true;
  const expanded = deskSids(renderExpanded(ext, board, fold));
  for (const sid of retired) assert.ok(expanded.includes(sid), "展开后仍能找到旧会话");
  const noReports = structuredClone(board);
  for (const s of noReports.sessions) s.report_state = "";
  assert.deepEqual(deskSids(ext.renderTable(noReports)), shown);
}));

test("用户截图里那19行已了结的，修完只剩没了结的那一行还露着", atCapture(board, () => {
  const shot = ["dbcafdc0", "b4fd7bf4", "da16d329", "00161787", "7869ef63", "0a6f96f7", "3e9893de", "a5ba5459",
    "4add8744", "44dbe6b5", "2b842bd3", "cd7ae868", "0d08b83d", "9bccfcd9", "1d1233cc", "7540303f", "d365c023",
    "36277a81", "57c0175c"];
  const shown = deskSids(ext.renderTable(board)).map((x) => x.slice(0, 8));
  assert.deepEqual(shot.filter((p) => shown.includes(p)), ["36277a81"]);
}));

// ——— 第五次复发：已了结却因「未读」摊开 ———
// 截图：Desk块下5个Codex评审会话已被 `--done-many` 标结束，扩展里还记着未读，`chainPinned` 的
// `chainAttention ⊇ showsUnread` 让它们照样露。修法是了结即已读：`updateUnread` 每帧清掉已了结会话的未读记录
// （判据 `unreadToClear`，只此一处）。夹具 `desk-fold-1115.json.gz` 是当天 `--json-full --sort mtime --window 0
// --top 500` 的快照，脱敏口径同上。这5个是流水线会话，所以另做一份去掉 `pipeline` 的变体，钉住判据不按会话类型。

const SHOT = ["85531e8a", "0b338fa1", "26764359", "10df44e8", "0c1229a0"];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rawBoard15: any = JSON.parse(zlib.gunzipSync(fs.readFileSync(
  path.join(findExtensionRoot(), "src", "test", "fixtures", "desk-fold-1115.json.gz"))).toString("utf8"));
const board15 = prepareHandlerFixture(rawBoard15);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const shotRows = (b: any): any[] => b.sessions.filter((s: { session_id: string }) => SHOT.includes(s.session_id.slice(0, 8)));

function tracker(): UnreadTracker {
  const box: { v: unknown } = { v: [] };
  return new UnreadTracker(new UnreadStore({
    get: <T>() => box.v as T,
    update: (_k: string, v: unknown) => { box.v = v; return Promise.resolve(); },
  }), 60000);
}

/** Desk段直属那一行「其余N个会话已了结」收了几个（英文桩：`N more closed sessions`）。 */
function directRest(html: string): number {
  const row = (html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || []).find((r) => / data-key="rest:orch:direct"/.test(r.slice(0, r.indexOf(">"))));
  return Number(/(\d+) more closed/.exec((row || "").replace(/<[^>]+>/g, " "))?.[1] ?? NaN);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function foldsAway(b: any, label: string): void {
  const tr = tracker();
  ext.setUnreadTracker(tr);
  try {
    const rows = shotRows(b);
    assert.equal(rows.length, 5);
    for (const s of rows) {
      assert.ok(s.manual_done && s.bucket === "done" && s.real_state === "TAKEOVER", `${label}：夹具形状同截图`);
      tr.mark(s.session_id, true);
    }
    const before = ext.renderTable(b);
    assert.deepEqual(SHOT.filter((p) => deskSids(before).map((x) => x.slice(0, 8)).includes(p)), [],
      `${label}：即使手动留下未读记录，5个已了结会话仍收着`);
    ext.updateUnread(b);
    for (const s of rows) assert.ok(!tr.isUnread(s.session_id), `${label}：了结即已读，记录清掉`);
    const after = ext.renderTable(b);
    assert.deepEqual(SHOT.filter((p) => deskSids(after).map((x) => x.slice(0, 8)).includes(p)), [], `${label}：一个都不露`);
    assert.equal(directRest(after), directRest(before), `${label}：清未读不改变露出，折叠数保持一致`);
    // 点开那一行，它们在各自的「整条线已了结」里（Codex线 → 评审），连这一层一起展开
    const fold: Record<string, boolean> = { "rest:orch:direct": true };
    for (const x of b.sessions) for (const k of ["line", "lines", "run"]) fold[`${k}:${x.session_id}`] = true;
    const open = deskSids(renderExpanded(ext, b, fold)).map((x) => x.slice(0, 8));
    assert.deepEqual(SHOT.filter((p) => open.includes(p)), SHOT, `${label}：点开那一行5个都在`);
  } finally {
    ext.setUnreadTracker(undefined);
  }
}

test("截图那5个已了结、记着未读的Codex评审会话，收进「其余N个会话已了结」（11-15真实快照）", atCapture(rawBoard15, () => {
  foldsAway(board15, "流水线");
}));

test("同5个改成人接手也照样收：了结即已读不看接手者", atCapture(rawBoard15, () => {
  const b = structuredClone(board15);
  for (const s of shotRows(b)) { s.pipeline = false; s.handler = "human"; }
  assert.deepEqual(ext.unreadToClear(shotRows(b), () => true).length, 5);
  assert.equal(shotRows(b).filter((s) => s.pipeline).length, 0, "只清流水线的旧判据对它们不生效");
  foldsAway(b, "人接手");
}));

test("了结后又有新动静：后端撤回了结，跑完重新记未读、不再被清，重新露出", atCapture(rawBoard15, () => {
  const b = structuredClone(board15);
  const s = shotRows(b)[0];
  s.pipeline = false;
  s.handler = "human";  // 回报后人继续交谈，后端交回人接手。
  const tr = tracker();
  ext.setUnreadTracker(tr);
  try {
    tr.mark(s.session_id, true);
    ext.updateUnread(b);
    assert.ok(!tr.isUnread(s.session_id));
    assert.ok(!deskSids(ext.renderTable(b)).includes(s.session_id), "了结时收着");
    s.in_host = true;
    s.cli_holder = "vscode";
    s.pid = 4242;
    ctl.tabGroups = [{ isActive: true, tabs: [{ label: s.title, isActive: false,
      input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") }] }];
    // 后端看到 transcript 比 ✓ 新（undone_if_active）：撤掉 ✓，bucket 回到 busy，跑完是 ready
    Object.assign(s, { manual_done: false, real_state: "", state: "RUN", bucket: "busy", cli_status: "busy", live: true });
    ext.updateUnread(b);
    assert.ok(deskSids(ext.renderTable(b)).includes(s.session_id), "在跑就露");
    Object.assign(s, { state: "TAKEOVER", bucket: "ready", cli_status: "idle", live: false });
    ext.updateUnread(b);
    assert.ok(tr.isUnread(s.session_id), "没了结，跑完照原规则记未读，不被清");
    assert.ok(deskSids(ext.renderTable(b)).includes(s.session_id), "重新露出");
    assert.equal(ext.dotSpec(s).cls, "dot unread");
  } finally {
    ctl.tabGroups = [];
    ext.setTabBindings(new Map());
    ext.setUnreadTracker(undefined);
  }
}));


test("1115接手者：旧判据89个待接手，按后端接手者补字段后3个", atCapture(rawBoard15, () => {
  assert.ok(rawBoard15.sessions.every((s: any) => s.handler === undefined));
  assert.equal(rawBoard15.sessions.filter((s: any) => s.virtual_group !== "headless" && ext.needRow(s)).length, 89,
    "改前按无头分组排除的判据");
  assert.equal(rawBoard15.sessions.filter(ext.needRow).length, 99, "旧后端缺字段按人处理，提醒宁多勿漏");
  const b = prepareHandlerFixture(rawBoard15);
  assert.equal(b.sessions.filter((s: any) => s.handler === "agent").length, 736);
  assert.equal(b.sessions.filter(ext.needRow).length, 3);
}));

test("1115总台段：只露五项事实与结构行，未读及回报不影响露出", atCapture(rawBoard15, () => {
  // 0.63.2原始帧露出98个会话行、138个总台行；0.64.0露95个会话行、135个总台行。
  const b = prepareHandlerFixture(rawBoard15);
  const shown = deskSids(ext.renderTable(b));
  const withoutReports = structuredClone(b);
  for (const s of withoutReports.sessions) s.report_state = "";
  assert.deepEqual(deskSids(ext.renderTable(withoutReports)), shown);
  const by = new Map<string, any>(b.sessions.map((s: any) => [s.session_id, s]));
  const bare = shown.filter(sid => why(by.get(sid)).length === 0);
  assert.equal(shown.length, 95, "由98降至95个会话行");
  assert.equal(bare.length, 0, "这份状态配置没有仅靠链头保留而露出的已了结会话");
  const rows = (ext.renderTable(b).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [])
    .filter((r: string) => / data-tree="desk"/.test(r.slice(0, r.indexOf(">"))));
  assert.equal(rows.length, 135, "含组头、收起行等结构行由138降至135");
  assert.equal(rows.filter((r: string) => !/ data-sid="/.test(r.slice(0, r.indexOf(">")))).length, 40,
    "95个符合露出事实的会话，加40个组头、链头与收起行");
}));
