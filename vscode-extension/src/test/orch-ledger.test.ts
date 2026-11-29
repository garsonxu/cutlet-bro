// 总台台账（0.54.7）：普通点击打开同目录orch-inflight.md；交接快照是Alt/Option次入口。
// 用真实临时文件验证渲染目标与宿主放行，不替换文件存在性检查。
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

const home = makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
const ext = loadExtension();
const SID = "d0540000-0000-4000-8000-000000000006";

function files(name: string, withLedger = true) {
  const dir = path.join(home, name, "handoffs");
  fs.mkdirSync(dir, { recursive: true });
  const handoff = path.join(dir, "handoff-orch-demo.md");
  const ledger = path.join(dir, "orch-inflight.md");
  fs.writeFileSync(handoff, "# 合成交接\n");
  if (withLedger) fs.writeFileSync(ledger, "# 合成台账\n");
  return { handoff, ledger };
}

function board(handoff: string, remote = false) {
  return { usage: null, wsl: null,
    sessions: [{ session_id: SID, title: "总台样例", state: "TAKEOVER", bucket: "ready", mtime: Date.now() / 1000,
      work_item: "编排会话", handoff_ref: handoff, __remote: remote }],
    work: { root: path.dirname(path.dirname(handoff)), orch_chain: [SID],
      items: [{ id: "编排会话", title: "", members: [SID], current: SID, under_orch: false, takeovers: [] }] },
  };
}

function button(handoff: string): string {
  ext.renderTable(board(handoff));
  return /<span class="lane-ledger"[^>]*>/.exec(ext.renderedDesk())?.[0] || "";
}
const attr = (html: string, key: string) => new RegExp(` ${key}="([^"]*)"`).exec(html)?.[1]
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&") || "";

test("台账路径从交接目录派生，不依赖根目录名称；交接路径保留为次入口", () => {
  for (const name of ["first-root", "another root"]) {
    const f = files(name);
    const b = button(f.handoff);
    assert.equal(attr(b, "data-path"), f.ledger);
    assert.equal(attr(b, "data-handoff"), f.handoff);
  }
});

test("台账缺失时图标退回交接文件，提示明确写退回，中英文都保留两种点击", () => {
  const f = files("no-ledger", false);
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    try {
      const b = button(f.handoff);
      assert.equal(attr(b, "data-path"), f.handoff);
      assert.equal(attr(b, "data-handoff"), f.handoff);
      const tip = attr(b, "title");
      assert.match(tip, /orch-inflight\.md/);
      assert.match(tip, /Alt/);
      assert.match(tip, /Option/);
      assert.ok(tip.includes(path.basename(f.handoff)));
      assert.match(tip, lang === "zh" ? /不存在.*退回/ : /missing.*fall back/);
    } finally { delete ctl.config.locale; }
  }
});

test("台账存在时悬停写台账用途与Alt/Option交接入口，不误报退回", () => {
  const f = files("tips");
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    try {
      const tip = attr(button(f.handoff), "title");
      assert.match(tip, lang === "zh" ? /^台账：orch-inflight\.md，各条线的推进方、上次进展和下一个节点都在里面。点它打开；按住Alt（macOS为Option）点开当前这一棒的交接文件 / : /^ledger: orch-inflight\.md/);
      assert.match(tip, /Alt/);
      assert.match(tip, /Option/);
      assert.ok(tip.includes(path.basename(f.handoff)));
      assert.doesNotMatch(tip, /退回|fall back/);
    } finally { delete ctl.config.locale; }
  }
});

test("没有有效handoffs交接路径时不画台账图标，包括带../的路径", () => {
  const f = files("invalid");
  for (const p of ["", "relative/handoffs/handoff-a.md", path.join(home, "handoff-a.md"),
    `${path.dirname(f.handoff)}/../handoffs/handoff-orch-demo.md`,
    f.handoff.replace("handoff-orch-demo.md", "other.md")]) {
    assert.equal(button(p), "", p);
  }
});

