// 真实derive链生成的摘要，验证绘制与数据归属分开且不丢成员。
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
const ext = loadExtension();
const fixture = () => JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "..", "ui-states", "tree-fixture.json"), "utf8"));
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
const rows = (html: string): string[] => html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [];
const attr = (row: string, key: string) => new RegExp(` ${key}="([^"]*)"`).exec(row.slice(0, row.indexOf(">")))?.[1];

test("单个真实plan摘要在总台展开为plan块下四条相邻Codex线，头行写计划名、引擎签、属于边齐全", () => {
  const b = fixture();
  const plan = b.work.orch_digest.lines.filter((x: any) => x.kind === "plan" && x.work === "plan 397");
  assert.equal(plan.length, 1);
  assert.equal(plan[0].group, "");
  assert.equal(plan[0].members.length, 4);
  const before = JSON.stringify(b);
  const rr = rows(ext.renderTable(b));
  assert.equal(JSON.stringify(b), before, "绘制不写回后端摘要");
  const indexes = plan[0].members.map((sid: string) => rr.findIndex((r) => attr(r, "data-sid") === sid)).sort((a: number, z: number) => a - z);
  assert.ok(indexes[0] > 0);
  assert.deepEqual(indexes, [indexes[0], indexes[0] + 1, indexes[0] + 2, indexes[0] + 3]);
  const head = rr[indexes[0] - 1];
  assert.equal(attr(head, "data-lk"), "proj", "plan块的头行紧挨着它的四条线");
  assert.equal(attr(head, "data-ogplan"), "plan 397");
  assert.equal(attr(head, "data-lp"), "orch:group:__direct", "没写事务组的plan挂总台直管");
  assert.match(head, /397 · 宿主应用并行验收/);
  for (const i of indexes) {
    assert.equal(attr(rr[i], "data-lp"), "orch:plan:plan 397");
    assert.equal(attr(rr[i], "data-le"), "membership");
    assert.doesNotMatch(rr[i], /class="lane-label plan-tag"/, "在自己的plan块里，不重复编号签");
    assert.match(rr[i], /class="engine-tag"[^>]+>Codex</);
  }
  assert.equal(new Set(rr.filter((r) => attr(r, "data-tree") === "desk").map((r) => attr(r, "data-lb"))).size, 1);
});

test("动态组节点含空组、单线和多线三种形状，组节点与主干/成员车道分开；总台直管排在最后", () => {
  const b = fixture(), rr = rows(ext.renderTable(b));
  const groupRows = rr.filter((r) => attr(r, "data-ogrp"));
  assert.deepEqual(groupRows.map((r) => attr(r, "data-ogrp")), [...b.work.orch_digest.groups.map((g: any) => g.slug), "__direct"]);
  for (const r of groupRows) {
    assert.equal(attr(r, "data-lp"), "orch:root");
    assert.equal(attr(r, "style"), "--lane:0;--gut:0", "0.53.0：总台在抬头里，事务组头是表里的车道0");
    assert.match(r, /class="ln ln-group"/);
    assert.doesNotMatch(r.slice(r.indexOf(">") + 1), /lh-graph/);
  }
  assert.doesNotMatch(groupRows.find((r) => attr(r, "data-ogrp") === "site")!, /og-bad|og-nolead/);
  const product = rr.filter((r) => attr(r, "data-lp") === "orch:group:product");
  assert.equal(product.length, 1);
  assert.doesNotMatch(product[0], /class="lane-label">lead</);
  const hog = rr.filter((r) => attr(r, "data-lp") === "orch:group:hog");
  assert.ok(hog.length >= 3);
  assert.ok(hog.every((r) => !/class="lane-label">lead</.test(r)));
  assert.ok(hog.every((r) => attr(r, "style") === "--lane:1;--gut:1"));
});

