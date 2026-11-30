// 0.51.0：摘要归组、待决口径不变；总台共用一张归属车道图。
// 0.53.0：总台不再是表里的一行，而是固定头部里的抬头（renderTable 之后立刻读 ext.renderedDesk()）；
// 节点行（事务组、直管、plan头）的「N未结 · N在跑」写进上下文列 td.nd-stat，没开上下文列时退回标题格。
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `ogsid${n}`, title: `og${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work?: any) => ({ usage: null, wsl: null, sessions, work });
const closed = { bucket: "done", manual_done: false };
const at = (html: string, title: string) => html.indexOf(`class="title-txt">${title}<`);
const has = (html: string, title: string) => at(html, title) >= 0;
const trAt = (html: string, i: number) => html.slice(html.lastIndexOf("<tr", i), html.indexOf(">", i) + 1);

/** 编排会话D接力到D2；D2派出组内接力L1 → L2 → L3（L1、L2已了结）、组里的线A、直管的线B；A派出A2（没有归属，
 * 后端的线不收它）；A2 派出 C（归编排会话，父不归编排会话 → 后端当一条直管线的线头）；D 派 P1 做 （P2 接力）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function world(dg: Record<string, any> = {}): { s: Record<string, any>; work: any; all: any[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, ...o }); };
  mk("D", { work_item: "编排会话" });
  mk("P1", { branch_of: s.D.session_id, work_item: "plan 284" });
  mk("P2", { chain_parent: s.P1.session_id, work_item: "plan 284" });
  mk("D2", { chain_parent: s.D.session_id, work_item: "编排会话" });
  mk("L1", { branch_of: s.D2.session_id, work_item: "编排会话", ...closed });
  mk("L2", { chain_parent: s.L1.session_id, work_item: "编排会话", ...closed });
  mk("A", { branch_of: s.D2.session_id, work_item: "编排会话" });
  mk("B", { branch_of: s.D2.session_id, work_item: "编排会话" });
  mk("A2", { branch_of: s.A.session_id });
  mk("C", { branch_of: s.A2.session_id, work_item: "编排会话" });
  mk("L3", { chain_parent: s.L2.session_id, work_item: "编排会话" });
  mk("other", {});
  const id = (k: string) => s[k].session_id;
  const ln = (o: object) => ({ kind: "line", work: "编排会话", title: "", report: "", report_status: "", blocker: "", state: "running", group: "", ...o });
  const work = {
    root: "/p", orch_chain: [id("D"), id("D2")],
    items: [
      { id: "编排会话", title: "", members: ["D", "D2", "L1", "L2", "L3", "A", "B", "C"].map(id), current: id("D2"), under_orch: false, takeovers: [] },
      { id: "plan 284", title: "284 · 会话图", members: ["P1", "P2"].map(id), current: id("P2"), under_orch: true, takeovers: [] },
    ],
    orch_digest: {
      lines: [
        ln({ head: id("L1"), last: id("L3"), members: ["L1", "L2", "L3"].map(id), group: "product" }),
        ln({ head: id("A"), last: id("A"), members: [id("A")], group: "product", state: "decide" }),
        ln({ head: id("B"), last: id("B"), members: [id("B")] }),
        ln({ head: id("C"), last: id("C"), members: [id("C")] }),
        ln({ kind: "plan", head: id("P1"), last: id("P2"), members: ["P1", "P2"].map(id), work: "plan 284", state: "closed" }),
      ],
      counts: { lines: 5, open: 4, decide: 1 },
      groups: [
        { slug: "product", name: "官网与产品", status: "pilot", lines: 2, asks: 0, decide: 1, bad: [] },
        { slug: "tools", name: "工具链运维", status: "pilot", lines: 0, asks: 0, decide: 0, bad: ["name"] },
      ],
      ...dg,
    },
  };
  return { s, work, all: Object.values(s) };
}
/** 编排会话段（段头到下一段的组头之前）。 */
const orchPart = (html: string) => html.slice(html.lastIndexOf("<tr", html.indexOf('data-lk="group"')), html.indexOf('data-gid="__ungrouped"'));
/** 渲染并取抬头：必须紧跟 renderTable，下一次渲染就换掉了。 */
const deskOfBoard = (b: unknown): string => { ext.renderTable(b); return ext.renderedDesk(); };
const unesc = (x: string) => x.replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** 抬头里总台名（.dh-nm）的悬停：第一行是总台说明，其余是分引擎汇总（金额不跨引擎相加）。 */
const deskTip = (desk: string): string => unesc(/<span class="dh-nm" title="([^"]*)"/.exec(desk)![1]);
/** 临时改显示的列再渲染：columns=[] 没有上下文列，节点行的统计退回标题格；["ctx"] 才有 td.nd-stat。 */
const withCols = <T,>(cols: string[], fn: () => T): T => {
  const old = ctl.config["columns"];
  ctl.config["columns"] = cols;
  try { return fn(); } finally { ctl.config["columns"] = old; }
};

test("没有组：groups 为空、旧脚本没有 groups，编排会话段与没有这一项时一字不差，不画组节点，总台直管照画", () => {
  const { work, all } = world();
  const { groups: _g, ...old } = work.orch_digest;
  const base = ext.renderTable(board(all, { ...work, orch_digest: old }));
  assert.equal(ext.renderTable(board(all, { ...work, orch_digest: { ...old, groups: [] } })), base);
  assert.doesNotMatch(base, /data-ogrp="(product|tools)"/, "没有组节点");
  assert.match(base, /data-ogrp="__direct"/, "总台直管一律画（0.52.0，plan 401 §2 规则4）：没有事务组配置也是总台→直管→内容，语法只有一种");
  for (const k of ["L3", "A", "B", "C"]) assert.ok(has(orchPart(base), k), `${k} 照旧在编排会话树里`);
});

test("有组：动态组节点顺序；根和所有成员共用块号，归属边跨组连接", () => {
  const { s, work, all } = world();
  const html = orchPart(ext.renderTable(board(all, work)));
  const hp = html.indexOf('data-ogrp="product"'), ht = html.indexOf('data-ogrp="tools"');
  assert.ok(hp > 0 && hp < ht && ht < at(html, "B"));
  for (const k of ["L3", "A"]) {
    const row = trAt(html, at(html, k));
    assert.ok(at(html, k) > hp && at(html, k) < ht);
    assert.match(row, /data-gid="__orch"/);
    assert.match(row, /data-lp="orch:group:product" data-le="membership"/);
    assert.match(row, /--lane:1;--gut:1/, "0.53.0：组下的线车道1（组头是0）");
  }
  // A派出的A2是主题子树里A的孩子，往右一道
  const a2 = trAt(html, at(html, "A2"));
  assert.ok(at(html, "A2") > at(html, "A") && at(html, "A2") < ht);
  assert.match(a2, new RegExp(`data-lp="${s.A.session_id}" data-le="membership"`));
  assert.match(a2, /--lane:2;--gut:2/);
  assert.ok(at(html, "L3") < at(html, "A"));
  assert.ok(!has(html, "L1") && !has(html, "L2"));
  const hd = html.indexOf('data-ogrp="__direct"');
  assert.ok(hd > ht && hd < at(html, "B"), "总台直管排在所有组后面，B、C在它下面");
  for (const k of ["B", "C"]) assert.match(trAt(html, at(html, k)), /data-lp="orch:group:__direct" data-le="membership"/);
  assert.ok(!has(html, "D") && !has(html, "D2"));
  assert.doesNotMatch(html, /lane-proj/);
  assert.equal(new Set([...html.matchAll(/data-lb="([^"]+)"/g)].map((m) => m[1])).size, 1);
  const G = ext.laneGraph(all);
  const GO = ext.orchGroupOf(ext.laneOrch(work, G), G, work.orch_digest);
  assert.deepEqual([...GO.of.entries()].map(([sid, g]) => [all.find((x) => x.session_id === sid).title, g]).sort(),
    [["A", "product"], ["A2", "product"], ["L1", "product"], ["L2", "product"], ["L3", "product"]]);
  assert.ok(!GO.of.has(s.C.session_id));
});

test("父在组里、自己是直管线头的会话在直管里另起一棵树；组名不在 groups 里的线留在直管", () => {
  const { work, all } = world();
  const html = orchPart(ext.renderTable(board(all, work)));
  assert.equal(html.split('class="title-txt">C<').length - 1, 1, "C 只画一次");
  const lines = work.orch_digest.lines.map((x: { group: string }, i: number) => (i === 1 ? { ...x, group: "gone" } : x));
  const h2 = orchPart(ext.renderTable(board(all, { ...work, orch_digest: { ...work.orch_digest, lines } })));
  assert.match(trAt(h2, at(h2, "A")), /data-lp="orch:group:__direct"/, "未知组回总台直管");
  assert.ok(at(h2, "A2") > h2.indexOf('data-ogrp="__direct"'), "A2跟着A在直管里");
});

test("组行写组名、在办线数、金额、待决与告警；原生title只有组名与折叠提示", () => {
  const { s, work, all } = world();
  s.L3.cost_usd = 0.25;
  const html = orchPart(withCols(["ctx"], () => ext.renderTable(board(all, work))));
  const p = rowOf(html, 'data-ogrp="product"');
  assert.doesNotMatch(p, /data-og-info/, "不再有自造浮层的数据属性");
  assert.doesNotMatch(SRC, /groupInfo|og-popover|data-og-info/, "浮层的标记、样式、脚本都删干净");
  // 与会话行同一做法：原生 title（会话行写在 td.title，组行写在整行 tr 上，同样不带任何脚本、样式），出现时机、位置、消失方式都归浏览器
  const tip = /^<tr[^>]* title="([^"]*)"/.exec(p)![1].replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  assert.equal(tip.split("\n").length, 2, "两行：组名与折叠提示");
  assert.match(tip, /^Work group "官网与产品"\n/);
  assert.ok(tip.endsWith("Click (or press Enter / Space) to collapse or expand"));
  assert.doesNotMatch(p.slice(p.indexOf(">") + 1), /<td class="lh-title"[^>]*title=/, "标题格自己不再带title，整行只有一处");
  assert.doesNotMatch(tip, /Click to open|<a |href|leader|CC 5 sessions|\$0\.25|Only recorded costs/, "只留组名与折叠提示");
  const visible = p.slice(p.indexOf(">") + 1);
  assert.match(visible, /<span class="lh-nm">官网与产品<\/span>/);
  assert.match(visible, /<td class="num ctx nd-stat" title="2 open \u00b7 1 running\nCC 5 sessions \$0\.25"><span class="lh-meta">2 open \u00b7 1 running<\/span><\/td>/, "组内全部线计入统计");
  assert.doesNotMatch(visible.slice(0, visible.indexOf("nd-stat")), /class="lh-meta">/, "统计不在标题格里");
  assert.match(visible, /data-group="product"[^>]+>1 to decide/);
  assert.doesNotMatch(visible, /lh-lead|lead-dot|lead-st|og-nolead|data-act="openLink"/);
  assert.match(visible, /<span class="engine-summary" title="CC 5 sessions \$0\.25\n[^"]*Only recorded costs are summed[^"]*">CC 5 sessions \$0\.25<\/span>/s);
  assert.doesNotMatch(visible, /leader|lh-graph|lh-foldall/);
  const tools = rowOf(html, 'data-ogrp="tools"');
  assert.doesNotMatch(tools, /og-nolead|leader/);
  assert.doesNotMatch(tools, /lh-now/);
  assert.match(tools, /og-bad.*group config problem: name/);
  const groups = work.orch_digest.groups.map((g: any) => { const { decide: _d, ...o } = g; return { ...o, asks: 2 }; });
  assert.match(ext.renderTable(board(all, { ...work, orch_digest: { ...work.orch_digest, groups } })), /data-group="product" title="[^"]+">2 to decide</);
});

test("真实快照：组内在办线、在跑数、分引擎金额和待决保持", () => {
  // desk-fold-1111的脱敏真实快照，旧组长均已了结。改前改后各组的在办、在跑、引擎金额与待决逐组相等；
  // 这是仓库历史夹具的验证，不代表11-17现场数据。
  const b = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(findExtensionRoot(), "src", "test", "fixtures", "desk-fold-1111.json.gz"))).toString());
  const expected = [
    ["app", "24 open · 5 running", "CC 134 sessions $319.04 · Codex 73 sessions $18.93 · own ≈$70.80", 0],
    ["platform", "12 open · 1 running", "CC 155 sessions $77.12 · Codex 31 sessions $8.55 · own ≈$15.69", 0],
    ["product", "3 open · 1 running", "CC 58 sessions $10.42 · Codex 2 sessions $0.56 · own ≈$0.78", 0],
    ["site", "7 open · 2 running", "CC 30 sessions $53.68 · Codex 1 session $0.24 · own ≈$1.01", 0],
    ["__direct", "19 open", "CC 659 sessions $67.55 · Codex 16 sessions $2.21 · own ≈$2.83", 3],
  ] as const;
  const old = ctl.config.locale;
  ctl.config.locale = "en";
  try {
    const html = withCols(["ctx", "cost"], () => ext.renderTable(b));
    for (const [slug, stats, money, decide] of expected) {
      const row = rowOf(html, `data-ogrp="${slug}"`);
      assert.ok(row.includes(`<span class="lh-meta">${stats}</span>`), slug);
      assert.ok(row.includes(`>${money}</span>`), slug);
      assert.equal(chipN(row), decide, slug);
    }
  } finally { ctl.config.locale = old; }
});

test("拍板选单（0.41.0）：组段头的只列本组（清单里的件与等拍板的线，不列游离会话）；段头那一个列全部、归了组的写组名", () => {
  const dg = {
    orch: "orch0000-x", counts: { lines: 2, open: 2, decide: 4, asks: 2 },
    groups: [{ slug: "product", name: "官网与产品", status: "pilot", lines: 1, asks: 1, decide: 2, bad: [] }],
    asks: { at: 1, orch: "orch0000-x", seen: [], asks: [
      { id: "a1", title: "组里那件", ask: "", options: [], recommend: "", sids: ["11111111"], pr: null, group: "product" },
      { id: "a2", title: "直管那件", ask: "", options: [], recommend: "", sids: [], pr: 7 }] },
    lines: [
      { kind: "line", head: "h1", last: "h1", title: "组里的线", work: "编排会话", report: "/p/handoffs/report-g.md", report_status: "",
        blocker: "", state: "decide", asked: false, group: "product" },
      { kind: "line", head: "h2", last: "h2", title: "直管的线", work: "编排会话", report: "/p/handoffs/report-d.md", report_status: "",
        blocker: "", state: "decide", asked: false, group: "" }],
    strays: [{ sid: "s0000000-1", title: "游离", verdict: "等拍板", reason: "r", pending: "", judged_at: 1, tab: false, work: "", asked: false }],
  };
  const all = ext.decisionPicks(dg);
  assert.deepEqual(all.map((p: { label: string; description?: string }) => [p.label, p.description]), [
    ["组里那件", "官网与产品 · on the list · 1 sessions"], ["直管那件", "on the list · PR #7"],
    ["组里的线", "官网与产品"], ["直管的线", undefined], ["游离", undefined]]);
  const mine = ext.decisionPicks(dg, "product");
  assert.deepEqual(mine.map((p: { label: string; description?: string }) => [p.label, p.description]), [
    ["组里那件", "on the list · 1 sessions"], ["组里的线", undefined]]);
  assert.match(SRC, /vscode\.postMessage\(\{ action: "orchDecide", group: act\.getAttribute\("data-group"\) \|\| undefined \}\)/, "webview 带上组");
  assert.match(SRC, /pickDecision\(lastBoard\.work\?\.orch_digest, typeof msg\.group === "string" && msg\.group \? msg\.group : undefined\)/, "宿主照传");
});

test("中英组行只显示组本身的信息，组里的线保留", () => {
  const { s, work, all } = world();
  work.orch_digest.groups[1] = { ...work.orch_digest.groups[1], bad: [], lines: 1 };
  work.orch_digest.lines.find((x: any) => x.head === s.B.session_id)!.group = "tools";
  const old = ctl.language;
  try {
    for (const language of ["en", "zh-cn"]) {
      ctl.language = language;
      const html = orchPart(ext.renderTable(board(all, work)));
      const head = rowOf(html, 'data-ogrp="tools"');
      assert.match(head, /<span class="lh-nm">工具链运维<\/span>/);
      assert.doesNotMatch(head, /组长|总台直管|leader|managed by the desk/);
      assert.doesNotMatch(head, /og-nolead|og-bad|codicon-warning|lh-now/);
      assert.match(trAt(html, at(html, "B")), /data-lp="orch:group:tools"/, "直管组成员仍归本组");
    }
  } finally { ctl.language = old; }
});

test("文案：事务组小段的键中英两张表都有，退役签的键已删除", () => {
  assert.doesNotMatch(SRC, /"lane\.(?:grpLead|lead|noLead|orchLead)/);
  for (const k of ["lane.grpTip", "lane.grpDecideTip", "lane.grpBad", "lane.sentBy", "lane.relayFrom",
    "lane.segRun", "lane.restOpen", "lane.restOpenTip"]) {
    const c = SRC.split(`"${k}":`).length - 1;
    assert.equal(c, 2, `${k} 应在中英两张表里各出现一次，实际 ${c} 次`);
  }
});

test("小段头可收起（0.44.0）：整行是按钮（键 ogrp:<段>），段里每一行带段键；plan块里的行先带块键、再带所在组的键，小段头自己不带自己的键", () => {
  const { work, all } = world();
  const html = orchPart(ext.renderTable(board(all, work)));
  const rows = [...html.matchAll(/<tr\b[^>]*>/g)].map((m) => m[0]);
  const heads = rows.filter((r) => /\borch-grp\b/.test(r));
  assert.deepEqual(heads.map((r) => /data-ogk="([^"]+)"/.exec(r)?.[1]), ["ogrp:product", "ogrp:tools", "ogrp:__direct", "ogrp:plan-plan-284"]);
  for (const h of heads) {
    assert.match(h, /data-act="toggleOgrp"/);
    assert.match(h, /role="button" tabindex="0" aria-expanded="true"/);
    // 组与直管头不带段键；plan头是组或直管里的一行，带所在节点的键，不带自己的
    if (/\borch-plan\b/.test(h)) assert.equal(/data-ogm="([^"]+)"/.exec(h)?.[1], "ogrp:__direct");
    else assert.doesNotMatch(h, /data-ogm=/);
  }
  let seg = "";
  for (const r of rows) {
    assert.doesNotMatch(r, /lane-orchhdr/, "表里没有总台根行（0.53.0）");
    const k = /data-ogk="([^"]+)"/.exec(r);
    if (k) { if (!/\borch-plan\b/.test(r)) seg = k[1]; continue; }
    const m = (/data-ogm="([^"]+)"/.exec(r)?.[1] || "").split(" ");
    assert.equal(m[m.length - 1], seg, "每一行最后一个键是它所在节点的键");
    if (/data-lp="orch:plan:plan 284"/.test(r)) assert.equal(m[0], "ogrp:plan-plan-284", "plan块里的行先带块键");
  }
  assert.match(html, /class="codicon codicon-chevron-down og-chev"/);
});

test("等外部（0.44.0）：组里与直管里回报「等外部」的线收成段尾一行「等外部N条」，默认收着；展开后是这几条线，再点收回", () => {
  const { work, all } = world();
  const lines = work.orch_digest.lines.map((x: { head: string; state: string }, i: number) =>
    (i === 1 || i === 2 ? { ...x, state: "waiting" } : x));     // A（官网与产品）、B（直管）
  const w2 = { ...work, orch_digest: { ...work.orch_digest, lines } };
  const html = orchPart(ext.renderTable(board(all, w2)));
  for (const k of ["A", "A2", "B"]) assert.ok(!has(html, k), `${k} 收进了「等外部」那一行`);
  for (const k of ["L3", "C"]) assert.ok(has(html, k), `${k} 不是等外部，照旧露着`);
  const wp = html.indexOf('data-key="wait:product"'), wd = html.indexOf('data-key="wait:__direct"');
  assert.ok(wp > html.indexOf('data-ogrp="product"') && wp < html.indexOf('data-ogrp="tools"'), "官网与产品的那一行在本组段尾");
  assert.ok(wd > at(html, "C"), "未归组等待行在主干末尾");
  assert.match(trAt(html, wp), /class="wait-head folded" data-act="laneFold" data-key="wait:product" data-open="1"/);
  assert.match(html.slice(wp, html.indexOf("</tr>", wp)), /1 waiting on others/);
  assert.match(html, /data-ogrp="__direct"/, "总台直管的头在，等外部那一行挂在它下面");
  ext.setLaneFold({ "wait:product": true, "wait:__direct": true });
  try {
    const open = orchPart(ext.renderTable(board(all, w2)));
    const desk = ext.renderedDesk();
    for (const k of ["A", "B"]) assert.ok(has(open, k), `展开后 ${k} 露出来`);
    assert.ok(at(open, "A") > open.indexOf('data-key="wait:product"') && at(open, "B") > open.indexOf('data-key="wait:__direct"'));
    assert.match(trAt(open, open.indexOf('data-key="wait:product"')), /data-open="0"/);
    assert.match(desk, /data-act="laneFoldAll" data-keys="[^"]*wait:__direct/, "总台抬头的收起按钮包含等待键");
  } finally { ext.setLaneFold({}); }
});

test("小段头的计数与直管的小签（0.44.0）：没了结、在跑几条；直管的待你决定 = 段头那一个减去各组的，点开只列直管的", () => {
  const { work, all } = world({ counts: { lines: 5, open: 4, decide: 3 } });
  const html = orchPart(withCols(["ctx"], () => ext.renderTable(board(all, work))));
  const desk = ext.renderedDesk();
  const row = (sel: string) => { const i = html.indexOf(sel); return html.slice(html.lastIndexOf("<tr", i), html.indexOf("</tr>", i)); };
  assert.match(row('data-ogrp="tools"'), /<td class="num ctx nd-stat" title="0 open"><span class="lh-meta">0 open<\/span><\/td>/);
  assert.match(desk, />3 to decide</);
  // 总台直管（0.52.0 恢复）：线 B、C 与 （摘要里已了结）三个条目，B、C没了结且在跑；待你决定 = 段头3 - 官网与产品1 = 2
  assert.match(row('data-ogrp="__direct"'), /<td class="num ctx nd-stat" title="2 open \u00b7 2 running(\n[^"]*)?"><span class="lh-meta">2 open \u00b7 2 running<\/span><\/td>/);
  assert.match(row('data-ogrp="__direct"'), /data-group="__direct"[^>]+>2 to decide</);
  const dg = { counts: { lines: 1, open: 1, decide: 3, asks: 2 },
    groups: [{ slug: "product", name: "官网与产品", status: "pilot", lines: 1, asks: 1, decide: 1, bad: [] }],
    asks: { at: 1, orch: "o", seen: [], asks: [
      { id: "a1", title: "组里那件", ask: "", options: [], recommend: "", sids: [], pr: null, group: "product" },
      { id: "a2", title: "直管那件", ask: "", options: [], recommend: "", sids: [], pr: 7 }] },
    lines: [{ kind: "line", head: "h2", last: "h2", title: "直管的线", work: "编排会话", report: "/p/handoffs/report-d.md",
      report_status: "", blocker: "", state: "decide", asked: false, group: "gone" }],
    strays: [{ sid: "s0000000-1", title: "游离", verdict: "等拍板", reason: "r", pending: "", judged_at: 1, tab: false, work: "", asked: false }] };
  assert.deepEqual(ext.decisionPicks(dg, "__direct").map((x: { label: string }) => x.label), ["直管那件", "直管的线", "游离"],
    "直管：没归组的件、组名不在名单里的线、游离会话");
});

// —— 待决文件——
// 有待决文件时摘要另出 counts.pending / fresh、各组 pending / fresh 与 pending 那一块；扩展恒取pending，新冒出来的另显+N。
// 这份数据：待决文件3件（官网与产品1件、直管2件），新冒出来2条（官网与产品1条、直管1条），decide = 5。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pendWorld(waiting: boolean | undefined, pending: Record<string, any> = {}, counts: Record<string, number> = {}) {
  const base = world().work.orch_digest;
  const [product, tools] = base.groups;
  return world({
    counts: { lines: 5, open: 4, decide: 5, asks: 3, pending: 3, fresh: 2, ...counts },
    groups: [{ ...product, asks: 1, decide: 2, pending: 1, fresh: 1 }, { ...tools, asks: 0, decide: 0, pending: 0, fresh: 0 }],
    asks: { at: 1, orch: "", seen: [], pending: true, asks: [] },
    pending: { path: "/p/handoffs/pending-decisions.md", mtime: 1, errors: [], n_errors: 0, n_warnings: 0, config_error: "", ...pending },
    ...(waiting === undefined ? {} : { patrol: { waiting, on: true, last_check: Date.now() / 1000 } }),
  });
}
const rowOf = (html: string, sel: string) => { const i = html.indexOf(sel); return html.slice(html.lastIndexOf("<tr", i), html.indexOf("</tr>", i)); };
const chipN = (row: string) => { const m = /class="lane-decide"[^>]*>(\d+) to decide</.exec(row); return m ? Number(m[1]) : 0; };

test("待决文件（0.47.0）：等待挂着时段头显示文件里的件数，组小签显示本组的件数，未归组待决仍由总台选单承载；新冒出来的写进悬停", () => {
  const { work, all } = pendWorld(true);
  const html = orchPart(ext.renderTable(board(all, work)));
  assert.equal(chipN(ext.renderedDesk()), 3, "抬头：pending 3，不是 decide 5");
  assert.equal(chipN(rowOf(html, 'data-ogrp="product"')), 1, "官网与产品：本组 pending 1");
  assert.doesNotMatch(rowOf(html, 'data-ogrp="tools"'), /lane-decide/, "工具链运维：0 不画");
  assert.equal(chipN(rowOf(html, 'data-ogrp="__direct"')), 2, "总台直管：段头3 - 各组1 = 2（0.52.0 起未归组待决也写在直管头上，总台选单照旧列全部）");
  assert.match(rowOf(html, 'data-ogrp="product"'),
    /title="1 to decide in this group: its 1 items in the decision file; Lines or sessions awaiting a decision: 1\. These are not yet in the decision file; the orchestrator handles them first, outside the decision count\. Opens/);
  assert.doesNotMatch(html, /lane-pend-bad/, "没有校验错：不画告警图标");
});

test("待决文件：等待不在或没有巡检插件时仍取pending，事务组与直管同口径", () => {
  for (const w of [false, undefined]) {
    const { work, all } = pendWorld(w);
    const html = orchPart(ext.renderTable(board(all, work)));
    assert.equal(chipN(ext.renderedDesk()), 3, `抬头pending（patrol.waiting=${w}）`);
    assert.equal(chipN(rowOf(html, 'data-ogrp="product"')), 1);
    assert.equal(chipN(rowOf(html, 'data-ogrp="__direct"')), 2, `直管=段头3-官网与产品1（patrol.waiting=${w}）`);
  }
});

test("没有待决文件：等待挂着也照旧用 decide（counts.pending 不是数字），悬停是旧文案、不画告警", () => {
  const { work, all } = world({ counts: { lines: 5, open: 4, decide: 3 }, patrol: { waiting: true, on: true, last_check: Date.now() / 1000 } });
  const html = orchPart(ext.renderTable(board(all, work)));
  assert.equal(chipN(ext.renderedDesk()), 3);
  assert.equal(chipN(rowOf(html, 'data-ogrp="product"')), 1);
  assert.equal(chipN(rowOf(html, 'data-ogrp="__direct"')), 2);
  assert.match(rowOf(html, 'data-ogrp="product"'), /title="1 to decide in this group: its items on the decision list/);
  assert.doesNotMatch(html, /lane-pend-bad|decision file/);
  assert.equal(ext.decideByPending(work.orch_digest), false);
});

test("待决文件校验报错：段头小签后面一个告警图标（警告色），悬停写第一条错；N为0、小签不画时照样画；orch-brief.json 写坏也算", () => {
  const bad = { errors: ["第5行缺id", "第9行缺「推荐」"], n_errors: 2 };
  const { work, all } = pendWorld(true, bad, { pending: 0, fresh: 0, decide: 0, asks: 0 });
  const h = deskOfBoard(board(all, work));
  assert.doesNotMatch(h, /lane-decide/, "N为0：小签不画");
  assert.match(h, /<i class="codicon codicon-warning lane-pend-bad" data-act="openPending" title="errors in the decision file: 2; the first: 第5行缺id\. Click to open the file"><\/i>/);
  assert.ok(h.indexOf("lane-pend-bad") < h.indexOf("lane-patrol"), "在小签之后、等待开关之前");
  const w2 = pendWorld(true, bad);
  const h2 = deskOfBoard(board(w2.all, w2.work));
  assert.ok(h2.indexOf("lane-decide") >= 0 && h2.indexOf("lane-decide") < h2.indexOf("lane-pend-bad"), "N>0：紧跟在小签后面");
  const w3 = pendWorld(true, { config_error: "tz 认不出：'Mars/Base'" });
  assert.match(deskOfBoard(board(w3.all, w3.work)),
    /lane-pend-bad" data-act="openPending" title="errors in the decision file: 1; the first: orch-brief\.json：tz 认不出：'Mars\/Base'\./);
  assert.match(SRC, /#board tr\.orch-grp \.og-bad \{[^}]*color: var\(--vscode-editorWarning-foreground/, "组配置错的写法");
  assert.match(SRC, /\.lane-pend-bad \{[^}]*color: var\(--vscode-editorWarning-foreground, #cca700\)/, "同色");
  assert.match(SRC, /if \(a === "openPending"\) \{ vscode\.postMessage\(\{ action: "openPending" \}\); return; \}/, "webview 只发动作，不带路径");
});

test("告警图标点了：宿主按本帧摘要里的路径打开待决文件；路径不在 handoffs/ 下或文件不在了只说一句", async () => {
  const dir = path.join(process.env.HOME!, "priv", "handoffs");
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "pending-decisions.md");
  fs.writeFileSync(f, "# 待你决定\n");
  const open = async (p: string) => {
    const { work, all } = pendWorld(true, { path: p, n_errors: 1, errors: ["x"] });
    ext.setLastBoard(board(all, work));
    ctl.reset();
    await ext.handleMessage({ action: "openPending", path: "/etc/passwd" });
  };
  await open(f);
  assert.deepEqual(ctl.docs.map((d) => d.path), [f], "开的是摘要里的路径，不是消息里带的");
  assert.equal(ctl.docs[0].editor.selection, undefined, "不定位到哪一件");
  const outside = path.join(process.env.HOME!, "pending-decisions.md"), notMd = path.join(dir, "pending.txt");
  fs.writeFileSync(outside, "x");
  fs.writeFileSync(notMd, "x");
  for (const p of [path.join(dir, "gone.md"), outside, notMd, ""]) {
    await open(p);
    assert.deepEqual(ctl.docs, [], p);
    assert.deepEqual(ctl.warnings.map((w) => w.message), ["the decision file is gone"], p);
  }
  ext.setLastBoard({ usage: null, wsl: null, sessions: [] });
});

test("中文界面：总台与组待决小签沿用原口径；节点行一行到底，名字先省略，分引擎金额最后才省略、全文在悬停（0.53.0，取代0.51.1的换行）", () => {
  assert.match(SRC, /#board tr\.orch-grp \.lh-in \{ flex-wrap: nowrap;/);
  assert.match(SRC, /#board tr\.orch-grp \.lh-in > \.lh-nm \{ flex: 0 1000 auto; min-width: 4em; \}/, "名字先让：收缩权重1000、最窄4em，Codex 的金额 0.51.0 在 700px 宽被省略号吃掉的事不再发生");
  assert.match(SRC, /#board tr\.orch-grp \.lh-in > \.engine-summary \{ flex: none; white-space: nowrap; \}/, "金额不截断，名字先让");
  assert.doesNotMatch(SRC, /#board tr\[data-tree\] \.engine-summary \{ white-space: normal/, "0.51.1 的换行规则删掉了");
  assert.match(SRC, /#board tr\.orch-grp \.lh-nm \{ flex: 0 1 auto;/);
  assert.match(SRC, /\.lane-decide \{ flex: 0 0 auto;/);
  const { work, all } = pendWorld(true);
  ctl.language = "zh-cn";
  try {
    const html = orchPart(ext.renderTable(board(all, work)));
    assert.match(ext.renderedDesk(), />待你决定3条<\/span>/);
    assert.match(rowOf(html, 'data-ogrp="product"'), />待你决定1条<\/span>/);
    assert.match(rowOf(html, 'data-ogrp="__direct"'), />待你决定2条<\/span>/);
    assert.doesNotMatch(html, /等你拍板/);
  } finally { ctl.language = "en"; }
});

for (const grouped of [false, true]) {
  test(`混合引擎编排段${grouped ? "含组与主干" : "无事务组"}：按实际会话拆分并保留折叠行`, () => {
    ctl.config.locale = "zh";
    const { s, work, all } = world();
    s.A.engine = "codex"; s.A.cost_usd = 1.25;
    s.B.engine = "codex"; s.B.cost_usd = 0;
    s.D2.cost_usd = 3.2;
    if (!grouped) work.orch_digest.groups = [];
    const html = orchPart(ext.renderTable(board(all, work)));
    const desk = ext.renderedDesk();
    // 抬头里没有 .engine-summary，分引擎汇总（各引擎各算各的、不跨引擎相加）在总台名的悬停最后一行
    assert.doesNotMatch(desk, /engine-summary/);
    assert.equal(deskTip(desk).split("\n").pop(), "CC 9条 $3.20 · Codex 2条 $1.25");
    if (grouped) {
      const product = html.slice(html.indexOf('data-ogrp="product"'));
      assert.match(product.slice(0, product.indexOf("</tr>")), /CC 4条 · Codex 1条 \$1\.25/, "组行上直接写本组按引擎拆的金额（0.51.1 起回到行上）");
      assert.match(html, /data-ogrp="__direct"/);
    }
  });
}

const treeTest = (name: string, fn: () => void) => test(name, () => {
  const old = ctl.config.locale;
  ctl.config.locale = "en";
  try { fn(); } finally { ctl.config.locale = old; }
});
const rowsOf = (html: string): string[] => html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [];
const sessionRow = (html: string, title: string) => rowsOf(html).find((r) => has(r, title))!;

treeTest("tab普通线不迁移：摘要不变，成员位置、根花费和待决均保持", () => {
  const { s, work, all } = world();
  s.A.engine = "codex"; s.A.cost_usd = 1.25;
  s.A2.engine = "codex"; s.A2.cost_usd = 0;
  const original = ext.renderTable(board(all, work));
  work.orch_digest.lines[1].tab = true;
  const before = JSON.stringify(work);
  const html = ext.renderTable(board(all, work));
  const desk = ext.renderedDesk();
  assert.equal(JSON.stringify(work), before);
  assert.equal(html, original, "tab摘要只读，不路由");
  assert.match(sessionRow(html, "A"), /data-lp="orch:group:product"/);
  assert.match(sessionRow(html, "A2"), new RegExp(`data-lp="${s.A.session_id}"`), "A2是A派出的，挂在A下面");
  for (const title of ["A", "A2"]) assert.equal(rowsOf(html).filter((x) => has(x, title)).length, 1);
  assert.match(deskTip(desk), /Codex 2 sessions \$1.25/);
  assert.doesNotMatch(html, /lane-yourshdr|data-tree="yours"/);
});

treeTest("组内接力tab不改变普通行序，收起成员计入该组行与根汇总", () => {
  const { s, work, all } = world();
  work.orch_digest.lines[0].tab = true;
  const html = ext.renderTable(board(all, work));
  const desk = ext.renderedDesk();
  const header = rowsOf(html).find((r) => /data-ogrp="product"/.test(r))!;
  assert.doesNotMatch(header, /data-act="openLink"|lh-lead/);
  assert.match(header, /1 to decide/);
  assert.match(header, /CC 5 sessions/);
  assert.match(deskTip(desk), /CC 11 sessions/, "收起的成员仍计入总台汇总");
  assert.match(sessionRow(html, "L3"), /data-lp="orch:group:product"/);
  assert.doesNotMatch(sessionRow(html, "L3"), /class="lane-label">lead</);
  assert.ok(at(html, "L3") < at(html, "A"));
  assert.doesNotMatch(html, /lane-yourshdr/);
});

for (const small of [false, true]) {
  treeTest(`tab plan${small ? "不足两成员" : "已成块"}留在主干，根汇总包含它`, () => {
    const { s, work, all } = world();
    work.orch_digest.lines[4].tab = true;
    s.P1.cost_usd = 2; s.P2.cost_usd = 3;
    const html = ext.renderTable(board(small ? all.filter((x) => x !== s.P2) : all, work));
    assert.match(deskTip(ext.renderedDesk()), small ? /\$2\.00/ : /\$5\.00/);
    assert.doesNotMatch(html, /lane-yourshdr/);
    for (const title of small ? ["P1"] : ["P1", "P2"]) {
      assert.match(sessionRow(html, title), /data-lp="orch:plan:plan 284"/);
      assert.equal(rowsOf(html).filter((r) => has(r, title)).length, 1);
    }
    assert.match(html, /data-ogplan="plan 284"/, "plan块的头行写编号与名称，成员行里不再重复编号签");
  });
}

treeTest("无组兼容：tab留在总台直管，不造第二根", () => {
  const { work, all } = world();
  delete work.orch_digest.groups;
  work.orch_digest.lines[1].tab = true;
  const html = ext.renderTable(board(all, work));
  assert.match(sessionRow(html, "A"), /data-lp="orch:group:__direct"/);
  assert.doesNotMatch(html, /data-ogrp="(product|tools)"|lane-yourshdr/);
});

treeTest("节点恒显引擎并去重：缺金额不当0，显式0保留，不跨引擎相加", () => {
  const cc = sess({ cost_usd: null }), cx = sess({ engine: "codex", cost_usd: 0 });
  const dsh = sess({ engine: "dsh", cost_usd: 4 });
  assert.match(ext.nodeEngineSummary([cc, cc]), />CC 1 session<\/span>/);
  assert.equal(ext.engineSummary([cc]), "");
  assert.match(ext.nodeEngineSummary([cc, cx, cx, dsh]), />CC 1 session · Codex 1 session \$0.00 · dsh 1 session \$4.00<\/span>/);
});

treeTest("引擎摘要顺序与会话先后无关：已知引擎按CC、Codex、dsh，未登记的harness排在其后", () => {
  const cc = sess({ cost_usd: 1 }), cx = sess({ engine: "codex", cost_usd: 0 });
  const dsh = sess({ engine: "dsh", cost_usd: 4 }), fifth = sess({ engine: "fifth" }), fourth = sess({ engine: "fourth" });
  for (const rows of [[cc, cx, dsh, fourth, fifth], [fifth, fourth, dsh, cx, cc], [cx, fifth, cc, fourth, dsh]]) {
    const html = ext.nodeEngineSummary(rows);
    assert.match(html, />CC 1 session \$1.00 · Codex 1 session \$0.00 · dsh 1 session \$4.00 · fifth 1 session · fourth 1 session<\/span>/);
    assert.match(html, /es-short[^>]*>CC \$1.00 · Codex \$0.00 · dsh \$4.00 · fifth · fourth<\/span>/);
  }
  assert.match(ext.engineSummary([cx, cc]), /Claude Code 1 session \$1.00 · Codex 1 session \$0.00/);
});

treeTest("用户组保留拖拽ID、管理动作与折叠键；未分组在ONA前，派生带不入树", () => {
  const { all, work } = world();
  const user = sess({ group: "工作", group_id: "user-id" });
  const remote = sess({ __remote: true, __envId: "remote-env", __envName: "Test" });
  const html = ext.renderTable({ ...board([...all, user, remote], work), groups: [{ name: "工作", id: "user-id" }] });
  const group = rowsOf(html).find((r) => /data-grpid="user-id"/.test(r))!;
  for (const value of ['data-act="toggleGroup"', 'data-gid="g:user-id"', 'draggable="true"', 'data-act="renameGroup"', 'data-act="deleteGroup"']) assert.ok(group.includes(value), value);
  assert.doesNotMatch(group, /data-tree=/);
  assert.doesNotMatch(sessionRow(html, user.title), /data-tree=/);
  assert.ok(html.indexOf('data-gid="__ungrouped"') < html.indexOf('data-gid="__ona:remote-env"'));
  for (const gid of ["__ona:remote-env"]) for (const r of rowsOf(html).filter((x) => x.includes(`data-gid="${gid}"`))) assert.doesNotMatch(r, /data-tree=/);
  // 0.53.0：总台在抬头里，表里没有根行；深度0的是事务组与直管头（它们是可折叠的节点）。抬头自己不能折叠（不带 toggleOgrp 与段键）
  const desk = ext.renderedDesk();
  assert.ok(desk, "有总台：抬头非空");
  assert.doesNotMatch(desk, /toggleOgrp|data-ogk=|data-ogrp=/, "抬头不是可折叠的节点");
  assert.equal(rowsOf(html).filter((r) => /data-lk="root"|lane-orchhdr/.test(r)).length, 0, "表里没有根行");
  const roots = rowsOf(html).filter((r) => /data-depth="0"/.test(r));
  assert.deepEqual(roots.map((r) => /data-ogrp="([^"]+)"/.exec(r)?.[1]), ["product", "tools", "__direct"], "深度0只有事务组与直管头");
  for (const root of roots) assert.match(root.slice(0, root.indexOf(">")), /data-lk="group"[^>]*data-act="toggleOgrp"|data-act="toggleOgrp"[^>]*data-lk="group"/);
});

for (const hostMembers of [1, 2]) {
  treeTest(`挂靠的tab单成员plan留在主干，宿主剩余${hostMembers}棒仍显示且金额不丢`, () => {
    const { s, work, all } = world();
    const q = sess({ title: "Q1", branch_of: s.P1.session_id, work_item: "plan 999", cost_usd: 7 });
    s.P1.cost_usd = 2; s.P2.cost_usd = 3;
    work.items.push({ id: "plan 999", title: "999 · 挂靠", members: [q.session_id], current: q.session_id, under_orch: true, takeovers: [] });
    work.orch_digest.lines.push({ kind: "plan", head: q.session_id, last: q.session_id, members: [q.session_id], work: "plan 999", tab: true, group: "", state: "running" });
    const html = ext.renderTable(board([...all.filter((x) => hostMembers === 2 || x !== s.P2), q], work));
    for (const title of hostMembers === 2 ? ["P1", "P2"] : ["P1"]) {
      assert.match(sessionRow(html, title), /data-tree="desk"/);
      assert.equal(rowsOf(html).filter((r) => has(r, title)).length, 1);
    }
    assert.match(sessionRow(html, "Q1"), /data-lp="orch:plan:plan 999"/);
    assert.equal(rowsOf(html).filter((r) => has(r, "Q1")).length, 1);
    assert.match(deskTip(ext.renderedDesk()), hostMembers === 2 ? /\$12\.00/ : /\$9\.00/);
    assert.doesNotMatch(html, /lane-yourshdr/);
  });
}

for (const index of [1, 2, 4]) {
  treeTest(`摘要线${index}仅切换tab，组节点的在办线数不变`, () => {
    const { work, all } = world();
    work.orch_digest.lines[index].state = "running";
    const metadata = () => rowsOf(withCols(["ctx"], () => ext.renderTable(board(all, work))))
      .filter((r) => /orch-grp/.test(r))
      .map((r) => /class="num ctx nd-stat"[^>]*><span class="lh-meta">([^<]+)</.exec(r)![1]);
    const before = metadata();
    work.orch_digest.lines[index].tab = true;
    assert.deepEqual(metadata(), before);
  });
}


test("待决数恒取文件，未进卡的另显+N；等待状态与巡检插件均不改变两个数", () => {
  for (const waiting of [true, false, undefined]) {
    for (const locale of ["zh", "en"]) {
      ctl.config.locale = locale;
      try {
        const { work, all } = pendWorld(waiting);
        const html = orchPart(ext.renderTable(board(all, work)));
        const desk = ext.renderedDesk();
        assert.equal(ext.headDecideN(work.orch_digest), work.orch_digest.counts.pending);
        assert.match(desk, locale === "zh" ? />待你决定3条</ : />3 to decide</);
        assert.match(desk, /class="lane-decide lane-fresh"[^>]*title="[^"]+">\+2<\/span>/);
        for (const [group, n] of [["product", 1], ["__direct", 2]] as const) {
          const row = rowOf(html, `data-ogrp="${group}"`);
          assert.match(row, new RegExp(locale === "zh" ? `>待你决定${n}条<` : `>${n} to decide<`));
          assert.match(row, /class="lane-decide lane-fresh"[^>]*>\+1<\/span>/);
        }
        assert.match(desk, locale === "zh" ? /尚未进入待决文件/ : /not yet in the decision file/);
      } finally { ctl.config.locale = "en"; }
    }
  }
  const { work, all } = pendWorld(false, {}, { pending: 0, fresh: 2, decide: 2 });
  ext.renderTable(board(all, work));
  assert.equal(chipN(ext.renderedDesk()), 0);
  assert.match(ext.renderedDesk(), /class="lane-decide lane-fresh"[^>]*>\+2<\/span>/, "没有待决卡仍显示未进卡事项");
});
