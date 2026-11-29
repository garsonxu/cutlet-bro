// 自动升级（0.62.0）的扩展侧。判据、锁、日志都在 Python（self_update.py，test_self_update.py 守着），
// 这里只守扩展自己决定的一件事：哪一轮的结果要弹「已升级到x.y.z」（装上了新版本、这个版本还没弹过）。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

test("装上了没弹过的版本才弹，同一版本只弹一次", () => {
  assert.equal(ext.selfUpdateNotice({ status: "installed", version: "0.62.0", by: "self" }, undefined), "0.62.0");
  assert.equal(ext.selfUpdateNotice({ status: "installed", version: "0.62.0", by: "already" }, "0.61.2"), "0.62.0");
  assert.equal(ext.selfUpdateNotice({ status: "installed", version: "0.62.0" }, "0.62.0"), "");
});

test("没装上、已是最新、没配置、坏输出都不弹", () => {
  for (const r of [
    { status: "failed", version: "0.62.0", error: "退出码1" },
    { status: "up-to-date", version: "0.61.2" },
    { status: "unconfigured" },
    { status: "fetch-failed", error: "x" },
    { status: "busy", version: "0.62.0" },
    { status: "installed" },
    { status: "installed", version: 62 },
    null, "installed", [],
  ]) {
    assert.equal(ext.selfUpdateNotice(r, undefined), "", JSON.stringify(r));
  }
});
