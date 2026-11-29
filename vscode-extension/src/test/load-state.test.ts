// 窗口里还没取到过任何一帧时的面板（0.70.2）：占位帧不能画成「没有会话」，首帧与失败后的取数超时放宽。
//
// 起因：负载冲到 13 以上，一次 `--json-full` 取数超过 15 秒被 SIGTERM；窗口刚重载时首帧就超时，
// 面板停在初始空占位（run —、Needs you 0、「窗口内无活跃会话」），读起来像「没有会话」而不是「没取到」。

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { findExtensionRoot, loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.locale = "zh";
const ext = loadExtension();

const empty = { usage: null, wsl: null, sessions: [] };

test("取数超时：搜索60秒；平时15秒；没出过帧或上次失败放宽到45秒", () => {
  assert.equal(ext.fetchTimeoutMs(true, true, 0), 60000);
  assert.equal(ext.fetchTimeoutMs(true, false, 3), 60000);
  assert.equal(ext.fetchTimeoutMs(false, true, 0), 15000);
  assert.equal(ext.fetchTimeoutMs(false, false, 0), 45000);   // 窗口刚重载，首帧
  assert.equal(ext.fetchTimeoutMs(false, true, 1), 45000);    // 屏上有帧，但上一次失败了
  assert.equal(ext.fetchTimeoutMs(false, false, 2), 45000);
  assert.ok(ext.FETCH_RETRY_TIMEOUT_MS > ext.FETCH_TIMEOUT_MS && ext.FETCH_RETRY_TIMEOUT_MS < ext.SEARCH_TIMEOUT_MS);
});

test("占位帧：取数中写「正在加载会话」，失败写「重试中」，都不写「无活跃会话」", () => {
  const loading = ext.renderTable({ ...empty, __load: "loading" });
  assert.match(loading, /class="none-active"><td[^>]*>正在加载会话…</);
  assert.doesNotMatch(loading, /无活跃会话/);
  const failed = ext.renderTable({ ...empty, __load: "failed" });
  assert.match(failed, /class="none-active"><td[^>]*>取数超时或失败，自动重试中，详情见状态栏。</);
  assert.doesNotMatch(failed, /无活跃会话|正在加载会话/);
});

test("真取回的空帧（没有 __load）照旧写「窗口内无活跃会话」", () => {
  const html = ext.renderTable(empty);
  assert.match(html, /class="none-active"><td[^>]*>（窗口内无活跃会话）</);
  assert.doesNotMatch(html, /正在加载会话|重试中/);
});

test("英文：占位帧两种写法与空帧各是各的", () => {
  ctl.config.locale = "en";
  try {
    assert.match(ext.renderTable({ ...empty, __load: "loading" }), />loading sessions…</);
    assert.match(ext.renderTable({ ...empty, __load: "failed" }), /retrying\. See the status bar\./);
    assert.match(ext.renderTable(empty), /\(no active sessions in window\)/);
  } finally { ctl.config.locale = "zh"; }
});

test("第一次取数失败：占位帧改成 failed，真取回过的帧原样不动", () => {
  const ph = { ...empty, __load: "loading" };
  assert.equal(ext.markLoadFailed(ph).__load, "failed");
  assert.equal(ext.markLoadFailed(ext.markLoadFailed(ph)).__load, "failed");
  assert.equal(ph.__load, "loading", "不改原对象");
  const real = { ...empty };
  assert.equal(ext.markLoadFailed(real), real);
  assert.equal(ext.markLoadFailed(real).__load, undefined);
});

test("静态闸：取数超时只从 fetchTimeoutMs 来，refresh 失败路径走 markLoadFailed", () => {
  // refresh / fetchBoard 不导出、要 spawn python 才跑得起来（同 collab-context 的静态闸）；
  // 把超时写回字面量、或失败路径不改占位帧，都从编译产物上抓住。
  const js = fs.readFileSync(path.join(findExtensionRoot(), "out", "extension.js"), "utf8");
  // 0.72.9：超时值先落到局部变量 timeoutMs（失败成因要记下当时的超时），execFile 再原样引用——来源仍只有这一处。
  assert.equal((js.match(/const timeoutMs\s*=\s*fetchTimeoutMs\(!!searchQuery,\s*!lastBoard\.__load,\s*fetchFailStreak\)/g) ?? []).length, 1,
    "fetchBoard 的超时应当只由 fetchTimeoutMs(搜索, 已有帧, 连续失败数) 给出");
  assert.equal((js.match(/timeout:\s*timeoutMs,\s*maxBuffer:\s*(?:exports\.)?FETCH_MAX_BUFFER\b/g) ?? []).length, 1,
    "fetchBoard 的 execFile 引用的就是上面那个 timeoutMs，读取上限用 FETCH_MAX_BUFFER 而不是字面量");
  assert.doesNotMatch(js, /timeout:\s*searchQuery\s*\?\s*60000\s*:\s*15000/);
  assert.equal((js.match(/lastBoard\s*=\s*markLoadFailed\(lastBoard\)/g) ?? []).length, 1,
    "refresh 取数失败且还没有真帧时应当把占位帧改成 failed 并重发");
  assert.equal((js.match(/fetchFailStreak\s*=\s*0\b/g) ?? []).length >= 2, true, "取回一帧要把连续失败数清零（声明一处、清零一处）");
  assert.equal((js.match(/fetchFailStreak\+\+/g) ?? []).length, 1);
});
