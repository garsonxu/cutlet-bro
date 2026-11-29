import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import * as crypto from "node:crypto";
import type { UIAuthority } from "../sessionActions";
import { rawSlug, processPending, writePending } from "../homeScope";
import { ActionBridge, SessionActions, candidateCapabilities, pythonActionBridge } from "../sessionActions";
import type { Capability, Command, ExecutionProfile, SessionRef, UICommand, UIReceipt } from "../generated/cutletContract";
import { makeHome, loadExtension } from "./_fixture";
import { installVscodeStub } from "./_stub";

makeHome();
const vs = installVscodeStub();
const ext = loadExtension();
// Use canonical scripts, not an ignored package copy, in component integration.
const canonical = pythonActionBridge(path.resolve(__dirname, "../../..", "scripts/window_actions.py"));
function context() {
  const now = Date.now() / 1000, evidence = { ref: "fixture:host", adapter_version: "1", observed_at: now };
  const known = (value: unknown) => ({ value, status: "known" as const, reason: "", observed_at: now,
    freshness: "fresh" as const, age_seconds: 0, evidence_refs: [evidence.ref], reconcile_ref: null });
  const profile: ExecutionProfile = { schema_version: 1, runtime: "fixture-runtime", location: "fixture-env",
    unix_identity: known("fixture-user"), file_access: known(["fixture-root"]),
    credential_mode: known("fixture-credential-mode"), isolation: known("fixture-isolation"), evidence: [evidence] };
  const target: SessionRef = { harness: "fourth", id: "native-fixture", env: profile.location, source: evidence };
  const source: Command["source"] = { kind: "human", ref: "fixture:click", evidence: [evidence] };
  const cap: Capability = { harness: target.harness, operation: "open_existing", runtime: profile.runtime,
    scope: profile.location, status: "supported", reason: "", conditions: [], evidence: [evidence],
    adapter: "fixture-adapter", adapter_version: "1", package_version: "fixture-package", verified_at: now, read_only: true };
  return { target, profile, source, cap };
}

test("fourth adapter invokes one binding through the real Python Registry/Command/Profile ports", async () => {
  const ctx = context(), calls: Command[] = [];
  const router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth adapter", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async (cmd) => { calls.push(cmd); return { accepted: true }; } } });
  assert.deepEqual(router.list(), [{ harness: "fourth", label: "Fourth adapter" }]);
  assert.equal((await router.describe("open_existing", ctx.target, ctx.profile, ctx.source)).enabled, true);
  assert.deepEqual(await router.invoke("open_existing", ctx.target, ctx.profile, ctx.source), { accepted: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].target, ctx.target);
  assert.deepEqual(calls[0].source, ctx.source);
  assert.deepEqual(ctx.profile.isolation.value, "fixture-isolation");
});

for (const status of ["unknown", "unsupported"] as const) {
  test(`${status} never reaches a native binding, and keeps its distinct reason`, async () => {
    const ctx = context(); let calls = 0;
    const router = new SessionActions(canonical);
    router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [{ ...ctx.cap, status, reason: `fixture:${status}` }],
      bindings: { open_existing: async () => { calls++; } } });
    const available = await router.describe("open_existing", ctx.target, ctx.profile, ctx.source);
    assert.equal(available.enabled, false); assert.equal(available.capability.status, status);
    assert.equal(available.reason, `fixture:${status}`);
    await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, ctx.source), new RegExp(`fixture:${status}`));
    assert.equal(calls, 0);
  });
}

test("source, credential/isolation and environment failures do not change harness or execute", async () => {
  const ctx = context(); let calls = 0;
  const router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  for (const kind of ["agent", "system"] as const) {
    await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, { ...ctx.source, kind }), /authorization/);
  }
  ctx.profile.isolation.status = "unknown";
  await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, ctx.source), /isolation/);
  assert.equal(calls, 0);
});

test("manifest/methods do not grant supported capabilities to any harness", () => {
  const { profile } = context();
  for (const harness of ["claude-code", "codex", "dsh", "fourth"]) {
    const caps = candidateCapabilities(harness, profile, "installed-version", new Set(["archive"]));
    assert.equal(caps.find((c) => c.operation === "archive")?.status, "unsupported");
    assert.ok(caps.filter((c) => c.operation !== "archive").every((c) => c.status === "unknown"));
  }
});

test("creation preserves unsupported versus unknown without fabricating a SessionRef", async () => {
  const ctx = context(), router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [
    { ...ctx.cap, operation: "create_interactive", read_only: false, status: "unknown", reason: "fixture:unverified-native-ui" },
  ], bindings: { create_interactive: async () => assert.fail("unverified creation") } });
  assert.deepEqual(await router.unbound("create_interactive", "fourth", ctx.profile),
    { status: "unknown", reason: "fixture:unverified-native-ui" });
  assert.equal((await router.unbound("create_interactive", "not-installed", ctx.profile)).status, "unsupported");
});

test("same target double submission is blocked while a binding is in progress", async () => {
  const ctx = context(); let finish!: () => void, entered!: () => void;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  const router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { entered(); await wait; } } });
  const first = router.invoke("open_existing", ctx.target, ctx.profile, ctx.source);
  await arrived;
  await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, ctx.source), /in progress/);
  finish(); await first;
});

test("explicit native actions do not bypass an unavailable capability", async () => {
  vs.reset();
  ext.setLastBoard({ sessions: [{ session_id: "native-test", engine: "codex", engine_run_dir: "", title: "Fixture" }] });
  ext.setSessionActions(new SessionActions(canonical));
  for (const msg of [{ action: "openExisting", sessionId: "native-test" },
    { action: "stop", sessionId: "native-test" }, { action: "archive", sessionId: "native-test" }]) {
    await ext.handleMessage(msg);
  }
  assert.deepEqual(vs.commands, []); assert.deepEqual(vs.opened, []);
  assert.equal(vs.warnings.length, 3);
});

test("qualified fourth-adapter row traverses handleMessage, Python validation and a host binding", async () => {
  const ctx = context(), calls: Command[] = [];
  vs.reset();
  const router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [
    ctx.cap,
  ], bindings: { open_existing: async (cmd) => { calls.push(cmd); } } });
  ext.setSessionActions(router);
  ext.setSessionActionContext("fourth", async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ env_lifetime: { env_id: "fixture-env" }, sessions: [{
    session_id: ctx.target.id, engine: "fourth", session_ref: ctx.target, engine_run_dir: "", title: "Fixture",
  }] });
  await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id, profile: { isolation: "forged" }, target: { id: "forged" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target.id, ctx.target.id);
  assert.equal(calls[0].source.kind, "human");
  assert.equal(calls[0].task_ref, null);
  assert.deepEqual(vs.commands, []);
});

