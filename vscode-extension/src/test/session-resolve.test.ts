// 会话判据（resolveSession / adopt / openFor / followCurrent）的回归测试。
//
// 对应 的 🟠3。被测的核心问题：面板原本第一次认定会话后就把 sessionId 焊死，
// 同工作区新开的会话、后落的 hook 信号、原会话被删都不会让它改主意。
//
// **最重要的一条是「不该换的时候别换」**：本仓库的常态是「同容器并行多会话共享一棵
// 工作树」，那些会话的 cwd 完全相同、对 inWorkspace() 等价合法。所以判据里刻意
// **没有**「老会话之间按 mtime 抢占」——有它面板就会在别人的会话之间持续跳。
// 「老会话变新也不接管」那条就是这个设计决定的回归守卫，删它之前先读这段。
//
// **每个用例用自己的工作区路径**（ws()）。共享同一个工作区会让用例通过文件系统互相
// 耦合：前一个用例造的 transcript 会进下一个用例的候选表，顺序一变就红，且红的原因
// 跟被测行为无关。这类耦合我在迁移时踩过一次。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { makeHome, mkTranscript, mkSpawnFlag, projectDirName, loadCollabView } from "./_fixture";

// ── 顺序是硬约束：先 HOME、再 stub、最后才 require 被测模块 ──────────────
const HOME = makeHome();
const vs = installVscodeStub();
const { CollabViewProvider } = loadCollabView();

let wsSeq = 0;
/** 给本用例一个独占的工作区路径，并设成当前工作区。 */
function ws(): string {
  const p = `/workspaces/demo-${++wsSeq}`;
  vs.roots = [p];
  return p;
}

