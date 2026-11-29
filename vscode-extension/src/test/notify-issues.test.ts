// 弹窗判据（notifyIssues / toast）的回归测试。对应 的 🟠2。
//
// 被测的问题：原实现只遍历 d.conflicts 与 a.sends，函数体里 in_progress / state /
// running 一个都没出现 —— 它完全不问「这条 issue 现在还有没有人能处理」。于是下钻到
// 一个月前、5 个 agent 全 TERMINAL 的老会话，照样弹窗；3 冲突 + 3 失败消息弹 6 个窗。
//
// **判据不能建在 in_progress 上**（这条纠正了评审者本人）：
// in_progress = any(state in RUN|DISPATCHED)，**不含 STOPPED_AWAITING**，
// 而那恰恰是「agent 停下等你回话」——唯一意味着「你才是瓶颈」的状态。
// 下面「STOPPED_AWAITING 不能被静音」那条是这条纠正的守卫，是全套里最锋利的一个。

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { installVscodeStub } from "./_stub";
import { makeHome, mkGraphFixture, loadCollabView } from "./_fixture";

makeHome();                       // notifyIssues 不读盘，但 require 时机的约束照守
const vs = installVscodeStub();
const { CollabViewProvider } = loadCollabView();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const newProvider = (): any => new CollabViewProvider({});

/** 跑一轮并返回本轮产生的弹窗。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function run(p: any, payload: unknown) {
  vs.reset();
  p.notifyIssues(payload);
  return vs.warnings;
}

test("全 TERMINAL 的老会话：一个窗都不弹", () => {
  const d = mkGraphFixture({
    roots: ["a1", "a2"],
    overrides: { a1: { sends: [{ to: "general-purpose", ok: false }] } },
    conflicts: [{ agents: ["a1", "a2"], files: ["/x/front_back.py"] }],
  });
  assert.equal(run(newProvider(), d).length, 0,
    "一个月前的冲突没有任何可操作性，弹了只是糊脸");
});

test("STOPPED_AWAITING 不能被静音 —— 按 in_progress 过滤会踩的坑", () => {
  const d = mkGraphFixture({
    roots: ["a1", "a2"],
    overrides: { a1: { state: "STOPPED_AWAITING", sends: [{ to: "general-purpose", ok: false }] } },
  });
  const w = run(newProvider(), d);
  assert.equal(w.length, 1, "它停下等你回话，正是最该亮灯的时刻");
  assert.equal(w[0].message, "消息发送失败：a1 → general-purpose",
    "单条时的文案与改动前逐字一致，回归面最小");
});

test("会话 in_progress=true，但 issue 属于已 TERMINAL 的 agent → 不弹", () => {
  const d = mkGraphFixture({
    roots: ["dead", "alive"],
    in_progress: true,
    overrides: {
      dead: { state: "TERMINAL", sends: [{ to: "main", ok: false }] },
      alive: { state: "RUN" },
    },
  });
  assert.equal(run(newProvider(), d).length, 0,
    "若按 in_progress 判会误弹 —— 判据必须落到每个 agent 的 state");
});

test("N 条压成每类一个窗（改动前 3 冲突 + 3 失败 = 6 个）", () => {
  const d = mkGraphFixture({
    roots: ["a1", "a2", "a3"],
    in_progress: true,
    overrides: {
      a1: { state: "RUN", sends: [{ to: "r1", ok: false }] },
      a2: { state: "RUN", sends: [{ to: "r2", ok: false }] },
      a3: { state: "RUN", sends: [{ to: "r3", ok: false }] },
    },
    conflicts: [
      { agents: ["a1", "a2"], files: ["/x/f1.py"] },
      { agents: ["a1", "a3"], files: ["/x/f2.py"] },
      { agents: ["a2", "a3"], files: ["/x/f3.py"] },
    ],
  });
  const w = run(newProvider(), d);
  assert.equal(w.length, 2, "每类至多一个");
  assert.ok(w.every((x) => /\d+ 处：.* 等$/.test(x.message)), w.map((x) => x.message).join(" | "));
  assert.ok(w.every((x) => x.actions.includes("查看面板")),
    "汇总掉明细却不给通往明细的路，本身是回归");
});

test("seed：被挡掉的 issue 也要记账，agent 续跑后旧警报不许诈尸", () => {
  const dead = mkGraphFixture({
    roots: ["z1", "z2"],
    conflicts: [{ agents: ["z1", "z2"], files: ["/x/a.py"] }],
  });
  const p = newProvider();
  assert.equal(run(p, dead).length, 0, "全 TERMINAL 时不弹");

  const woke = mkGraphFixture({
    roots: ["z1", "z2"],
    in_progress: true,
    overrides: { z1: { state: "RUN" } },
    conflicts: [{ agents: ["z1", "z2"], files: ["/x/a.py"] }],
  });
  assert.equal(run(p, woke).length, 0,
    "z1 续跑成 RUN，但这条冲突第一轮已经 seed 过了 —— 不该诈尸");
});

test("warned 的 key 带 session：两个会话的同名 issue 不互相吞", () => {
  const mk = (session: string) => mkGraphFixture({
    roots: ["k1", "k2"], session, in_progress: true,
    overrides: { k1: { state: "RUN" }, k2: { state: "RUN" } },
    conflicts: [{ agents: ["k1", "k2"], files: ["/x/same.py"] }],
  });
  const p = newProvider();
  assert.equal(run(p, mk("A")).length, 1, "会话 A 弹");
  assert.equal(run(p, mk("B")).length, 1, "会话 B 的同名 issue 仍该弹");
  assert.equal(run(p, mk("A")).length, 0, "回到 A 不重复弹");
});

test("state 读不出时 fail-quiet（白名单而非黑名单）", () => {
  const d = mkGraphFixture({
    roots: ["u1", "u2"], in_progress: true,
    conflicts: [{ agents: ["u1", "u2"], files: ["/x/u.py"] }],
  });
  // 模拟 Python 侧没给出 state
  delete d.agents.u1.state;
  delete d.agents.u2.state;
  assert.equal(run(newProvider(), d).length, 0,
    "弹窗是打断性通道，状态未知时该闭嘴；写成 state !== 'TERMINAL' 的黑名单会误弹");
});

test("agent 缺 sends 字段不抛异常", () => {
  const d = mkGraphFixture({ roots: ["n1"], in_progress: true, overrides: { n1: { state: "RUN" } } });
  delete d.agents.n1.sends;
  assert.doesNotThrow(() => run(newProvider(), d));
});

test("冲突文案只取 basename，不泄露完整路径", () => {
  const d = mkGraphFixture({
    roots: ["c1", "c2"], in_progress: true,
    overrides: { c1: { state: "RUN" }, c2: { state: "RUN" } },
    conflicts: [{ agents: ["c1", "c2"], files: ["/very/long/abs/path/to/thing.py"] }],
  });
  const w = run(newProvider(), d);
  assert.equal(w.length, 1);
  assert.ok(w[0].message.includes("thing.py"));
  assert.ok(!w[0].message.includes("/very/long"), "弹窗里塞绝对路径既没用又难读");
});