test("adapter replacement while prepare is pending never runs the replacement binding", async () => {
  const ctx = context(); let release!: () => void, entered!: () => void;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const delayed: ActionBridge = async (request) => {
    if (request.mode === "prepare") { entered(); await wait; }
    return canonical(request);
  };
  const router = new SessionActions(delayed); let calls = 0;
  const first = router.register({ harness: "fourth", label: "A", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  const action = router.invoke("open_existing", ctx.target, ctx.profile, ctx.source);
  await arrived;
  first.dispose();
  router.register({ harness: "fourth", label: "B", capabilities: async () => [{ ...ctx.cap, status: "unsupported", reason: "fixture:B-rejects" }],
    bindings: { open_existing: async () => { calls++; } } });
  release();
  await assert.rejects(action, /adapter registration changed/);
  assert.equal(calls, 0);
});

test("execution context is supplied by the adapter; unknown credentials cannot become host constants", async () => {
  const ctx = context(); let calls = 0;
  vs.reset();
  const router = new SessionActions(canonical);
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  ext.setSessionActions(router);
  ext.setSessionActionContext("fourth", async () => ({
    profile: { ...ctx.profile, credential_mode: { ...ctx.profile.credential_mode, status: "unknown", value: null, reason: "fixture:credentials-unobserved" } },
    resolveTarget: async () => ctx.target,
  }));
  ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
  await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id });
  assert.equal(calls, 0);
  assert.match(vs.warnings.at(-1)?.message || "", /credential_mode/);
});

test("a replacement adapter cannot inherit a disposed registration's context", async () => {
  const ctx = context(); let calls = 0;
  vs.reset();
  ext.setSessionActions(new SessionActions(canonical));
  const adapter = { harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } };
  const first = ext.registerSessionActionAdapter(adapter);
  ext.setSessionActionContext("fourth", async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  first.dispose();
  const second = ext.registerSessionActionAdapter(adapter);
  ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
  try {
    await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id });
    assert.equal(calls, 0);
    assert.match(vs.warnings.at(-1)?.message || "", /environment|evidence/i);
  } finally { second.dispose(); }
});

test("an explicitly captured absent adapter is not replaced by a later registration", async () => {
  const ctx = context(), router = new SessionActions(canonical); let calls = 0;
  const captured = router.token("fourth");
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, ctx.source, captured), /registration changed/);
  assert.equal(calls, 0);
});

test("changing a context provider invalidates an already captured action token", async () => {
  const ctx = context(), router = new SessionActions(canonical); let calls = 0;
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  const captured = router.token("fourth");
  router.setContext("fourth", async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  await assert.rejects(router.invoke("open_existing", ctx.target, ctx.profile, ctx.source, captured), /registration changed/);
  assert.equal(calls, 0);
});

test("a provider resolving after its adapter is replaced is rejected", async () => {
  const ctx = context(), router = new SessionActions(canonical);
  let release!: (value: unknown) => void;
  const pending = new Promise<any>((resolve) => { release = resolve; });
  const first = router.register({ harness: "fourth", label: "A", capabilities: async () => [], bindings: {} }, () => pending);
  const resolving = router.context("fourth");
  first.dispose();
  router.register({ harness: "fourth", label: "B", capabilities: async () => [], bindings: {} });
  release({ profile: ctx.profile, resolveTarget: async () => ctx.target });
  await assert.rejects(resolving, /registration changed/);
  assert.equal(await router.context("fourth"), undefined);
});

test("a context update during prepare invalidates the pending invocation", async () => {
  const ctx = context(); let release!: () => void, entered!: () => void, calls = 0;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const router = new SessionActions(async (request) => {
    if (request.mode === "prepare") { entered(); await wait; }
    return canonical(request);
  });
  router.register({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async () => { calls++; } } });
  const action = router.invoke("open_existing", ctx.target, ctx.profile, ctx.source);
  await arrived;
  router.setContext("fourth", async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  release();
  await assert.rejects(action, /registration changed/);
  assert.equal(calls, 0);
});

test("legacy default entries remain usable without activating the new native contract", async () => {
  vs.reset();
  ext.setSessionActions(new SessionActions(canonical));
  ext.setLastBoard({ sessions: [] });
  await ext.handleMessage({ action: "newSession" });
  await ext.handleMessage({ link: "untrusted://other-host/open?session=short-key&prompt=Original%20prompt" });
  assert.deepEqual(vs.opened, ["vscode://anthropic.claude-code/open",
    "vscode://Anthropic.claude-code/open?session=short-key&prompt=Original%20prompt"]);
  assert.deepEqual(vs.commands, []);
});

test("an orphan legacy open remains a candidate for later tab binding", async () => {
  vs.reset(); vs.roots = ["/fixture/current-root"];
  const vscode = require("vscode"), sid = "a2000000-0000-4000-8000-000000000001";
  const row = { session_id: sid, title: "Orphan legacy", cwd: "/fixture/other-root", engine: "claude-code" };
  vs.tabGroups = [{ isActive: true, tabs: [{ label: row.title, isActive: true, input: new vscode.TabInputWebview("claudeVSCodePanel") }] }];
  ext.setLastBoard({ sessions: [] });
  assert.equal(ext.computeBindings([row]).has(sid), false);
  await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${sid}` });
  assert.equal(vs.opened.length, 1);
  assert.equal(ext.computeBindings([row]).has(sid), true);
});

for (const status of ["supported", "unknown", "unsupported"] as const) {
  test(`a registered fourth adapter's default row click uses its ${status} capability`, async () => {
    const ctx = context(), calls: Command[] = [];
    vs.reset();
    ext.setSessionActions(new SessionActions(canonical));
    const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [
      { ...ctx.cap, status, reason: status === "supported" ? "" : `fixture:${status}` },
    ], bindings: { open_existing: async (cmd: Command) => { calls.push(cmd); } } },
      async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
    ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
    try {
      await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${ctx.target.id}` });
      assert.equal(calls.length, status === "supported" ? 1 : 0);
      assert.deepEqual(vs.opened, []);
      if (status !== "supported") assert.match(vs.warnings.at(-1)?.message || "", new RegExp(`fixture:${status}`));
    } finally { registration.dispose(); }
  });
}

test("default clicks on unregistered or ambiguous native rows never fall back to Claude", async () => {
  vs.reset();
  ext.setSessionActions(new SessionActions(canonical));
  const id = "unknown-native-id";
  for (const rows of [[{ session_id: id, engine: "unregistered", title: "Fixture" }],
    [{ session_id: id, engine: "claude-code", title: "A" }, { session_id: id, engine: "codex", title: "B" }]]) {
    ext.setLastBoard({ sessions: rows });
    await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${id}` });
    assert.deepEqual(vs.opened, []);
    assert.deepEqual(vs.commands, []);
  }
});

/** Internal capability codes must not lead a reader-facing description. */
const STATUS_CODE = /^(legacy|unknown|unsupported|supported|reconcile):/;
const STOP_ITEM = /Stop session|停止会话/;
const builtInRows = [
  { session_id: "cc-row", engine: "claude-code", title: "CC row", project_dir: "-fixture" },
  { session_id: "codex-row", engine: "codex", title: "Codex row" },
  { session_id: "dsh-row", engine: "dsh", title: "dsh row" },
];

