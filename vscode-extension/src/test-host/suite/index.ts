import { strict as assert } from "node:assert";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { activate } from "../../extension";
import { CASE_NAMES, CaseName, SuiteResult } from "../result";
import { observePythonWarning } from "../notifications";
import { within } from "../within";

async function until(probe: () => boolean, message: string, deadline = Date.now() + 30000): Promise<void> {
  while (!probe() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(probe(), message);
}

export async function run(): Promise<void> {
  const activationDeadline = Date.now() + 30000;
  const file = process.env.CUTLET_HOST_TEST_RESULT;
  const sid = process.env.CUTLET_HOST_TEST_SESSION_ID;
  assert.ok(file && sid, "启动器未提供隔离夹具与结果路径");
  const result: SuiteResult = { vscodeVersion: vscode.version, python: {}, tests: [] };
  const save = () => fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
  // 在扩展宿主里解析python3，证明bare-path没有被登录shell的PATH覆盖。
  try {
    result.python = JSON.parse(cp.execFileSync("python3", ["-c",
      "import json,sys; print(json.dumps({'executable': sys.executable, 'version': sys.version.split()[0]}))"],
    { encoding: "utf8", timeout: 10000 }));
    result.python.path = process.env.PATH;
    if (process.env.CUTLET_HOST_TEST_LEG === "bare-path") {
      assert.equal(process.env.PATH, "/usr/bin:/bin:/usr/sbin:/sbin");
    }
  } catch (error) { result.python.error = String(error); }
  save();

  const ext = vscode.extensions.getExtension<ReturnType<typeof activate>>("cutletbro.cutlet-bro");
  const checks: Record<CaseName, () => Promise<void>> = {
    activation: async () => {
      assert.ok(ext, "VS Code没有发现开发扩展");
      assert.ok(ext.packageJSON.activationEvents.includes("onStartupFinished"));
      // 不调用activate或扩展命令，保留onStartupFinished自动激活的真实证据。
      await until(() => ext.isActive, "onStartupFinished后30秒扩展仍未激活", activationDeadline);
    },
    commands: async () => {
      assert.ok(ext?.isActive, "扩展未激活");
      const contributed = ext.packageJSON.contributes.commands as Array<{ command: string }>;
      assert.ok(contributed.length > 0, "manifest没有贡献命令");
      const registered = new Set(await vscode.commands.getCommands(true));
      for (const { command } of contributed) assert.ok(registered.has(command), `未注册命令：${command}`);
      console.log(`manifest贡献的${contributed.length}条命令均已注册`);
    },
    refresh: async () => {
      assert.ok(ext?.isActive, "扩展未激活");
      await vscode.commands.executeCommand("cutletBro.refresh");
    },
    snapshot: async () => {
      assert.ok(ext?.isActive, "扩展未激活");
      assert.equal(typeof ext.exports.getBoardSnapshot, "function", "扩展未提供只读快照访问器");
      await until(() => ext.exports.getBoardSnapshot().sessions.some((row) => row.session_id === sid),
        "真实Python取数链的首屏快照没有合成CLI会话");
      const snapshot = ext.exports.getBoardSnapshot();
      fs.writeFileSync(path.join(path.dirname(file), "snapshot.json"), JSON.stringify(snapshot, null, 2) + "\n");
      const row = snapshot.sessions.find((item) => item.session_id === sid);
      assert.equal(row?.cli_status, "waiting", "首屏未采用合成CLI注册表记录");
    },
  };
  for (const name of CASE_NAMES) {
    try {
      await checks[name]();
      result.tests.push({ name, status: "passed" });
    } catch (error) {
      result.tests.push({ name, status: "failed", error: error instanceof Error ? error.stack : String(error) });
    }
    save();
    console.log(`${name}: ${result.tests[result.tests.length - 1].status}`);
  }
  try {
    // 通知toast会自动收起；通知中心保留实际已触发的提示，不替换或拦截VS Code API。
    // 通知命令可能被系统弹窗（如钥匙串授权框）挡住而不返回，整段限15秒，超时记为观察失败。
    result.warning = await within(15000, (async () => {
      await vscode.commands.executeCommand("notifications.showList");
      return observePythonWarning(process.env.CUTLET_HOST_TEST_CDP_PORT || "");
    })(), "通知观察");
  } catch (error) { result.warning = { visible: null, messages: [], error: String(error) }; }
  save();
  if (result.tests.some((t) => t.status === "failed")) throw new Error("VS Code宿主冒烟失败，详见suite.json");
}
