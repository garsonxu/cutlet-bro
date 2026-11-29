// 接线断了，界面必须说出来 —— 2026-09-13 那个 bug 的回归守卫。
//
// 症状：用户屏幕上摆着 `Allow write to …? 1 Yes / 2 No`，看板那一行是**绿色「运行中」**。
// 根因不在颜色也不在状态机：`AWAIT_PERM` 的唯一信号源是 Notification hook 落的标记，
// 而那个 hook 一处都没注册。没注册和「此刻没人在等授权」在磁盘上长得一模一样 ——
// 于是降级分支被静默走掉，还渲染出一个自信的绿。
//
// **这类 bug 的失败形态是「看起来完全正常」**，肉眼冒烟抓不到（当时也确实没抓到），
// 只能靠断言守。这套盯三件事：
//   ① 后端说没接线时，顶栏真的出现横幅（且 unwired / silent 分得开）
//   ② 后端说某一行判不准时，那一行真的带上 `?`，**且它在窄屏不会跟着状态词一起消失**
//   ③ 写配置那半只 merge、不覆盖 —— 它动的是用户的 ~/.claude/settings.json
//
// 口径同 board-sections.test.ts：只断**结构**（class / 计数 / 键名），不断文案，
// 改一句 i18n 措辞不该让这套红。

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome, findExtensionRoot } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];          // 只留 state/title 两列，断言围着状态格转
const ext = loadExtension();

const SRC = fs.readFileSync(path.join(findExtensionRoot(), "src", "extension.ts"), "utf8");

const COLS = { branch: false, proj: false, uuid: false, mem: false, cpu: false,
               total: false, ctx: false, ago: false, ncols: 2 };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sess(over: Record<string, any> = {}): any {
  return {
    session_id: "sid1", title: "t1", state: "RUN", bucket: "busy",
    project_dir: "-w-repo", cwd: "/w/repo", git_branch: "main",
    mem_mb: null, cpu_pct: null, pid: 123, mtime: Date.now() / 1000,
    live: true, group: "", virtual_group: "",
    ...over,
  };
}

/** 造一份 wiring，按五档各给几个项目。**刻意不给 `active`** —— 这是走回落分母那条
 *  路径的唯一入口（旧 Python 副本没有 active）。 */
function wiring(counts: { ok?: number; pending?: number; dormant?: number;
                          silent?: number; unwired?: number }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const projects: Record<string, any> = {};
  let i = 0;
  for (const st of ["ok", "pending", "dormant", "silent", "unwired"] as const) {
    for (let k = 0; k < (counts[st] || 0); k += 1) {
      i += 1;
      projects[`/workspaces/p${i}`] = { status: st, registered: st !== "unwired", alive_ts: st === "ok" ? 1 : null };
    }
  }
  return {
    projects,
    summary: { ok: counts.ok || 0, pending: counts.pending || 0, dormant: counts.dormant || 0,
               silent: counts.silent || 0, unwired: counts.unwired || 0 },
  };
}

const bar = (w: unknown): string => ext.renderTopBar(null, null, w);

// ───────────────────────── ① 顶栏横幅 ─────────────────────────

test("全部接好时不出横幅 —— 没事别吵", () => {
  assert.doesNotMatch(bar(wiring({ ok: 3 })), /bar-warn/);
});

test("pending（注册刚写上、还没轮到它跑）不出横幅", () => {
  // 实测逼出来的一条：一键修复刚写完，五个项目全是「注册在、没心跳」，横幅会立刻
  // 从「未接线」变成「没信号」继续挂着 —— 而它们都是好的，只是那阵子没人用。
  // **一个清不掉的警告比没有警告更糟**：人会学会无视它，而这功能全靠横幅可信。
  assert.doesNotMatch(bar(wiring({ ok: 1, pending: 4 })), /bar-warn/);
});

test("但 pending 仍算进分母 —— 「5 个里 2 个」才有参照", () => {
  assert.match(bar(wiring({ ok: 1, pending: 2, unwired: 2 })), /2\/5/);
});

