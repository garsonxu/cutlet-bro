// 拍板清单：段头「待你决定N条」（0.47.0前叫「等你拍板N」）= 清单件数 + 新冒出来的（口径在 session_board.orch_digest），
// 点开的选单先列清单里的事、选了打开编排会话，再列没进清单的线与会话。
//
// 守四件事：① 有清单时选单的排法与每项打开什么，清单里的、看过的（asked）不再单列；② 没有清单照旧（asked 不看）；
// ③ 段头悬停写口径：件数、写的时刻、新冒出来几个；④ 文案中英两张表都有。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
ctl.config["weekTz"] = "Asia/Shanghai";
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

const ORCH = "d0000000-0000-4000-8000-00000000000d";
const ln = (o: object) => ({ kind: "line", head: "h", last: "l", title: "", work: "编排会话", report: "/p/handoffs/report-a.md",
  report_status: "", blocker: "", state: "decide", ...o });
const st = (o: object) => ({ sid: "s0000000-1", title: "", verdict: "等拍板", reason: "r", pending: "", judged_at: 1, tab: false, work: "", ...o });
const ask = (o: object) => ({ id: "a1", title: "", ask: "", options: [], recommend: "", sids: [], pr: null, ...o });

function digest(asks: object[] | null) {
  return {
    orch: ORCH,
    counts: { lines: 3, open: 3, decide: asks ? asks.length + 2 : 4, asks: asks ? asks.length : null, strays: 2 },
    lines: [ln({ title: "已在清单里的线", asked: true }), ln({ title: "新冒出来的线", report: "/p/handoffs/report-b.md", asked: false })],
    strays: [st({ title: "看过的会话", asked: true }), st({ sid: "s0000000-2", title: "新冒出来的会话", asked: false })],
    asks: asks ? { at: Date.UTC(2026, 9, 31, 2, 0) / 1000, orch: "old-orch", asks, seen: [] } : null,
  };
}

test("选单（0.26.0）：清单里的事在前、选了打开现任编排会话；看过的线与会话不再单列", () => {
  const picks = ext.decisionPicks(digest([
    ask({ id: "winnow", title: "WINNOW负责人", recommend: "选甲", sids: ["11111111", "22222222"] }),
    ask({ id: "pr2419", title: "PR #2419 收不收", ask: "成员PR", pr: 2419 }),
  ]));
  assert.deepEqual(picks.map((p: any) => [p.label, p.description, p.detail, p.report, p.sid, p.ask]), [
    ["WINNOW负责人", "on the list · 2 sessions", "recommended: 选甲", "", ORCH, "winnow"],
    ["PR #2419 收不收", "on the list · PR #2419", "成员PR", "", ORCH, "pr2419"],
    ["新冒出来的线", undefined, undefined, "/p/handoffs/report-b.md", undefined, undefined],
    ["新冒出来的会话", undefined, "r", "", "s0000000-2", undefined],
  ]);
  const noOrch = ext.decisionPicks({ ...digest([ask({ title: "x" })]), orch: "" });
  assert.equal(noOrch[0].sid, "old-orch", "摘要里没有现任时退回写清单的那个编排会话");
});

test("选单：没有清单照旧，asked 不看", () => {
  const picks = ext.decisionPicks(digest(null));
  assert.deepEqual(picks.map((p: any) => p.label), ["已在清单里的线", "新冒出来的线", "看过的会话", "新冒出来的会话"]);
  assert.ok(picks.every((p: any) => p.ask === undefined));
});