test("新增组内线保留组节点与全部成员，不附加身份说明或配置告警", () => {
  const b = fixture();
  const g = b.work.orch_digest.groups.find((x: any) => x.slug === "site");
  Object.assign(g, { bad: [], lines: 1 });
  const line = b.work.orch_digest.lines.find((x: any) => x.kind === "line" && !x.group && x.state === "running" && x.members.length === 1);
  assert.ok(line, "夹具有一条未归组的在跑线");
  line.group = "site";
  const before = JSON.stringify(b);
  const rr = rows(ext.renderTable(b));
  assert.equal(JSON.stringify(b), before, "渲染不改写组状态");
  const head = rr.find((r) => attr(r, "data-ogrp") === "site")!;
  assert.match(head, /<span class="lh-nm">官网<\/span>/);
  assert.doesNotMatch(head, /leader|managed by the desk|总台直管|组长/);
  assert.doesNotMatch(head, /og-nolead|og-bad|codicon-warning/);
  assert.equal(attr(head, "data-lp"), "orch:root");
  const members = b.work.orch_digest.lines.filter((x: any) => x.group === "site").flatMap((x: any) => x.members);
  assert.ok(members.length > 0);
  for (const sid of members) {
    const row = rr.find((r) => attr(r, "data-sid") === sid)!;
    assert.ok(row, `组内成员${sid}仍然列出`);
    assert.equal(attr(row, "data-lp"), "orch:group:site");
  }
});

test("总台只在抬头里：表里没有根行、分引擎汇总写在抬头名字的悬停上；tab线不另起根，未归组等待仍在总台直管末尾", () => {
  const b = fixture(), html = ext.renderTable(b), rr = rows(html);
  const desk = ext.renderedDesk();
  assert.ok(!rr.some((r) => attr(r, "data-lk") === "root"), "表里没有根行");
  const deskTip = attr(desk.slice(desk.indexOf('<span class="dh-nm"')), "title")!;
  assert.match(deskTip, /CC 14 sessions \$1.60 · Codex 8 sessions \$3.60/);
  assert.equal(rr.filter((r) => attr(r, "data-sid") === b.work.orch_chain[0]).length, 0);
  assert.doesNotMatch(html, /lane-yourshdr|data-tree="yours"|lane-proj/);
  const waiting = rr.findIndex((r) => attr(r, "data-key") === "wait:__direct");
  assert.equal(waiting, rr.length - 1);
  assert.equal(attr(rr[waiting], "data-lp"), "orch:group:__direct");
  assert.match(rr[waiting], /wait-head folded/);
  const tabIds = b.work.orch_digest.lines.filter((x: any) => x.tab).flatMap((x: any) => x.members);
  for (const sid of tabIds.filter((id: string) => b.sessions.find((m: any) => m.session_id === id)?.bucket !== "done")) {
    assert.ok(rr.some((r) => attr(r, "data-sid") === sid));
  }
});

test("组内接力及其普通分支均不带特殊身份签", () => {
  const b = fixture();
  const lead = b.work.orch_digest.lines.find((x: any) => x.group === "hog" && x.members.length > 1);
  const current = b.sessions.find((s: any) => s.session_id === lead.last);
  const child = { ...current, session_id: "group-child", title: "普通子任务", branch_of: current.session_id,
    chain_parent: current.session_id, first_user_ts: 1600, mtime: 1601 };
  b.sessions.push(child);
  b.work.items.find((x: any) => x.id === "编排会话").members.push(child.session_id);
  lead.members.push(child.session_id); // 真实摘要会把组内线派出的分支并入members。
  const rr = rows(ext.renderTable(b));
  const badge = (sid: string) => /class="lane-label">lead</.test(rr.find((r) => attr(r, "data-sid") === sid)!);
  assert.equal(badge(child.session_id), false);
  assert.equal(badge(lead.head), false);
  assert.equal(badge(lead.last), false);
});

