import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
const ext = loadExtension();
const placement = {
  profile: {}, container: "fixture-environment", harness: "codex", model: "gpt-fixture",
  route: "fixture-route", partition: null, budget_key: null, effort: "high", criteria_summary: "fixture",
};

test("placement shows container, harness, model and exit; old records add no badge", () => {
  assert.equal(ext.placementBadge(undefined), "");
  const badge = ext.placementBadge(placement);
  assert.match(badge, /fixture- \/ codex \/ gpt-fixture \/ fixture-route/);
  assert.match(badge, /fixture-environment/);
  assert.match(badge, /effort=high/);
  assert.match(ext.placementBadge({ ...placement, route: null, budget_key: "account" }), /account/);
  assert.doesNotMatch(ext.placementBadge({ ...placement, model: '<img src="x">' }), /<img/);
});

test("legacy digest still renders placement when the head and last session are identical", () => {
  ext.setLaneFold({});
  const common = { state: "RUN", bucket: "busy", mtime: 100, work_item: "编排会话" };
  const html = ext.renderTable({ usage: null, wsl: null,
    sessions: [{ ...common, session_id: "dispatcher", title: "调度" },
      { ...common, session_id: "line", title: "测试线", branch_of: "dispatcher" }],
    work: { root: "/fixture", orch_chain: ["dispatcher"],
      items: [{ id: "编排会话", title: "", members: ["dispatcher", "line"], current: "dispatcher", under_orch: false, takeovers: [] }],
      orch_digest: { lines: [{ kind: "line", head: "line", last: "line", title: "测试线", work: "编排会话",
        members: ["line"], report: "", report_status: "", blocker: "", state: "running", placement }],
        counts: { lines: 1, open: 1, decide: 0 } } },
  });
  assert.match(html, /class="lane-label placement"/);
  assert.match(html, /fixture-route/);
});

test("expanded plan sessions and relay tail each show their own placement", () => {
  ext.setLaneFold({});
  const ids = ["first", "relay", "parallel"];
  const placements = Object.fromEntries(ids.map((sid) => [sid, { ...placement, model: `model-${sid}`, route: `exit-${sid}` }]));
  const common = { state: "RUN", bucket: "busy", pid: 1, mtime: 100, work_item: "plan 777" };
  const html = ext.renderTable({ usage: null, wsl: null,
    sessions: [{ ...common, session_id: "dispatcher", title: "调度", work_item: "编排会话" },
      ...ids.map((sid, i) => ({ ...common, session_id: sid, title: sid, first_user_ts: 100 + i,
        branch_of: sid === "relay" ? "" : "dispatcher", chain_parent: sid === "relay" ? "first" : "dispatcher" }))],
    work: { root: "/fixture", orch_chain: ["dispatcher"], items: [
      { id: "编排会话", title: "", members: ["dispatcher"], current: "dispatcher", under_orch: false, takeovers: [] },
      { id: "plan 777", title: "fixture", members: ids, current: "relay", under_orch: true, takeovers: [] }],
      orch_digest: { placements, lines: [{ kind: "plan", head: "first", last: "relay", title: "fixture", work: "plan 777",
        members: ids, report: "", report_status: "", blocker: "", state: "running", placement: placements.relay }],
        counts: { lines: 1, open: 1, decide: 0 } } },
  });
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [];
  for (const sid of ids) {
    const row = rows.find((r: string) => r.includes(`data-sid="${sid}"`));
    assert.ok(row, `session ${sid} is visible`);
    const badge = /<span class="lane-label placement"[^>]*>[\s\S]*?<\/span>/.exec(row!)?.[0] || "";
    assert.match(badge, new RegExp(`model-${sid} / exit-${sid}`));
    for (const other of ids.filter((s) => s !== sid)) assert.ok(!badge.includes(`model-${other}`));
  }
});

test("legacy digest with only the head placement never labels a different relay tail", () => {
  ext.setLaneFold({});
  const common = { state: "RUN", bucket: "busy", pid: 1, mtime: 100, work_item: "编排会话" };
  const html = ext.renderTable({ usage: null, wsl: null,
    sessions: [{ ...common, session_id: "dispatcher", title: "调度" },
      { ...common, session_id: "first", title: "首棒", branch_of: "dispatcher", first_user_ts: 100 },
      { ...common, session_id: "relay", title: "末棒", chain_parent: "first", first_user_ts: 101 }],
    work: { root: "/fixture", orch_chain: ["dispatcher"],
      items: [{ id: "编排会话", title: "", members: ["dispatcher", "first", "relay"], current: "dispatcher", under_orch: false, takeovers: [] }],
      // session_board falls back to the head's placement when the tail has none.
      orch_digest: { lines: [{ kind: "line", head: "first", last: "relay", title: "测试线", work: "编排会话",
        members: ["first", "relay"], report: "", report_status: "", blocker: "", state: "running", placement }],
        counts: { lines: 1, open: 1, decide: 0 } } },
  });
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || [];
  const tail = rows.find((r: string) => r.includes('data-sid="relay"'));
  assert.ok(tail, "relay tail is visible");
  assert.doesNotMatch(tail!, /class="lane-label placement"/);
});

test("an explicit empty placement map does not fall back to legacy line placement", () => {
  ext.setLaneFold({});
  const common = { state: "RUN", bucket: "busy", mtime: 100, work_item: "编排会话" };
  const html = ext.renderTable({ usage: null, wsl: null,
    sessions: [{ ...common, session_id: "dispatcher", title: "调度" },
      { ...common, session_id: "line", title: "测试线", branch_of: "dispatcher" }],
    work: { root: "/fixture", orch_chain: ["dispatcher"],
      items: [{ id: "编排会话", title: "", members: ["dispatcher", "line"], current: "dispatcher", under_orch: false, takeovers: [] }],
      orch_digest: { placements: {}, lines: [{ kind: "line", head: "line", last: "line", title: "测试线", work: "编排会话",
        members: ["line"], report: "", report_status: "", blocker: "", state: "running", placement }],
        counts: { lines: 1, open: 1, decide: 0 } } },
  });
  assert.doesNotMatch(html, /class="lane-label placement"/);
});