/** 每个用例自己拿一个干净的 provider —— 状态全是实例字段。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const newProvider = (): any => new CollabViewProvider({});

const txPath = (cwd: string, id: string) =>
  path.join(HOME, ".claude", "projects", projectDirName(cwd), `${id}.jsonl`);

test("冷启动：选中工作区里 mtime 最新且 cwd 命中的会话", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "old", ageSec: 300 });
  mkTranscript({ home: HOME, cwd: w, id: "new", ageSec: 10 });
  const p = newProvider();
  assert.equal(p.resolveSession(), true, "第一次判定应当报告「换了会话」");
  assert.equal(p.sessionId, "new");
  assert.equal(p.origin, "guess", "启发式选出来的要标 guess，UI 才会显示「推测」");
});

test("新开的会话立刻跟过去（改动前会永远停在第一个）", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "first", ageSec: 300 });
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "first");

  mkTranscript({ home: HOME, cwd: w, id: "second", ageSec: 0 });
  assert.equal(p.resolveSession(), true);
  assert.equal(p.sessionId, "second");
  assert.equal(p.sessionGen, 2, "换会话要升代次，用来丢弃上一个会话在途的 fetch");
});

test("老会话变新也不接管 —— 分支⑤被刻意砍掉的回归守卫", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 300 });
  mkTranscript({ home: HOME, cwd: w, id: "b", ageSec: 100 });
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "b", "先认下更新的那个");

  // a 变成全场最新，但它不是「这轮才第一次出现」的 id
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 0 });
  assert.equal(p.resolveSession(), false, "不该换");
  assert.equal(p.sessionId, "b", "被 mtime 更新的老会话抢走 = 回归");
});

test("手动下钻 = 锁定，之后新开的会话抢不走", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 300 });
  const p = newProvider();
  p.resolveSession();
  p.openFor("a");
  assert.equal(p.origin, "user");

  mkTranscript({ home: HOME, cwd: w, id: "b", ageSec: 0 });
  assert.equal(p.resolveSession(), false);
  assert.equal(p.sessionId, "a", "显式选择不该被自动跟随覆盖");
});

test("锁定期间新开的会话，解锁后会被跟上", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 300 });
  const p = newProvider();
  p.resolveSession();          // 建立 knownIds 基线
  p.openFor("a");              // 锁定

  mkTranscript({ home: HOME, cwd: w, id: "late", ageSec: 0 });
  assert.equal(p.resolveSession(), false, "锁定期间不跟");

  p.followCurrent();
  p.resolveSession();
  // ⚠️ 这条断言现在证的是**分支③**，不再是分支④。
  //
  // 加了 refollow之后，解锁那一轮分支③抢在分支④之前触发，分支④再也
  // 走不到。本条仍绿，但它已经不覆盖「knownIds 的登记时机」了 —— 下面那条直接断言
  // 才是。原注释写着「这个先后顺序是有意的，别调换」，在 refollow 之后单靠本条已经
  // 拦不住调换（实测：把登记块提到分支① return 之前，PR fail 1、PR 全绿）。
  assert.equal(p.sessionId, "late", "解锁后应跟上锁定期间新开的会话");
  assert.equal(p.origin, "guess");
});

test("分支①必须在登记 knownIds 之前 return —— 否则解锁后跟不上锁定期间新开的会话", () => {
  // 直接断言那个先后顺序，别再借道「解锁后跟上了没」间接证（上面那条自 refollow
  // 之后已经改证分支③，这个不变量因此零覆盖）。
  //
  // 为什么顺序重要：分支① return 得早，late 才一直没进 knownIds，解锁后才仍算
  // 「第一次出现」而被分支④跟上。反过来先登记，它就成了「见过的老会话」，永远跟不上。
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 300 });
  const p = newProvider();
  p.resolveSession();
  p.openFor("a");                                       // 锁定

  mkTranscript({ home: HOME, cwd: w, id: "late-lock", ageSec: 0 });
  p.resolveSession();                                   // 锁定期间这一轮

  assert.ok(!p.knownIds.has("late-lock"),
    "分支①（user 锁定）必须在更新 knownIds 之前 return。它现在把 late-lock 登记了，"
    + "于是解锁后 late-lock 不再算「第一次出现」，分支④永远跟不上它。");
});

test("hook 精确信号顶掉猜测，且不标「推测」", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "newest", ageSec: 0 });
  mkTranscript({ home: HOME, cwd: w, id: "hooked", ageSec: 300 });
  mkSpawnFlag(HOME, "hooked", w);

  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "hooked", "hook 指的那个应当赢过 mtime 最新的");
  assert.equal(p.origin, "hook");
});

test("hook 指向别的仓库的会话 —— 不采信", () => {
  const w = ws();
  const other = "/home/someone/elsewhere";
  mkTranscript({ home: HOME, cwd: w, id: "mine", ageSec: 100 });
  mkTranscript({ home: HOME, cwd: other, id: "theirs", ageSec: 0 });
  mkSpawnFlag(HOME, "theirs", other);

  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "mine", "别的工作区的会话不该把本面板拽走");
});

test("当前会话的 transcript 没了（归档 / 删除）→ 重挑", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "gone", ageSec: 0 });
  mkTranscript({ home: HOME, cwd: w, id: "survivor", ageSec: 300 });
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "gone");

  fs.rmSync(txPath(w, "gone"));
  p.resolveSession();
  assert.equal(p.sessionId, "survivor");
});

test("归档进 .trash 的会话不参与候选", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "live", ageSec: 300 });
  mkTranscript({ home: HOME, cwd: w, id: "archived", ageSec: 0, trashed: true });
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "live", ".trash 里的即使更新也不该被认成「本会话」");
});

test("adopt 换会话时清 per-session 状态，但**不清 warned**", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 100 });
  mkTranscript({ home: HOME, cwd: w, id: "b", ageSec: 200 });
  const p = newProvider();
  p.resolveSession();
  p.warned.add("S1|conflict:x");
  p.lastAgentIds.add("someAgent");
  p.lastData = { fake: true };
  const gen = p.sessionGen;

  p.adopt("b", "guess");

  assert.equal(p.lastAgentIds.size, 0, "不清的话 b 的全部 agent 会被当「新扇出」弹面板");
  assert.equal(p.lastData, undefined, "不清的话新 id 底下会显示上一个会话的数字");
  assert.equal(p.sessionGen, gen + 1);
  assert.ok(p.warned.has("S1|conflict:x"),
    "warned 的 key 已带 session 前缀；清了会让「切走再切回」把旧告警重弹一遍");
});

test("对当前会话再点一次下钻：仍要变成锁定态且清 lastAgentIds", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "only", ageSec: 100 });
  const p = newProvider();
  p.resolveSession();
  p.lastAgentIds.add("a1");
  p.openFor("only");
  assert.equal(p.origin, "user", "adopt 在 id 未变时也要更新 origin");
  assert.equal(p.lastAgentIds.size, 0, "与改动前的 openFor 行为一致");
});

test("没有工作区时不炸、也不认任何会话", () => {
  vs.roots = [];
  const p = newProvider();
  assert.doesNotThrow(() => p.resolveSession());
  assert.equal(p.sessionId, undefined);
});

test("worktree 工作区（路径含 .）能认出会话 —— #832 那条 🔴 的回归守卫", () => {
  // 这是整套里最重要的一条。原实现用 `fsPath.replace(/\//g, "-")` 反推项目目录名，
  // 漏了 `.`：Claude Code 把 `/` 和 `.` **都**换成 `-`，所以 `.claude/worktrees/x`
  // 落地成 `--claude-worktrees-x`（双连字符）。算错的目录不存在 → readdir 抛错 →
  // 面板显示「没找到会话」，全程不报错。命中面是**所有 worktree 工作区**，
  // 而 AGENTS.md 恰恰要求改代码开 worktree。
  const n = ++wsSeq;
  const w = `/workspaces/host-${n}/.claude/worktrees/lane`;
  vs.roots = [w];
  const id = `wt-${n}`;
  mkTranscript({ home: HOME, cwd: w, id, ageSec: 0 });

  // 先把平台的换算规则钉住：正确目录名带双连字符，而「只换 /」算出来的那个不存在。
  const correct = projectDirName(w);
  const naive = w.replace(/\//g, "-");
  assert.ok(correct.includes("--claude-worktrees-"), `实际目录名 ${correct}`);
  assert.notEqual(correct, naive, "只换 / 不换 . 会算出一个不存在的目录");
  assert.ok(fs.existsSync(path.join(HOME, ".claude", "projects", correct)));
  assert.ok(!fs.existsSync(path.join(HOME, ".claude", "projects", naive)));

  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, id, "改动前这里会是 undefined（面板一片空白）");
});

test("cwd 前缀相近不算命中", () => {
  // 刻意写死两个路径而不是从 ws() 派生：派生时 slice 掉最后一个字符会撞上别的用例的
  // 工作区（/workspaces/demo-13 → /workspaces/demo-1），于是命中的是别人的会话，
  // 测试红得莫名其妙。这个坑我踩过一次。
  const cwd = "/workspaces/prefix-probe-repo";
  const rootOneCharShort = "/workspaces/prefix-probe-rep";
  mkTranscript({ home: HOME, cwd, id: "probe", ageSec: 0 });
  vs.roots = [rootOneCharShort];
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, undefined, "必须是精确相等，不能是前缀匹配");
});

// ── 解锁「点了没反应」──────────────────────────────────────────
//
// 上面那条「锁定期间新开的会话，解锁后会被跟上」走的是分支④（第一次见到这个 id）。
// 但**锁定期间没有任何新会话出现**时，四条判据一条都不触发：
//   ① origin 已改回 guess，跳过
//   ② 没有 hook 信号
//   ③ cur = byId.get(sessionId) 命中（会话还在），跳过
//   ④ fresh 为空（锁定前就都登记过了）
// 于是面板纹丝不动地停在刚解锁的那个会话上 —— 用户看到的就是「点了没反应」。
//
// 而解锁的语义是「回到**现在**这个会话」，不是「从下一个新会话起才开始跟随」。

test("解锁后跟到当前最新会话 —— 即便锁定期间一个新会话都没出现", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "older", ageSec: 300 });
  mkTranscript({ home: HOME, cwd: w, id: "newest", ageSec: 10 });
  const p = newProvider();
  p.resolveSession();
  assert.equal(p.sessionId, "newest", "冷启动先选最新的");

  p.openFor("older");                       // 用户手动下钻到旧的那个 → 锁定
  assert.equal(p.sessionId, "older");
  assert.equal(p.resolveSession(), false, "锁定期间不跟");

  p.followCurrent();
  p.resolveSession();
  assert.equal(p.sessionId, "newest",
    "解锁应当回到当前最新会话；改动前这里仍是 older —— 点了没反应");
  assert.equal(p.origin, "guess");
});

test("refollow 是一次性的 —— 解锁不能变成持续抢占（防乒乓的性质不变）", () => {
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 300 });
  mkTranscript({ home: HOME, cwd: w, id: "b", ageSec: 10 });
  const p = newProvider();
  p.resolveSession();
  p.openFor("a");

  p.followCurrent();
  assert.equal(p.refollow, true, "解锁应当置上一次性标记");
  p.resolveSession();
  assert.equal(p.refollow, false, "读完必须清掉，否则每一轮都会重新抢占");
  assert.equal(p.resolveSession(), false, "下一轮不该再动 —— 这正是防乒乓要守的");
});

test("解锁时一个候选都不命中：停在原会话，绝不把 sessionId 清成 undefined", () => {
  // 最直觉的写法是在 followCurrent 里直接清掉 sessionId 让分支③接手。但 cwdOf()
  // 是 fail-soft（读不到 cwd 就当不命中），一个候选都没命中时 sessionId 会停在
  // undefined，frame() 落进 kind:"empty" —— 面板从「停在旧会话」变成「什么都没有」，
  // 比不动更糟。用一次性标记则天然安全：算不出候选就原地不动。
  const w = ws();
  mkTranscript({ home: HOME, cwd: w, id: "a", ageSec: 10 });
  const p = newProvider();
  p.resolveSession();
  p.openFor("a");

  vs.roots = ["/workspaces/nowhere-else"];   // 工作区变了，a 不再命中 inWorkspace
  p.followCurrent();
  assert.equal(p.resolveSession(), false, "算不出候选，应报告「没换」");
  assert.equal(p.sessionId, "a", "必须停在原会话");
  assert.notEqual(p.sessionId, undefined,
    "清成 undefined 会让 frame() 落进 kind:\"empty\"，面板整个空掉");
});