test("关闭的plan整线折叠后仍显示编号签与plan全名", () => {
  const b = fixture(), plan = b.work.items.find((w: any) => w.id === "plan 397");
  const ms = b.sessions.filter((s: any) => plan.members.includes(s.session_id));
  ms.forEach((s: any, i: number) => Object.assign(s, { bucket: "done", state: "TAKEOVER", live: false, pid: 0,
    branch_of: i ? "" : b.work.orch_chain[0], chain_parent: i ? ms[i - 1].session_id : b.work.orch_chain[0] }));
  assert.ok(rows(ext.renderTable(b)).some((r) => attr(r, "data-key") === "rest:plans:__direct"), "整个已了结的plan先并成节点下一行（0.51.1；0.52.0 起每个节点各一行）");
  ext.setLaneFold({ "rest:plans:__direct": true });
  let pill: string;
  try { pill = rows(ext.renderTable(b)).find((r) => attr(r, "data-key") === `line:${ms[0].session_id}`)!; } finally { ext.setLaneFold({}); }
  assert.ok(pill, "点开那一行后确实使用原来的整线关闭收起行");
  assert.match(pill, /class="lane-label plan-tag" title="397 · 宿主应用并行验收">397</);
  assert.equal(attr(pill, "data-lp"), "orch:group:__direct");
});

test("tab样例确实改变本窗口圆点，归属和摘要live仍一致", () => {
  const b = fixture();
  const open = b.sessions.filter((s: any) => s.pid && s.in_host);
  assert.equal(open.length, 2, "组内接力和plan里各有一棒开在本窗口");
  const normal = JSON.parse(JSON.stringify(b));
  for (const s of normal.sessions) if (s.pid) { s.in_host = false; s.cli_holder = "terminal"; }
  const openedRows = rows(ext.renderTable(b)), normalRows = rows(ext.renderTable(normal));
  for (const s of open) {
    const a = openedRows.find((r) => attr(r, "data-sid") === s.session_id)!;
    const z = normalRows.find((r) => attr(r, "data-sid") === s.session_id)!;
    assert.equal(ext.whereOf(s, () => false), "here");
    assert.match(z, /class="dot ring"/);
    assert.doesNotMatch(a, /class="dot ring"/);
    assert.equal(attr(a, "data-lp"), attr(z, "data-lp"), "tab不迁移位置");
  }
  for (const line of b.work.orch_digest.lines) {
    assert.equal(line.live, line.members.some((sid: string) => b.sessions.find((s: any) => s.session_id === sid).pid > 0));
  }
});

/** 总台底下一段整个了结、各会话又各自成树（例如都是已卸任的前任编排会话派出的分支）的真实形状，脱敏：
 *  plan段10条（0.51.0 全摊开成10行）、事务组段5条、一条没了结的线用来对照。 */