for (const failure of ["provider", "target"] as const) {
  test(`more menu keeps independent actions when the ${failure} fails`, async () => {
    const ctx = context();
    vs.reset();
    ext.setSessionActions(new SessionActions(canonical));
    const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
      bindings: { interrupt: async () => undefined } }, async () => {
      if (failure === "provider") throw new Error("fixture:provider-unavailable");
      return { profile: ctx.profile, resolveTarget: async () => { throw new Error("fixture:target-unavailable"); } };
    });
    ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
    try {
      await ext.handleMessage({ action: "more", sessionId: ctx.target.id });
      const items = vs.picks.at(-1) || [];
      assert.ok(items.some((item) => /rename/i.test(item.label)));
      assert.ok(items.some((item) => /copy.*ID/i.test(item.label)));
      assert.equal(items.filter((item) => /fixture:/.test(item.description || "")).length, 1);
      assert.ok(items.every((item) => !STATUS_CODE.test(item.description || "")));
      assert.deepEqual(vs.commands, []);
    } finally { registration.dispose(); }
  });
}

test("row more menu omits Stop session when the row's adapter declares no interrupt", async () => {
  vs.reset(); ext.setSessionActions(undefined);
  ext.setLastBoard({ sessions: builtInRows });
  for (const row of builtInRows) {
    await ext.handleMessage({ action: "more", sessionId: row.session_id, live: false });
    const items = vs.picks.at(-1) || [];
    assert.ok(items.length > 0, `${row.engine}: menu shown`);
    assert.ok(!items.some((item) => STOP_ITEM.test(item.label)), `${row.engine}: no permanently disabled Stop session`);
  }
});

test("row more menu omits Stop session when the adapter route declares interrupt unsupported", async () => {
  const ctx = context(); let calls = 0;
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth",
    capabilities: async () => [{ ...ctx.cap, operation: "interrupt", status: "unsupported", reason: "fixture:unsupported", read_only: false }],
    bindings: { interrupt: async () => { calls++; } } }, async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
  try {
    await ext.handleMessage({ action: "more", sessionId: ctx.target.id });
    assert.ok(!(vs.picks.at(-1) || []).some((item) => STOP_ITEM.test(item.label)));
    assert.equal(calls, 0);
  } finally { registration.dispose(); }
});

test("a row whose adapter declares interrupt shows Stop session, and a blocked selection explains why", async () => {
  const ctx = context(); let calls = 0;
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth",
    capabilities: async () => [{ ...ctx.cap, operation: "interrupt", read_only: false }],
    bindings: { interrupt: async () => { calls++; } } }, async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
  vs.pickAnswer = "Stop session";
  try {
    await ext.handleMessage({ action: "more", sessionId: ctx.target.id });
    const stop = (vs.picks.at(-1) || []).find((item) => STOP_ITEM.test(item.label));
    assert.ok(stop, "a declared operation stays visible");
    assert.ok(stop.description && !STATUS_CODE.test(stop.description));
    assert.equal(vs.warnings.length, 1, "selecting a disabled entry gives feedback instead of closing silently");
    assert.ok(vs.warnings[0].message.includes(stop.description));
    assert.equal(calls, 0);
  } finally { registration.dispose(); vs.pickAnswer = null; }
});

/** Menu-description width at a 450px window: about 29 Latin characters fit after the
 * short label (measured on the attempt7 screenshots); a CJK character counts as two. */
const menuWidth = (s: string): number => [...s].reduce((n, ch) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);

for (const engine of ["codex", "dsh"] as const) {
  test(`${engine} row delete keeps its reason visible and explains it on selection`, async () => {
    const row = builtInRows.find((r) => r.engine === engine)!;
    for (const language of ["en", "zh"]) {
      vs.reset(); vs.language = language; ext.setSessionActions(undefined);
      ext.setLastBoard({ sessions: builtInRows });
      vs.pickAnswer = "trash";
      try {
        await ext.handleMessage({ action: "more", sessionId: row.session_id, live: false });
        const del = (vs.picks.at(-1) || []).find((item) => item.label.includes("trash"))!;
        assert.ok(del.label.length <= 20, `${language}: a short label leaves room for the reason: ${del.label}`);
        assert.ok(del.description && menuWidth(del.description) <= 29, `${language}: the whole reason fits a 450px menu: ${del.description}`);
        assert.ok(!/Archive|归档|window observations|窗口观测/.test(del.description), del.description);
        if (language === "zh") assert.match(del.description, /[一-鿿]/);
        assert.equal(vs.warnings.length, 1, "selection gives feedback");
        const why = vs.warnings[0].message;
        assert.ok(why.includes(engine === "codex" ? "Codex" : "dsh"), `${language}: the notice names the harness: ${why}`);
        assert.ok(why.includes("Claude Code"), `${language}: the notice says which sessions can be deleted: ${why}`);
        if (language === "zh") assert.ok(!/[:;,] /.test(why), `zh notice uses full-width punctuation: ${why}`);
      } finally { vs.language = "en"; vs.pickAnswer = null; }
    }
  });
}

