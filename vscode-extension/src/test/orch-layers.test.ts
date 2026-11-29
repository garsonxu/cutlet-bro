// 总台树的五层结构：总台 → 事务组 / 总台直管 → plan块 / 主题子树 / 单独的线 → 会话 → subagent。
// 0.53.0：总台是固定头部里的抬头（renderedDesk），不再是表里的一行；表里的车道号从事务组起各减一，
// 事务组头的 data-lp 仍是 orch:root，这条数据边保留，只是表里没有那一行。
// 结构定义只有一处，`ORCH_TREE_EDGES`；这里不抄表，只按表检查渲染出来的每一条边。
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
ctl.config.locale = "en";
const ext = loadExtension();
const fixture = () => JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "..", "ui-states", "tree-fixture.json"), "utf8"));
const P = "d0510000-0000-4000-8000-0000000000";
const sid = (n: number) => P + String(n).padStart(2, "0");

interface R { h: string; lv: string; lp: string; lk: string; sid: string; style: string; title: string }
const attrOf = (row: string, key: string) => new RegExp(` ${key}="([^"]*)"`).exec(row.slice(0, row.indexOf(">")))?.[1] || "";
const unesc = (x: string) => x.replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const deskRows = (html: string): R[] => (html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [])
  .filter((h) => attrOf(h, "data-tree") === "desk" || attrOf(h, "data-lk") === "agent")
  .map((h) => ({ h, lv: attrOf(h, "data-lv"), lp: attrOf(h, "data-lp"), lk: attrOf(h, "data-lk"), sid: attrOf(h, "data-sid"),
    style: attrOf(h, "style"), title: unesc(attrOf(h, "title")) }));
const lane = (r: R) => Number(/--lane:(\d+)/.exec(r.style)?.[1]);
const ROOT = "orch:root";

/** 按 ORCH_TREE_EDGES 查每一条边：父在、父在子上面（先序）、父→子的种类在表里；根的孩子只有组与直管，直管排最后。返回违例清单。 */
function violations(rr: R[]): string[] {
  const edges = ext.ORCH_TREE_EDGES as Record<string, string[]>;
  const out: string[] = [];
  const at = new Map(rr.filter((r) => r.lv).map((r) => [r.lv, rr.indexOf(r)]));
  rr.forEach((r, i) => {
    if (!r.lp) return;                       // 没有父的行（表里不再有总台根行，0.53.0）
    if (r.lp === ROOT) {                     // 总台在抬头里，不在表里：根的孩子只查种类，不查位置
      if (!(edges.root || []).includes(r.lk)) out.push(`root → ${r.lk}（${r.lv || r.sid}）不在 ORCH_TREE_EDGES 里`);
      return;
    }
    const pi = at.get(r.lp);
    if (pi === undefined) { out.push(`${r.lk} ${r.lv || r.sid}: 父 ${r.lp} 不在树里`); return; }
    const p = rr[pi];
    if (pi >= i) out.push(`${r.lk} ${r.lv}: 父行在它下面，不是先序`);
    if (!(edges[p.lk] || []).includes(r.lk)) out.push(`${p.lk} → ${r.lk}（${r.lv || r.sid}）不在 ORCH_TREE_EDGES 里`);
  });
  const kids = rr.filter((r) => r.lp === ROOT);
  if (kids.some((r) => r.lk !== "group")) out.push("根的孩子里有组与直管以外的行");
  const direct = kids.findIndex((r) => r.lv === "orch:group:__direct");
  if (direct >= 0 && direct !== kids.length - 1) out.push("总台直管不是根的最后一个孩子");
  return out;
}
const render = (b: any) => ext.renderTable(b);
const find = (rr: R[], title: string) => rr.find((r) => r.h.includes(`class="title-txt">${title}<`))!;

