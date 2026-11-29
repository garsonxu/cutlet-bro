// 归属的前端：行上的plan标记、编排会话与兼做、远端行不画、
// 「没找到工作根」提示只对按宿主仓库约定交接的人出现、右键菜单两项的声明与接线、plan选项列表。
//
// 口径同 fan.test.ts：只看结构（class / data-* / 出现次序），文案只核插值进去的plan标题。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
const ext = loadExtension();

let n = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  n += 1;
  return {
    session_id: `wsid${n}`, title: `w${n}`, state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 0, mtime: Date.now() / 1000,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}
const WORK = {
  root: "/p", orch_chain: ["wsid1"],
  items: [
    { id: "编排会话", title: "", members: [], current: "", under_orch: false, takeovers: [] },
    { id: "plan 284", title: "284 · 会话图", members: [], current: "", under_orch: true, takeovers: [] },
    { id: "plan 288", title: "288 · 合规框架", members: [], current: "", under_orch: false, takeovers: [] },
  ],
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const board = (sessions: any[], work: any = WORK) => ({ usage: null, wsl: null, sessions, work });
const at = (html: string, title: string) => html.indexOf(`class="title-txt">${title}<`);
const rowOf = (html: string, title: string) =>
  html.slice(html.lastIndexOf("<tr", at(html, title)), html.indexOf("</tr>", at(html, title)));
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

test("plan标记：标题后一个带 milestone 图标的编号，悬停写plan标题；编排会话只写字；兼做的虚线框另挂一个", () => {
  const orch = sess({ title: "orchRow", work_item: "编排会话", also_on: "plan 288" });
  const p = sess({ title: "planRow", work_item: "plan 284" });
  const loose = sess({ title: "looseRow" });
  // 编排会话不在本帧（orch_chain 指别处）：orchRow 不进编排会话那一段，标记照常挂（编排会话那一段里不挂，见 lane.test.ts）
  const html = ext.renderTable(board([orch, p, loose], { ...WORK, orch_chain: ["elsewhere"] }));
  const pr = rowOf(html, "planRow");
  assert.match(pr, /<span class="wk" title="[^"]*"><i class="codicon codicon-milestone"><\/i>284<\/span>/);
  assert.match(unesc(pr), /title="[^"]*284 · 会话图/);
  const dr = rowOf(html, "orchRow");
  assert.match(dr, /<span class="wk orch" title="[^"]*">[^<]+<\/span><span class="wk also" title="[^"]*"><i class="codicon codicon-milestone"><\/i>288<\/span>/);
  assert.match(unesc(dr), /288 · 合规框架/);
  assert.doesNotMatch(rowOf(html, "looseRow"), /class="wk/, "散会话不挂标记");
  // 标记排在标题后面：标题文本在前
  assert.ok(pr.indexOf(">planRow<") < pr.indexOf('class="wk"'));
});

test("plan标记：远端行不画；兼做和归属同一个plan时只挂一个；没有 work 块时标题退回 plan id", () => {
  assert.equal(ext.workBadge(sess({ work_item: "plan 284", __remote: true }), WORK), "");
  assert.equal((ext.workBadge(sess({ work_item: "plan 284", also_on: "plan 284" }), WORK).match(/class="wk/g) || []).length, 1);
  assert.match(unesc(ext.workBadge(sess({ work_item: "plan 999" }), undefined)), /title="[^"]*plan 999/);
});

test("没找到工作根：只在后端给了 work 块、根为空、且有落在 …/handoffs/ 下的交接文件时提示", () => {
  const ho = sess({ handoff_ref: "/w/priv/handoffs/handoff-x.md" });
  const elsewhere = sess({ handoff_ref: "/home/u/handoff-x.md" });
  const none = { root: "", items: [], orch_chain: [] };
  assert.equal(ext.workRootMissing(board([ho], none)), true);
  assert.equal(ext.workRootMissing(board([elsewhere], none)), false, "不按hub约定落盘交接的人看不到");
  assert.equal(ext.workRootMissing(board([ho], { ...none, root: "/w/priv" })), false, "找到了、没有归属不是这一种");
  assert.equal(ext.workRootMissing(board([ho], undefined)), false, "旧 Python 副本没有 work 块：不报");
  assert.equal(ext.workRootMissing(board([{ ...ho, __remote: true }], none)), false);
  const bar = ext.renderTopBar(null, null, null, { workNoRoot: true });
  assert.match(bar, /<div class="bar bar-note" title="[^"]+">\s*<span class="codicon codicon-info"/);
  assert.doesNotMatch(ext.renderTopBar(null, null, null, {}), /bar-note/);
});

test("右键菜单：设为编排会话、归入plan…只给本机行，命令都注册了，命令面板里藏起来，两份nls都有", () => {
  const root = findExtensionRoot();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const ctx = pkg.contributes.menus["webview/context"];
  const js = fs.readFileSync(path.join(root, "out", "extension.js"), "utf8");
  for (const id of ["cutletBro.setOrch", "cutletBro.claimPlan"]) {
    const m = ctx.find((x: { command: string }) => x.command === id);
    assert.ok(m, id);
    assert.match(m.when, /webviewSection == 'session' && cutletLocal && cutletBro\.claimEnabled$/);
    assert.ok(pkg.contributes.menus.commandPalette.some((x: { command: string; when: string }) => x.command === id && x.when === "false"));
    assert.ok(js.includes(`registerCommand("${id}"`), `${id} 声明了但没注册`);
  }
  for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
    const nls = JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));
    assert.ok(nls["cmd.setOrch"] && nls["cmd.claimPlan"], f);
  }
});

