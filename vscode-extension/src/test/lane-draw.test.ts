// 车道图的画线：lanePaths 按节点中心与车道号算 SVG 路径。
// 它会被原样塞进 webview 脚本，这里像普通模块一样测；注入本身见 webview-script.test.ts。

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { lanePaths, LaneNode } from "../laneDraw";

const RH = 26, LW = 14, X0 = 12;
// 第 row 行、第 lane 道的节点；行越大越靠下（越老）
const node = (id: string, row: number, lane: number, over: Partial<LaneNode> = {}): LaneNode => ({
  id, p: "", e: "", k: "s", lane, bus: -1, onBus: false, bk: -1, x: X0 + lane * LW, y: row * RH + 13, ...over,
});

test("接力在同一道：从这一棒竖直连到上一棒", () => {
  const ps = lanePaths([node("b", 0, 0, { p: "a", e: "relay" }), node("a", 1, 0)], RH, LW);
  assert.deepEqual(ps, [{ cls: "e relay", a: "a", z: "b", d: "M12,13 V39" }]);
});

test("分支：从父节点弯到总线，沿总线上到线头；不在总线上的线头再拐过去", () => {
  const o = node("o", 3, 0, { bus: 1 });
  const onBus = node("a", 2, 1, { p: "o", e: "branch", onBus: true });
  const off = node("c", 0, 2, { p: "o", e: "branch" });
  const ps = lanePaths([off, onBus, o], RH, LW);
  const pa = ps.find((p) => p.z === "a")!;
  assert.equal(pa.cls, "e branch");
  assert.equal(pa.d, "M12,91 C12,78 26,78 26,65 V65");
  const pc = ps.find((p) => p.z === "c")!;
  assert.match(pc.d, /^M12,91 C12,78 26,78 26,65 V19 Q26,13 32,13 H40$/, "沿总线上去、到这一行前拐弯接到它那道");
});

test("分叉的接力另占一道：远的先竖直上去再弯过来，挨着的直接弯", () => {
  const far = lanePaths([node("f", 0, 1, { p: "o", e: "relay" }), node("o", 3, 0)], RH, LW)[0];
  assert.equal(far.d, `M26,13 V65 C26,${91 - RH * 0.45} 12,${91 - RH * 0.55} 12,91`);
  const near = lanePaths([node("f", 0, 1, { p: "o", e: "relay" }), node("o", 1, 0)], RH, LW)[0];
  assert.equal(near.d, "M26,13 C26,26 12,26 12,39");
});

test("接手画成 takeover 类（样式表画虚线）；连着收起行的边带 pill 类", () => {
  const t = lanePaths([node("b", 0, 0, { p: "a", e: "takeover" }), node("a", 1, 0)], RH, LW)[0];
  assert.equal(t.cls, "e takeover");
  const p = lanePaths([node("b", 0, 0, { p: "run:x", e: "relay" }), node("run:x", 1, 0, { k: "run" })], RH, LW)[0];
  assert.equal(p.cls, "e relay pill");
  // 整条线的收起行（0.16.0）进出都是接手边：照旧画虚线，不叫点线盖掉
  const l = lanePaths([node("line:b", 0, 0, { p: "line:a", e: "takeover", k: "line" }), node("line:a", 1, 0, { k: "line" })], RH, LW)[0];
  assert.equal(l.cls, "e takeover");
  const lr = lanePaths([node("b", 0, 0, { p: "line:a", e: "relay" }), node("line:a", 1, 0, { k: "line" })], RH, LW)[0];
  assert.equal(lr.cls, "e relay pill");
});

test("「其余已了结」那一行（0.30.0）进出画点线；隔着收起会话的两个会话之间也画点线，接手边照旧虚线", () => {
  const r = lanePaths([node("b", 0, 0, { p: "rest:x", e: "relay" }), node("rest:x", 1, 0, { k: "rest" })], RH, LW)[0];
  assert.equal(r.cls, "e relay pill");
  const v = lanePaths([node("b", 0, 0, { p: "a", e: "branch", via: true }), node("a", 1, 0)], RH, LW)[0];
  assert.equal(v.cls, "e branch pill");
  const t = lanePaths([node("b", 0, 0, { p: "a", e: "takeover", via: true }), node("a", 1, 0)], RH, LW)[0];
  assert.equal(t.cls, "e takeover");
});

test("括线：plan行到最底下那个线头一条，其余线头各伸一个钩；线头不再画普通的边", () => {
  const pv = node("proj:plan 284", 0, 1, { k: "proj", bk: 2 });
  const r1 = node("r1", 2, 3, { p: "proj:plan 284", e: "band" });
  const r2 = node("r2", 4, 3, { p: "proj:plan 284", e: "band" });
  const ps = lanePaths([pv, r1, r2], RH, LW);
  assert.equal(ps.length, 2);
  assert.ok(ps.every((p) => p.cls === "e branch bracket"));
  const main = ps.find((p) => p.z === "r2")!;
  assert.equal(main.d, `M26,17.5 C26,26 40,${13 + RH * 0.3} 40,${13 + RH * 0.7} V112 Q40,117 45,117 H54`);
  assert.equal(ps.find((p) => p.z === "r1")!.d, "M40,60 Q40,65 45,65 H54");
});

test("父节点没量到（组收起、被筛掉）的边不画；空块不出路径", () => {
  assert.deepEqual(lanePaths([node("b", 0, 0, { p: "gone", e: "relay" })], RH, LW), []);
  assert.deepEqual(lanePaths([], RH, LW), []);
});

test("车道的 x 由量到的节点反推：整块平移时路径跟着平移", () => {
  const shift = (n: LaneNode) => ({ ...n, x: n.x + 100 });
  const ps = lanePaths([node("b", 0, 1, { p: "a", e: "relay" }), node("a", 1, 1)].map(shift), RH, LW);
  assert.equal(ps[0].d, "M126,13 V39");
});

test("属于边：根到组、组到线及未归组直连主干；折叠后不连不可见的父", () => {
  const root = node("root", 0, 0, { k: "root" });
  const group = node("group", 1, 1, { p: "root", e: "membership", k: "group" });
  const member = node("member", 2, 2, { p: "group", e: "membership" });
  const direct = node("direct", 4, 1, { p: "root", e: "membership" });
  const paths = lanePaths([root, group, member, direct], RH, LW);
  assert.deepEqual(paths.map((p) => [p.a, p.z, p.cls]), [["root", "group", "e membership"], ["group", "member", "e membership"], ["root", "direct", "e membership"]]);
  assert.equal(paths[0].d, "M12,13 V33 Q12,39 18,39 H26");
  assert.equal(paths[1].d, "M26,39 V59 Q26,65 32,65 H40");
  assert.equal(paths[2].d, "M12,13 V111 Q12,117 18,117 H26");
  assert.equal(lanePaths([root, group, direct], RH, LW).length, 2);
  assert.deepEqual(lanePaths([root, member], RH, LW), []);
});
