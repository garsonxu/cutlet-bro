import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as cp from "child_process";
import * as path from "path";
import type * as vscode from "vscode";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

const home = makeHome();
const ctl = installVscodeStub();
const ext = loadExtension();

test("后台探针用scriptPath同目录；按Python版本持久去重，不按退出码弹警告", async (t) => {
  ctl.reset();
  ctl.config.scriptPath = path.join(home, "scripts", "session_board.py");
  const state = new Map<string, unknown>();
  const ctx = {
    subscriptions: [],
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => { state.set(key, value); },
    },
  } as unknown as vscode.ExtensionContext;
  let complete: (err: Error | null, stdout: string, stderr: string) => Promise<void>;
  t.mock.method(cp, "execFile", (file: string, args: string[], opts: cp.ExecFileOptions, callback: typeof complete) => {
    assert.equal(file, "python3");
    assert.deepEqual(args, [path.join(home, "scripts", "platform_compat.py"), "--check-python"]);
    assert.ok(opts.timeout && opts.timeout > 0);
    complete = callback;
  });
  const check = async (stdout: string, stderr: string, err: Error | null = null) => {
    const before = ctl.warnings.length;
    // 调用已经返回，子进程尚未完成，激活无需等待检查结果。
    assert.equal(ext.checkPythonVersion(ctx), undefined);
    assert.equal(ctl.warnings.length, before);
    await complete(err, stdout, stderr);
  };
  await check("cutlet-python too-old 3.9 need 3.10\n", "Install newer Python\n", new Error("exit 2"));
  assert.deepEqual(ctl.warnings.map((w) => w.message), ["Install newer Python"]);
  await check("cutlet-python too-old 3.8 need 3.10\n", "Other Python version\n");
  await check("cutlet-python too-old 3.9 need 3.10\n", "Install newer Python\n");
  assert.equal(ctl.warnings.length, 2); // 切回已提示过的版本也不重复。
  await check("cutlet-python ok 3.12\n", "");
  await check("", "", new Error("spawn python3 ENOENT"));
  await check("", "python3: can't open file", new Error("exit 2"));
  await check("argument error", "invalid argument", new Error("exit 2"));
  assert.equal(ctl.warnings.length, 2);
  assert.ok(ctl.logs.some((line) => line.includes("ENOENT")));
  assert.ok(ctl.logs.some((line) => line.includes("can't open file")));
  assert.ok(ctl.logs.some((line) => line.includes("invalid argument")));
});
