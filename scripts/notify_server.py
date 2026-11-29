#!/usr/bin/env python3
"""notify-server —— 把 toast hook 的提醒送进本机浏览器，弹系统通知。

为什么有它：toast hook 原本只在 WSL2 里弹得出来（调 `/mnt/c` 的 powershell）。Ona 容器里
没有 powershell；走反向隧道又要在本机跑 sshd，而 IT 明说不允许（见
docs/guide/ona-reverse-tunnel.md 开头的政策警示）。浏览器的 Notification API 在 Windows 上
弹的就是系统原生通知，本机只需要一个开着的标签页，不用装任何东西。

    session_toast_hook.py --browser-notify → POST /notify → 本服务(127.0.0.1:8127)
        → VS Code 端口转发 → 本机浏览器 http://localhost:8127 → EventSource → new Notification()
                                       或 Chrome 扩展（../notify-extension）→ WebSocket /ws → chrome.notifications

路由：
  GET  /         通知页：请求通知权限、连 /events、收到就弹
  GET  /events   SSE。断线重连时浏览器自动带 Last-Event-ID，补发缓冲里比它新、且不超过
                 REPLAY_WINDOW_S 的事件（服务重启后 id 仍然变大，照样补得上）；第一次连
                 （不带 Last-Event-ID）不补发，免得一打开页面就把旧提醒刷一遍
  GET  /ws       WebSocket，给 Chrome 扩展用：MV3 的后台 service worker 里没有 EventSource，
                 空闲 30 秒还会被关掉，而 WebSocket 上有消息往来能让它一直活着（Chrome 116+）。
                 补发语义同 /events，起点由 `?last=<id>` 给出；扩展发来的 {"type":"diag"} 写进日志
  GET  /extension.zip  打包 ../notify-extension，本机浏览器直接下载，不用反向隧道
  POST /notify   hook 投递 JSON {title, body, tag}，必须带 X-Cutlet-Notify 头
  POST /diag     通知页回报每一步的结果（权限、有没有交给系统、报错），写进 stdout 也就是
                 notify-server.log。弹没弹出来只有那台浏览器知道，排查时读日志就行
  GET  /health   {"ok": true, "service": "cutlet-notify"}

安全边界（都是代码，不是约定）：
  - 只听 127.0.0.1，本机只经 VS Code 自己的端口转发进来。
  - Host 头必须是 localhost / 127.0.0.1 / [::1]：挡 DNS rebinding，别的网站换个域名指过来也读不到 /events。
  - 不发任何 CORS 头，POST 又要求自定义头：网页发这种跨域请求要先预检，本服务不答预检，
    于是别的网站既读不到 /events、也往 /notify 塞不进通知。
  - **WebSocket 不受同源策略管**，任何网页都能连 ws://localhost:8127，Host 头也是对的。
    所以 /ws 只认 Origin 为浏览器扩展（chrome-extension:// / extension://）的握手。
通知内容就是 toast hook 在 WSL 里弹的那两行字（会话标题 · 项目名 / 权限提示原文）。

纯标准库。由 hook 按需拉起（投递失败时 Popen 一个，见 session_toast_hook._push_browser），
也可以手动跑：python3 notify_server.py [--port N]
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import io
import json
import os
import socket
import struct
import sys
import threading
import time
import zipfile
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.get("CUTLET_NOTIFY_PORT", "8127"))
SERVICE = "cutlet-notify"
REPLAY_WINDOW_S = 120   # 断线重连只补这么久以内的；笔记本睡一夜醒来不该连弹几十条
BUFFER_MAX = 50
HEARTBEAT_S = 15        # SSE 注释行保活，顺带让断掉的连接尽早抛 BrokenPipe 退出线程
WS_PING_S = 20          # 比扩展 service worker 的 30 秒空闲上限短
MAX_BODY = 8192
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_EXT_ORIGINS = ("chrome-extension://", "extension://")
EXT_DIR = Path(__file__).resolve().parent.parent / "notify-extension"
_ALLOWED_HOSTS = {"localhost", "127.0.0.1", "[::1]"}

_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>Claude 通知</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font: 15px/1.6 system-ui, "Microsoft YaHei", sans-serif; max-width: 640px; margin: 40px auto; padding: 0 20px; color: #222; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  .muted { color: #666; font-size: 13px; }
  .row { margin: 16px 0; }
  .ok { color: #1a7f37; } .bad { color: #b42318; }
  button { font: inherit; padding: 6px 14px; margin-right: 8px; cursor: pointer; }
  ul { padding-left: 18px; } li { margin: 4px 0; }
</style></head>
<body>
<h1>Claude 通知</h1>
<div class="muted">容器：__HOST__。这个标签页要一直开着，关掉就收不到了。</div>
<div class="row">连接：<span id="conn">连接中…</span></div>
<div class="row">通知权限：<span id="perm"></span></div>
<div class="row">
  <button id="allow" hidden>允许通知</button>
  <button id="test">弹一条试试</button>
</div>
<div class="row" id="result"></div>
<div class="row"><b>最近的提醒</b><ul id="log"><li class="muted">还没有</li></ul></div>
<div class="row muted">不想一直开着这个页面？可以装成 Chrome 扩展：<a href="/extension.zip">下载 claude-notify.zip</a>，
解压到一个不会删的文件夹，在 chrome://extensions 打开「开发者模式」，点「加载未打包的扩展程序」选中解压出来的 claude-notify 文件夹。
装好后关掉这个页面，免得同一条提醒弹两次。</div>
<script>
const $ = id => document.getElementById(id);
const HAS = "Notification" in window;
const TEST = { title: "Claude 通知", body: "能看到这条，就说明通知通了", tag: "test" };
// 每一步都回报给容器（写进 notify-server.log）：弹没弹出来只有这台浏览器知道，
// 回报了，排查时就不用让人对着屏幕一项项念给 agent 听
function diag(stage, extra) {
  const d = Object.assign({ stage, permission: HAS ? Notification.permission : "unsupported",
    secure: window.isSecureContext, iframe: window.top !== window.self,
    visible: document.visibilityState, ua: navigator.userAgent }, extra || {});
  fetch("/diag", { method: "POST", body: JSON.stringify(d),
    headers: { "Content-Type": "application/json", "X-Cutlet-Notify": "1" } }).catch(() => {});
}
function say(msg, ok) { $("result").textContent = msg; $("result").className = "row " + (ok ? "ok" : "bad"); }
function showPerm() {
  const p = HAS ? Notification.permission : "unsupported";
  $("perm").textContent = { granted: "已允许", denied: "被浏览器拦了：点地址栏左边的图标，把通知改成允许，再刷新",
    default: "还没允许", unsupported: "这里用不了网页通知（是不是在 VS Code 里打开的？请用 Edge 或 Chrome 打开）" }[p];
  $("perm").className = p === "granted" ? "ok" : "bad";
  $("allow").hidden = p !== "default";
}
function pop(d, test) {
  if (!HAS || Notification.permission !== "granted") return;
  const k = test ? "test" : "push";
  let n;
  try { n = new Notification(d.title, { body: d.body, tag: d.tag || undefined, renotify: !!d.tag }); }
  catch (e) { diag(k + "-throw", { error: String(e) }); if (test) say("浏览器报错：" + e); return; }
  n.onshow = () => { diag(k + "-shown");
    if (test) say("浏览器已经把通知交给 Windows 了。右下角还是没有的话，是 Windows 拦下了：看「设置 → 系统 → 通知」里浏览器的开关，以及是否开着「勿扰」。", true); };
  n.onerror = () => { diag(k + "-error"); if (test) say("浏览器没能弹出通知。"); };
  n.onclick = () => { window.focus(); n.close(); };
}
function ask() {
  return Notification.requestPermission().then(p => { showPerm(); diag("asked", { result: p }); return p; });
}
function log(d) {
  const ul = $("log");
  if (ul.firstElementChild && ul.firstElementChild.classList.contains("muted")) ul.innerHTML = "";
  const li = document.createElement("li");
  li.textContent = new Date().toLocaleTimeString() + "  " + d.title + "：" + d.body;
  ul.prepend(li);
  while (ul.children.length > 20) ul.lastElementChild.remove();
}
$("allow").onclick = () => ask();
$("test").onclick = () => {
  diag("test-click");
  if (!HAS) { say("这里用不了网页通知，请用 Edge 或 Chrome 打开这个地址。"); return; }
  if (Notification.permission === "granted") { pop(TEST, true); return; }
  if (Notification.permission === "denied") { say("通知被浏览器拦了：点地址栏左边的图标，把通知改成允许，再刷新。改不了的话，多半是公司策略统一关掉了。"); return; }
  ask().then(p => p === "granted" ? pop(TEST, true) : say("没拿到通知权限（" + p + "）。"));
};
showPerm();
diag("load");
const es = new EventSource("/events");
es.onopen = () => { $("conn").textContent = "已连上"; $("conn").className = "ok"; };
es.onerror = () => { $("conn").textContent = "断开了，正在重连（VS Code 断开或容器重启时会这样）"; $("conn").className = "bad"; };
es.addEventListener("notify", e => { const d = JSON.parse(e.data); pop(d); log(d); });
</script>
</body></html>
"""


