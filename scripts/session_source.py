"""会话来源接口：看板与编排摘要吃的会话从哪来。

两个来源：

- **Claude Code**（`cc_infos`）：现有的 `session_state.iter_sessions`，读 `~/.claude/projects/*.jsonl`
  与hook标记，行为不变；`cc_facts` 把它的一行折成中立会话事实，给对照测试与别的消费者用。
- **中立会话事实**（`infos_from_facts`）：宿主交来的快照，字段见
  `docs/CONTRACT.md` 「会话事实」一节，`FACTS_VERSION` 是它的版本。状态由这里的 `judge` 按同一套阈值判，
  接力链、归属、事务组、回报、了结走 `session_state.derive_all`，与Claude Code那一路是同一份代码。

判定只在这里与 `session_state` 里：宿主只交原始事实，不交状态名。

只用标准库。
"""
from __future__ import annotations

import copy
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session_state as ss  # noqa: E402
from cutlet_models import judge_facts

FACTS_VERSION = 1
# 末条消息是谁的：user = 人说的话，assistant = 模型这一轮的收尾文字，tool = 一轮中间（工具调用、工具结果、思考）
ROLES = ("user", "assistant", "tool")
# 在等人做什么（dsh `pendingInteraction.kind`）；空串 = 不在等。不认识的非空值照样算在等
PENDING_KINDS = ("approval", "question", "plan-review")
FIRST_PROMPT_MAX = 200


def _num(v) -> "float | None":
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def check_facts(f) -> str:
    """一条会话事实的毛病；没毛病返回空串。`id` 必填，其余缺省按「不知道」处理。"""
    if not isinstance(f, dict):
        return "不是对象"
    if not isinstance(f.get("id"), str) or not f["id"]:
        return "缺 id"
    for k in ("name", "pending", "last_role", "first_message", "cwd"):
        if k in f and not isinstance(f[k], str):
            return f"{k} 要是字符串"
    for k in ("running", "cancelled"):
        if k in f and not isinstance(f[k], bool):
            return f"{k} 要是true或false"
    for k in ("last_active", "started"):
        if k in f and f[k] is not None and _num(f[k]) is None:
            return f"{k} 要是epoch秒"
    if "native_origin" in f and f["native_origin"] is not None:
        why = _check_origin(f["native_origin"])
        if why:
            return why
    return ""


def _check_origin(origin):
    if not isinstance(origin, dict):
        return "native_origin 要是对象"
    allowed = {"id", "parent_id", "forked_from_id", "kind", "scope", "reason", "managed", "session_ref", "parent_ref"}
    if set(origin) - allowed:
        return "native_origin 未登记字段"
    if "forked_from_id" in origin and not isinstance(origin["forked_from_id"], str):
        return "native_origin forked_from_id 无效"
    if origin.get("kind") not in ("session", "child", "subagent", "fork", "unknown"):
        return "native_origin kind 不认"
    if any(not isinstance(origin.get(k), str) for k in ("id", "parent_id", "scope", "reason")):
        return "native_origin 字段无效"
    if type(origin.get("managed")) is not bool:
        return "native_origin 身份无效"
    if not origin["id"] and not (origin["kind"] == "unknown" and origin["managed"]
                                 and origin.get("session_ref") is None
                                 and origin["reason"] == "invalid_native_alias"):
        return "native_origin 身份无效"
    from cutlet_schema import validate, SchemaError
    for key, sid in (("session_ref", origin["id"]), ("parent_ref", origin["parent_id"])):
        ref = origin.get(key)
        if ref is None:
            continue
        try:
            validate("SessionRef", ref)
        except (SchemaError, ValueError):
            return "native_origin SessionRef 无效"
        if ref["id"] != sid or ref["harness"] != "codex":
            return "native_origin SessionRef 身份不符"
    a, b = origin.get("session_ref"), origin.get("parent_ref")
    if b and (not a or a["env"] != b["env"]):
        return "native_origin SessionRef 环境不符"
    return ""


def judge(f: dict, now: float, idle_min: int = 30) -> str:
    """Existing facts policy, using the same constants and thresholds as before."""
    return judge_facts(f, now, idle_min, states=vars(ss), roles=ROLES,
                       think_stall_min=ss.THINK_STALL_MIN)