function closedWorld() {
  const b = fixture();
  const FORMER = "d0510000-0000-4000-8000-00000000f001";
  const proto = b.sessions.find((s: any) => s.session_id.endsWith("0014"));
  let k = 0;
  const closedOne = (title: string, work: string, extra: object = {}) => {
    k += 1;
    const s = { ...proto, session_id: `d0510000-0000-4000-8000-0000000a${String(k).padStart(4, "0")}`, title, custom_title: title,
      state: "DONE", real_state: "TAKEOVER", bucket: "done", manual_done: true, live: false, pid: 0, in_host: null, cli_holder: "",
      branch_of: FORMER, chain_parent: FORMER, work_item: work, report_state: "read", report_status: "完成", engine: "codex", ...extra };
    b.sessions.push(s);
    return s.session_id as string;
  };
  const ln = (o: object) => ({ kind: "line", title: "", last_title: "", from: FORMER, former: true, report: "", report_state: "read", report_status: "完成",
    blocker: "", verdict: "", live: false, tab: false, active: 1, state: "closed", group: "", ...o });
  const plan = Array.from({ length: 10 }, (_, i) => closedOne(`旧Codex线${i + 1}`, "plan 395"));
  b.work.items.push({ id: "plan 395", title: "395 · 例行活交给Codex", members: plan, current: plan[9], under_orch: true, takeovers: [] });
  b.work.orch_digest.lines.push(ln({ kind: "plan", head: plan[0], last: plan[9], members: plan, work: "plan 395", title: "395 · 例行活交给Codex" }));
  const grp = Array.from({ length: 5 }, (_, i) => closedOne(`旧组线${i + 1}`, "编排会话", { orch_group: "site" }));
  for (const sid of grp) b.work.orch_digest.lines.push(ln({ head: sid, last: sid, members: [sid], work: "编排会话", group: "site" }));
  b.work.items.find((w: any) => w.id === "编排会话").members.push(...grp);
  const lone = closedOne("单条旧线", "plan 386");
  b.work.items.push({ id: "plan 386", title: "386 · env-init", members: [lone], current: lone, under_orch: true, takeovers: [] });
  b.work.orch_digest.lines.push(ln({ kind: "plan", head: lone, last: lone, members: [lone], work: "plan 386" }));
  return { b, plan, grp, lone };
}

test("总台里整段了结、各会话各自成树时收成一行「其余N个已了结」，不再一条条摊开（0.51.1）", () => {
  const { b, plan, grp, lone } = closedWorld();
  const rr = rows(ext.renderTable(b));
  const sids = new Set(rr.map((r) => attr(r, "data-sid")));
  for (const sid of [...plan, ...grp]) assert.ok(!sids.has(sid), `${sid} 已了结，不该占一行`);
  const rest = rr.filter((r) => /^rest:/.test(attr(r, "data-key") || ""));
  assert.equal(rest.length, 2, "已了结的plan并成一行、事务组段一行");
  assert.ok(rest.some((r) => attr(r, "data-key") === "rest:plans:__direct" && />10 more closed sessions and 1 plan</.test(r)), "plan 395 的10条并成一行，写明1个plan");
  assert.ok(rest.some((r) => />5 more closed sessions</.test(r)), "事务组这段的5条");
  assert.ok(sids.has(lone) || rr.some((r) => attr(r, "data-key") === `line:${lone}`), "只有一条的段不成plan，还是它自己那一行，不并成「其余1个」");
  assert.ok(rest.some((r) => attr(r, "data-lp") === "orch:group:site"), "事务组那一行留在组的车道上");
});

test("没了结的会话不跟着收起，哪怕它夹在一段已了结的会话里（0.51.1 不放宽「已了结」）", () => {
  const { b, plan } = closedWorld();
  const live = b.sessions.find((s: any) => s.session_id === plan[3]);
  Object.assign(live, { bucket: "ready", state: "TAKEOVER", manual_done: false, report_state: "", report_status: "" });
  const rr = rows(ext.renderTable(b));
  assert.ok(rr.some((r) => attr(r, "data-sid") === plan[3]), "没了结的一条照常露出");
  for (const sid of plan.filter((x: string) => x !== plan[3])) assert.ok(!rr.some((r) => attr(r, "data-sid") === sid));
  assert.ok(rr.some((r) => /^rest:/.test(attr(r, "data-key") || "") && />9 more closed sessions</.test(r)));
});

