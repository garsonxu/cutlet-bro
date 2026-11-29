// 组收起的显隐（0.21.1）：组收起时，组里所有带 data-gid 的行都藏，组头留着。
//
// 0.21.0 之前 applyCollapse 只认 `tr.s-row, tr.agent-row`，车道图后来加的三种行（plan块头 `lane-head`、
// 收起行 `lane-pill`、编排会话里的plan行 `lane-proj`）也带 data-gid，却不在选择器里：组收起后组里只剩
// 「306 · …」块头和两行「整条线已了结」，看着像那条plan的会话全被折叠了；点收起行，展开出来的会话行
// 又被组收起藏掉、收起行本身消失，看上去就是「点了还是折叠的」。
//
// 做法：从 renderShell 的内联脚本里切出 applyDefaultCollapse 与 applyCollapse 的源码，在一个最小的
// 假 DOM 上真跑一遍；行取自 renderTable 的真渲染（带组的plan块），不手搓。假 DOM 只认这两个函数用到的
// 选择器写法，认不得就抛错，免得选择器改了、假 DOM 静默全不匹配而测试照绿。
//
// 0.22.0 加「单独的会话」那一条的收起（键 solo:<段键>，成员行带 data-solo），和 Shift 区间选跳过藏着的行
// （toggleSel 同样切出来真跑）。

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