test("dormant（它曾经通过、只是这阵子没人用）同样不出横幅，但仍算进分母", () => {
  // issue ：老口径把「闲置」算成「接线坏了」。横幅是常驻位置 —— 一条清不掉的
  // 警告会被当成背景噪音，等哪天 hook 真坏了也没人当回事，而它守的恰恰是
  // 「分不清在跑还是卡在等授权」那个场景。
  // 分母仍要算它：把它从分母里抹掉等于换一种方式撒谎。
  assert.doesNotMatch(bar(wiring({ ok: 1, dormant: 4 })), /bar-warn/);
  assert.match(bar(wiring({ ok: 1, dormant: 2, unwired: 2 })), /2\/5/);
});

test("后端根本没给 wiring（旧 Python 副本）时也不出横幅", () => {
  // 「接线好」与「后端老到不会回答」必须分开。对后者报警是纯噪音：
  // 它本来就没有这个能力，用户也没有任何可做的动作。
  assert.doesNotMatch(bar(undefined), /bar-warn/);
  assert.doesNotMatch(bar(null), /bar-warn/);
});

test("有未接线的项目 → 出横幅，带计数和一键修复按钮", () => {
  const html = bar(wiring({ ok: 3, unwired: 2 }));
  assert.match(html, /bar-warn/, "没接线却没出横幅 —— 正是这次要修的那个 bug");
  assert.match(html, /2\/5/, "计数不对：应是「5 个项目里 2 个没接线」");
  assert.match(html, /data-act="fix-perm-hook"/, "没有一键修复入口");
});

test("unwired 与 silent 是两条横幅，不许混成一句", () => {
  // 两者的修法完全不同：unwired 点修复就好；silent 是注册在但收不到信号，
  // 要去看命令里的路径（扩展升级后目录名带版本号会变）或 python3 能不能跑。
  const both = bar(wiring({ unwired: 1, silent: 1 }));
  assert.equal((both.match(/bar-warn/g) || []).length, 2, "两类失败应各出一条");
  const onlySilent = bar(wiring({ ok: 2, silent: 1 }));
  assert.match(onlySilent, /bar-warn/);
  assert.match(onlySilent, /1\/3/);
});

test("tooltip 里列出具体是哪几个项目", () => {
  // 只说「2 个项目」等于让人自己去猜哪两个 —— 而 cwd 是唯一能让他对上号的东西。
  const html = bar(wiring({ unwired: 2 }));
  assert.match(html, /\/workspaces\/p1/);
  assert.match(html, /\/workspaces\/p2/);
});

// ───────────────────────── ② 行级「说不准」 ─────────────────────────

test("perm_blind 的行带 ?，普通行不带", () => {
  assert.match(ext.renderRow(sess({ perm_blind: true }), COLS), /class="st-blind"/);
  assert.doesNotMatch(ext.renderRow(sess(), COLS), /st-blind/);
});

// 「?」的 tooltip 要说出是哪一种说不准（0.11.5）。原来一句话并列两种可能，2026-10-02
// 那次（容器中途装上 systemd、pidDomain 对不上）只能靠 --explain 才知道是哪种。
// 顺序照后端两个置位点：pid>0 还挂 ? 只可能是项目没接线，哪怕注册表记录也认不出。
test("? 的 tooltip：pid>0 → 没接线；认不出且有记录 → 说原因；其余 → 认不出进程", () => {
  const unwired = ext.blindTip(sess({ pid: 123 }));
  const unreadable = ext.blindTip(sess({ pid: 0, cli_unreadable: "pidDomain不符" }));
  const noProc = ext.blindTip(sess({ pid: 0 }));
  assert.match(unwired, /hook/);
  assert.match(unreadable, /registry record/);
  assert.match(noProc, /process can't be identified/);
  assert.equal(new Set([unwired, unreadable, noProc]).size, 3, "三种原因得分得开");
  assert.equal(ext.blindTip(sess({ pid: 123, cli_unreadable: "pidDomain不符" })), unwired,
    "argv 认出了进程（pid>0）时，? 只可能来自没接线 —— 别拿注册表的原因张冠李戴");
  assert.doesNotMatch(unreadable, /pidDomain不符/, "英文界面不夹 Python 侧的中文原因");
  assert.match(ext.renderRow(sess({ perm_blind: true, pid: 0, cli_unreadable: "x" }), COLS),
    /class="st-blind" title="[^"]*registry record/);
});

