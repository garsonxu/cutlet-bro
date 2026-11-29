// 后台（0.11.23）：说完一轮、后台命令还在跑。后端回填 bg_cmds / bg_since（判据在 session_state.pick_bg），
// 前端只认这两个字段：状态词换成「后台」、不算该你动手、标题旁挂终端角标。
//
// 守六件事：① 状态词与悬停提示换成后台、圆点不变、未读仍优先；② 定时与后台都在时说定时；
// ③ needRow 与状态栏计数不数它；④ 角标挂进行模板，写最早那条已跑多久；⑤ 远端行、非 TAKEOVER、
// 字段为 0 的都不算（bg_since 为 0 时不挂，否则会写出「20381d」）；⑥ bg.* 文案中英两张表都有。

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

function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid-bg", title: "后台会话", state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    pid: 4242, in_host: true, cli_holder: "vscode", live: true,
    mtime: Date.now() / 1000, group: "", virtual_group: "",
    bg_cmds: 1, bg_since: Date.now() / 1000 - 8 * 60, ...over,
  };
}

test("后台：状态词与悬停提示换成后台，圆点不变", () => {
  const d = ext.dotSpec(sess());
  assert.equal(d.label, "后台");
  assert.match(d.title, /后台：1条命令在跑，最早一条已跑8m/);
  assert.doesNotMatch(d.title, /没在等你/, "后台命令没有「不在等你」的保证，提示只写事实");
  assert.equal(d.cls, ext.dotSpec(sess({ bg_cmds: 0 })).cls, "圆点形状不该因为后台而变");
  assert.equal(ext.dotSpec(sess({ bg_cmds: 0 })).label, "接管");
});

test("后台：定时也在时说定时", () => {
  const d = ext.dotSpec(sess({ wake_next_ts: Date.now() / 1000 + 600 }));
  assert.equal(d.label, "定时");
});

test("后台：只认本机、TAKEOVER、两个字段都非零", () => {
  assert.equal(ext.bgWait(sess()), true);
  assert.equal(ext.bgWait(sess({ bg_cmds: 0 })), false);
  assert.equal(ext.bgWait(sess({ bg_since: 0 })), false);
  assert.equal(ext.bgWait(sess({ state: "RUN" })), false);
  assert.equal(ext.bgWait(sess({ __remote: true })), false);
});

test("后台：不算该你动手，状态栏不数它", () => {
  assert.equal(ext.needRow(sess()), false);
  assert.equal(ext.needRow(sess({ bg_cmds: 0 })), true, "对照：同一行没有后台命令就是该你动手");
  assert.doesNotMatch(ext.summarize([sess()], undefined, null), /后台会话/, "状态栏尾巴不该点名一个在等后台命令的会话");
  assert.match(ext.summarize([sess({ bg_cmds: 0 })], undefined, null), /后台会话/, "对照：没有后台命令时会点名");
});

test("后台角标：终端图标加已跑多久，挂进行模板，远端与字段为0不挂", () => {
  const b = ext.bgBadge(sess({ bg_cmds: 2 }));
  assert.match(b, /class="bg-run"/);
  assert.match(b, /codicon-terminal/);
  assert.match(b, />8m<\/span>$/);
  assert.match(b, /title="后台：2条命令在跑/);
  assert.equal(ext.bgBadge(sess({ bg_since: 0 })), "", "bg_since 为 0 时不挂，免得写出 20381d");
  assert.equal(ext.bgBadge(sess({ __remote: true })), "");
  const C = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
              total: false, ctx: false, cost: false, ago: false, ncols: 2 };
  assert.match(ext.renderRow(sess(), C), /class="bg-run"/);
  assert.doesNotMatch(ext.renderRow(sess({ bg_cmds: 0 }), C), /class="bg-run"/);
});

test("bg.* 文案中英两张表都有", () => {
  for (const k of ["bg.label", "bg.badgeTip"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
});
