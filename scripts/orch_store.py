"""编排数据的写入：已读、认领、上一棒这三类记录的格式与落盘，只此一处。

以前这些写操作长在宿主仓库根目录的 `tools/spawn-session.py` 里，鸡排哥只读。要让Claude Code以外的宿主
也写得出同样的文件，格式与落盘挪到核心，`spawn-session.py`
改为调这里，它的命令行、输出与退出码不变。文件位置与字段见 `docs/CONTRACT.md` 「编排数据」一节。

只管文件：认领记录推上工作数据目录origin那一套（`_append_claim`、`_push_onto_origin`）仍在 `spawn-session.py`，
它是Claude Code侧的传输方式；宿主应用的上下文仓库由网关自动提交，用本机追加（`append_line_local`）。

状态目录默认在HOME下（`~/.cache/claude-auto-handoff`）。宿主应用的按人HOME在沙盒回收后还在
，所以不另设根目录配置；
每个函数都收 `state_dir` 参数，调用方在调用时传入（`spawn-session.py` 的测试会改它的 `STATE_DIR`）。

命令行：

    python3 orch_store.py init-root [<根>] 工作根下建好 plans/ 与 handoffs/；不给根就读适配配置 workRootEnv 指的变量
    python3 orch_store.py read <回报文件> 记那份回报已读（认它的是派出时写的状态记录）

宿主应用编排看板的「派出」「接力」，参数是stdin上的一个JSON对象：

    dispatch {title, task, parent} 写一份分支交接，回 {handoff, report, prompt, name}
    relay-ask {session, boot} 接力：定交接路径、记排队，回 {handoff, instruction, ...}
    relay-status {boot, busy: [会话ID]} 排队中的接力各在什么状态，回 {relays: {会话ID: {state, ...}}}
    relay-launch {session, boot} 过了校验的那份：占位，回下一棒的 {prompt, name, handoff, report}
    relay-fix {session, boot} 没过校验的那份：回「请它改」的 {instruction, problems}
    relay-drop {session} 撤掉排队（放弃、或用户点了「知道了」）
    record {child, parent, kind, handoff, report, title} 记上一棒（`<状态目录>/<子会话>.json`）

`dispatch`、`relay-ask` 的工作根同 `init-root`（stdin里可给 `root`）。`boot` 是宿主这次进程的标识，换了就是沙盒回收过。

都是写编排数据：适配配置读不了就拒绝（`adapter.require_ok`），退出码3；参数不合格回 `ok: false` 加原因，退出码1。

只用标准库。
"""
from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

STATE_DIR = Path(os.path.expanduser("~/.cache/claude-auto-handoff"))
READS_NAME = "reads"            # 已读记录的子目录
STATE_LOCK_NAME = ".lock"       # 「过闸检查 → 写starting」与写已读的互斥
COMMIT_LOCK_NAME = ".commit-lock"   # 提交与本机追加认领记录的互斥
STATE_FORMAT = 1                # 状态记录里的 `v`
CONTINUE_ROUNDS_MAX = 3          # 续跑与回报复查共用的接力链上限；闸在 spawn-session.py


ORCH_WAIT_NAME = "orch-wait"    # 编排会话等待的心跳与基线所在的子目录（写的一侧是 orch_patrol.py）
ORCH_WAIT_EVERY = 300           # 心跳里没写间隔时按这个算
# 「办完」的线攒着叫：回报写好满这么多秒还没人管，等待才为它单独叫醒；
# orch_patrol.py 的 wait_step 按它攒，spawn-session 的「免唤醒」按它告诉线最晚多久会被处理。
DONE_BATCH_SEC = 3600
# 合批窗口：等待查到第一件要叫醒的新项后再等这么多秒，把这段时间里冒出来的一起列出；
# 窗口里每 BATCH_EVERY 秒查一次。spawn-session 的「免唤醒」按它与 ORCH_WAIT_EVERY 告诉线大约多久会被处理。
BATCH_SEC = 600
BATCH_EVERY = 60
ORCH_BRIEF_NAME = "orch-brief"  # 定时简报缓存：上次简报时刻、待决文件快照；代定账在<根>/handoffs/orch-decided.jsonl
ORCH_DECIDED_NAME = "orch-decided.jsonl"
ORCH_REMINDERS_NAME = "orch-reminders.json"
REMINDER_NUMBER_MAX = 999