test("? 的 tooltip：中文界面带出注册表认不出的具体原因", () => {
  ctl.language = "zh";
  try {
    assert.match(ext.blindTip(sess({ pid: 0, cli_unreadable: "pidDomain不符" })), /pidDomain不符/);
  } finally {
    ctl.language = "en";
  }
});

test("? 在 .st-txt 之外，不是拼进状态词里", () => {
  // 窄屏（<=560px）会把 .st-txt 整个 display:none 只留圆点+字形。拼进 label 的话，
  // **最需要这个记号的那块屏幕上它恰好消失** —— 而那正是圆点信息量最不够的时候。
  const html: string = ext.renderRow(sess({ perm_blind: true }), COLS);
  assert.match(html, /<\/span><span class="st-blind"/,
    "st-blind 应是 st-txt 的兄弟节点，别嵌进去");
});

test("状态词各宽度都藏（0.13.0 车道图），? 换到标题格那一份显示，不能两份一起藏", () => {
  // 0.11.5 起窄屏状态格只装圆点，状态格里那份 ? 跟状态词一起藏，标题格 .t-flag 里那份显示；0.13.0 起各宽度都这样。
  // 要守的还是原意：? 必须看得见（圆点信息量不够时它最要紧）。两个空格缩进 = 基础规则。
  assert.match(SRC, /\n  td\.state \.st-txt, td\.state \.st-blind \{ display: none; \}/, "状态格里那份 ? 跟状态词一起藏");
  assert.match(SRC, /\n  \.t-flag \{ display: inline-flex;/, "没打开标题格那份 ? —— 两份都看不见了");
  assert.doesNotMatch(SRC, /\.t-flag[^{]*\{[^}]*display:\s*none/, "把标题格那份 ? 藏了");
  const html: string = ext.renderRow(sess({ perm_blind: true }), COLS);
  assert.match(html.match(/<td class="title"[\s\S]*?<\/td>/)![0],
    /<span class="t-flag"><span class="st-blind" title="[^"]+">\?<\/span><\/span>/,
    "标题格里没有那份 ?");
});

test("? 不改状态名、不改颜色 —— 它是标记不是状态", () => {
  // 盖掉真实态会把信息弄没（同 ⏸ 那条：一行 paused 你看不出底下是 ready 还是 run）。
  const html: string = ext.renderRow(sess({ state: "RUN", perm_blind: true }), COLS);
  assert.match(html, /class="s-row s-RUN/, "行的状态 class 被动过了");
  assert.doesNotMatch(SRC, /\.st-blind\s*\{[^}]*\bcolor:/, "st-blind 不该自带颜色");
});

// ───────────────────────── ③ 写配置：merge，不是覆盖 ─────────────────────────

function tmpSettings(body?: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-wire-"));
  const f = path.join(d, "settings.json");
  if (body !== undefined) fs.writeFileSync(f, body, "utf8");
  return f;
}
const read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));

test("文件不存在时创建，四个事件都注册上", () => {
  const f = tmpSettings();
  assert.equal(ext.mergeHookInto(f, 'python3 "/x/session_toast_hook.py"'), true);
  const got = read(f);
  for (const ev of ["Notification", "Stop", "SessionStart", "SessionEnd"]) {
    assert.ok(got.hooks[ev], `少了 ${ev}`);
  }
  // Notification 是等授权标记的唯一来源；少了 Stop，点完 Yes 那行会紫到 TTL 过期。
  assert.match(JSON.stringify(got.hooks.Notification), /session_toast_hook\.py/);
});

test("**只 merge hooks，别的 key 一个不动** —— 整份重写正是平台犯的那个错", () => {
  // Ona 的 welcome-claude.sh 就是 `jq -n '{env:{…}}' > settings.json`，把用户加的
  // hooks 块整份冲掉且毫无提示。我们要修的就是这个后果，自己绝不能再犯一遍。
  const f = tmpSettings(JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "http://keep.me" },
    permissions: { allow: ["Bash(ls:*)"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "python3 /other/tool.py" }] }] },
  }));
  ext.mergeHookInto(f, 'python3 "/x/session_toast_hook.py"');
  const got = read(f);
  assert.equal(got.env.ANTHROPIC_BASE_URL, "http://keep.me");
  assert.deepEqual(got.permissions.allow, ["Bash(ls:*)"]);
  assert.match(JSON.stringify(got.hooks.Stop), /other\/tool\.py/, "把别人的 Stop hook 挤掉了");
  assert.match(JSON.stringify(got.hooks.Stop), /session_toast_hook\.py/);
});