/** 在 closedWorld 的基础上再加一个整个已了结的 （3条），并让 里有一条没了结：一个有要露的plan、两个整个已了结的plan。 */
function plansWorld() {
  const w = closedWorld();
  const live = w.b.sessions.find((s: any) => s.session_id === w.plan[3]);
  Object.assign(live, { bucket: "ready", state: "TAKEOVER", manual_done: false, report_state: "", report_status: "" });
  const proto = w.b.sessions.find((s: any) => s.session_id === w.plan[0]);
  const shut = Array.from({ length: 3 }, (_, i) => {
    const sid = `d0510000-0000-4000-8000-0000000b${String(i + 1).padStart(4, "0")}`;
    w.b.sessions.push({ ...proto, session_id: sid, title: `旧线396-${i + 1}`, custom_title: `旧线396-${i + 1}`, work_item: "plan 396" });
    return sid;
  });
  w.b.work.items.push({ id: "plan 396", title: "396 · 另一个已收尾的plan", members: shut, current: shut[2], under_orch: true, takeovers: [] });
  w.b.work.orch_digest.lines.push({ kind: "plan", head: shut[0], last: shut[2], members: shut, work: "plan 396", title: "396 · 另一个已收尾的plan",
    from: "", former: true, report: "", report_state: "read", report_status: "完成", blocker: "", verdict: "", live: false, tab: false, active: 1, state: "closed", group: "" });
  return { ...w, shut };
}

test("有要露会话的plan是总台树里的块：头行是节点（可折叠），成员挂在它下面，行上不再带编号签（0.52.0，plan 401）", () => {
  const { b, plan } = plansWorld();
  const rr = rows(ext.renderTable(b));
  const subs = rr.filter((r) => attr(r, "data-ogplan"));
  assert.equal(subs.length, 5, "fixture 里的plan 397、398、399、400各有要露的会话，加上 plan 395 那一条");
  assert.ok(subs.some((r) => /397 · 宿主应用并行验收/.test(r)));
  assert.ok(!subs.some((r) => /396/.test(r)), "plan 396 整个已了结，不单写块头");
  const sub = subs.find((r) => /395 · 例行活交给Codex/.test(r))!;
  assert.match(sub, /1 open/);
  assert.equal(attr(sub, "data-lk"), "proj", "块头是车道图的节点，连边");
  assert.equal(attr(sub, "data-lp"), "orch:group:__direct");
  assert.equal(attr(sub, "data-lb"), attr(rr.find((r) => attr(r, "data-lk") === "group")!, "data-lb"), "和总台树里的组同一块（0.53.0 起总台根行在抬头里）");
  const at = rr.indexOf(sub), next = rr[at + 1];
  assert.equal(attr(next, "data-sid"), plan[3], "块头紧挨着它的行");
  assert.equal(attr(next, "data-lp"), "orch:plan:plan 395", "plan的行挂在块头下");
  assert.doesNotMatch(next, /class="lane-label plan-tag"/, "行在自己的块里，块头已经说明");
  assert.match(sub, /data-act="toggleOgrp"[^>]*data-ogk="ogrp:plan-plan-395"/, "点块头折叠这个plan");
});

test("整个已了结的plan并成一行，点开后各plan的已了结会话直接铺开，那一行原位变「收起」（0.51.1）", () => {
  const { b, plan, shut } = plansWorld();
  let rr = rows(ext.renderTable(b));
  const pill = rr.find((r) => attr(r, "data-key") === "rest:plans:__direct")!;
  assert.ok(pill, "有要露会话的 plan 395 不并，plan 396 并成一行");
  assert.match(pill, />3 more closed sessions and 1 plan</);
  assert.equal(attr(pill, "data-open"), "1");
  assert.equal(attr(pill, "data-lp"), "orch:group:__direct");
  assert.ok(rr.every((r) => !shut.includes(attr(r, "data-sid") || "")), "收着时一条都不占行");
  assert.ok(rr.some((r) => attr(r, "data-key") === "rest:plan 395"), "plan 395 自己的「其余9个」照旧");
  try {
    ext.setLaneFold({ "rest:plans:__direct": true });
    rr = rows(ext.renderTable(b));
    const desk = ext.renderedDesk();
    const bar = rr.find((r) => attr(r, "data-key") === "rest:plans:__direct")!;
    assert.equal(attr(bar, "data-open"), "0", "再点一下是收回");
    assert.match(bar, /Collapse the 3 closed sessions you opened/);
    for (const sid of shut) {
      const row = rr.find((r) => attr(r, "data-sid") === sid)!;
      assert.ok(row, "展开后三条都在，不再套一层「其余N个」");
      assert.match(row, /class="lane-label plan-tag"[^>]*>396</);
      assert.ok(rr.indexOf(row) > rr.indexOf(bar), "收起行在它们上面");
    }
    assert.ok(!rr.some((r) => attr(r, "data-key") === "rest:plan 396"), "展开后没有 plan 396 自己的收起条");
    assert.ok(/data-keys="([^"]*)"/.exec(desk)![1].includes("rest:plans:__direct"), "抬头的收起按钮也认这个键");
  } finally { ext.setLaneFold({}); }
});