for (const blocked of ["live", "no-row"] as const) {
  test(`blocked delete (${blocked}) shows a short reason and a next step on selection`, async () => {
    for (const language of ["en", "zh"]) {
      vs.reset(); vs.language = language; ext.setSessionActions(undefined);
      ext.setLastBoard({ sessions: builtInRows });
      vs.pickAnswer = "trash";
      try {
        await ext.handleMessage({ action: "more", sessionId: blocked === "live" ? "cc-row" : "missing-row", live: blocked === "live" });
        const del = (vs.picks.at(-1) || []).find((item) => item.label.includes("trash"))!;
        assert.ok(del.label.length <= 20, `${language}: ${del.label}`);
        assert.ok(del.description && menuWidth(del.description) <= 29, `${language}: ${del.description}`);
        assert.equal(vs.warnings.length, 1, "selection gives feedback");
        const why = vs.warnings[0].message;
        const next = blocked === "live" ? /tab or terminal|标签页或终端/ : /Refresh|刷新/;
        assert.match(why, next, `${language}: the notice gives a next step: ${why}`);
        assert.ok(!/—|can't/.test(why), `${language}: a complete sentence: ${why}`);
      } finally { vs.language = "en"; vs.pickAnswer = null; }
    }
  });
}

test("New Session descriptions use readable localized text instead of capability codes", async () => {
  const f = creationFixture();
  for (const language of ["en", "zh"]) {
    vs.reset(); vs.language = language; ext.setSessionActions(undefined);
    const registration = ext.registerSessionActionAdapter(f.adapter, f.provider);
    try {
      await ext.handleMessage({ action: "newSession" });
      const items = vs.picks.at(-1) || [];
      assert.deepEqual(items.map((item) => item.label).sort(), ["Claude Code", "Codex", "Fourth", "dsh"]);
      for (const item of items) {
        assert.ok(item.description, `${language} ${item.label}: has a description`);
        assert.ok(!STATUS_CODE.test(item.description!), `${language} ${item.label}: ${item.description}`);
        if (language === "zh") assert.match(item.description!, /[一-鿿]/, `${item.label}: ${item.description}`);
      }
      const dsh = items.find((item) => item.label === "dsh")!.description!;
      if (language === "en") assert.match(dsh, /^Creating dsh sessions is not supported/, dsh);
    } finally { registration.dispose(); vs.language = "en"; }
  }
});

test("an adapter-supplied unsupported reason follows a localized lead without ASCII punctuation in zh", async () => {
  const f = creationFixture(), capabilities = f.adapter.capabilities;
  f.adapter.capabilities = async () => (await capabilities()).map((cap) => ({ ...cap, status: "unsupported", reason: "fixture:revoked" }));
  vs.reset(); vs.language = "zh"; ext.setSessionActions(undefined);
  const registration = ext.registerSessionActionAdapter(f.adapter, f.provider);
  try {
    await ext.handleMessage({ action: "newSession" });
    const fourth = (vs.picks.at(-1) || []).find((item) => item.label === "Fourth")!;
    assert.ok(fourth.description?.includes("fixture:revoked"), fourth.description);
    assert.ok(fourth.description!.startsWith("此版本的看板不能新建Fourth会话："), fourth.description);
  } finally { registration.dispose(); vs.language = "en"; }
});

test("claimed open requires a new target-window choice and retains the original prompt", async () => {
  const ctx = context(), calls: Command[] = [];
  vs.reset();
  ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async (cmd: Command) => { calls.push(cmd); } } },
    async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ sessions: [{ session_id: ctx.target.id, engine: "fourth", title: "Fixture" }] });
  const root = path.resolve("fixture-root"), prompt = "Original prompt\n保留原文 & =";
  const pending = { sid: ctx.target.id, prompt, folder: root, project_dir: rawSlug(root), at: Date.now(), from: "other-window" };
  const vscode = require("vscode"), previous = vscode.window.showWarningMessage;
  try {
    await ext.openNativeClaimed(pending, root, root);
    assert.equal(calls.length, 0, "a pending file alone does not authorize opening");
    let confirmed = false;
    vscode.window.showWarningMessage = async (message: string, _options: unknown, choice: string) => {
      assert.ok(message.includes(prompt));
      assert.ok(message.includes(ctx.target.id));
      confirmed = true;
      return choice;
    };
    await ext.openNativeClaimed(pending, root, root);
    assert.equal(confirmed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source.kind, "human");
    assert.deepEqual(calls[0].target, ctx.target);
    assert.equal(calls[0].payload.prompt, prompt);
  } finally { vscode.window.showWarningMessage = previous; registration.dispose(); }
});