test("派单没成独立显示数量，悬停含原因与建议；普通没回报不计入", () => {
  const b = fixture();
  b.work.orch_digest.lines[0].state = "dispatch_blocked";
  b.work.orch_digest.lines[0].blocker = '工作进程未获得唯一执行权：<失败>"';
  render(b);
  const html = ext.renderedDesk();
  assert.match(html, /dispatch failed: 1/);
  assert.match(html, /verify prerequisites before redispatch/);
  assert.match(html, /工作进程未获得唯一执行权：&lt;失败&gt;&quot;/);
  assert.doesNotMatch(html, /工作进程未获得唯一执行权：<失败>/);
  ctl.config.locale = "zh";
  try { render(b); assert.match(ext.renderedDesk(), /派单没成1/); }
  finally { ctl.config.locale = "en"; }
  b.work.orch_digest.lines[0].state = "no_report";
  render(b);
  assert.doesNotMatch(ext.renderedDesk(), /dispatch failed: 1/);
});

test("夹具里每条边都在 ORCH_TREE_EDGES 里，父在子上面，根的孩子只有组与直管、直管最后", () => {
  const rr = deskRows(render(fixture()));
  assert.deepEqual(violations(rr), []);
  assert.deepEqual(Object.keys(ext.ORCH_TREE_EDGES).sort(), ["agent", "group", "line", "lines", "pill", "proj", "rest", "root", "run", "s"]);
  assert.deepEqual(ext.ORCH_TREE_EDGES.root, ["group"]);
  assert.ok(rr.filter((r) => r.lk === "group").every((r) => r.lp === ROOT), "事务组、直管头的数据边仍指向 orch:root（0.53.0 表里没有那一行）");
  assert.ok(rr.some((r) => r.lk === "pill") && rr.some((r) => r.lk === "proj") && rr.some((r) => r.lk === "group"), "夹具覆盖了等外部、plan块、组");
});

test("反例自检：0.51.1 的扁平写法（plan的行直接挂总台、没有plan块）会让检查报红，不是空转", () => {
  const row = (lv: string, lp: string, lk: string, extra = "") => `<tr data-lb="0" data-lv="${lv}" data-lp="${lp}" data-le="membership" data-lk="${lk}" data-tree="desk"${extra}></tr>`;
  const flat = [
    row("orch:group:a", "orch:root", "group"),
    row("orch:group:__direct", "orch:root", "group"),
    row("s1", "orch:root", "s"),                   // 0.51.1：plan里的会话直接挂总台
  ];
  const v = violations(deskRows(flat.join("")));
  assert.ok(v.some((x) => /root → s/.test(x)), `应报 root → s：${v}`);
  const reversed = [row("s2", "orch:group:a", "s"), row("orch:group:a", "orch:root", "group")];
  assert.ok(violations(deskRows(reversed.join(""))).some((x) => /不是先序/.test(x)));
  const directFirst = [row("orch:group:__direct", "orch:root", "group"), row("orch:group:a", "orch:root", "group")];
  assert.ok(violations(deskRows(directFirst.join(""))).some((x) => /最后一个孩子/.test(x)));
  assert.ok(violations(deskRows(row("p", "orch:root", "proj"))).some((x) => /root → proj/.test(x)), "plan块不能直接挂根");
});

test("plan的线不直接挂组或总台：work_item 是 plan N 的会话，data-lp 是该plan块；plan块挂在它归到的组或总台直管", () => {
  const rr = deskRows(render(fixture()));
  const plans: Record<string, string> = { "plan 397": "orch:group:__direct", "plan 398": "orch:group:platform",
    "plan 399": "orch:group:__direct", "plan 400": "orch:group:__direct" };
  for (const [pid, home] of Object.entries(plans)) {
    const head = rr.find((r) => r.lv === `orch:plan:${pid}`)!;
    assert.ok(head, `${pid} 有块头`);
    assert.equal(head.lk, "proj");
    assert.equal(head.lp, home, `${pid} 挂在 ${home}`);
    assert.equal(lane(head), 1);
  }
  const b = fixture();
  for (const w of b.work.items.filter((x: any) => /^plan /.test(x.id))) {
    for (const m of w.members) {
      const r = rr.find((x) => x.sid === m);
      if (r) { assert.equal(r.lp, `orch:plan:${w.id}`, `${w.id} 的会话挂plan块`); assert.equal(lane(r), 2); }
    }
  }
});

