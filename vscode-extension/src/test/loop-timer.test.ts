// /loop 在等下一次定时（0.11.22）。后端回填 wake_next_ts / wake_every（判据在 session_state.pick_wake），
// 前端只认这两个字段：状态词换成「定时」、不算该你动手、标题旁挂时钟角标。
//
// 守五件事：① 状态词与悬停提示换成定时、圆点不变、未读仍优先；② needRow 与状态栏计数不数它；
// ③ 角标的时刻按传进来的时区算（不传就跟着跑测试的机器走，CI 在 UTC 看不出时区错）；
// ④ 远端行、非 TAKEOVER、字段为 0 的都不算定时；⑤ loop.* 文案中英两张表都有。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
ctl.config["locale"] = "zh";
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

// 2026-10-19T13:05:00Z = 北京时间 21:05
const AT = Date.UTC(2026, 9, 19, 13, 5, 0) / 1000;

function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid-loop", title: "loop会话", state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    pid: 4242, in_host: true, cli_holder: "vscode", live: true,
    mtime: Date.now() / 1000, group: "", virtual_group: "",
    wake_next_ts: AT, ...over,
  };
}

test("定时：状态词与悬停提示换成定时，圆点不变", () => {
  const d = ext.dotSpec(sess());
  assert.equal(d.label, "定时");
  assert.match(d.title, /定时：\/loop在等下一次触发/);
  assert.equal(d.cls, ext.dotSpec(sess({ wake_next_ts: 0 })).cls, "圆点形状不该因为定时而变");
  assert.equal(ext.dotSpec(sess({ wake_next_ts: 0 })).label, "接管");
});

test("定时：只认本机、TAKEOVER、字段非零", () => {
  assert.equal(ext.timerWait(sess()), true);
  assert.equal(ext.timerWait(sess({ wake_next_ts: 0, wake_every: "Every 7 minutes" })), true);
  assert.equal(ext.timerWait(sess({ wake_next_ts: 0 })), false);
  assert.equal(ext.timerWait(sess({ state: "RUN" })), false);
  assert.equal(ext.timerWait(sess({ __remote: true })), false);
});

test("定时：不算该你动手，状态栏不数它", () => {
  assert.equal(ext.needRow(sess()), false);
  assert.equal(ext.needRow(sess({ wake_next_ts: 0 })), true, "对照：同一行没有定时就是该你动手");
  const sb = ext.summarize([sess()], undefined, null);
  assert.doesNotMatch(sb, /loop会话/, "状态栏尾巴不该点名一个在等闹钟的会话");
  assert.match(ext.summarize([sess({ wake_next_ts: 0 })], undefined, null), /loop会话/, "对照：没有定时时会点名");
});

test("定时角标：时刻按传入时区，悬停带时区名；循环任务写循环", () => {
  const b = ext.loopBadge(sess(), "Asia/Shanghai");
  assert.match(b, /class="loop-next"/);
  assert.match(b, /codicon-watch/);
  assert.match(b, />21:05<\/span>$/);
  assert.match(ext.loopBadge(sess(), "UTC"), />13:05<\/span>$/);
  assert.match(b, /title="[^"]*(GMT\+8|CST|UTC\+8)/, "悬停里的时刻要带时区名");
  const r = ext.loopBadge(sess({ wake_next_ts: 0, wake_every: "Every 7 minutes" }), "UTC");
  assert.match(r, />循环<\/span>$/);
  assert.match(r, /循环任务（Every 7 minutes）/);
  const q = ext.loopBadge(sess({ wake_next_ts: 0, wake_every: "?" }), "UTC");
  assert.match(q, /title="定时：循环任务，CLI没给出下次时刻/, "周期未知时整个括号不写，不显示「（?）」");
  assert.equal(ext.loopBadge(sess({ wake_next_ts: 0 })), "");
  assert.equal(ext.loopBadge(sess({ __remote: true })), "");
});

test("定时角标：真的挂进行模板，远端行不挂", () => {
  const C = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
              total: false, ctx: false, cost: false, ago: false, ncols: 2 };
  assert.match(ext.renderRow(sess(), C), /class="loop-next"/);
  assert.doesNotMatch(ext.renderRow(sess({ wake_next_ts: 0 }), C), /class="loop-next"/);
});

test("loop.* 文案中英两张表都有", () => {
  for (const k of ["loop.label", "loop.every", "loop.badgeTip", "loop.everyTip"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
});
