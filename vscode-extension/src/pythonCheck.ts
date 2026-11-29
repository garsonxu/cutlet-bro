export type PythonCheckResult =
  | { action: "warn"; version: string; message: string }
  | { action: "log"; message: string };

/** Python探针是版本下限的唯一来源；未识别的输出只记录。 */
export function pythonCheckResult(stdout: string, stderr: string): PythonCheckResult {
  const marker = /^cutlet-python too-old (\d+\.\d+) need \d+\.\d+$/.exec(stdout.trim());
  const instruction = stderr.trim().split(/\r?\n/, 1)[0];
  if (marker && instruction) return { action: "warn", version: marker[1], message: instruction };
  return { action: "log", message: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "Python版本检查未返回输出" };
}