test("legacy ID-only click rejects a local and remote collision before adapter lookup", async () => {
  const ctx = context(), calls: Command[] = [];
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async (cmd: Command) => { calls.push(cmd); } } },
    async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ sessions: [
    { session_id: ctx.target.id, engine: "fourth", title: "Local", session_ref: ctx.target },
    { session_id: ctx.target.id, engine: "fourth", title: "Remote", __remote: true,
      session_ref: { ...ctx.target, env: "other-env" } },
  ] });
  try {
    await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${ctx.target.id}` });
    assert.equal(calls.length, 0);
    assert.deepEqual(vs.commands, []); assert.deepEqual(vs.opened, []);
  } finally { registration.dispose(); }
});

test("a full reference selects its exact local row among cross-environment and cross-harness IDs", async () => {
  const ctx = context(), calls: Command[] = [];
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async (cmd: Command) => { calls.push(cmd); } } },
    async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  ext.setLastBoard({ sessions: [
    { session_id: ctx.target.id, engine: "fourth", title: "Local", session_ref: ctx.target },
    { session_id: ctx.target.id, engine: "codex", title: "Other harness", session_ref: { ...ctx.target, harness: "codex" } },
    { session_id: ctx.target.id, engine: "fourth", title: "Remote", __remote: true,
      session_ref: { ...ctx.target, env: "other-env" } },
  ] });
  try {
    await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id, targetRef: ctx.target });
    assert.equal(calls.length, 1); assert.deepEqual(calls[0].target, ctx.target);
    await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id, targetRef: { ...ctx.target, env: "other-env" } });
    await ext.handleMessage({ action: "openExisting", sessionId: ctx.target.id, targetRef: { id: ctx.target.id } });
    assert.equal(calls.length, 1, "remote or malformed full refs cannot downgrade to ID lookup");
  } finally { registration.dispose(); }
});


/** Durable original application journal fixture, outside SessionActions state.
 * It writes intent before calling native code and retains unknowns on disk.
 */
function creationFixture() {
  const ctx = context(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-ui-journal-"));
  const file = path.join(dir, "operations.json"), seen: UICommand[] = [];
  const read = (): Array<{ scope: string; command: UICommand; receipt?: UIReceipt }> => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  const save = (records: unknown) => fs.writeFileSync(file, JSON.stringify(records));
  const authority: UIAuthority & { eligibilityRevision?(): string } = {
    journal_ref: file,
    eligibilityRevision: () => "fixture-stable-eligibility",
    authorize: async (cmd) => cmd.source.kind === "human" && cmd.authorization_ref === ctx.source.ref,
    recover: async (scope) => read().find((r) => r.scope === scope && (!r.receipt || r.receipt.status === "unknown"))?.command,
    perform: async (scope, cmd, send) => {
      // Synchronous durable claim before the first await provides fixture atomicity.
      const records = read();
      const existing = records.find((r) => r.scope === scope && (!r.receipt || r.receipt.status === "unknown"));
      if (existing) return { command_id: existing.command.id, status: "unknown", target: null, evidence: [], reason: "fixture:pending" };
      const entry = { scope, command: cmd, receipt: undefined as UIReceipt | undefined };
      records.push(entry); save(records);
      entry.receipt = await send(); save(records); return entry.receipt;
    },
    reconcile: async (cmd) => read().find((r) => r.command.id === cmd.id)?.receipt
      || { command_id: cmd.id, status: "unknown", target: null, evidence: [], reason: "fixture:awaiting-native-history" },
  };
  const window = { window_id: "persistent-fixture-window", workspace: "/fixture/root", evidence: [ctx.target.source] };
  const provider = async () => ({ profile: ctx.profile, window,
    resolveCreateTarget: async () => ({ harness: "fourth", env: ctx.profile.location, workspace: window.workspace,
      window_id: window.window_id, source: ctx.target.source }), resolveTarget: async () => ctx.target });
  const adapter = { harness: "fourth", label: "Fourth", bindings: {},
    capabilities: async () => [{ ...ctx.cap, operation: "create_interactive", read_only: false }],
    ui: { authority, create: async (cmd: UICommand): Promise<UIReceipt> => { seen.push(cmd); return {
      command_id: cmd.id, status: "confirmed", target: { ...ctx.target, id: "new-native-id" }, evidence: [ctx.target.source], reason: "" }; } } };
  return { ctx, authority, adapter, provider, seen, read, save, window };
}

test("ordinary creation reaches a fourth native binding without a fabricated task or SessionRef", async () => {
  const f = creationFixture(), router = new SessionActions(canonical);
  router.register(f.adapter, f.provider);
  const receipt = await router.create("fourth", f.ctx.source);
  assert.equal(receipt.status, "confirmed"); assert.equal(receipt.target?.id, "new-native-id");
  assert.equal(f.seen.length, 1); assert.equal("id" in f.seen[0].target, false);
  assert.equal("task_ref" in f.seen[0], false); assert.deepEqual(f.seen[0].source, f.ctx.source);
  assert.equal(f.read()[0].receipt?.status, "confirmed");
});

test("unknown creation survives both another click and a new router without a second native send", async () => {
  const f = creationFixture(); let sends = 0;
  f.adapter.ui.create = async () => { sends++; throw new Error("fixture:native-timeout"); };
  const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  await assert.rejects(router.create("fourth", f.ctx.source), /native-timeout/);
  const original = f.read()[0].command;
  await assert.rejects(router.create("fourth", f.ctx.source), new RegExp(original.idempotency_key));
  const restarted = new SessionActions(canonical); restarted.register(f.adapter, f.provider);
  await assert.rejects(restarted.create("fourth", f.ctx.source), new RegExp(original.idempotency_key));
  assert.equal(sends, 1); assert.equal(f.read().length, 1);
});

test("two routers share the original scope claim and cannot create twice", async () => {
  const f = creationFixture(); let release!: () => void, entered!: () => void;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  f.adapter.ui.create = async (cmd) => { f.seen.push(cmd); entered(); await wait;
    return { command_id: cmd.id, status: "confirmed", target: f.ctx.target, evidence: [f.ctx.target.source], reason: "" }; };
  const a = new SessionActions(canonical), b = new SessionActions(canonical);
  a.register(f.adapter, f.provider); b.register(f.adapter, f.provider);
  const first = a.create("fourth", f.ctx.source); await arrived;
  await assert.rejects(b.create("fourth", f.ctx.source), /unknown/);
  release(); await first; assert.equal(f.seen.length, 1);
});

test("wrong native creation receipt remains unresolved in the original journal", async () => {
  const f = creationFixture(); let sends = 0;
  f.adapter.ui.create = async (cmd) => { sends++; return { command_id: cmd.id, status: "confirmed",
    target: { ...f.ctx.target, env: "different-env" }, evidence: [f.ctx.target.source], reason: "" }; };
  const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  await assert.rejects(router.create("fourth", f.ctx.source), /receipt target mismatch/);
  await assert.rejects(router.create("fourth", f.ctx.source), /unknown/);
  assert.equal(sends, 1); assert.equal(f.read()[0].receipt, undefined);
});

test("creation refuses original authority, system provenance, and changed window independently", async () => {
  const f = creationFixture(), router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  await assert.rejects(router.create("fourth", { ...f.ctx.source, ref: "no-grant" }), /authorization/);
  await assert.rejects(router.create("fourth", { ...f.ctx.source, kind: "system" }), /authorization/);
  const perform = f.authority.perform;
  f.authority.perform = async (scope, cmd, send) => {
    f.window.window_id = "changed-window";
    return perform(scope, cmd, send);
  };
  await assert.rejects(router.create("fourth", f.ctx.source), /window context changed/);
  assert.equal(f.seen.length, 0);
});

test("New Session selection reaches the ordinary creation channel of a registered adapter", async () => {
  const f = creationFixture(); vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter(f.adapter, f.provider);
  vs.pickAnswer = "Fourth";
  try {
    await ext.handleMessage({ action: "newSession" });
    // The fixture original grant is tied to a known click; the production
    // authorizer must receive the actual host click, not a synthetic test source.
    assert.equal(f.seen.length, 0); assert.match(vs.errors.at(-1)?.message || "", /authorization/);
    f.authority.authorize = async (cmd) => cmd.source.kind === "human" && cmd.source.ref.startsWith("vscode-click:");
    await ext.handleMessage({ action: "newSession" });
    assert.equal(f.seen.length, 1); assert.equal(f.seen[0].source.kind, "human");
    assert.deepEqual(vs.opened, []);
  } finally { registration.dispose(); vs.pickAnswer = null; }
});


test("the formal pending consumer keeps old orphan opening and rejects mixed local/remote IDs without consumption", async () => {
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-pending-")), root = path.resolve("fixture-pending-root");
  const pending = { sid: "old-orphan", folder: root, project_dir: rawSlug(root), prompt: "Original prefill", at: Date.now(), from: "other-window" };
  const options = { firstFolderReal: root, self: "target-window", now: Date.now(), focused: true };
  ext.setLastBoard({ sessions: [] }); writePending(dir, pending);
  assert.equal(await processPending(dir, options, (p) => ext.preparePendingOpen(p, root, root)), 1);
  assert.ok(vs.commands.some((call) => call.cmd === "claude-vscode.primaryEditor.open"
    && call.args[0] === pending.sid && call.args[1] === pending.prompt));
  vs.reset(); writePending(dir, pending);
  ext.setLastBoard({ sessions: [
    { session_id: pending.sid, engine: "claude-code", title: "Local" },
    { session_id: pending.sid, engine: "claude-code", title: "Remote", __remote: true },
  ] });
  assert.equal(await processPending(dir, options, (p) => ext.preparePendingOpen(p, root, root)), 0);
  assert.equal(fs.readdirSync(dir).length, 1); assert.deepEqual(vs.commands, []); assert.deepEqual(vs.opened, []);
});

test("cancelled qualified pending remains on disk and a later target-window confirmation preserves its prompt", async () => {
  const ctx = context(); vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const seen: Command[] = [];
  const registration = ext.registerSessionActionAdapter({ harness: "fourth", label: "Fourth", capabilities: async () => [ctx.cap],
    bindings: { open_existing: async (cmd: Command) => { seen.push(cmd); } } },
    async () => ({ profile: ctx.profile, resolveTarget: async () => ctx.target }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-native-pending-")), root = path.resolve("fixture-native-root");
  const pending = { sid: ctx.target.id, targetRef: ctx.target, folder: root, project_dir: rawSlug(root), prompt: "Keep original prefill", at: Date.now(), from: "other-window" };
  const options = { firstFolderReal: root, self: "target-window", now: Date.now(), focused: true };
  ext.setLastBoard({ sessions: [{ session_id: pending.sid, session_ref: ctx.target, engine: "fourth", title: "Native" }] });
  writePending(dir, pending);
  const vscode = require("vscode"), warning = vscode.window.showWarningMessage;
  try {
    assert.equal(await processPending(dir, options, (p) => ext.preparePendingOpen(p, root, root)), 0);
    assert.equal(fs.readdirSync(dir).length, 1); assert.equal(seen.length, 0);
    vscode.window.showWarningMessage = async (_message: string, _options: unknown, choice: string) => choice;
    assert.equal(await processPending(dir, options, (p) => ext.preparePendingOpen(p, root, root)), 1);
    assert.equal(seen.length, 1); assert.equal(seen[0].payload.prompt, pending.prompt);
    assert.equal(seen[0].source.kind, "human"); assert.deepEqual(fs.readdirSync(dir), []);
  } finally { vscode.window.showWarningMessage = warning; registration.dispose(); }
});


test("creation registration replacement during prepare cannot claim or send under the replacement", async () => {
  const f = creationFixture(); let entered!: () => void, release!: () => void;
  const arrived = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  const router = new SessionActions(async (request) => {
    if (request.mode === "ui-prepare" && !held) { held = true; entered(); await wait; }
    return canonical(request);
  });
  const old = router.register(f.adapter, f.provider);
  const creating = router.create("fourth", f.ctx.source); await arrived;
  old.dispose(); router.register(f.adapter, f.provider);
  release(); await assert.rejects(creating, /registration changed/);
  assert.equal(f.seen.length, 0); assert.equal(f.read().length, 0);
});

test("a replacement journal cannot hide a pending creation in the same router", async () => {
  const f = creationFixture(), router = new SessionActions(canonical);
  f.adapter.ui.create = async () => { throw new Error("fixture:timeout"); };
  const old = router.register(f.adapter, f.provider);
  await assert.rejects(router.create("fourth", f.ctx.source), /timeout/);
  old.dispose();
  router.register({ ...f.adapter, ui: { ...f.adapter.ui, authority: { ...f.authority, journal_ref: "different-journal" } } }, f.provider);
  await assert.rejects(router.create("fourth", f.ctx.source), /Original UI journal changed/);
  assert.equal(f.read().length, 1);
});


for (const field of ["workspace", "window_id"] as const) {
  test(`creation refuses ${field} changed during the final asynchronous validation`, async () => {
    const f = creationFixture(); let prepares = 0;
    const router = new SessionActions(async (request) => {
      const result = await canonical(request);
      if (request.mode === "ui-prepare" && ++prepares === 2) f.window[field] = "replacement-context";
      return result;
    });
    router.register(f.adapter, f.provider);
    await assert.rejects(router.create("fourth", f.ctx.source), /context changed|target changed/);
    assert.equal(f.seen.length, 0); assert.equal(f.read()[0].receipt, undefined);
  });
}

test("an unevidenced not_applied receipt cannot release a creation for a new key", async () => {
  const f = creationFixture(); let sends = 0;
  f.adapter.ui.create = async (cmd) => { sends++; return { command_id: cmd.id, status: "not_applied", target: null, evidence: [], reason: "" }; };
  const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  await assert.rejects(router.create("fourth", f.ctx.source), /evidence/);
  await assert.rejects(router.create("fourth", f.ctx.source), /unknown/);
  assert.equal(sends, 1); assert.equal(f.read()[0].receipt, undefined);
});

test("default qualified pipeline opening and the actual report-badge message preserve target refs", async () => {
  const ctx = context(), ref = { ...ctx.target, harness: "codex" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-report-ref-")), report = path.join(dir, "report-qualified.md");
  fs.writeFileSync(report, "Fixture report"); vs.reset(); ext.setSessionActions(undefined);
  ext.setLastBoard({ sessions: [
    { session_id: ref.id, session_ref: ref, engine: "codex", engine_run_dir: "/fixture/run", report_path: report, title: "Local" },
    { session_id: ref.id, session_ref: { ...ref, env: "remote-env" }, engine: "codex", __remote: true, title: "Remote" },
  ] });
  await ext.handleMessage({ link: `vscode://Anthropic.claude-code/open?session=${ref.id}`, targetRef: ref });
  assert.equal(vs.docs.at(-1)?.path, report);
  vs.reset();
  const shell: string = ext.renderShell();
  const branch = shell.slice(shell.indexOf('if (a === "openReport")'), shell.indexOf('if (a === "newSession")'));
  let message: any;
  const attributes: Record<string, string> = { "data-sid": ref.id, "data-target-ref": JSON.stringify(ref) };
  const tr = { getAttribute: (name: string) => attributes[name], hasAttribute: (name: string) => name in attributes };
  new Function("a", "act", "vscode", branch)("openReport", { closest: () => tr }, { postMessage: (msg: any) => { message = msg; } });
  assert.deepEqual(message.targetRef, ref);
  await ext.handleMessage(message); assert.equal(vs.docs.at(-1)?.path, report);
});