test("搜索帧里已了结的plan直接铺开，不出并成的那一行（0.51.1）", () => {
  const { b, shut } = plansWorld();
  try {
    ext.setSearchQuery("旧线396");
    const rr = rows(ext.renderTable(b));
    assert.ok(!rr.some((r) => /^rest:plans/.test(attr(r, "data-key") || "")));
    for (const sid of shut) assert.ok(rr.some((r) => attr(r, "data-sid") === sid), "命中的行不能藏在收起的那一行里");
  } finally { ext.setSearchQuery(null); }
});

test("折叠状态只在同一次扩展宿主启动里沿用，窗口重载后回到全收起（0.51.1）", () => {
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  assert.match(SRC, /const HOST_BOOT = Date\.now\(\)\.toString\(36\)/);
  assert.match(SRC, /\(vscode\.getState\(\) \|\| \{\}\)\.laneBoot === HOST_BOOT \? \(vscode\.getState\(\) \|\| \{\}\)\.laneFold \|\| \{\} : \{\}/);
  assert.match(SRC, /laneFold, laneBoot: HOST_BOOT/);
});

test("展开「其余N个」后那一行留在原位改成「收起」，点它收回；表头的收起按钮收的是同一个键（0.51.1）", () => {
  const { b, grp } = closedWorld();
  try {
    ext.setLaneFold({ "rest:grp:site": true });
    const html = ext.renderTable(b), rr = rows(html);
    const desk = ext.renderedDesk();
    const bar = rr.find((r) => attr(r, "data-key") === "rest:grp:site")!;
    assert.ok(bar, "收起行就在原来那行的位置");
    assert.equal(attr(bar, "data-open"), "0", "再点一下是收回");
    assert.match(bar, /codicon-fold"/);
    assert.match(bar, /Collapse the 5 closed sessions you opened/);
    assert.equal(attr(bar, "data-lp"), "orch:group:site");
    for (const sid of grp) assert.ok(rr.some((r) => attr(r, "data-sid") === sid), "展开后各条都在");
    const firstClosed = Math.min(...grp.map((sid) => rr.findIndex((r) => attr(r, "data-sid") === sid)));
    assert.ok(rr.indexOf(bar) < firstClosed, "收起行留在原来「其余N个」那一行的位置：展开出来的已了结行都在它下面");
    assert.doesNotMatch(rr.filter((r) => attr(r, "data-sid") && attr(r, "data-lp") === "orch:group:site").join(""), /class="chip[^"]*"[^>]*>[^<]*(Collapse|收起)/, "不再靠第一行上的小芯片");
    assert.ok(/data-keys="([^"]*)"/.exec(desk)![1].includes("rest:grp:site"), "抬头的收起按钮也认这个键");
  } finally { ext.setLaneFold({}); }
});

