// Claude Notify：把 Ona 容器里 notify_server.py 推来的提醒弹成系统通知，不用开着网页。
//
// 为什么用 WebSocket：MV3 的后台 service worker 里没有 EventSource，空闲约 30 秒就被关掉；
// Chrome 116 起，WebSocket 上有消息往来能让它一直活着，所以每 20 秒发一次 ping。
// 连接断了（VS Code 断开、容器重启）就等下一次 alarm（30 秒一次）重连；
// 断线期间错过的提醒靠 lastId 让服务端补发（只补两分钟以内的）。
//
// 界面文字一律英文（docs/ops/bilingual-policy.md §3）；通知正文来自 hook，原样显示。

const PORT = 8127;
const BASE = `localhost:${PORT}`;
const PING_MS = 20000;
const DIAG_EVERY_MS = 10 * 60 * 1000;

let ws = null;
let pingTimer = null;
let connecting = false;

function setStatus(connected) {
  chrome.action.setBadgeText({ text: connected ? "" : "off" });
  chrome.action.setBadgeBackgroundColor({ color: "#8a8a8a" });
  chrome.action.setTitle({
    title: connected
      ? "Claude Notify: connected. Click to send a test notification."
      : "Claude Notify: not connected. Is VS Code connected to Ona, and is notify_server.py running?",
  });
}

function report(stage, extra = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "diag", stage, ...extra }));
}

// WebSocket 连不上、普通 HTTP 却通：多半是浏览器拦了扩展的 WebSocket。
// 这时只能走 HTTP 把情况写进服务端日志，限 10 分钟一次，免得每 30 秒刷一行。
async function reportWsBlocked() {
  const { lastDiag = 0 } = await chrome.storage.local.get("lastDiag");
  if (Date.now() - lastDiag < DIAG_EVERY_MS) return;
  try {
    const r = await fetch(`http://${BASE}/health`);
    if (!r.ok) return;
    await chrome.storage.local.set({ lastDiag: Date.now() });
    await fetch(`http://${BASE}/diag`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cutlet-Notify": "1" },
      body: JSON.stringify({ stage: "ext-ws-failed-http-ok", ua: navigator.userAgent }),
    });
  } catch {
    // 服务本身就够不着（VS Code 没连 Ona），没什么可报的
  }
}

async function connect() {
  if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) return;
  connecting = true;
  try {
    const { lastId = 0 } = await chrome.storage.local.get("lastId");
    const sock = new WebSocket(`ws://${BASE}/ws?last=${lastId}`);
    let opened = false;
    ws = sock;
    sock.onopen = () => {
      opened = true;
      setStatus(true);
      pingTimer = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send("ping"), PING_MS);
      report("ext-connected", { version: chrome.runtime.getManifest().version });
    };
    sock.onmessage = (e) => onMessage(e.data);
    sock.onclose = () => {
      clearInterval(pingTimer);
      pingTimer = null;
      if (ws === sock) ws = null;
      setStatus(false);
      if (!opened) reportWsBlocked();
    };
  } finally {
    connecting = false;
  }
}

async function onMessage(raw) {
  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    return;
  }
  if (d.type !== "notify") return;
  await chrome.storage.local.set({ lastId: d.id });
  show(d.title, d.body, `claude-${d.id}`);
}

function show(title, body, id) {
  chrome.notifications.create(
    id,
    { type: "basic", iconUrl: "icon128.png", title: title || "Claude", message: body || title || "Claude", priority: 2 },
    () => {
      const err = chrome.runtime.lastError;
      report(err ? "ext-notify-error" : "ext-notify-shown", err ? { error: err.message } : {});
    },
  );
}

chrome.notifications.onClicked.addListener((id) => chrome.notifications.clear(id));

// 点工具栏图标：弹一条测试通知。装完先点它，确认 Windows 这一层放行
chrome.action.onClicked.addListener(() => {
  const ok = ws && ws.readyState === WebSocket.OPEN;
  show(
    "Claude Notify",
    ok
      ? "Notifications work. Alerts from your Ona container will look like this."
      : "Notifications work, but the extension is not connected. Is VS Code connected to Ona?",
    `test-${Date.now()}`,
  );
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "reconnect") connect();
});
// 已有就不重建：每次 service worker 醒来都 create 会把计时一再往后推
chrome.alarms.get("reconnect").then((a) => a || chrome.alarms.create("reconnect", { periodInMinutes: 0.5 }));
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
setStatus(false);
connect();