/** renderShell 内联脚本里一个函数的完整源码（到函数体收尾的那个 `    }`）。 */
function scriptFn(name: string): string {
  const shell = SRC.indexOf("function renderShell(");
  const at = SRC.indexOf(`    function ${name}(`, shell);
  assert.ok(shell > 0 && at > 0, `找不到 ${name}`);
  const end = SRC.indexOf("\n    }", at);
  const fn = SRC.slice(at, end) + "\n    }";
  // 源码文本就是 webview 里跑的代码，前提是这一段里没有模板插值、没有要模板字面量反转义的东西
  assert.doesNotMatch(fn, /\$\{|`|\\/, `${name} 里有模板插值或转义，源码文本不等于 webview 里跑的代码`);
  return fn;
}

interface Row { cls: Set<string>; attrs: Map<string, string>; style: { display: string } }

function parseRows(html: string): Row[] {
  return [...html.matchAll(/<tr\b[^>]*>/g)].map((m) => {
    const attrs = new Map([...m[0].matchAll(/\s([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]] as [string, string]));
    return { cls: new Set((attrs.get("class") || "").split(/\s+/).filter(Boolean)), attrs, style: { display: "" } };
  });
}

/** 一段复合选择器：`tr`、`.类`、`[属性]`、`[属性="值"]`、`:not(.类)`。别的写法抛错。 */
function matchCompound(r: Row, sel: string): boolean {
  const m = /^(tr)?((?:\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]|:not\(\.[\w-]+\))*)$/.exec(sel);
  if (!m) throw new Error(`假 DOM 不认这个选择器：${sel}`);
  for (const p of m[2].match(/\.[\w-]+|\[[^\]]+\]|:not\(\.[\w-]+\)/g) || []) {
    if (p.startsWith(".")) { if (!r.cls.has(p.slice(1))) return false; continue; }
    if (p.startsWith(":not(")) { if (r.cls.has(p.slice(6, -1))) return false; continue; }
    const a = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(p)!;
    if (!r.attrs.has(a[1]) || (a[2] !== undefined && r.attrs.get(a[1]) !== a[2])) return false;
  }
  return true;
}

function fakeDocument(rows: Row[]) {
  // 同一行每次查出来是同一个对象：toggleSel 靠 indexOf 认被点的那一行
  const W = new Map<Row, object>();
  const wrap = (r: Row) => W.get(r) || W.set(r, {
    classList: {
      contains: (c: string) => r.cls.has(c),
      toggle: (c: string, on: boolean) => { if (on) r.cls.add(c); else r.cls.delete(c); },
    },
    getAttribute: (k: string) => (r.attrs.has(k) ? r.attrs.get(k)! : null),
    setAttribute: (k: string, v: string) => { r.attrs.set(k, v); },
    querySelector: () => null,            // 组头里的 .grp-arrow：假 DOM 不建子节点
    closest: () => null,
    // 藏着的行量不到盒子：内联 display:none（收起）或筛掉（f-miss）
    getClientRects: () => (r.style.display === "none" || r.cls.has("f-miss") ? [] : [{}]),
    style: r.style,
  }).get(r)!;
  return {
    querySelectorAll(sel: string) {
      const parts = sel.split(",").map((x) => x.trim());
      // 带后代组合子的（`tr.s-row .mates`）找的是行里的子节点，假 DOM 的行没有子节点
      return rows.filter((r) => parts.some((p) => !/\s/.test(p) && matchCompound(r, p))).map(wrap);
    },
  };
}

function runCollapse(rows: Row[], collapsed: string[], lastFull = true): void {
  const body = `${scriptFn("applyDefaultCollapse")}\n${scriptFn("applyCollapse")}\napplyCollapse();`;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("document", "collapsed", "expanded", "vgSeen", "persistCollapse", "lastFull", body)(
    fakeDocument(rows), new Set(collapsed), new Set(), new Set(), () => undefined, lastFull);
}

let n = 0;
const T0 = Date.now() / 1000 - 3600;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `gsid${n}`, title: `g${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: T0 + n, first_user_ts: T0 + n,
    live: true, group: "孵化器", group_id: "g1", virtual_group: "",
    ...over,
  };
}

/** 组「孵化器」里一个plan块：两条整条已了结的线（收成两行 lane-pill）+ 一个没了结的当前这一棒，块上有树头；
 *  组外再放一个未分组的会话，看它不受组收起牵连。 */
function world() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s: Record<string, any> = {};
  const closed = { bucket: "done", manual_done: false };
  const mk = (k: string, o: object) => { s[k] = sess({ title: k, work_item: "plan 306", ...closed, ...o }); };
  mk("A1", {});
  mk("B", { branch_of: s.A1.session_id });
  mk("A2", { chain_parent: s.A1.session_id });
  mk("C1", {});
  mk("C2", { chain_parent: s.C1.session_id });
  mk("D", { bucket: "ready" });
  const id = (k: string) => s[k].session_id;
  const work = { root: "/p", orch_chain: [], items: [{ id: "plan 306", title: "306 · 孵化器", members: Object.values(s).map((x) => x.session_id),
    current: id("D"), under_orch: false, takeovers: [[id("A2"), id("C1")]] }] };
  const solo = sess({ title: "solo", group: "", group_id: "" });
  return ext.renderTable({ usage: null, wsl: null, sessions: [...Object.values(s), solo], work, groups: [{ name: "孵化器", id: "g1" }] });
}

const kind = (r: Row) => ["group-header", "lane-head", "lane-pill", "lane-proj", "s-row", "agent-row"].find((k) => r.cls.has(k)) || "?";

test("组收起：组里的树头、收起行、会话行都藏，组头留着；组外的行照常显示（0.21.1）", () => {
  const rows = parseRows(world());
  const gid = rows.find((r) => r.cls.has("group-header") && r.attrs.get("data-act") === "toggleGroup")?.attrs.get("data-gid");
  assert.ok(gid, "夹具没渲染出组头");
  const inG = rows.filter((r) => r.attrs.get("data-gid") === gid && !r.cls.has("group-header"));
  for (const k of ["lane-head", "lane-pill", "s-row"]) assert.ok(inG.some((r) => r.cls.has(k)), `夹具里组内没有 ${k} 行`);

  runCollapse(rows, [gid!]);
  const leak = inG.filter((r) => r.style.display !== "none").map(kind);
  assert.deepEqual(leak, [], `组收起后还露着：${leak.join("、")}`);
  const head = rows.find((r) => r.cls.has("group-header") && r.attrs.get("data-gid") === gid)!;
  assert.equal(head.style.display, "", "组头被藏了");
  const outside = rows.filter((r) => r.cls.has("s-row") && r.attrs.get("data-gid") !== gid);
  assert.ok(outside.length > 0 && outside.every((r) => r.style.display === ""), "组外的会话行被牵连藏了");

  runCollapse(rows, []);
  assert.deepEqual(inG.filter((r) => r.style.display !== "").map(kind), [], "组展开后组里的行没全露回来");
});

test("组收起：编排会话里的 plan 行（lane-proj）同样跟着组走；agent 行跟它上面那一行走（0.21.1）", () => {
  // lane-proj 只出现在编排会话那一段（data-gid="__orch"，段头钉住不可折），这里只核显隐规则本身认它
  const tr = (cls: string, gid?: string): Row =>
    ({ cls: new Set(cls.split(" ")), attrs: new Map([["class", cls], ...(gid ? [["data-gid", gid]] as [string, string][] : [])]), style: { display: "" } });
  const rows = [tr("group-header", "g:x"), tr("lane-head", "g:x"), tr("lane-proj", "g:x"), tr("s-row", "g:x"), tr("agent-row", "g:x"),
    tr("lane-pill", "g:x"), tr("s-row"), tr("agent-row")];
  runCollapse(rows, ["g:x"]);
  assert.deepEqual(rows.map((r) => r.style.display), ["", "none", "none", "none", "none", "none", "", ""]);
});

/** 组「G」：一条两棒的接力（有树头的块）+ 两个单独的会话；未分组：一条接力 + 一个单独的会话。 */
function soloWorld() {
  const g = { group: "G", group_id: "g1" };
  const u = { group: "", group_id: "" };
  const ga = sess({ title: "ga", ...g });
  const gb = sess({ title: "gb", chain_parent: ga.session_id, ...g });
  const ua = sess({ title: "ua", ...u });
  const ub = sess({ title: "ub", chain_parent: ua.session_id, ...u });
  const ss = [sess({ title: "gs1", ...g }), sess({ title: "gs2", ...g }), sess({ title: "us1", ...u })];
  return ext.renderTable({ usage: null, wsl: null, sessions: [gb, ga, ub, ua, ...ss], groups: [{ name: "G", id: "g1" }] });
}
const titleOf = (r: Row) => r.attrs.get("data-title") || "";

test("「单独的会话」收起：这一条的成员行藏、头留着，块与别的段不动；组收起时头跟着组藏（0.22.0）", () => {
  const rows = parseRows(soloWorld());
  const head = rows.find((r) => r.cls.has("solo-head") && r.attrs.get("data-gid") === "g:g1");
  assert.ok(head, "夹具没渲染出组 G 的「单独的会话」头");
  const key = head!.attrs.get("data-solo")!;
  assert.equal(key, "solo:g:g1");
  const vis = () => rows.filter((r) => r.cls.has("s-row") && r.style.display !== "none").map(titleOf).sort();

  runCollapse(rows, [key]);
  assert.deepEqual(vis(), ["ga", "gb", "ua", "ub", "us1"]);
  assert.equal(head!.style.display, "", "头这一行留着，点它才展得开");
  assert.ok(head!.cls.has("folded"), "收起时头这一行底边画分界");

  runCollapse(rows, ["g:g1"]);
  assert.equal(head!.style.display, "none", "组收起：头这一行跟着组藏");
  assert.deepEqual(vis(), ["ua", "ub", "us1"]);
  assert.ok(!head!.cls.has("folded"));

  runCollapse(rows, []);
  assert.deepEqual(vis(), ["ga", "gb", "gs1", "gs2", "ua", "ub", "us1"]);
  assert.equal(head!.style.display, "");
});

function runToggleSel(rows: Row[], sel: Set<string>, anchor: string | null, sid: string, shift: boolean): string | null {
  const body = `let selAnchor = anchor;\n${scriptFn("toggleSel")}\n`
    + `toggleSel(document.querySelectorAll("tr[data-sid]").find((r) => r.getAttribute("data-sid") === sid), shift);\nreturn selAnchor;`;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function("document", "sel", "anchor", "sid", "shift", "persistSel", "applySel", body)(
    fakeDocument(rows), sel, anchor, sid, shift, () => undefined, () => undefined);
}

test("Shift 区间选跳过藏着的行（收着的组、收着的「单独的会话」、筛掉的）；锚点藏起时退回只切换这一行（0.22.0）", () => {
  const tr = (sid: string, more: Record<string, string> = {}, cls = "s-row"): Row =>
    ({ cls: new Set(cls.split(" ")), attrs: new Map([["class", cls], ["data-sid", sid], ...Object.entries(more)]), style: { display: "" } });
  const rows = [tr("a"), tr("b", { "data-solo": "solo:__flat" }), tr("c"), tr("d", { "data-gid": "g:x" }), tr("e", {}, "s-row f-miss"),
    tr("f", {}, "s-row remote"), tr("g")];
  runCollapse(rows, ["solo:__flat", "g:x"]);
  assert.deepEqual(rows.map((r) => r.style.display), ["", "none", "", "none", "", "", ""]);

  let sel = new Set(["a"]);
  assert.equal(runToggleSel(rows, sel, "a", "g", true), "a", "区间选不换锚点");
  assert.deepEqual([...sel].sort(), ["a", "c", "g"]);

  // 锚点 b 收起来了：原来区间不选、这一行也不切，点了没反应
  sel = new Set(["b"]);
  assert.equal(runToggleSel(rows, sel, "b", "c", true), "c");
  assert.deepEqual([...sel].sort(), ["b", "c"]);

  // 不按 Shift：照旧切换这一行、锚点换成它
  sel = new Set(["c"]);
  assert.equal(runToggleSel(rows, sel, "a", "c", false), "c");
  assert.deepEqual([...sel], []);
});

test("编排会话段的小段收起（0.44.0）：带这一段段键的行都藏（含「等外部N条」与 agent 行），小段头留着、标收起；别的段不动；搜索帧里不收", () => {
  const tr = (cls: string, more: Record<string, string> = {}): Row =>
    ({ cls: new Set(cls.split(" ")), attrs: new Map([["class", cls], ["data-gid", "__orch"], ...Object.entries(more)]), style: { display: "" } });
  const P = { "data-ogm": "ogrp:product" }, D = { "data-ogm": "ogrp:__direct" };
  const rows = [tr("group-header lane-orchhdr"),
    tr("lane-head orch-grp", { "data-ogk": "ogrp:product", "aria-expanded": "true" }), tr("s-row", P), tr("lane-pill", P), tr("wait-head", P),
    tr("lane-head orch-grp orch-direct", { "data-ogk": "ogrp:__direct", "aria-expanded": "true" }), tr("s-row", D), tr("lane-proj", D)];
  rows.splice(3, 0, { cls: new Set(["agent-row"]), attrs: new Map([["class", "agent-row"]]), style: { display: "" } });
  runCollapse(rows, ["ogrp:product"]);
  assert.deepEqual(rows.map((r) => r.style.display), ["", "", "none", "none", "none", "none", "", "", ""]);
  assert.ok(rows[1].cls.has("folded") && rows[1].attrs.get("aria-expanded") === "false", "小段头标收起");
  assert.ok(!rows[6].cls.has("folded") && rows[6].attrs.get("aria-expanded") === "true", "直管不受牵连");
  runCollapse(rows, ["ogrp:product"], false);
  assert.deepEqual(rows.map((r) => r.style.display), ["", "", "", "", "", "", "", "", ""], "搜索帧：命中的行不藏在收起的段里");
  assert.ok(!rows[1].cls.has("folded"));
  runCollapse(rows, []);
  assert.ok(rows.every((r) => r.style.display === ""));
});

test("整行用户组和单会话折叠：搜索显示命中行，回全量帧恢复原折叠", () => {
  const rows = parseRows(world());
  const head = rows.find((r) => r.attrs.get("data-act") === "toggleGroup")!;
  const gid = head.attrs.get("data-gid")!;
  const solo = rows.find((r) => r.attrs.get("data-solo"))?.attrs.get("data-solo") || "solo:missing";
  const hidden = rows.filter((r) => !r.cls.has("group-header") && (r.attrs.get("data-gid") === gid || r.attrs.get("data-solo") === solo));
  runCollapse(rows, [gid, solo]);
  assert.ok(hidden.some((r) => r.style.display === "none"));
  runCollapse(rows, [gid, solo], false);
  assert.ok(hidden.every((r) => r.style.display === ""), "搜索命中行不能被用户组或单会话折叠藏住");
  runCollapse(rows, [gid, solo]);
  assert.ok(hidden.some((r) => r.style.display === "none"), "回到全量帧后恢复原键");
});
