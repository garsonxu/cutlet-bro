import { strict as assert } from "node:assert";
import { test } from "node:test";
import { CASE_NAMES, counts, hasFullEvidence, HostResult } from "../test-host/result";

function result(): HostResult {
  return { leg: "full-path", requestedVersion: "stable", returncode: 0, error: "", warning: { visible: false, messages: [] },
    suite: { vscodeVersion: "1.0.0", python: {}, tests: CASE_NAMES.map((name) => ({ name, status: "passed" })) } };
}

test("宿主实跑下限拒绝零收集、部分执行、重复记录和坏格式", () => {
  for (const suite of [null, { tests: [] }, { tests: "broken" },
    { tests: [{ name: "activation", status: "passed" }] },
    { tests: CASE_NAMES.map(() => ({ name: "activation", status: "passed" })) },
    { tests: CASE_NAMES.map((name) => ({ name, status: "unknown" })) }]) {
    const candidate = suite === null ? null : { ...result().suite, ...suite };
    assert.equal(hasFullEvidence({ ...result(), suite: candidate } as HostResult), false);
  }
  assert.equal(counts(null).count_unknown, 4);
  for (const version of [undefined, null, "", 12, {}]) {
    const candidate = { ...result().suite, vscodeVersion: version };
    assert.equal(hasFullEvidence({ ...result(), suite: candidate } as HostResult), false);
  }
});

test("观察失败仍算实跑，bare-path的计数不能顶替full-path", () => {
  const full = result();
  full.returncode = 1;
  full.suite!.tests[0].status = "failed";
  assert.equal(hasFullEvidence(full), true);
  assert.deepEqual(counts(full.suite), { executed: 4, passed: 3, failed: 1, skipped: 0, count_unknown: 0 });
  assert.equal(hasFullEvidence({ ...full, leg: "bare-path" }), false);
});
