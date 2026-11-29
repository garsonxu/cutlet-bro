import { test, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";
import { makeHome, loadExtension, findExtensionRoot } from "./_fixture";
import { installVscodeStub } from "./_stub";

makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
ctl.config.locale = "zh";
const ext = loadExtension();
afterEach(() => {
  const f = ext.currentStatusFilter();
  if (f) ext.toggleStatusFilter(f);
  ext.setLaneFold({});
});
const s = (id: string, state = "RUN", extra = {}) => ({ session_id: id, title: id, state,
  mtime: 100, bucket: "busy", project_dir: "p", ...extra });
const board = (sessions: any[], extra = {}) => ({ sessions, usage: null, wsl: null, ...extra });
const ids = (html: string) => [...html.matchAll(/<tr\b[^>]*class="[^"]*s-row[^>]*data-sid="([^"]+)"/g)].map((m) => m[1]);

test("筛选只认现有RUN与卡住警告，不把等授权或普通等你当成在跑", () => {
  for (const state of ["RUN", "STALLED", "THINKING_STALL", "AWAIT_PERM", "TAKEOVER", "PENDING", "INTERRUPTED", "DONE", "UNKNOWN", "NEW_STATE"]) {
    assert.equal(ext.statusMatches(s("x", state), "running"), state === "RUN");
    assert.equal(ext.statusMatches(s("x", state), "stuck"), ["STALLED", "THINKING_STALL"].includes(state));
  }
});

test("两个筛选互斥，同一按钮取消，忽略未知输入", async () => {
  await ext.handleMessage({ type: "statusFilter", filter: "running" });
  assert.equal(ext.currentStatusFilter(), "running");
  await ext.handleMessage({ type: "statusFilter", filter: "stuck" });
  assert.equal(ext.currentStatusFilter(), "stuck");
  await ext.handleMessage({ type: "statusFilter", filter: "bad" });
  assert.equal(ext.currentStatusFilter(), "stuck");
  await ext.handleMessage({ type: "statusFilter", filter: "stuck" });
  assert.equal(ext.currentStatusFilter(), "");
});

test("筛选穿透真实树夹具中的事务组与plan，仅按活动倒序平铺，取消恢复原树", () => {
  const b = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "..", "ui-states", "tree-fixture.json"), "utf8"));
  ext.setLaneFold({ "proj:plan 397": false });
  const original = ext.renderTable(b);
  ext.toggleStatusFilter("running");
  const html = ext.renderTable(b);
  assert.deepEqual(ids(html), b.sessions.filter((x: any) => x.state === "RUN").sort((a: any, b: any) => b.mtime - a.mtime).map((x: any) => x.session_id));
  assert.doesNotMatch(html, /group-header|lane-head|presence-head|data-ogk=|data-lk=/);
  ext.toggleStatusFilter("running");
  assert.equal(ext.renderTable(b), original);
});

test("筛选刷新后按新状态重画，并有各自的空状态", () => {
  ext.toggleStatusFilter("stuck");
  assert.deepEqual(ids(ext.renderTable(board([s("old", "STALLED"), s("new", "THINKING_STALL", { mtime: 101 })]))), ["new", "old"]);
  assert.match(ext.renderTable(board([s("old")])), /暂无疑似卡住或无响应的会话/);
  ext.toggleStatusFilter("running");
  assert.match(ext.renderTable(board([])), /暂无运行中的会话/);
});

