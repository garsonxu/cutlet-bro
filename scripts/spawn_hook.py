#!/usr/bin/env python3
"""session-board spawn hook —— PreToolUse(Agent)：扇出瞬间给协作树一个精确信号。

协作树**没有这个 hook 也能用**（轮询在 ≤2s 内自行发现新 agent）。它买的是两件事：

  1. **「本会话是谁」从推测变精确。** 扩展是个纯磁盘扫描器，根本不知道你此刻坐在哪个
     会话里，无 hook 时只能取「当前工作区目录下 mtime 最新的会话」并在界面标「推测」。
     hook 带 session_id，一步到位。
  2. **零延迟 + 派发意图。** PreToolUse 在 subagent 真正开跑**之前**触发，且能拿到
     `tool_input` 里的 subagent_type / description —— 面板可以在第一行日志出现之前
     就把卡片画出来。

**为什么住 cutlet-bro 而不是 agent-trace**（与最初的设计稿不同，这里说明理由）：
agent-trace 是**纯只读**包（catalog 的定级理由逐字写着「只读本机transcript，不写不联网」）。
让它开始写文件，就得连带改 catalog 与两份 README 的自我描述，把一个干净的属性弄脏。
而 cutlet-bro 本来就有 hook、本来就写 `~/.config/session-board/`（见 session_state.py
的 PERM_FLAG_DIR），写自己的命名空间不构成任何跨界。同样一件事，代价小得多。

注册（个人配置，进 `~/.claude/settings.json` 的 hooks.PreToolUse[]，**不进 宿主仓库**——
与 session_toast_hook 同一约定）：

    { "matcher": "Agent",
      "hooks": [ { "type": "command",
                   "command": "python3 <宿主仓库>/demos/cutlet-bro/scripts/spawn_hook.py" } ] }

输入（stdin JSON）：session_id / cwd / hook_event_name / tool_name / tool_input。
输出：无。**永远 exit 0**，fail-open —— hook 自身的 bug 不该卡住 Claude 主流程。
特别地绝不 exit 2：该退出码会擦掉用户刚输入的 prompt。

标记带 TTL（照 session_state.PERM_FLAG_TTL 的先例）。没有 TTL 的话，陈旧标记会让面板
为一个早就结束的会话反复弹出——这类「永远亮着的灯」比不亮更糟。
"""
from __future__ import annotations

import json
import os
import sys
import time

FLAG_DIR = os.path.expanduser("~/.config/session-board/spawn")
FLAG_TTL = 15 * 60          # 与 session_state.PERM_FLAG_TTL 同口径
KEEP = 20                   # 单个会话最多留这么多条最近的扇出记录


def _sweep(now: float, flag_dir: str | None = None) -> None:
    """顺手清掉过期标记。放在写入路径上，免得再养一个定时任务。

    `flag_dir` 必须可注入：不然自测会去扫**真实**的 `~/.config/session-board/spawn`
    ——「自测绝不碰活 store」是硬规则，一个不可注入的清理函数天然违反它。
    """
    d = flag_dir or FLAG_DIR
    try:
        for name in os.listdir(d):
            p = os.path.join(d, name)
            try:
                if now - os.path.getmtime(p) > FLAG_TTL:
                    os.remove(p)
            except OSError:
                pass
    except OSError:
        pass


def record(payload: dict, now: float | None = None, flag_dir: str | None = None) -> str | None:
    """把一次扇出写进标记文件，返回文件路径（写不成返回 None）。"""
    now = time.time() if now is None else now
    d = flag_dir or FLAG_DIR
    sid = payload.get("session_id")
    if not sid or payload.get("tool_name") != "Agent":
        return None
    os.makedirs(d, exist_ok=True)
    inp = payload.get("tool_input") or {}
    entry = {
        "ts": now,
        "type": inp.get("subagent_type") or "(default)",
        "desc": (inp.get("description") or "")[:120],
    }
    p = os.path.join(d, "%s.json" % os.path.basename(str(sid)))
    prev = {}
    try:
        with open(p, encoding="utf-8") as fh:
            prev = json.load(fh)
    except Exception:
        prev = {}
    items = [x for x in (prev.get("spawns") or []) if isinstance(x, dict)]
    items.append(entry)
    body = {"session_id": sid, "cwd": payload.get("cwd"), "ts": now,
            "spawns": items[-KEEP:]}
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(body, fh, ensure_ascii=False)
    os.replace(tmp, p)      # 原子替换：面板可能正在读，不能读到写了一半的文件
    return p


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return 0            # fail-open
    try:
        record(payload)
        _sweep(time.time())
    except Exception:
        pass                # fail-open：写不进去就算了，面板会退回轮询
    return 0