test("组内接力与普通线共用行序和一条收起行，较老接力不再固定首行", () => {
  const b = fixture();
  const lead = b.work.orch_digest.lines.find((x: any) => x.group === "hog" && x.members.length > 1);
  const s = b.sessions.find((x: any) => x.session_id === lead.last);
  Object.assign(s, { first_user_ts: 1, mtime: 2 });
  const rr = rows(ext.renderTable(b));
  const hog = rr.filter((r) => attr(r, "data-lp") === "orch:group:hog");
  assert.ok(hog.length >= 3);
  assert.notEqual(attr(hog[0], "data-sid"), s.session_id);
  assert.ok(hog.some((r) => attr(r, "data-sid") === s.session_id));
  assert.ok(hog.every((r) => !/class="lane-label">lead</.test(r)));
  const rests = rr.filter((r) => /^rest:/.test(attr(r, "data-key") || "") && attr(r, "data-lp") === "orch:group:hog");
  assert.ok(rests.length <= 1, "同一个组里不并排出两行「其余N个」");
  assert.ok(!rr.some((r) => /^rest:lead:/.test(attr(r, "data-key") || "")));
});

test("旧摘要的身份字段不改变组行、成员行序或折叠", () => {
  const b = fixture();
  const expected = ext.renderTable(b);
  const g = b.work.orch_digest.groups.find((x: any) => x.slug === "hog");
  const line = b.work.orch_digest.lines.find((x: any) => x.group === g.slug);
  line.leader_of = g.slug;
  for (const state of ["running", "idle", "decide", "bad_config", "unknown", "orch"]) {
    Object.assign(g, { leader_head: line.head, leader_last: line.last, leader_state: state, relays: 2, note: "旧字段" });
    assert.equal(ext.renderTable(b), expected, state);
  }
});

test("组行与直管行的花费列写本节点的金额：单引擎合计、缺金额不写$、记录为0写$0.00、混合不合计（0.54.0，0.53.0回归）", () => {
  const b = fixture();
  const costCell = (slug: string) => {
    const r = rows(ext.renderTable(b)).find((x) => attr(x, "data-ogrp") === slug)!;
    return /<td class="num">.*?<\/td>/.exec(r)![0]; // 花费格（上下文格的类是 num ctx nd-stat）
  };
  ctl.config.columns = ["ctx", "cost"];
  try {
    assert.match(costCell("hog"), /<td class="num"><span class="lh-cost">\$0\.80<\/span><\/td>/, "宿主应用组：CC 6条 $0.80 写进花费列");
    assert.equal(costCell("__direct"), `<td class="num"></td>`, "直管是CC与Codex混合：花费列不合计，分段在行内");
    for (const s of b.sessions) delete s.cost_usd;
    assert.equal(costCell("hog"), `<td class="num"></td>`, "一条金额都没有：不写$");
    for (const s of b.sessions) s.cost_usd = 0;
    assert.match(costCell("hog"), /\$0\.00/, "记录为0：写$0.00");
  } finally { ctl.config.columns = []; }
});

test("窄屏只藏单引擎的行内金额（花费列有），混合的换成不带条数的短写，不再整段藏掉（0.54.0）", () => {
  assert.doesNotMatch(SRC, /#board tr\.orch-grp \.engine-summary, #deskbar \.engine-summary \{ display: none; \}/, "0.53.0窄屏一律藏金额的规则删掉了");
  assert.match(SRC, /#board tr\.orch-grp \.lh-in > \.engine-summary \{ flex: none;/, "行内金额不截断");
});

test("组行上直接写这个组的金额，口径长说明只挂在金额数字自己的悬停上（0.51.1）", () => {
  const b = fixture();
  const row = rows(ext.renderTable(b)).find((r) => attr(r, "data-ogrp") === "hog")!;
  const sum = /<span class="engine-summary" title="([^"]*)">([^<]*)<\/span>/.exec(row)!;
  assert.ok(sum, "组行有金额");
  assert.match(sum[2], /^(CC|Codex) \d+ sessions?/);
  assert.match(sum[1], /Only recorded costs are summed/);
  const tip = /^<tr[^>]* title="([^"]*)"/.exec(row)![1];
  assert.doesNotMatch(tip, /Only recorded costs|engine-summary/);
});
