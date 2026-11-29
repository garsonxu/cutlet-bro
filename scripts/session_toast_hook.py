#!/usr/bin/env python3
"""session-board toast hook —— Stop / Notification 复用：会话跑完或需介入时弹 Windows toast。

背景：VSCode 并行多会话，顶部 tab 卡片看不出哪个停了/卡住。本 hook 在会话 Stop（停下
等你接管）或 Notification（要权限/空闲提醒）时，WSL 调 powershell 弹原生 WinRT toast，
把你叫回那个会话。看板（session_board.py）是 pull 总览，本 hook 是 push 警报，互补。

注册（个人配置，进 ~/.claude/settings.json 的 hooks.Stop[] / hooks.Notification[]，
不进 宿主仓库——见 demos/cutlet-bro/README.md）：
    { "type": "command", "command": "python3 <宿主仓库>/demos/cutlet-bro/scripts/session_toast_hook.py" }
两类 hook 指同一脚本，按 hook_event_name 分支。

输入（stdin JSON）：session_id / transcript_path / cwd / hook_event_name；
  Stop 额外有 stop_hook_active（true 时直接退出防循环）；Notification 有 message。
输出：无。永远 exit 0，fail-open——hook 自身的 bug 不该卡住 Claude 主流程。
副作用：每次被调用（任何事件）都往 `~/.config/session-board/hook-alive/<cwd>.json` 落一次
  心跳，看板拿它判「等授权这条链在这个项目上通不通」——没接线时才好明说，而不是
  继续把卡在权限的会话渲染成绿色。见 session_state 的「接线体检」一节。

toast 标题/正文经环境变量注入 PowerShell（$env:TOAST_TITLE / $env:TOAST_BODY），不字符串
拼接进 PS 脚本——slug/message 含引号或特殊字符会破坏脚本或注入。

`--browser-notify`：同样的标题/正文再投一份给 notify_server.py，由本机浏览器弹系统通知。
给 Ona 容器用的（那里没有 powershell）；弹不弹、弹什么的判断与 WSL toast 是同一份。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

# 复用看板的状态机拿 slug（触发时 cwd 不在 宿主仓库，靠脚本自身路径 import）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

POWERSHELL = "/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe"
NOTIFY_PORT = int(os.environ.get("CUTLET_NOTIFY_PORT", "8127"))

# 原生 WinRT toast，不依赖 BurntToast。标题/正文从 $env: 读，不拼接。
_PS_TOAST = r'''
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
$tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(
        [Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$t = $tpl.GetElementsByTagName("text")
$t.Item(0).AppendChild($tpl.CreateTextNode($env:TOAST_TITLE)) | Out-Null
$t.Item(1).AppendChild($tpl.CreateTextNode($env:TOAST_BODY)) | Out-Null
$toast = [Windows.UI.Notifications.ToastNotification]::new($tpl)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Claude Code").Show($toast)
'''


def _fire_toast(title: str, body: str) -> None:
    """调 powershell 弹 toast。任何失败静默吞掉（fail-open）。"""
    try:
        subprocess.run(
            [POWERSHELL, "-NoProfile", "-Command", _PS_TOAST],
            env={**os.environ, "TOAST_TITLE": title, "TOAST_BODY": body},
            timeout=10, check=False,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except Exception:
        pass


def _post_notify(payload: bytes) -> bool:
    import urllib.request
    req = urllib.request.Request(
        f"http://127.0.0.1:{NOTIFY_PORT}/notify", data=payload, method="POST",
        headers={"Content-Type": "application/json", "X-Cutlet-Notify": "1"})
    try:
        with urllib.request.urlopen(req, timeout=1) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


def _push_browser(title: str, body: str, tag: str) -> None:
    """投给 notify_server（本机浏览器弹通知）。fail-open。

    投不进去多半是服务没在跑（容器重启过）：拉起一个、等它开始监听再投一次，最多等约
    1.5 秒。服务在跑时就是一次本机 HTTP 往返。不先查 pidfile，是因为这次 POST 本身就是
    判活，再查一遍只多一步。端口被别的程序占着时新拉的那个会起不来自己退出，这里照样
    静默放弃。
    """
    try:
        payload = json.dumps({"title": title, "body": body, "tag": tag}).encode("utf-8")
        if _post_notify(payload):
            return
        import time
        from pathlib import Path
        state = Path.home() / ".config" / "session-board"
        state.mkdir(parents=True, exist_ok=True)
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "notify_server.py")
        with open(state / "notify-server.log", "ab") as log:
            subprocess.Popen([sys.executable, script], stdin=subprocess.DEVNULL,
                             stdout=log, stderr=log, start_new_session=True)
        for _ in range(10):
            time.sleep(0.15)
            if _post_notify(payload):
                return
    except Exception:
        pass


def _title_for(transcript_path: str, cwd: str) -> str:
    """会话标识：用 SessionInfo.title（customTitle>aiTitle>slug>会话ID，对齐 VSCode tab），
    失败退回 cwd 末段。"""
    if transcript_path:
        try:
            from session_state import scan_session
            title = scan_session(transcript_path).title
            if title:
                return title
        except Exception:
            pass
    return os.path.basename(cwd.rstrip("/")) or "会话"


def _ensure_status_bridge() -> None:
    """幂等拉起 status-bridge（跨机状态端点，见 status_bridge.sh）。

    三条约束，都是为了别拖慢 Claude 的主流程：

    - **判活只看 pidfile + `kill(pid, 0)`，不做 HTTP 探测** —— 后者给每次 hook 调用
      加一次网络往返，而 hook 在每条 Stop/Notification 上都跑。
    - **`Popen` + `start_new_session=True` 后立刻返回，绝不 `.wait()`**。
    - 整段 try 兜住：这是个可选的附加动作，它出问题不该影响 hook 本职
      （落心跳、弹 toast），更不该卡住 Claude。
    """
    try:
        import subprocess
        from pathlib import Path

        state = Path.home() / ".config" / "session-board"
        for pf in (state / "status-server.pid", state / "status-ssh.pid"):
            try:
                os.kill(int(pf.read_text().strip()), 0)
            except (OSError, ValueError):
                break          # 有一个不在就重跑；脚本自己是幂等的
        else:
            return             # 两个都活着，什么都不用做

        script = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "status_bridge.sh")
        if not os.path.exists(script):
            return
        subprocess.Popen(["bash", script, "start"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except Exception:
        pass


def main() -> None:
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except Exception:
        sys.exit(0)  # fail-open

    # —— 接线心跳：证明「这个项目的 hook 真的在跑」，看板据此判等授权那条链通不通 ——
    #
    # ⚠️ **必须落在所有早退之前**（含下面的 stop_hook_active 防循环、含 toast 开关、
    # 含 SessionEnd/SessionStart 那两个 `sys.exit(0)`）。那些分支表达的是「这次不弹
    # toast / 不落等授权标记」，**不是「hook 没接线」**。放到它们后面，关掉 toast 的用户
    # 就会被误报成未接线 —— 又一个「降级和真坏了分不开」，正是本次要修的那类。
    try:
        from session_state import mark_hook_alive
        mark_hook_alive(data.get("cwd", "") or "", data.get("hook_event_name", "") or "")
    except Exception:
        pass

    # —— 可选：顺便把 status-bridge 拉起来（`--ensure-status-bridge`）——
    #
    # 位置刻意在心跳**之后**、下面所有早退**之前**：`Stop` 事件走 stop_hook_active
    # 那条会立刻退出，放后面的话 Stop 链上的会话永远不会去拉起 bridge。
    #
    # 默认不做。只有在 hook 注册里显式加了这个 flag 的人才起 —— 那条注册是 per-user、
    # 写在 gitignored 的 settings.local.json 里，所以天然只影响「本机装了消费端」的人，
    # 不会因为这份代码进了 宿主仓库 就给每个社区成员多起一个常驻进程。
    if "--ensure-status-bridge" in sys.argv:
        _ensure_status_bridge()

    # Stop 防循环：stop_hook_active 为真说明已在 stop hook 链里，直接退出
    if data.get("stop_hook_active"):
        sys.exit(0)

    event = data.get("hook_event_name", "")
    cwd = data.get("cwd", "") or ""
    project = os.path.basename(cwd.rstrip("/")) or "?"
    session_id = data.get("session_id", "") or ""

    # —— 会话生死两个事件：只承载 /clear 延续，**不再隐藏任何会话** ——
    # 这两类事件不弹 toast，处理完即退出。
    #
    # ⚠️ 【曾经这里会把 SessionEnd 的会话加进忽略名单让看板隐藏它，2026-09-15 删了，
    # 别加回来】理由与判例见 `session_state.py` 上方那块墓碑（搜「已删除，别加回来」）。
    # 一句话：`SessionEnd` 的 reason 有 `other` 这一支 = 进程没了（关终端 / Reload
    # Window / 容器重启），跟「我关掉了这个会话」在这里根本分不开，而后者才是要隐藏的
    # 那个意思。真隐藏了，最该被看见的 INTERRUPTED 会被吞得最干净。
    #
    # /clear 延续（见 session_state.clear_mark_pending）挂在这两个已有事件上：
    # 用户【不用改 hook 注册】就能拿到新能力——mission-tab 是另起一个 hook 脚本，
    # 那样每个用户都得再动一次 settings。
    if event == "SessionEnd":
        # /clear 掉的会话：记下它的组和名字，等同 cwd 的新会话来认领
        if (data.get("reason") or "") == "clear":
            try:
                from session_state import clear_mark_pending, get_group_id, scan_session
                tp = data.get("transcript_path", "") or ""
                # 只继承 custom_title（你亲手改的名）。aiTitle 不继承——新会话会自己生成一个，
                # 继承过来反而是旧话题的残影；slug/会话 ID 更没有继承的意义。
                sc = scan_session(tp) if tp else None
                clear_mark_pending(cwd, session_id,
                                   sc.custom_title if sc else "", get_group_id(session_id))
            except Exception:
                pass
        sys.exit(0)
    if event == "SessionStart":
        # /clear 起来的新会话：认领本 cwd 的 pending 标记，继承分组与名字
        if (data.get("source") or "") == "clear":
            try:
                from session_state import clear_claim
                clear_claim(cwd, session_id)
            except Exception:
                pass
        sys.exit(0)

    # 配置开关（默认都开；用 `session_board.py --toast` 改）。读失败 fail-open=弹。
    try:
        from session_state import load_toast_config
        cfg = load_toast_config()
    except Exception:
        cfg = {"stop": True, "notification": True}

    if event == "Notification":
        # #2 权限等待精确化：落一个等授权标记，看板扫到把会话标成 AWAIT_PERM（精确，
        # 不靠 mtime 猜）。标记带 TTL 自动过期。
        #
        # ⚠️⚠️ 【只认 permission_prompt，别对所有 Notification 都落标记】
        # 这里原先不看类型、无条件落。而 Notification 有十来种 `notification_type`，
        # 其中 `idle_prompt` 是**你 60 秒不回话就发一次**（CLI 侧
        # `messageIdleNotifThresholdMs: 60000`）。触发链实测可达：晾 60 秒 → 落标记 →
        # 你回话 → Claude 跑 Bash、`_classify` 判 RUN → 被覆盖成 AWAIT_PERM →
        # **紫色「等授权」最长骗 15 分钟**。`agent_completed` 同理。
        # 而 AWAIT_PERM 的定义是「**确认**在等授权（精确，非近似）」、排序里排第 2 ——
        # 假紫不是「少一个信号」，是把一行谎话顶到最前面，比它要修的假绿更难被质疑。
        #
        # ⚠️ 【字段缺失一律不落，这不是冗余装饰】注册侧那个 `"matcher": "permission_prompt"`
        # 看起来已经挡住了，但 CLI 的实现是：`notification_type` 为 undefined 时
        # **整个 matcher 过滤被跳过、所有 hook 都跑**。老版本 CLI 不带这个字段，
        # 于是那一支上 Python 这层是唯一的守卫。口径写死：
        # **宁可退回今天的漏报（绿），也别造误报（紫）。**
        #
        # 【有意排除、不是遗漏】`agent_needs_input` / `elicitation_dialog` 也确实「在等你」。
        # 不收进来是因为：本次要修的是「权限 prompt 显示成绿色」这一件事，而放宽白名单
        # 对已按 README 装过 hook 的社区用户是行为变更。要加的人明确知道自己在加什么。
        if (data.get("notification_type") or "") == "permission_prompt":
            try:
                from session_state import mark_await_perm
                mark_await_perm(session_id)
            except Exception:
                pass
        if not cfg.get("notification", True):
            sys.exit(0)  # 该类已关，静默退出
        title = "Claude 需要你"
        body = data.get("message") or _title_for(data.get("transcript_path", ""), cwd)
    else:
        # Stop = 会话停下，权限那一刻已过去 → 清等授权标记，避免残留误标 AWAIT_PERM。
        try:
            from session_state import clear_await_perm
            clear_await_perm(session_id)
        except Exception:
            pass
        if not cfg.get("stop", True):
            sys.exit(0)
        sess_title = _title_for(data.get("transcript_path", ""), cwd)
        title = "Claude 跑完了"
        body = f"{sess_title} · {project}"

    if "--browser-notify" in sys.argv:
        _push_browser(title, body, session_id)
    _fire_toast(title, body)
    sys.exit(0)


if __name__ == "__main__":
    main()