def reminders_check(raw) -> str:
    """持久化与writer共用。deleted为编号墓碑；去重时间含未展示的miss更新。"""
    import math
    if not isinstance(raw, dict):
        return "提醒状态顶层要是对象"
    numbers = set()
    for cid, row in raw.items():
        if not isinstance(cid, str) or not cid or not isinstance(row, dict):
            return "提醒状态需id到对象的映射"
        for key in ("no", "n", "miss"):
            if type(row.get(key)) is not int or row[key] < 0:
                return f"{cid}的{key}需非负整数"
        if row["no"] > REMINDER_NUMBER_MAX:
            return "稳定编号超出范围"
        if row["no"] and row["no"] in numbers:
            return "稳定编号重复"
        if row["no"]:
            numbers.add(row["no"])
        for key in ("first", "last", "updated", "deleted"):
            if key not in row and key in ("updated", "deleted"):
                continue
            v = row.get(key)
            if type(v) not in (int, float) or not math.isfinite(v) or v < 0:
                return f"{cid}的{key}需非负有限时间"
    return ""

# 代定账里带 `kind` 的行；不带 `kind` 的是原有的决定行
# 消息监视叫醒项的「已处理」：`--orch-decided … --sids inbox-watch@<叫醒时刻epoch秒>` 记进决定行的 `inbox` 字段（不进 `sids`，
# 版本落后的机器校验sids时不认这种写法，整份代定账会写不进去）；同一个叫醒时刻不再叫醒，读的一侧是 orch_patrol.inbox_unacked
# 飞书桥叫醒项（0.64.1，`feishu-bridge@<起点>`、`feishu-bridge-down@<最后心跳>`）的「已处理」：同样写在 `--sids`，但记进决定行的 `wake`
# 字段、不进 `inbox`：0.61.2–0.64.0 校验 inbox 时只认 inbox-watch，多一个它们不认的id会让这些版本整份代定账写不进去；
# 它们对不认识的新字段不查。读的一侧同是 orch_patrol.inbox_unacked
ORCH_SWITCH_NAME = "orch-switch.json"   # 编排会话的自动叫醒开关（写的一侧是 orch_patrol.py 的 write_switch）
BOOKKEEPING_ERRORS_NAME = "orch-bookkeeping.err.jsonl"
INFLIGHT_STAMP_RE = re.compile(r"^更新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}", re.M)


def inflight_updated_at(text: str) -> float:
    """台账表头的北京时间，精确到分钟；写入方与陈旧核对共用解析，无表头或坏日期返回0。"""
    match = INFLIGHT_STAMP_RE.search(text)
    if not match:
        return 0
    try:
        return datetime.strptime(match.group()[len("更新："):], "%Y-%m-%d %H:%M").replace(
            tzinfo=timezone(timedelta(hours=8))).timestamp()
    except ValueError:
        return 0


def only_orch(sid: str = "", state_dir=None) -> bool:
    """只认护栏缓存的现任最后一棒；未配置、缓存坏、没有调用会话ID都不写。"""
    sid = sid or os.environ.get("CLAUDE_CODE_SESSION_ID", "")
    if not sid:
        return False
    try:
        with open(_dir(state_dir) / "orch-guard.json", encoding="utf-8") as fh:
            doc = json.load(fh)
        return isinstance(doc, dict) and doc.get("holder") == sid
    except (OSError, ValueError):
        return False


def bookkeeping_error(action: str, error: str, state_dir=None, **extra) -> None:
    """副作用失败的共同账；warning为真表示只提醒（例如read没对上事项）。记账失败也不影响主动作。"""
    try:
        path = _dir(state_dir) / BOOKKEEPING_ERRORS_NAME
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
            fh.write(json.dumps({"at": time.time(), "me": os.environ.get("CLAUDE_CODE_SESSION_ID", ""),
                                 "action": action, "error": error, **extra}, ensure_ascii=False) + "\n")
    except Exception as e:
        print(f"[orch-bookkeeping] 错误账也写不了：{e}", file=sys.stderr)


sys.path.insert(0, str(Path(__file__).resolve().parent))
import cutlet_commands as _core
import platform_compat

DECIDED_KINDS = _core.DECIDED_KINDS
FOLLOWUP_DESTS = _core.FOLLOWUP_DESTS
INBOX_ACK_RE = _core.INBOX_ACK_RE
WAKE_ACK_RE = _core.WAKE_ACK_RE