test("已经是对的 → 返回 false，不空写", () => {
  // 自愈每次刷新都会调它。内容没变就不碰磁盘，否则几秒一次的 rename 是纯噪音。
  // 命令串必须是真实形状（含脚本名）—— 去重认的就是那个名字，拿 "cmd-a" 测等于
  // 测了一条永远走不到的路径，然后得出一个假结论。
  const cmd = 'python3 "/x/scripts/session_toast_hook.py"';
  const f = tmpSettings();
  assert.equal(ext.mergeHookInto(f, cmd), true);
  assert.equal(ext.mergeHookInto(f, cmd), false);
});

test("路径过期的旧条目被就地替换，不是堆两条", () => {
  // 扩展装到 `…cutlet-bro-0.7.23/`，升级后目录名就变了 —— 旧注册指向一个不存在的
  // 文件，而 hook 静默不跑（症状与从没装过完全一样）。
  const f = tmpSettings();
  ext.mergeHookInto(f, 'python3 "/ext-0.7.23/scripts/session_toast_hook.py"');
  ext.mergeHookInto(f, 'python3 "/ext-0.7.24/scripts/session_toast_hook.py"');
  const s = JSON.stringify(read(f).hooks.Notification);
  assert.doesNotMatch(s, /0\.7\.23/, "旧路径没被摘掉");
  assert.equal((s.match(/session_toast_hook\.py/g) || []).length, 1, "堆成两条了");
});

// ───────────────── ④ 自愈的刹车：别打一场赢不了的仗 ─────────────────
// 2026-09-13 实测逼出来的：Ona 的 welcome-claude.sh 每开一个 login shell 就
// `jq -n '{env:…}' > ~/.claude/settings.json`，我们刚写进去的 hooks 块 **8 秒后就没了**。
// 没有刹车的自愈会每几秒重写一遍，永远追不上。

const heal = (u: number, s: number, attempts = 0, lastAt = 0, now = 1e12): boolean =>
  ext.shouldHealWiring({ unwired: u, silent: s }, attempts, lastAt, now);

test("全好时不自愈", () => assert.equal(heal(0, 0), false));

test("只有 silent（注册在、没跑起来）时不自愈", () => {
  // 重写一遍同样的内容不会让它变好 —— 那是路径失效或 python3 起不来，需要人看一眼。
  // 对 silent 反复重写是纯噪音，还会盖住真正的线索。
  assert.equal(heal(0, 3), false);
});

test("有 unwired 就自愈", () => assert.equal(heal(1, 0), true));

test("冷却期内不重复自愈", () => {
  const now = 1e12;
  assert.equal(heal(1, 0, 1, now - 60_000, now), false, "1 分钟前刚试过，不该再来");
  assert.equal(heal(1, 0, 1, now - 11 * 60_000, now), true, "冷却期满该再试一次");
});

test("试够次数就停手 —— 停下来本身是给用户的信号", () => {
  assert.equal(heal(1, 0, 3, 0, 1e12), false);
});

test("wiring 缺失（旧后端）不自愈", () => {
  assert.equal(ext.shouldHealWiring(undefined, 0, 0, 1e12), false);
});

test("settings 解析不了时**抛错，绝不覆盖**", () => {
  // 多半是带注释的 JSONC 或用户手写坏了。静默重建 = 吞掉他的全部设置，
  // 那比不修严重得多。宁可让一键修复失败并报错。
  const body = '{ "env": {} , // 注释\n }';
  const f = tmpSettings(body);
  assert.throws(() => ext.mergeHookInto(f, 'python3 "/x/session_toast_hook.py"'));
  assert.equal(fs.readFileSync(f, "utf8"), body, "原文件被改动了");
});

// ── 标记目录的即时唤醒（0.7.28）────────────────────────────────────────────
//
// 这条链的每一种坏法都是**静默**的：路径拼错、少听一个事件、用了字符串 glob ——
// 三者的症状都是「watcher 永远不触发」，而那跟「今天没人在等授权」分不开。
// 所以三条都用结构断言钉住。

