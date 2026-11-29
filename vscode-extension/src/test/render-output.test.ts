import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { findExtensionRoot } from "./_fixture";

const script = path.resolve(findExtensionRoot(), "../ui-states/render_board.js");
test.skip("截图输出目录：默认兼容，绝对与相对路径写入指定目录，缺值与写入失败明确报错（要宿主的UI截图工具链，本仓库不带）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-render-"));
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
  for (const args of [[], ["--out-dir", path.join(dir, "absolute")], ["--out-dir", "relative"]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    const target = !args.length ? path.resolve(script, "../out") : path.resolve(dir, args[1]);
    for (const file of ["board.html", "graph.html"]) assert.ok(fs.statSync(path.join(target, file)).size > 0);
  }
  for (const args of [["--out-dir"], ["--out-dir", "--lang", "en"]]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--out-dir 需要目录路径/);
  }
  const file = path.join(dir, "is-file");
  fs.writeFileSync(file, "unchanged");
  assert.notEqual(run("--out-dir", file).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "unchanged");
});
