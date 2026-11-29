// 取数比刷新间隔还慢时的退让（0.59.2）。判据在 extension.ts 的 backoffWaitMs 上方：后台取数（定时、唤醒）
// 距上一次取数结束的空档不短于上一次取数的耗时，占空比封顶 50%、周期是 max(refreshSeconds, 两倍耗时)。
//
// 守四件事：① 机器不忙（取数 1.5 秒、间隔 5 秒）时节拍不变；② 取数 6 秒时要再等到空档满 6 秒；
// ③ 唤醒路的 1 秒下限照旧；④ 后台取数的 nice 值是 10（跟其它后台线一个档）。

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
installVscodeStub();
const ext = loadExtension();

test("机器不忙：取数 1.5 秒，到下一个 5 秒整拍时空档已有 3.5 秒，不用等", () => {
  const end = 1_000_000;
  assert.equal(ext.backoffWaitMs(end + 3500, end, 1500), 0);
});

test("取数 6 秒：整拍到时空档只有 4 秒，再等 2 秒（周期 12 秒 = 两倍耗时）", () => {
  const end = 1_000_000;
  assert.equal(ext.backoffWaitMs(end + 4000, end, 6000), 2000);
  assert.equal(ext.backoffWaitMs(end + 6000, end, 6000), 0);
});

test("唤醒路：下限 1 秒照旧；取数比 1 秒慢时按耗时", () => {
  const end = 1_000_000;
  assert.equal(ext.backoffWaitMs(end + 200, end, 300, 1000), 800);
  assert.equal(ext.backoffWaitMs(end + 200, end, 5000, 1000), 4800);
});

test("从没取过数（耗时 0、结束时刻 0）：不等", () => {
  assert.equal(ext.backoffWaitMs(Date.now(), 0, 0, 1000), 0);
});

test("后台取数降到 nice 10", () => {
  assert.equal(ext.BACKGROUND_NICE, 10);
});
