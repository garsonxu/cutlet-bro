// `cutletBro.scriptPath` 指向被升级删掉的旧版安装目录时回退到自带副本（0.68.2）。
//
// 事故：机器设置里 scriptPath 写死了 `…/extensions/宿主仓库.cutlet-bro-0.67.7/scripts/session_board.py`，
// 升到 0.68.1 后 VS Code 删了 0.67.7 目录。扩展照用这条路径，取数与自更新都报 ENOENT，
// 面板停在空态（run —、Needs you 0、no active sessions），自更新也够不着新脚本。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
delete process.env.CUTLET_BRO_CONFIG;
const ctl = installVscodeStub();
const ext = loadExtension();

const EXT_ROOT = "/home/u/.vscode-server/extensions";
const BUNDLED = `${EXT_ROOT}/cutletbro.cutlet-bro-0.68.1/scripts/session_board.py`;
const STALE = `${EXT_ROOT}/cutletbro.cutlet-bro-0.67.7/scripts/session_board.py`;
const HUB = "/workspaces/cutletbro/demos/cutlet-bro/scripts/session_board.py";
const none = () => false;
const all = () => true;

test("没设或设成空白：用自带副本", () => {
  assert.equal(ext.resolveScriptPath(undefined, BUNDLED, EXT_ROOT, none), BUNDLED);
  assert.equal(ext.resolveScriptPath("  ", BUNDLED, EXT_ROOT, none), BUNDLED);
});

test("指向安装根下已被升级删掉的旧版目录：回退到自带副本", () => {
  assert.equal(ext.resolveScriptPath(STALE, BUNDLED, EXT_ROOT, none), BUNDLED);
  assert.equal(ext.resolveScriptPath(STALE, BUNDLED, `${EXT_ROOT}/`, none), BUNDLED);
});

test("安装根下的路径还在：照用（用户有意指向另一份已装的包）", () => {
  assert.equal(ext.resolveScriptPath(` ${STALE} `, BUNDLED, EXT_ROOT, all), STALE);
});

test("安装根之外的路径（hub 源码版）：在不在都照用，不替用户改主意", () => {
  assert.equal(ext.resolveScriptPath(HUB, BUNDLED, EXT_ROOT, all), HUB);
  assert.equal(ext.resolveScriptPath(HUB, BUNDLED, EXT_ROOT, none), HUB);
  // 前缀相同但不在安装根底下（`extensions-old/`）不算
  const sibling = `${EXT_ROOT}-old/cutletbro.cutlet-bro-0.67.7/scripts/session_board.py`;
  assert.equal(ext.resolveScriptPath(sibling, BUNDLED, EXT_ROOT, none), sibling);
  // 安装根未知时不做判断
  assert.equal(ext.resolveScriptPath(STALE, BUNDLED, "", none), STALE);
});

test.skip("接线：scriptPath 指向安装根下不存在的旧版目录时，同目录读的适配配置换成自带副本那份（本仓库不带适配配置）", () => {
  // 测试里扩展根是 vscode-extension/，安装根是它的上一级；旧版目录按真实命名造一个不存在的兄弟。
  const extDir = findExtensionRoot();
  const stale = path.join(path.dirname(extDir), "cutletbro.cutlet-bro-0.67.7", "scripts", "session_board.py");
  assert.equal(fs.existsSync(stale), false);
  ctl.config.scriptPath = stale;
  const bundledCfg = path.join(extDir, "scripts", "cutlet-bro.config.json");
  assert.equal(ext.adapterConfig().path, bundledCfg);
  assert.equal(ext.adapterConfig().error, "");
});