test("plan选项：编号倒序、同编号取一份、label取H1（不以编号开头的补上编号）；目录不在返回空", () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-plans-"));
  fs.mkdirSync(path.join(r, "plans"));
  fs.writeFileSync(path.join(r, "plans", "057a_old.md"), "# 老的plan\n");
  fs.writeFileSync(path.join(r, "plans", "284_arch_session_graph.md"), "---\nx: 1\n---\n\n# 284 · 会话图\n");
  fs.writeFileSync(path.join(r, "plans", "290_a.md"), "没有标题\n");
  fs.writeFileSync(path.join(r, "plans", "README.md"), "# 不是plan\n");
  assert.deepEqual(ext.planPicks(r), [
    { label: "290_a", num: "290" },          // 没有H1就用文件名，它本来就以编号开头
    { label: "284 · 会话图", num: "284" },
    { label: "057a · 老的plan", num: "057a" },
  ]);
  assert.deepEqual(ext.planPicks(path.join(r, "nope")), []);
  fs.mkdirSync(path.join(r, "tools"));
  fs.writeFileSync(path.join(r, "tools", "spawn-session.py"), "");
  assert.equal(ext.claimFolder(["/nonexistent", r], "tools/spawn-session.py"), r);
  assert.equal(ext.claimFolder(["/nonexistent"], "tools/spawn-session.py"), undefined);
});

test("没有工作数据目录时的本机根（0.21.0，plan 312）：按 realpath 认 ~/.config/session-board/workroot，软链过去的也算；别的根不算", () => {
  const home = os.homedir();   // makeHome() 换成了临时目录
  const real = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-persist-"));
  fs.mkdirSync(path.join(real, "workroot", "plans"), { recursive: true });
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  fs.symlinkSync(real, path.join(home, ".config", "session-board"));
  try {
    assert.equal(ext.isLocalWorkRoot(path.join(home, ".config", "session-board", "workroot")), true);
    assert.equal(ext.isLocalWorkRoot(path.join(real, "workroot")), true, "交接文件记的是解析后的路径");
    assert.equal(ext.isLocalWorkRoot(real), false);
    assert.equal(ext.isLocalWorkRoot(""), false);
  } finally {
    fs.unlinkSync(path.join(home, ".config", "session-board"));
  }
});

test("开着的标签页（0.15.0）：认完 tab 把本窗口绑到 tab 的会话写进 open-tabs/<工作区sha1前12位>.json，没变就不重写", () => {
  const crypto = require("crypto");
  ctl.roots = ["/w/repo"];
  const f = ext.openTabsFile();
  assert.equal(f, path.join(os.homedir(), ".cache", "claude-auto-handoff", "open-tabs",
    `${crypto.createHash("sha1").update("/w/repo").digest("hex").slice(0, 12)}.json`));
  ext.recordOpenTabs(new Map([["s2", {}], ["s1", {}]]));
  const d = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(d.sessions, ["s1", "s2"]);
  assert.ok(Number.isInteger(d.at) && Math.abs(d.at - Date.now() / 1000) < 60, "at 是写入时刻（epoch 秒）");
  assert.deepEqual(fs.readdirSync(path.dirname(f)), [path.basename(f)], "临时文件改名后不留");
  fs.unlinkSync(f);
  ext.recordOpenTabs(new Map([["s1", {}], ["s2", {}]]));
  assert.ok(!fs.existsSync(f), "和上次写的一样就不写");
  ext.recordOpenTabs(new Map());
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).sessions, [], "标签页都关了也写（空表）：续跑据此放行");
  ctl.roots = [];
  assert.equal(ext.openTabsFile(), undefined);
  ext.recordOpenTabs(new Map([["s3", {}]]));   // 没有工作区：不写、不抛
});
