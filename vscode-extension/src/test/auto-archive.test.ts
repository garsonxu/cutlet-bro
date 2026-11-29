// 自动归档「无头」组里的测试会话的扩展侧。判据、锁、台账都在 Python
// （session_board.py 的 archive_headless，test_auto_archive.py 守着），这里只守扩展自己的四件事：
// 设置读法（0 和非法值都分得开）；什么时候起进程（关了不起、搜索帧不起、在跑不叠、每小时最多一次）；
// 排除名单（未读整份 + 开着的，远端行不算）；哪些批次要弹通知（只弹没弹过的，补弹被掐那一批靠它）。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
const ext = loadExtension();

const H = 3600 * 1000;

test("天数读法同 foldInactiveDays：没配取 7，≤0 即关，小数取整", () => {
  delete ctl.config["archiveHeadlessDays"];
  assert.equal(ext.archiveHeadlessDays(), 7);
  ctl.config["archiveHeadlessDays"] = 0;
  assert.equal(ext.archiveHeadlessDays(), 0);
  ctl.config["archiveHeadlessDays"] = -3;
  assert.equal(ext.archiveHeadlessDays(), 0);
  ctl.config["archiveHeadlessDays"] = "7";
  assert.equal(ext.archiveHeadlessDays(), 7, "不是数字按没配");
  ctl.config["archiveHeadlessDays"] = 3.9;
  assert.equal(ext.archiveHeadlessDays(), 3, "后端要整数，传 3.9 会让 argparse 报错到 stderr");
  delete ctl.config["archiveHeadlessDays"];
});

test("什么时候起进程：关了、在搜索、上一个还在跑都不起；每小时最多一次", () => {
  const now = 10 * H;
  assert.ok(ext.shouldAutoArchive(7, false, false, 0, now), "激活后第一次");
  assert.ok(!ext.shouldAutoArchive(0, false, false, 0, now));
  assert.ok(!ext.shouldAutoArchive(7, true, false, 0, now), "搜索帧只有命中的行，排除名单会漏");
  assert.ok(!ext.shouldAutoArchive(7, false, true, 0, now));
  assert.ok(!ext.shouldAutoArchive(7, false, false, now - H + 1, now));
  assert.ok(ext.shouldAutoArchive(7, false, false, now - H, now));
});

test("排除名单：未读整份递，加上本帧开着的；远端行和哪都没开的不算", () => {
  const rows = [
    { session_id: "tab", pid: 0 },
    { session_id: "proc", pid: 42, in_host: true },
    { session_id: "idle", pid: 0 },
    { session_id: "remote", pid: 0, __remote: "env-1", live: true },
  ];
  const got = ext.autoArchiveExclude(["unread-off-frame"], rows, (sid: string) => sid === "tab");
  assert.deepEqual(new Set(got), new Set(["unread-off-frame", "tab", "proc"]));
});

test("只弹没弹过的批次；坏数据与空批次不弹", () => {
  const batches = [
    { batch: "b1", ts: 1, days: 7, count: 2 },
    { batch: "b2", ts: 2, days: null, count: 1 },
    { batch: "b3", ts: 3, days: 7, count: 0 },
    { ts: 4, count: 3 },
    null,
  ];
  assert.deepEqual(ext.unseenBatches(batches, ["b1"]), [{ batch: "b2", count: 1, days: null }]);
  assert.deepEqual(ext.unseenBatches(undefined, []), []);
  assert.deepEqual(ext.unseenBatches({ batch: "b1" }, []), []);
});
