// remoteArgv 是一道硬边界（见 extension.ts 那段注释的三条规则），这里把它的完整输出钉死。
//
// 盯两件事：
//   ① argv 逐 token 相等 —— 模板是常量，多一个、少一个、换个位置都该红。
//      尤其是 `env CUTLET_READ_ONLY=1`：少了它，远端取数会往远端 transcript 补写标题。
//   ② 非法输入 throw，不是跳过 —— 一个悄悄跳过的安全控制等于没有。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";
import * as fs from "fs";
import * as path from "path";

makeHome();
const ctl = installVscodeStub();
const ext = loadExtension();

const ENV = "019fdbcc-6b59-7ee9-832b-5f70acd92a3a";
const SCRIPTS = "/workspaces/repo/demos/cutlet-bro/scripts";

test("remoteArgv：完整 argv 逐 token 相等，含只读环境变量", () => {
  assert.deepEqual(ext.remoteArgv(ENV, SCRIPTS, 60), [
    "environment", "exec", ENV, "--timeout", "25", "--",
    "env", "CUTLET_READ_ONLY=1",
    "python3", `${SCRIPTS}/session_board.py`,
    "--json-full", "--sort", "state", "--window", "0", "--top", "60",
  ]);
});

test("remoteArgv：只读靠环境变量，不传 --read-only（远端可能是不认识它的旧版）", () => {
  const argv: string[] = ext.remoteArgv(ENV, SCRIPTS);
  assert.ok(!argv.includes("--read-only"));
  assert.ok(argv.indexOf("CUTLET_READ_ONLY=1") < argv.indexOf("python3"));
});

test("remoteArgv：非法输入一律 throw", () => {
  assert.throws(() => ext.remoteArgv("not-a-uuid", SCRIPTS));
  assert.throws(() => ext.remoteArgv(ENV, "relative/path"));
  assert.throws(() => ext.remoteArgv(ENV, "/home/../../etc"));
  assert.throws(() => ext.remoteArgv(ENV, "/x; id -un"));
  assert.throws(() => ext.remoteArgv(ENV, SCRIPTS, 0));
  assert.throws(() => ext.remoteArgv(ENV, SCRIPTS, 501));
});


test("remoteTop：没设过 top 时远端取 60；设过就跟随，0 按 500 取且不说「超出区间」", () => {
  // 本机默认 2026-10-03 改成 500，远端不跟：远端可能是没有边扫边写的旧版、超时只有 25 秒
  assert.equal(ext.remoteTop(), 60, "没设过 → 远端 60");
  try {
    ctl.config["top"] = 200;
    assert.equal(ext.remoteTop(), 200, "设过 → 跟随本机");
    ctl.reset();
    ctl.config["top"] = 0;
    assert.equal(ext.remoteTop(), 500, "0 在本机是不封顶，远端按上限 500 取（原来会被钳成 1）");
    assert.equal(ctl.logs.length, 1);
    assert.doesNotMatch(ctl.logs[0], /超出远端允许区间/, "0 不是「超出区间」，日志不能这么说");
    ctl.config["top"] = 1000;
    assert.equal(ext.remoteTop(), 500);
    ctl.config["top"] = -3;
    assert.equal(ext.remoteTop(), 500, "负数按本机默认 500，不传给 Python 当 stamped[:-3]");
  } finally {
    delete ctl.config["top"];
  }
});

test("本机取几个：默认 500；负数、小数、没设都按 500，0 = 不封顶照传", () => {
  assert.equal(ext.DEFAULT_TOP, 500);
  // VS Code 设置的默认值只能写在 package.json 里：两处必须是同一个数
  const props = JSON.parse(fs.readFileSync(path.join(findExtensionRoot(), "package.json"), "utf8"))
    .contributes.configuration.properties;
  assert.equal(props["cutletBro.top"].default, ext.DEFAULT_TOP, "package.json 的默认值和 DEFAULT_TOP 要一致");
  assert.ok(!("cutletBro.sort" in props),
    "0.11.8 起段内顺序固定（开着的在前、其余按最后活动），排序设置已经不起作用，不该再出现在设置里");
  assert.equal(props["cutletBro.foldInactiveDays"].default, ext.foldInactiveDays(),
    "久未动天数：package.json 的默认值和没设时 foldInactiveDays() 的返回值要一致");
  try {
    for (const [v, want] of [[undefined, 500], [-1, 500], [1.5, 500], ["80", 500], [0, 0], [120, 120]] as const) {
      if (v === undefined) delete ctl.config["top"]; else ctl.config["top"] = v;
      assert.equal(ext.localTop(), want, `top=${String(v)}`);
    }
  } finally {
    delete ctl.config["top"];
  }
});
