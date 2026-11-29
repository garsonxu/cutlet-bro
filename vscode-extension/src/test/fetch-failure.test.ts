// 取数失败的成因（0.72.9）：8MB 读取上限被撑破时，面板写「取数超时或失败」，把「其实只跑了 10 秒、是输出太大」藏住了。
//
// 起因：2026-11-27 一帧 1711 行、缩进输出 8.9M 字符，`execFile` 报 ERR_CHILD_PROCESS_STDIO_MAXBUFFER 并杀掉子进程，
// 看板空白。修法：Python 输出紧凑、读取上限放到 64MB，状态栏提示写明成因。分类用真实的 execFile 错误验证，不手搓错误对象。

import { strict as assert } from "node:assert";
import * as cp from "node:child_process";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.locale = "zh";
const ext = loadExtension();

function run(args: string[], opts: cp.ExecFileOptions): Promise<NodeJS.ErrnoException> {
  return new Promise((resolve, reject) =>
    cp.execFile(process.execPath, args, { ...opts, encoding: "utf8" }, (err) =>
      err ? resolve(err as NodeJS.ErrnoException) : reject(new Error("预期失败，却成功了"))));
}

test("输出撑破 maxBuffer 的真实错误认成 buffer，不是超时", async () => {
  const err = await run(["-e", "process.stdout.write('x'.repeat(3e6))"], { maxBuffer: 1024 * 1024 });
  assert.equal(ext.fetchFailureKind(err), "buffer");
});

test("超时被 SIGTERM 的真实错误认成 timeout", async () => {
  const err = await run(["-e", "setTimeout(() => {}, 20000)"], { timeout: 300 });
  assert.equal(ext.fetchFailureKind(err), "timeout");
});

test("非零退出认成 exit", async () => {
  const err = await run(["-e", "process.exit(3)"], {});
  assert.equal(ext.fetchFailureKind(err), "exit");
});

test("读取上限容得下 0.72.8 撞穿的那一帧，且留有一个数量级的余量", () => {
  const eightMB = 8 * 1024 * 1024;
  assert.ok(ext.FETCH_MAX_BUFFER >= 8 * eightMB, `上限 ${ext.FETCH_MAX_BUFFER} 不到当初 8MB 的 8 倍`);
});

test("状态栏成因行：buffer 写上限且声明不是超时，timeout 写秒数，没记成因不加行", () => {
  assert.equal(ext.fetchFailureTip(undefined), "");
  const buf = ext.fetchFailureTip({ kind: "buffer", timeoutMs: 15000 });
  assert.match(buf, /^\n成因：输出超过 64MB 的读取上限/);
  assert.match(buf, /不是超时/);
  assert.match(ext.fetchFailureTip({ kind: "timeout", timeoutMs: 45000 }), /超过 45 秒被中止/);
  assert.match(ext.fetchFailureTip({ kind: "exit", timeoutMs: 15000 }), /起不来或非零退出/);
  assert.match(ext.fetchFailureTip({ kind: "parse", timeoutMs: 15000 }), /不是合法的 JSON/);
});

test("英文成因行同样齐全", () => {
  ctl.config.locale = "en";
  try {
    assert.match(ext.fetchFailureTip({ kind: "buffer", timeoutMs: 15000 }), /exceeded the 64 MB read limit .*not a timeout/);
    assert.match(ext.fetchFailureTip({ kind: "timeout", timeoutMs: 15000 }), /aborted after 15 s/);
    assert.match(ext.fetchFailureTip({ kind: "exit", timeoutMs: 15000 }), /exited non-zero/);
    assert.match(ext.fetchFailureTip({ kind: "parse", timeoutMs: 15000 }), /not valid JSON/);
  } finally { ctl.config.locale = "zh"; }
});
