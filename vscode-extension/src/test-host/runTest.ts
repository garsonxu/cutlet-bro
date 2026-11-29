import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as net from "node:net";
import * as path from "node:path";
import { downloadAndUnzipVSCode, runTests, TestRunFailedError } from "@vscode/test-electron";
import { counts, hasFullEvidence, HostResult, SuiteResult } from "./result";

const extensionRoot = path.resolve(__dirname, "../..");
const logs = path.resolve(process.env.CUTLET_HOST_TEST_LOGS || path.join(extensionRoot, ".vscode-test/host-results"));
const sid = "0f000000-0000-4000-8000-00000000006f";

// 单腿硬上限：VS Code不退出时不能拖到job超时（超时后job被取消、artifact一个也传不上来）。
const legTimeoutMs = Number(process.env.CUTLET_HOST_LEG_TIMEOUT_MS) || 120_000;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function seed(temp: string, leg: string): { workspace: string; userData: string; env: NodeJS.ProcessEnv } {
  const home = path.join(temp, "home");
  const claude = path.join(home, ".claude");
  const workspace = path.join(temp, "workspace");
  const userData = path.join(temp, "user-data");
  const project = workspace.replace(/[/.]/g, "-"); // Claude Code项目目录编码，与现有夹具同形。
  const now = Date.now();
  const transcript = [
    { type: "user", sessionId: sid, cwd: workspace, timestamp: new Date(now - 1000).toISOString(),
      message: { role: "user", content: "Synthetic host smoke session" } },
    { type: "assistant", sessionId: sid, cwd: workspace, timestamp: new Date(now).toISOString(),
      message: { role: "assistant", content: [{ type: "tool_use", id: "smoke", name: "Bash", input: {} }] } },
  ];
  const transcriptFile = path.join(claude, "projects", project, `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  fs.writeFileSync(transcriptFile, transcript.map((r) => JSON.stringify(r)).join("\n") + "\n");
  // 独立读取仍活着的启动器进程身份，注册表不靠假ps或被测实现自证。
  const procStart = process.platform === "darwin"
    ? cp.execFileSync("/bin/ps", ["-ww", "-o", "lstart=", "-p", String(process.pid)],
      { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).trim()
    : fs.readFileSync(`/proc/${process.pid}/stat`, "utf8").split(")").slice(1).join(")").trim().split(/\s+/)[19];
  const domain = process.platform === "darwin" ? "darwin"
    : `linux:${fs.readFileSync("/etc/machine-id", "utf8").trim()}:${fs.readlinkSync("/proc/self/ns/pid")}`;
  writeJson(path.join(claude, "sessions", `${process.pid}.json`), {
    pid: process.pid, sessionId: sid, cwd: workspace, procStart, pidDomain: domain,
    startedAt: now, updatedAt: now, statusUpdatedAt: now, kind: "interactive",
    entrypoint: "cli", status: "waiting", waitingFor: "permission prompt",
  });
  writeJson(path.join(workspace, ".vscode/settings.json"), {
    "cutletBro.archiveHeadlessDays": 0, "cutletBro.autoHealHooks": false,
    "cutletBro.remoteEnvironments": false, "cutletBro.refreshSeconds": 60,
    "telemetry.telemetryLevel": "off", "extensions.autoCheckUpdates": false,
  });
  // 使用真实默认插件配置；工作根、各harness的数据与缓存都收进一次性HOME。
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: path.join(home, ".codex"), DSH_HOME: path.join(home, ".dsh"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    CUTLET_BRO_WORK_ROOT: "", CUTLET_BRO_CONFIG: path.join(extensionRoot, "scripts/cutlet-bro.config.json"),
    CUTLET_CODEX_RUNS_DIR: path.join(home, "codex-runs"),
    CUTLET_CODEX_STATE_DIR: path.join(home, "codex-state"), CUTLET_REMOTE_STATE_DIR: path.join(home, "remote-state"),
    CUTLET_HOST_TEST_SESSION_ID: sid, CUTLET_HOST_TEST_LEG: leg,
    CUTLET_HOST_TEST_RESULT: path.join(logs, leg, "suite.json"),
    ELECTRON_RUN_AS_NODE: undefined,
  };
  if (leg === "bare-path") env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  return { workspace, userData, env };
}

async function debugPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function observe(leg: string, executable: string, downloadError: string, requestedVersion: string): Promise<HostResult> {
  const dir = path.join(logs, leg);
  fs.mkdirSync(dir, { recursive: true });
  // 重跑时先抹掉旧用例证据，启动失败不能借上一次结果通过下限。
  writeJson(path.join(dir, "suite.json"), { vscodeVersion: "", python: {}, tests: [] });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-vscode-host-"));
  const result: HostResult = { leg, requestedVersion, suite: null, returncode: 1,
    error: "", warning: { visible: null, messages: [] } };
  let userData = "";
  try {
    if (downloadError) throw new Error(downloadError);
    const fixture = seed(temp, leg);
    userData = fixture.userData;
    const port = await debugPort();
    fixture.env.CUTLET_HOST_TEST_CDP_PORT = String(port);
    const stream = fs.createWriteStream(path.join(dir, "host.log"));
    // 超时回收VS Code时，管道里残留的输出可能在end()之后才分发；写入报错不能升级成未捕获异常，
    // 否则进程崩溃、result.json与bare-path腿都丢。
    stream.on("error", () => undefined);
    let timer: NodeJS.Timeout | undefined;
    try {
      const hung = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // 回收前留现场：进程表与（macOS上）整屏截图，看VS Code卡在哪、有没有系统弹窗。
          try {
            fs.writeFileSync(path.join(dir, "ps-at-timeout.txt"),
              cp.execFileSync("/bin/ps", ["-axo", "pid,ppid,etime,stat,command"], { encoding: "utf8", timeout: 10000 }));
          } catch { /* 现场留不下不影响回收 */ }
          if (process.platform === "darwin") {
            cp.spawnSync("/usr/sbin/screencapture", ["-x", path.join(dir, "hung.png")], { timeout: 15000 });
          }
          // test-electron把VS Code作为本进程的直接子进程启动，回收它即可让runTests收尾。
          cp.spawnSync("/usr/bin/pkill", ["-KILL", "-P", String(process.pid)]);
          reject(new Error(`VS Code宿主${leg}腿超过${legTimeoutMs / 1000}秒未退出，已强制回收；host.log见artifact`));
        }, legTimeoutMs);
      });
      result.returncode = await Promise.race([hung, runTests({
        version: requestedVersion, vscodeExecutablePath: executable,
        extensionDevelopmentPath: extensionRoot,
        extensionTestsPath: path.join(__dirname, "suite/index.js"),
        extensionTestsEnv: fixture.env,
        launchArgs: [fixture.workspace, `--user-data-dir=${fixture.userData}`,
          `--extensions-dir=${path.join(temp, "extensions")}`, "--force-disable-user-env",
          `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
          "--disable-gpu", "--disable-telemetry", "--skip-add-to-recently-opened",
          // run 46210465843的截图：macOS弹出钥匙串授权框（Code Safe Storage）挡住窗口，
          // runner上没人点，主进程卡死、VS Code不退出。Chromium的mock keychain不碰系统钥匙串。
          "--use-mock-keychain"],
        stdout: stream, stderr: stream,
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      await new Promise<void>((resolve) => stream.end(resolve));
    }
  } catch (error) {
    result.returncode = error instanceof TestRunFailedError ? error.code || 1 : 1;
    result.error = error instanceof Error ? error.stack || error.message : String(error);
  } finally {
    try { result.suite = JSON.parse(fs.readFileSync(path.join(dir, "suite.json"), "utf8")) as SuiteResult; }
    catch (error) { result.error += `\n宿主用例记录不可读：${String(error)}`; }
    if (userData) {
      result.warning = result.suite?.warning || { visible: null, messages: [], error: "宿主未回报通知观察" };
      const vscodeLogs = path.join(userData, "logs");
      if (fs.existsSync(vscodeLogs)) fs.cpSync(vscodeLogs, path.join(dir, "vscode-logs"), { recursive: true });
    }
    writeJson(path.join(dir, "result.json"), { ...result, ...counts(result.suite) });
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return result;
}