test("watcher 的目录与 Python 侧 PERM_FLAG_DIR 是同一个", () => {
  // SSOT 在 `session_state.py`。两边各拼一份是**已知的重复**，这条就是它的对账闸 ——
  // 改了 Python 那行却忘了改 TS，看板会静默退回纯轮询（慢 10~18 秒，不报错）。
  const py = fs.readFileSync(
    path.join(findExtensionRoot(), "scripts", "session_state.py"), "utf8");
  const m = /PERM_FLAG_DIR = os\.path\.expanduser\("~\/([^"]+)"\)/.exec(py);
  assert.ok(m, "Python 侧 PERM_FLAG_DIR 的写法变了，本闸失去锚点");
  const segs = m[1].split("/");                       // .config / session-board / await-perm
  const want = `path.join(os.homedir(), ${segs.map((s) => `"${s}"`).join(", ")})`;
  assert.ok(SRC.includes(`const PERM_FLAG_DIR = ${want}`),
    `扩展侧应拼成 ${want}，与 Python 侧一致`);
});

test("watcher 用 RelativePattern，不是字符串 glob", () => {
  // 这个目录不在任何 workspace folder 下 —— 字符串形式会**静默不匹配**。
  assert.match(SRC, /createFileSystemWatcher\(\s*\n?\s*new vscode\.RelativePattern\(vscode\.Uri\.file\(PERM_FLAG_DIR\), "\*\.json"\)\)/);
});