test("归组的三种空值各自说清：并列、写了没有组文件的组、没人写；悬停写依据，旧后端没有 group 字段时全部挂直管", () => {
  const rr = deskRows(render(fixture()));
  const tip = (pid: string) => rr.find((r) => r.lv === `orch:plan:${pid}`)!.title;
  assert.match(tip("plan 398"), /assigned to "社区harness" by the work group written on 2 of its lines/);
  assert.match(tip("plan 399"), /the work groups written on its lines are tied \(hog 1, product 1\), so it stays under Desk direct/);
  assert.match(tip("plan 400"), /the work group "ghost" written on its lines has no group file, so it stays under Desk direct/);
  assert.doesNotMatch(tip("plan 397"), /work group/, "没人写事务组：不多说");
  const old = fixture();
  for (const w of old.work.items) { delete w.group; delete w.group_votes; }
  const ro = deskRows(render(old));
  assert.deepEqual(violations(ro), []);
  assert.equal(ro.find((r) => r.lv === "orch:plan:plan 398")!.lp, "orch:group:__direct", "旧后端：plan 都挂总台直管，即 0.50.0 的样子，不报错");
});

test("主题子树：没有plan的会话被谁派出就挂在谁下面，往右一道；接力不加深；超过 TOPIC_DEPTH_MAX 的挂在上限那一层", () => {
  const b = fixture();
  assert.equal(ext.TOPIC_DEPTH_MAX, 2);
  const root = find(deskRows(render(b)), "核对宿主应用本地工作目录");
  assert.equal(lane(root), 1);
  const mk = (n: number, parent: number, o: object = {}) => {
    const s = { ...b.sessions.find((x: any) => x.session_id === sid(21)), session_id: sid(n), title: `深${n}`, branch_of: sid(parent), chain_parent: "", ...o };
    b.sessions.push(s);
    b.work.items.find((i: any) => i.id === "编排会话").members.push(s.session_id);
    b.work.orch_digest.lines.find((l: any) => l.head === sid(7)).members.push(s.session_id);
  };
  mk(23, 21); mk(24, 23); mk(25, 24);
  mk(26, 22, { branch_of: "", chain_parent: sid(22) });      // 接力：同一条线的下一棒
  const rr = deskRows(render(b));
  assert.deepEqual(violations(rr), []);
  const row = (t: string) => find(rr, t);
  assert.equal(row("核对宿主应用页面截图").lp, root.lv);
  assert.equal(lane(row("核对宿主应用页面截图")), 2);
  assert.equal(lane(row("深23")), 3);
  assert.equal(row("深23").lp, sid(21));
  assert.equal(lane(row("深24")), 3, "再深一级封顶在上限那一层");
  assert.equal(row("深24").lp, sid(21));
  assert.equal(lane(row("深25")), 3);
  const relay = rr.find((r) => r.sid === sid(26));
  if (relay) assert.ok(lane(relay) <= 2, "接力不加深");
});

test("单独的线直接挂在组下，不加头行或特殊身份签", () => {
  const rr = deskRows(render(fixture()));
  const lone = find(rr, "检查窄面板中的长标题与worktree徽章");
  assert.equal(lone.lp, "orch:group:__direct");
  assert.equal(lane(lone), 1);
  const hog = rr.filter((r) => r.lp === "orch:group:hog");
  assert.ok(hog.some((r) => r.lk === "s"));
  assert.ok(hog.every((r) => !/class="lane-label">lead</.test(r.h)));
});