# ─────────────────────────── 自测 ───────────────────────────

def _selftest() -> int:
    import tempfile

    fails = []

    def ck(c, m):
        if not c:
            fails.append(m)

    with tempfile.TemporaryDirectory() as d:
        NOW = 1_000_000.0
        p = record({"session_id": "abc123", "cwd": "/w", "tool_name": "Agent",
                    "tool_input": {"subagent_type": "Plan", "description": "对抗复核"}},
                   now=NOW, flag_dir=d)
        ck(p is not None, "Agent 调用应写出标记")
        body = json.load(open(p, encoding="utf-8"))
        ck(body["session_id"] == "abc123", "session_id 未记录（那这 hook 最大的价值就没了）")
        ck(body["spawns"][0]["type"] == "Plan", "subagent_type 未记录")
        ck(body["spawns"][0]["desc"] == "对抗复核", "description 未记录")

        # 追加而非覆盖：一次扇出三个应留三条
        for i in range(2):
            record({"session_id": "abc123", "tool_name": "Agent",
                    "tool_input": {"subagent_type": "general-purpose"}}, now=NOW + i, flag_dir=d)
        body = json.load(open(p, encoding="utf-8"))
        ck(len(body["spawns"]) == 3, "多次扇出应累积，实得 %d" % len(body["spawns"]))

        # —— 阴性对照①：非 Agent 工具不许写 ——
        ck(record({"session_id": "x", "tool_name": "Bash", "tool_input": {}},
                  now=NOW, flag_dir=d) is None,
           "阴性对照①：非 Agent 工具也写了标记（matcher 失效时会污染面板）")
        # —— 阴性对照②：没有 session_id 不许写 ——
        ck(record({"tool_name": "Agent", "tool_input": {}}, now=NOW, flag_dir=d) is None,
           "阴性对照②：无 session_id 仍写了标记（会产生认不了主的文件）")
        # —— 阴性对照③：路径穿越 ——
        p3 = record({"session_id": "../../evil", "tool_name": "Agent", "tool_input": {}},
                    now=NOW, flag_dir=d)
        ck(p3 and os.path.dirname(os.path.abspath(p3)) == os.path.abspath(d),
           "阴性对照③：session_id 里的 ../ 逃出了标记目录")

        # —— TTL：过期的要被清掉，新鲜的要留下 ——
        old = os.path.join(d, "stale.json")
        open(old, "w").write("{}")
        os.utime(old, (time.time() - FLAG_TTL - 60,) * 2)
        _sweep(time.time(), d)   # 注入夹具目录，绝不扫真实 store
        ck(not os.path.exists(old), "过期标记未被清理（陈旧标记会让面板反复弹早已结束的会话）")
        ck(os.path.exists(p), "新鲜标记被误删")

    # —— fail-open：坏输入绝不非零退出 ——
    import io
    real = sys.stdin
    try:
        sys.stdin = io.StringIO("这不是 JSON")
        ck(main() == 0, "阴性对照④：坏输入没有 fail-open（非 0 退出会干扰主流程）")
        sys.stdin = io.StringIO("")
        ck(main() == 0, "空输入应 fail-open")
    finally:
        sys.stdin = real

    if fails:
        print("SELFTEST FAIL:")
        for f in fails:
            print("  -", f)
        return 1
    print("SELFTEST PASS（spawn_hook 12 项：记录 5 + 阴性对照 4 + TTL 2 + fail-open 1）")
    return 0


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        sys.exit(_selftest())
    sys.exit(main())
