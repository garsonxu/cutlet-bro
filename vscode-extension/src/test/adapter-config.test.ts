// 适配配置的扩展这一半：读 `cutlet-bro.config.json`、校验与 Python 同口径、认领走配置的
// 脚本与子命令、远端探测位追加配置的补充、配置读不了时顶栏提示一次并拒绝认领。
//
// **校验与 Python 逐句对齐**：扩展与 `session_board.py` 读同一个文件，同一份坏文件两边要报同一句原因，
// 顶栏才能去重成一条（`configErrors()`）。所以下面有一条真起 python3、拿 `adapter._check` 的输出逐项比对；
// 读的是 SSOT `demos/cutlet-bro/scripts/adapter.py`，不是扩展里 sync 过来的副本。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
delete process.env.CUTLET_BRO_CONFIG;
const ctl = installVscodeStub();
const ext = loadExtension();

const SCRIPTS = path.join(findExtensionRoot(), "..", "scripts");

/** 一个装着 session_board.py 占位与（可选）配置的临时目录；把 cutletBro.scriptPath 指过去。 */
function scriptDir(config?: unknown): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-cfg-"));
  fs.writeFileSync(path.join(d, "session_board.py"), "");
  if (config !== undefined) {
    fs.writeFileSync(path.join(d, "cutlet-bro.config.json"),
      typeof config === "string" ? config : JSON.stringify(config));
  }
  ctl.config.scriptPath = path.join(d, "session_board.py");
  return d;
}

test.skip("宿主仓库的配置读得了（本仓库不带宿主配置）：认领脚本、子命令、工作根变量、两条远端探测位", () => {
  const file = path.join(SCRIPTS, "cutlet-bro.config.json");
  const r = ext.readAdapterConfig(file);
  assert.equal(r.error, "");
  assert.equal(r.cfg.workRootEnv, "CUTLET_BRO_WORK_ROOT");
  assert.deepEqual(r.cfg.claim, { script: "tools/spawn-session.py", args: ["claim"] });
  assert.deepEqual(r.cfg.remoteProbeGlobs, ["/workspaces/*/*/cutlet-bro/scripts", "/workspaces/*/cutlet-bro/scripts"]);
});