test("收起行：整个已了结的plan并成节点下一行（键按节点），展开后露出的会话 data-lp 是收起行所在容器，不是收起行", () => {
  const b = fixture();
  for (const m of b.sessions.filter((s: any) => s.work_item === "plan 398")) {
    Object.assign(m, { bucket: "done", state: "TAKEOVER", live: false, pid: 0, manual_done: true, report_state: "read", report_status: "完成", in_host: null, cli_holder: "" });
  }
  let rr = deskRows(render(b));
  const pill = rr.find((r) => attrOf(r.h, "data-key") === "rest:plans:platform")!;
  assert.ok(pill, "社区harness组下有自己的一行，不是全局一行");
  assert.equal(pill.lk, "rest");
  assert.equal(pill.lp, "orch:group:platform");
  assert.ok(!rr.some((r) => r.lv === "orch:plan:plan 398"), "整个已了结的plan不画块头");
  assert.deepEqual(violations(rr), []);
  ext.setLaneFold({ "rest:plans:platform": true });
  try {
    rr = deskRows(render(b));
    assert.deepEqual(violations(rr), []);
    const bar = rr.find((r) => attrOf(r.h, "data-key") === "rest:plans:platform")!;
    for (const m of [sid(17), sid(18)]) {
      const r = rr.find((x) => x.sid === m)!;
      assert.ok(r, "展开后露出来");
      assert.equal(r.lp, "orch:group:platform", "挂收起行所在的容器");
      assert.notEqual(r.lp, bar.lv);
      assert.ok(rr.indexOf(r) > rr.indexOf(bar), "收起行排在它们前面");
      assert.match(r.h, /class="lane-label plan-tag"[^>]*>398</, "不在自己的块里时才写编号签");
    }
  } finally { ext.setLaneFold({}); }
});

