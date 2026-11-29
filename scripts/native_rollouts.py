"""原生Codex只读事实；运行需回合与可写进程证据，不提供唤醒或派单权限。"""
from __future__ import annotations

from datetime import datetime
import json
import os
from pathlib import Path
import re
import time

from orch_store import _proc_start, boot_time

_PROC_ROOT = Path("/proc")

READ_LIMIT = 512 * 1024
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,127}")


def _rows(raw, include_invalid=False):
    for line in raw.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            if include_invalid:
                yield None
            continue
        if isinstance(row, dict):
            yield row
        elif include_invalid:
            yield None


def _tail(path, limit=READ_LIMIT):
    with path.open("rb") as stream:
        size = stream.seek(0, 2)
        stream.seek(max(0, size - limit))
        if size > limit:
            stream.readline()  # discard an incomplete first record
        return stream.read(limit)


def _seconds(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None


def session_ref(sid, environment, evidence, observed_at=None, adapter_version=None):
    """Use the shared SessionRef contract; absent environment is explicitly unknown."""
    if not isinstance(environment, str) or not environment.strip():
        return None
    from cutlet_schema import validate
    return validate("SessionRef", dict(harness="codex", id=sid, env=environment,
                    source=dict(ref=evidence, adapter_version=adapter_version, observed_at=observed_at)))


def _origin(meta, sid, path, root, environment, stamp):
    source = meta.get("source")
    sub = source.get("subagent") if isinstance(source, dict) else None
    is_sub = meta.get("thread_source") == "subagent" or isinstance(source, dict) and "subagent" in source
    candidates = []
    if "parent_thread_id" in meta:
        candidates.append(meta["parent_thread_id"])
    reason = ""
    if ("thread_source" in meta and not isinstance(meta["thread_source"], str)
            or "source" in meta and not isinstance(source, (str, dict))):
        reason = "invalid_source"
    if isinstance(sub, dict) and "thread_spawn" in sub:
        spawn = sub["thread_spawn"]
        if isinstance(spawn, dict):
            if "parent_thread_id" in spawn:
                candidates.append(spawn["parent_thread_id"])
        else:
            reason = "invalid_source"
    elif isinstance(source, dict) and "subagent" in source and not isinstance(sub, (dict, str)):
        reason = "invalid_source"
    kind = "subagent" if is_sub else "child" if candidates else "fork" if meta.get("forked_from_id") else "session"
    if any(not isinstance(p, str) or not ID_RE.fullmatch(p) for p in candidates):
        reason = "invalid_parent"
    elif len(set(candidates)) > 1:
        reason = "conflicting_parent"
    parent = candidates[0] if candidates and not reason else ""
    if parent == sid:
        reason, parent = "self_parent", ""
    if kind in ("subagent", "child") and not parent and not reason:
        reason = "missing_parent"
    forked = meta.get("forked_from_id") or ""
    if not isinstance(forked, str) or forked and not ID_RE.fullmatch(forked):
        reason, forked = reason or "invalid_fork", ""
    evidence = str(path) + "#session_meta"
    return dict(id=sid, parent_id=parent, forked_from_id=forked, kind=kind, scope=str(root.resolve()), reason=reason, managed=False,
                session_ref=session_ref(sid, environment, evidence, stamp),
                parent_ref=session_ref(parent, environment, evidence, stamp) if parent else None)


def _writer_identity(pid):
    """Read identity, never signal or attach to the shared app-server."""
    try:
        base = _PROC_ROOT / str(pid)
        if Path(os.readlink(base / "exe")).name != "codex":
            return None
        argv = (base / "cmdline").read_bytes().split(b"\0")
        if b"app-server" not in argv:
            return None
        stat = (base / "stat").read_text()
        if stat[stat.rindex(")") + 2:].split()[0] in {"Z", "X"}:
            return None
        tick = _proc_start(pid)
        if not tick or int(tick) <= 0:
            return None
        return tick
    except (OSError, ValueError, IndexError):
        return None


def _writable_file(base, fd):
    try:
        flags = next(line.split()[1] for line in (base / "fdinfo" / fd).read_text().splitlines()
                     if line.startswith("flags:"))
        if int(flags, 8) & os.O_ACCMODE not in {os.O_WRONLY, os.O_RDWR}:
            return None
        stat = (base / "fd" / fd).stat()
        return stat.st_dev, stat.st_ino
    except (OSError, ValueError, IndexError, StopIteration):
        return None


def _writers():
    """One proc snapshot per collection; duplicate descriptors are not writers."""
    found = {}
    try:
        boot, hz = boot_time(), os.sysconf("SC_CLK_TCK")
        if boot <= 0 or hz <= 0:
            return found
        processes = list(_PROC_ROOT.iterdir())
    except (OSError, ValueError):
        return found
    for base in processes:
        if not base.name.isdecimal():
            continue
        pid = int(base.name)
        tick = _writer_identity(pid)
        if tick is None:
            continue
        try:
            descriptors = list((base / "fd").iterdir())
        except OSError:
            continue
        for fd in descriptors:
            key = _writable_file(base, fd.name)
            if key is not None:
                found.setdefault(key, {})[pid] = (pid, tick, fd.name, boot + int(tick) / hz + 1 + 1 / hz)
    return found


def _runtime_rows(path, rows):
    """Only live-writer candidates may expand the tail, capped at 16 MiB.

    Long foreground turns routinely exceed the discovery window. No complete
    transcript scan or persistent cache; an absent lifecycle stays unknown.
    """
    def has_boundary(items):
        return any(r and r.get("type") == "event_msg" and isinstance(r.get("payload"), dict)
                   and r["payload"].get("type") in {"task_started", "task_complete", "turn_aborted"}
                   for r in items)
    limit = READ_LIMIT
    while not has_boundary(rows) and limit < 16 * 1024 * 1024:
        limit *= 2
        rows = list(_rows(_tail(path, limit), include_invalid=True))
        if path.stat().st_size <= limit:
            break
    return rows


def _active_turn(rows, meta, origin, writer, now):
    """Unambiguous own turn + process generation; uncertain evidence fails unknown."""
    created = _seconds(meta.get("timestamp"))
    if created is None or created > now or origin["reason"]:
        return None
    turn, active = None, None
    for row in rows:
        if row is None:
            turn, active = None, None
            continue
        payload = row.get("payload")
        if row.get("type") == "session_meta":
            if not isinstance(payload, dict) or payload.get("id") != meta["id"]:
                return None
            continue
        ts = _seconds(row.get("timestamp"))
        if ts is not None and ts < created:
            # Once our turn began, an older event is ambiguous, not inherited.
            # In particular a malformed terminal must never leave RUN set.
            turn, active = None, None
            continue
        if ts is None or ts > now or not isinstance(payload, dict):
            turn, active = None, None
            continue
        kind = payload.get("type") if row.get("type") == "event_msg" else None
        if kind == "task_started":
            candidate = payload.get("turn_id")
            turn = candidate if isinstance(candidate, str) and candidate and ts >= writer[3] else None
            active = ts if turn else None
        elif kind in {"task_complete", "turn_aborted"}:
            turn, active = None, None
        elif turn:
            event_turn = payload.get("turn_id")
            if event_turn is not None and event_turn != turn:
                turn, active = None, None
            else:
                active = max(active, ts)
    return active if turn else None


def native_facts(home=None, now=None, window_min=1440, prefix="", environment=None):
    """按first session_meta核身份，把终态或交叉核验的运行证据交给状态判定。

    发现读取头尾各512KiB；唯一活writer可有界扩展尾部到16MiB。
    找不到完整身份则跳过，运行证据不足则保留UNKNOWN或明确终态。
    fork继承的旧meta、用户消息和完成事件不代表新线程身份或当前状态。
    不从模型名推harness，不按文件mtime推RUN，不估算USD。
    """
    if not isinstance(prefix, str) or not re.fullmatch(r"[A-Za-z0-9_.-]*", prefix):
        return []
    root = Path(home or os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    now = time.time() if now is None else now
    titles = {}
    try:
        for row in _rows(_tail(root / "session_index.jsonl")):
            if isinstance(row.get("id"), str) and isinstance(row.get("thread_name"), str):
                titles[row["id"]] = row["thread_name"]
    except OSError:
        pass
    found = {}
    writers = _writers()
    pattern = f"rollout-*{prefix}*.jsonl" if prefix else "rollout-*.jsonl"
    for path in (root / "sessions").glob("*/*/*/" + pattern):
        try:
            file_stat = path.stat()
            stamp = file_stat.st_mtime
            if window_min > 0 and now - stamp > window_min * 60:
                continue
            with path.open("rb") as stream:
                head = list(_rows(stream.read(READ_LIMIT)))
            meta = next((r.get("payload") for r in head if r.get("type") == "session_meta"), None)
            if not isinstance(meta, dict):
                continue
            sid, cwd = meta.get("id"), meta.get("cwd")
            if (not isinstance(sid, str) or not ID_RE.fullmatch(sid) or not sid.startswith(prefix)
                    or not path.name.endswith(f"-{sid}.jsonl") or not isinstance(cwd, str)):
                continue
            origin = _origin(meta, sid, path, root, environment, stamp)
            fork = bool(meta.get("forked_from_id") or meta.get("parent_thread_id")
                        or origin["kind"] in ("child", "subagent", "fork"))
            first = ""
            if not fork:
                first = next((r["payload"]["message"] for r in head
                              if r.get("type") == "event_msg" and isinstance(r.get("payload"), dict)
                              and r["payload"].get("type") == "user_message"
                              and isinstance(r["payload"].get("message"), str)), "")
            role, cancelled = "", False
            started = _seconds(meta.get("timestamp"))
            tail_rows = list(_rows(_tail(path), include_invalid=True))
            for row in tail_rows:
                if row is None:
                    role, cancelled = "", False
                    continue
                payload = row.get("payload")
                if not isinstance(payload, dict):
                    continue
                ts = _seconds(row.get("timestamp"))
                # A fork contains parent history. Its earlier terminal events
                # cannot establish that the new thread has finished a turn.
                if fork and (ts is None or started is None or ts < started):
                    continue
                if row.get("type") == "event_msg":
                    kind = payload.get("type")
                    if kind == "task_complete":
                        role, cancelled = "assistant", False
                    elif kind == "turn_aborted":
                        role, cancelled = "tool", True
                    elif kind in {"task_started", "user_message", "agent_message"}:
                        role, cancelled = "", False
                elif row.get("type") == "response_item":
                    role, cancelled = "", False
            fact = dict(id=sid, name=titles.get(sid) or meta.get("agent_nickname") or f"Codex {sid[:8]}",
                        cwd=cwd, last_active=stamp, started=started, first_message=first,
                        last_role=role, cancelled=cancelled, pending="",
                        cost_usd=None, own_cost_usd=None, engine_run_dir="",
                        native_origin=origin)
            key = (file_stat.st_dev, file_stat.st_ino)
            candidates = writers.get(key, {})
            if len(candidates) == 1:
                writer = next(iter(candidates.values()))
                runtime_rows = _runtime_rows(path, tail_rows)
                # History filtering uses the caller's scan cutoff. Live evidence
                # uses its own observation time after reading the mutable log.
                active = _active_turn(runtime_rows, meta, origin, writer, time.time())
                pid, tick, fd, _ = writer
                current = path.stat()
                if (active is not None and _writer_identity(pid) == tick
                        and (current.st_dev, current.st_ino) == key
                        and _writable_file(_PROC_ROOT / str(pid), fd) == key):
                    fact.update(running=True, pid=pid, last_role="tool", cancelled=False, last_active=active)
            # Duplicate files are not a second session. Deterministic newest read.
            if sid not in found or stamp > found[sid][0]:
                found[sid] = (stamp, fact)
        except (OSError, ValueError):
            continue
    return [fact for _, fact in found.values()]