test("an evidenced not_applied result allows a later deliberate new creation", async () => {
  const f = creationFixture(), commands: UICommand[] = [];
  f.adapter.ui.create = async (cmd) => { commands.push(cmd); return { command_id: cmd.id, status: "not_applied",
    target: null, evidence: [f.ctx.target.source], reason: "fixture:native-history-confirms-no-effect" }; };
  const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  assert.equal((await router.create("fourth", f.ctx.source)).status, "not_applied");
  assert.equal((await router.create("fourth", f.ctx.source)).status, "not_applied");
  assert.equal(commands.length, 2); assert.notEqual(commands[0].idempotency_key, commands[1].idempotency_key);
});


// Reproduce the final-await gap against the real Python validator. These are
// provider-owned observations; registration and locator identity stay stable.
const finalContextChanges: Array<[string, (f: ReturnType<typeof creationFixture>) => void]> = [];
for (const field of ["unix_identity", "file_access", "credential_mode", "isolation"] as const) {
  finalContextChanges.push([`${field}.status`, (f) => { f.ctx.profile[field].status = "unknown"; }]);
  finalContextChanges.push([`${field}.value`, (f) => { f.ctx.profile[field].value = "replacement-value"; }]);
  finalContextChanges.push([`${field}.evidence_refs`, (f) => { f.ctx.profile[field].evidence_refs = []; }]);
  finalContextChanges.push([`${field}.observed_at`, (f) => { f.ctx.profile[field].observed_at = 1; }]);
}
finalContextChanges.push(
  ["profile.runtime", (f) => { f.ctx.profile.runtime = "replacement-runtime"; }],
  ["profile.location", (f) => { f.ctx.profile.location = "replacement-env"; }],
  ["profile.evidence", (f) => { f.ctx.profile.evidence = []; }],
  ["window.evidence", (f) => { f.window.evidence = []; }],
  ["window.evidence timestamp", (f) => { f.window.evidence = [{ ...f.ctx.target.source, observed_at: 1 }]; }],
);
for (const [name, change] of finalContextChanges) {
  test(`final creation snapshot rejects changed ${name} and preserves the original unresolved key`, async () => {
    const f = creationFixture(); let prepares = 0;
    const originalProfile = structuredClone(f.ctx.profile), originalWindow = structuredClone(f.window);
    const router = new SessionActions(async (request) => {
      const result = await canonical(request);
      if (request.mode === "ui-prepare" && ++prepares === 2) change(f);
      return result;
    });
    router.register(f.adapter, f.provider);
    await assert.rejects(router.create("fourth", f.ctx.source), /context changed/);
    assert.equal(f.seen.length, 0);
    const original = f.read()[0]; assert.equal(original.receipt, undefined);
    // Returning to the original scope must recover its original unresolved key,
    // rather than treating a different environment as the original scope.
    Object.assign(f.ctx.profile, originalProfile); Object.assign(f.window, originalWindow);
    const restarted = new SessionActions(canonical); restarted.register(f.adapter, f.provider);
    await assert.rejects(restarted.create("fourth", f.ctx.source), new RegExp(original.command.idempotency_key));
    assert.equal(f.seen.length, 0); assert.equal(f.read().length, 1);
  });
}