test("宿主只新增放行本帧本机交接文件同目录的orch-inflight.md，原交接文件仍放行", async () => {
  const f = files("allowed");
  ext.setLastBoard(board(f.handoff));
  ctl.reset();
  for (const p of [f.ledger, f.handoff]) await ext.handleMessage({ action: "openHandoff", path: p });
  assert.deepEqual(ctl.docs.map((d) => d.path), [f.ledger, f.handoff]);
  assert.ok(ctl.docs.every((d) => (d.opts as { preview?: boolean }).preview === true));
});

test("宿主拒绝别处同名文件、同目录其他Markdown、../及伪造路径，不因文件存在而放行", async () => {
  const f = files("guard"), other = files("elsewhere");
  const arbitrary = path.join(path.dirname(f.handoff), "other.md");
  fs.writeFileSync(arbitrary, "# 其他文档\n");
  ext.setLastBoard(board(f.handoff));
  ctl.reset();
  for (const p of [other.ledger, other.handoff, arbitrary,
    `${path.dirname(f.handoff)}/../handoffs/orch-inflight.md`,
    `${path.dirname(f.handoff)}/../handoffs/handoff-orch-demo.md`,
    `${path.dirname(f.handoff)}/./orch-inflight.md`, f.ledger.replace(/\//g, "\\"), "", null, 42]) {
    await ext.handleMessage({ action: "openHandoff", path: p });
  }
  assert.equal(ctl.docs.length, 0);
  const traversalRef = `${path.dirname(f.handoff)}/../handoffs/handoff-orch-demo.md`;
  ext.setLastBoard(board(traversalRef));
  for (const p of [traversalRef, f.ledger]) await ext.handleMessage({ action: "openHandoff", path: p });
  assert.equal(ctl.docs.length, 0, "交接路径自身带../也不得作为放行依据");
});

test("远端会话不能给本机文件放行；换帧后的旧交接与旧台账也不放行", async () => {
  const f = files("old"), current = files("current");
  ctl.reset();
  for (const b of [board(f.handoff, true), board(current.handoff), { sessions: [] }]) {
    ext.setLastBoard(b);
    for (const p of [f.ledger, f.handoff]) await ext.handleMessage({ action: "openHandoff", path: p });
  }
  assert.equal(ctl.docs.length, 0);
});

test("台账缺失时宿主退回交接，包括渲染后文件才消失；两者都缺失时不打开", async () => {
  const f = files("missing-on-click", false);
  ctl.reset();
  ext.setLastBoard(board(f.handoff));
  await ext.handleMessage({ action: "openHandoff", path: f.ledger });
  assert.deepEqual(ctl.docs.map((d) => d.path), [f.handoff]);

  const race = files("disappeared");
  const target = attr(button(race.handoff), "data-path");
  fs.renameSync(race.ledger, `${race.ledger}.saved`);
  ext.setLastBoard(board(race.handoff));
  await ext.handleMessage({ action: "openHandoff", path: target });
  assert.deepEqual(ctl.docs.map((d) => d.path), [f.handoff, race.handoff]);
  fs.renameSync(race.handoff, `${race.handoff}.saved`);
  await ext.handleMessage({ action: "openHandoff", path: target });
  await ext.handleMessage({ action: "openHandoff", path: race.handoff });
  assert.equal(ctl.docs.length, 2);
});

test("同目录有多棒交接时，台账在点击前消失仍退回图标所指的当前这一棒", async () => {
  const f = files("shared-directory");
  const current = path.join(path.dirname(f.handoff), "handoff-current.md");
  fs.writeFileSync(current, "# 当前这一棒\n");
  const target = attr(button(current), "data-path");
  fs.renameSync(f.ledger, `${f.ledger}.saved`);
  const b = board(current);
  b.sessions.unshift({ ...b.sessions[0], session_id: "old-orch", handoff_ref: f.handoff });
  ext.setLastBoard(b);
  ctl.reset();
  await ext.handleMessage({ action: "openHandoff", path: target, handoff: current });
  assert.deepEqual(ctl.docs.map((d) => d.path), [current]);
  ctl.reset();
  await ext.handleMessage({ action: "openHandoff", path: target, handoff: path.join(home, "unrelated.md") });
  assert.equal(ctl.docs.length, 0, "伪造的交接路径不能选定退回目标");
});