def info_from_facts(f: dict, now: float, idle_min: int = 30) -> "ss.SessionInfo":
    """一条中立会话事实 → `SessionInfo`。宿主给不了的字段留默认值（pid 为0、没有token计数与子agent）。"""
    text = f.get("first_message") or ""
    first = ss.first_message_facts(text) if text else {}
    last = _num(f.get("last_active")) or 0.0
    started = _num(f.get("started"))
    origin = f.get("native_origin")
    origin = copy.deepcopy(origin) if origin and not _check_origin(origin) else None
    return ss.SessionInfo(
        session_id=f["id"], slug="", custom_title=f.get("name") or "", custom_title_windowed=True,
        ai_title="", ai_title_windowed=False, cwd=f.get("cwd") or "", git_branch="",
        last_ts=time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(last)) if last else "",
        mtime=last, state=judge(f, now, idle_min), project_dir="",
        first_prompt=text[:FIRST_PROMPT_MAX], prompt_count=1 if text else 0,
        awaiting_user=bool(f.get("pending")),
        handoff_ref=first.get("handoff_ref", ""),
        handoff_parent_hint=first.get("handoff_parent_hint", ""),
        handoff_branch_prefix=bool(first.get("handoff_branch_prefix")),
        first_user_ts=started,
        source="codex" if origin else "cc", native_origin=origin,
        native_parent_reason=origin.get("reason", "") if origin else "",
        rss_mb=None, cpu_pct=None,  # This interface carries no resource samples.
    )


def load_snapshot(src) -> "tuple[list, str]":
    """读宿主交来的快照 `{"version": 1, "sessions": [...]}`（文件路径，`-` 是标准输入）→ `(合格的事实, 问题说明)`。
    版本不认识或整份读不了时返回空表加原因；单条不合格的跳过，原因并进说明，其余照常。"""
    try:
        raw = sys.stdin.read() if src == "-" else open(src, encoding="utf-8").read()
        doc = json.loads(raw)
    except Exception as e:  # noqa: BLE001
        return [], f"会话事实读不了：{e}"
    if not isinstance(doc, dict) or doc.get("version") != FACTS_VERSION:
        got = doc.get("version") if isinstance(doc, dict) else type(doc).__name__
        return [], f"会话事实的版本不认：{got!r}（只认 {FACTS_VERSION}）"
    rows = doc.get("sessions")
    if not isinstance(rows, list):
        return [], "会话事实缺 sessions 列表"
    good, bad = [], []
    for i, f in enumerate(rows):
        why = check_facts(f)
        if why:
            bad.append(f"第{i + 1}条{why}")
        else:
            good.append(f)
    return good, "；".join(bad)


def eeg_bypass(omits: tuple = (), why: str = ""):
    """同 `session_board.eeg_bypass`：运行期什么都不做，只给 `test_eeg_entry_gate.py` 从AST读登记。
    不从 session_board import：它是命令行入口，在 `--facts` 那条路上本模块正是被它懒加载的。"""
    return lambda fn: fn


@eeg_bypass(
    omits=("_enrich_proc", "_enrich_teammates", "finalize_snapshot"),
    why="会话来自宿主交来的中立事实，没有本机进程与transcript：进程指标、子agent上卷都是Claude Code专有的，"
        "`_enrich_proc` 里与宿主无关的最后一步（手点完成、稍后再说、三档归属）在这里直接调 `apply_marks`、"
        "`apply_buckets`；`finalize_snapshot` 由调用方（`session_board --facts`）照常调，这里只交派生完的列表。")
def infos_from_facts(facts: list, now: "float | None" = None, idle_min: int = 30,
                     sort: str = "mtime", write_back: bool = False) -> list:
    """中立会话事实列表 → 派生完的 `SessionInfo` 列表（接力链、归属、事务组、回报、了结都已算好）。
    默认不写盘（`write_back=False`）：被接替的记录只由Claude Code那一路落。"""
    from eeg_reclassify import apply_buckets, apply_marks, apply_pickup
    now = time.time() if now is None else now
    infos = ss.derive_all([info_from_facts(f, now, idle_min) for f in facts], sort=sort, write_back=write_back)
    apply_marks(infos)      # 手点完成、稍后再说：同Claude Code那一路（`_reclassify_with_proc` 的最后一步）
    apply_pickup(infos)
    apply_buckets(infos)
    return infos


# ── Claude Code来源 ──────────────────────────────────────────────────────

def cc_infos(**kw) -> list:
    """Claude Code来源：原样调 `session_state.iter_sessions`，参数同它。"""
    return ss.iter_sessions(**kw)


_CC_ROLE = {ss.TAKEOVER: "assistant", ss.PENDING: "user", ss.THINKING_STALL: "user",
            ss.RUN: "tool", ss.STALLED: "tool", ss.INTERRUPTED: "tool", ss.AWAIT_PERM: "tool"}


def cc_facts(s: "ss.SessionInfo") -> dict:
    """Claude Code的一行 → 中立会话事实。`running` 取「有活进程」，`last_role` 由判定倒推（transcript判过一次了）；
    交接三件事原样带上，对照测试据此核两个来源派生出的接力链一致。"""
    out = {"id": s.session_id, "name": s.title, "running": s.pid > 0,
           "pending": "approval" if s.state == ss.AWAIT_PERM else "",
           "last_active": s.mtime, "last_role": _CC_ROLE.get(s.state, ""),
           "cwd": s.cwd, "cancelled": False}
    if s.first_user_ts is not None:
        out["started"] = s.first_user_ts
    if s.first_prompt:
        out["first_message"] = s.first_prompt
    return out