class Hub:
    """事件缓冲 + 唤醒。id 取毫秒时间戳并保证严格递增：服务重启后新 id 仍比浏览器手里
    的 Last-Event-ID 大，重启后到浏览器重连之间投来的提醒也补得上。"""

    def __init__(self) -> None:
        self.events: deque[tuple[int, float, dict]] = deque(maxlen=BUFFER_MAX)
        self.cond = threading.Condition()
        self._last_id = 0

    @property
    def last_id(self) -> int:
        return self._last_id

    def publish(self, payload: dict) -> int:
        with self.cond:
            eid = max(self._last_id + 1, int(time.time() * 1000))
            self._last_id = eid
            self.events.append((eid, time.time(), payload))
            self.cond.notify_all()
            return eid

    def start(self, last_seen: int) -> tuple[list[tuple[int, dict]], int]:
        """新连接的起点：要补发哪些 + 之后从哪个 id 往后推，在锁里一次取完。

        起点一律是**此刻最新的 id**，不是 last_seen：超出补发窗口的旧事件这里没补，
        起点若停在 last_seen，下一轮 after() 会把它们当新事件推出去。
        """
        now = time.time()
        with self.cond:
            backlog = [(eid, p) for eid, ts, p in self.events
                       if last_seen and eid > last_seen and now - ts <= REPLAY_WINDOW_S]
            return backlog, self._last_id

    def after(self, last_id: int) -> list[tuple[int, dict]]:
        with self.cond:
            return [(eid, p) for eid, _ts, p in self.events if eid > last_id]