for (const phase of ["capabilities", "authorization", "target", "provider"] as const) {
  test(`final creation snapshot rejects context mutation during ${phase}`, async () => {
    const f = creationFixture(); let reads = 0, calls = 0;
    const mutate = () => { f.ctx.profile.credential_mode.status = "unknown"; };
    const cap = f.adapter.capabilities, authorize = f.authority.authorize;
    if (phase === "capabilities") f.adapter.capabilities = async () => { const value = await cap(); if (++calls === 2) mutate(); return value; };
    if (phase === "authorization") f.authority.authorize = async (cmd) => { const value = await authorize(cmd); if (++calls === 2) mutate(); return value; };
    const provider = async () => {
      const ctx = await f.provider(); reads++;
      const resolve = ctx.resolveCreateTarget;
      if (phase === "target") ctx.resolveCreateTarget = async () => { const value = await resolve(); if (reads >= 2) mutate(); return value; };
      if (phase === "provider" && reads === 3) mutate();
      return ctx;
    };
    const router = new SessionActions(canonical); router.register(f.adapter, provider);
    await assert.rejects(router.create("fourth", f.ctx.source), /context changed|credential_mode/);
    assert.equal(f.seen.length, 0); assert.equal(f.read()[0].receipt, undefined);
  });
}

test("final creation snapshot compares complete native target provenance", async () => {
  const f = creationFixture(); let targets = 0;
  const router = new SessionActions(canonical);
  router.register(f.adapter, async () => {
    const ctx = await f.provider(), resolve = ctx.resolveCreateTarget;
    ctx.resolveCreateTarget = async () => {
      const target = await resolve();
      return ++targets === 2 ? { ...target, source: { ...target.source, ref: "fixture:changed-native-source" } } : target;
    };
    return ctx;
  });
  await assert.rejects(router.create("fourth", f.ctx.source), /context changed|target changed/);
  assert.equal(f.seen.length, 0);
});

test("equivalent newly allocated creation context with reordered keys remains usable", async () => {
  const f = creationFixture(), router = new SessionActions(canonical);
  const reverse = (value: any): any => Array.isArray(value) ? value.map(reverse) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)])) : value;
  router.register(f.adapter, async () => {
    const ctx = await f.provider();
    return { ...ctx, profile: reverse(ctx.profile), window: reverse(ctx.window),
      resolveCreateTarget: async () => reverse(await ctx.resolveCreateTarget()) };
  });
  assert.equal((await router.create("fourth", f.ctx.source)).status, "confirmed");
  assert.equal(f.seen.length, 1);
});

for (const proof of ["missing", "expired", "future", "nonfinite"] as const) {
  test(`final creation refuses ${proof} validation proof`, async () => {
    const f = creationFixture(); let prepares = 0;
    const router = new SessionActions(async (request) => {
      const result = await canonical(request);
      if (request.mode === "ui-prepare" && ++prepares === 2) {
        const value = result as any;
        if (proof === "missing") { delete value.validated_at; delete value.valid_until; }
        if (proof === "expired") { value.validated_at = 1; value.valid_until = 2; }
        if (proof === "future") { value.validated_at = Date.now()/1000 + 120; value.valid_until = value.validated_at + 60; }
        if (proof === "nonfinite") { value.validated_at = NaN; value.valid_until = Infinity; }
      }
      return result;
    });
    router.register(f.adapter, f.provider);
    await assert.rejects(router.create("fourth", f.ctx.source), /validation.*expired|validation.*missing/);
    assert.equal(f.seen.length, 0); assert.equal(f.read()[0].receipt, undefined);
  });
}

test("unchanged context cannot outlive the Python validation proof while awaiting the final provider", async () => {
  const f = creationFixture(), router = new SessionActions(canonical); let reads = 0;
  const now = Date.now;
  router.register(f.adapter, async () => {
    if (++reads === 3) Date.now = () => now() + 120000;
    return f.provider();
  });
  try {
    await assert.rejects(router.create("fourth", f.ctx.source), /validation.*expired/);
    assert.equal(f.seen.length, 0); assert.equal(f.read()[0].receipt, undefined);
  } finally { Date.now = now; }
});


for (const invalidation of ["capability", "authorization", "revoked-then-restored", "provider-generation"] as const) {
  test(`final creation rejects ${invalidation} after validation under the same window snapshot`, async () => {
    const f = creationFixture(); let revision = "r1", reads = 0, supported = true, allowed = true;
    f.authority.eligibilityRevision = () => revision;
    const capabilities = f.adapter.capabilities, authorize = f.authority.authorize;
    f.adapter.capabilities = async () => (await capabilities()).map((cap) => supported ? cap : {
      ...cap, status: "unsupported", reason: "fixture:revoked" });
    f.authority.authorize = async (cmd) => allowed && await authorize(cmd);
    const router = new SessionActions(canonical);
    router.register(f.adapter, async () => {
      const ctx = await f.provider();
      if (++reads === 3) {
        if (invalidation === "capability") { revision = "r2"; supported = false; }
        else if (invalidation === "authorization") { revision = "r2"; allowed = false; }
        else if (invalidation === "revoked-then-restored") { revision = "r3"; }
        else router.setContext("fourth", f.provider);
      }
      return ctx;
    });
    await assert.rejects(router.create("fourth", f.ctx.source), /eligibility changed|registration changed/);
    assert.equal(f.seen.length, 0); assert.equal(f.read()[0].receipt, undefined);
  });
}

for (const bad of [undefined, "", 12, Promise.resolve("r1")] as const) {
  test(`creation requires an original synchronous eligibility revision: ${String(bad)}`, async () => {
    const f = creationFixture(), router = new SessionActions(canonical);
    if (bad === undefined) delete f.authority.eligibilityRevision;
    else f.authority.eligibilityRevision = (() => bad) as any;
    router.register(f.adapter, f.provider);
    await assert.rejects(router.create("fourth", f.ctx.source), /eligibility.*revision/);
    assert.equal(f.seen.length, 0);
  });
}


for (const failure of ["missing", "empty", "throws"] as const) for (const outcome of ["confirmed", "unknown"] as const) {
  test(`creation recovery remains read-only when eligibility revision is ${failure}: ${outcome}`, async () => {
    const f = creationFixture(), first = new SessionActions(canonical); let sends = 0, reconciles = 0;
    f.adapter.ui.create = async () => { sends++; throw new Error("fixture:timeout-after-send"); };
    first.register(f.adapter, f.provider);
    await assert.rejects(first.create("fourth", f.ctx.source), /timeout-after-send/);
    const original = f.read()[0].command;
    if (failure === "missing") delete f.authority.eligibilityRevision;
    else f.authority.eligibilityRevision = () => { if (failure === "throws") throw new Error("fixture:revision-offline"); return ""; };
    f.adapter.capabilities = async () => { throw new Error("read-only recovery must not require new capabilities"); };
    f.authority.authorize = async () => { throw new Error("read-only recovery must not require new authorization"); };
    f.authority.reconcile = async (command) => {
      reconciles++; assert.equal(command.idempotency_key, original.idempotency_key);
      return { command_id: command.id, status: outcome, target: outcome === "confirmed" ? f.ctx.target : null,
        evidence: [f.ctx.target.source], reason: "fixture:original-key-history" };
    };
    const restarted = new SessionActions(canonical); restarted.register(f.adapter, f.provider);
    const available = await restarted.creationAvailability("fourth");
    assert.equal(available.enabled, true); assert.equal(available.status, "reconcile");
    if (outcome === "confirmed") assert.equal((await restarted.create("fourth", f.ctx.source)).status, "confirmed");
    else await assert.rejects(restarted.create("fourth", f.ctx.source), new RegExp(original.idempotency_key));
    assert.equal(sends, 1); assert.equal(reconciles, 1); assert.equal(f.read().length, 1);
  });
}