def decided_record_check(doc) -> str:
    """Compatibility entry; the single record validator lives in the pure core."""
    return _core.decided_record_check(doc)



_decided_rows_cache: dict = {}


def decided_rows_cache_reset() -> None:
    """清空进程内代定账记忆，供测试隔离使用。"""
    _decided_rows_cache.clear()


def decided_rows(path, *, strict: bool = False) -> list:
    """读代定账；坏行略过，strict逐次读盘，校验失败就拒绝追加。

    普通读取每次stat，按绝对路径与文件版本复用解析结果，每个路径只留最新一份。
    返回列表可独立增删；其中的行字典及嵌套内容只读，调用方不得修改。
    """
    cache_path = os.path.abspath(path) if not strict else None
    out = []
    try:
        stat = os.stat(path)
        stamp = (stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size)
        if not strict:
            cached = _decided_rows_cache.get(cache_path)
            if cached is not None and cached[0] == stamp:
                return list(cached[1])
            _decided_rows_cache.pop(cache_path, None)
        with open(path, encoding="utf-8") as fh:
            for ln in fh:
                try:
                    doc = json.loads(ln)
                    error = decided_record_check(doc)
                    if error:
                        raise ValueError(error)
                    out.append(doc)
                except ValueError:
                    if strict:
                        raise
    except FileNotFoundError:
        if not strict:
            _decided_rows_cache.pop(cache_path, None)
        return []
    except (OSError, UnicodeError):
        if strict:
            raise
        _decided_rows_cache.pop(cache_path, None)
        return []
    if not strict:
        _decided_rows_cache[cache_path] = (stamp, tuple(out))
    return out


def decided_append_check(mine: bytes, theirs: "bytes | None" = None) -> str:
    """校验完整JSONL快照及相对远端的追加关系；分叉时保留双方，拒绝覆盖。"""
    if theirs is not None and not mine.startswith(theirs):
        return "本机代定账不是origin那份的追加，两边都没动"
    for n, line in enumerate(mine.splitlines(), 1):
        try:
            err = decided_record_check(json.loads(line))
        except (ValueError, UnicodeError) as e:
            err = str(e)
        if err:
            return f"代定账第{n}行：{err}"
    return ""


def _proc_start(pid) -> str:
    """进程启动标识，读不了返回空串；macOS固定UTC+C locale供等待心跳跨进程比较。"""
    try:
        return platform_compat.proc_starttime(int(pid)) or ""
    except Exception:
        return ""


def wait_heartbeat(sid: str, state_dir=None, now: "float | None" = None) -> "tuple[bool, float]":
    """编排会话 `sid` 的等待挂没挂着 → `(在等, 最后一次检查的时刻)`。心跳 `orch-wait/<sid>.json`（`{session, pid, start, at,
    every}`，orch_patrol.py 每次检查写）里的进程活着、启动时刻对得上（防pid复用）、`at` 不早于两个间隔，才算在等。
    巡检摘要的 `patrol.waiting`（orch_patrol.py）与 spawn-session 的「免唤醒」都按这一条判。"""
    hb: dict = {}
    if sid:
        try:
            with open(_dir(state_dir) / ORCH_WAIT_NAME / f"{sid}.json", encoding="utf-8") as fh:
                hb = json.load(fh)
        except Exception:
            hb = {}
    hb = hb if isinstance(hb, dict) else {}
    at = hb.get("at") if isinstance(hb.get("at"), (int, float)) else 0
    every = hb.get("every") if isinstance(hb.get("every"), (int, float)) and hb.get("every") > 0 else ORCH_WAIT_EVERY
    pid = hb.get("pid")
    alive = isinstance(pid, int) and pid > 0 and bool(hb.get("start")) and _proc_start(pid) == hb.get("start")
    fresh = at >= (time.time() if now is None else now) - 2 * every
    return bool(alive and fresh), at


def switch_on(path=None, state_dir=None) -> bool:
    """编排会话的自动叫醒开关开着没有（`orch-switch.json` 的 `on`）；没有或读不了都当开。
    巡检等待（orch_patrol.py 的 `read_switch`）与 spawn-session 的「免唤醒」按这一处判。"""
    p = Path(path) if path else _dir(state_dir) / ORCH_SWITCH_NAME
    try:
        with open(p, encoding="utf-8") as fh:
            return json.load(fh).get("on") is not False
    except Exception:
        return True


