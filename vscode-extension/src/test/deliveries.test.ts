// 待你看的交付物：小签与那一段只排版；点击只回传交付ID，宿主用自己这一帧的数据查路径。
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config.columns = [];
const ext = loadExtension();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const dv = require("../deliveries");

const DEST = "C:\\Users\\alice\\Desktop\\ona-workspace\\misc\\样张 v2";
const now = 1_800_000_000;
function item(id: string, extra: Record<string, unknown> = {}) {
  return { id, at: "", at_ts: now - 3600, dest: DEST, name: "样张 v2", files: ["a.png"], file_count: 1, note: "", topic: null,
    batch: null, session: "s1", line: "s1", line_title: "合成线", group: "", group_name: "", source: "session",
    orch_decided: false, replied: false, ended: false, version: 1, ...extra };
}
const block = (items: unknown[], extra: Record<string, unknown> = {}) => ({ pending: items.length, ended: 0, items, warnings: [], ...extra });
const tt = (k: string, v?: Record<string, string | number>) => `${k}${v ? JSON.stringify(v) : ""}`;

test("小签：N为0不画；台账有告警时N为0也画告警图标", () => {
  assert.equal(dv.renderDelivChip(block([]), tt), "");
  assert.match(dv.renderDelivChip(block([item("d-1")]), tt), /data-act="delivToggle"[^>]*>dv\.chip\{&quot;n&quot;:1\}</);
  const bad = dv.renderDelivChip(block([], { warnings: ["台账第3行已跳过：缺少交付ID"] }), tt);
  assert.match(bad, /codicon-warning/);
  assert.doesNotMatch(bad, />dv\.chip\{/);
  assert.equal(dv.renderDelivChip(undefined, tt), "", "未配置（null）不画");
});

test("行上的按钮只带交付ID，落点路径只出现在悬停说明里", () => {
  const html = dv.renderDeliv(block([item("d-1"), item("d-2", { ended: true })]), tt, now);
  const attrs = [...html.matchAll(/ data-[a-z-]+="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(attrs.length > 0);
  for (const a of attrs) assert.ok(!a.includes("ona-workspace"), `data属性里不该有路径：${a}`);
  assert.ok(!/data-link=/.test(html), "不走通用的 data-link → openExternal");
  assert.ok(html.includes("ona-workspace"), "完整路径在悬停说明里");
  assert.match(html, /data-dvsub="ended"/, "已了结线的折进「已结束的线」");
});

test("复制路径：宿主按ID查本帧的落点，不认消息里夹带的路径；认不得的ID什么也不复制", async () => {
  ctl.reset();
  ext.setLastBoard({ usage: null, wsl: null, sessions: [], deliveries: block([item("d-1")]) });
  await ext.handleMessage({ action: "delivCopy", id: "d-1", dest: "C:\\evil", path: "C:\\evil" });
  assert.deepEqual(ctl.clipboard, [DEST]);
  ctl.reset();
  await ext.handleMessage({ action: "delivCopy", id: "d-404", dest: DEST });
  assert.deepEqual(ctl.clipboard, []);
  assert.equal(ctl.infos.length, 1);
});

test("标记：只把本帧认得的ID交给脚本，状态只收 seen / void，工作根取本帧的", async () => {
  const calls: string[][] = [];
  let refreshed = 0;
  ext.setDelivMarkRunner((args: string[]) => { calls.push(args); return Promise.resolve({ ok: true, error: null, n: 1 }); },
    () => { refreshed += 1; });
  ext.setLastBoard({ usage: null, wsl: null, sessions: [], deliveries: block([item("d-1"), item("d-2")]),
    work: { root: "/w/root", items: [] } });
  await ext.handleMessage({ action: "delivMark", ids: ["d-1", "d-x", "d-1", "--deliveries-root=/evil"], state: "seen" });
  assert.deepEqual(calls, [["--deliveries-mark=d-1", "--deliveries-state=seen", "--deliveries-root=/w/root"]]);
  assert.equal(refreshed, 1, "记完刷新一次");
  calls.length = 0;
  await ext.handleMessage({ action: "delivMark", ids: ["d-2"], state: "answered" });
  await ext.handleMessage({ action: "delivMark", ids: ["d-404"], state: "void" });
  assert.deepEqual(calls, [], "已反馈只由编排会话代记；认不得的ID不起脚本");
});

test("一行并了几次送达：按钮带全行ID、组头带全组ID、多文件的行可展开，文件名转义", () => {
  const row = item("d-3", { ids: ["d-3", "d-2", "d-1"], deliveries: 3, files: ["deck.pptx", "<b>x</b>.pdf"], file_count: 25, version: 5 });
  const html = dv.renderDeliv(block([row, item("d-9")]), tt, now);
  assert.match(html, /data-state="seen" data-ids="d-3,d-2,d-1"/);
  assert.match(html, /data-state="void" data-ids="d-3,d-2,d-1"/);
  assert.match(html, /class="dv-btn dv-all"[^>]*data-ids="d-3,d-2,d-1,d-9"/, "组头「都看过了」带全组各行的全部ID");
  assert.match(html, /data-act="delivFiles" data-k="d-3" aria-expanded="false"/);
  assert.match(html, /data-dvfl="d-3"/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;\.pdf/, "文件名进HTML要转义");
  assert.ok(!html.includes("<b>x</b>"));
  assert.match(html, /dv\.filesMore\{&quot;n&quot;:23\}/, "超过列出的文件写还有几个");
  assert.match(html, /dv\.tipTimes\{&quot;n&quot;:3\}/, "悬停写送达几次");
  assert.match(html, /dv\.version\{&quot;n&quot;:5\}/);
  const single = dv.renderDeliv(block([item("d-9")]), tt, now);
  assert.doesNotMatch(single, /delivFiles/, "单文件的行不画展开箭头");
  assert.match(single, /dv-fx0/, "单文件的行留出箭头宽度，目录名对齐");
});

test("复制路径后点「记为看过」：记这一行的全部ID，不只最新一条", async () => {
  ctl.reset();
  const calls: string[][] = [];
  ext.setDelivMarkRunner((args: string[]) => { calls.push(args); return Promise.resolve({ ok: true, error: null, n: 3 }); }, () => {});
  ext.setLastBoard({ usage: null, wsl: null, sessions: [], deliveries: block([item("d-3", { ids: ["d-3", "d-2", "d-1"] })]),
    work: { root: "/w/root", items: [] } });
  ctl.infoPick = 0;
  await ext.handleMessage({ action: "delivCopy", id: "d-3" });
  ctl.reset();
  assert.deepEqual(calls, [["--deliveries-mark=d-3,d-2,d-1", "--deliveries-state=seen", "--deliveries-root=/w/root"]]);
});

test("旧帧没有 ids：退回 [id]；标记只认本帧各行 ids 里的ID", async () => {
  const d = block([item("d-3", { ids: ["d-3", "d-2"] }), item("d-7")]);
  assert.deepEqual(dv.delivIds(d, ["d-2", "d-7", "d-404", "d-3"]), ["d-2", "d-7", "d-3"]);
  assert.match(dv.renderDeliv(block([item("d-7")]), tt, now), /data-state="seen" data-ids="d-7"/);
  const calls: string[][] = [];
  ext.setDelivMarkRunner((args: string[]) => { calls.push(args); return Promise.resolve({ ok: true, error: null, n: 2 }); }, () => {});
  ext.setLastBoard({ usage: null, wsl: null, sessions: [], deliveries: d, work: { root: "/w/root", items: [] } });
  await ext.handleMessage({ action: "delivMark", ids: ["d-3", "d-2"], state: "void" });
  assert.deepEqual(calls, [["--deliveries-mark=d-3,d-2", "--deliveries-state=void", "--deliveries-root=/w/root"]]);
});

test("帧外已结束项仍按原分组折叠，显示索引线标题与简报时刻，旧帧继续可读", () => {
  const fromIndex = item("d-index", { source: "offframe", line_from: "index", ended: true, replied: null,
    line_title: "简报索引中的线标题" });
  const d = block([item("d-live"), fromIndex], { pending: 1, ended: 1, partial: true,
    index: { state: "ok", at: now - 100, resolved: 1 } });
  const html = dv.renderDeliv(d, tt, now);
  const endedStart = html.indexOf('data-dvsub="ended"');
  assert.ok(endedStart > 0);
  assert.ok(!html.slice(0, endedStart).includes('data-dvid="d-index"'));
  const ended = html.slice(endedStart);
  assert.match(ended, /aria-expanded="false"/);
  assert.match(ended, /dv\.grpAway/);
  assert.match(ended, /简报索引中的线标题/);
  assert.match(ended, /data-dvid="d-index"/);
  assert.doesNotMatch(ended, /dv\.replied/);
  assert.ok(html.includes(new Date((now - 100) * 1000).toLocaleString()), "提示里的时间来自index.at");
  assert.match(dv.renderDelivChip(d, tt), /dv\.chip\{&quot;n&quot;:1\}/);
  for (const index of [undefined, null, { state: "absent", at: null, resolved: 0 }, { state: "bad", at: null, resolved: 0 }]) {
    const legacy = dv.renderDeliv(block([item("d-live")], { partial: true, index }), tt, now);
    assert.doesNotMatch(legacy, /Invalid Date|dv\.indexAt|undefined|null/);
  }
});
