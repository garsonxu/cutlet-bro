"""编排决定账：编排会话的每个动作由脚本在动作发生处追加一行，回放与周报读它。

文件 `~/.config/session-board/orch-decisions.jsonl`（与生命周期ledger同在持久盘，迁移也带），一行一个JSON，
只追加、不提交。**格式SSOT在这里**：写的一方（`tools/spawn-session.py` 的 spawn、continue、stop，
`session_board.py --done-many`，`orch_patrol.py --orch-asks-write`）都调 `append`；读的一方（`tools/evo-digest.py`）
直接读文件、按下面的键取，不认识的键忽略。

  {at, me, kind, target, reason}
    at epoch秒
    me 发起动作的会话ID（`$CLAUDE_CODE_SESSION_ID`；面板上人点的、终端里手敲的没有，写空串）
    kind spawn | continue | stop | done | ask_dropped | ask_listed | inflight
    target spawn：新会话ID；continue、stop、done：目标会话ID；ask_dropped、ask_listed：那件的id
    reason spawn：交接文件绝对路径；continue：续跑提示词的前200字；其余空串
  ask_dropped 另带 {recommend, options, title, listed_at}：写新拍板清单前与旧清单比，旧的有、新的没有的件，
    `listed_at` 是旧清单的 `at`。用户怎么答的不在这里记，回放时由无上下文评审到编排会话transcript里找，
    被评的一方不给自己打标签。
  ask_listed 另带 {group}：每次写拍板清单，清单里的每件各记一行，`group` 是事务组slug或空串（直管）；
    按天、按组、按id去重数件数，量「本组进拍板清单的件数」。
  spawn/continue另带inflight_key：spawn用新会话ID，continue用现有.c状态键；主动作起跑后、台账副作用前记。
  inflight是该动作的记账结果，另带{action, inflight_key, outcome}：action为spawn/continue，
    outcome取INFLIGHT_OUTCOMES。按(me, action, inflight_key, target)精确关联，不重复计作主动作。
    旧动作没有inflight_key，无法据此判断记账是否成功。

写不进去不影响动作本身：`append` 吞掉OSError，返回成没成。
"""
import json
import os
import time

PATH = os.path.expanduser("~/.config/session-board/orch-decisions.jsonl")
KINDS = ("spawn", "continue", "stop", "done", "ask_dropped", "ask_listed", "inflight")
INFLIGHT_OUTCOMES = ("updated", "unchanged", "skipped", "failed")
REASON_CHARS = 200


def append(kind: str, target: str, reason: str = "", path: "str | None" = None, **extra) -> bool:
    """追加一行；`kind` 不在 `KINDS` 里算调用方写错，抛ValueError（单测逮得住），写盘失败只返回False。"""
    if kind not in KINDS:
        raise ValueError(f"orch_decisions: 未登记的kind {kind!r}")
    row = {"at": int(time.time()), "me": os.environ.get("CLAUDE_CODE_SESSION_ID", ""), "kind": kind,
           "target": target or "", "reason": (reason or "")[:REASON_CHARS], **extra}
    p = path or PATH
    try:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except OSError:
        return False
    return True


def dropped_asks(old: dict, new: dict) -> list:
    """旧清单里有、新清单里没有的件（按id），连同旧清单的 `at`。两份都是 `orch-asks.json` 的格式。"""
    keep = {a.get("id") for a in (new.get("asks") or []) if isinstance(a, dict)}
    out = []
    for a in old.get("asks") or []:
        if isinstance(a, dict) and a.get("id") and a["id"] not in keep:
            out.append({"target": a["id"], "recommend": a.get("recommend") or "", "options": a.get("options") or [],
                        "title": a.get("title") or "", "listed_at": old.get("at")})
    return out
