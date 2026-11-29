// 搜你说过的话：后端给靠内容命中的行回填 said_hit {ts, text}，前端只排版。
//
// 守五件事：① 带 said_hit 的行标题格多一行灰字「你说过（时刻）：…」，行上挂 said-hit（样式表靠它折行）；
// ② 没有 said_hit 的行、远端行不画；③ 原话经 esc() 转义（那是你敲的任意字）；④ 搜索帧索引没建完时结果数后面
// 跟一句「还在建索引」，建好了、旧后端不给 meta.said 都不提；⑤ 起不起后台建索引：本窗口第一帧起一次，
// 之后只在搜索帧、索引没建完时再起。另核文案中英两张表都有。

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
ctl.config["weekTz"] = "Asia/Shanghai";
const ext = loadExtension();
const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");
const C = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
            total: false, ctx: false, cost: false, ago: false, ncols: 2 };
const TS = Date.UTC(2026, 9, 30, 7, 38) / 1000;     // 北京时间 10-30 15:38

function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid-said", title: "鸡排哥官网产品页改版", state: "TAKEOVER", bucket: "ready",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main", live: false,
    mtime: Date.now() / 1000, group: "", virtual_group: "",
    said_hit: { ts: TS, text: "…让编排会话替我接手的主义实在是太棒了…" }, ...over,
  };
}

test("你说过：带 said_hit 的行多一行灰字，时刻按 weekTz，悬停写打开会话不跳到这条", () => {
  const html = ext.renderRow(sess(), C);
  assert.match(html, /<tr class="s-row s-TAKEOVER said-hit/);
  const m = html.match(/<span class="said" title="([^"]*)">([^<]*)<\/span>/);
  assert.ok(m, "标题格里没有 .said");
  assert.equal(m![2], "你说过（10/30 15:38）：…让编排会话替我接手的主义实在是太棒了…", "时刻排在原话前面：窄面板截掉的是原话的尾巴，不是时刻");
  assert.match(m![1], /不会跳到这条消息/);
  const cell = html.indexOf('<td class="title"'), at = html.indexOf('class="said"');
  assert.ok(cell > 0 && cell < at && at < html.indexOf("</td>", cell), ".said 要在标题格里");
});

test("你说过：没有 said_hit、远端行不画；原话转义", () => {
  for (const s of [sess({ said_hit: null }), sess({ said_hit: undefined }), sess({ __remote: true })]) {
    const html = ext.renderRow(s, C);
    assert.doesNotMatch(html, /class="said"/);
    assert.doesNotMatch(html, /said-hit/);
  }
  const html = ext.renderRow(sess({ said_hit: { ts: TS, text: '<b>"x"</b>' } }), C);
  assert.match(html, /）：&lt;b&gt;&quot;x&quot;&lt;\/b&gt;/);
  assert.equal(ext.saidLineHtml({ ts: 0, text: "x" }).includes("你说过（?）"), true, "时刻缺了写问号，不写1970");
});

test("建索引提示：搜索帧里索引没建完才提，建好了、旧后端没有 meta.said 不提", () => {
  ext.setSearchQuery("接手");
  try {
    assert.match(ext.renderSearchMeta(3, { complete: false, files: 120 }), /class="said-building"[^>]*>你说过的话还在建索引</);
    assert.doesNotMatch(ext.renderSearchMeta(3, { complete: true, files: 566 }), /said-building/);
    assert.doesNotMatch(ext.renderSearchMeta(3, undefined), /said-building/);
    assert.doesNotMatch(ext.renderSearchMeta(3, null), /said-building/);
  } finally {
    ext.setSearchQuery(null);
  }
  assert.equal(ext.renderSearchMeta(3, { complete: false, files: 1 }), "", "不在搜索时整块不画");
});

test("后台建索引：本窗口第一帧起一次，之后只在搜索帧、索引没建完时再起", () => {
  const plain = { sessions: [], usage: null, wsl: null, meta: { said: null } };
  assert.equal(ext.saidBuildWanted(plain, false), true, "第一帧");
  assert.equal(ext.saidBuildWanted(plain, true), false);
  assert.equal(ext.saidBuildWanted({ ...plain, __query: "x", meta: { said: { complete: false, files: 3 } } }, true), true);
  assert.equal(ext.saidBuildWanted({ ...plain, __query: "x", meta: { said: { complete: true, files: 3 } } }, true), false);
  assert.equal(ext.saidBuildWanted({ ...plain, __query: "x", meta: undefined }, true), false, "旧后端不给 meta.said");
  assert.equal(ext.saidBuildWanted({ ...plain, meta: { said: { complete: false, files: 3 } } }, true), false,
    "不是搜索帧不看（普通帧里 meta.said 本来就是 null，防后端哪天改了也照起）");
});

test("文案：said.* 与 search.building* 中英两张表都有，占位文字提到你说过的话", () => {
  for (const k of ["said.line", "said.tip", "search.building", "search.buildingTip", "search.placeholder"]) {
    const n = SRC.split(`"${k}":`).length - 1;
    assert.equal(n, 2, `${k} 应在中英两张表里各出现一次，实际 ${n} 次`);
  }
  assert.match(SRC, /"search\.placeholder": "搜全部历史（项目 \/ 标题 \/ 你说过的话）…"/);
  assert.match(SRC, /"search\.placeholder": "search all history \(project \/ title \/ what you said\)…"/);
});
