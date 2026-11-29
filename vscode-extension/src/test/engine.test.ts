import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

const home = makeHome();
const ctl = installVscodeStub();
ctl.config.columns = ["cost"];
ctl.config.locale = "zh";
const ext = loadExtension();
const C = { cost: true, ncols: 3 };
const row = (engine?: string, cost_usd?: number | null, sid = engine || "legacy") => ({
  session_id: sid, title: "合成会话", engine, cost_usd, state: "RUN", bucket: "busy", mtime: 100,
  cwd: "/w/demo", project_dir: "", git_branch: "", engine_run_dir: '/runs/line-1/<&"',
});

for (const engine of [undefined, "claude-code", "codex", "dsh"]) {
  for (const cost of [undefined, 0, 1.25]) {
    test(`${engine || "旧JSON"}行：金额${cost}不改变引擎签与状态`, () => {
      const s = row(engine, cost);
      for (const [state, bucket] of [["RUN", "busy"], ["AWAIT_PERM", "ready"], ["DONE", "done"], ["TAKEOVER", "ready"]]) {
        ext.setUnreadLookup((sid: string) => state === "TAKEOVER" && sid === s.session_id);
        const html = ext.renderRow({ ...s, state, bucket, awaiting_user: state === "AWAIT_PERM" }, C);
        assert.equal(html.includes("dot unread"), state === "TAKEOVER");
        ext.setUnreadLookup(() => false);
        assert.equal(html.includes('class="engine-tag"'), engine === "codex" || engine === "dsh");
        assert.match(html, new RegExp(`s-${state}`));
        assert.ok(html.includes(cost === undefined ? "—" : `$${cost.toFixed(2)}`));
        if (engine === "codex") {
          assert.match(html, /Codex线：没有transcript，点开看回报/);
          assert.match(html, /\/runs\/line-1\/&lt;&amp;&quot;/);
          assert.match(html, /累计成本/);
        }
      }
    });
  }
}

test("混合段按引擎去重计数，0有金额、缺金额不写0", () => {
  const cc = row("claude-code", 3.2), cx = row("codex");
  const html = ext.engineSummary([cc, cx, cc]);
  assert.match(html, />Claude Code 1条 \$3.20 · Codex 1条<\/span>/);
  assert.match(html, /Codex金额为流水线结果中的Claude调用累计成本/);
  assert.match(ext.engineSummary([cc, row("codex", 0)]), /Codex 1条 \$0.00/);
  assert.equal(ext.engineSummary([cc, row("claude-code", 2, "cc2")]), "");
  assert.equal(ext.engineSummary([cx]), "");
});

test("远端只留已登记引擎，拒收目录与金额；旧JSON不强加新字段", () => {
  const r = ext.scrub(row("codex", 1));
  assert.equal(r.engine, "codex");
  assert.equal(r.engine_run_dir, undefined);
  assert.equal(r.cost_usd, undefined);
  const html = ext.renderRow(r, C);
  assert.match(html, /远端行只显示状态/);
  assert.ok(!html.includes("data-link="));
  assert.equal(ext.scrub(row("future")).engine, undefined);
  assert.equal(ext.scrub(row()).engine, undefined);
});

test("英文引擎说明与计数可渲染", () => {
  ctl.config.locale = "en";
  try {
    assert.match(ext.engineSummary([row("claude-code"), row("codex")]), /Claude Code 1 session · Codex 1 session/);
    assert.match(ext.renderRow(row("codex"), C), /no transcript; open its report/);
    assert.match(ext.renderRow(row("dsh"), C), /this VS Code adapter has no native UI route/);
  } finally { ctl.config.locale = "zh"; }
});


test("Codex整行打开现有回报，缺文件只提示，不唤起Claude扩展", async () => {
  const sid = "a1000000-0000-4000-8000-000000000099";
  const report = path.join(home, "report-engine.md");
  fs.writeFileSync(report, "合成回报");
  ext.setLastBoard({ sessions: [{ ...row("codex", 1, sid), report_path: report }] });
  const link = `vscode://Anthropic.claude-code/open?session=${sid}`;
  await ext.handleMessage({ link });
  assert.equal(ctl.docs.at(-1)?.path, report);
  assert.equal(ctl.opened.length, 0);
  ext.setLastBoard({ sessions: [{ ...row("codex", 1, sid), report_path: "" }] });
  await ext.handleMessage({ link });
  assert.ok(ctl.warnings.length > 0);
  assert.equal(ctl.opened.length, 0);
});

test("原生Codex总台没有回报也能打开原聊天，有回报仍优先打开聊天", async () => {
  const sid = "a1000000-0000-4000-8000-000000000098";
  for (const report_path of ["", path.join(home, "report-engine.md")]) {
    ctl.reset();
    ext.setLastBoard({ sessions: [{ ...row("codex", undefined, sid), engine_run_dir: "", report_path }] });
    await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${sid}` });
    const opened = ctl.commands.find((c) => c.cmd === "vscode.openWith");
    assert.ok(opened, "应打开Codex聊天编辑器");
    assert.equal(String(opened.args[0]), `openai-codex://route/local/${sid}`);
    assert.equal(opened.args[1], "chatgpt.conversationEditor");
    assert.deepEqual(opened.args[2], { viewColumn: -1, preview: false });
    assert.equal(ctl.docs.length, 0);
    assert.equal(ctl.warnings.length, 0);
    assert.equal(ctl.opened.length, 0);
  }
});

test("原生Codex引擎提示说明打开聊天，不误称没有transcript", () => {
  assert.match(ext.renderRow({ ...row("codex"), engine_run_dir: "" }, C), /点击打开原聊天/);
});

// 0.53.0：行上已有Codex签的，标题里的「Codex · 」前缀是重复，显示时去掉；悬停与 data-title 仍是原名（改名、搜索读原名）
test("Codex行标题去掉与引擎签重复的「Codex · 」前缀，其余引擎与不带前缀的标题原样", () => {
  const shown = (engine: string | undefined, title: string) => {
    const html = ext.renderRow({ ...row(engine), title }, C);
    return { html, txt: /class="title-txt">([^<]*)</.exec(html)?.[1] };
  };
  for (const [title, want] of [["Codex · 修复构建", "修复构建"], ["Codex: 修复构建", "修复构建"], ["Codex：修复构建", "修复构建"], ["修复构建", "修复构建"], ["Codex 的用法", "Codex 的用法"]]) {
    const r = shown("codex", title);
    assert.equal(r.txt, want, title);
    assert.ok(r.html.includes('class="engine-tag"'), "引擎签仍在");
  }
  assert.ok(shown("codex", "Codex · 修复构建").html.includes("Codex · 修复构建"), "悬停与 data-title 仍是原名");
  assert.equal(shown("claude-code", "Codex · 修复构建").txt, "Codex · 修复构建", "只有Codex引擎的行去前缀");
  assert.equal(shown(undefined, "Codex · 修复构建").txt, "Codex · 修复构建");
});