test("需要你在场车道置顶、无折叠动作，成员只出现一次，不受原组影响", () => {
  const b = board([s("normal"), s("meeting", "RUN", { presence: "meeting", group: "组A" }),
    s("auth", "TAKEOVER", { presence: "auth", bucket: "ready", mtime: 101 })]);
  const html = ext.renderTable(b);
  assert.deepEqual(ids(html), ["auth", "meeting", "normal"]);
  assert.match(html, /<tr class="presence-head"><td colspan="\d+"><span role="heading" aria-level="3">需要你在场/);
  const first = html.slice(html.indexOf('class="presence-head"'), html.lastIndexOf("<tr", html.indexOf('data-sid="normal"')));
  assert.doesNotMatch(first, /data-gid=|data-ogm=|data-lk=|data-act="(?:toggle|laneFold)/);
  assert.equal(b.sessions[1].group, "组A");
});

test("抽出真实plan成员后，剩余会话不丢失也不重复，工作摘要不被改写", () => {
  const b = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "..", "ui-states", "tree-fixture.json"), "utf8"));
  b.sessions.filter((x: any) => x.work_item === "plan 397").slice(0, 2).forEach((x: any) => x.presence = "meeting");
  const before = JSON.stringify(b);
  // 搜索态展开所有折叠摘要，检查整个可渲染集合。
  ext.setSearchQuery("all");
  try {
    const got = ids(ext.renderTable({ ...b, __query: "all" }));
    assert.equal(new Set(got).size, got.length);
    const root = b.work.orch_chain[0];
    assert.ok(ext.renderedDesk().includes(`session=${root}`), "编排根仍在固定头部");
    assert.deepEqual([...got].sort(), b.sessions.filter((x: any) => x.session_id !== root).map((x: any) => x.session_id).sort());
    assert.equal(JSON.stringify(b), before);
  } finally { ext.setSearchQuery(null); }
});

test("空车道与远端缺标记正常显示，状态筛选时车道成员仍按状态参与", () => {
  assert.match(ext.renderTable(board([])), /暂无需要你在场的会话/);
  const b = board([s("local", "RUN", { presence: "meeting" }), s("remote", "RUN", { __remote: true, presence: "meeting" })]);
  ext.toggleStatusFilter("running");
  const html = ext.renderTable(b);
  assert.deepEqual(ids(html), ["local", "remote"]);
  assert.doesNotMatch(html, /presence-head|group-header/);
});

test("筛选按钮是有读屏状态的原生按钮，重建骨架保留当前筛选", () => {
  ext.toggleStatusFilter("stuck");
  const html = ext.renderShell();
  assert.match(html, /<button[^>]*data-filter="running" aria-pressed="false">在跑<\/button>/);
  assert.match(html, /<button[^>]*data-filter="stuck" aria-pressed="true">卡住了？<\/button>/);
  assert.match(html, /id="filter-result"[^>]*role="status" aria-live="polite"/);
});

test("整个看板为空时保留原空状态，空车道只占一行", () => {
  const empty = ext.renderTable(board([]));
  assert.match(empty, /（窗口内无活跃会话）/);
  assert.match(ext.renderTable(board([s("normal")])), /class="presence-empty"/);
  assert.doesNotMatch(empty, /<tr class="presence-empty"/);
});

test("英文在场标题与结果数不使用不自然的称谓或单复数后缀", () => {
  ctl.config.locale = "en";
  try {
    assert.match(ext.renderTable(board([])), /Needs you/);
    assert.match(ext.renderShell(), /Filtered sessions: \{n\}/);
  } finally { ctl.config.locale = "zh"; }
});

test.skip("只有状态筛选帧携带隐藏会话的多选元数据（要宿主的UI截图工具链，本仓库不带）", () => {
  const root = findExtensionRoot();
  const { loadWithExports } = require(path.join(root, "..", "ui-states", "theme.js"));
  const view = loadWithExports(path.join(root, "out", "extension.js"),
    "exports.__payload = boardData;", ["__payload"]);
  const b = board([s("local"), s("remote", "RUN", { __remote: true })]);
  assert.equal("selectionRows" in view.__payload(b), false);
  view.toggleStatusFilter("running");
  assert.deepEqual(view.__payload(b).selectionRows, [{ id: "local", proj: "p", live: false }]);
  view.toggleStatusFilter("running");
  assert.equal("selectionRows" in view.__payload(b), false);
});