def read_frontmatter(path) -> dict:
    """md文件开头 `---` 之间的 `键: 值`（只认一层、去掉行尾 ` #` 注释与引号）；没有或读不了是空dict。"""
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return {}
    if not lines or lines[0].strip() != "---":
        return {}
    out: dict = {}
    for ln in lines[1:]:
        if ln.strip() == "---":
            return out
        m = re.match(r"\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$", ln)
        if m:
            v = re.sub(r"\s+#.*$", "", m.group(2)).strip().strip("'\"")
            out[m.group(1)] = v
    return {}


def work_groups(root, slug_re, dir_name: str = "groups") -> list:
    """事务组（`<根>/handoffs/<dir_name>/<slug>.md`）→ `[{slug, name, status, bad}]`，按文件名排序；
    没有这个目录是空表（= 没配置）。`*.log.md` 不是组，retired的不列；缺slug或name、slug与文件名不符记进`bad`。
    组元数据只读取slug、name与status。"""
    d = os.path.join(root, "handoffs", dir_name) if root else ""
    try:
        names = sorted(os.listdir(d)) if d else []
    except OSError:
        return []
    out = []
    for n in names:
        if not n.endswith(".md") or n.endswith(".log.md") or not slug_re.fullmatch(n[:-3]):
            continue
        meta = read_frontmatter(os.path.join(d, n))
        if meta.get("status") == "retired":
            continue
        slug = n[:-3]
        bad = [k for k in ("slug", "name") if not meta.get(k)]
        if meta.get("slug") and meta["slug"] != slug:
            bad.append("slug≠文件名")
        out.append({"slug": slug, "name": meta.get("name") or slug, "status": meta.get("status") or "",
                    "bad": bad})
    return out


def safe_id(sid) -> str:
    """会话ID → 文件名：只留字母数字与 `_.-`。"""
    return re.sub(r"[^A-Za-z0-9_.-]", "_", str(sid))


def _dir(state_dir) -> Path:
    return Path(state_dir) if state_dir is not None else STATE_DIR


@contextlib.contextmanager
def _flock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def state_lock(state_dir=None):
    return _flock(_dir(state_dir) / STATE_LOCK_NAME)