test("missing creation revision without an original pending request stays unavailable", async () => {
  const f = creationFixture(), router = new SessionActions(canonical);
  delete f.authority.eligibilityRevision; router.register(f.adapter, f.provider);
  assert.equal((await router.creationAvailability("fourth")).enabled, false);
  await assert.rejects(router.create("fourth", f.ctx.source), /eligibility.*revision/);
  assert.equal(f.seen.length, 0); assert.equal(f.read().length, 0);
});


test("a recovery menu item cannot create if its pending disappears before selection", async () => {
  const f = creationFixture(), first = new SessionActions(canonical); let sends = 0;
  f.adapter.ui.create = async () => { sends++; throw new Error("fixture:timeout"); };
  first.register(f.adapter, f.provider);
  await assert.rejects(first.create("fourth", f.ctx.source), /timeout/);
  delete f.authority.eligibilityRevision;
  const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
  assert.equal((await router.creationAvailability("fourth")).status, "reconcile");
  f.save([]); // Original application resolved/removed this pending meanwhile.
  await assert.rejects(router.create("fourth", f.ctx.source), /eligibility.*revision/);
  assert.equal(sends, 1); assert.equal(f.read().length, 0);
});

/** Original pending journal entry which a second original-application observer
 * resolves after New Session displayed it and before the selection runs. */
function resolvedAfterMenu(f: ReturnType<typeof creationFixture>) {
  const recover = f.authority.recover; let recovers = 0;
  f.authority.recover = async (scope) => {
    const pending = await recover(scope);
    if (++recovers === 1) f.save([]);
    return pending;
  };
}

test("New Session recheck stays bound to its original request when the pending is resolved before selection", async () => {
  const f = creationFixture(); let sends = 0, reconciles = 0;
  f.adapter.ui.create = async () => { sends++; throw new Error("fixture:unknown-after-send"); };
  // Healthy eligibility and a grant for real host clicks: only the recheck
  // selection itself may prevent a second native send.
  f.authority.authorize = async (cmd) => cmd.source.kind === "human"
    && (cmd.authorization_ref === f.ctx.source.ref || cmd.source.ref.startsWith("vscode-click:"));
  const first = new SessionActions(canonical); first.register(f.adapter, f.provider);
  await assert.rejects(first.create("fourth", f.ctx.source), /unknown-after-send/);
  const original = f.read()[0].command;
  const reconcile = f.authority.reconcile;
  f.authority.reconcile = async (cmd) => { reconciles++; return reconcile(cmd); };
  resolvedAfterMenu(f);
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter(f.adapter, f.provider);
  vs.pickAnswer = "Fourth";
  try {
    await ext.handleMessage({ action: "newSession" });
    const shown = vs.picks.at(-1)?.find((item) => item.label === "Fourth");
    const short = original.idempotency_key.slice(0, 8);
    assert.ok(shown?.description && !STATUS_CODE.test(shown.description));
    assert.match(shown.description, new RegExp(`^Creates no new session.*${short}`), "the result leads; the key fits the menu width");
    assert.equal(sends, 1); assert.equal(reconciles, 0); assert.equal(f.read().length, 0);
    assert.match(vs.errors.at(-1)?.message || "", new RegExp(`^No new session was created: request ${short}`),
      "the folded notification shows the result before the request key");
  } finally { registration.dispose(); vs.pickAnswer = null; }
});

test("New Session recheck reconciles only the displayed original key", async () => {
  const f = creationFixture(); let sends = 0; const reconciled: string[] = [];
  f.adapter.ui.create = async () => { sends++; throw new Error("fixture:unknown-after-send"); };
  const first = new SessionActions(canonical); first.register(f.adapter, f.provider);
  await assert.rejects(first.create("fourth", f.ctx.source), /unknown-after-send/);
  const original = f.read()[0].command;
  f.adapter.capabilities = async () => { throw new Error("read-only recheck must not require new capabilities"); };
  f.authority.authorize = async () => { throw new Error("read-only recheck must not require new authorization"); };
  f.authority.reconcile = async (command) => {
    reconciled.push(command.idempotency_key);
    return { command_id: command.id, status: "confirmed", target: f.ctx.target,
      evidence: [f.ctx.target.source], reason: "fixture:original-key-history" };
  };
  vs.reset(); ext.setSessionActions(new SessionActions(canonical));
  const registration = ext.registerSessionActionAdapter(f.adapter, f.provider);
  vs.pickAnswer = "Fourth";
  try {
    await ext.handleMessage({ action: "newSession" });
    assert.deepEqual(reconciled, [original.idempotency_key]);
    assert.equal(sends, 1); assert.equal(f.read().length, 1);
    assert.deepEqual(vs.errors, []); assert.deepEqual(vs.warnings, []);
  } finally { registration.dispose(); vs.pickAnswer = null; }
});

for (const change of ["resolved", "replaced", "blank"] as const) {
  test(`creation recheck never becomes a new request when the selected key is ${change}`, async () => {
    const f = creationFixture(), first = new SessionActions(canonical); let sends = 0, reconciles = 0;
    f.adapter.ui.create = async () => { sends++; throw new Error("fixture:unknown-after-send"); };
    first.register(f.adapter, f.provider);
    await assert.rejects(first.create("fourth", f.ctx.source), /unknown-after-send/);
    const original = f.read()[0];
    const router = new SessionActions(canonical); router.register(f.adapter, f.provider);
    const selected = await router.creationAvailability("fourth");
    assert.equal(selected.status, "reconcile"); assert.equal(selected.request, original.command.idempotency_key);
    const reconcile = f.authority.reconcile;
    f.authority.reconcile = async (cmd) => { reconciles++; return reconcile(cmd); };
    let request = selected.request!;
    if (change === "resolved") f.save([]);
    if (change === "replaced") {
      const other = crypto.randomUUID();
      f.save([{ ...original, command: { ...original.command, id: other, idempotency_key: other, correlation_id: other } }]);
    }
    if (change === "blank") request = "";
    await assert.rejects(router.reconcileCreation("fourth", request), change === "blank"
      ? /original request/i : new RegExp(`${selected.request} is no longer pending`));
    assert.equal(sends, 1); assert.equal(reconciles, 0);
    assert.equal(f.read().length, change === "resolved" ? 0 : 1);
  });
}
