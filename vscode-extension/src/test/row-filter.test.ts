// 搜索框「边敲边筛」的判定（rowFilter.ts）与它注入 webview 的方式。
//
// 判定是纯函数，这里按普通模块测。另外两条守的是注入：extension.ts 用
// filterMarks.toString() 把它原样塞进 webview 脚本，所以它一旦引用了文件外的名字，
// 或者编译产物里冒出 TS 辅助函数，webview 里就是一个 ReferenceError，整块筛选静默失效。
import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

import { filterMarks, rowTextHit, FilterRow } from "../rowFilter";
import { findExtensionRoot } from "./_fixture";

const head = (): FilterRow => ({ kind: "head", title: "", proj: "" });
const row = (title: string, proj = "-w-repo"): FilterRow => ({ kind: "row", title, proj });
const agent = (): FilterRow => ({ kind: "agent", title: "", proj: "" });
const other = (): FilterRow => ({ kind: "other", title: "", proj: "" });

test("查询为空：一行都不动", () => {
  const r = filterMarks([head(), row("鸡排哥"), agent(), other()], "  ");
  assert.deepEqual(r, { marks: ["", "", "", ""], hits: 0 });
});

test("标题或项目目录含查询（不分大小写）即命中，其余藏起", () => {
  const r = filterMarks([row("Cutlet 修正"), row("别的", "-workspaces-cutlet"), row("无关")], "CUTLET");
  assert.deepEqual(r.marks, ["hit", "hit", "miss"]);
  assert.equal(r.hits, 2);
});

test("会话ID按前缀命中（不分大小写），ID中间的子串不算", () => {
  const sid = (title: string, id: string): FilterRow => ({ kind: "row", title, proj: "-w-repo", sid: id });
  const rows = [sid("Alex的chat DM", "479422f4-20ed-4b9e-8295-460a0c953c26"), sid("别的", "aa479422-0000-0000-0000-000000000000"), row("没有sid")];
  assert.deepEqual(filterMarks(rows, "479422F4").marks, ["hit", "miss", "miss"]);
  assert.deepEqual(filterMarks(rows, "20ed").marks, ["miss", "miss", "miss"]);
});

test("组里一行都没命中，组头也藏；有命中的组头不动", () => {
  const r = filterMarks([head(), row("a"), head(), row("鸡排哥"), row("b")], "鸡排");
  assert.deepEqual(r.marks, ["miss", "miss", "", "hit", "miss"]);
});

test("agent 行跟它上面那一行走", () => {
  const r = filterMarks([row("鸡排哥"), agent(), agent(), row("x"), agent()], "鸡排");
  assert.deepEqual(r.marks, ["hit", "hit", "hit", "miss", "miss"]);
});

test("没有组头的平铺看板照样筛；空段占位行筛选时藏起", () => {
  const r = filterMarks([row("a"), row("鸡排哥"), other()], "鸡排");
  assert.deepEqual(r.marks, ["miss", "hit", "miss"]);
});

test("注入：两个函数的 toString 拼在一起，在空作用域里能跑（不引用文件外的名字）", () => {
  // extension.ts 按这个顺序注入：filterMarks 调 rowTextHit
  const src = [rowTextHit, filterMarks].map((f) => f.toString()).join("\n");
  assert.ok(!src.includes("`"), "函数体里有反引号 —— 它会被拼进 extension.ts 的模板字符串上下文");
  const ctx: Record<string, unknown> = {};
  vm.runInNewContext(src + "\nthis.filterMarks = filterMarks;", ctx);
  // 结果来自另一个 realm，数组原型不同，deepStrictEqual 会判不等 —— 过一道 JSON 再比
  const fm = ctx.filterMarks as typeof filterMarks;
  assert.deepEqual(JSON.parse(JSON.stringify(fm([{ kind: "row", title: "鸡排哥", proj: "" }], "鸡排"))), { marks: ["hit"], hits: 1 });
});

test("注入：extension.ts 真的把它塞进了 webview 脚本，applyView 末尾与打字时调 applyFilter", () => {
  const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
  for (const f of ["rowTextHit", "filterMarks"]) {
    assert.ok(SRC.includes("${" + f + ".toString()}"), `webview 脚本里没注入 ${f}`);
  }
  // 会让行失去筛选 class 的路：新帧、▸N 回包重插 agent 行、点组头 / 链头 / ▸N —— 它们都走
  // applyView；另一条是打字（input 事件）。少任何一处，被筛掉的行都会在那条路上冒出来。
  assert.match(SRC, /function applyView\(\) \{\n\s+applyExpanded\(\);\n\s+applyCollapse\(\);\n\s+applyFilter\(\);/,
    "applyView 要在插行、收起之后重放筛选");
  assert.match(SRC, /search\.addEventListener\("input", applyFilter\)/);
  assert.match(SRC, /#board tr\.f-miss \{ display: none !important; \}/);
});