def _clip(v, n: int) -> str:
    return str(v if v is not None else "")[:n]


def _log(tag: str, msg: str) -> None:
    print(f"[{tag} {time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}", flush=True)


def _ws_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    """服务端发的帧不加掩码（RFC 6455 §5.1）。"""
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 1 << 16:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return head + payload


def _ws_read(rfile) -> tuple[int, bytes] | None:
    """读一帧客户端发来的（客户端的帧必带掩码）。连接断了或帧太大返回 None。
    不处理分片：扩展只发几十字节的短消息。"""
    head = rfile.read(2)
    if len(head) < 2:
        return None
    opcode, n = head[0] & 0x0F, head[1] & 0x7F
    if n == 126:
        n = struct.unpack("!H", rfile.read(2))[0]
    elif n == 127:
        n = struct.unpack("!Q", rfile.read(8))[0]
    if n > MAX_BODY:
        return None
    mask = rfile.read(4) if head[1] & 0x80 else b""
    data = rfile.read(n)
    if len(data) < n:
        return None
    if mask:
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return opcode, data


def make_handler(hub: Hub):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = SERVICE

        def log_message(self, fmt, *args):  # 别把每次轮询都写进日志
            pass

        def _host_ok(self) -> bool:
            host = (self.headers.get("Host") or "").strip().lower()
            if host.startswith("["):
                name = host.split("]")[0] + "]"
            else:
                name = host.rsplit(":", 1)[0] if ":" in host else host
            return name in _ALLOWED_HOSTS

        def _send(self, code: int, body: bytes = b"", ctype: str = "application/json; charset=utf-8",
                  headers: dict | None = None):
            # 一律回完就关：POST 被拒时请求体还没读，连接留着的话剩下那截会被当成下一个请求解析
            self.close_connection = True
            self.send_response(code)
            if body:
                self.send_header("Content-Type", ctype)
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_GET(self):  # noqa: N802
            if not self._host_ok():
                return self._send(403, b'{"error": "bad host"}')
            path = self.path.split("?", 1)[0]
            if path == "/":
                page = _PAGE.replace("__HOST__", html.escape(socket.gethostname()))
                return self._send(200, page.encode("utf-8"), "text/html; charset=utf-8")
            if path == "/health":
                return self._send(200, json.dumps({"ok": True, "service": SERVICE}).encode())
            if path == "/events":
                return self._stream()
            if path == "/ws":
                return self._websocket()
            if path == "/extension.zip":
                return self._extension_zip()
            return self._send(404, b'{"error": "not found"}')

        def do_POST(self):  # noqa: N802
            if not self._host_ok():
                return self._send(403, b'{"error": "bad host"}')
            path = self.path.split("?", 1)[0]
            if path not in ("/notify", "/diag"):
                return self._send(404, b'{"error": "not found"}')
            if not self.headers.get("X-Cutlet-Notify"):
                return self._send(403, b'{"error": "missing X-Cutlet-Notify"}')
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = -1
            if n <= 0 or n > MAX_BODY:
                return self._send(400, b'{"error": "bad length"}')
            try:
                data = json.loads(self.rfile.read(n))
                if not isinstance(data, dict):
                    raise ValueError("not an object")
            except Exception:
                return self._send(400, b'{"error": "bad json"}')
            if path == "/diag":
                _log("diag", json.dumps(data, ensure_ascii=False))
                return self._send(204)
            try:
                payload = {"title": _clip(data.get("title"), 100) or "Claude",
                           "body": _clip(data.get("body"), 300),
                           "tag": _clip(data.get("tag"), 100)}
            except Exception:
                return self._send(400, b'{"error": "bad json"}')
            hub.publish(payload)
            return self._send(204)

        def _stream(self):
            try:
                last = int(self.headers.get("Last-Event-ID") or 0)
            except ValueError:
                last = 0
            # 首连不补发；重连才补，且只补 REPLAY_WINDOW_S 以内的。
            # 起点必须在回响应头**之前**定下：客户端一收到头就算连上了，之后投来的都得推到
            backlog, last = hub.start(last)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            try:
                self.wfile.write(b"retry: 3000\n\n")
                for eid, p in backlog:
                    self._emit(eid, p)
                self.wfile.flush()
                while True:
                    # wait_for 先在锁内查条件再睡：事件若赶在这之前到，不会白等一轮心跳
                    with hub.cond:
                        hub.cond.wait_for(lambda: hub.last_id > last, HEARTBEAT_S)
                    fresh = hub.after(last)
                    if not fresh:
                        self.wfile.write(b": ping\n\n")
                    for eid, p in fresh:
                        self._emit(eid, p)
                        last = eid
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return

        def _emit(self, eid: int, p: dict) -> None:
            data = json.dumps(p, ensure_ascii=False)
            self.wfile.write(f"id: {eid}\nevent: notify\ndata: {data}\n\n".encode("utf-8"))

        def _websocket(self):
            origin = self.headers.get("Origin") or ""
            key = self.headers.get("Sec-WebSocket-Key") or ""
            if "websocket" not in (self.headers.get("Upgrade") or "").lower() or not key:
                return self._send(400, b'{"error": "not a websocket handshake"}')
            if not origin.startswith(_EXT_ORIGINS):
                return self._send(403, b'{"error": "only browser extensions may connect"}')
            try:
                last = int(parse_qs(urlsplit(self.path).query).get("last", ["0"])[0])
            except ValueError:
                last = 0
            backlog, last = hub.start(last)   # 同 /events：起点在回握手之前定下
            accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode()).digest()).decode()
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.end_headers()
            self.close_connection = True
            _log("ws", f"扩展连上 {origin}")

            lock = threading.Lock()       # 写帧的有两个线程：下面的推送循环、读线程回 pong
            closed = threading.Event()

            def send(payload: bytes, opcode: int = 0x1) -> None:
                with lock:
                    self.wfile.write(_ws_frame(payload, opcode))

            def reader() -> None:
                try:
                    while True:
                        fr = _ws_read(self.rfile)
                        if fr is None or fr[0] == 0x8:      # 断开或 close 帧
                            break
                        if fr[0] == 0x9:                    # ping → pong
                            send(fr[1], 0xA)
                        elif fr[0] == 0x1:
                            self._ws_text(fr[1], origin)
                except Exception:
                    pass
                finally:
                    closed.set()
                    with hub.cond:
                        hub.cond.notify_all()           # 叫醒推送循环，让它退出

            threading.Thread(target=reader, daemon=True).start()
            try:
                for eid, p in backlog:
                    send(self._ws_event(eid, p))
                while not closed.is_set():
                    with hub.cond:
                        hub.cond.wait_for(lambda: hub.last_id > last or closed.is_set(), WS_PING_S)
                    if closed.is_set():
                        break
                    fresh = hub.after(last)
                    if not fresh:
                        send(b'{"type": "ping"}')
                    for eid, p in fresh:
                        send(self._ws_event(eid, p))
                        last = eid
            except OSError:
                pass
            finally:
                closed.set()
                try:
                    send(b"", 0x8)
                except OSError:
                    pass
                _log("ws", f"扩展断开 {origin}")

        @staticmethod
        def _ws_event(eid: int, p: dict) -> bytes:
            return json.dumps({"type": "notify", "id": eid, **p}, ensure_ascii=False).encode("utf-8")

        @staticmethod
        def _ws_text(data: bytes, origin: str) -> None:
            """扩展发来的文本：保活用的 "ping" 直接丢，{"type":"diag"} 写进日志。"""
            try:
                msg = json.loads(data)
            except ValueError:
                return
            if isinstance(msg, dict) and msg.get("type") == "diag":
                _log("diag", json.dumps({**msg, "origin": origin}, ensure_ascii=False))

        def _extension_zip(self):
            if not (EXT_DIR / "manifest.json").is_file():
                return self._send(404, b'{"error": "extension not found"}')
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
                for f in sorted(EXT_DIR.rglob("*")):
                    if f.is_file():
                        z.write(f, f"claude-notify/{f.relative_to(EXT_DIR).as_posix()}")
            return self._send(200, buf.getvalue(), "application/zip",
                              {"Content-Disposition": 'attachment; filename="claude-notify.zip"'})

    return Handler


def make_server(port: int = PORT, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    hub = Hub()
    srv = ThreadingHTTPServer((host, port), make_handler(hub))
    srv.daemon_threads = True
    srv.hub = hub  # type: ignore[attr-defined]  # 测试要看投进来的事件
    return srv


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", type=int, default=PORT)
    args = ap.parse_args(argv)
    try:
        srv = make_server(args.port)
    except OSError as e:
        # 端口被占多半是已经有一个在跑（hook 并发拉起时会撞上），不算错
        print(f"[{SERVICE}] 127.0.0.1:{args.port} 起不来：{e}", file=sys.stderr)
        return 0
    print(f"[{SERVICE}] 听 127.0.0.1:{args.port}，pid={os.getpid()}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
