"""浏览器通知那条链：`notify_server.py` 的投递 / 推送 / 补发 / 三道安全闸，
以及 hook 里的 `_push_browser`。

## 为什么值得测

这条链的失败形态也是「看起来正常」：页面显示已连上，提醒却没弹。
  · 起点定在回响应头之后，浏览器刚连上那一瞬投来的提醒会被当成旧的吞掉；
  · 首连补发会让一打开页面就把旧提醒刷一遍，重连不补发又会丢掉容器重启那几秒的；
  · 安全闸（Host 头 / 自定义头）少一道，别的网站就能读提醒或往里塞。
服务跑在随机端口的线程里，不碰真 8127。

跑法：`pytest demos/cutlet-bro/scripts/test_notify_server.py`
"""

import base64
import http.client
import io
import json
import os
import socket
import struct
import sys
import threading
import time
import zipfile
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import notify_server  # noqa: E402
import session_toast_hook  # noqa: E402


@pytest.fixture
def server():
    srv = notify_server.make_server(port=0)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def _port(srv) -> int:
    return srv.server_address[1]


def _post(srv, payload: dict, headers: dict | None = None) -> int:
    conn = http.client.HTTPConnection("127.0.0.1", _port(srv), timeout=5)
    h = {"Content-Type": "application/json", "X-Cutlet-Notify": "1"}
    if headers is not None:
        h = headers
    conn.request("POST", "/notify", body=json.dumps(payload), headers=h)
    status = conn.getresponse().status
    conn.close()
    return status


def _open_stream(srv, last_id: int | None = None):
    conn = http.client.HTTPConnection("127.0.0.1", _port(srv), timeout=5)
    h = {} if last_id is None else {"Last-Event-ID": str(last_id)}
    conn.request("GET", "/events", headers=h)
    resp = conn.getresponse()
    assert resp.status == 200
    return conn, resp


def _read_event(resp) -> dict:
    ev: dict = {}
    while True:
        raw = resp.readline()
        if not raw:
            raise EOFError("stream closed")
        line = raw.decode("utf-8").rstrip("\n")
        if line == "":
            if "data" in ev:
                ev["data"] = json.loads(ev["data"])
                return ev
            ev = {}
        elif not line.startswith(":"):
            k, _, v = line.partition(": ")
            ev[k] = v


def test_live_event_reaches_open_stream(server):
    conn, resp = _open_stream(server)
    assert _post(server, {"title": "Claude 跑完了", "body": "会话 · 项目", "tag": "s1"}) == 204
    ev = _read_event(resp)
    assert ev["event"] == "notify"
    assert ev["data"] == {"title": "Claude 跑完了", "body": "会话 · 项目", "tag": "s1"}
    conn.close()


def test_first_connect_does_not_replay_old_events(server):
    _post(server, {"title": "旧的", "body": "", "tag": ""})
    conn, resp = _open_stream(server)
    _post(server, {"title": "新的", "body": "", "tag": ""})
    assert _read_event(resp)["data"]["title"] == "新的"
    conn.close()


def test_reconnect_replays_missed_events(server):
    """浏览器断线重连会带 Last-Event-ID；服务重启后的新 id 仍然更大，同样补得上。"""
    _post(server, {"title": "断线时投来的", "body": "", "tag": ""})
    conn, resp = _open_stream(server, last_id=1)
    assert _read_event(resp)["data"]["title"] == "断线时投来的"
    conn.close()


def test_replay_skips_events_older_than_window(server, monkeypatch):
    monkeypatch.setattr(notify_server, "REPLAY_WINDOW_S", -1)
    _post(server, {"title": "太旧了", "body": "", "tag": ""})
    conn, resp = _open_stream(server, last_id=1)
    _post(server, {"title": "新的", "body": "", "tag": ""})
    assert _read_event(resp)["data"]["title"] == "新的"
    conn.close()


def test_post_without_custom_header_is_rejected(server):
    """网页发不出带自定义头的跨域请求（要先预检，本服务不答），靠这一道挡别的网站塞通知。"""
    assert _post(server, {"title": "x"}, headers={"Content-Type": "application/json"}) == 403
    assert len(server.hub.events) == 0


def test_foreign_host_header_is_rejected(server):
    """DNS rebinding：别的域名解析到 127.0.0.1 后来读 /events，Host 头会露馅。"""
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("GET", "/health", headers={"Host": "evil.example:8127"})
    assert conn.getresponse().status == 403
    conn.close()
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("GET", "/health", headers={"Host": "localhost:9999"})
    r = conn.getresponse()
    assert r.status == 200
    assert json.loads(r.read())["service"] == "cutlet-notify"
    conn.close()


def test_page_has_no_cors_header(server):
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("GET", "/", headers={"Origin": "https://evil.example"})
    r = conn.getresponse()
    assert r.status == 200
    assert r.getheader("Access-Control-Allow-Origin") is None
    assert "Notification" in r.read().decode("utf-8")
    conn.close()