def commit_lock(state_dir=None):
    return _flock(_dir(state_dir) / COMMIT_LOCK_NAME)


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(f"{path.name}.tmp{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


# ── 子会话状态记录（上一棒）───────────────────────────────────────────────

HANDOFF_KIND_RE = re.compile(r"[ \t*_]*交接类型[ \t*_]*[:：][ \t*_]*(接力|分支)")


def handoff_kind(path, fallback: str = "relay") -> str:
    """首个非空行声明的类型；没声明是接力，读不到用调用方给的 fallback。"""
    try:
        with open(path, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.strip():
                    m = HANDOFF_KIND_RE.match(line)
                    return "branch" if m and m.group(1) == "分支" else "relay"
    except Exception:
        return fallback
    return "relay"


def relay_chain(sid: str, *, load=None, state_dir=None) -> list:
    """沿 parent 只走接力边，含本棒；旧记录按交接声明解释，分支、续跑、缺记录或环处停止。"""
    load = load or (lambda key: load_state(key, state_dir))
    out, seen, current = [sid], {sid}, sid
    while True:
        st = load(current) or {}
        if not st or st.get("kind") == "continue":
            return out
        handoff = st.get("handoff")
        fallback = st.get("kind") or "relay"
        kind = handoff_kind(handoff, fallback) if isinstance(handoff, str) else fallback
        parent = st.get("parent")
        if kind != "relay" or not parent or parent in seen:
            return out
        out.append(parent)
        seen.add(parent)
        current = parent


def load_state(sid: str, state_dir=None) -> dict:
    """`<状态目录>/<sid>.json`；没有、坏了或不是对象返回空dict。"""
    try:
        with open(_dir(state_dir) / f"{safe_id(sid)}.json", encoding="utf-8") as fh:
            st = json.load(fh)
        return st if isinstance(st, dict) else {}
    except Exception:
        return {}


def save_state(sid: str, st: dict, state_dir=None) -> None:
    """整份写回（临时文件加 `os.replace`），顺手写 `v`。`parent` 是上一棒，`report`、`kind` 等见契约。"""
    d = _dir(state_dir)
    d.mkdir(parents=True, exist_ok=True)
    st["v"] = STATE_FORMAT
    path = d / f"{safe_id(sid)}.json"
    tmp = path.with_suffix(f".tmp{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(st, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, path)



# ── 开机纪元与环境停机─────────────────────────────────────
# 整台环境停机重启时，所有子会话连同 `_run` 一起被杀，状态记录停在 running。写 starting 时记下
# `host_epoch`，之后纪元变了就知道那条线是停机打断的。和上面命令行说明里的 `boot`（宿主这次进程的标识，
# 宿主应用按它认沙盒回收）不是一回事：`host_epoch` 只看这台机器（VM重启或容器重启）。
CAUSE_ENV_STOP = "env_stop"     # 状态记录 `cause` 的取值：环境停机打断（`status` 记 failed，不另立状态）
_EPOCH_CACHE: list = []


def host_epoch() -> "str | None":
    """Linux为`<boot_id>:<PID 1启动时刻>`，macOS为`<bootsessionuuid>:<PID 1启动时刻>`。
    一个进程的生命期里不会变，进程内缓存；读不到返回None。"""
    if _EPOCH_CACHE:
        return _EPOCH_CACHE[0]
    val = platform_compat.host_epoch()
    _EPOCH_CACHE.append(val)
    return val


def loadavg() -> "list | None":
    """1、5、15分钟负载；读不到返回None。"""
    return platform_compat.loadavg()


def boot_time() -> int:
    """本次开机时刻（Unix整数秒）；读不到返回0，保留native_rollouts的导入入口。"""
    return platform_compat.boot_time()


def env_stopped(st: dict, epoch: "str | None" = None) -> bool:
    """这条子会话状态记录是不是被停机或断线打断的。判据只此一处（spawn-session 的 revive、status 与看板共用）：
    带 `parent`，且已被标 `cause == env_stop`，或 status 是 starting/running、带 `host_epoch`，并且
    ① 和本次纪元不同（整机重启），或 ② 纪元相同、记了pid、那个 `_run` 已不在（开机号不变、进程被杀，
    如整棵进程树被SIGKILL；`_run` 正常结束前一定先写终态，停在running只会是被杀）。
    没有 `host_epoch` 的老记录、读不到本次纪元时一律不认（不认就不自动续）。"""
    if not isinstance(st, dict) or not st.get("parent"):
        return False
    if st.get("cause") == CAUSE_ENV_STOP:
        return True
    if st.get("status") not in ("starting", "running"):
        return False
    rec = st.get("host_epoch")
    now = epoch if epoch is not None else host_epoch()
    if not (rec and now):
        return False
    return rec != now or (bool(st.get("pid")) and not run_alive(st["pid"]))


def run_alive(pid, key: str = "") -> bool:
    """`_run` 进程还在：pid活着且命令行里有 `_run`（防pid复用），给了 `key` 时命令行里还要有这个记录键（容器重启后
    停在running的旧记录，pid可能被另一个会话的 `_run` 占着）；没权限查或读不到命令行时当它活着（不认就不自动续）。"""
    try:
        os.kill(int(pid), 0)
    except (ValueError, TypeError, ProcessLookupError):
        return False
    except PermissionError:
        return True
    args = platform_compat.proc_argv(int(pid))
    if args is None:
        return True
    return b"_run" in args and (not key or key.encode() in args)


# ── 在跑判据──────────────────
LIVE_STATUSES = ("starting", "running")
START_GRACE_SEC = 30    # 刚写starting、还没拿到 `_run` 的pid时，这么久之内算在跑（spawn-session 的 2 × WAIT_START_SEC）


def is_live(key: str, st: dict, now: "float | None" = None, grace: float = START_GRACE_SEC) -> bool:
    """这条状态记录的线在不在跑：status 是 starting/running，且 `_run` 的pid活着（`run_alive`，带记录键防pid复用）；
    或刚写了starting、还没来得及拿到pid（`grace` 秒内）。外派的占位记录（`remote`）与其余取值一律不算本机在跑。"""
    if not isinstance(st, dict):
        return False
    status = st.get("status")
    if status not in LIVE_STATUSES:
        return False
    if st.get("pid"):
        return run_alive(st.get("pid"), key)
    return status == "starting" and (time.time() if now is None else now) - (st.get("started") or 0) < grace


def live_children(state_dir=None, live=None) -> list:
    """本机在跑的子会话 `[(记录键, 状态记录)]`：带 `parent`、过 `is_live`。`live` 给调用方换判据入口（spawn-session
    传它自己的 `is_live` 包装，单测靠它打桩），默认就是 `is_live`。"""
    live = live or is_live
    return [(k, st) for k, st in _states(_dir(state_dir)) if st.get("parent") and live(k, st)]


def live_by_engine(state_dir=None) -> dict:
    """`{"claude": n, "codex": n}`：本机在跑的子会话按引擎数（`engine == "codex"` 算Codex），环境文件的
    `live_claude`/`live_codex` 与看板本机格都取它。"""
    live = live_children(state_dir)
    codex = sum(1 for _, st in live if st.get("engine") == "codex")
    return {"claude": len(live) - codex, "codex": codex}


def report_is_current(report, started) -> bool:
    """回报是不是这一轮写的：文件在、且mtime晚于这条记录的 `started`。早于它的是上一轮的结论
    （续跑沿用原来的回报文件），不能拿来判这一轮做完没有。"""
    try:
        return os.path.getmtime(report) > float(started or 0)
    except (OSError, TypeError, ValueError):
        return False

# ── 已读记录 ─────────────────────────────────────────────────────────────

def file_sha(path) -> "str | None":
    """sha256前16位；读不了返回 None。已读记录靠它判「读后又改过」。"""
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()[:16]
    except Exception:
        return None


def reads_dir(state_dir=None) -> Path:
    return _dir(state_dir) / READS_NAME


def load_read(sid: str, reads=None) -> dict:
    try:
        d = json.loads(((Path(reads) if reads is not None else reads_dir()) / f"{safe_id(sid)}.json")
                       .read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def write_read(sid: str, report_file, recorded_report: str, reads=None) -> dict:
    """记 `sid` 那份回报已读：`{sha, read_at, report}`。`report_file` 是拿来算sha的路径，
    `recorded_report` 是状态记录里写的回报路径（原样记下，看板按它对）。调用方负责持锁。"""
    d = Path(reads) if reads is not None else reads_dir()
    d.mkdir(parents=True, exist_ok=True)
    rec = {"sha": file_sha(report_file), "read_at": time.time(), "report": recorded_report}
    _write_atomic(d / f"{safe_id(sid)}.json", json.dumps(rec, ensure_ascii=False))
    return rec


def report_owner(report, state_dir=None) -> "tuple[str, str] | None":
    """哪个子会话的状态记录交的是这份回报：`(会话ID, 记录里写的回报路径)`；认不出返回 None。
    按真实路径比，只认带 `parent` 的记录（派出来的会话），续跑记录 `<sid>.c<秒>.json` 也算，同 `session_state.attach_reports`。"""
    want = os.path.realpath(report)
    d = _dir(state_dir)
    try:
        names = sorted(n for n in os.listdir(d) if n.endswith(".json"))
    except OSError:
        return None
    for n in names:
        try:
            st = json.loads((d / n).read_text(encoding="utf-8"))
        except Exception:
            continue
        rep = st.get("report") if isinstance(st, dict) else None
        if isinstance(rep, str) and rep and st.get("parent") and os.path.realpath(rep) == want:
            sid = re.sub(r"\.c\d+$", "", n[:-len(".json")])
            return sid, rep
    return None


def mark_read(report, state_dir=None) -> "str | None":
    """记这份回报已读，返回子会话ID；认不出是哪个子会话的回报返回 None、什么都不写。"""
    hit = report_owner(report, state_dir)
    if hit is None:
        return None
    sid, recorded = hit
    with state_lock(state_dir):
        write_read(sid, report, recorded, reads_dir(state_dir))
    return sid


def report_owners(states) -> dict:
    """`{回报路径: (记账的键, 状态记录)}`：同一份回报（分支子会话接力下去，几棒抄的是同一节）记在最初派出的那一棒上
    （`handoff == report_of` 的记录），没有就取排在前面的。`states` 是 `[(键, 状态记录)]`，键是状态文件名去掉 `.json`
    （续跑记录带 `.c<秒>`）。spawn-session 的 `report_rows` 按这个键读已读记录，`mark_sessions_read` 按它写。"""
    by_report: dict = {}
    for key, st in states:
        rep = st.get("report")
        if not rep or not st.get("parent"):
            continue
        cur = by_report.get(rep)
        first = st.get("handoff") == st.get("report_of")
        if cur is None or (first and cur[1].get("handoff") != cur[1].get("report_of")):
            by_report[rep] = (key, st)
    return by_report


def _states(d: Path) -> list:
    """状态目录里的 `[(键, 状态记录)]`，按文件名排，同 spawn-session 的 `all_states`；读不了的跳过。"""
    try:
        names = sorted(n for n in os.listdir(d) if n.endswith(".json"))
    except OSError:
        return []
    out = []
    for n in names:
        try:
            st = json.loads((d / n).read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(st, dict):
            out.append((n[:-len(".json")], st))
    return out


def mark_sessions_read(sids, state_dir=None) -> list:
    """把这几个会话交回的回报记成已读，返回记了的回报路径（0.54.9）。`session_board.py --done` / `--done-many` 调：
    派出者了结一个会话就是处理完了它的回报，已读不能只靠派出者另跑一条 `read`（11-10总台压缩上下文后改用 `cat` 读回报，
    此后一份已读都没记上，了结的会话全因「回报没读」摊在看板上）。
    会话的回报找法同 `session_state.attach_reports`：先看它自己的状态记录，没带回报再看它的续跑记录（新的在前）。
    回报文件还不在的不记（写出来之后照样未读）；当前版本已记过的不重写；记下之后回报又改了，看板照样显示「读后又改」。"""
    d = _dir(state_dir)
    states = _states(d)
    if not states:
        return []
    own = {k: st for k, st in states}
    conts: dict = {}
    for k in own:
        m = re.fullmatch(r"(.+)\.c(\d+)", k)
        if m:
            conts.setdefault(m.group(1), []).append((int(m.group(2)), k))
    owners = {os.path.realpath(r): (k, st) for r, (k, st) in report_owners(states).items()}
    out = []
    with state_lock(d):
        for sid in dict.fromkeys(s for s in sids if s):
            keys = [sid] + [k for _, k in sorted(conts.get(sid, ()), reverse=True)]
            rep = next((own[k]["report"] for k in keys if k in own and isinstance(own[k].get("report"), str)
                        and own[k]["report"] and own[k].get("parent")), "")
            sha = file_sha(rep) if rep else None
            if sha is None:
                continue
            key, st = owners.get(os.path.realpath(rep), (sid, {"report": rep}))
            if load_read(key, reads_dir(d)).get("sha") == sha:
                continue
            write_read(key, rep, st["report"], reads_dir(d))
            out.append(rep)
    return out


# ── 工作根 ───────────────────────────────────────────────────────────────

ROOT_DIRS = ("plans", "handoffs")       # 契约认工作根的判据是 `<根>/plans/` 在；交接、回报、认领记录在 handoffs/


def ensure_work_root(root) -> list:
    """在工作根下建好 `plans/` 与 `handoffs/`，返回这次新建的子目录名。根本身要已经存在：不替调用方造根。"""
    root = Path(root)
    if not root.is_dir():
        raise FileNotFoundError(f"工作根不存在：{root}")
    made = []
    for name in ROOT_DIRS:
        d = root / name
        if not d.is_dir():
            d.mkdir()
            made.append(name)
    return made


# ── 认领记录 ─────────────────────────────────────────────────────────────

CLAIMS_NAME = "claims.jsonl"


def claims_path(root) -> Path:
    return Path(root) / "handoffs" / CLAIMS_NAME


def claim_record(sid: str, work: str, group=None, env: str = "") -> str:
    """认领记录的一行。`group` 不是None时写组认领：不带 `work` 键，现有的归属解析读不到它，不改归属、不换届。
    `env` 是认领时所在的环境ID，空串不写这个键。"""
    at = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    if group is not None:
        return json.dumps({"session": sid, "group": group, "at": at}, ensure_ascii=False)
    rec = {"session": sid, "work": work, "at": at}
    if env:
        rec["env"] = env
    return json.dumps(rec, ensure_ascii=False)


def append_line(old: str, line: str) -> str:
    """在jsonl全文末尾追加一行：原文没以换行结尾先补一个。"""
    return old + ("\n" if old and not old.endswith("\n") else "") + line + "\n"


def append_line_local(path, line: str, state_dir=None) -> str:
    """在提交锁里给本机文件追加一行，不提交、不推；返回追加后的全文。"""
    path = Path(path)
    with commit_lock(state_dir):
        old = path.read_text(encoding="utf-8") if path.exists() else ""
        text = append_line(old, line)
        path.write_text(text, encoding="utf-8")
    return text


# ── 命令行 ───────────────────────────────────────────────────────────────

def _emit(ok: bool, **kw) -> int:
    print(json.dumps({"ok": ok, **kw}, ensure_ascii=False))
    return 0 if ok else 1


JSON_CMDS = ("dispatch", "relay-ask", "relay-status", "relay-launch", "relay-fix", "relay-drop", "record")


def _work_root(adapter, given: str = "") -> str:
    """工作根：命令行或stdin给的，否则读适配配置 `workRootEnv` 指的变量；都没有返回空串。"""
    root = given or os.environ.get(adapter.work_root_env(), "")
    return os.path.abspath(os.path.expanduser(root)) if root else ""


def _json_cmd(cmd: str, adapter) -> int:
    """派出与接力：参数是stdin上的一个JSON对象，实现在 `orch_handoff`。"""
    try:
        import orch_handoff as oh
    except ImportError:
        return _emit(False, error="派出与接力由宿主应用提供，本仓库不含")
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except ValueError as e:
        return _emit(False, error=f"stdin不是JSON：{e}")
    if not isinstance(req, dict):
        return _emit(False, error="stdin要是一个JSON对象")
    root = _work_root(adapter, req.get("root") if isinstance(req.get("root"), str) else "")
    boot = req.get("boot") if isinstance(req.get("boot"), str) else ""
    try:
        if cmd in ("dispatch", "relay-ask") and not root:
            return _emit(False, error=f"没给工作根，环境变量 {adapter.work_root_env()} 也没设")
        if cmd == "dispatch":
            return _emit(True, **oh.dispatch(root, req.get("title"), req.get("task"), req.get("parent")))
        if cmd == "relay-ask":
            return _emit(True, **oh.relay_ask(root, req.get("session"), boot))
        if cmd == "relay-status":
            busy = [x for x in req.get("busy") or [] if isinstance(x, str)]
            return _emit(True, relays=oh.relay_status(boot, busy))
        if cmd == "relay-launch":
            return _emit(True, **oh.relay_launch(req.get("session"), boot))
        if cmd == "relay-fix":
            return _emit(True, **oh.relay_fix(req.get("session"), boot))
        if cmd == "relay-drop":
            return _emit(True, dropped=oh.relay_drop(oh._check_uuid(req.get("session"), "这一棒")))
        return _emit(True, **oh.record(req.get("child"), req.get("parent"), req.get("kind"), req.get("handoff"),
                                       req.get("report") or "", req.get("title") or ""))
    except oh.HandoffError as e:
        return _emit(False, error=str(e))
    except OSError as e:
        return _emit(False, error=f"{type(e).__name__}: {e}")


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    usage = ("用法：orch_store.py init-root [<根>] | read <回报文件> | "
             + " | ".join(JSON_CMDS) + "（参数是stdin上的JSON）")
    if (not argv or argv[0] not in ("init-root", "read", *JSON_CMDS) or (argv[0] == "read" and len(argv) != 2)
            or len(argv) > 2 or (argv[0] in JSON_CMDS and len(argv) != 1)):
        print(usage, file=sys.stderr)
        return 2
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import adapter
    cmd = argv[0]
    if not adapter.require_ok(cmd):
        return 3
    if cmd in JSON_CMDS:
        return _json_cmd(cmd, adapter)
    if cmd == "init-root":
        root = _work_root(adapter, argv[1] if len(argv) == 2 else "")
        if not root:
            return _emit(False, error=f"没给工作根，环境变量 {adapter.work_root_env()} 也没设")
        try:
            made = ensure_work_root(root)
        except OSError as e:
            return _emit(False, error=str(e))
        return _emit(True, root=root, created=made)
    sid = mark_read(argv[1])
    if sid is None:
        return _emit(False, error="认不出是哪个子会话的回报，没记已读")
    return _emit(True, session=sid)


if __name__ == "__main__":
    sys.exit(main())