function summary(results: HostResult[]): void {
  let text = "| 组（单位） | 执行 | 通过 | 失败 | 跳过 | 计数未知 | 退出码 |\n|---|---:|---:|---:|---:|---:|---:|\n";
  for (const result of results) {
    const n = counts(result.suite);
    text += `| vscode-host/${result.leg}（用例） | ${n.executed} | ${n.passed} | ${n.failed} | ${n.skipped} | ${n.count_unknown} | ${result.returncode} |\n`;
  }
  for (const result of results) {
    const python = result.suite?.python;
    const warning = result.warning;
    text += `\n${result.leg}：VS Code请求${result.requestedVersion}，实际${result.suite?.vscodeVersion || "未知（宿主未回报）"}；`;
    text += `python3=${python?.executable || "未知"}，版本${python?.version || "未知"}；`;
    text += `Python版本提示${warning.visible === null ? "未知（窗口通知读取失败）" : warning.visible ? "已出现在窗口通知中心" : "观察5秒未见窗口通知"}。\n`;
    if (result.error) text += `\n启动或执行异常见${result.leg}/result.json。\n`;
  }
  text += "\nbare-path只观察，不判失败；实跑下限仅检查full-path的4条宿主用例。\n";
  fs.writeFileSync(path.join(logs, "summary.md"), text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(text);
}

async function main(): Promise<void> {
  if (process.argv.includes("--check")) {
    const full = JSON.parse(fs.readFileSync(path.join(logs, "full-path/result.json"), "utf8")) as HostResult;
    if (!hasFullEvidence(full)) throw new Error("full-path未取得4条可核的真实宿主用例，详见artifact");
    console.log("PASS：full-path真实宿主用例实跑4条，计数未知0条");
    return;
  }
  const requestedVersion = process.env.VSCODE_TEST_VERSION || "stable";
  let executable = "", downloadError = "";
  try {
    executable = await downloadAndUnzipVSCode({ version: requestedVersion,
      cachePath: path.join(logs, "..", "vscode-downloads") });
  } catch (error) { downloadError = String(error); }
  // 两个PATH矩阵腿在同一job依次运行，结果合并为一个macos-vscode-host artifact。
  // full-path失败也要继续bare-path；每腿拥有独立HOME、工作区和VS Code配置。
  const results: HostResult[] = [];
  for (const leg of ["full-path", "bare-path"]) results.push(await observe(leg, executable, downloadError, requestedVersion));
  summary(results);
  if (results[0].returncode) process.exitCode = 1;
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
