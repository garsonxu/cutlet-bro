// 实跑证据由扩展宿主逐条写；启动器只汇总，不能把进程退出0算成用例通过。
import type { WarningObservation } from "./notifications";
export const CASE_NAMES = ["activation", "commands", "refresh", "snapshot"] as const;
export type CaseName = typeof CASE_NAMES[number];
export interface CaseResult { name: CaseName; status: "passed" | "failed"; error?: string }
export interface SuiteResult {
  vscodeVersion: string;
  python: { executable?: string; version?: string; path?: string; error?: string };
  warning?: WarningObservation;
  tests: CaseResult[];
}
export interface HostResult {
  leg: string;
  requestedVersion: string;
  suite: SuiteResult | null;
  returncode: number;
  error: string;
  warning: WarningObservation;
}

export function counts(suite: SuiteResult | null) {
  const tests = suite?.tests;
  const valid = Array.isArray(tests) && tests.every((t) =>
    t && CASE_NAMES.includes(t.name) && ["passed", "failed"].includes(t.status))
    && new Set(tests.map((t) => t.name)).size === tests.length;
  if (!valid) return { executed: 0, passed: 0, failed: 0, skipped: 0, count_unknown: CASE_NAMES.length };
  const passed = tests.filter((t) => t.status === "passed").length;
  const failed = tests.filter((t) => t.status === "failed").length;
  return { executed: passed + failed, passed, failed, skipped: 0, count_unknown: CASE_NAMES.length - tests.length };
}

/** 同观察workflow其余组：失败可留证观察，缺记录、零执行与计数不明不能过实跑下限。 */
export function hasFullEvidence(result: HostResult): boolean {
  const n = counts(result.suite);
  const version = result.suite?.vscodeVersion;
  return result.leg === "full-path" && typeof version === "string" && version.length > 0
    && n.executed === CASE_NAMES.length && n.count_unknown === 0;
}
