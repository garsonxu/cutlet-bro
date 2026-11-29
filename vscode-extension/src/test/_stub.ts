// `vscode` 模块的测试替身 —— **全项目只此一份**。
//
// 为什么需要它：`vscode` 是编辑器在运行时注入的模块，普通 node 进程里
// `require("vscode")` 必然 MODULE_NOT_FOUND。要在 node 里测扩展的 provider，
// 只能在模块解析这一层撒谎。
//
// **调用顺序是硬约束**：被测模块的 `PROJECTS_DIR` / `SPAWN_FLAG_DIR` 是模块级
// const，在 require 那一刻就求值了。所以每个测试文件必须
//   ① makeHome()（设 HOME/USERPROFILE） → ② installVscodeStub() → ③ 才 require 被测模块
// 且第 ③ 步**必须用 `require()` 不能用 `import`** —— TS 编译到 commonjs 时会把所有
// import 提到文件顶部，会在 ①② 之前执行。类型用 `import type` 拿（完全擦除，无运行时）。
//
// node:test 默认每个测试文件跑在独立子进程里，所以不同文件设不同 HOME 不会互相污染。

import * as Module from "module";

/** 测试里对替身的控制面。改 `roots` 就改了 workspaceFolders，改完下一次调用即生效。 */
export interface VscodeStub {
  /** 当前工作区根目录列表。直接赋值即可改变被测代码看到的工作区。 */
  roots: string[];
  /** `getConfiguration("cutletBro").get(key)` 的返回值来源。 */
  config: Record<string, unknown>;
  /** 记录所有 showWarningMessage 调用 —— 弹窗类断言直接读它。 */
  warnings: Array<{ message: string; actions: string[] }>;
  /** 记录所有 showErrorMessage 调用，形状同 warnings（PAT 红档提醒走错误级）。 */
  errors: Array<{ message: string; actions: string[] }>;
  /** 记录所有 executeCommand 调用，**连 args 一起记**。
   *  只记命令名的话，`setContext` 这种「信息全在参数里」的命令等于什么都没断言到
   *  —— key 和写进去的 boolean 都在 args 上。 */
  commands: Array<{ cmd: string; args: unknown[] }>;
  /** quick-pick：`picks` 是每次调用收到的条目（供断言菜单构成），
   *  `pickAnswer` 决定替身"选中"哪一条（按 label 子串匹配，null=用户取消）。 */
  picks: Array<Array<{ label: string; description?: string }>>;
  pickAnswer: string | null;
  /** `createQuickPick` 造出来的选单（0.46.0「待接手」下拉）：生产代码设的字段原样留着；`accept(i)` 模拟选中第 i 行并回车，
   *  `trigger(i, b)` 模拟点第 i 行的第 b 个行尾按钮。`shown` / `hidden` / `disposed` 记生命周期。 */
  quickPicks: FakeQuickPick[];
  /** `vscode.env.language`。默认 "en" —— 断言别依赖中文文案，改措辞不该让测试红。 */
  language: string;
  /** `vscode.window.tabGroups.all` 的来源（0.10.0：认 tab 用）。`input` 用 `new TabInputWebview(viewType)`
   *  造，才过得了生产代码里的 `instanceof`。 */
  tabGroups: Array<{ isActive: boolean; tabs: Array<{ label: string; isActive: boolean; input: unknown }> }>;
  /** 所有 OutputChannel.appendLine 写下的行（远端日志 rlog 等），按调用顺序。 */
  logs: string[];
  /** `createWebviewPanel` 造出来的编辑器标签页（0.14.0 会话图）：页面、发给页面的消息、reveal 次数；
   *  `receive` 模拟页面发回来的消息，`dispose` 模拟用户关掉标签页。 */
  panels: FakePanel[];
  /** `env.openExternal` 收到的链接（0.45.0：here 行照旧走它，away 行不该走它）。 */
  opened: string[];
  /** `showInformationMessage` 的文案，按调用顺序。 */
  infos: string[];
  /** `showInformationMessage` 带按钮时选第几个（0起）；null 表示关掉提示、什么也不选。reset 时回到 null。 */
  infoPick: number | null;
  /** `env.clipboard.writeText` 收到的文本，按调用顺序（0.69.0：交付物的「复制路径」）。 */
  clipboard: string[];
  /** 工作区文件夹 uri 的 scheme。默认 "file"；设成 "vscode-remote" 测远端窗口的 Uri 取法。 */
  scheme: string;
  /** `vscode.env.sessionId`（交接文件的 from）。 */
  sessionId: string;
  /** `window.showTextDocument` 打开的文件（0.47.0 待决文件定位到一件）：路径、选项，以及返回的编辑器替身
   *  （`selection` 是生产代码设的，`revealed` 记 revealRange 的范围与方式）。文件的行数取 `docLines`。 */
  docs: Array<{ path: string; opts: unknown; editor: FakeEditor }>;
  docLines: number;
  /** 这些命令的 `executeCommand` 照样记下、但返回 rejected promise（测「官方命令出错退回深链」）。 */
  rejectCommands: string[];
  /** 清空记录（roots / config 不动）。 */
  reset(): void;
  /** 还原 Module._load，恢复真实模块解析。 */
  restore(): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface FakeQuickPick { [k: string]: any;
  items: any[]; selectedItems: any[]; shown: boolean; hidden: boolean; disposed: boolean;
  accept(i: number): void; trigger(i: number, b?: number): void }

// Node 内部会拿 symbol 和这几个字符串键去探测对象（util.inspect、await 判定、
// 结构化克隆等）。这些探测**不是**「被测代码用了没实现的 API」，不能报错。
const PROBE_KEYS = new Set(["then", "inspect", "constructor", "toJSON", "nodeType"]);

/** 未声明的属性一律显式报错，而不是返回 undefined。
 *
 *  §10③「有无硬编码枚举漏长尾」：替身本质是一张手写白名单，生产代码用到第 N+1 个
 *  API 时，默认行为是 `undefined is not a function` —— 那个报错不会告诉任何人
 *  「是替身缺东西」。Proxy 兜底把它变成一句能照着做的话。 */
function strict<T extends object>(ns: string, impl: T): T {
  return new Proxy(impl, {
    get(target, prop, recv) {
      if (prop in target) return Reflect.get(target, prop, recv);
      if (typeof prop === "symbol" || PROBE_KEYS.has(String(prop))) return undefined;
      throw new Error(
        `vscode 替身缺 ${ns}.${String(prop)} —— 被测代码用到了 stub 没实现的 API。` +
        `去 src/test/_stub.ts 补一个，别在测试文件里就地打补丁（那会让白名单散成 N 份）。`,
      );
    },
  });
}

export interface FakeEditor {
  document: { lineCount: number };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  selection: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  revealed: Array<{ range: any; type: unknown }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  revealRange(range: any, type?: unknown): void;
}

/** `Position` / `Range` / `Selection` 的替身：只存构造参数，测试按 line / character 断言。 */
class FakePosition { constructor(public line: number, public character: number) {} }
class FakeRange {
  start: FakePosition; end: FakePosition;
  constructor(a: FakePosition | number, b: FakePosition | number, c?: number, d?: number) {
    if (typeof a === "number") { this.start = new FakePosition(a, b as number); this.end = new FakePosition(c ?? a, d ?? (b as number)); }
    else { this.start = a; this.end = b as FakePosition; }
  }
}
class FakeSelection extends FakeRange {
  get anchor() { return this.start; }
  get active() { return this.end; }
}

export interface FakePanel {
  viewType: string;
  title: string;
  html: string;
  posted: unknown[];
  revealed: number;
  visible: boolean;
  receive(msg: unknown): unknown;
  dispose(): void;
}

/** `vscode.TabInputWebview` 的替身：只带生产代码读的那一个字段。测试里造 tab 用它。 */
export class TabInputWebview {
  constructor(public readonly viewType: string) {}
}

/** 工作区文件夹 / `Uri.file` 造出来的 uri：带生产代码读的 scheme、authority、path、fsPath 和 `with()`。 */
interface FakeUri { scheme: string; authority: string; path: string; fsPath: string; with(c: { path?: string }): FakeUri; toString(): string }
function fakeUri(scheme: string, p: string): FakeUri {
  const authority = scheme === "file" ? "" : "ssh-remote+stub";
  return {
    scheme, authority, path: p, fsPath: p,
    with: (c) => fakeUri(scheme, c.path ?? p),
    toString: () => `${scheme}://${authority}${p}`,
  };
}

/** 装上替身。返回控制面；测试结束不必手动 restore（子进程退出即还原），
 *  但同一进程内要测「没有替身时的行为」时可以调。 */
export function installVscodeStub(): VscodeStub {
  const ctl: VscodeStub = {
    roots: [],
    config: {},
    warnings: [],
    errors: [],
    commands: [],
    language: "en",
    tabGroups: [],
    picks: [],
    pickAnswer: null,
    quickPicks: [],
    logs: [],
    panels: [],
    opened: [],
    infos: [],
    infoPick: null,
    clipboard: [],
    scheme: "file",
    sessionId: "stub-window",
    docs: [],
    docLines: 1000,
    rejectCommands: [],
    reset() {
      ctl.warnings.length = 0; ctl.errors.length = 0; ctl.commands.length = 0; ctl.picks.length = 0; ctl.logs.length = 0; ctl.quickPicks.length = 0;
      ctl.opened.length = 0; ctl.infos.length = 0; ctl.docs.length = 0; ctl.clipboard.length = 0; ctl.infoPick = null;
    },
    restore() { (Module as unknown as { _load: unknown })._load = original; },
  };

  const fake = {
    window: strict("window", {
      showWarningMessage: (message: string, ...actions: string[]) => {
        ctl.warnings.push({ message, actions });
        return Promise.resolve(undefined);   // 没人点按钮
      },
      showInformationMessage: (message: string, ...items: string[]) => {
        ctl.infos.push(message);
        return Promise.resolve(ctl.infoPick === null ? undefined : items[ctl.infoPick]);
      },
      showErrorMessage: (message: string, ...actions: string[]) => {
        ctl.errors.push({ message, actions });
        return Promise.resolve(undefined);
      },
      showTextDocument: (uri: { fsPath: string }, opts?: unknown) => {
        const editor: FakeEditor = {
          document: { lineCount: ctl.docLines }, selection: undefined, revealed: [],
          revealRange(range, type) { editor.revealed.push({ range, type }); },
        };
        ctl.docs.push({ path: uri.fsPath, opts, editor });
        return Promise.resolve(editor);
      },
      createOutputChannel: () => ({
        appendLine: (line: string) => { ctl.logs.push(line); },
        append: (text: string) => { ctl.logs.push(text); },
        show: () => undefined,
        dispose: () => undefined,
      }),
      registerWebviewViewProvider: () => ({ dispose() { /* noop */ } }),
      createWebviewPanel: (viewType: string, title: string) => {
        let onMsg: ((m: unknown) => unknown) | undefined;
        let onDispose: (() => void) | undefined;
        const p: FakePanel = {
          viewType, title, html: "", posted: [], revealed: 0, visible: true,
          receive: (m) => onMsg?.(m),
          dispose: () => onDispose?.(),
        };
        ctl.panels.push(p);
        return {
          webview: {
            get html() { return p.html; },
            set html(v: string) { p.html = v; },
            postMessage: (m: unknown) => { p.posted.push(m); return Promise.resolve(true); },
            onDidReceiveMessage: (f: (m: unknown) => unknown) => { onMsg = f; return { dispose() { /* noop */ } }; },
          },
          get visible() { return p.visible; },
          reveal: () => { p.revealed++; },
          onDidDispose: (f: () => void) => { onDispose = f; return { dispose() { /* noop */ } }; },
        };
      },
      tabGroups: strict("window.tabGroups", {
        get all() { return ctl.tabGroups; },
        onDidChangeTabs: () => ({ dispose() { /* noop */ } }),
        onDidChangeTabGroups: () => ({ dispose() { /* noop */ } }),
      }),
      // quick-pick 替身。**必须能断言菜单内容**：「更多」菜单是删除动作在前端的
      // 唯一闸（行内那颗按钮已移进来），没有替身就一条断言都写不了。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createQuickPick: () => {
        const on: Record<string, Array<(e?: unknown) => void>> = { accept: [], button: [], hide: [] };
        const fire = (k: string, e?: unknown) => on[k].forEach((f) => f(e));
        const qp: FakeQuickPick = {
          items: [], selectedItems: [], shown: false, hidden: false, disposed: false,
          onDidAccept: (f: () => void) => { on.accept.push(f); return { dispose() { /* noop */ } }; },
          onDidTriggerItemButton: (f: (e: unknown) => void) => { on.button.push(f); return { dispose() { /* noop */ } }; },
          onDidHide: (f: () => void) => { on.hide.push(f); return { dispose() { /* noop */ } }; },
          show: () => { qp.shown = true; },
          hide: () => { if (!qp.hidden) { qp.hidden = true; fire("hide"); } },
          dispose: () => { qp.disposed = true; },
          accept: (i: number) => { qp.selectedItems = [qp.items[i]]; fire("accept"); },
          trigger: (i: number, b = 0) => fire("button", { item: qp.items[i], button: qp.items[i].buttons[b] }),
        };
        ctl.quickPicks.push(qp);
        return qp;
      },
      showQuickPick: (items: any[]) => {
        ctl.picks.push(items.map((i) => ({ label: i.label, description: i.description })));
        const want = ctl.pickAnswer;
        return Promise.resolve(want == null ? undefined
          : items.find((i) => String(i.label).includes(want)));
      },
    }),
    workspace: strict("workspace", {
      // 多根工作区的 .code-workspace 文件（0.15.0 open-tabs 文件名用它）。替身只模拟单文件夹窗口：没有
      get workspaceFile() { return undefined; },
      get workspaceFolders() {
        return ctl.roots.length
          ? ctl.roots.map((p) => ({ uri: fakeUri(ctl.scheme, p) }))
          : undefined;      // 真 API 在没有工作区时返回 undefined，不是空数组
      },
      getConfiguration: () => ({
        get: (key: string) => ctl.config[key],
        // 真 API 的 inspect 分层给值；替身只认「用户设过没有」：键在 ctl.config 里就当用户层设过。
        // remoteTop() 靠它区分「没设过（远端用 60）」与「设过（跟随本机）」。
        inspect: (key: string) => (key in ctl.config ? { key, globalValue: ctl.config[key] } : { key }),
      }),
    }),
    commands: strict("commands", {
      executeCommand: (cmd: string, ...args: unknown[]) => {
        ctl.commands.push({ cmd, args });
        return ctl.rejectCommands.includes(cmd)
          ? Promise.reject(new Error(`stub: ${cmd} rejected`))
          : Promise.resolve(undefined);
      },
      registerCommand: () => ({ dispose() { /* noop */ } }),
    }),
    Uri: strict("Uri", {
      joinPath: (...parts: unknown[]) => ({ fsPath: parts.join("/") }),
      file: (p: string) => fakeUri("file", p),
      parse: (s: string) => ({ toString: () => s, fsPath: s }),
    }),
    // `vscode.env.language` —— extension.ts 的 lang() 读它决定中/英文案。
    // 没有它的话 renderRow → t() → lang() 直接 TypeError（fake 不是 strict Proxy，
    // `fake.env` 返回 undefined、再 `.language` 就炸），而且报错完全看不出是替身缺东西。
    // 默认给 "en"：**测试断言不该依赖中文文案**（改一句措辞不该让测试红）。
    env: strict("env", {
      get language() { return ctl.language ?? "en"; },
      get sessionId() { return ctl.sessionId; },
      openExternal: (u: { toString(): string }) => { ctl.opened.push(String(u)); return Promise.resolve(true); },
      clipboard: { writeText: (s: string) => { ctl.clipboard.push(s); return Promise.resolve(); } },
    }),
    EventEmitter: class { event = () => ({ dispose() { /* noop */ } }); fire() { /* noop */ } },
    // 认 tab 时生产代码用 `tab.input instanceof vscode.TabInputWebview` 识别 Claude 的面板。
    TabInputWebview: TabInputWebview,
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    // 「待接手」下拉（0.46.0）每行的图标与行尾按钮要 new 它；只存构造参数，测试按字段断言
    ThemeIcon: class { constructor(public id: string, public color?: unknown) {} },
    ThemeColor: class { constructor(public id: string) {} },   // 状态栏的告警底色
    // 待决文件定位到一件（0.47.0）：光标与视野
    Position: FakePosition,
    Range: FakeRange,
    Selection: FakeSelection,
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
  };

  // `Module._load` 是 Node 的私有 API，`@types/node` 不声明它 —— 这是全项目**唯一**
  // 一处 `as any` 逃逸，刻意集中在这里，别扩散到测试文件里。
  // 替代方案（loader hooks / require.cache 预填）都更绕，且对 commonjs 不如这个直接。
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const mod = Module as any;
  const original = mod._load;
  mod._load = function (request: string, ...rest: unknown[]) {
    if (request === "vscode") return fake;
    return original.apply(this, [request, ...rest]);
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */

  return ctl;
}
