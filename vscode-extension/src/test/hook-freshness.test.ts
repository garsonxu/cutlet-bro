// spawn hook 标记的读侧新鲜度窗口。对应 里与 🟠3 分开的那条独立修复。
//
// 为什么读侧要自己判：spawn_hook.py 的 _sweep() 只挂在**写入路径**上（record 成功后
// 才跑），所以「没有新扇出」= 永不 GC。陈旧标记会一直躺在盘上被采信，而且因为它是
// hook 信号，UI 上**还不标「推测」**——等于拿几天前的会话冒充你此刻坐的那个，
// 比猜错更糟：猜错至少诚实地标了推测。
//
// 注意单位：spawn_hook.py 写的 ts 是 time.time()，**秒**，读侧要 ×1000。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { makeHome, mkTranscript, mkSpawnFlag, loadCollabView } from "./_fixture";

const HOME = makeHome();
const vs = installVscodeStub();
const { CollabViewProvider } = loadCollabView();

let seq = 0;
/** 每个用例独占的工作区 + 两个会话：hooked（旧）与 newest（新）。
 *  hook 生效时应选 hooked，失效时应落回启发式选 newest。
 *
 *  **会话 id 必须跨场景唯一**：resolveSession 里的 byId 是按 id 建的 Map，同名 id
 *  会被后来的覆盖，于是 byId.get(hookId) 可能返回**别的场景目录**里的那份，
 *  inWorkspace() 一验 cwd 就否掉，测试红得跟被测行为毫无关系。真实 session id 是
 *  UUID 不会撞，所以这是夹具的义务，不是代码的缺陷。 */
function scenario() {
  const n = ++seq;
  const w = `/workspaces/ttl-${n}`;
  vs.roots = [w];
  const ids = { hooked: `hooked-${n}`, newest: `newest-${n}` };
  mkTranscript({ home: HOME, cwd: w, id: ids.newest, ageSec: 0 });
  mkTranscript({ home: HOME, cwd: w, id: ids.hooked, ageSec: 600 });
  return { w, ids };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resolve = (): any => { const p = new CollabViewProvider({}); p.resolveSession(); return p; };

test("新鲜标记（刚落）被采信", () => {
  const { w, ids } = scenario();
  mkSpawnFlag(HOME, ids.hooked, w, 0);
  const p = resolve();
  assert.equal(p.sessionId, ids.hooked);
  assert.equal(p.origin, "hook");
});

test("14 分钟前的标记仍在窗口内", () => {
  const { w, ids } = scenario();
  mkSpawnFlag(HOME, ids.hooked, w, 14 * 60);
  const p = resolve();
  assert.equal(p.sessionId, ids.hooked);
  assert.equal(p.origin, "hook");
});

test("16 分钟前的标记被忽略 → 落回启发式", () => {
  const { w, ids } = scenario();
  mkSpawnFlag(HOME, ids.hooked, w, 16 * 60);
  const p = resolve();
  assert.equal(p.sessionId, ids.newest);
  assert.equal(p.origin, "guess", "落回启发式就要老老实实标「推测」");
});

test("3 天前的标记被忽略 —— 这正是写侧 _sweep 清不到的那种", () => {
  const { w, ids } = scenario();
  mkSpawnFlag(HOME, ids.hooked, w, 3 * 86400);
  const p = resolve();
  assert.equal(p.sessionId, ids.newest);
});

test("ts 误写成毫秒（值落在未来）不被误判成过期", () => {
  const { w, ids } = scenario();
  mkSpawnFlag(HOME, ids.hooked, w, 0, Date.now());   // 毫秒当秒写 → 远在未来
  const p = resolve();
  assert.equal(p.sessionId, ids.hooked, "未来的时间戳不是「过期」，别把单位错当成陈旧");
});

/** 直写原始标记 —— mkSpawnFlag 用 `tsOverride !== undefined` 判断，所以它表达不了
 *  「ts 字段整个缺失」这种情况（传 undefined 会落回正常时间戳，等于没测）。 */
function writeRawFlag(sessionId: string, cwd: string, body: Record<string, unknown>): void {
  const dir = path.join(HOME, ".config", "session-board", "spawn");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.json`),
    JSON.stringify({ session_id: sessionId, cwd, ...body }));
}

const BAD_TS: Array<{ label: string; body: Record<string, unknown> }> = [
  { label: "字段缺失", body: {} },
  { label: '"abc"', body: { ts: "abc" } },
  { label: "null", body: { ts: null } },
  { label: "空字符串", body: { ts: "" } },
];

for (const c of BAD_TS) {
  test(`ts ${c.label} —— 不抛异常且不采信`, () => {
    const { w, ids } = scenario();
    writeRawFlag(ids.hooked, w, c.body);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let p: any;
    assert.doesNotThrow(() => { p = resolve(); });
    assert.equal(p.sessionId, ids.newest, "读不出时间就不该信这个标记");
  });
}