test("段头悬停：有清单时写件数、写的时刻（按 weekTz）、新冒出来几个；没有清单照旧", () => {
  const tip = ext.decideTip(digest([ask({ title: "一件" })]));
  assert.match(tip, /^1 items on the orchestrator's decision list \(written .*Oct 31.*10:00.*\), plus 2 awaiting decision/);
  assert.equal(ext.decideTip(digest(null)), ext.decideTip(undefined));
  assert.match(ext.decideTip(undefined), /^these lines/);
  assert.match(SRC, /data-act="orchDecide" title="\$\{esc\(decideTip\(dg\)\)\}"/, "段头用它");
});

test("文案：清单相关的键中英两张表都有", () => {
  for (const k of ["lane.decideTipAsks", "lane.decidePickAsks", "lane.askDesc", "lane.askDescPr", "lane.askRecommend"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
});

// —— 待决文件——
// 有待决文件时 asks 取自它（件另有 line、since），摘要另有 pending 一块与 counts.pending / fresh。
// 守：⑤ 选单第一行打开全文（Markdown 预览）、每件一行（描述写挂了几天与会话数/PR，详情写推荐，选了定位到 line，行尾按钮
// 打开编排会话），下半截照旧列新冒出来的线与会话；⑥ 段头悬停按等待在不在两种说；⑦ 没有待决文件时选单仍走 showQuickPick。
const DAY = 86400;
const HOME = process.env.HOME!;
const PEND = path.join(HOME, "priv", "handoffs", "pending-decisions.md");
fs.mkdirSync(path.dirname(PEND), { recursive: true });
fs.writeFileSync(PEND, "# 待你决定\n\n## 一\n\n## 二\n");
function pendDigest(o: Record<string, unknown> = {}) {
  const now = Date.now() / 1000;
  const d = digest([
    ask({ id: "weekly-cc", title: "周报要不要抄送社区群", recommend: "抄送", sids: ["11111111", "22222222"], line: 3, since: now - 3 * DAY - 60,
      group: "product" }),
    ask({ id: "pr7", title: "PR #7 收不收", ask: "成员PR", pr: 7, line: 9, since: null }),
    ask({ id: "fresh-one", title: "今天才挂的", recommend: "等", sids: [], line: 15, since: now - 600 }),
  ]);
  return { ...d,
    counts: { ...d.counts, decide: 5, asks: 3, pending: 3, fresh: 2 },
    asks: { ...d.asks!, pending: true },
    groups: [{ slug: "product", name: "官网与产品", status: "pilot", lines: 1, asks: 1, decide: 1, pending: 1, fresh: 0, bad: [] }],
    pending: { path: PEND, mtime: Date.UTC(2026, 10, 5, 2, 0) / 1000, errors: [], n_errors: 0, n_warnings: 0, config_error: "" },
    patrol: { waiting: true, on: true, last_check: now },
    ...o };
}
const tick = () => new Promise((r) => setImmediate(r));

test("待决文件的选单（0.47.0）：第一行打开全文，接着每件一行（挂了几天、组名、会话数/PR、推荐、行号、行尾按钮），再列新冒出来的", () => {
  const picks = ext.decisionPicks(pendDigest());
  assert.deepEqual(picks.map((p: any) => [p.label, p.description, p.detail, p.pend, p.line, p.sid, p.ask]), [
    ["Open the full to-decide file", "pending-decisions.md", undefined, "all", undefined, undefined, undefined],
    ["周报要不要抄送社区群", "官网与产品 · waiting 3 days · 2 sessions", "recommended: 抄送", "item", 3, ORCH, "weekly-cc"],
    ["PR #7 收不收", "PR #7", "成员PR", "item", 9, ORCH, "pr7"],
    ["今天才挂的", undefined, "recommended: 等", "item", 15, ORCH, "fresh-one"],
    ["新冒出来的线", undefined, undefined, undefined, undefined, undefined, undefined],
    ["新冒出来的会话", undefined, "r", undefined, undefined, "s0000000-2", undefined],
  ], "since 为空或不到一天不写挂了几天；没有会话也没有PR不写");
  assert.ok(picks.every((p: any) => p.pend !== "item" || p.path === PEND));
  assert.deepEqual(picks[1].buttons.map((b: any) => b.iconPath.id), ["link-external"]);
  assert.equal(picks[0].buttons, undefined, "第一行没有行尾按钮");
  const noOrch = ext.decisionPicks({ ...pendDigest(), orch: "", asks: { ...pendDigest().asks, orch: "" } });
  assert.deepEqual(noOrch[1].buttons, [], "摘要里没有编排会话：不给按钮");
  assert.equal(noOrch[1].sid, undefined);
});

test("待决文件的选单：组小签点开只列本组的件与线（第一行照旧是打开全文，件的描述不再写组名）；直管只列没归组的", () => {
  const dg = pendDigest();
  dg.lines = dg.lines.map((x: any, i: number) => (i === 1 ? { ...x, group: "product" } : x));
  assert.deepEqual(ext.decisionPicks(dg, "product").map((p: any) => [p.label, p.description]), [
    ["Open the full to-decide file", "pending-decisions.md"], ["周报要不要抄送社区群", "waiting 3 days · 2 sessions"], ["新冒出来的线", undefined]]);
  assert.deepEqual(ext.decisionPicks(dg, "__direct").map((p: any) => p.label), [
    "Open the full to-decide file", "PR #7 收不收", "今天才挂的", "新冒出来的会话"]);
});

test("待决文件的选单点开：第一行走 Markdown 预览，选一件在编辑器里打开并把光标与视野定到它的标题行，行尾按钮打开编排会话", async () => {
  ctl.reset();
  await ext.pickDecision(pendDigest());
  assert.equal(ctl.picks.length, 0, "不走 showQuickPick（接不住行尾按钮）");
  const qp = ctl.quickPicks[0];
  assert.ok(qp.shown && qp.matchOnDetail && qp.matchOnDescription);
  assert.match(qp.placeholder, /^file items jump to the item in the editor/);
  qp.accept(0);
  await tick();
  assert.ok(qp.hidden && qp.disposed);
  const pv = ctl.commands.find((c) => c.cmd === "markdown.showPreview");
  assert.equal((pv?.args[0] as { fsPath: string }).fsPath, PEND);
  assert.equal(ctl.docs.length, 0);

  await ext.pickDecision(pendDigest());
  ctl.quickPicks[1].accept(2);              // PR #7，标题在第9行
  await tick();
  assert.equal(ctl.docs.length, 1);
  assert.equal(ctl.docs[0].path, PEND);
  const ed = ctl.docs[0].editor;
  assert.deepEqual([ed.selection.start.line, ed.selection.start.character, ed.selection.end.line], [8, 0, 8]);
  assert.deepEqual(ed.revealed.map((r) => [r.range.start.line, r.type]), [[8, 3]], "AtTop：标题顶到视野最上面，正文跟在下面");

  ctl.docLines = 5;                          // 文件在两帧之间变短了：落到最后一行，不越界
  await ext.pickDecision(pendDigest());
  ctl.quickPicks[2].accept(3);
  await tick();
  assert.equal(ctl.docs[1].editor.selection.start.line, 4);
  ctl.docLines = 1000;

  await ext.pickDecision(pendDigest());
  const q3 = ctl.quickPicks[3];
  q3.trigger(1);
  await tick();
  assert.ok(q3.hidden);
  assert.ok(ctl.opened.includes(`vscode://Anthropic.claude-code/open?session=${ORCH}`), String(ctl.opened));
  assert.equal(ctl.docs.length, 2, "按钮不打开文件");

  await ext.pickDecision(pendDigest());
  ctl.quickPicks[4].accept(5);              // 新冒出来的游离会话：照旧打开会话
  await tick();
  assert.ok(ctl.opened.includes("vscode://Anthropic.claude-code/open?session=s0000000-2"));
});

test("待决文件的选单：文件不在了、或路径不在 handoffs/ 下，选了只说一句、不打开", async () => {
  ctl.reset();
  for (const p of [path.join(HOME, "priv", "handoffs", "gone.md"), path.join(HOME, "x.md")]) {
    if (p.endsWith("x.md")) fs.writeFileSync(p, "x");
    const dg = pendDigest({ pending: { ...pendDigest().pending, path: p } });
    await ext.pickDecision(dg);
    ctl.quickPicks[ctl.quickPicks.length - 1].accept(0);
    await tick();
    await ext.pickDecision(dg);
    ctl.quickPicks[ctl.quickPicks.length - 1].accept(1);
    await tick();
  }
  assert.equal(ctl.docs.length, 0);
  assert.ok(!ctl.commands.some((c) => c.cmd === "markdown.showPreview"));
  assert.deepEqual(ctl.warnings.map((w) => w.message), Array(4).fill("the decision file is gone"));
});

test("没有待决文件：选单照旧走 showQuickPick，没有「打开全文」那一行", async () => {
  ctl.reset();
  await ext.pickDecision(digest([ask({ id: "a", title: "清单里那件" })]));
  assert.equal(ctl.quickPicks.length, 0);
  assert.deepEqual(ctl.picks[0].map((p) => p.label), ["清单里那件", "新冒出来的线", "新冒出来的会话"]);
  assert.ok(ext.decisionPicks(digest(null)).every((p: any) => p.pend === undefined && p.buttons === undefined));
  // 摘要里有 pending 一块却没有 counts.pending（不该出现的半份）：也当没有待决文件
  const half = { ...pendDigest(), counts: { lines: 3, open: 3, decide: 4, asks: 3 } };
  assert.equal(ext.pendingOf(half), undefined);
  assert.ok(ext.decisionPicks(half).every((p: any) => p.pend === undefined));
});

test("段头悬停（0.47.0）：有待决文件时写文件里几件与改过的时刻；新冒出来的按等待在不在两种说，0条不写", () => {
  const w = ext.decideTip(pendDigest());
  assert.match(w, /^3 items in the decision file \(changed .*Nov 5.*10:00.*\); 2 more turned up that the orchestrator looks at first\. The file's items come first/);
  const away = ext.decideTip(pendDigest({ patrol: { waiting: false, on: true, last_check: 0 } }));
  assert.match(away, /^3 items in the decision file \(changed [^)]*\); 2 more awaiting a decision turned up \(the orchestrator is not waiting, so they count toward the 5\)\./);
  const none = ext.decideTip(pendDigest({ counts: { lines: 3, open: 3, decide: 3, asks: 3, pending: 3, fresh: 0 } }));
  assert.match(none, /^3 items in the decision file \(changed [^)]*\)\. The file's items/);
  ctl.language = "zh-cn";
  try {
    assert.match(ext.decideTip(pendDigest()), /^待决文件里3件（.*改过）；另有2条等编排会话先看。/);
    assert.match(ext.decideTip(pendDigest({ patrol: undefined })), /；另有2条新冒出来的等拍板（编排会话不在岗，一并算进5条）。/);
    assert.match(ext.decideTip(digest([ask({ title: "一件" })])), /^编排会话整理的拍板清单1件/, "没有待决文件：旧文案");
  } finally { ctl.language = "en"; }
});

test("文案：待决文件相关的键中英两张表都有", () => {
  for (const k of ["lane.decideTipPending", "lane.freshWait", "lane.freshAway", "lane.decidePickPending", "lane.pendOpenAll",
    "lane.pendAge", "lane.pendSess", "lane.pendPr", "lane.pendAnswer", "lane.pendBad", "lane.pendMissing",
    "lane.grpDecideTipPending"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
  assert.match(SRC, /"lane\.decide": "待你决定\{n\}条"/);
  assert.match(SRC, /"lane\.decide": "\{n\} to decide"/);
});