test("create / change / delete 三个事件一个都不能少（等授权标记与 CLI 注册表两个 watcher）", () => {
  // change：mark_await_perm 是覆盖写，再问一次不产生 create；注册表的状态切换也是覆盖写
  // delete：clear_await_perm 走 os.remove，不听就要等下一拍才退紫；进程退出时注册表文件被删
  for (const fn of ["watchPermFlags", "ensureRegistryWatch"]) {
    const body = new RegExp(`function ${fn}\\([^)]*\\): void \\{[\\s\\S]*?\\n\\}`).exec(SRC)?.[0] || "";
    assert.ok(body, `找不到 ${fn}`);
    for (const ev of ["onDidCreate", "onDidChange", "onDidDelete"]) {
      assert.ok(body.includes(`w.${ev}(onWakeSignal)`), `${fn} 漏听了 ${ev}`);
    }
    assert.match(body, /new vscode\.RelativePattern\(vscode\.Uri\.file\(/,
      `${fn}：目录不在工作区里，必须 RelativePattern(Uri.file(...))，字符串 glob 静默不匹配`);
  }
  assert.match(SRC, /const REGISTRY_DIR = path\.join\(CLAUDE_HOME, "sessions"\)/,
    "注册表目录跟 CLAUDE_CONFIG_DIR 走（collabView 的 CLAUDE_HOME）");
});

test("唤醒遵守搜索态；正有取数在飞就排队一次，回来按 1 秒间隔补刷", () => {
  const fn = (name: string) =>
    new RegExp(`function ${name}\\(\\): void \\{[\\s\\S]*?\\n\\}`).exec(SRC)?.[0] || "";
  assert.ok(fn("onWakeSignal").includes("searchFocused || searchQuery"), "搜索态是快照，不该被推送冲掉");
  const fire = fn("fireWake");
  assert.ok(fire.includes("if (fetchBusy) { wakeQueued = true; return; }"),
    "正在取数时不叠加、但也不能丢 —— 在飞的那次多半在变化之前就读过目录了");
  assert.ok(fire.includes("WAKE_MIN_GAP_MS"), "距上一次取数结束不足 1 秒就往后推，防连轴跑快照");
  const done = fn("noteFetchDone");
  assert.ok(done.includes("lastFetchEnd = Date.now()") && done.includes("wakeQueued"),
    "取数回来要记时刻、并把排队的那一拍补上");
  assert.match(SRC, /if \(seq === fetchSeq\) \{ fetchBusy = false; lastFetchDurMs = Date\.now\(\) - t0; noteFetchDone\(\); \}/,
    "只有最后一次请求落闸时才算「取数回来」，耗时也只在这里记（0.59.2 退让判据的输入）");
});


// ══ 「有个框开着等你答」要看得出来（0.7.30）══
//
// 用户连报三天的那件事的最后一块，而且是最简单的一块：`awaiting_user` 这个字段
// 2026-07-05 就在 JSON 里了，**扩展一次都没渲染过**（`src/` 下零次提交碰它）。
// 于是「提问框开着」和「说完话在等你」共用同一个灰铃铛 —— 实测本机 60 行里
// 41 行是 TAKEOVER，那一两行真等你答的就这么埋进去了。
//
// 口径同上：只断结构（class / 字形名），不断颜色值也不断文案。

test("提问框开着的行给专属字形，普通接管不给", () => {
  const asking: string = ext.renderRow(sess({ state: "TAKEOVER", awaiting_user: true }), COLS);
  const plain: string = ext.renderRow(sess({ state: "TAKEOVER" }), COLS);
  assert.match(asking, /codicon-bell-dot/);
  assert.doesNotMatch(plain, /codicon-bell-dot/, "说完话在等你的行不该抢这个字形");
  // 0.9.0 起普通接管**不画字形**（原来是普通铃铛）：它占 95% 的行，铃铛挂满一列等于没挂；
  // 它的意思由官方 idle 那个灰点表达。状态栏汇总里的铃铛不受影响（走 stateBadge）。
  assert.doesNotMatch(plain, /st-icon/, "普通接管又画回了字形");
});

test("提问框开着的行带 asking class（颜色挂在它上面）", () => {
  assert.match(ext.renderRow(sess({ state: "TAKEOVER", awaiting_user: true }), COLS),
    /class="s-row s-TAKEOVER asking/);
  assert.doesNotMatch(ext.renderRow(sess({ state: "TAKEOVER" }), COLS), /asking/);
});

test("asking 的颜色规则要压得过 .s-* ", () => {
  // 它跟 .s-TAKEOVER 同级，靠源码顺序决胜负太脆 —— 带 tr. 提权，
  // 将来谁在下面补一条 .s-TAKEOVER 的颜色也盖不掉它。
  assert.match(SRC, /tr\.s-row\.asking td\.state \{ color:/);
});

test("字形覆盖走同一张表，不另起第二份", () => {
  assert.equal(ext.iconClass("TAKEOVER"), "codicon codicon-bell");
  assert.equal(ext.iconClass("TAKEOVER", true), "codicon codicon-bell-dot");
  // 它是 TAKEOVER 的**子集**，不是第九个状态 —— 状态表不该多出一条。
  assert.equal(ext.STATE_ICON["ASKING"], undefined);
});

// ───────────── ④ 报警口径：只对「现在可能被误读」的项目说话 ─────────────
//
// 2026-09-21。用户点「一键修复」界面纹丝不动，根因不在按钮：横幅点名的 8 个项目里
// 有 6 个是早已结束的会话所在目录 —— `silent` 的判据是「24h 内没心跳」，而心跳只在那个
// 目录**真有会话在跑**时才产生，于是它们永远清不掉。判据收窄到「有 at-risk 会话」的项目，
// 与 `pending` 那档是同一条道理的两半（那半管「注册刚写上」，这半管「那儿根本没人」）。

/** 造一份带 `active`（新口径）的 wiring：`atRisk` 列出哪几个项目现在有风险。 */
function wiringActive(
  statuses: Record<string, "ok" | "pending" | "dormant" | "silent" | "unwired">,
  atRisk: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extra: Record<string, any> = {},
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const projects: Record<string, any> = {};
  const summary = { ok: 0, pending: 0, dormant: 0, silent: 0, unwired: 0 };
  const active = { total: 0, ok: 0, pending: 0, dormant: 0, silent: 0, unwired: 0 };
  for (const [p, st] of Object.entries(statuses)) {
    const at = atRisk.includes(p);
    projects[p] = { status: st, registered: st !== "unwired", alive_ts: null, at_risk: at, ...(extra[p] || {}) };
    summary[st] += 1;
    if (at) { active.total += 1; active[st] += 1; }
  }
  return { projects, summary, active };
}

const OPTS = { folders: [] as string[], globalHookAlive: true };

test("项目里没有活会话 → 不进横幅（而 summary 照记，排错不丢）", () => {
  const w = wiringActive({ "/w/dead1": "unwired", "/w/dead2": "silent" }, []);
  assert.equal(ext.wireBanners(w, OPTS).length, 0, "对没人用的项目报警 = 那条清不掉的警告");
  assert.doesNotMatch(bar(w), /bar-warn/);
  assert.equal(w.summary.unwired + w.summary.silent, 2, "全量体检不该被口径收窄吃掉");
});

test("有 at-risk 会话的项目照报，分母是「在判的那几个」", () => {
  const w = wiringActive({ "/w/live": "unwired", "/w/ok": "ok", "/w/dead": "silent" }, ["/w/live", "/w/ok"]);
  const bs = ext.wireBanners(w, OPTS);
  assert.equal(bs.length, 1);
  assert.equal(bs[0].kind, "unwired");
  assert.deepEqual(bs[0].projects, ["/w/live"]);
  assert.equal(bs[0].total, 2, "分母 = at-risk 项目数（2），不是全部（3）");
  assert.match(bar(w), /1\/2/);
});

test("后端没给 active（旧 Python 副本）→ 回落旧口径，宁可多报不静默", () => {
  // 「接线好」与「后端老到不会回答」必须分开 —— 但回落的方向是**照旧报警**，
  // 不是悄悄把横幅关掉：那样用户会以为修好了。
  const bs = ext.wireBanners(wiring({ ok: 1, unwired: 2 }), OPTS);
  assert.equal(bs.length, 1);
  assert.equal(bs[0].n, 2);
  assert.equal(bs[0].total, 3);
});

// ───────────── ⑤ 按钮：修不动就别叫「一键修复」，点了必须给实话 ─────────────

test("silent 永远不是「一键修复」——重写同样的注册不会让它变好", () => {
  // 自愈本身就明写「只治 unwired 不治 silent」。界面却一直摆着同一颗按钮，
  // 于是用户点下去、什么都没变，只能得出「这按钮坏了」。
  const w = wiringActive({ "/w/s": "silent" }, ["/w/s"]);
  assert.equal(ext.wireBanners(w, OPTS)[0].fixable, false);
});

test("unwired 且够不着（不在工作区 + 全局那份存不住）→ 也不是「一键修复」", () => {
  const w = wiringActive({ "/tmp/probe": "unwired" }, ["/tmp/probe"]);
  assert.equal(ext.wireBanners(w, { folders: ["/w/repo"], globalHookAlive: false })[0].fixable, false);
  // 同一个项目，只要它落在某个打开的工作区里就又能修了（项目级那份平台碰不到）
  const inside = wiringActive({ "/w/repo/sub": "unwired" }, ["/w/repo/sub"]);
  assert.equal(ext.wireBanners(inside, { folders: ["/w/repo"], globalHookAlive: false })[0].fixable, true);
});

test("前缀相同但不是子目录的项目，不算「在工作区里」", () => {
  const w = wiringActive({ "/w/repo-evil": "unwired" }, ["/w/repo-evil"]);
  assert.equal(ext.wireBanners(w, { folders: ["/w/repo"], globalHookAlive: false })[0].fixable, false);
});

test("按钮标签跟着 fixable 变（结构断言：两种情形文案必须不同）", () => {
  const fix = bar(wiringActive({ "/w/u": "unwired" }, ["/w/u"]));
  const why = bar(wiringActive({ "/w/s": "silent" }, ["/w/s"]));
  const label = (html: string) => (html.match(/data-act="fix-perm-hook">([^<]*)</) || [])[1];
  assert.ok(label(fix) && label(why), "两种情形都得有按钮 —— 没得点比点了没反应更糟");
  assert.notEqual(label(fix), label(why), "修不动时还叫「一键修复」就是在承诺做不到的事");
});

test("回执三分支：写了 / 本来就在 / 这次没写", () => {
  const w = wiringActive({ "/w/repo/a": "unwired" }, ["/w/repo/a"]);
  const banners = ext.wireBanners(w, { folders: ["/w/repo"], globalHookAlive: true });
  const base = { banners, projects: w.projects, folders: ["/w/repo"],
                 globalFile: "/h/.claude/settings.json", globalHookAlive: true };
  const wrote = ext.fixReport({ ...base, wrote: ["/w/repo/.claude/settings.local.json"], dryRun: false });
  const noop = ext.fixReport({ ...base, wrote: [], dryRun: false });
  const dry = ext.fixReport({ ...base, wrote: [], dryRun: true });
  // 三种结局必须说出三句不同的话 —— 原来它们落到同一句「已写入 hook 注册」。
  assert.equal(new Set([wrote.headline, noop.headline, dry.headline]).size, 3);
  assert.match(wrote.detail, /settings\.local\.json/, "写了哪个文件要逐个列出来");
});

test("覆盖不到的项目要点名，且全局存不住时把原因说出来", () => {
  const w = wiringActive({ "/tmp/probe": "unwired" }, ["/tmp/probe"]);
  const banners = ext.wireBanners(w, { folders: ["/w/repo"], globalHookAlive: false });
  const rep = ext.fixReport({
    wrote: [], banners, projects: w.projects, folders: ["/w/repo"],
    globalFile: "/h/.claude/settings.json", globalHookAlive: false, dryRun: true,
  });
  assert.match(rep.detail, /\/tmp\/probe/, "覆盖不到的项目必须点名");
  assert.match(rep.detail, /\/h\/\.claude\/settings\.json/, "要说清它只能靠哪份配置");
  // 「写进去几秒就被平台冲掉」这件事 README 里早写了，界面一直不说 —— 这次要说。
  assert.ok(rep.detail.length > 120, "光说覆盖不到、不说为什么，等于没解释");
});

test("silent 的两种成因在回执里分得开", () => {
  const w = wiringActive({ "/w/s1": "silent", "/w/s2": "silent" }, ["/w/s1", "/w/s2"],
    { "/w/s1": { registered_stale: true }, "/w/s2": { registered_stale: false } });
  const banners = ext.wireBanners(w, OPTS);
  const rep = ext.fixReport({ wrote: [], banners, projects: w.projects, folders: [],
    globalFile: "/h/.claude/settings.json", globalHookAlive: true, dryRun: true });
  const i1 = rep.detail.indexOf("/w/s1"), i2 = rep.detail.indexOf("/w/s2");
  assert.ok(i1 >= 0 && i2 >= 0 && i1 !== i2, "路径失效与 python 起不来要分两段说");
});

// ───────────── ⑥ 升级重指：版本号换目录名，旧注册静默失效 ─────────────

test("陈旧的扩展路径被就地重指到当前版本", () => {
  const f = tmpSettings();
  ext.mergeHookInto(f, 'python3 "/ext/cutlet-bro-0.7.31/scripts/session_toast_hook.py"');
  assert.equal(ext.repointStaleHook(f, "/ext/cutlet-bro-0.7.32/scripts/session_toast_hook.py", "/ext/"), true);
  assert.match(JSON.stringify(read(f)), /0\.7\.32/);
  assert.doesNotMatch(JSON.stringify(read(f)), /0\.7\.31/);
});

test("已经是当前版本 → 不写盘（activate 每次都跑，不许空转改用户配置）", () => {
  const f = tmpSettings();
  const cur = "/ext/cutlet-bro-0.7.32/scripts/session_toast_hook.py";
  ext.mergeHookInto(f, `python3 "${cur}"`);
  assert.equal(ext.repointStaleHook(f, cur, "/ext/"), false);
});

test("**没有注册就不写、不新建文件** —— 缺失是平台冲掉的形态，跟着写就是去跑那场赢不了的竞赛", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-wire-")), "settings.json");
  assert.equal(ext.repointStaleHook(f, "/ext/cutlet-bro-0.7.32/scripts/session_toast_hook.py", "/ext/"), false);
  assert.equal(fs.existsSync(f), false, "在无关目录里凭空建配置文件 = 又一件用户没同意的事");
});

test("扩展安装根之外的自定义路径一律不碰（cutletBro.scriptPath 是用户的明确选择）", () => {
  // 而且多窗口下会互掐：设了该配置的窗口与没设的窗口算出的 hookScriptPath 不同，
  // 两边都「重指」就变成每次 activate 互相改回去，且都是静默的。
  const f = tmpSettings();
  ext.mergeHookInto(f, 'python3 "/home/me/hub/demos/cutlet-bro/scripts/session_toast_hook.py"');
  assert.equal(ext.repointStaleHook(f, "/ext/cutlet-bro-0.7.32/scripts/session_toast_hook.py", "/ext/"), false);
  assert.match(JSON.stringify(read(f)), /home\/me\/hub/, "用户指的源码版被改掉了");
});