test("校验与 Python 的 adapter._check 逐项一致：好的取值相同，坏的报同一句原因", () => {
  const docs: unknown[] = [
    { version: 1 },
    { version: 1, plugins: ["billing_x"], workRootEnv: "MY_ROOT", claim: { script: "bin/claim.py", args: ["claim", "--x"] },
      remoteProbeGlobs: ["/srv/*/cutlet-bro/scripts"] },
    { version: 1, claim: { script: "c.py" } },          // 没写 args = 空列表
    { version: 1, claim: null },                         // null = 不提供认领
    [],
    "x",
    {},
    { version: 2 },
    { version: "1" },
    { version: 1, plugins: ["not-an-identifier"] },
    { version: 1, plugins: null },
    { version: 1, workRootEnv: "" },
    { version: 1, workRootEnv: null },
    { version: 1, claim: { args: [] } },
    { version: 1, claim: { script: "c.py", args: null } },
    { version: 1, claim: "c.py" },
    { version: 1, remoteProbeGlobs: [1] },
    { version: 1, selfUpdate: { dir: "demos/cutlet-bro" } },
    { version: 1, selfUpdate: null },
    { version: 1, selfUpdate: "demos/cutlet-bro" },
    { version: 1, selfUpdate: { dir: "" } },
    { version: 1, selfUpdate: { dir: "/abs/cutlet-bro" } },
    { version: 1, selfUpdate: { dir: "../cutlet-bro" } },
    { version: 1, pipelinePrompts: ["只回复", "读 /tmp/replay-"] },
    { version: 1, pipelinePrompts: [] },
    { version: 1, pipelinePrompts: "只回复" },
    { version: 1, pipelinePrompts: ["只回复", ""] },
    { version: 1, pipelinePrompts: ["  "] },
    { version: 1, pipelinePrompts: [1] },
    { version: 1, pipelinePrompts: null },
  ];
  const py = cp.execFileSync("python3", ["-I", "-c", [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(SCRIPTS)})`,
    "import adapter",
    "out = []",
    "for d in json.load(sys.stdin):",
    "    cfg, err = adapter._check(d)",
    "    out.append({'error': err, 'workRootEnv': cfg['workRootEnv'], 'claim': cfg['claim'],",
    "                'remoteProbeGlobs': cfg['remoteProbeGlobs']})",
    "print(json.dumps(out, ensure_ascii=False))",
  ].join("\n")], { input: JSON.stringify(docs), encoding: "utf8" });
  const want = JSON.parse(py) as Array<Record<string, unknown>>;
  docs.forEach((d, i) => {
    const got = ext.checkAdapterConfig(d);
    assert.equal(got.error, want[i].error, `原因对不上：${JSON.stringify(d)}`);
    if (!got.error) {
      assert.equal(got.cfg.workRootEnv, want[i].workRootEnv, JSON.stringify(d));
      // Python 原样保留 claim 对象（没写 args 时没有 args 键）；扩展补成空列表，比的是语义
      const wc = want[i].claim as { script: string; args?: string[] } | null;
      assert.deepEqual(got.cfg.claim, wc && { script: wc.script, args: wc.args ?? [] }, JSON.stringify(d));
      assert.deepEqual(got.cfg.remoteProbeGlobs, want[i].remoteProbeGlobs, JSON.stringify(d));
    }
  });
});

test("读文件：没有配置用默认值且不算错；JSON 坏了、文件读不了都带路径报出来", () => {
  const none = ext.readAdapterConfig(undefined);
  assert.equal(none.error, "");
  assert.equal(none.cfg.workRootEnv, "CUTLET_BRO_WORK_ROOT");
  assert.equal(none.cfg.claim, null);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-cfg-"));
  const bad = path.join(d, "cutlet-bro.config.json");
  fs.writeFileSync(bad, "{ not json");
  const r = ext.readAdapterConfig(bad);
  assert.ok(r.error.startsWith(`${bad}：JSON坏了：`), r.error);
  assert.equal(r.cfg.claim, null, "读不了时退回默认值：没有认领");
  const gone = path.join(d, "nope.json");
  assert.ok(ext.readAdapterConfig(gone).error.startsWith(`${gone}：读不了：`));
});

test("找配置：CUTLET_BRO_CONFIG 优先（文件不在也照它读），否则读脚本同目录那份，那份也没有就是没有配置", () => {
  const d = scriptDir();
  assert.equal(ext.adapterConfigPath(d, {}), undefined);
  fs.writeFileSync(path.join(d, "cutlet-bro.config.json"), "{}");
  assert.equal(ext.adapterConfigPath(d, {}), path.join(d, "cutlet-bro.config.json"));
  assert.equal(ext.adapterConfigPath(d, { CUTLET_BRO_CONFIG: "/x/y.json" }), "/x/y.json");
  assert.equal(ext.adapterConfigPath(d, { CUTLET_BRO_CONFIG: "~/c.json" }), path.join(os.homedir(), "c.json"));
});

test("认领脚本按配置在工作区文件夹里找，命令行是 <脚本> <子命令...> <其余参数>", () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-claim-"));
  fs.mkdirSync(path.join(r, "bin"));
  fs.writeFileSync(path.join(r, "bin", "claim.py"), "");
  assert.equal(ext.claimFolder(["/nonexistent", r], "bin/claim.py"), r);
  assert.equal(ext.claimFolder([r], "tools/spawn-session.py"), undefined);
  assert.deepEqual(ext.claimArgv(r, { script: "bin/claim.py", args: ["claim", "--quiet"] }, ["--root", "/w", "sid", "plan 1"]),
    [path.join(r, "bin", "claim.py"), "claim", "--quiet", "--root", "/w", "sid", "plan 1"]);
  assert.deepEqual(ext.claimArgv(r, { script: "bin/claim.py", args: [] }, ["--help"]),
    [path.join(r, "bin", "claim.py"), "--help"]);
});

test("认领菜单的上下文键：有 claim 且配置读得了才为真；没有 claim、扩展读不了、Python 报错都为假", () => {
  const last = () => ctl.commands.filter((c) => c.cmd === "setContext" && c.args[0] === "cutletBro.claimEnabled").pop()?.args[1];
  scriptDir({ version: 1, claim: { script: "c.py", args: ["claim"] } });
  ext.noteAdapterState("");
  assert.equal(last(), true);
  ext.noteAdapterState("/x/cutlet-bro.config.json：插件 p 导入失败：ImportError: x");
  assert.equal(last(), false, "Python 那边读不了（插件导入失败扩展看不见）也要藏");
  scriptDir({ version: 1 });
  ext.noteAdapterState("");
  assert.equal(last(), false, "宿主不提供认领");
  scriptDir("{ broken");
  const errs = ext.noteAdapterState("");
  assert.equal(last(), false);
  assert.equal(errs.length, 1);
  assert.ok(ctl.logs.some((l) => l.includes(errs[0])), "原文要进输出面板");
  const n = ctl.logs.length;
  ext.noteAdapterState("");
  assert.equal(ctl.logs.length, n, "同一个错误不每帧重复记");
});

test("顶栏错误去重：扩展与 Python 报同一句只算一条，不同的两条都列", () => {
  const d = scriptDir("[]");
  const own = `${path.join(d, "cutlet-bro.config.json")}：顶层要是对象`;
  assert.deepEqual(ext.configErrors(own), [own]);
  assert.deepEqual(ext.configErrors("别的原因"), [own, "别的原因"]);
  scriptDir({ version: 1 });
  assert.deepEqual(ext.configErrors(""), []);
  assert.deepEqual(ext.configErrors(undefined), [], "旧 Python 副本没有 config_error");
});

test("配置读不了时认领命令即使被调到也拒绝执行，并说明原因；没有 claim、找不到脚本、脚本太旧各有一句", async () => {
  ctl.reset();
  scriptDir("{ broken");
  await ext.claimWork("sid1", true);
  assert.equal(ctl.warnings.length, 1);
  assert.ok(ctl.warnings[0].message.includes("JSON"), ctl.warnings[0].message);

  ctl.reset();
  scriptDir({ version: 1 });
  await ext.claimWork("sid1", true);
  assert.equal(ctl.warnings.length, 1);
  assert.notEqual(ctl.warnings[0].message, "claim.off", "文案键没进表");

  ctl.reset();
  scriptDir({ version: 1, claim: { script: "bin/claim.py", args: ["claim"] } });
  const w = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-claim-"));
  ctl.roots = [w];
  await ext.claimWork("sid1", true);
  assert.ok(ctl.warnings[0]?.message.includes("bin/claim.py"), "找不到脚本时要点名配置里的脚本");

  // 脚本在，但不认 `claim --help`（宿主仓库 4a 之前的 spawn-session 就是这样）：探子命令那段照旧
  ctl.reset();
  fs.mkdirSync(path.join(w, "bin"));
  fs.writeFileSync(path.join(w, "bin", "claim.py"), "import sys\nsys.exit(0 if sys.argv[1:] == ['claim', '--help'] else 2)\n");
  scriptDir({ version: 1, claim: { script: "bin/claim.py", args: ["old"] } });
  await ext.claimWork("sid1", true);
  assert.ok(ctl.warnings[0]?.message.includes("old"), "太旧时要点名配置里的子命令");
  ctl.roots = [];
});

test("顶栏：配置读不了出一条告警（原文在悬停里），「没找到工作根」的提示写配置的变量名", () => {
  const bar = ext.renderTopBar(null, null, null, { cfgErr: ["/a/cutlet-bro.config.json：顶层要是对象", "第二条"] });
  assert.equal((bar.match(/class="bar bar-warn cfg-broken"/g) || []).length, 1, "两条原因也只出一条告警");
  const tip = (bar.match(/cfg-broken" title="([^"]*)"/) || ["", ""])[1];
  assert.ok(tip.includes("/a/cutlet-bro.config.json：顶层要是对象") && tip.includes("第二条"));
  assert.doesNotMatch(ext.renderTopBar(null, null, null, { cfgErr: [] }), /cfg-broken/);
  const note = ext.renderTopBar(null, null, null, { workNoRoot: true, workRootEnv: "MY_ROOT" });
  assert.match(note, /title="[^"]*\$MY_ROOT/);
  assert.doesNotMatch(note, /\{env\}/);
  assert.match(ext.renderTopBar(null, null, null, { workNoRoot: true }), /title="[^"]*\$CUTLET_BRO_WORK_ROOT/,
    "没有配置时写默认的变量名");
});

test("远端探测位：内置两条在前，配置补充的追加在后、去重；带空格分号或相对路径的不收并留痕", () => {
  ctl.reset();
  const g = ext.probeGlobs(["/workspaces/*/cutlet-bro/scripts", "/home/*/cutlet-bro/scripts", "rel/x", "/x; rm -rf ~", "/a/../b"]);
  assert.deepEqual(g, [...ext.BUILTIN_PROBE_GLOBS, "/workspaces/*/cutlet-bro/scripts"]);
  assert.deepEqual(ext.BUILTIN_PROBE_GLOBS, ["/home/*/cutlet-bro/scripts", "/home/*/.vscode-server/extensions/*cutlet-bro*/scripts"]);
  assert.equal(ctl.logs.filter((l) => l.includes("remoteProbeGlobs")).length, 3);
});

test("右键两项菜单的 when 带上 cutletBro.claimEnabled，其余右键项不带", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"));
  for (const m of pkg.contributes.menus["webview/context"] as Array<{ command: string; when: string }>) {
    const want = m.command === "cutletBro.setOrch" || m.command === "cutletBro.claimPlan";
    assert.equal(m.when.split("&&").map((x) => x.trim()).includes("cutletBro.claimEnabled"), want, m.command);
  }
});
