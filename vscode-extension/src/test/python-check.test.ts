import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pythonCheckResult } from "../pythonCheck";

test("too-old标记使用Python安装说明，不在TS里另判版本下限", () => {
  const instruction = "需要Python 3.10或更新，当前为3.9；macOS可用Homebrew装：brew install python";
  assert.deepEqual(pythonCheckResult("cutlet-python too-old 3.9 need 3.10\n", `${instruction}\n`),
    { action: "warn", version: "3.9", message: instruction });
  assert.deepEqual(pythonCheckResult("cutlet-python too-old 9.8 need 9.9\n", "Install newer Python\n"),
    { action: "warn", version: "9.8", message: "Install newer Python" });
});

test("ok标记只记日志", () => {
  assert.deepEqual(pythonCheckResult("cutlet-python ok 3.12\n", ""),
    { action: "log", message: "cutlet-python ok 3.12" });
});

test("空输出、打不开文件、其他文本与不完整标记只记日志", () => {
  for (const [stdout, stderr] of [
    ["", ""],
    ["", "python3: can't open file 'platform_compat.py': No such file or directory"],
    ["other text", "some error"],
    ["cutlet-python too-old", "argument error"],
    ["cutlet-python too-old 3.9 need 3.10", ""],
    ["noise\ncutlet-python too-old 3.9 need 3.10", "install Python"],
  ]) {
    const result = pythonCheckResult(stdout, stderr);
    assert.equal(result.action, "log", JSON.stringify([stdout, stderr]));
    assert.ok(result.message);
  }
});