def test_hook_push_browser_delivers(server, monkeypatch):
    monkeypatch.setattr(session_toast_hook, "NOTIFY_PORT", _port(server))
    session_toast_hook._push_browser("Claude 需要你", "要用 Bash", "sess-1")
    (_, _, payload), = server.hub.events
    assert payload == {"title": "Claude 需要你", "body": "要用 Bash", "tag": "sess-1"}


def test_diag_is_logged_and_needs_custom_header(server, capsys):
    """通知页把每一步回报到 /diag，排查时读日志，不用让人对着屏幕念。"""
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("POST", "/diag", body=json.dumps({"stage": "test-shown", "permission": "granted"}),
                 headers={"Content-Type": "application/json", "X-Cutlet-Notify": "1"})
    assert conn.getresponse().status == 204
    conn.close()
    assert '"stage": "test-shown"' in capsys.readouterr().out
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("POST", "/diag", body="{}", headers={"Content-Type": "application/json"})
    assert conn.getresponse().status == 403
    conn.close()
    assert len(server.hub.events) == 0


# ── Chrome 扩展那条路：WebSocket /ws 与 /extension.zip ──

def _ws_connect(srv, origin="chrome-extension://abcdefgh", last=None):
    s = socket.create_connection(("127.0.0.1", _port(srv)), timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    path = "/ws" + (f"?last={last}" if last is not None else "")
    req = (f"GET {path} HTTP/1.1\r\nHost: localhost:8127\r\nUpgrade: websocket\r\n"
           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n")
    if origin:
        req += f"Origin: {origin}\r\n"
    s.sendall((req + "\r\n").encode())
    f = s.makefile("rb")
    status = int(f.readline().split()[1])
    while f.readline() not in (b"\r\n", b""):
        pass
    return s, f, status


def _ws_recv(f) -> dict:
    """读到第一条不是 ping 的文本帧（服务端的帧不带掩码）。"""
    while True:
        b0, b1 = f.read(2)
        n = b1 & 0x7F
        if n == 126:
            n = struct.unpack("!H", f.read(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", f.read(8))[0]
        data = f.read(n)
        if b0 & 0x0F == 0x1:
            msg = json.loads(data)
            if msg.get("type") != "ping":
                return msg


def _ws_send(s, text: str) -> None:
    payload, mask = text.encode("utf-8"), os.urandom(4)
    s.sendall(struct.pack("!BB", 0x81, 0x80 | len(payload)) + mask
              + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))


def test_ws_only_accepts_extension_origins(server):
    """WebSocket 不受同源策略管：不查 Origin，任何网页都能连 ws://localhost:8127 读提醒。"""
    for origin in ("https://evil.example", "http://localhost:8127", None):
        s, _f, status = _ws_connect(server, origin=origin)
        assert status == 403, origin
        s.close()


def test_ws_pushes_live_events(server):
    s, f, status = _ws_connect(server)
    assert status == 101
    _post(server, {"title": "Claude 跑完了", "body": "会话 · 项目", "tag": "s1"})
    msg = _ws_recv(f)
    assert msg["type"] == "notify" and isinstance(msg["id"], int)
    assert (msg["title"], msg["body"], msg["tag"]) == ("Claude 跑完了", "会话 · 项目", "s1")
    s.close()


def test_ws_reconnect_replays_missed_events(server):
    """扩展把收到的最后一个 id 存在 chrome.storage，重连时用 ?last= 带回来。"""
    _post(server, {"title": "断线时投来的", "body": "", "tag": ""})
    s, f, status = _ws_connect(server, last=1)
    assert status == 101
    assert _ws_recv(f)["title"] == "断线时投来的"
    s.close()


def test_ws_diag_from_extension_is_logged(server, capsys):
    s, _f, _status = _ws_connect(server)
    _ws_send(s, "ping")
    _ws_send(s, json.dumps({"type": "diag", "stage": "ext-notify-shown"}))
    out = ""
    for _ in range(40):
        out += capsys.readouterr().out
        if "ext-notify-shown" in out:
            break
        time.sleep(0.05)
    assert "ext-notify-shown" in out and "chrome-extension://abcdefgh" in out
    s.close()


def test_extension_zip_is_loadable(server):
    conn = http.client.HTTPConnection("127.0.0.1", _port(server), timeout=5)
    conn.request("GET", "/extension.zip")
    r = conn.getresponse()
    assert r.status == 200
    z = zipfile.ZipFile(io.BytesIO(r.read()))
    conn.close()
    names = set(z.namelist())
    m = json.loads(z.read("claude-notify/manifest.json"))
    assert m["manifest_version"] == 3
    assert f"claude-notify/{m['background']['service_worker']}" in names
    assert all(f"claude-notify/{v}" in names for v in m["icons"].values())
    # host_permissions 只认 http / https / file / *；写成 ws:// 的话 Chrome 直接拒绝加载整个扩展
    assert all(p.split("://")[0] in ("http", "https", "file", "*") for p in m.get("host_permissions", []))
