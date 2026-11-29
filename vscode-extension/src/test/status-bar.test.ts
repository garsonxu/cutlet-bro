import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
const ext = loadExtension();
const human = { session_id: "h", title: "交互会话", state: "AWAIT_PERM", bucket: "ready" };
const agent = { ...human, session_id: "a", handler: "agent" };
const digest = { orch: "o", counts: { decide: 7, pending: 2 }, patrol: { waiting: true } };

test("无总台：原有格式只数人接手，缺字段仍按人处理", () => {
  assert.equal(ext.summarize([agent], undefined, null), "$(circle-outline) idle");
  assert.equal(ext.summarize([agent, human], undefined, null), "$(key) 1 · 交互会话");
});

test("有总台：状态、运行数、待决数与首个人接手标题，中英都有", () => {
  const orch = { session_id: "o", title: "总台", state: "RUN", bucket: "busy" };
  for (const lang of ["zh", "en"]) {
    ctl.config.locale = lang;
    const text = ext.summarize([orch, agent, human], digest, 4);
    assert.equal(text, lang === "zh"
      ? "总台 $(sync~spin) · 在跑4 · 待你决定2 · 待接手1 · 交互会话"
      : "Desk $(sync~spin) · Running 4 · Decisions 2 · Needs you 1 · 交互会话");
    assert.equal(ext.headDecideN(digest), 2);
  }
});

test("有总台但本帧没有行、运行数未知：写不在与破折号；零仍写0", () => {
  ctl.config.locale = "zh";
  assert.equal(ext.summarize([], digest, null), "总台 不在 · 在跑— · 待你决定2");
  assert.equal(ext.summarize([], { ...digest, patrol: { waiting: false } }, 0), "总台 不在 · 在跑0 · 待你决定7");
});


test("高亮：只认新增的人接手会话与增加的待决数，同数换人也亮", () => {
  ext.statusHasNew([], undefined);
  assert.equal(ext.statusHasNew([agent], undefined), false);
  assert.equal(ext.statusHasNew([human, agent], undefined), true);
  assert.equal(ext.statusHasNew([human, agent], undefined), false);
  assert.equal(ext.statusHasNew([{ ...human, session_id: "new" }], undefined), true);
  assert.equal(ext.statusHasNew([], undefined), false);
  assert.equal(ext.statusHasNew([], digest), true);
  assert.equal(ext.statusHasNew([], digest), false);
  assert.equal(ext.statusHasNew([], { ...digest, counts: { decide: 8, pending: 2 } }), false, "等待中只看待决文件的数");
  assert.equal(ext.statusHasNew([], { ...digest, counts: { decide: 8, pending: 3 } }), true);
  assert.equal(ext.statusHasNew([], { ...digest, counts: { decide: 8, pending: 1 } }), false);
});
