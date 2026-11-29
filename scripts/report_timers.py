"""回报预约的纯校验与只读核对；到点事项仍只由 --orch-timer-add 写入。"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
from datetime import datetime

REPORT_TIMER_MAX_SEC = 7 * 86400
REPORT_TIMER_TITLE_MAX = 80
REPORT_TIMER_PROMPT = ("核对预约回报所述的外部事项是否有结果，按授权判断续不续这条线，"
                       "判不了写进待决文件。预约只叫醒编排会话，不授权线自行续跑。")
REPORT_TIMER_CONTINUED_PROMPT = "预约后这条线已被续过，直接标办完这件到点事项，不再续跑。"
# 与 orch_events.excerpt 的控制字符、零宽与方向控制符清洗一致。
_CTRL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]")


def clean_title(text: str) -> str:
    return " ".join(_CTRL_RE.sub(" ", text).split())[:REPORT_TIMER_TITLE_MAX]


def parse(text: str, now: float) -> tuple[dict | None, str]:
    """没有预约返回 (None, "")；写错返回原因。只认独立的一行，不读引用或代码块。"""
    found, fence = [], None
    for line in text.splitlines():
        if fence:
            char, size = fence
            if re.fullmatch(r" {0,3}" + re.escape(char) + "{" + str(size) + r",}[ \t]*", line):
                fence = None
            continue
        opening = re.fullmatch(r" {0,3}(`{3,}|~{3,})(.*)", line)
        if opening:
            token, info = opening.groups()
            if token[0] != "`" or "`" not in info:
                fence = (token[0], len(token))
                continue
        m = re.match(r"^复查[:：](.*)$", line)
        if m:
            found.append(m.group(1).strip())
    if not found:
        return None, ""
    if len(found) != 1:
        return None, "复查预约只能写一行"
    lines = text.splitlines()
    if len(lines) < 2 or not re.fullmatch(r"\s*状态\s*[:：]\s*等外部\s*", lines[1]):
        return None, "复查预约只用于第二行状态为「等外部」的回报"
    parts = found[0].split(maxsplit=1)
    if len(parts) != 2:
        return None, "复查预约缺时刻或查什么：要写带时区的ISO 8601时刻与事项"
    try:
        when = datetime.fromisoformat(parts[0].replace("Z", "+00:00"))
        if when.tzinfo is None:
            raise ValueError
        at = int(when.timestamp())
    except (ValueError, OverflowError):
        return None, "复查时刻要是带时区的ISO 8601时刻"
    if at <= now:
        return None, "复查时刻已过，要晚于提交时刻"
    if at - now > REPORT_TIMER_MAX_SEC:
        return None, "复查时刻距提交时刻不能超过7天"
    title = clean_title(parts[1])
    if not title:
        return None, "复查预约缺查什么"
    return {"at": int(at), "title": title, "prompt": REPORT_TIMER_PROMPT, "source": "report"}, ""


def timer_id(origin: str) -> str:
    return "report:" + os.path.splitext(os.path.basename(origin))[0].removeprefix("handoff-")


def belongs(key: str, st: dict, members) -> bool:
    return key in members or (st.get("kind") == "continue" and st.get("session") in members)


def collect_marks(states, members) -> dict:
    """按状态记录键合并预约标记；远端回报带回的历史取并集，不因重收、续跑或删事项清零。"""
    out = {}
    for key, st in states:
        if not belongs(key, st, members):
            continue
        imported = st.get("report_timer_marks")
        marks = imported if isinstance(imported, dict) else {key: st.get("report_timer_at")}
        for mark, at in marks.items():
            if at:
                old = out.get(mark)
                out[mark] = max(old, at) if valid_stamp(old) and valid_stamp(at) else at
    return out


def count(states, members) -> int:
    return len(collect_marks(states, members))


def valid_stamp(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


RECEIPT_PREFIX = "<!-- cutlet-report-timer: "
RECEIPT_SUFFIX = " -->"


def without_receipt(text: str) -> str:
    lines = text.splitlines(keepends=True)
    if len(lines) > 2 and lines[2].startswith(RECEIPT_PREFIX):
        del lines[2]
    return "".join(lines)


def report_sha(text: str) -> str:
    return hashlib.sha256(without_receipt(text).encode("utf-8")).hexdigest()


def with_receipt(text: str, receipt: dict) -> str:
    lines = without_receipt(text).splitlines(keepends=True)
    lines.insert(2, RECEIPT_PREFIX + json.dumps(receipt, ensure_ascii=False, separators=(",", ":")) + RECEIPT_SUFFIX + "\n")
    return "".join(lines)


def check_receipt(text: str, offer: dict, limit: int, now: float) -> tuple[dict | None, dict | None, str]:
    """只认回报通道带回、绑定当前派单与attempt及正文摘要的依据；不信执行端路径或自报次数。"""
    lines = text.splitlines()
    if len(lines) < 3 or not lines[2].startswith(RECEIPT_PREFIX):
        return None, None, ""
    try:
        row = lines[2]
        if not row.endswith(RECEIPT_SUFFIX):
            raise ValueError("预约依据格式不合格")
        receipt = json.loads(row[len(RECEIPT_PREFIX):-len(RECEIPT_SUFFIX)])
        if not isinstance(receipt, dict) or receipt.get("v") != 1 or receipt.get("sha") != report_sha(text):
            raise ValueError("预约依据与回报正文不一致")
        if receipt.get("offer") != offer.get("id") or receipt.get("attempt") != (offer.get("attempt") or 1):
            raise ValueError("预约依据不属于当前派单或attempt")
        chain, marks = receipt.get("chain"), receipt.get("marks")
        anchor = (offer.get("ctx") or {}).get("session" if offer.get("kind") == "spawn" else "target")
        if (not isinstance(chain, list) or not 0 < len(chain) <= 100
                or not all(isinstance(s, str) and len(s) >= 8 for s in chain)
                or len(set(chain)) != len(chain) or receipt.get("session") != chain[0] or anchor not in chain):
            raise ValueError("预约依据无法对应派出的接力链")
        if (not isinstance(marks, dict) or not 0 < len(marks) <= limit
                or not all(isinstance(k, str) and len(k) >= 8 and valid_stamp(v) and v <= now for k, v in marks.items())):
            raise ValueError("预约依据的标记缺失、时刻不合格或次数超限")
        expected_record = receipt["session"]
        if offer.get("kind") == "continue" and receipt["session"] == anchor:
            expected_record = offer["id"] + (f".a{offer['attempt']}" if (offer.get("attempt") or 1) > 1 else "")
        if receipt.get("record") != expected_record:
            raise ValueError("预约依据不属于当前轮次状态记录")
        booked = marks.get(receipt.get("record"))
        if not valid_stamp(booked):
            raise ValueError("预约依据缺当前轮次标记")
        doc, err = parse(without_receipt(text), booked)
        if err or doc is None or doc["at"] - now > REPORT_TIMER_MAX_SEC:
            raise ValueError(err or "预约依据没有有效预约行")
        return doc, receipt, ""
    except (ValueError, TypeError, KeyError) as e:
        return None, None, f"远端复查预约不合格，已忽略：{e}"


def inspect(doc: dict, states, limit: int, now: float, members: list) -> dict:
    """source: report 的读取侧闸。重建提示词；不合格保留原因但不叫醒，不写任何状态。"""
    out = {"source": "report", "report": "", "continued": False, "invalid": "",
           "prompt": REPORT_TIMER_PROMPT}
    sids, added = doc.get("sids", []), doc.get("added", 0)
    if len(sids) != 1 or "at" not in doc or "cron" in doc:
        out["invalid"] = "回报预约要是单条线的一次性到点事项"
        return out
    if (not isinstance(added, (int, float)) or isinstance(added, bool) or not math.isfinite(added)
            or not 0 < added <= now or doc["at"] - now > REPORT_TIMER_MAX_SEC):
        out["invalid"] = "预约时刻不在登记后7天内"
        return out
    sid = sids[0]
    own = [(key, st) for key, st in states if belongs(key, st, [sid]) and st.get("report_timer_at")]
    if not own or not 0 < count(states, members) <= limit:
        out["invalid"] = "预约记录缺失或接力链复查次数超限"
        return out
    # 最新一轮记录带着这份预约的回报指针；无需将路径再复制进到点事项存储。
    if any(not isinstance(st["report_timer_at"], (int, float)) or isinstance(st["report_timer_at"], bool)
           or not math.isfinite(st["report_timer_at"]) or st["report_timer_at"] <= 0 for _, st in own):
        out["invalid"] = "预约记录时刻不合格"
        return out
    _, st = max(own, key=lambda x: x[1]["report_timer_at"])
    after = st["report_timer_at"]
    if not after <= now or not 0 < doc["at"] - after <= REPORT_TIMER_MAX_SEC:
        out["invalid"] = "预约时刻不在登记后7天内"
        return out
    out["added"] = after   # 跨环境落地可能已过期；起算点是执行端预约时刻，不是派出端收到的时刻
    report = st.get("report") or ""
    try:
        with open(report, encoding="utf-8") as fh:
            head = fh.readline().strip()
            if not head.startswith("回报："):
                raise ValueError("缺回报来源")
            origin = head.removeprefix("回报：")
    except (OSError, TypeError, ValueError):
        out["invalid"] = "预约回报读不到"
        return out
    out["report"] = report
    if timer_id(origin) != doc["id"]:
        out["invalid"] = "预约id与回报来源不一致"
        return out
    out["continued"] = any(st.get("kind") == "continue" and st.get("session") in members
                           and st.get("status") != "dry-run"
                           and isinstance(st.get("started"), (int, float)) and st["started"] > after
                           for _, st in states)
    if out["continued"]:
        out["prompt"] = REPORT_TIMER_CONTINUED_PROMPT
    return out