test("subagent层：renderAgentRows 的行带 data-lk=\"agent\" 与 data-lp=<会话id>，不带 data-lv，所以不连线；挂在会话行下面符合边表", () => {
  const html = ext.renderAgentRows(sid(21), 3, { agents: [{ id: "a1", type: "Explore", desc: "查截图", state: "RUN", running: true, tokens: 1200 }], more: 2 });
  const rr = (html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || []) as string[];
  assert.ok(rr.length >= 3, "agent、更多、打开轨迹");
  for (const r of rr) { assert.equal(attrOf(r, "data-lk"), "agent"); assert.equal(attrOf(r, "data-lp"), sid(21)); assert.equal(attrOf(r, "data-lv"), ""); }
  assert.match(ext.renderAgentRows(sid(21), 3, null), /data-lk="agent" data-lp="d0510000/, "加载中的占位行也一样");
  const tree = render(fixture());
  const i = tree.indexOf(`data-lv="${sid(21)}"`), end = tree.indexOf("</tr>", i) + 5;
  const withAgent = tree.slice(0, end) + html + tree.slice(end);
  assert.deepEqual(violations(deskRows(withAgent)), [], "s → agent 在表里");
  assert.deepEqual(ext.ORCH_TREE_EDGES.agent, [], "agent 是叶子");
});

test("先序与统计：抬头的条数与没了结数 = 各组显示数 + 直管；抬头引擎花费 = 各组 + 直管 + 总台链", () => {
  const b = fixture(), rr = deskRows(render(b));
  const desk = ext.renderedDesk();                // 必须在 renderTable 之后立刻读（0.53.0）
  const dg = b.work.orch_digest;
  const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const [, lines, open] = /(\d+) lines · (\d+) open/.exec(text(desk))!.map(Number);
  assert.equal(lines, dg.counts.lines);
  const heads = rr.filter((r) => r.lk === "group");
  const shown = (r: R) => Number(/(\d+) open/.exec(text(r.h))![1]);
  const sumOpen = heads.reduce((n, r) => n + shown(r), 0);
  assert.equal(sumOpen, open, "抬头 = Σ各组显示数 + 直管");
  assert.equal(dg.lines.length, lines, "摘要条目数与抬头一致");
  const deskTip = unesc(attrOf(desk.slice(desk.indexOf('<span class="dh-nm"')), "title"));
  assert.doesNotMatch(desk, /engine-summary/, "抬头里没有 .engine-summary，分引擎汇总只在总台名的悬停里");
  const money = (t: string, e: string) => { const m = new RegExp(`${e} (\\d+) sessions? \\$([\\d.]+)`).exec(t); return m ? [Number(m[1]), Number(m[2])] : [0, 0]; };
  const chain = new Set<string>([...b.work.orch_chain, ...b.work.orch_former.flatMap((f: any) => f.chain)]);
  for (const e of ["CC", "Codex"]) {
    const [n0, c0] = money(deskTip, e);
    let n = 0, c = 0;
    for (const r of heads) { const [a, d] = money(text(r.h), e); n += a; c += d; }
    const eng = e === "CC" ? "claude-code" : "codex";
    for (const s of b.sessions.filter((x: any) => chain.has(x.session_id) && x.engine === eng)) { n += 1; c += s.cost_usd || 0; }
    assert.ok(n0 > 0, `${e} 的汇总在总台名的悬停里：${deskTip}`);
    assert.equal(n0, n, `${e} 条数：抬头 = 各组 + 直管 + 总台链`);
    assert.ok(Math.abs(c0 - c) < 0.005, `${e} 花费：抬头 ${c0} 对 ${c}`);
  }
});

test("抬头存在、树内无根行（0.53.0）：有总台时 renderedDesk 非空且含总台名与当前这一棒；表里没有 lane-orchhdr、data-lk=\"root\"、ln-root；事务组头车道是0", () => {
  const b = fixture();
  const html = render(b);
  const desk = ext.renderedDesk();
  assert.ok(desk, "有总台：抬头非空");
  assert.match(desk, /<span class="dh-nm" title="[^"]*">Desk<\/span>/, "总台名");
  const cur = b.sessions.find((x: any) => x.session_id === b.work.items.find((i: any) => i.id === "编排会话").current);
  assert.match(desk, new RegExp(`<span class="lh-now" data-act="openLink" data-link="[^"]*${cur.session_id}"[^>]*><i class="codicon codicon-triangle-right"></i>`), "当前这一棒");
  assert.ok(desk.includes(cur.title.replace(/&/g, "&amp;")), "当前这一棒的标题");
  for (const k of ["dh-pin", "lh-meta", "lh-graph"]) assert.ok(desk.includes(k), `抬头里有 ${k}`);
  assert.doesNotMatch(html, /lane-orchhdr/, "表里没有总台根行");
  assert.doesNotMatch(html, /data-lk="root"/);
  assert.doesNotMatch(html, /ln-root/);
  assert.doesNotMatch(html, /dh-nm|class="dh-pin"/, "抬头不进表");
  const rr = deskRows(html);
  const groups = rr.filter((r) => r.lk === "group");
  assert.ok(groups.length >= 2, "夹具里有事务组与直管");
  for (const g of groups) { assert.equal(lane(g), 0, `${g.lv} 的车道是0`); assert.equal(g.lp, ROOT); }
  assert.ok(!rr.some((r) => r.lv === ROOT), "表里没有 id 为 orch:root 的行");
  // 同一帧的抬头随下一帧换掉：没有总台的帧是空串，不残留上一帧
  render({ usage: null, wsl: null, sessions: b.sessions.filter((x: any) => !x.work_item), work: undefined });
  assert.equal(ext.renderedDesk(), "", "没有总台：抬头为空");
});

test("节点行的统计在上下文列（0.53.0）：事务组、直管、plan头的 td.nd-stat 写「N open · N running」，悬停是长文案接分引擎汇总；没开上下文列时退回标题格", () => {
  const withCols = <T,>(cols: string[], fn: () => T): T => {
    const old = ctl.config.columns;
    ctl.config.columns = cols;
    try { return fn(); } finally { ctl.config.columns = old; }
  };
  const b = fixture();
  const heads = (html: string) => (html.match(/<tr\b[^>]*\borch-grp\b[^>]*>[\s\S]*?<\/tr>/g) || []);
  const on = withCols(["ctx", "cost"], () => heads(render(b)));
  assert.ok(on.length >= 3, "组、直管、plan头都有");
  for (const h of on) {
    const m = /<td class="num ctx nd-stat" title="([^"]*)"><span class="lh-meta">([^<]*)<\/span><\/td>/.exec(h);
    assert.ok(m, `上下文列里有统计：${h.slice(0, 120)}`);
    assert.match(m![2], /^(\d+ open( · \d+ running)?|closed)$/, "短文案");
    assert.ok(unesc(m![1]).startsWith(m![2]) || unesc(m![1]).startsWith("closed"), `悬停以长文案开头：${m![1]}`);
    assert.match(h, /<td class="lh-title" colspan="\d+">/, "标题格不带统计");
    assert.doesNotMatch(h.slice(h.indexOf('<td class="lh-title"'), h.indexOf('<td class="num ctx nd-stat"')), /class="lh-meta"/, "统计不在标题格");
  }
  const off = withCols([], () => heads(render(b)));
  for (const h of off) {
    assert.doesNotMatch(h, /nd-stat/, "没开上下文列：没有地方放");
    assert.match(h, /<span class="lh-meta" title="[^"]*">(\d+ open( · \d+ running)?|closed)<\/span>/, "统计退回标题格");
  }
  // 中文：上下文格是「N未结 · N在跑」，悬停是旧长文案「N条没了结 · N条在跑」
  ctl.config.locale = "zh";
  try {
    const zh = withCols(["ctx", "cost"], () => heads(render(b)));
    const withRun = zh.find((h) => /在跑/.test(h.slice(h.indexOf("nd-stat"))));
    assert.ok(withRun, "夹具里有在跑的节点");
    const m = /nd-stat" title="([^"]*)"><span class="lh-meta">(\d+未结 · \d+在跑)<\/span>/.exec(withRun!)!;
    assert.ok(m, "中文短文案");
    assert.match(unesc(m[1]), /^\d+条没了结 · \d+条在跑/, "悬停是长文案");
    assert.ok(zh.every((h) => /nd-stat" title="[^"]*"><span class="lh-meta">(\d+未结(?: · \d+在跑)?|已了结)<\/span>/.test(h)));
  } finally { ctl.config.locale = "en"; }
});

test("节点行单行；窄屏单引擎的行内金额藏起（花费列有）、混合的换短写（0.54.0，取代0.53.0的窄屏一律只在悬停）", () => {
  const src = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(src, /#board tr\.orch-grp \.lh-in \{ flex-wrap: nowrap;/, "节点行不换行");
  assert.match(src, /#board tr\.orch-grp \.lh-in > \.engine-summary \{ flex: none; white-space: nowrap; \}/, "金额不截断");
  assert.match(src, /#board tr\.orch-grp \.lh-in::after \{ content: none; display: none; \}/, "0.52.0的断行伪元素关掉");
  assert.match(src, /@media \(max-width: 560px\) \{\s*#deskbar \.engine-summary \{ display: none; \}\s*#board tr\.orch-grp \.lh-in > \.engine-summary:not\(\.es-short\) \{ display: none; \}\s*#board tr\.orch-grp \.lh-in > \.es-short \{ display: inline; \}/, "窄屏：单引擎靠花费列，混合换短写");
  assert.match(src, /#deskbar \{ display: flex;/);
  assert.match(src, /#deskbar:empty \{ display: none; \}/, "没有总台时抬头不占高度");
  assert.doesNotMatch(src, /lane-orchhdr|\.ln-root/, "0.52.0 的根行吸顶与锚点样式删干净");
  assert.doesNotMatch(src, /plan-sub|lanePlanLabel|SHUT_PLANS/, "0.51.1 的小标题与全局合并行删干净");
});

// `swapLb` 取代了被CodeQL报 js/polynomial-redos 的正则 `/ data-lb="[^>]*?(?=>)/`：行为要与它一致，且对重复片段是线性的。
test("swapLb 换掉 data-lb 到标签结束符之前的一段，其余原样", () => {
  const swapLb = (ext as unknown as { swapLb: (h: string, r: string) => string }).swapLb;
  assert.equal(swapLb('<tr class="a" data-lb="1" data-lv="x" data-lk="rest">T</tr>', ' data-lb="9" data-lk="rest"'),
    '<tr class="a" data-lb="9" data-lk="rest">T</tr>');
  assert.equal(swapLb('<tr class="a">no marker</tr>', " X"), '<tr class="a">no marker</tr>', "没有标记原样返回");
  assert.equal(swapLb('<tr data-lb="1 data-lb="2', " X"), '<tr data-lb="1 data-lb="2', "标签没有结束符原样返回");
  const big = '<tr' + ' data-lb="'.repeat(50000) + '>x</tr>';
  const t0 = Date.now();
  swapLb(big, " X");
  assert.ok(Date.now() - t0 < 200, "重复 data-lb 不能慢");
});
