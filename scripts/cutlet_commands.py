"""Pure command validation and the existing control reducer; no IO or dispatch."""
from __future__ import annotations

import copy
import hashlib
import json
import re

PROTOCOL = 2
TERMINAL = {"completed", "failed", "cancelled"}

class Refused(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def reference(value):
    require(isinstance(value, dict), "session reference must be an object")
    require(all(isinstance(value.get(k), str) and value[k].strip()
                for k in ("harness", "id", "env")), "session needs harness, id and env")
    return {k: value[k] for k in ("harness", "id", "env")}


def initial():
    return {"epoch": 0, "phase": "legacy", "owner": None, "environments": [],
            "revision": "", "attested": {}, "projected": False, "tasks": {}}


def apply(state, event):
    """Validate one transition. Pure and deterministic; replay uses the same rules."""
    s = copy.deepcopy(state)
    _step(s, event)
    return s


def _step(s, event):
    """Apply one transition to s in place; replay owns s, apply hands it a copy.

    Every check precedes the first write in each branch, so any exception leaves s unchanged.
    """
    require(isinstance(event, dict) and type(event.get("proto")) is int and event.get("proto") == PROTOCOL,
            "unsupported orchestration control protocol")
    op = event.get("op")
    require(isinstance(op, str), "control operation must be a string")
    if op == "freeze":
        require(type(event.get("expected_epoch")) is int and event["expected_epoch"] == s["epoch"],
                "epoch changed")
        envs = event.get("environments")
        require(isinstance(envs, list) and envs and all(isinstance(e, str) and e for e in envs)
                and len(envs) == len(set(envs)), "enumerate all dispatch environments")
        owner = reference(event.get("owner"))
        require(owner["env"] in envs, "owner environment absent")
        require(isinstance(event.get("revision"), str) and event["revision"], "release revision required")
        s.update(epoch=s["epoch"] + 1, phase="frozen", owner=owner,
                 environments=list(envs), revision=event["revision"], attested={}, projected=False)
        return
    require(s["phase"] != "legacy", "control protocol not initialized")
    # Results from old in-flight attempts survive ownership changes. They cannot dispatch.
    if op not in {"finish", "operation_result"}:
        require(type(event.get("expected_epoch")) is int and event["expected_epoch"] == s["epoch"],
                "stale orchestration epoch")
    if op == "attest":
        require(s["phase"] == "frozen", "attest only while frozen")
        env = event.get("environment")
        require(env in s["environments"], "unexpected dispatch environment")
        require(event.get("revision") == s["revision"] and event.get("quiesced") is True
                and event.get("dispatcher_protocol") == PROTOCOL, "dispatcher not upgraded and drained")
        require(isinstance(event.get("evidence"), str) and event["evidence"], "attestation evidence required")
        s["attested"][env] = event["evidence"]
    elif op == "projection":
        require(reference(event.get("owner")) == s["owner"], "claims projection owner mismatch")
        require(isinstance(event.get("commit"), str) and event["commit"], "claims projection commit required")
        s["projected"] = True
    elif op == "activate":
        require(s["phase"] == "frozen", "activation requires frozen epoch")
        require(reference(event.get("owner")) == s["owner"], "activation owner mismatch")
        require(set(s["attested"]) == set(s["environments"]), "dispatchers remain unattested")
        require(s["projected"], "claims projection not synchronized")
        s["phase"] = "active"
    elif op == "reserve":
        require(s["phase"] == "active", "dispatch frozen")
        require(reference(event.get("owner")) == s["owner"], "not the current orchestrator")
        key, attempt = event.get("task_key"), event.get("attempt")
        require(isinstance(key, str) and key.strip() and type(attempt) is int and attempt > 0,
                "task_key and positive attempt required")
        require(isinstance(event.get("request_digest"), str) and event["request_digest"], "request digest required")
        prev = s["tasks"].get(key)
        if prev and attempt == prev["attempt"]:
            require(prev["epoch"] == s["epoch"] and prev["request_digest"] == event["request_digest"],
                    "attempt identity collision")
            return  # same attempt retries return its original reservation, even if already terminal
        require(not prev or prev["status"] in TERMINAL, "task already has a valid attempt")
        require(attempt == (prev["attempt"] + 1 if prev else 1), "attempt must advance exactly once")
        s["tasks"][key] = {"attempt": attempt, "epoch": s["epoch"], "owner": s["owner"],
                           "request_digest": event["request_digest"], "status": "reserved", "operations": {}}
    elif op in {"claim", "finish", "operation_intent", "operation_result"}:
        key = event.get("task_key")
        require(isinstance(key, str) and key.strip(), "task_key required")
        t = s["tasks"].get(key)
        require(t is not None and type(event.get("attempt")) is int and event["attempt"] == t["attempt"],
                "unknown task attempt")
        if op == "claim":
            require(s["phase"] == "active" and t["epoch"] == s["epoch"], "cannot start old/frozen attempt")
            worker = reference(event.get("worker"))
            if t["status"] == "running":
                require(t.get("worker") == worker, "attempt already claimed")
            else:
                require(t["status"] == "reserved", "attempt is terminal")
                t.update(status="running", worker=worker)
        elif op == "finish":
            require(event.get("status") in TERMINAL, "invalid terminal status")
            require(isinstance(event.get("evidence"), str) and event["evidence"], "terminal evidence required")
            require(all(v["status"] != "intent" for v in t["operations"].values()),
                    "external operation outcome unresolved; reconcile before finishing")
            if t["status"] in TERMINAL:
                require(t["status"] == event["status"] and t.get("evidence") == event["evidence"],
                        "conflicting terminal result")
            t.update(status=event["status"], evidence=event["evidence"])
        else:
            key = event.get("operation_key")
            require(isinstance(key, str) and key.strip(), "operation_key required")
            prior = t["operations"].get(key)
            if op == "operation_intent":
                require(s["phase"] == "active" and t["epoch"] == s["epoch"] and t["status"] == "running",
                        "operation requires current running attempt")
                digest = event.get("request_digest")
                require(isinstance(digest, str) and digest, "operation digest required")
                if prior:
                    require(prior["request_digest"] == digest, "operation identity collision")
                else:
                    t["operations"][key] = {"status": "intent", "request_digest": digest}
            else:
                require(prior is not None, "operation intent missing")
                require(event.get("status") in {"confirmed", "not_applied"},
                        "unknown external result remains intent; do not replay")
                require(isinstance(event.get("evidence"), str) and event["evidence"], "operation evidence required")
                if prior["status"] != "intent":
                    require(prior["status"] == event["status"] and prior.get("evidence") == event["evidence"],
                            "conflicting operation result")
                prior.update(status=event["status"], evidence=event["evidence"])
    else:
        raise Refused(f"unknown control operation: {op!r}")


def replay(rows):
    # One private state for the whole log: copying it per row made replay quadratic.
    s = initial()
    for row in rows:
        _step(s, row)
    return s


def request_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def dispatch_reference(value):
    """Validate an injected reservation without guessing or granting execution rights."""
    require(isinstance(value, dict), "dispatch reference must be an object")
    require(all(type(value.get(k)) is int and value[k] > 0 for k in ("epoch", "attempt")),
            "dispatch epoch and attempt must be positive integers")
    reference(value.get("owner"))
    require(all(isinstance(value.get(k), str) and value[k].strip() for k in ("task_key", "request_digest")),
            "dispatch task_key and request_digest required")
    return value


def task_for_dispatch(state, ref, worker):
    """Check the immutable attempt identity; old attempts may reconcile results only.

    New-operation authority still comes exclusively from transact(operation_intent),
    which checks epoch, phase and running status against the fresh CAS snapshot.
    """
    dispatch_reference(ref)
    task = state["tasks"].get(ref["task_key"])
    require(task is not None and all(task.get(k) == ref[k] for k in
            ("epoch", "owner", "attempt", "request_digest")), "dispatch reservation mismatch")
    require(task.get("worker") == reference(worker), "dispatch worker mismatch")
    return task



DECIDED_KINDS = ("followup_start", "followup", "proof")
FOLLOWUP_DESTS = ("sid", "timer", "pending", "issue", "skip")
INBOX_ACK_RE = re.compile(r"inbox-watch(?:-stale)?@\d+")
WAKE_ACK_RE = re.compile(r"feishu-bridge(?:-down)?@\d+")

def decided_record_check(doc) -> str:
    """代定记录的共同校验；本机追加、读取与git提交都用这一处。"""
    if (not isinstance(doc, dict) or not isinstance(doc.get("at"), (int, float))
            or not isinstance(doc.get("me"), str) or not isinstance(doc.get("text"), str) or not doc["text"]):
        return "代定账每行要有at、me、text"
    if "sids" in doc and (not isinstance(doc["sids"], list)
                          or any(not isinstance(s, str) or not re.fullmatch(r"[0-9a-f-]{8,}", s)
                                 for s in doc["sids"])):
        return "代定账sids要是会话ID或至少8位前缀的数组"
    if "inbox" in doc and (not isinstance(doc["inbox"], list) or not doc["inbox"]
                           or any(not isinstance(s, str) or not INBOX_ACK_RE.fullmatch(s) for s in doc["inbox"])):
        return "代定账inbox要是inbox-watch@<叫醒时刻>的非空数组"
    if "wake" in doc and (not isinstance(doc["wake"], list) or not doc["wake"]
                          or any(not isinstance(s, str) or not WAKE_ACK_RE.fullmatch(s) for s in doc["wake"])):
        return "代定账wake要是feishu-bridge@<起点>的非空数组"
    if "proof" in doc and (not isinstance(doc["proof"], str) or not doc["proof"]):
        return "代定账proof要是非空字符串"
    kind = doc.get("kind")
    if kind is None:
        return ""
    if not isinstance(kind, str):
        return "代定账kind要是字符串"
    if kind not in DECIDED_KINDS:
        return ""       # 以后再加的kind：版本落后的机器只做公共校验，不整份拒收
    if "sids" in doc or "proof" in doc:
        return "代定账的起点、去处、证据行不带sids与proof"
    if kind == "followup":
        keys = doc.get("keys")
        if not (isinstance(doc.get("report"), str) and doc["report"] and isinstance(keys, dict) and keys
                and all(isinstance(k, str) and k and isinstance(v, str) for k, v in keys.items())):
            return "去处行要有report与非空的keys（{条目键: 去处}）"
        if any(v.split(":", 1)[0] not in FOLLOWUP_DESTS for v in keys.values()):
            return f"去处只认{'、'.join(k + ':' for k in FOLLOWUP_DESTS)}"
    if kind == "proof" and not (isinstance(doc.get("ref"), str) and re.fullmatch(r"[0-9a-f]{6}", doc["ref"])):
        return "证据行要有6位决定号ref"
    return ""


def validate_command(command, *, registry, profile, state, authorize, profile_allowed,
                     now, max_capability_age, max_profile_age, conditions=()):
    """P1 validation only. This neither writes intent nor executes a port.

    A future application adapter must supply a fresh control snapshot and repeat
    its existing CAS/intent checks at execution. A valid envelope is no authority.
    Authorization callbacks receive the original source, including agent/system.
    """
    from cutlet_schema import validate
    from cutlet_health import observation
    cmd = validate('Command', command)
    execution = validate('ExecutionProfile', profile)
    require(authorize(cmd) is True, 'authorization not established')
    require(profile_allowed(cmd, execution) is True, 'execution profile not authorized')
    for field in ('unix_identity', 'file_access', 'credential_mode', 'isolation'):
        observed = observation(execution[field], now=now, stale_after=max_profile_age)
        require(observed['status'] == 'known' and observed['freshness'] == 'fresh',
                f'execution profile {field} not verified')
    capability = registry.query(cmd['target']['harness'], cmd['operation'],
                                execution['runtime'], cmd['target']['env'],
                                now=now, max_age=max_capability_age, conditions=conditions)
    require(capability['status'] == 'supported', capability['reason'])
    ref = cmd['task_ref']
    require(ref is not None or capability.get('read_only') is True,
            'task_ref required for an action without an explicit read-only registration')
    if ref is not None:
        require(state['phase'] == 'active' and state['epoch'] == ref['epoch'], 'stale/frozen command')
        task = state['tasks'].get(ref['task_key'])
        require(task is not None and all(task.get(k) == ref[k] for k in ('attempt', 'epoch'))
                and task['status'] == 'running', 'command task attempt is not running')
        require(task.get('worker') == reference(cmd['target']), 'command target is not claimed worker')
    return cmd



def validate_ui_command(command, *, registry, profile, window, authorize, profile_allowed,
                        now, max_capability_age, max_profile_age, conditions=(),
                        snapshots=(), windows_complete=False, max_window_age=60):
    """Ordinary application actions. Never manufacture a task/worker claim.

    Authorization and perform/journal belong to the original application. A
    validated UICommand is not an authorization token or an operation receipt.
    """
    from cutlet_schema import validate
    from cutlet_health import observation
    cmd = validate('UICommand', command)
    execution = validate('ExecutionProfile', profile)
    current_window = validate('WindowContext', window)
    require(cmd['operation'] in {'create_interactive', 'open_existing', 'interrupt', 'archive'},
            'unsupported UI operation')
    require(cmd['source']['kind'] == 'human' and bool(cmd['source']['evidence']),
            'original UI authorization not established')
    require(authorize(cmd) is True, 'original application authorization not established')
    require(cmd['window'] == current_window, 'UI window context changed')
    require(profile_allowed(cmd, execution) is True, 'execution profile not authorized')
    require(cmd['target']['env'] == execution['location'], 'UI target environment differs from execution')
    if cmd['operation'] == 'create_interactive':
        validate('CreateTarget', cmd['target'])
        require(all(cmd['target'][k] == current_window[k] for k in ('workspace', 'window_id')),
                'UI creation target differs from its window')
    else:
        validate('SessionRef', cmd['target'])
    require(bool(current_window['evidence']), 'UI window evidence missing')
    require(all(type(e['observed_at']) in (int, float) and 0 <= now - e['observed_at'] <= max_profile_age
                for e in current_window['evidence']), 'UI window context stale')
    for field in ('unix_identity', 'file_access', 'credential_mode', 'isolation'):
        observed = observation(execution[field], now=now, stale_after=max_profile_age)
        require(observed['status'] == 'known' and observed['freshness'] == 'fresh',
                f'execution profile {field} not verified')
    cap = registry.query(cmd['target']['harness'], cmd['operation'], execution['runtime'],
                         cmd['target']['env'], now=now, max_age=max_capability_age, conditions=conditions)
    require(cap['status'] == 'supported', cap['reason'])
    if cmd['operation'] != 'open_existing':
        require(cap.get('read_only') is not True, 'UI write action cannot be read_only')
    if cmd['operation'] in {'interrupt', 'archive'}:
        from cutlet_windows import presence
        observed = presence(cmd['target'], snapshots, complete=windows_complete, now=now, max_age=max_window_age)
        require(observed['status'] == 'known' and observed['freshness'] == 'fresh'
                and observed['value'] is False, 'session window presence is occupied or unknown')
    return cmd



def validate_ui_receipt(command, receipt):
    from cutlet_schema import validate
    cmd = validate('UICommand', command)
    result = validate('UIReceipt', receipt)
    require(result['command_id'] == cmd['id'], 'UI receipt command mismatch')
    if result['status'] in {'confirmed', 'not_applied'}:
        require(bool(result['evidence']) and all(e['observed_at'] is not None for e in result['evidence']),
                'UI receipt recheck evidence missing')
    if result['status'] == 'not_applied':
        require(bool(result['reason'].strip()), 'UI not_applied receipt reason missing')
    if result['status'] == 'confirmed':
        ref = result['target']
        require(ref is not None and bool(ref['source']['ref']), 'UI receipt native target missing')
        require(all(ref[k] == cmd['target'][k] for k in ('harness', 'env')), 'UI receipt target mismatch')
        if cmd['operation'] != 'create_interactive':
            require(ref['id'] == cmd['target']['id'], 'UI receipt native id mismatch')
    return result
