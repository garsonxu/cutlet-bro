import { strict as assert } from "node:assert";
import { test } from "node:test";
import { within } from "../test-host/within";

test("期限内返回原结果，永不返回的操作按超时失败", async () => {
  assert.equal(await within(1000, Promise.resolve(7), "快操作"), 7);
  await assert.rejects(within(20, new Promise<never>(() => undefined), "挂住的操作"), /挂住的操作超过0.02秒未返回/);
  await assert.rejects(within(1000, Promise.reject(new Error("原错误")), "失败操作"), /原错误/);
});
