#!/usr/bin/env python3
"""session-board 系统/账单指标采集 —— 给看板顶栏和每行补"驾驶舱"数据。

四个数据源，都是零 token（都不走 LLM 推理）。1、2 读本机；3、4 经官方 CLI 向各自的服务端查询
（外部账单插件 的计量读数、Ona 控制面的环境元数据），不是读本机文件，数据不出公司的系统：

1. proc_map() 每会话进程指标 {pid, rss_mb, cpu_pct, etime, cli_status, cli_waiting_for,
                   cli_status_ts, in_host, cli_holder, bg_shells}。认进程先读 CLI 自己写的会话注册表
                   `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`（见 cli_registry()），注册表里没有的
                   再按命令行里的 `--resume <session-uuid>` 补（老 CLI 没有注册表）。
                   VSCode 新开的会话命令行里不带会话 ID，只靠 argv 时 7 个活会话认不出 6 个。
2. wsl_stats() 开发环境整体：Linux/WSL 读 /proc/meminfo + /proc/stat；macOS 读 sysctl + vm_stat
                   + Mach 的 host_statistics（见 `_darwin_mem` / `_darwin_cpu_ticks`）。
3. usage_snapshot() 外部账单插件 账单：`外部账单插件 usage --format json`（周预算占比 + 今日花费），
                   带 120s 文件缓存（外部账单插件 自身另有 5min 缓存），fork 一次 ~0.2s 不拖慢刷新。
4. ona_env_lifetime() 本Ona环境的到期时刻：创建时间加政策天数与lockdownAt取较早者，带6小时
                   文件缓存；不在 Ona 里返回 None，在 Ona 里取不到返回带成因的 `{error}`。
5. ona_pat_expiry() 本人 Ona PAT（`ONA_USER_PAT`）的到期时刻：解 JWT payload 的 `exp`，不出网、
                   不 fork；没配或看不出到期日返回 None。

诚实的两个局限（README 也写）：
- ps 的 %CPU 是进程【生命周期均值】不是瞬时值——刚跑完停下的会话 CPU% 可能仍偏高。
  内存(RSS)是即时真值无此问题。要瞬时 CPU 得两次采样差（更重），第一版不做。
- 外部账单插件 usage 是【整个账户】维度、不区分会话——只能放全局顶栏，不能做成每行一列
  （否则误导成"某会话花了多少"）。
- macOS 没有 /proc：整体资源与每会话 CPU 走上面那几样 macOS 自带的接口；会话注册表的校验改用 `ps`
  （见 `_darwin_ps`）。后台命令（`_bg_shells`）在 macOS 上仍不判。别的平台都静默退化为空，看板照常跑。
"""
from __future__ import annotations

import base64
import calendar
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

from ona_env_policy import expires_at
import platform_compat

# usage 本地缓存：避免每次刷新都 fork 外部账单插件。外部账单插件 自身 5min 缓存，这里再叠 120s。
_USAGE_CACHE = os.path.expanduser("~/.cache/session-board/usage.json")
_USAGE_TTL = 120  # 秒
# 周窗刚切换后这么多秒内，`week_pace` 的周占比可能还是上周末的缓存读数（快照缓存只按修改时间判新鲜）；`pool_day` 在此期间记读不到。
WEEK_ROLL_STALE_SECONDS = _USAGE_TTL + 30

# 匹配 VSCode Claude Code 扩展拉起的会话进程（native-binary/claude），排除 外部账单插件 自己
_CLAUDE_PROC_MARK = "native-binary/claude"


def resume_sid(parts: list) -> str:
    """从 ps args token 列表抽 claude 的 --resume UUID。兼容两种调用形式:
    CLI 的 `--resume <uuid>`(空格分隔) 与 VSCode 扩展的 `--resume=<uuid>`(等号连写)。
    只认一种会让对应环境 pid 映射失败、资源列静默消失(见 session_board.py --selftest)。"""
    for i, tok in enumerate(parts):
        if tok.startswith("--resume="):
            return tok.split("=", 1)[1]
        if tok == "--resume" and i + 1 < len(parts):
            return parts[i + 1]
    return ""


# —— CLI 会话注册表：会话此刻在忙 / 在等你 / 停着，CLI 自己写在盘上 ——
#
# Claude Code（2.1.x）给每个活进程落一份 `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`，进程正常
# 退出时自己删掉。官方 VS Code 扩展判「别的窗口、终端里的会话」读的就是它（busy→running、
# waiting→waiting、其余→idle，procStart 防 pid 复用，同一会话多条取 waiting > running > idle）。
# 同一会话多条时**这里与官方的取法不同**，取本窗口起的、其次最晚启动的那条（0.11.25），理由见 `cli_registry`。
#
# 它补上了 transcript 天生缺的那一块：**权限弹窗不写 transcript**，「在跑工具」与「卡在等你
# 点允许」在盘上一模一样。以前只能靠 Notification hook 落标记，而那条路还要求 argv 带
# `--resume` 才认得出进程 —— VSCode 新开的会话一个都认不出。
#
# 从 CLI 二进制核实过的语义（2.1.286），改判规则在 session_state.cli_override()：
#   · status 来自 {running:"busy", requires_action:"waiting", idle:"idle"}；后台有 agent /
#     进程内队友 / workflow 在跑时主进程保持 busy（后台 shell 不算）。`claude -p` 也写。
#   · waitingFor 只有 AskUserQuestion 与 `dialog:*` 记成 "input needed"，其余一律
#     "permission prompt"（包括 ExitPlanMode 的计划审批框）；非等待态时它是 null。
#   · procStart 是**字符串**；pidDomain = `linux:${machine-id}:${readlink /proc/self/ns/pid}`；
#     statusUpdatedAt 是毫秒。macOS 上（2.1.318 实测）procStart 是 UTC 下 `ps -o lstart=` 那串
#     （`Fri Nov  6 03:32:08 2026`），pidDomain 是 `darwin`。
#
# 【fail 方向】逐条校验，结论三选一（`cli_record_verdict`）：
#   · adopted            采用；
#   · gone               pid 不在了或 procStart 对不上（procStart 缺失时：那个 pid 不是 claude
#                        进程）—— 崩溃留下的旧文件，当作没有记录；
#   · unreadable:<原因>  格式认不出（JSON 坏、字段缺失或类型不对、pidDomain 不符、文件超大）
#                        —— 说明格式可能变了。**这一类不能静默当没有**：那正是「自信的绿」的
#                        来路。原因被抄进 SessionInfo.cli_unreadable，看板据此挂 `?`、不判「已中断」。
# 校验在 Linux 读 /proc，在 macOS 读 `ps`（`_darwin_ps`）；两样都没有的平台整体不用注册表，行为同以前。
CLI_SESSIONS_DIR: "str | None" = None   # None = 调用时按 session_state._CLAUDE_HOME 解析；测试改它
CLI_STATUSES = ("busy", "idle", "waiting", "shell")
_CLI_REG_MAX_BYTES = 256 * 1024          # 同官方上限（262144）
# 最近一次 proc_map() 的「认不出」判定 {session_id: 原因}。**不进 proc_map 的返回值**：
# 那个 dict 有四个调用方，删除/归档守卫里 `sid in proc_map()` 就是「它活着」的意思，
# 塞进占位条目会改掉那层语义。e2e 测试把 proc_map 整个换成桩，这里自然是空的。
_LAST_REG_UNREADABLE: dict = {}


class RegistryIssues(dict):
    """仍按sid映射不可识别原因；目录采集失败只放Python属性，不混入会话键。"""
    def __init__(self, *, unavailable: bool = False):
        super().__init__()
        self.unavailable = unavailable


class ProcessMap(dict):
    """完整进程表及同次采样的错误来源；兼容既有dict消费者，属性不进入JSON。"""
    def __init__(self):
        super().__init__()
        self.unreadable: dict = {}
        self.unavailable = False


def _cli_sessions_dir() -> str:
    """注册表目录。**调用时**才解析、只认模块属性 —— 测试改 `CLI_SESSIONS_DIR` 就够了；
    也不在模块顶层 import session_state（本模块对它一律懒加载，方向不能反）。

    取 `PROJECTS_DIR` 的上一级，而不是 `_CLAUDE_HOME`：两者同源（都认 `CLAUDE_CONFIG_DIR`），
    但后者是私名，`test_eeg_boundary_gate` 的棘轮不许新增跨模块私名取用。"""
    if CLI_SESSIONS_DIR is not None:
        return CLI_SESSIONS_DIR
    from session_state import PROJECTS_DIR
    return os.path.join(os.path.dirname(PROJECTS_DIR), "sessions")


def _darwin_ps(pid: int, field: str) -> "str | None":
    """macOS：`ps -o <field>= -p <pid>` 去掉首尾空白。进程不在（ps 退出码非 0）或读失败返 None。

    `lstart` 在 UTC 下读：CLI 写进注册表的 procStart 是 UTC 的 lstart，本地时区读出来差几个钟头，
    整张注册表会被判成「进程已不在」（2.1.318 实测，东八区差 8 小时）。"""
    return platform_compat.darwin_ps(pid, field)


def _registry_checkable() -> bool:
    """注册表校验得了吗：Linux 有 /proc；macOS 要 ps 跑得起来（拿本进程试一次）。都不成就整体不用注册表。

    macOS 那一试不能省：ps 跑不起来时每条记录都会被判成「进程已不在」，`registry_trace` 随之说
    「注册表里没有它」，删除守卫就会放过一个还开着的会话。"""
    return platform_compat.registry_checkable()


def _proc_alive(pid: int) -> bool:
    """这个 pid 现在有没有进程。"""
    return platform_compat.proc_alive(pid)


def _proc_stat_fields(pid: int) -> "list[str] | None":
    """`/proc/<pid>/stat` 从最后一个 ')' 之后切出的字段（下标 0 = 字段 3）。读不到返 None。

    comm（字段 2）在括号内且可能含空格/括号，从最后一个 ')' 之后切才不会错位。
    utime / stime（字段 14 / 15）是下标 11 / 12，starttime（字段 22）是下标 19。
    """
    return platform_compat.proc_stat_fields(pid)


def _proc_starttime(pid: int) -> "str | None":
    """进程启动时刻（字段 22，开机后的 clock tick），**原样字符串** —— 注册表的 procStart 也是字符串，
    拿 int 去比恒不相等，整张注册表会被静默判成「进程已不在」。macOS固定UTC+C locale；
    CLI注册表的匹配另用platform_compat.proc_start_matches兼容写入时的locale。"""
    return platform_compat.proc_starttime(pid)


def etime_sec(etime) -> "int | None":
    """ps 的 etime（`[[dd-]hh:]mm:ss`）→ 秒；格式不对返回 None。给「这个闹钟是不是当前进程设的」用
    （session_state.pick_wake）：进程启动时刻 = 现在 − etime，秒级精度够用。"""
    if not isinstance(etime, str) or not etime:
        return None
    try:
        days, _, hms = etime.rpartition("-")
        parts = [int(x) for x in hms.split(":")]
        if not 2 <= len(parts) <= 3 or (days and not days.isdigit()):
            return None
        h, m, sec = ([0] * (3 - len(parts)) + parts)
        return (int(days) if days else 0) * 86400 + h * 3600 + m * 60 + sec
    except ValueError:
        return None


def _proc_ppid(pid: int) -> int:
    """父进程 pid（字段 4，下标 1；macOS 读 `ps -o ppid=`）。读不到返 0。"""
    return platform_compat.proc_ppid(pid)


# —— 后台命令（0.11.23）：会话说完一轮，Bash 工具 run_in_background 起的命令还在跑 ——
#
# 注册表这时写 idle（后台 shell 不算 busy，见上面注册表那段），看板随之判成「接管」，而它其实在
# 等后台命令，跑完 CLI 会自己叫醒它。这里只采原料：每个 claude 进程的**直接子进程**里有几条 Bash
# 工具命令、各跑了多久。判不判「后台」在 eeg_reclassify（要配状态与你最后一句话的时刻）。
#
# 认法：CLI 拼 Bash 工具命令时**无条件**在末尾接 ` && pwd -P >| <cwd 文件>`（2.1.304 二进制里只此
# 一处；hook 与 statusline 各走各的 spawn，不拼它）。前面 source shell-snapshots 那段是有条件的，
# 不拿它当标记。前台命令也长这样，但前台在跑时注册表是 busy、状态是 RUN，到不了改判那一步。
# 管道里 fork 出来的子 shell 命令行一样，父进程却是那个 bash 不是 claude，按父进程筛掉。
#
# **服务不算**：子树里有进程在监听 TCP 端口的，当它是预览服务器 —— 会话起了它、说「等你看过」，
# 那才是真在等你。/proc/net/tcp、children、fd 任一读不出，或子树超过封顶，这条不计：fail 方向是
# 照旧「接管」。
_BASH_TOOL_MARK = " && pwd -P >| "
_BG_TREE_CAP = 256


def _tcp_listen_inodes() -> "set[str] | None":
    """本网络命名空间里处于 LISTEN（st 0A）的 TCP socket inode。tcp 与 tcp6 都读不到返回 None。"""
    found: set = set()
    ok = False
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, encoding="ascii") as fh:
                lines = fh.read().splitlines()[1:]
        except OSError:
            continue                     # 关了 IPv6 的机器没有 tcp6
        ok = True
        for ln in lines:
            f = ln.split()
            if len(f) > 9 and f[3] == "0A":
                found.add(f[9])
    return found if ok else None


def _subtree(pid: int) -> "list[int] | None":
    """pid 连同全部子孙（经 `/proc/<p>/task/*/children`，多线程进程的孩子挂在各自 fork 它的线程下，
    所以每个线程都要读）。读不出、内核没有 children 文件、超过 `_BG_TREE_CAP` → None。"""
    seen, todo = [pid], [pid]
    while todo:
        p = todo.pop()
        try:
            tasks = os.listdir(f"/proc/{p}/task")
        except FileNotFoundError:
            continue                     # 走到一半它退出了
        except OSError:
            return None
        for t in tasks:
            try:
                with open(f"/proc/{p}/task/{t}/children", encoding="ascii") as fh:
                    kids = fh.read().split()
            except OSError:
                # 进程还在、文件却没有 = 内核不给 children（或线程刚退出）：说不清就不计
                if os.path.exists(f"/proc/{p}"):
                    return None
                break
            for k in kids:
                seen.append(int(k))
                todo.append(int(k))
                if len(seen) > _BG_TREE_CAP:
                    return None
    return seen


def _holds_listen(pids: list, inodes: set) -> "bool | None":
    """这些进程里有没有谁持有 inodes 里的 socket。fd 目录读不出（不是自己的进程）→ None。"""
    for p in pids:
        try:
            fds = os.listdir(f"/proc/{p}/fd")
        except FileNotFoundError:
            continue
        except OSError:
            return None
        for fd in fds:
            try:
                target = os.readlink(f"/proc/{p}/fd/{fd}")
            except OSError:
                continue
            if target.startswith("socket:[") and target[8:-1] in inodes:
                return True
    return False


def _bg_shells(cands: dict, claude_pids: set) -> dict:
    """{claude pid: [已跑秒数, …]}。cands 是 ps 里命令行带 `_BASH_TOOL_MARK` 的 {pid: etime}。
    没有候选时什么都不读，和加这段之前走的路一样。"""
    out: dict = {}
    hits = []
    for pid, et in cands.items():
        parent = _proc_ppid(pid)          # 读不到返 0，0 不会是 claude 进程
        if parent in claude_pids:
            hits.append((pid, parent, et))
    if not hits:
        return out
    inodes = _tcp_listen_inodes()
    if inodes is None:
        return out
    for pid, parent, et in hits:
        sec = etime_sec(et)
        tree = _subtree(pid) if sec is not None else None
        if tree is None or _holds_listen(tree, inodes) is not False:
            continue
        out.setdefault(parent, []).append(sec)
    return out


def is_claude_proc(pid: int) -> bool:
    """这个 pid 是不是 Claude Code CLI 进程。**按词判，不做子串匹配** —— 命令行里带 `.claude`
    的进程多的是（`pytest --rootdir=~/.claude`、Bash 工具 source 的 `~/.claude/shell-snapshots/…`、
    hook 脚本），子串一碰就中。

    三条任一成立：comm 是 `claude`（官方扩展自带的 native binary 就是这个名字）；argv[0] 的
    basename 是 `claude`；argv 里有以 `claude-code/cli.js` 结尾的路径（npm 装法，进程名是 node）。
    macOS 的 `ps -o comm=` 给的是可执行文件全路径，取 basename 比；argv 按空白切（`ps` 给不出
    原始的参数边界，路径里带空格时 argv[0] 那条认不出，comm 那条照样认得出）。
    """
    if sys.platform == "darwin":
        comm = _darwin_ps(pid, "comm")
        if comm and os.path.basename(comm) == "claude":
            return True
    elif sys.platform == "linux":
        try:
            with open(f"/proc/{pid}/comm", encoding="utf-8") as fh:
                if fh.read().strip() == "claude":
                    return True
        except Exception:
            pass
    argv = [a.decode("utf-8", "replace") for a in (platform_compat.proc_argv(pid) or []) if a]
    if argv and os.path.basename(argv[0]) == "claude":
        return True
    return any(a.replace("\\", "/").endswith("claude-code/cli.js") for a in argv)


# 往上找扩展宿主时最多走几层。官方 `claudeCode.claudeProcessWrapper` 配了不 exec 的包装器时
# 会多出一两层；再多就不像是同一个窗口起的了。
_HOST_MAX_HOPS = 4


def host_pid_from_env() -> "int | None":
    """扩展宿主的 pid，由扩展经环境变量 `CUTLET_HOST_PID` 传入（同 `CUTLET_CTX_WINDOW` 的做法）。
    没设（终端版看板、`--explain`）返 None —— 「不知道」，不是「不在本窗口」。"""
    v = os.environ.get("CUTLET_HOST_PID", "").strip()
    return int(v) if v.isdigit() and int(v) > 1 else None


def in_host(pid: int, host_pid: "int | None") -> "bool | None":
    """会话进程是不是由扩展宿主 `host_pid` 起的，即「开在本窗口」。host_pid 为 None 时返 None。

    从 pid 往上至多 `_HOST_MAX_HOPS` 层：遇到 host_pid → True；中途遇到**本身是 claude 进程**的
    祖先 → False（会话的 Bash 工具里又起了一个 claude，官方给它画环，不算本窗口）；走到 1 / 读不到
    → False。官方扩展起的 CLI 是扩展宿主的直接子进程。
    """
    if host_pid is None:
        return None
    cur = pid
    for _ in range(_HOST_MAX_HOPS):
        cur = _proc_ppid(cur)
        if cur <= 1:
            return False
        if cur == host_pid:
            return True
        if is_claude_proc(cur):
            return False
    return False


# 注册表`entrypoint` → 会话开在哪。不在表里的入口（SDK起的之类）归other。
_HOLDER_BY_ENTRYPOINT = {
    "cli": "terminal",
    "claude-vscode": "vscode",
    "claude-desktop": "desktop",
    "claude-desktop-3p": "desktop",
}
# 非交互的`kind`：后台与守护进程不是哪个界面开着的会话，一律归other。
# 用元组按相等比：`kind`来自磁盘上的JSON，可能是列表这类不可哈希的值。
_NON_INTERACTIVE_KINDS = ("bg", "daemon", "daemon-worker")


def cli_holder(rec: dict) -> str:
    """注册表记录说这个会话开在哪：terminal / vscode / desktop / other。

    认不得的`kind`（含缺失）按交互会话处理，再看`entrypoint`；将来CLI加了新的交互形态，
    不至于全体被画成「其他」。
    """
    if rec.get("kind") in _NON_INTERACTIVE_KINDS:
        return "other"
    ep = rec.get("entrypoint")
    if not isinstance(ep, str):
        return "other"
    return _HOLDER_BY_ENTRYPOINT.get(ep, "other")


def own_pid_domain() -> str:
    """本进程的pid命名空间标识`linux:<机器ID>:<pid命名空间>`，写法与CLI写进注册表的一致。

    机器ID取`/etc/machine-id`去首尾空白，命名空间取`/proc/self/ns/pid`链接的目标，
    读不到的部分当空串。进程内只算一次。macOS 上 CLI 写的就是 `darwin`。
    """
    return platform_compat.own_pid_domain() or ""


def pid_domain_matches(dom: object, own: str) -> bool:
    """注册表记录的`pidDomain`与本进程是不是同一个pid命名空间。

    整串相等即符合。此外只放宽一种情形：平台与命名空间都相同且命名空间非空、只有一边的
    机器ID为空。机器ID为空只说明那个进程启动时读不到`/etc/machine-id`（容器里后来才装上
    systemd就是这样），不说明它在另一台机器上；严格比较会让此前启动的活会话全部认不出，
    直到它们重启。两边机器ID都有值却不同照旧不符。防pid复用不靠这里，靠之后的procStart比对。
    """
    if not isinstance(dom, str):
        return False                     # 来自磁盘上的JSON，类型不可信
    if dom == own:
        return True
    a = dom.split(":", 2)
    b = own.split(":", 2)
    if len(a) != 3 or len(b) != 3:
        return False
    return (a[0] == b[0] and a[2] == b[2] and a[2] != ""
            and (a[1] == "" or b[1] == ""))


def cli_record_verdict(path: str) -> "tuple[str, dict | None, str]":
    """校验一份注册表文件。返回 (结论, 记录, 会话 ID)，结论 ∈ adopted / gone / unreadable:<原因>。

    会话 ID 在「认不出」时也尽量给出（JSON 读得出、sessionId 是字符串就给），好把它挂到
    具体那一行上；连会话 ID 都拿不到的文件对应不上任何行。
    校验顺序是「进程在不在 → 格式 → 命名空间 → 是不是同一个进程」：进程都不在了，文件
    长什么样都只是崩溃留下的旧文件，不该把「格式认不出」的警告算到它头上。
    """
    name = os.path.basename(path)[:-5]
    if not name.isdigit():
        return "unreadable:文件名不是pid", None, ""
    pid = int(name)
    if not _proc_alive(pid):
        return "gone", None, ""
    try:
        if os.path.getsize(path) > _CLI_REG_MAX_BYTES:
            return "unreadable:文件超过256KB", None, ""
        with open(path, encoding="utf-8") as fh:
            rec = json.load(fh)
    except FileNotFoundError:
        return "gone", None, ""          # 进程刚退出、文件刚被删：不是格式问题
    except Exception:
        return "unreadable:JSON读不出", None, ""
    if not isinstance(rec, dict):
        return "unreadable:不是JSON对象", None, ""
    sid = rec.get("sessionId")
    sid = sid if isinstance(sid, str) else ""
    if not sid:
        return "unreadable:缺sessionId", None, ""
    if rec.get("pid") != pid:
        return "unreadable:文件名与pid不一致", None, sid
    ps = rec.get("procStart")
    if ps is not None and (not isinstance(ps, str) or not ps):
        return "unreadable:procStart不是非空字符串", None, sid
    dom = rec.get("pidDomain")
    if dom is not None and not pid_domain_matches(dom, own_pid_domain()):
        return "unreadable:pidDomain不符", None, sid
    if rec.get("waitingFor") is not None and not isinstance(rec.get("waitingFor"), str):
        return "unreadable:waitingFor不是字符串", None, sid
    if ps is None:
        # procStart 缺失视为一致（与官方扩展的判法一致：任一方缺失即算相等）。防 pid 复用只剩
        # 这一道：那个 pid 此刻得是 claude 进程。这条路实际只会在不写 procStart 的老 CLI 留下的
        # 旧文件上走到 —— 正是 pid 复用的高发场景，所以护栏按词判（见 is_claude_proc）。
        return ("adopted", rec, sid) if is_claude_proc(pid) else ("gone", None, sid)
    if platform_compat.proc_start_matches(pid, ps) is not True:
        return "gone", None, sid         # pid 不在了 / 已被复用：崩溃留下的旧文件
    return "adopted", rec, sid


def _start_ordinal(start) -> int:
    """启动时刻折成能比大小的整数：Linux 是 clock tick 原样；macOS 的 lstart（UTC）折成 epoch 秒。
    认不出返 0（排在最后）。"""
    if not isinstance(start, str) or not start.isascii():
        return 0
    if start.isdigit():
        return int(start)
    try:
        return calendar.timegm(time.strptime(start, "%a %b %d %H:%M:%S %Y"))
    except (ValueError, OverflowError):
        return 0


def record_rank(rec: dict, item: dict, host: "int | None") -> tuple:
    """同一会话有多条被采用的记录时比大小用的键，大的胜出。

    依次比：进程是不是本窗口扩展宿主起的（本窗口面板显示的就是自己子进程的状态）；
    记录带不带procStart（缺它的只验过「那个pid此刻是claude进程」，pid被复用时读到的
    启动时刻属于新进程，按启动时刻比会一直赢）；进程启动时刻，晚的胜（旧记录来自更早
    启动、没退干净的进程）；最后是状态改写时刻。`rec`已通过校验，procStart有就是非空字符串。
    """
    pid = item["pid"]
    ps = rec.get("procStart")
    has_ps = isinstance(ps, str) and ps != ""
    start = ps if has_ps else _proc_starttime(pid)
    start_n = _start_ordinal(start)
    return (in_host(pid, host) is True, has_ps, start_n, item["status_ts"])


def cli_registry(*, strict: bool = False) -> "tuple[dict, dict]":
    """读 CLI 会话注册表。返回 `(adopted, unreadable)`：

    - adopted    `{session_id: {pid, status, waiting_for, status_ts, status_raw, holder, dup_pids}}`（holder 见
                 `cli_holder`；`dup_pids` 是同一会话落选的那几条记录的 pid，没有重复时为空）
    - unreadable `{session_id: 原因}`；同一会话另有被采用的记录时以采用为准

    **同一会话有多条被采用的记录**时，取本窗口扩展宿主起的那条，其次带 `procStart` 的（缺它的
    只验过「那个 pid 此刻是 claude 进程」，pid 被复用时启动时刻是新进程的，会一直赢），再其次
    进程启动得最晚的，最后 `statusUpdatedAt` 新的（0.11.25）。旧记录一定来自更早启动、没退干净的进程：2026-10-23 VS Code
    server 升级后旧 server 没退，底下 7 个 CLI 进程都还活着，其中一个停在当时开着的提问框上，
    官方那条「waiting > running > idle」挑中了它，现役进程在忙，看板却画成蓝色提问框、空心环。
    本窗口优先的理由：官方面板对本窗口托管的会话不读注册表，显示的是自己子进程的状态。
    没设 `CUTLET_HOST_PID`（终端版看板、--explain、status_server）时只比后三项，所以「本窗口的旧
    进程 + 别处的新进程」时扩展面板与这些地方取的不是同一条。同一进程里 `/resume` 进一个已有旧进程
    的会话时，它的启动时刻比那个旧进程早，会取错（注册表的 `startedAt` 是进程注册时刻，换会话不重置，
    拿它也分不开）。

    `status` 不在 CLI_STATUSES 里时存空串：**只用来认进程、不参与改判**（`status_raw` 留着给
    --explain）—— 哪天 CLI 改了状态名，行为退回「argv 认得出」那一档，而不是全体被
    「覆盖」却没人改判。`waiting_for` 只在 waiting 时有值；`status_ts` 是秒。
    校验不了（既没有 /proc 也不是 macOS）或目录不存在 → 两个空表。
    strict只在整体采集失败时抛出；单条认不出仍按sid返回，由显示消费者检查候选派线。同sid有采用记录时优先采用。
    非strict路径通过unreadable.unavailable标记整体失败，不改变既有映射内容；目录不存在仍是合法的旧CLI环境。
    """
    if not _registry_checkable():
        if strict:
            raise OSError("CLI registry cannot be checked on this platform")
        return {}, RegistryIssues(unavailable=True)
    d = _cli_sessions_dir()
    try:
        names = os.listdir(d)
    except FileNotFoundError:
        return {}, RegistryIssues()
    except OSError:
        if strict:
            raise
        return {}, RegistryIssues(unavailable=True)
    adopted: dict = {}
    unreadable = RegistryIssues()
    rank: dict = {}                      # session_id -> 被采用那条的去重键
    host = host_pid_from_env()
    for n in sorted(names):
        if not n.endswith(".json"):
            continue                     # 同目录还有 <pid>.<hash>.key 之类，不是记录
        verdict, rec, sid = cli_record_verdict(os.path.join(d, n))
        if verdict == "adopted":
            raw = rec.get("status")
            status = raw if raw in CLI_STATUSES else ""
            ts = rec.get("statusUpdatedAt")
            item = {
                "pid": rec["pid"],
                "status": status,
                "waiting_for": (rec.get("waitingFor") or "") if status == "waiting" else "",
                "status_ts": (ts / 1000.0 if isinstance(ts, (int, float))
                              and not isinstance(ts, bool) else 0.0),
                "status_raw": raw if isinstance(raw, str) else "",
                "holder": cli_holder(rec),
                "dup_pids": [],
            }
            key = record_rank(rec, item, host)
            old = adopted.get(sid)
            if old is None:
                adopted[sid], rank[sid] = item, key
            elif key > rank[sid]:
                item["dup_pids"] = old["dup_pids"] + [old["pid"]]
                adopted[sid], rank[sid] = item, key
            else:
                old["dup_pids"].append(item["pid"])
        elif verdict.startswith("unreadable:") and sid:
            unreadable.setdefault(sid, verdict.split(":", 1)[1])
    for sid in adopted:
        unreadable.pop(sid, None)
    return adopted, unreadable


def registry_trace(session_id: str) -> "bool | None":
    """注册表里有没有这个会话的记录（采用的、认不出的都算）。注册表不可用（校验不了、目录不在）→ None。

    删除守卫用（`session_state.looks_live` 的 `registry_seen`）：会写注册表的 CLI 活着就一定
    留着记录，所以 False = 进程已经退出。采用要过校验（pid 活着、procStart 对得上），Linux 上
    不依赖 ps —— ps 跑不起来时 `proc_map()` 返回空表，拿它判「不在」会把活会话放过去。macOS 只有 ps
    这一条路，所以先试 ps 跑不跑得起来（`_registry_checkable`），跑不起来返回 None、守卫退回只看新鲜度。"""
    if not _registry_checkable() or not os.path.isdir(_cli_sessions_dir()):
        return None
    adopted, unreadable = cli_registry()
    return session_id in adopted or session_id in unreadable


def last_registry_unreadable() -> dict:
    """最近一次 proc_map() 读注册表时「认不出」的会话 `{session_id: 原因}`（副本）。"""
    return dict(_LAST_REG_UNREADABLE)


def explain_registry(session_id: str) -> dict:
    """`--explain` 用：这个会话在 CLI 会话注册表里是什么情况。只读，不碰 proc_map 的缓存。

    「没有注册表」「有记录但认不出」「被采用」三种在这里分得开 —— 横幅与行上的 `?` 只说得出
    「说不准」，说不出为什么。改判结果由调用方拿 `session_state.cli_override()` 算，这里不推。
    """
    d = _cli_sessions_dir()
    adopted, unreadable = cli_registry()
    rec = adopted.get(session_id)
    host = host_pid_from_env()
    return {"dir": d, "dir_exists": os.path.isdir(d), "has_proc": _registry_checkable(),
            "adopted": rec, "unreadable": unreadable.get(session_id, ""),
            "host_pid": host, "in_host": in_host(rec["pid"], host) if rec else None}

# WSL→Windows 宿主桥：取宿主真实内存/磁盘（WSL 自己看不到宿主，靠调 powershell.exe）。
_POWERSHELL = "/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe"
# vhdx 所在盘符（注册表 Lxss BasePath 的盘符）——内存瓶颈看宿主 free，磁盘瓶颈看这个盘 free。
# 取一次缓存：盘符不会变（除非重装 WSL），不必每次查注册表。
_VHDX_DRIVE: "str | None" = None


def _host_probe() -> "dict | None":
    """一次 powershell 调用取宿主：可用物理内存(KB) + vhdx 所在盘的可用/总空间(bytes)。

    WSL 是虚拟机，/proc 只看得到被分配的【上限】，看不到 Windows 宿主此刻还能匀多少——
    这才是真瓶颈（宿主内存被 Chrome 等吃光时 WSL 借不到；vhdx 上限 1T 但受限于真实盘 free）。
    只在有 powershell.exe 时有效（WSL）；非 WSL / 失败 → None，看板退回纯 /proc 口径。
    """
    if not os.path.exists(_POWERSHELL):
        return None
    global _VHDX_DRIVE
    try:
        if _VHDX_DRIVE is None:
            # 取 vhdx BasePath 盘符（如 "C"）。失败兜底 C。
            r = subprocess.run(
                [_POWERSHELL, "-NoProfile", "-Command",
                 r"$p=(Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss "
                 r"-ErrorAction SilentlyContinue | ForEach-Object { (Get-ItemProperty $_.PSPath).BasePath } "
                 r"| Where-Object { $_ } | Select-Object -First 1); "
                 r"if ($p) { $p.Substring(0,1) } else { 'C' }"],
                capture_output=True, text=True, timeout=10, check=False)
            _VHDX_DRIVE = (r.stdout.strip() or "C")[:1]
        drive = _VHDX_DRIVE
        # 一次取：宿主可用内存(KB) + 该盘 总/可用(bytes) + VmmemWSL 实占物理内存(bytes)。
        # VmmemWSL = WSL 虚拟机当前从 Windows 实借的物理内存（含 WSL 已握、可回收的 cache）——
        # 算真天花板要用它，不能用 WSL 内部 used（漏掉 WSL 已物理握住、能立刻回收的那部分 cache）。
        # vmmemWSL 可能不止一个（实测一个 0 字节空壳 + 一个在用），直接取 .WorkingSet64 会得到数组、
        # 格式化成 "System.Object[]"，int() 失败让整个探测返回 None → 磁盘退回 vhdx 上限显示 ~993G 可用。
        # 用 Measure-Object 求和再转 int64：0 个 → 0，1 个或多个 → 总和。
        cmd = (f"$os=Get-CimInstance Win32_OperatingSystem; "
               f"$d=Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='{drive}:'\"; "
               f"$vm=[int64](Get-Process vmmemWSL -EA SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum; "
               f"'{{0}},{{1}},{{2}},{{3}}' -f $os.FreePhysicalMemory,$d.Size,$d.FreeSpace,$vm")
        r = subprocess.run([_POWERSHELL, "-NoProfile", "-Command", cmd],
                           capture_output=True, text=True, timeout=10, check=False)
        parts = r.stdout.strip().split(",")
        if len(parts) != 4:
            return None
        free_kb, disk_total, disk_free, vmmem = (
            int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3]))
        return {
            "host_mem_avail_gb": round(free_kb / 1024 / 1024, 1),
            "host_disk_total_gb": round(disk_total / 1024**3, 1),
            "host_disk_free_gb": round(disk_free / 1024**3, 1),
            "vmmem_gb": round(vmmem / 1024**3, 1) if vmmem else None,  # WSL 实借物理内存
        }
    except Exception:
        return None


# 瞬时 CPU 跨调用基线缓存：pid → (wall_ts, total_jiffies)。--watch 相邻帧据此算差。
_CPU_PREV: dict = {}
_HZ = None  # SC_CLK_TCK（jiffies/秒，通常 100）


def _clk_tck() -> int:
    global _HZ
    if _HZ is None:
        try:
            _HZ = os.sysconf("SC_CLK_TCK")
        except Exception:
            _HZ = 100
    return _HZ or 100


def _proc_jiffies(pid: int):
    """读 /proc/<pid>/stat 的 utime+stime（jiffies）。失败返 None。切法见 `_proc_stat_fields`。

    macOS 没有 /proc，改读 `ps -o time=`（累计 CPU 时间，精度 0.01 秒）折成 jiffies，
    `_delta_pct` 照用同一个 `_clk_tck()` 换回秒，两边口径一致。"""
    if sys.platform == "darwin":
        sec = _darwin_cpu_seconds(pid)
        return None if sec is None else int(round(sec * _clk_tck()))
    try:
        fields = _proc_stat_fields(pid)
        return int(fields[11]) + int(fields[12])
    except Exception:
        return None


def _ps_time_sec(text: str) -> "float | None":
    """`ps -o time=` 的 `[[天-]时:]分:秒[.百分秒]` 折成秒。认不出返 None。"""
    t = text.strip()
    if not t:
        return None
    days = 0
    if "-" in t:
        d, _, t = t.partition("-")
        try:
            days = int(d)
        except ValueError:
            return None
    try:
        parts = [float(x) for x in t.split(":")]
    except ValueError:
        return None
    if not 1 <= len(parts) <= 3:
        return None
    sec = 0.0
    for x in parts:
        sec = sec * 60 + x
    return days * 86400 + sec


def _darwin_cpu_seconds(pid: int) -> "float | None":
    """macOS：进程累计 CPU 秒数（用户态 + 内核态），经 `ps -o time=`。进程不在或 ps 失败返 None。"""
    try:
        res = subprocess.run(["ps", "-o", "time=", "-p", str(int(pid))],
                             capture_output=True, text=True, timeout=3, check=False)
    except Exception:
        return None
    return _ps_time_sec(res.stdout) if res.returncode == 0 else None


def _delta_pct(j_prev, t_prev, j_cur, t_cur):
    """两次 jiffies 采样算瞬时 CPU%（【全核口径】，0-100%×全机，同任务管理器/WSL 总 CPU）。

    除以核数把单核占用率归一到全机：一个进程占满 1 核，8 核机上显 12.5%——这样每会话 CPU
    与 wsl_stats 的总 CPU% 同基准，加得起来、对得上（用户要求口径一致）。任一缺失返 None。
    """
    if j_prev is None or j_cur is None or t_prev is None:
        return None
    dt = t_cur - t_prev
    if dt <= 0:
        return None
    ncpu = os.cpu_count() or 1
    return max(0.0, (j_cur - j_prev) / _clk_tck() / dt * 100 / ncpu)


def proc_map(cpu_sample_sec: float = 0.0, *, strict: bool = False) -> dict:
    """认出每个会话的进程，扫 ps 拿 pid/rss/etime，再算每会话【瞬时】CPU%。

    返回 {full_session_id: {pid, rss_mb, cpu_pct, etime, cli_status, cli_waiting_for,
    cli_status_ts, in_host, cli_holder, bg_shells}}；ps 不可用返回 {}。**每个条目都带齐这十个键**
    （argv 认出的 cli_* 为空值）—— 调用方用下标直取，键名写错当场 KeyError，而不是静默落空。
    `bg_shells`：这个进程下面还在跑的 Bash 工具命令各跑了多少秒（监听端口的不算，见 `_bg_shells`）。
    `in_host`：进程是不是本窗口扩展宿主起的（见 `in_host()`；没设 CUTLET_HOST_PID 时为 None）。
    `cli_holder`：注册表记录说它开在哪（见 `cli_holder()`；argv 认出的为空串）。

    认进程两条路，注册表优先：
    1. CLI 会话注册表（`cli_registry()`）里被采用的记录；进程不要求命令行带
       `native-binary/claude`（终端里装的 CLI 路径不同）。
    2. 命令行里的 `--resume <uuid>`，只补注册表里没有的会话（老 CLI 不写注册表）。
       **一个进程已被注册表认领给别的会话时，argv 不再把旧会话也映射到它**：resume 之后
       又 `/clear`，argv 还写着旧 ID，注册表已经换成新的。
    注册表「认不出」的会话留在模块里（`last_registry_unreadable()`），不进返回值。

    返回ProcessMap，附带同次采样的unreadable与unavailable属性，供计数复用完整进程表。
    strict为真时整体采集失败抛出；默认保留空表/argv兜底行为，并在属性中标明失败，避免把未知当0。
    CPU 口径是【瞬时】（/proc/<pid>/stat 的 jiffies 差），不再用 ps 的 pcpu——后者是
    进程【生命周期均值】，会把早上跑过、现在停下 7 分钟的会话仍显示成 ~2% 占用（实测
    把真在烧的 18% 和躺平的 0% 都压向均值，两头失真）。RSS 仍用 ps，是即时真值。
    - cpu_sample_sec > 0：显式双采样（间隔该秒数），一次性命令用（render_table 传 ~0.25）。
    - cpu_sample_sec == 0：用模块级缓存跨【调用】差（--watch 相邻帧 5s 是天然采样窗，
      零额外开销）；首次调用无基线 → cpu_pct=None（看板显 '…'，下一帧起准）。
    """
    global _LAST_REG_UNREADABLE
    out = ProcessMap()
    reg, _LAST_REG_UNREADABLE = cli_registry(strict=True) if strict else cli_registry()
    out.unreadable = dict(_LAST_REG_UNREADABLE)
    out.unavailable = bool(getattr(_LAST_REG_UNREADABLE, "unavailable", False))
    try:
        # -ww 不截断超长 args（--resume 的 UUID 可能被默认列宽砍掉）
        res = subprocess.run(
            ["ps", "-eo", "pid,rss,etime,args", "-ww"],
            capture_output=True, text=True, timeout=5, check=False,
        )
    except Exception:
        if strict:
            raise
        out.unavailable = True
        return out
    if getattr(res, "returncode", 0) != 0:
        if strict:
            raise OSError("ps failed while collecting session processes")
        out.unavailable = True
    rows: dict = {}        # pid -> (rss_kb, etime)，全部进程（注册表里的不一定带 claude 标记）
    argv_sid: dict = {}    # session_id -> pid，只认 claude 进程命令行里的 --resume
    bash_cands: dict = {}  # pid -> etime，命令行像 Bash 工具命令的（父进程是谁留给 _bg_shells 判）
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        try:
            pid = int(parts[0])
            rss_kb = int(parts[1])
            etime = parts[2]
        except (ValueError, IndexError):
            continue                     # 表头行
        rows[pid] = (rss_kb, etime)
        if _BASH_TOOL_MARK in line:
            bash_cands[pid] = etime
        if _CLAUDE_PROC_MARK in line and "--resume" in line:
            sid = resume_sid(parts)
            if sid:
                argv_sid[sid] = pid

    host = host_pid_from_env()

    def _entry(pid, status="", waiting_for="", status_ts=0.0, holder=""):
        rss_kb, etime = rows[pid]
        return {"pid": pid, "rss_mb": round(rss_kb / 1024, 0), "cpu_pct": None,
                "etime": etime, "cli_status": status, "cli_waiting_for": waiting_for,
                "cli_status_ts": status_ts, "in_host": in_host(pid, host), "cli_holder": holder,
                "bg_shells": []}

    claimed = set()
    for sid, r in reg.items():
        if r["pid"] not in rows:
            continue                     # 注册表说活着、这一拍 ps 没看见（刚退出）：按没有记录算
        out[sid] = _entry(r["pid"], r["status"], r["waiting_for"], r["status_ts"], r["holder"])
        claimed.add(r["pid"])
    for r in reg.values():
        # 落选的那几条也是注册表认领过的进程：多半是没退干净的旧进程，argv 里的 --resume 可能是它
        # /clear 之前的会话，不认领的话那个会话会被当成还活着
        claimed.update(r["dup_pids"])
    for sid, pid in argv_sid.items():
        if sid not in out and pid not in claimed:
            out[sid] = _entry(pid)

    # 后台命令（0.11.23）。已知一处帧间竞态：命令恰好在读注册表之后、跑 ps 之前退出，这一帧看到
    # 的是 idle 加没有后台命令，判回「接管」；CLI 随即叫醒会话，下一帧就是 RUN。不值得为它留宽限。
    bg = _bg_shells(bash_cands, {r["pid"] for r in out.values()})
    for r in out.values():
        r["bg_shells"] = bg.get(r["pid"], [])

    # —— 瞬时 CPU：批量采样（一次 sleep，不是每 pid 一次）——
    pids = [r["pid"] for r in out.values()]
    j1 = {pid: _proc_jiffies(pid) for pid in pids}
    t1 = time.time()
    if cpu_sample_sec > 0:
        time.sleep(cpu_sample_sec)
        j2 = {pid: _proc_jiffies(pid) for pid in pids}
        t2 = time.time()
        for r in out.values():
            r["cpu_pct"] = _delta_pct(j1[r["pid"]], t1, j2[r["pid"]], t2)
    else:
        for r in out.values():
            pid = r["pid"]
            prev = _CPU_PREV.get(pid)
            r["cpu_pct"] = _delta_pct(prev[1] if prev else None,
                                      prev[0] if prev else None, j1[pid], t1)
            if j1[pid] is not None:
                _CPU_PREV[pid] = (t1, j1[pid])
        # 清掉已退出会话的基线，防缓存无界增长
        for dead in set(_CPU_PREV) - set(pids):
            _CPU_PREV.pop(dead, None)

    # 圆整 cpu_pct（None 保持 None）
    for r in out.values():
        if r["cpu_pct"] is not None:
            r["cpu_pct"] = round(r["cpu_pct"], 1)
    return out


def _read_meminfo() -> dict:
    """读 /proc/meminfo 关键项（kB）。失败返回 {}。"""
    vals: dict = {}
    try:
        with open("/proc/meminfo", encoding="utf-8") as fh:
            for line in fh:
                k, _, rest = line.partition(":")
                if k in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
                    vals[k] = int(rest.strip().split()[0])
    except Exception:
        return {}
    return vals


def _sysctl_ints(*names: str) -> "list[int] | None":
    """macOS：一次 `sysctl -n` 读几个整数值，顺序同参数。任一项读不出返 None。"""
    try:
        res = subprocess.run(["sysctl", "-n", *names], capture_output=True, text=True,
                             timeout=3, check=False)
        vals = [int(x) for x in res.stdout.split()]
    except Exception:
        return None
    return vals if res.returncode == 0 and len(vals) == len(names) else None


def _darwin_mem() -> dict:
    """macOS 内存（字节）：{total, used}，口径同活动监视器的「已使用内存」= App 内存 + 联动 + 被压缩。

    App 内存 = `vm.page_pageable_internal_count` − 可清除页（vm_stat 的 Pages purgeable）。
    文件缓存（File-backed pages）不算占用：系统要内存时随时收回，算进去会把常年 70%+ 的缓存报成内存紧张，
    `top` 的 PhysMem used 就是这么虚高的（实测 64G 机器 top 报 49G、按本口径 30G）。读不到返回 {}。
    """
    v = _sysctl_ints("hw.memsize", "hw.pagesize", "vm.page_pageable_internal_count")
    if v is None:
        return {}
    total, page, internal = v
    try:
        res = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=3, check=False)
    except Exception:
        return {}
    pages: dict = {}
    for line in res.stdout.splitlines():
        k, _, rest = line.partition(":")
        try:
            pages[k.strip().strip('"')] = int(rest.strip().rstrip("."))
        except ValueError:
            continue
    need = ("Pages purgeable", "Pages wired down", "Pages occupied by compressor")
    if res.returncode != 0 or total <= 0 or any(k not in pages for k in need):
        return {}
    used = (max(0, internal - pages["Pages purgeable"]) + pages["Pages wired down"]
            + pages["Pages occupied by compressor"]) * page
    return {"total": total, "used": min(used, total)}


def _darwin_cpu_ticks() -> "tuple[int, int] | None":
    """macOS：全机累计 CPU tick（total, idle），经 Mach 的 `host_statistics(HOST_CPU_LOAD_INFO)`，
    相当于 Linux 的 /proc/stat 第一行。不用 `top -l 2`：它至少要采样一秒。读不到返回 None。"""
    try:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        lib.mach_host_self.restype = ctypes.c_uint32
        ticks = (ctypes.c_uint32 * 4)()      # CPU_STATE_USER / SYSTEM / IDLE / NICE
        count = ctypes.c_uint32(4)           # HOST_CPU_LOAD_INFO_COUNT
        if lib.host_statistics(lib.mach_host_self(), 3, ticks, ctypes.byref(count)) != 0:
            return None                      # 3 = HOST_CPU_LOAD_INFO；非 0 = kern_return_t 报错
    except Exception:
        return None
    return sum(ticks), ticks[2]


def _darwin_cpu_pct(sample_sec: float) -> "float | None":
    """macOS 全机 CPU%：两次 `_darwin_cpu_ticks` 的差，口径同 /proc/stat 那条路。

    macOS 的 tick 是成批记账的，实测有时连续 0.6 秒一个都不涨，照算就报成 0%。没涨就再等一个采样窗，
    等两次还不涨就退到 `ps -A -o %cpu` 求和再除以核数（ps 的 %cpu 是衰减平均，比 top 低两三个点，
    但不会是 0）。"""
    a = _darwin_cpu_ticks()
    if a is not None:
        for _ in range(3):
            time.sleep(sample_sec)
            b = _darwin_cpu_ticks()
            if b is None:
                break
            dt, di = b[0] - a[0], b[1] - a[1]
            if dt > 0:
                return round(max(0.0, min(100.0, (dt - di) / dt * 100)), 1)
    try:
        res = subprocess.run(["ps", "-A", "-o", "%cpu="], capture_output=True, text=True,
                             timeout=3, check=False)
        total = sum(float(x) for x in res.stdout.split())
    except Exception:
        return None
    return round(max(0.0, min(100.0, total / (os.cpu_count() or 1))), 1) if res.returncode == 0 else None


def _cgroup_cpu_usage_usec() -> "int | None":
    """本 cgroup 累计 CPU 时间（微秒）。v2: cpu.stat 的 usage_usec；v1: cpuacct.usage(ns)。拿不到返 None。"""
    try:
        with open("/sys/fs/cgroup/cpu.stat", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("usage_usec"):
                    return int(line.split()[1])
    except Exception:
        pass
    try:  # cgroup v1 兜底
        with open("/sys/fs/cgroup/cpuacct/cpuacct.usage", encoding="utf-8") as fh:
            return int(fh.read().strip()) // 1000  # ns → us
    except Exception:
        return None


def _cgroup_ncpu() -> float:
    """cgroup 有效核数：cpu.max 设了配额取 quota/period，否则退 os.cpu_count()。"""
    try:
        with open("/sys/fs/cgroup/cpu.max", encoding="utf-8") as fh:
            quota, period = fh.read().split()
        if quota != "max":
            n = int(quota) / int(period)
            if n > 0:
                return n
    except Exception:
        pass
    return os.cpu_count() or 1


# 顶栏 CPU 的上一次快照（0.59.2）：读数取「这次取数」与「上一次取数」之间的平均，窗口约等于刷新周期。
_CPU_SNAP_CACHE = os.path.expanduser("~/.cache/session-board/cpu-snap.json")
_CPU_SNAP_MIN_S = 1.0    # 两次调用隔不到 1 秒：窗口太短、抖，照旧现采 sample_sec
_CPU_SNAP_MAX_S = 60.0   # 隔超过 60 秒：那段平均已经不是「现在」，照旧现采
_DOCKERENV = "/.dockerenv"   # 在不在容器里；测试指到 tmp 路径


def _proc_stat_cpu() -> "tuple[int, int, int] | None":
    """/proc/stat 首行累计 jiffies：(合计, 空闲+iowait, 行里 cpuN 的个数)。"""
    try:
        with open("/proc/stat", encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        v = list(map(int, lines[0].split()[1:]))
        n = sum(1 for ln in lines[1:] if ln.startswith("cpu") and ln[3:4].isdigit())
        return sum(v), v[3] + (v[4] if len(v) > 4 else 0), n
    except Exception:
        return None


def _container_shares_host(host_ncpu: int) -> bool:
    """本容器分到的核数（cgroup 配额与 CPU 亲和性取小）少于 /proc/stat 里的整机核数 ⇒ 与别人共用这台机器。"""
    try:
        aff = len(os.sched_getaffinity(0))
    except Exception:
        aff = host_ncpu
    return min(float(aff), _cgroup_ncpu()) < host_ncpu


def _cpu_mode() -> str:
    """顶栏 CPU 读哪一层：`"cg"` 本容器 cgroup，`"vm"` 整机 /proc/stat。

    判据（0.59.2）：顶栏要回答「这台环境会不会被打满」。
    · 容器分到的核数少于整机核数（K8s 多租户节点、设了 cpu.max 或 cpuset）：整机 /proc/stat 是别的租户的负载，
      2026-07 在旧 Ona 上就是这样恒显 100%（记忆 内部备忘），读本容器 cgroup。
    · 容器能用满整机（今天的 Ona：一个环境一台 8 核虚拟机，cpu.max 为 max、亲和性 8 核）：读整机 /proc/stat。
      2026-11-12 实测这台虚拟机上约一半 CPU 不在容器 cgroup 里（宿主侧进程与内核线程，容器内看不见），
      读 cgroup 的顶栏显示 27% 时 Ona 的 Resource Usage 是 72.6%；整机口径与 Ona 面板一致。
    · 不在容器里（WSL2、裸机）：/proc/stat 就是自己这台，读整机。
    """
    if not os.path.exists(_DOCKERENV) or _cgroup_cpu_usage_usec() is None:
        return "vm"
    st = _proc_stat_cpu()
    return "cg" if st is not None and st[2] > 0 and _container_shares_host(st[2]) else "vm"


def _cpu_read(mode: str) -> "list[float] | None":
    """当前累计量：cg 是 [CPU 秒]，vm 是 [忙 jiffies, 合计 jiffies]。"""
    if mode == "cg":
        u = _cgroup_cpu_usage_usec()
        return None if u is None else [u / 1e6]
    st = _proc_stat_cpu()
    return None if st is None else [float(st[0] - st[1]), float(st[0])]


def _cpu_pct_between(mode: str, a: list, ta: float, b: list, tb: float) -> float:
    if mode == "cg":
        dt = tb - ta
        return (b[0] - a[0]) / (dt * _cgroup_ncpu()) * 100 if dt > 0 else 0.0
    dt = b[1] - a[1]
    return (b[0] - a[0]) / dt * 100 if dt > 0 else 0.0


def _cpu_snap_swap(mode: str, now: float, cur: list) -> "dict | None":
    """读出上一次快照、写入这一次。读写失败都不影响读数（退回现采）。"""
    prev = None
    try:
        with open(_CPU_SNAP_CACHE, encoding="utf-8") as fh:
            prev = json.load(fh)
    except Exception:
        pass
    try:
        os.makedirs(os.path.dirname(_CPU_SNAP_CACHE), exist_ok=True)
        tmp = f"{_CPU_SNAP_CACHE}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"mode": mode, "t": now, "v": cur}, fh)
        os.replace(tmp, _CPU_SNAP_CACHE)
    except Exception:
        pass
    return prev if isinstance(prev, dict) else None


def _cpu_total_pct(sample_sec: float = 0.2) -> float | None:
    """CPU 使用率（0-100%，同任务管理器）。读哪一层见 `_cpu_mode`。

    平滑（0.59.2）：取这一次与上一次调用之间的平均（快照记在 `_CPU_SNAP_CACHE`，看板与终端 `board -w`
    共用一份），窗口约等于刷新周期，同 Ona 面板一样看的是一段时间而不是一个瞬间；顺带省掉一次 0.2 秒 sleep。
    第一次调用、隔不到 `_CPU_SNAP_MIN_S` 或超过 `_CPU_SNAP_MAX_S`、或口径换了，照旧现采 sample_sec。

    与每会话 CPU（_delta_pct 全核口径）同基准——占满 1 核显 1/ncpu，占满全部核显 100%。
    """
    if sys.platform == "darwin":
        return _darwin_cpu_pct(sample_sec)
    mode = _cpu_mode()
    t0 = time.time()
    cur = _cpu_read(mode)
    if cur is None:
        return None
    prev = _cpu_snap_swap(mode, t0, cur)
    try:
        ok = (prev is not None and prev.get("mode") == mode
              and _CPU_SNAP_MIN_S <= t0 - float(prev["t"]) <= _CPU_SNAP_MAX_S
              and len(prev["v"]) == len(cur))
    except Exception:
        ok = False
    if ok:
        pct = _cpu_pct_between(mode, [float(x) for x in prev["v"]], float(prev["t"]), cur, t0)
    else:
        time.sleep(sample_sec)
        t1 = time.time()
        nxt = _cpu_read(mode)
        if nxt is None:
            return None
        _cpu_snap_swap(mode, t1, nxt)
        pct = _cpu_pct_between(mode, cur, t0, nxt, t1)
    return round(max(0.0, min(100.0, pct)), 1)


def _disk_pct() -> dict | None:
    """根文件系统空间满度：已用/总(GB)。用 os.statvfs，无需 shell。

    已用必须用 f_bfree（全空闲块），不是 f_bavail（非 root 可用块）——后者排除了 ext4
    给 root 保留的 5%，在 1TB 盘上会把 ~50G 保留块误算进"已用"，导致虚高（实测 df 20G→算成 70G）。
    与 `df` 的 used 口径对齐。
    """
    try:
        st = os.statvfs("/")
        total = st.f_blocks * st.f_frsize
        used = (st.f_blocks - st.f_bfree) * st.f_frsize  # = df used（不含 root 保留块）
        if total <= 0:
            return None
        return {
            "disk_used_gb": round(used / 1024**3, 1),
            "disk_total_gb": round(total / 1024**3, 1),
            "disk_pct": round(used / total * 100),
        }
    except Exception:
        return None


# 宿主探测缓存，两层。
#
# ⚠️ **进程级那层对本看板一次都命中不了**，别以为有它就够了：扩展的取数是
# `cp.execFile("python3", …)`，**每拍一个全新进程**，下面这两个模块级全局每次都从
# None 起步 ⇒ `_host_probe()` 每拍都真跑，每跑两个 powershell。它只对「一个进程里
# 连着调多次」的调用方有意义（如 mbridge 的一轮里既要 wsl_stats 又要别的）。
# 落盘那层才是给「每拍新进程」用的，而且**多个消费者共享同一份**（扩展 / mbridge / 手跑）。
_HOST_CACHE: "dict | None" = None
_HOST_CACHE_TS = 0.0
_HOST_TTL = 10.0
_HOST_DISK_TTL = 20.0


def _host_cache_path() -> str:
    """宿主探测落盘位。**派生自 `_USAGE_CACHE`，别另立常量**——理由同
    `_pool_ledger_path()`（隔离只靠 monkeypatch `_USAGE_CACHE` 这一个点）。
    ⚠️ 名字同样避开 `-est-` 前缀，否则被 `_prune_est_caches()` 当过期快照删掉。
    """
    base, ext = os.path.splitext(_USAGE_CACHE)
    return f"{base}-host-probe{ext}"


_HOST_CACHE_SCHEMA = 1


def _disk_cache_read(path: str, schema: int, now: float, ttl, valid) -> "tuple[object, float] | None":
    """读一份带信封 `{v, ts, data}` 的落盘缓存，命中返回 `(data, 写入时刻)`。读不出 / 版本不对 /
    时间戳不对 / 过期 / `valid(data)` 为假 → None。**绝不抛。**

    宿主探测（`_host_disk_read`）与 Ona 环境寿命（`_env_life_read`）共用这一份；两边只各给
    `ttl(data)`（负缓存可以比正缓存短）和 `valid(data)`（值的形状）。再加第三个消费者照这个接，
    别再抄一份信封校验。

    ⚠️ **返回写入时刻而不只是数据**：调用方若拿 `now` 当新鲜度起点，一份 19.9 秒旧的值
    会被重新盖成"刚取的"再供 10 秒，两层 TTL 叠成 30 秒。年龄要一路带着走。

    三道校验，缺一不可（都是实测能踩到的）：
      ① `ts` 是**有限**实数 —— `abs(now - nan)` 恒为 `nan`、`nan >= TTL` 恒假 ⇒
         一个 `NaN` 时间戳会把缓存**永久钉死**，而 Python 的 `json` 默认就接受裸 `NaN`。
      ② 用 `abs()` 判过期 —— 时钟回拨或未来时间戳同样会钉死，两个方向都算过期。
      ③ **值的类型也要验，不能只验信封**（`valid`）。这些文件按设计是跨消费者、跨版本共享的
         （扩展自带副本 / mbridge / 手跑，而安装版 .vsix 天然滞后），只要有一处写进
         `{"host_mem_avail_gb": "8"}` 这种合法 JSON，`wsl_stats()` 就会在比较处抛
         `TypeError`，而它在 `session_board.py` 的字典字面量里 ⇒ **整份 `--json-full`
         不输出、看板报「取数失败」**。炸的是全表，不是顶栏那一格。
    """
    try:
        with open(path, encoding="utf-8") as fh:
            blob = json.load(fh)
        if not isinstance(blob, dict) or blob.get("v") != schema:
            return None
        ts, data = blob.get("ts"), blob.get("data")
        if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
            return None
        if not valid(data) or abs(now - ts) >= ttl(data):
            return None
        return data, float(ts)
    except Exception:
        return None


def _disk_cache_write(path: str, schema: int, data, now: float) -> None:
    """临时文件 + `os.replace` 落盘（同 `_write_pool_ledger` 的形状）。写不了不致命。

    ⚠️ tmp **必须与目标同目录**：换到 /tmp 之类会在跨设备时让 `os.replace` 抛 EXDEV。
    """
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            # `allow_nan=False`：宁可这次写不成（异常被下面吞掉、当没缓存），
            # 也不要往一个**共享**文件里写出 `NaN` —— 那不是合法 JSON，别的消费者未必容错。
            json.dump({"v": schema, "ts": now, "data": data}, fh, allow_nan=False)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _finite(v) -> bool:
    """有限实数（排除 bool 与 NaN / inf）。缓存值校验用。"""
    return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)


def _host_data_ok(data) -> bool:
    return isinstance(data, dict) and all(v is None or _finite(v) for v in data.values())


def _host_disk_read(now: float) -> "tuple[dict, float] | None":
    """宿主探测的落盘缓存，命中返回 `(data, 写入时刻)`。校验口径见 `_disk_cache_read()`。"""
    return _disk_cache_read(_host_cache_path(), _HOST_CACHE_SCHEMA, now,
                            lambda _d: _HOST_DISK_TTL, _host_data_ok)


def _host_disk_write(data: dict, now: float) -> None:
    _disk_cache_write(_host_cache_path(), _HOST_CACHE_SCHEMA, data, now)


def _host_cached() -> "dict | None":
    """宿主探测，先查进程内、再查落盘、都没有才真跑 powershell。

    任何一层出问题都只当「未命中」往下走，**绝不让 `wsl_stats()` 因为缓存而抛**。
    """
    global _HOST_CACHE, _HOST_CACHE_TS
    now = time.time()
    if _HOST_CACHE is not None and now - _HOST_CACHE_TS < _HOST_TTL:
        return _HOST_CACHE
    disk = _host_disk_read(now)
    if disk is not None:
        data, disk_ts = disk
        # ⚠️ 记的是**盘上那份的写入时刻**，不是 `now`。用 `now` 会让一份 19.9 秒旧的值
        # 被重新当成"刚取的"再供 10 秒 —— 两层 TTL 叠成 30 秒，而两个常数都写着 ≤20。
        _HOST_CACHE, _HOST_CACHE_TS = data, disk_ts
        return data
    h = _host_probe()
    if h is not None:
        _HOST_CACHE, _HOST_CACHE_TS = h, now
        _host_disk_write(h, now)
    return h


def wsl_stats() -> dict:
    """开发环境（WSL/本机 Linux）整体资源。CPU% / RAM / 磁盘，全机口径（同任务管理器）。

    RAM 和磁盘用【动态分母】反映真瓶颈——WSL 的上限（内存 9.7G / 磁盘 1T）是虚的，真天花板是
    `min(自身上限, 已用 + 宿主还能匀的)`：宿主内存被 Chrome 吃光时 WSL 借不到；vhdx 上限 1T 但
    受限于 C 盘真实 free。拿宿主数据靠调 powershell（_host_cached）；非 WSL/失败时退回 /proc 上限口径。

    macOS 没有宿主这一层，内存与 CPU 走 `_darwin_mem` / `_darwin_cpu_ticks`，分母就是整机物理内存。
    返回 {} 表示拿不到（既不是 Linux 也不是 macOS，或读失败）；看板据此不显示整体资源栏。
    """
    if sys.platform == "darwin":
        dm = _darwin_mem()
        if not dm:
            return {}
        total_gb = dm["total"] / 1024 ** 3
        avail_gb = total_gb - dm["used"] / 1024 ** 3
    else:
        mem = _read_meminfo()
        if not mem or "MemTotal" not in mem:
            return {}
        total_gb = mem["MemTotal"] / 1024 / 1024
        avail_gb = mem.get("MemAvailable", mem["MemTotal"]) / 1024 / 1024
    used_gb = max(0.0, total_gb - avail_gb)

    host = _host_cached()  # {host_mem_avail_gb, host_disk_total_gb, host_disk_free_gb} 或 None

    stats = {
        "mem_used_gb": round(used_gb, 1),
        "mem_total_gb": round(total_gb, 1),
        "cpu_pct": _cpu_total_pct(),   # 全机 CPU%（同任务管理器/每会话口径）
    }
    # —— RAM 真天花板（全物理口径）——
    # 天花板 = WSL 此刻最多能握的物理内存 = min(WSL 配额, VmmemWSL 已借 + 宿主还能给的 free)。
    # 用 VmmemWSL（WSL 实借物理）而非 WSL 内部 used——后者漏掉 WSL 已物理握住、能立刻回收的 cache
    # （那部分不用再向 Windows 借，该算进可用）。WSL 内部 MemAvailable 是虚的（假设能用满配额），不用。
    # 实际还能用 = 天花板 − used；pct = used/天花板，封顶 100%（used ≤ 天花板恒成立）。
    if host and host.get("host_mem_avail_gb") is not None and host.get("vmmem_gb"):
        host_free = host["host_mem_avail_gb"]
        vmmem = host["vmmem_gb"]
        ceil = min(total_gb, vmmem + host_free)
        ceil = max(ceil, used_gb)                     # 兜底：天花板不低于已用（防瞬时采样错位）
        stats["mem_avail_gb"] = round(ceil - used_gb, 1)  # 数字显"实际还能再吃"= 天花板−已用
        stats["mem_ceil_gb"] = round(ceil, 1)
        stats["mem_pct"] = round(used_gb / ceil * 100) if ceil else 0
        stats["host"] = True
    else:
        # 退回：宿主拿不到 → 用 WSL 自身上限口径（cache 不算占用）
        stats["mem_avail_gb"] = round(avail_gb, 1)
        stats["mem_ceil_gb"] = round(total_gb, 1)
        stats["mem_pct"] = round(used_gb / total_gb * 100) if total_gb else 0
        stats["host"] = False

    # —— 磁盘：同样动态分母。天花板 = min(vhdx 上限, 已用 + 宿主盘 free) ——
    disk = _disk_pct()  # {disk_used_gb, disk_total_gb(vhdx上限), disk_pct}
    if disk:
        d_used = disk["disk_used_gb"]
        vhdx_cap = disk["disk_total_gb"]
        if host and host.get("host_disk_free_gb") is not None:
            d_ceil = min(vhdx_cap, d_used + host["host_disk_free_gb"])
        else:
            d_ceil = vhdx_cap
        stats["disk_used_gb"] = d_used
        stats["disk_ceil_gb"] = round(d_ceil, 1)
        stats["disk_pct"] = round(d_used / d_ceil * 100) if d_ceil else 0

    try:
        stats["ncpu"] = os.cpu_count() or 0
    except Exception:
        stats["ncpu"] = 0
    return stats


# ── Ona 环境的最长生命期（看板顶栏右上角那行字）──────────────────────────────
# 2026-09-24 起 Ona 环境自创建日起最多活 4 周，平台把锁定时刻写在 `metadata.lockdownAt`
# （实测 = createdAt + 30 天，不是公告字面的 28 天），宽限期过后超期环境不能再启动。
# 政策口径与实测见 宿主仓库 的 docs/topic/ona-state-persistence.md §环境的最长生命期。
# 到期取创建时间加POLICY_DAYS天与平台锁定时刻的较早者；政策天数与日历提醒共用ona_env_policy。
#
# **认哪台环境交给 CLI 自己认，不解平台令牌。** 理由同 `session_wire.describe_env()`：
# 解令牌那套是 cookie-bridge 的（`receiver/ona_identity.py`），宿主仓库 里 cc-migrate 已经抄过一份，
# 本文件随 .vsix 单独分发、import 不到，再抄就是第三份。不带 ID 的 `environment get` 唯一的坑是
# `~/.ona/configuration.yaml` 被迁移覆盖成源容器的 —— 那一条已经在迁移工具里结构性地堵上：
# HOME 层不再搬 `.ona/`（`tools/cc-migrate/_migrate_common.py` 的 `HOME_ONLY_DENY`），
# 老机器由 `post_fixups.py` 治好；本缓存所在的 `~/.cache/` 同样不搬，不会把旧容器的到期日带过来。
_ONA_MARKER = "/usr/local/gitpod/secrets/token"   # 只看在不在、判「是不是 Ona 容器」，不读内容
_ENV_LIFE_SCHEMA = 2
_ENV_LIFE_TTL = 6 * 3600     # 取到了：lockdownAt 不会天天变，6 小时复核一次
_ENV_LIFE_NEG_TTL = 600      # 没取到：10 分钟内不再 fork CLI（看板每 5 秒就调一次本函数）
_ENV_LIFE_CLI_TIMEOUT = 5    # 秒。实测 0.6s；它卡住会拖住整份 --json-full，宁可这一拍不画
# 当前 context 报错退出时改用平台给每台环境配好的 `environment` context 再问一次。当前 context
# 常是用户拿 PAT 登进去的 `default`，PAT 一过期（90 天）`environment get` 就报 invalid access token，
# 到期日从此不画；`environment` 那份是环境自己的令牌，不跟着 PAT 过期。
# 只在报错退出时重试：超时不重试，两次都卡满会顶到扩展取数的 15 秒上限。
_ENV_LIFE_FALLBACK_CONTEXT = "environment"
# 取不到的三种成因，扩展侧按它说出原因（同 `est_reason` 的做法），别糊成一句「不在 Ona」：
# 在 Ona 里却什么都不画，和「这功能坏了」从外面看一模一样。
ENV_LIFE_ERRORS = ("no-cli", "cli-failed", "no-lockdown")


def _env_life_cache_path() -> str:
    """落盘位，派生自 `_USAGE_CACHE`，理由同 `_host_cache_path()`；名字同样避开 `-est-`。"""
    base, ext = os.path.splitext(_USAGE_CACHE)
    return f"{base}-env-life{ext}"


def _env_life_fetch() -> dict:
    """`ona environment get -o json` → `{env_id, created_at, lockdown_at}`（epoch 秒）或 `{error}`。

    只读 stdout：`ona` 每次往 stderr 吐 `[WARN] new version available`。
    当前 context 报错退出时换 `_ENV_LIFE_FALLBACK_CONTEXT` 再问一次，理由见那个常量。
    """
    cli = shutil.which("ona") or shutil.which("gitpod")
    if not cli:
        return {"error": "no-cli"}
    argv = [cli, "environment", "get", "-o", "json", "--timeout", f"{_ENV_LIFE_CLI_TIMEOUT}s"]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=_ENV_LIFE_CLI_TIMEOUT + 1)
        if r.returncode != 0:
            r = subprocess.run([*argv, "--context", _ENV_LIFE_FALLBACK_CONTEXT],
                               capture_output=True, text=True, timeout=_ENV_LIFE_CLI_TIMEOUT + 1)
        if r.returncode != 0:
            return {"error": "cli-failed"}
        doc = json.loads(r.stdout)
    except Exception:
        return {"error": "cli-failed"}
    if isinstance(doc, list):    # 实测 `-o json` 回的是单元素数组
        doc = doc[0] if len(doc) == 1 else None
    meta = doc.get("metadata") if isinstance(doc, dict) else None
    if not isinstance(meta, dict) or not isinstance(doc.get("id"), str):
        return {"error": "cli-failed"}
    lockdown = _parse_ts(meta.get("lockdownAt") or "")
    if not lockdown:
        return {"error": "no-lockdown"}
    return {"env_id": doc["id"], "created_at": _parse_ts(meta.get("createdAt") or "") or None,
            "lockdown_at": lockdown}


def _env_life_ok(data) -> bool:
    if not isinstance(data, dict):
        return False
    if "error" in data:
        return data["error"] in ENV_LIFE_ERRORS
    return (isinstance(data.get("env_id"), str) and _finite(data.get("lockdown_at"))
            and (data.get("created_at") is None or _finite(data.get("created_at"))))


def ona_env_lifetime() -> "dict | None":
    """本 Ona 环境的寿命。**绝不抛**：它在 `--json-full` 的字典字面量里，抛了整份看板就没了。

    - 不在 Ona 里（外部账单插件 / WSL / macOS）→ None，消费端不画。
    - 在 Ona 里但取不到 → `{"error": <ENV_LIFE_ERRORS 之一>}`，消费端说出原因。
    - 取到 → `{env_id, created_at, lockdown_at, expires_at, seconds_left, pct_used}`，时刻是epoch秒，
      `created_at`可能为None，此时`expires_at`回退平台锁定时刻。`expires_at`取政策到期与平台锁定
      的较早者；`seconds_left`与`pct_used`据此每次现算（没有created_at时占比为None），
      缓存只存平台给的时刻；颜色由扩展按`pct_used`
      走看板统一的 `tier()` 分档，与预算条、ctx 列同一套阈值。
    """
    try:
        if not os.path.exists(_ONA_MARKER):
            return None
        now = time.time()
        hit = _disk_cache_read(
            _env_life_cache_path(), _ENV_LIFE_SCHEMA, now,
            lambda d: _ENV_LIFE_NEG_TTL if "error" in d else _ENV_LIFE_TTL, _env_life_ok)
        if hit:
            data = hit[0]
        else:
            data = _env_life_fetch()
            _disk_cache_write(_env_life_cache_path(), _ENV_LIFE_SCHEMA, data, now)
        if "error" in data:
            return {"error": data["error"]}
        created, lockdown = data.get("created_at"), data["lockdown_at"]
        expires = expires_at(created, lockdown)
        span = expires - created if created is not None else 0
        return {"env_id": data["env_id"], "created_at": created, "lockdown_at": lockdown,
                "expires_at": expires, "seconds_left": round(expires - now),
                "pct_used": round((now - created) / span * 100, 1) if span > 0 else None}
    except Exception:
        return {"error": "cli-failed"} if os.path.exists(_ONA_MARKER) else None


# ── 本人 Ona PAT 的到期日（VS Code 通知 + 状态栏，0.59.1）────────────────────────
# 宿主仓库 的工具拿 `ONA_USER_PAT` 登用户级 context（`tools/cc-migrate/_transport.py` 的 `pat_login`）。
# PAT 有效期最长 90 天，过期后 `gitpod user secret ...`、迁移这些都报 invalid access token，
# 当前 context 是它时连 `ona environment get` 也一起坏（见上一节的回退）。事前没有任何地方提醒。
#
# **读新开的 shell 会读到的那一份。** 平台把 secret 写进 `/etc/profile.d/ona-secrets.sh`，改了值
# 约 2–3 分钟后重写这个文件（宿主仓库 的 docs/ops/runtime-matrix.md §Secret注入）；扩展宿主进程的环境变量
# 是 VS Code Server 启动那一刻的，用户换了新 PAT 也不会变，只读它的话提醒永远消不掉。
# 文件里没有这一行（外部账单插件 / WSL，或写在 ~/.bashrc 里）才看本进程的环境变量。
# 这个文件里有用户的全部 secret：只用正则取这一行，值只解出 `exp`，不打印、不落盘、不缓存。
# 文件的 mtime 实测恒为 1970-01-01，按 mtime 做缓存会认不出换过 PAT；读一遍 4KB 的文件比缓存便宜。
#
# 只解 payload、不验签名，同 `_transport.jwt_payload` / `pat_expiry`（本文件随 .vsix 单独分发、
# import 不到 宿主仓库 的 tools/，只抄这三行）。
_ONA_SECRETS_SH = "/etc/profile.d/ona-secrets.sh"
_PAT_VAR = "ONA_USER_PAT"
_JWT = r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"
_PAT_LINE = re.compile(rf"^export {_PAT_VAR}=(['\"]?)({_JWT})\1[ \t]*$", re.M)
# 「打开 PAT 页面」按钮的落点：Ona 账户设置弹窗的 Personal access tokens 页。
# 查询参数名与页面 ID 取自 Ona 前端 bundle，平台改版后最坏是落到首页。
_PAT_PAGE = "/?user-settings=personal-access-tokens"


def _pat_current() -> "str | None":
    try:
        with open(_ONA_SECRETS_SH, encoding="utf-8", errors="replace") as fh:
            m = _PAT_LINE.search(fh.read())
        if m:
            return m.group(2)
    except OSError:
        pass
    v = (os.environ.get(_PAT_VAR) or "").strip()
    return v if re.fullmatch(_JWT, v) else None


def _pat_console_url() -> "str | None":
    """`GITPOD_API_URL`（平台注入，形如 https://console.example.com/api）去掉 `/api` 拼 PAT 页。"""
    api = (os.environ.get("GITPOD_API_URL") or "").strip().rstrip("/")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::\d+)?(?:/api)?", api):
        return None
    return api[:-4] + _PAT_PAGE if api.endswith("/api") else api + _PAT_PAGE


def ona_pat_expiry() -> "dict | None":
    """本人 Ona PAT 的到期时刻。**绝不抛**，理由同 `ona_env_lifetime()`。

    - 没配 PAT、不是 JWT、payload 里没有 `exp` → None，消费端不提醒（不认识的令牌不瞎报）。
    - 否则 `{exp_at, seconds_left, console_url}`：`exp_at` 是 epoch 秒，`seconds_left` 现算、
      过期为负，`console_url` 是续 PAT 的网页（拼不出来为 None）。返回值里没有令牌本身。
    """
    try:
        pat = _pat_current()
        if not pat:
            return None
        body = pat.split(".")[1]
        exp = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))).get("exp")
        if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not _finite(exp):
            return None
        return {"exp_at": exp, "seconds_left": round(exp - time.time()), "console_url": _pat_console_url()}
    except Exception:
        return None




# ——————————————————————————————————————————————————————————————
# 无 外部账单插件 时的用量【估算】降级层（纯 Ona 用户看得见花了多少）
# ——————————————————————————————————————————————————————————————
# 动机：shutil.which("外部账单插件") 取不到就整条预算条不显。Ona 云容器里根本没有
# 外部账单插件，于是纯 Ona 用户【完全看不到自己的用量】——不是数字不准，是一个数都没有。
#
# 三层降级：外部账单插件 实报（准） → 本地 transcript 估算（本层） → 什么都没有（None）。
# 本层输出【一律标「估算」】，且把口径元数据一起吐出来，让人一眼看出它有多可信。
#
# ⚠️ 硬编码价格表必然过期，区别只在于有没有人能发现。所以：
# 1. PRICE_TABLE_UPDATED 常量跟着输出走，UI 上直接显示，第一眼就能看出表有多旧。
#    （这次 fold-in 就是靠对账发现作者那张表的 opus 行还是 Opus 4.x 时代的价，高估 3 倍。）
# 2. K 系数同理带测量日期 + 样本条件，且 CUTLET_COST_K 可覆盖。
PRICE_TABLE_UPDATED = "2026-11-16"
# 每 Mtok 美元：`模型前缀 -> (input, output, 缓存读倍率)`。**只存这三个数，其余全是推导**：
#
#     cache_write_5m = input × 1.25        cache_write_1h = input × 2
#     cache_read     = input × 缓存读倍率   （默认 0.1；Opus 5.5、Sonnet 5.5 是 0.05，Fable 5.1、5.2 是 0.025）
#
# 【为什么改成推导而不是继续存 4 元组】官方定价页把这几个数明确定义成**基础 input 的倍率**
# （§Prompt caching 那张倍率表），而不是四个各自独立的价。存倍率的话，这十一行逐个对得上
# 官方表；存绝对值的话，每加一个模型就是四次抄写、四个可能抄错的地方，而且 fast mode
# （下面 `_FAST`）要再抄一遍。2026-11-16用官方定价页逐行核对：十一行全部精确复现。
#
# 【2026-11-16补三行】Sonnet 5.5原先按前缀落到 `claude-sonnet-5`，缓存读取按0.1倍算，官方是0.05倍；
# 11-05起无头线大量用Sonnet，11-15 US池撞墙那一周因此多算约$80。Haiku 5.5原先认不出、按兜底的
# Sonnet 4.6价算（高估约30倍，金额每周不到$2）。Fable 5.2原先落到 `claude-fable-5`。
# Haiku 5.5另有「prompt超过10万token」一档（$0.50 / $2.50），这里只记常见的那档：11-09那周64条
# Haiku记录里只有2条过10万，金额不到$1。
#
# 【键是前缀，匹配按最长优先】旧版是「在模型名里找子串 `opus`/`sonnet`」，于是
# **区分不了 Opus 5 与 Opus 5.5、Sonnet 5 与 Sonnet 4.6** —— 而这两对的单价差 20–50%。
# 旧法在 `claude-opus-5-5` 上会返回 Opus 5 的价（高估 25%），且没有任何信号。
# 前缀匹配对带后缀的真实模型名同样成立：`claude-haiku-4-5-20251001`、`claude-opus-5[1m]`
# 都能正确落位（后者是 statusLine payload 里的 1M 窗口写法，见下面【1M 窗口】）。
_PRICES = {
    "claude-fable-5-2":  (8.00, 40.00, 0.025),
    "claude-fable-5-1":  (10.00, 50.00, 0.025),
    "claude-fable-5":    (10.00, 50.00, 0.1),
    "claude-opus-5-5":   (4.00, 20.00, 0.05),
    "claude-opus-5":     (5.00, 25.00, 0.1),
    "claude-opus-4-8":   (5.00, 25.00, 0.1),
    "claude-sonnet-5-5": (2.00, 10.00, 0.05),
    "claude-sonnet-5":   (2.00, 10.00, 0.1),
    "claude-sonnet-4-6": (3.00, 15.00, 0.1),
    "claude-haiku-5-5":  (0.10,  0.50, 0.1),
    "claude-haiku-4-5":  (1.00,  5.00, 0.1),
}
# 认不出的模型按 Sonnet 4.6 估（中间档，不放大误差）。**这个数字刻意与旧版的
# `_PRICES["sonnet"]` 逐字相同** —— 换档会让本次重构的对拍闸读不出偏差来源。
# 认不出这件事本身不再是静默的：`statusline_probe.py --verify` 会把落到这里的模型名列出来。
_PRICE_FALLBACK = (3.00, 15.00, 0.1)

# fast mode（研究预览，仅 Claude API 第一方）覆盖 (input, output)；缓存倍率照常在其上叠加
# —— 官方定价页 §Fast mode pricing 明写「Prompt caching multipliers apply on top of
# fast mode pricing」。**本机 33.2B token 实测 `usage.speed` 全是 `standard`，所以这张表
# 今天一次都命中不到**；写它是因为 `/fast` 是个用户随时能拨的开关，而漏算的形态是
# **静默低估一半**（Opus 5 的 $5/$25 → $10/$50）。
_FAST = {
    "claude-opus-5-5": (8.00, 40.00),
    "claude-opus-5":   (10.00, 50.00),
    "claude-opus-4-8": (10.00, 50.00),
}
# `inference_geo: "us"`（数据驻留美国）对**所有**类目乘 1.1，Claude 4.6 及以后才有这个参数。
# 同样今天恒为空（全球路由），同样是一拨就生效的开关。
_GEO_MULT = {"us": 1.1}

# 【1M 窗口没有溢价 —— 别再把它算进 K】官方定价页 §Long context pricing 逐字写着
# Claude 4.6 及以后「include the full 1M token context window at standard pricing」，
# 并举例「A 900k-token request is billed at the same per-token rate as a 9k-token request」。
# 本文件下方 K 的注释里曾有一条「①模型组合：价格表区分不了 1M 与 200k，所以 1M 窗口的
# 溢价被吸收进 K 了」—— **那条前提是错的，已删**。实测佐证（2026-09-28，会话
# c23d27b8-5223-4e20-bcf9-fc210add4d95）：本表算出 $0.438638，Claude Code 自己报
# $0.4386375，比值 1.0000；而该会话的 statusLine payload 里 `model.id` 正是
# `claude-opus-5[1m]`。校验器 `statusline_probe.py --verify` 就是为持续盯住这个等式而存在的。



# 【`est_reason` 的全部取值，一处定义】下面三个名字就是唯一的产出口径。账单来源由插件给（`adapter.billing()`），
# 三个名字只说账单来源的状态、不点名具体来源：没有账单来源（没有插件，或插件说它的工具不在）/ 有但取数失败 /
# 取数成功但本周期没有用量。插件可以给每种成因配中英文案（`BILLING.est_text`），随快照放进 `est_text`。
# 0.36.0 之前叫 `no-外部账单插件` / `外部账单插件-failed` / `外部账单插件-no-data`，
# 扩展认旧名一个版本；旧名的估算缓存不在元组里，按下面缓存闸门的规矩当未命中重算。
#
# ⚠️ 但「一处定义」本身**挡不住**有人在三元链里直接写裸字面量 —— 注释曾断言
# 「必须先往这个元组里加一项才拿得到名字，divergence 因此在结构上难以发生」，
# **实测不成立**（2026-09-04 二次对抗复核 N-2：塞一个新名字进三元链，
# 110 条前端断言全绿，tooltip 静默退回默认文案）。真正把它钉死的是
# `src/test/est-reason.test.ts` 里的**产出侧反向扫描**：从 est_reason 的赋值表达式里抠出
# 所有字符串字面量，断言它们全部 ∈ 本元组。元组是登记处，那条断言才是闸。
#
# 为什么非要收成元组：渲染端（`extension.ts` 的 `EST_WHY` + 中英两张文案表）要跟这里
# 逐项对齐，漏一项 tooltip 就静默退回「没有账单来源」——对一台**有**账单来源
# 的机器那是句假话，会把排查的人带向完全错误的方向。守这条契约的
# `src/test/est-reason.test.ts` 原先是从下面那个三元链里用正则抠字面量的，**实测可被三种
# 合法写法绕过**（改用单引号 / 名字里带下划线 / 把消费点整个掏空），全绿漏报。
# 元组形状固定，正则不脆；名字统一从这里取，三元链里也不再出现裸字面量。
_EST_REASONS = ("no-provider", "provider-failed", "provider-no-data")
_R_NO_PROVIDER, _R_PROVIDER_FAILED, _R_PROVIDER_NO_DATA = _EST_REASONS

# 【账单来源在场时仍可复用】的估算缓存原因。`no-provider` 不在内：账单来源在的机器上，那种快照只可能由
# `PATH=/usr/bin:/bin sb` 这类对照实验造出来，认它会让预算条在「实报 ↔ 估算」之间抖。
#
# ⚠️ 【必须从 `_R_*` 派生，不许再写一遍字面量】原先这里硬编码了同样两个字符串，就在
# `_EST_REASONS` 上方 6 行 —— 「三个名字一处登记」这条主张在它自己隔壁被破坏了，且没有
# 任何断言把两边绑起来。实测重命名其中一个（元组 / `EST_WHY` / 中英文案表全
# 同步改到位、只漏这一处）：110 条断言全绿，而产出的 reason 不再命中本闸门。
# 后果不是文案错，是**估算缓存闸门静默失效** —— 账单来源在但取数失败的机器上，面板每
# 5 秒刷新都要全盘重扫 transcript（实测 0.62s/次），正是这道闸当初被造出来要消灭的开销。
_EST_REASONS_PROVIDER_PRESENT = (_R_PROVIDER_FAILED, _R_PROVIDER_NO_DATA)


def _billing():
    """账单来源（插件给的 `BILLING`），没有就是 None。函数体内 import：`adapter` 读配置、导插件，插件又 import 本模块。"""
    import adapter
    return adapter.billing()


def _billing_call(prov, name: str, *args):
    """调账单来源的一个方法；没有账单来源、没有这个方法或它抛了都返回 None（插件的毛病不许打穿看板）。"""
    f = getattr(prov, name, None) if prov is not None else None
    if not callable(f):
        return None
    try:
        return f(*args)
    except Exception:
        return None


def _est_text(prov, reason: str) -> "dict | None":
    """插件给的这种成因的中英文案 `{zh, en}`；没有或格式不对返回 None，扩展用内置的通用说法。"""
    t = (getattr(prov, "est_text", None) or {}).get(reason) if prov is not None else None
    return {"zh": t["zh"], "en": t["en"]} if isinstance(t, dict) and isinstance(t.get("zh"), str) \
        and isinstance(t.get("en"), str) else None


def _billing_ready(prov) -> bool:
    try:
        return bool(prov and prov.available())
    except Exception:
        return False


def _billing_scope() -> dict:
    prov = _billing()
    try:
        extra = prov.scope() if prov and hasattr(prov, "scope") else {}
    except Exception:
        extra = {}
    return extra if isinstance(extra, dict) else {}


_MODEL_ROUTE: list = []


def model_route():
    """宿主仓库的 `tools/model_route.py`；找不到返回None。

    按文件路径找：本文件在宿主仓库的 `demos/cutlet-bro/scripts/` 时取仓库根的 `tools/`，否则看 `CLAUDE_PROJECT_DIR`，
    再从 `工作根环境变量` 的上一级往上找；扩展起本进程时工作区受信任（扩展设 `CUTLET_WORKSPACE_TRUSTED=1`）才从cwd往上找
    。
    后几种都须是宿主仓库：同时有 `demos/cutlet-bro/scripts/system_metrics.py`，别的项目同名文件不加载。
    都找不到时行为与没有出口池分账时一致（走路由的会话照旧算进账号池，多报方向）。"""
    if not _MODEL_ROUTE:
        mod, here = None, os.path.dirname(os.path.realpath(__file__))
        cands = [os.path.join(here, "..", "..", "..", "tools", "model_route.py")]
        is_hub = lambda d: os.path.isfile(os.path.join(d, "demos", "cutlet-bro", "scripts", "system_metrics.py"))  # noqa: E731
        hub = os.environ.get("CLAUDE_PROJECT_DIR")
        if hub and is_hub(hub):
            cands.append(os.path.join(hub, "tools", "model_route.py"))
        wd = os.environ.get("CUTLET_BRO_WORK_ROOT") or ""
        trusted = os.environ.get("CUTLET_WORKSPACE_TRUSTED") == "1"
        for start in [*([os.getcwd()] if trusted else []), *([os.path.dirname(os.path.realpath(wd))] if wd else [])]:
            d = os.path.realpath(start)
            while True:
                if is_hub(d) and os.path.isfile(os.path.join(d, "tools", "model_route.py")):
                    cands.append(os.path.join(d, "tools", "model_route.py"))
                    break
                up = os.path.dirname(d)
                if up == d:
                    break
                d = up
        for path in cands:
            if os.path.isfile(path):
                try:
                    import importlib.util
                    spec = importlib.util.spec_from_file_location("cutlet_model_route", path)
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    break
                except Exception:
                    mod = None
        _MODEL_ROUTE.append(mod)
    return _MODEL_ROUTE[0]


def _route_ledger() -> "dict | None":
    """会话计费池台账：`{rows, bad, pool_at}`；读不了为 `{why}`；找不到解析器、或既没配路由也没有台账（`_route_ledger_scope`
    为None）时为None，行为与没有出口池分账时逐字一致。"""
    mr = model_route()
    if mr is None or _route_ledger_scope() is None:
        return None
    try:
        rows, bad = mr.read_ledger()
    except Exception as e:  # noqa: BLE001 —— RouteError与解析器自身的毛病一样：分不了池，记原因
        return {"why": f"会话计费池台账读不了：{e}"}
    return {"rows": rows, "bad": bad, "pool_at": mr.pool_at}


def _relay_index() -> "dict | None":
    """relay逐笔请求日志：`{ids: {request_id: pool_id}, starts: [(起点, pool_id, 会话集合或None)], why}`。

    路由与日志位置取宿主仓库 `model_route.route_meta()`（relay配置里只读 `peer` 与 `log`）。`starts` 每条路由一项：日志里最早
    的时刻、该路由的出口池、会话级路由所列会话（容器级为None）；起点之后这些会话（容器级是全部会话）没在日志里对上的
    请求判不了走没走出口，记未归属。找不到解析器、没配路由时为None（行为同改前）；某条日志读不了只丢那一条，原因进 `why`。"""
    mr = model_route()
    if mr is None or not hasattr(mr, "route_meta"):
        return None
    try:
        meta = mr.route_meta()
    except Exception as e:  # noqa: BLE001
        return {"ids": {}, "starts": [], "why": [f"路由策略读不了（routes.json）：{e}"]}
    if not meta:
        return None
    ids, starts, why = {}, [], []
    for m in meta:
        if not m.get("request_log"):
            why.append(f"路由「{m['id']}」：{m.get('why') or '没有relay日志'}")
            continue
        first, head = None, None
        try:
            # relay正写一行时被读到会留下半个UTF-8字符：替换掉，那一行解析不了就跳过，不让整次估算抛异常
            with open(m["request_log"], encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if head is None:
                        head = line
                    if '"request-id"' not in line and '"started"' not in line:
                        continue
                    try:
                        d = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(d, dict):
                        continue
                    at = d.get("at")
                    if isinstance(at, (int, float)) and not isinstance(at, bool) and math.isfinite(at) and (first is None or at < first):
                        first = at
                    rid = d.get("request-id")
                    if isinstance(rid, str) and rid:
                        ids[rid] = m["pool_id"]
        except FileNotFoundError:
            why.append(f"路由「{m['id']}」的relay日志还不存在")
            continue
        except OSError as e:
            why.append(f"路由「{m['id']}」的relay日志读不了：{e.strerror or e}")
            continue
        if head is not None and '"started"' not in head:
            why.append(f"路由「{m['id']}」的relay日志开头不是started，可能被截断，截断前经它的请求记进未归属或账号池")
        if first is not None:
            starts.append((float(first), m["pool_id"],
                           None if m["scope"] == "container" else frozenset(m.get("session_ids") or ())))
    return {"ids": ids, "starts": starts, "why": why}


def _relay_off_why() -> str:
    """宿主仓库的解析器早于a（有 `routes` 没有 `route_meta`）却配了路由时的原因，否则为空。

    扩展副本比宿主仓库的checkout新（PR版扩展装上了、宿主仓库还在main）就是这样：`_relay_index` 只能当没有relay，经出口的钱只剩
    会话台账登记过的分进出口池，其余照旧算进账号池（多报方向，数本身不改）。不写原因时界面看不出两个池的数是这么来的
    （2026-11-22顶栏「账号≥$2477 · 出口$693」，按relay日志应是约$1976与$1209）。"""
    mr = model_route()
    if mr is None or hasattr(mr, "route_meta") or not hasattr(mr, "routes"):
        return ""
    try:
        if not mr.routes():
            return ""
    except Exception:  # noqa: BLE001 —— 策略读不了时台账那一支自己会写原因
        return ""
    return ("hub的tools/model_route.py是旧版（没有route_meta，多见于扩展比hub的checkout新），relay逐笔分账没生效："
            "经出口的花费只有会话台账登记过的分进了出口池，其余算在账号池（账号池多报、出口池少报）")


def _relay_scope() -> "list | None":
    """进估算口径的relay日志位置（缓存文件按它分开）；没有relay分账时为None。"""
    mr = model_route()
    if mr is None or not hasattr(mr, "route_meta"):
        return None
    try:
        meta = mr.route_meta()
    except Exception:  # noqa: BLE001
        return None
    logs = sorted(m["request_log"] for m in meta or () if m.get("request_log"))
    return logs or None


def _registry_pool_starts():
    """可选登记表的计费起点；配置错误由计费视图报告，原估算继续给保守读数。"""
    mr = model_route()
    try:
        registry = mr.pools() if mr is not None and hasattr(mr, "pools") else None
        return {p: v["from"] for p, v in (registry or {}).items() if v.get("from") is not None}
    except Exception:
        return {}


def _route_budgets() -> "tuple[dict | None, str]":
    """各出口池的周额度 `({pool_id: 美元}, 原因)`，来自路由策略文件；没配、找不到解析器或配置错时第一项为None。"""
    mr = model_route()
    if mr is None:
        return None, "找不到hub的tools/model_route.py"
    try:
        return mr.pool_budgets(), ""
    except Exception as e:  # noqa: BLE001
        return None, f"路由策略读不了（routes.json）：{e}"


def _route_ledger_scope():
    """进估算口径的台账位置：找不到解析器、显式不配置、或策略文件与台账都不存在（没用过路由）时为None。"""
    mr = model_route()
    try:
        path = mr.ledger_file() if mr is not None else None
        used = path is not None and (path.exists() or mr.policy_file().exists())
    except Exception:  # noqa: BLE001
        return None
    return str(path) if used else None


def cost_k_measured() -> "str | None":
    """K 的最近一次核对日期，账单来源给；没有账单来源时 K 是 1.0（照目录价），没有日期。"""
    return getattr(_billing(), "cost_k_measured", None)



def cost_k() -> float:
    """校准系数 K。CUTLET_COST_K 环境变量可覆盖（不许把它写成裸魔数）；否则取账单来源给的默认值，
    没有账单来源时 1.0（按官方价目表估算）。"""
    env = os.environ.get("CUTLET_COST_K")
    if env:
        try:
            v = float(env)
            if v > 0:
                return v
        except Exception:
            pass
    k = getattr(_billing(), "default_cost_k", None)
    return float(k) if isinstance(k, (int, float)) and k > 0 else 1.0


def _budget_override() -> "float | None":
    """用户**显式给**的预算基数（CUTLET_BUDGET_USD / 面板的 cutletBro.budgetUsd）。没给 → None。

    与 `budget_usd_default()` 分开，是因为「没给」和「给了个恰好等于默认值的数」在
    优先级上不同：显式 override 必须压过账单报的数字，默认值不能。
    R4-1 把估算路径改成优先用账单报的 budget 之后，如果不区分这两者，这个**写在
    README 表格里、tooltip 还在指人去调**的旋钮，在装了 外部账单插件 的机器上会静默失效
    。
    """
    env = os.environ.get("CUTLET_BUDGET_USD")
    if env:
        try:
            v = float(env)
            if v > 0 and math.isfinite(v):
                return v
        except Exception:
            pass
    return None


def budget_usd_default() -> "float | None":
    """预算基数的**兜底**值。显式 override > 账单报的 > 这里（账单来源给的默认值）。
    没有账单来源也没设 override 时为 None：不设预算，预算条只显示花费、不显示占比。"""
    b = getattr(_billing(), "default_budget_usd", None)
    return _budget_override() or (float(b) if isinstance(b, (int, float)) and b > 0 else None)


# 最长键优先。dict 从 3.7 起保插入序，但**别依赖上面那张表的书写顺序** —— 一次"顺手按
# 字母序整理一下"就会让 `claude-opus-5` 排到 `claude-opus-5-5` 前面，于是 Opus 5.5 被按
# Opus 5 计价（高估 25%），而且不报错、不留痕。排序写成代码，让书写顺序变成无关变量。
_PRICE_KEYS = sorted(_PRICES, key=len, reverse=True)

# `(model, speed, geo) -> 五类单价`。基数是个位数（本机实测 5 个模型 × 1 种 speed ×
# 1 种 geo），而调用侧是每周十几万条记录 —— 不 memo 的话每条都要跑一遍最长键扫描。
_RATE_MEMO: dict = {}
# 落到 `_PRICE_FALLBACK` 的模型名。**出参，给 `statusline_probe.py --verify` 用**：
# 旧版认不出模型时静默按 sonnet 估，没有任何信号；新模型上线那天我们要能看见。
UNKNOWN_MODELS: set = set()

# Bedrock 写法的模型名：`eu.anthropic.claude-opus-5-5`、`us.anthropic.…`、`anthropic.…`。
# 网关 2026-09-30 起把同一会话的请求在两条后端间分配，走 Bedrock 那条的 `message.model`
# 就带这个前缀，一个会话里能占三成以上。前缀匹配认不出它，会整批落到 `_PRICE_FALLBACK`：
# 按 Opus 5.5 应算的缓存写入和输出被少算、缓存读被多算（会话 a81bbce6：$293 而应为 $282）。
# 前缀只说明哪条后端接的请求，单价跟裸名相同，所以先剥掉再查表。
_BEDROCK_PREFIX_RE = re.compile(r"^(?:[a-z-]+\.)?anthropic\.")


def model_row(model: str) -> str:
    """价目表里管这个模型的那一行的键（`claude-opus-5-5`）；认不出回剥掉 Bedrock 前缀后的小写原名。

    按模型拆花费靠它归并：`us.anthropic.claude-opus-5-5` 与 `claude-opus-5-5` 是同一个模型、同一个价，
    `by_model` 按原名分桶会把它拆成两行。`rate_for` 用同一个函数选价目行，两处不会对不上。"""
    m = _BEDROCK_PREFIX_RE.sub("", (model or "").lower(), count=1)
    return next((k for k in _PRICE_KEYS if m.startswith(k)), m)


def rate_for(model: str, speed: str = "", geo: str = "") -> tuple:
    """`(input, output, cw_5m, cw_1h, cache_read)`，每 Mtok 美元。全部由 `_PRICES` 推导。"""
    key = (model or "", speed or "", geo or "")
    hit = _RATE_MEMO.get(key)
    if hit is not None:
        return hit
    matched = model_row(key[0])
    base = _PRICES.get(matched)
    if base is None:
        if matched:                     # 认不出时 `model_row` 回剥过前缀的原名，空串是没有模型名
            UNKNOWN_MODELS.add(key[0])
        base, matched = _PRICE_FALLBACK, ""
    inp, out, cr_mult = base
    # fast mode 换掉 (input, output)，缓存倍率在**新的** input 上重算 —— 官方口径是
    # 「caching multipliers apply on top of fast mode pricing」，不是在标准价上算完再乘。
    if speed == "fast" and matched in _FAST:
        inp, out = _FAST[matched]
    g = _GEO_MULT.get(geo or "", 1.0)
    row = (inp * g, out * g, inp * 1.25 * g, inp * 2 * g, inp * cr_mult * g)
    _RATE_MEMO[key] = row
    return row


def price_of(rec: dict, gateway: bool = False) -> float:
    """一条计费记录的目录价（美元）。**计价的唯一入口**，`_PRICES` 是它的实现细节。

    `gateway=True` = 网关的记账口径：1 小时档缓存写入按 `GATEWAY_CW1H_RATE` 计（现在是 1.0，
    即与完整目录价相同；11-01 到 11-15 是 0.0），其余照目录价。乘 K 的数（预算条、按事项查花费）
    都走这个口径；看板会话花费列与单会话刹车读的是完整目录价，不走它。

    ⚠️ **返回未舍入的 float**。舍入只发生在 `estimate_week_usage()` 的出口
    （`round(..., 2)`）—— 在这里顺手 `round()` 会让 `test_price_table.py` 那条
    7 位小数的回归断言（$0.4386375）红掉，而那条断言正是"我们的账 == Claude Code 的账"
    这个等式的看门人。

    逐笔乘后求和与"按模型聚合后再乘单价"在数学上等价（分配律）；十几万项的浮点累加
    相对误差在 1e-11 量级，远在 `round(..., 2)` 之下。改成逐笔是因为单价从此还取决于
    `speed` / `geo` / 缓存档位，按模型聚合已经不足以定价。
    """
    i, o, cw, cr = rec["i"], rec["o"], rec["cw"], rec["cr"]
    cw1h = rec.get("cw1h") or 0
    # `cw` 是缓存写总量，`cw1h` 是其中 1h 档那部分；剩下的按 5m 档算。
    # 兜底 `max(0, ...)`：真实语料里 1h ≤ 总量恒成立，但两个数来自 usage 里不同的键
    # （`cache_creation_input_tokens` 与 `cache_creation.ephemeral_1h_input_tokens`），
    # 服务端哪天口径分叉也不该让这里算出负钱。
    cw5m = max(0, cw - cw1h)
    pi, po, pcw5m, pcw1h, pcr = rate_for(rec["model"], rec.get("speed") or "",
                                         rec.get("geo") or "")
    if gateway:
        pcw1h *= GATEWAY_CW1H_RATE
    return (i * pi + o * po + cw5m * pcw5m + cw1h * pcw1h + cr * pcr) / 1_000_000


# 网关对 1 小时档缓存写入收目录价的几成：`price_of(gateway=True)` 的唯一旋钮，乘 K 的数都按它记账。
# 历史：10-05 那周起 CC 把缓存写全换成 1 小时档，网关不计它（四个撞墙点坐实，2026-11-01 起 0.0，
# ）；**2026-11-10 前后网关开始照目录价计**，CC 2.1.322 那天上线，两者先后差几分钟，分不开是谁改的。
# 证据是三个撞墙点按「1.0」拟合出的 K 与改口径前一致，按「0.0」要 K=1.24 到 1.42，
# 按 5 分钟档价（0.625）要 K 同时跳涨约 12%，见 `宿主账单插件._DEFAULT_COST_K` 的注释。
# 网关哪天又不计了，预算条会多报约三分之一（撞墙前就红）；改回 0.0 并重标 K。
GATEWAY_CW1H_RATE = 1.0


# 估算的周界时区。默认跟随本机时区；`CUTLET_WEEK_TZ` 可指定 IANA 名（如 Asia/Shanghai）。
# 【为什么必须可配】Ona 容器 /etc/timezone 是 Etc/UTC，而账单侧 外部账单插件 跑在 CST 机器上，
# 两边"周一 00:00"差 8 小时，掐掉的正是周初那段。实测这 8 小时窗口差吃掉本周 8.4% 的
# 目录价，足以让 K 看起来偏低——不修就等于把时区 bug 烘进 K，换台机器、换一周偏差都不同。
_WEEK_TZ_ENV = "CUTLET_WEEK_TZ"


def week_window() -> tuple[float, str]:
    """本自然周（周一 00:00）的起点 epoch 秒 + 【实际生效的】时区名。

    ⚠️ 这个口径必须跟【账单侧】一致，不是跟本机一致：容器常年 UTC，而账单按人所在
    时区结算，差几小时就会系统性少算/多算周初那段。拿不准就把 CUTLET_WEEK_TZ 设成
    你 外部账单插件 机器的时区。

    【为什么起点和名字必须由同一个函数一起吐出来】原先拆成 week_tz_name() 只回显、
    _week_start_ts() 才校验，于是时区名打错时窗口静默回落本机、标注却照抄那个不存在的
    名字——这个字段存在的唯一意义就是告诉人窗口按哪个时区算的，撒谎比不显示更糟：
    拿它跟 外部账单插件 对账的人会以为两边口径一致。合成一个函数，让两者结构上不可能分叉。
    """
    env = (os.environ.get(_WEEK_TZ_ENV) or "").strip()
    if env:
        try:
            from datetime import datetime, timedelta
            from zoneinfo import ZoneInfo
            now = datetime.now(ZoneInfo(env))
            start = (now - timedelta(days=now.weekday())).replace(
                hour=0, minute=0, second=0, microsecond=0)
            return start.timestamp(), env
        except Exception:
            pass          # 时区名打错 / 无 tzdata → 静默回落本机时区，不因此少显数据
    # ⚠️ 【回落时第二个返回值是空串哨兵，不是 time.tzname[0]】空串 = 「按本机时区算的，
    # 没有 IANA 名可给」。原先回 `time.tzname[0]`（标准时缩写，如 EST / CET / MST / HST），
    # 而那些**恰好也是 tzdata 里的固定偏移无 DST 区名** —— `_fmt_in_tz` 拿它去
    # `ZoneInfo()` 能解析得动，于是不走 except 回落，在**夏令时期间整整偏一小时**
    # （2026-09-04 二次对抗复核 N-4 实测，America/New_York：周界从周一 00:00 显示成
    # 周日 23:00）。那正是本函数 docstring 里「标的是 A、算的是 B」要消灭的东西，
    # 换了个更隐蔽的形态复发：名字不是"打错"，是"看着像对的但语义不同"。
    # 注：tzdata 精简安装的机器（如本仓开发机）解析不动 EST，反而撞不到——**故障只在
    # 全量 tzdata + 有 DST 的时区上出现**，最难自查的那种配置。
    lt = time.localtime()
    midnight = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))
    return midnight - lt.tm_wday * 86400, ""


def _fmt_in_tz(ts: float, tz_name: str) -> str:
    """把 epoch 秒渲染成【tz_name 那个时区】的墙上时间。

    不能图省事用 time.localtime()：容器常年 UTC 而窗口按 Asia/Shanghai 算，那样会显示
    「2026-08-16 16:00 起（时区 Asia/Shanghai）」——数是 UTC 的、标签是上海的，正是
    week_window() docstring 里说的「标的是 A、算的是 B」。拿它对账的人会以为自己算错了。
    ⚠️ 【只在拿到真 IANA 名时才用 ZoneInfo】`tz_name` 为空 = `week_window()` 的回落哨兵
    「按本机时区算的、没有 IANA 名」，此时**必须**走 time.localtime。原先回落态交出的是
    `time.tzname[0]`（EST / CET / MST / HST 之类的标准时缩写），而那些名字在全量 tzdata
    里是**固定偏移、无 DST** 的区 —— ZoneInfo 解析得动、不触发下面的 except，夏令时期间
    整整偏一小时（详见 `week_window()` 里那段）。非空的 tz_name 只可能来自
    CUTLET_WEEK_TZ，且已在 `week_window()` 里被 ZoneInfo 验过一次，用它是安全的。
    """
    if not tz_name:
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts))
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo
        return datetime.fromtimestamp(ts, ZoneInfo(tz_name)).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts))




def _bill_cache_current(mtime: float, now: "float | None" = None) -> bool:
    """实报缓存是不是本账单周取的：落盘时刻不早于本周起点。起点取本机周界（`week_window()`）与账单周界
    （UTC周一00:00，`registry_week_start`）中较晚的一个：两者不一致时宁可多落一会儿估算，也不把上周的账单当本周。"""
    t = time.time() if now is None else now
    return mtime >= max(week_window()[0], registry_week_start(t))


def week_window_metadata() -> dict:
    """周汇总共用的起点与显示标签；时区解析和格式化仍由本模块维护。"""
    since, tz = week_window()
    return {"week_start": _fmt_in_tz(since, tz), "week_start_ts": since, "week_tz": tz}


def _in_windows(ts: float, windows: list) -> bool:
    return any(start <= ts and (end is None or ts < end) for start, end in windows)


def _cost_scope() -> dict:
    """估算层的【全部口径参数】。缓存文件名的哈希、快照里的标注，都只从这一个 dict 派生。

    ⚠️⚠️ 新增任何口径参数（价格表版本、新的折扣系数……）必须加进这里，加在别处等于没加。
    这条不是洁癖：K / budget 当初漏进缓存键翻过一次车（env 静默无效 + 反向污染正常输出），
    修的时候只补了那两个，紧接着新增的 week_tz 又漏了，同一个坑原样复发。
    集中成一个来源之后，「加了参数忘了同步缓存键」在结构上不可能再发生。
    """
    _, tz = week_window()
    return {
        "cost_k": cost_k(),
        "budget_usd": budget_usd_default(),
        # 同为2000美元时也须区分显式设置与兜底，防止缓存把未知上限变成已知。
        "budget_source": "override" if _budget_override() is not None else "fallback",
        "week_tz": tz,
        # 乘 K 的金额按什么记账：`cw1h×<GATEWAY_CW1H_RATE>`。
        # 算法一换就换缓存哈希，设了 CUTLET_COST_K 的人也不会在 120 秒内读回旧算法的快照。
        "cost_basis": f"cw1h×{GATEWAY_CW1H_RATE:g}",
        # 账单来源自己的口径参数（`BILLING.scope()`）。宿主仓库的账单插件给计费池 `pool`：换池自动换缓存文件名的
        # 哈希，不会读回上一个池算出来的快照（`pool_since` 刻意**不**进来：它只在换池时变，而换池已经换了哈希。
        # 已知残留是 A→B→A 回到 A 的 120s 内可能读回旧快照——与本文件既有的「账单 budget 变化后
        # 120s 窗口」同型同量级，同样判为可接受）。2026-11-20起本人账号的US与EU合用一份周额度，插件给的 `pool`
        # 已归一成 `account`，跨区迁移不再换哈希，两区本来就合起来算。
        **_billing_scope(),
        # transcript 根也是口径：`CLAUDE_CONFIG_DIR` 一变，数的就是【另一棵树】。
        # 不进哈希就是本 docstring 警告的那个坑再犯一次 —— 2026-09-12 实测，同一个缓存
        # 文件名下旧树算出 59.3M tok、新树 187.5M，谁后写谁赢，而两边都"看起来正常"。
        # 惰性 import：本模块对 session_state 一贯懒依赖（见 iter_usage_records）。
        "projects_dir": __import__("session_state").PROJECTS_DIR,
        # 出口池分账：按台账把走路由的会话分出去的估算，与扩展副本（找不到解析器、不分）
        # 落进不同缓存文件，免得面板与 `--pace` 轮流覆盖同一份。台账内容不进哈希：新追加的行只影响
        # 它之后的记录，最多旧120秒。没用过路由时不出这个键，口径与缓存文件名和没有这功能时一样。
        **({"route_ledger": _route_ledger_scope()} if _route_ledger_scope() else {}),
        # relay逐笔分账：日志内容不进哈希，理由同上
        **({"relay_logs": _relay_scope()} if _relay_scope() else {}),
        **({"pool_starts": starts} if (starts := _registry_pool_starts()) else {}),
    }


def _est_cache_path(scope: dict) -> str:
    """估算快照的缓存路径：把口径哈希进【文件名】，不同配置物理上不碰面。

    只把口径塞进文件内容再比对是不够的——面板每 5 秒刷新一次，且扩展宿主里没有任何
    CUTLET_* 环境变量，于是它会持续用默认口径覆盖同一个文件：命令行侧带 env 的实验
    跟面板的 5 秒 tick 抢跑，谁后写谁赢，实验根本不可复现（Ona 实测：删掉缓存后什么
    都不做，3 秒后文件自己回来了）。分文件之后两边各缓存各的，互不覆盖。

    ⚠️ 路径【派生自 _USAGE_CACHE】而不是另立常量：selftest 把 _USAGE_CACHE 指到 /tmp，
    派生写法才能一起被重定向。另立常量 = 用例写进用户真实缓存目录（TRASH_DIR 踩过）。
    """
    import hashlib
    h = hashlib.sha1(json.dumps(scope, sort_keys=True).encode()).hexdigest()[:8]
    base, ext = os.path.splitext(_USAGE_CACHE)
    return f"{base}-est-{h}{ext}"


def _prune_est_caches(keep: str, max_age: float = 86400) -> None:
    """清掉一天没动过的估算缓存。每试一个口径就多一个文件，不清会在 cache 目录里堆垃圾。"""
    base, ext = os.path.splitext(_USAGE_CACHE)
    try:
        import glob as _glob
        now = time.time()
        for p in _glob.glob(f"{base}-est-*{ext}"):
            if p != keep and now - os.stat(p).st_mtime > max_age:
                os.remove(p)
    except Exception:
        pass          # 清不掉不致命，纯卫生动作


def _parse_ts(s: str) -> float:
    """ISO8601 → epoch 秒。解析不了返回 0。

    ⚠️ 带偏移的（`…Z` 或 `…+08:00`）一律【尊重它自己的偏移】。老写法是
    `.replace(tzinfo=utc if s.endswith("Z") else None)`——非 Z 结尾的 aware 时间戳会被
    抹成 naive、再按本机时区解释，本周窗口的起点就静默偏几小时，**没有任何信号**。
    Claude Code 现在一律写 Z 后缀所以撞不到，但这种潜伏偏移一旦撞上根本查不出来
    。
    不带偏移的（naive）没有别的信息可用，只能按本机时区解释，维持原行为。
    """
    if not s:
        return 0.0
    try:
        from datetime import datetime
        # "…Z" 换成 "+00:00" 是因为 3.10 之前的 fromisoformat 不吃 Z；换完就是 aware，
        # 直接 .timestamp() 即可——aware 走自己的偏移，naive 走本机时区，都对。
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def _transcript_paths(include_trash: bool = False) -> list:
    """所有可能含计费记录的 transcript 路径。**扫描面的 SSOT，别在别处再拼一份 glob。**

    主会话 + teammate 边车（~/.claude/projects/<proj>/<父id>/subagents/**/*.jsonl）。
    边车【必须算】：编排主控名下的 teammate 烧的是同一份预算，只扫 PROJECTS_GLOB
    会系统性低估（本机实测差 29%）。

    ⚠️ 边车这条【必须递归】（`**` + recursive=True）。写成平铺一层的
    `subagents/*.jsonl` 会漏掉 Workflow 工具派的 agent —— 它们落在深两层的
    `subagents/workflows/<runId>/`，平铺 glob 一个都扫不到，而它们烧的是同一份预算
    （#832 评审实测单个会话 774,161 tok 走 Workflow 编排；本机复测：平铺看到 28 个
    边车、递归 138 个，漏掉的 110 个文件本周合计 94.5M tok）。

    ⚠️【别把这段读成「收口了」】「平铺一层」这个盲区在本仓库反复长：`3bc2e9a5` 一次
    消灭三处、`f71d0b6a` 补第四处、`_count_running_teammates` 是第五处（另一条 PR），
    本处第六处。截至 2026-09-04 已知还活着一处、本次范围外：
      - 宿主仓库里的另一个工具 的 collect_transcripts()

    ⚠️【有意的重复】发现层的 SSOT 是 `demos/agent-trace/subagent_store.py` 的
    `discover()`，但这里**不能 import 它** —— agent-trace 刻意不打包进 cutlet-bro
    的 .vsix（约定见 vscode-extension/package.json 的 cutletBro.agentTracePath 描述、
    collabView.ts、demos/manifest.json 三处，理由都是避免 SSOT 双写），装机后那个
    目录根本不存在，硬 import 会让整个看板宕机。**改扫描深度要两边一起改**，
    那边的 docstring 里有一条指回本处的反向指针。
    一处有意的口径差异：这里匹配 `*.jsonl` 而非那边的 `agent-*.jsonl` ——
    成本估算宁可多扫（journal.jsonl 里没有 usage 记录，多扫也是 0，不会虚增）。

    ⚠️【两条隐性契约，"顺手整洁化"会破】
    ① **import 必须留在函数体内**：selftest 靠改 `session_state` 的模块属性生效
       （见 `_selftest_sidecar_glob` 旁那句注释）。提到模块顶层，selftest 会去扫
       真实 `~/.claude`。
    ② **拼接顺序不许 `sorted()` / `set()`**：下游 `merge_requests()` 的 `session` / `model`
       归属取**先遇到的**那条、`speed` / `geo` 取第一个非空值，改顺序就改归属 →
       `list_usd` 跟着变。五个 token 字段取各记录的最大值，与顺序无关。

    `include_trash`：`~/.claude/projects/.trash/`（`session_state.trash_session()` 的落点）
    **默认不扫** —— 估算器的口径是「看板扫得到的那个面」，归档过的会话不在其中，
    而 K 的分母必须与它同面（详见 `calibrate_cost_k.py`）。只有校准脚本的**旁路诊断**
    传 True。glob 用 `*.jsonl*` 不是 `*.jsonl`：`os.replace` 让首次删除占住无后缀的
    `X.jsonl`，**重复删同一会话产生的 `.jsonl.N` 才是后来那几份**，`*.jsonl` 捞不到。
    另：`.trash` 里**永远没有边车**（`trash_session` 只搬主 transcript）。
    """
    from session_state import PROJECTS_DIR, PROJECTS_GLOB
    import glob as _glob
    sidecars = os.path.join(PROJECTS_DIR, "*", "*", "subagents", "**", "*.jsonl")
    paths = _glob.glob(PROJECTS_GLOB) + _glob.glob(sidecars, recursive=True)
    if include_trash:
        paths += _glob.glob(
            os.path.join(PROJECTS_DIR, ".trash", "**", "*.jsonl*"), recursive=True)
    return paths


def session_of(path: str) -> "str | None":
    """transcript 路径 → 它记在**哪个会话**头上。推不出 → `None`（调用方据此跳过归属）。

    三种形状，**只有第一种的 stem 是会话 id**：

        <proj>/<sid>.jsonl                                   → sid            主会话
        <proj>/<父sid>/subagents/agent-<hash>.jsonl          → 父sid          teammate 边车
        <proj>/<父sid>/subagents/workflows/<runId>/a-x.jsonl → 父sid          Workflow 边车
        <proj>/.trash/<proj>/<sid>.jsonl.3                   → None           已归档

    ⚠️【按 `/subagents/` 切，不要数层数】边车的 stem 是 `agent-<hash>`，父会话 id 是
    **目录名**；而 Workflow 派的 agent 又比 teammate 深两层（`subagents/workflows/<runId>/`）。
    「往上数 N 层」对这两种深度给不同答案，切标记才两种都对 —— 这与 `_transcript_paths()`
    里「边车这条必须递归」是同一个坑的两面，那处的注释记着它在本仓复发过 6 次。
    写错的后果**不是挂错行，是整片边车丢失**（造出看板上不存在的行 id，join 不上），
    按 `_transcript_paths()` 自己的实测约低报 29%。

    ⚠️【归不了属就回 None，别硬取 stem】`.trash` 下的文件名带 `.jsonl.3` 这类后缀，
    而 `calibrate_cost_k.py` 是传 `include_trash=True` 的。硬取 stem 会造出
    `<sid>.jsonl` 这种假 id —— 它长得像真的，join 不上时也不会有人发现。
    """
    marker = os.sep + "subagents" + os.sep
    if marker in path:
        parent = path.split(marker, 1)[0]
        return os.path.basename(parent) or None
    if os.path.sep + ".trash" + os.path.sep in path:
        return None
    name = os.path.basename(path)
    if not name.endswith(".jsonl"):      # `.jsonl.3` 之类，归不了属
        return None
    return name[: -len(".jsonl")] or None


def iter_usage_records(since_ts: float, include_trash: bool = False,
                       stats: "dict | None" = None, paths: "list | None" = None):
    """逐笔吐出 `since_ts` 之后的计费记录：
    `{ts, request_id, model, i, o, cw, cr, cw1h, speed, geo, session}`。

    后四个键是 2026-09-28 加的，**都只加不改**（既有三个调用方全部按名取键）：
      · `cw1h`    —— `cw` 里属于 1h 缓存档的那部分（费率 input×2，5m 档是 ×1.25）
      · `speed`   —— `standard` / `fast`；fast 是 2× 溢价，见 `_FAST`
      · `geo`     —— `inference_geo`，`us` 全类目 ×1.1
      · `session` —— 这笔记在哪个会话头上，见 `session_of()`；推不出是 `None`

    `paths` 给定时**只扫这些文件**，`None` 时走 `_transcript_paths()` 的全量扫描面。
    ⚠️ 它与 `session` 键解决的不是同一件事，别以为有了后者就能删前者：
    `session_of()` 只还原得出 **sid**，而 `estimate_sessions_usage()` 要的是
    **`(sid, project_dir)` 复合键** —— 同一个 sid 可以出现在不同项目目录下。
    按文件圈定时「这个文件属于哪个 (sid, proj)」是调用方本来就知道的，不用反推。

    **不去重、不定价、不管周界之外的任何过滤** —— 那些是调用方的事。
    抽出来是因为 `estimate_week_usage()` 只吐 4 个聚合数，而 `calibrate_cost_k.py`
    要的是「任意历史窗口 × 任意周界 × 任意时刻的累计曲线」，拿不到逐笔就只能另写一份
    扫描逻辑 —— 那正是本仓复发过 6 次的「平铺 glob」类事故的温床。

    ⚠️【`stats` 是出参，不是可选装饰】`stats["files"]` 计的是「mtime 粗筛**之后**、
    open **之前**」的文件数，即「窗口内动过的文件」——**含零 usage 记录的**
    （`journal.jsonl` 就是这么被数进 4 的）和读到一半抛异常的。这个语义有三个消费者
    （`_selftest_sidecar_glob` 的 `files_scanned == 4`，以及 `test_no_bill_verdict.py`
    与 `session_board.py` 两份假件的形状），换成 `len(_transcript_paths())`
    （把 mtime 筛掉的也数进去）或「有 usage 的文件数」都会静默改掉它。

    ⚠️【异常粒度是既有语义，要保住】外层 try 包住整个 open + 逐行循环，所以**一条坏数据
    会丢掉该文件后面全部记录**，而 `stats["files"]` 已经加过 1。内层 try 只吃
    `json.loads`，坏 JSON 单行跳过、后续照算。奇怪，但改了会静默改变金额。

    ⚠️【与拆分前的唯一行为偏差，已知且不可达】`int()` 转换从「累加时」提前到了「yield 时」。
    于是一条 `input_tokens: "abc"` 的畸形记录，即便**本会被调用方的 windows 过滤或去重
    丢掉**，现在也会触发外层 try、丢掉该文件后续记录。真实语料里 token 字段从来不是
    非数字，所以这条不可达；写在这里是因为它是本次拆分**唯一**没能做到逐字等价的地方。

    ⚠️【`paths` 只给「按会话算钱」与 `statusline_probe` 用，`None` 时行为逐字不变】
    传了就**替换整个扫描面**，`include_trash` 随之失效（那个开关本来就只是
    `_transcript_paths()` 的入参）。

    **调用方必须从 `_transcript_paths()` 拿路径再筛，不许自己拼 glob。** 那条边车 glob
    是「平铺一层漏掉 Workflow agent」事故的重灾区（本仓修过 6 次，见 `_transcript_paths`
    的 docstring），另拼一份就是第 7 次。本参数的存在恰恰是**为了让人不必**绕开扫描面
    SSOT —— 它是那条纪律的配套，不是它的例外。`estimate_sessions_usage()` 那边有一条
    自测盯着这件事（把 `_transcript_paths` 换成桩之后，结果必须只含桩里的数据）。
    唯一的例外是 `statusline_probe._our_cost()`：它传的是 Claude Code 在 statusLine
    payload 里给的**单个** transcript 路径，不拼 glob，也就碰不到边车那条坑。

    **不去重**：同一个请求的多条记录原样吐出，合并交给 `merge_requests()`。
    """
    for path in (_transcript_paths(include_trash) if paths is None else paths):
        sid = session_of(path)
        try:
            if os.stat(path).st_mtime < since_ts:   # 窗口外没动过的文件整个跳过（大头在这）
                continue
        except Exception:
            continue
        if stats is not None:
            stats["files"] = stats.get("files", 0) + 1
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if '"usage"' not in line:
                        continue
                    try:
                        d = json.loads(line)
                    except Exception:
                        continue
                    _ts = _parse_ts(d.get("timestamp", ""))
                    if _ts < since_ts:
                        continue
                    msg = d.get("message")
                    if not isinstance(msg, dict):
                        continue
                    u = msg.get("usage")
                    if not isinstance(u, dict):
                        continue
                    cc = u.get("cache_creation")
                    yield {
                        "ts": _ts,
                        "request_id": d.get("requestId") or msg.get("id"),
                        "model": msg.get("model") or "",
                        "i": int(u.get("input_tokens") or 0),
                        "o": int(u.get("output_tokens") or 0),
                        "cw": int(u.get("cache_creation_input_tokens") or 0),
                        "cr": int(u.get("cache_read_input_tokens") or 0),
                        # 1h 缓存档。本机实测恒为 0，但它和 5m 档差 1.6 倍（input×2 vs ×1.25），
                        # 而且两个数来自 usage 里**不同的键** —— 漏读的形态是静默低估。
                        "cw1h": int((cc or {}).get("ephemeral_1h_input_tokens") or 0)
                                if isinstance(cc, dict) else 0,
                        "speed": u.get("speed") or "",
                        "geo": u.get("inference_geo") or "",
                        "session": sid,
                    }
        except Exception:
            continue


_MERGE_MAX = ("i", "o", "cw", "cr", "cw1h")


def merge_requests(records) -> list:
    """同一个 requestId 的多条记录合成一条。**全仓按请求去重的唯一入口。**

    一次 API 请求在 transcript 里会落好几条 assistant 记录（每个 content block 一条）。
    主 transcript 里这几条的 usage 一模一样；**子 agent 边车不是**：它的 `output_tokens`
    是流式累计值，第一条（thinking 块）只有个位数，最后一条才是全量。原先四处各写一份
    「留先见到的那条」，子 agent 的输出因此几乎全丢 —— 2026-10-02 对官方 Account & Usage
    逐类核出：同一个会话 output 官方 1.40M、本模块 0.86M。本机 8 周全量：边车 14,758 个
    多记录请求里 14,562 个第一条不是最大值，主 transcript 37,327 个里一个都没有。

    合并规则（输入顺序 = `iter_usage_records()` 的吐出顺序，见 `_transcript_paths` 契约②）：
      · `session` / `model` 及调用方附带的其他键 —— 取**先见到的**那条。跨会话归属
        （嫁接副本）靠的就是它。
      · `i` / `o` / `cw` / `cr` / `cw1h` —— 取各记录的**最大值**。不取「最后一条」：
        主 transcript 里有请求后面跟着一条全零的重复记录（本机 9 个），取最后一条会把它
        清零；最大值也与 glob 顺序、嫁接副本谁先谁后无关。
      · `speed` / `geo` —— 取**第一个非空值**。边车第一条记录没有 `speed`，后面才是
        `standard`；fast 模式（2× 溢价）下按先见到的取会少算一半。
      · `ts` —— 取**最小值**（calibrate 画累计曲线要最早那笔）。
      · 没有 requestId 的记录原样保留（从来就不去重）。

    输出顺序：每个请求排在它**第一次出现**的位置，无 requestId 的留在原位。下游
    `by_model` 逐笔 `round`、`by_session` 浮点累加都依赖顺序。

    **不过滤**：`windows` 与 `<synthetic>` 都留给调用方。windows 必须在合并**之前**筛
    （见 `estimate_week_usage`）；calibrate 今天不跳 `<synthetic>`，放进这里会顺带改它。
    返回 list：调用方在拿到结果之后才读 `stats["files"]`，此时生成器已耗尽、数是全的。
    """
    out: list = []
    idx: dict = {}
    for rec in records:
        rid = rec.get("request_id")
        if not rid:
            out.append(rec)
            continue
        n = idx.get(rid)
        if n is None:
            idx[rid] = len(out)
            out.append(dict(rec))
            continue
        m = out[n]
        for f in _MERGE_MAX:
            if rec[f] > m[f]:
                m[f] = rec[f]
        for f in ("speed", "geo"):
            if not m.get(f) and rec.get(f):
                m[f] = rec[f]
        if rec["ts"] < m["ts"]:
            m["ts"] = rec["ts"]
    return out


def pool_of(rec, rids, rows, ledger, starts) -> str:
    """一笔记录归到哪个池：出口池ID；`""` 是账号池；`"?"` 是未归属（归池顺序见 `estimate_week_usage`）。
    台账里该会话在这笔之前已有行、而 `pool_at` 给None，是显式账号池行（宿主仓库 ：模型路由严格先后，账号池未满时只用账号池；会话落到
    账号池时登记），记账号池，不落入 `?`：否则relay启用后它们会在计费视图里被当成未登记会话另行注明。
    `estimate_week_usage` 与 `day_pools` 共用这一处，别在别处再写一份分池规则。"""
    pool = rids.get(rec.get("request_id")) if rids else None
    if not pool:
        entries = rows.get(rec["session"]) if rows and rec["session"] else None
        pool = ledger["pool_at"](entries, rec["ts"]) if entries else None
        if not pool and entries and entries[0][0] <= rec["ts"]:
            return ""
    if pool:
        return pool
    if any(rec["ts"] >= at and (ss is None or rec["session"] in ss) for at, _, ss in starts):
        return "?"
    return ""


def estimate_week_usage(windows: "list | None" = None, *, week_start: "float | None" = None) -> dict | None:
    """扫本周动过的 transcript，按四类 token 估算本周花费。取不到任何数据 → None。

    分 input / output / cache_write / cache_read 【四类】算，不是拿总 token 乘一个单价：
    本机 94% 的 input 是 cache read（单价只有 input 的 1/10），不分类的估算器错 5–10 倍。

    按 requestId 合并：一次 API 请求会落多条 assistant 消息，不合并会把同一次调用算好几遍；
    合并取各字段最大值而不是先见到的那条，规则与理由见 `merge_requests()`。

    `week_start`仅供登记表按固定周期重算；原调用仍用week_window，不改变会话花费列的周界。

    `windows` = 当前**计费池**占用的时间区间（见 `_pool_windows`）。`None` = 不过滤，
    行为与没有本功能时逐字一致（未知池 / 无台账 / 去抖压住了切换都走这一支）。

    ⚠️⚠️ 【`windows` 非空时，扫不到东西要回**全零结果**，不是 `None`】
    这是本功能最容易造成事故的一行。`None` 会让 `usage_snapshot()` 的
    `if not est: return None` 生效 → 纯 Ona 容器上**预算条整条不画**。而
    「刚追加 `since=now`、新池还没落下第一条计费记录」是**每一次真实换池的必经状态**，
    不是罕见输入：开新容器打开面板还没干活 → 条没了；开完面板去吃饭 → 一小时都没有。
    本仓专门写过回归去堵这个失败态（`test_no_bill_verdict.py::
    test_判定立着且连估算都拿不出来时也不许整条消失`，以及 workflow 注释里的 N-1）。
    全零是**语义正确**的答案：这个池本周到目前为止就是烧了 $0。
    闸用 `windows is not None` 而不是「有没有池」：`pool_id()` 为 `""` 时 windows 是 None，
    装了 外部账单插件 的机器行为一个字节都不变，也不去动 `usage_snapshot` 里
    `probe and (tokens > 0 or _no_bill_verdict())` 那个判据。

    ⚠️ 文件级 `mtime < wk` 的粗筛**没有**跟着收紧成 `max(wk, 最早区间起点)`。收益只是少
    stat 几个文件，代价是把内容判据换成元数据判据（`cp` 不带 `-p`、`tar` 不带 `-p`、
    `touch`、时钟回拨，任何一个让 `mtime < max(ts)` 就静默漏算）——而本功能服务的场景
    恰好就是「搬文件」。正确性全部落在记录级的 `_in_windows()` 上。

    出口池：宿主仓库 `tools/model_route.py` 的会话计费池台账登记过的会话，从登记时刻起的记录
    计到它的出口池（`route_pools`：`{pool_id: {cost_usd, since}}`，同一K、不受 `windows` 过滤），不进
    上面那些账号池的数（含 `tokens`）；逐会话列 `by_session` 不分池。台账读不了时 `route_pools` 为None、
    `route_why` 写原因，全部照旧算进账号池（多报方向，不记0）；找不到解析器时这两个键都不出。
    """
    wk = week_window()[0] if week_start is None else week_start
    ledger = _route_ledger()
    rows = (ledger or {}).get("rows") or {}
    routed: dict = {}             # 出口池 → 原始记录（分池在合并之前，理由同下面的 windows）
    # 每 (模型, speed, geo) 累计：[i, o, cw, cr, cw1h, usd, cw1h_usd]。`usd` 是完整目录价，
    # `cw1h_usd` 是其中 1 小时档缓存写入里网关不计的那部分目录价（乘 K 前扣掉；`GATEWAY_CW1H_RATE=1` 时恒为 0）。
    per_model: dict = {}
    by_session: dict = {}         # 逐会话目录价，供看板的 per-session 花费列
    _stats: dict = {"files": 0}
    # 扫描面与逐笔解析都在 `iter_usage_records()` 里（**扫描面的 SSOT 是
    # `_transcript_paths()`，别在这儿再拼一份 glob**）。`include_trash` 用默认的 False：
    # 归档会话不在看板的扫描面上，估算器也就不该算它。
    #
    # ⚠️【`windows` 过滤必须排在合并之前，别图顺手对调】窗外的记录**从不进
    # `merge_requests()`**。写成「先合并再过滤」——一个非常自然的重构——同一 requestId
    # 若窗外那份先被 glob 到，合并后的那条就带着窗外的 ts（取最小值）被整条筛掉，窗内那笔
    # **静默少算**，而且只在换池那几天才显形。
    # 归池顺序：①relay逐笔日志对上 requestId → 那条路由的出口池；②会话计费池台账；
    # ③某条路由起点之后、它管的会话（容器级是全部）前两条都没对上 → 未归属：判不了走没走出口，**仍留在主数里**
    # （派线读的数只多报），另记一份，计费视图里仍留在账号池、注明为未登记；④其余照旧是账号池那一支。
    # 同一 requestId 第一次归到哪就记下（`seen`），嫁接副本与重复记录照它走：副本的会话不同，台账与会话级路由
    # 按会话判会把同一笔分到两处，`merge_requests` 再按 id 去重时就一份进池一份进账号。
    relay = _relay_index()
    rids = (relay or {}).get("ids") or {}
    starts = (relay or {}).get("starts") or []
    pool_starts = _registry_pool_starts()
    unattributed: list = []
    session_pool: dict = {}       # 会话 → (最后一笔的时刻, account/route:*/?)
    def _note(rec, pool):
        s = rec["session"]
        if s and (s not in session_pool or rec["ts"] >= session_pool[s][0]):
            session_pool[s] = (rec["ts"], pool or "account")
    seen: dict = {}
    def _bucket(rec):
        return pool_of(rec, rids, rows, ledger, starts)
    def _account(recs):
        for rec in recs:
            if rec["model"] == "<synthetic>":
                continue
            rid = rec.get("request_id")
            if rid and rid in seen:
                pool = seen[rid]
            else:
                pool = _bucket(rec)
                if rid:
                    seen[rid] = pool
            if pool and pool != "?":
                routed.setdefault(pool, []).append(rec)
                _note(rec, pool)
            # 窗外那笔记在别的池头上（换池之前烧的）
            elif windows is None or _in_windows(rec["ts"], windows):
                if pool == "?":
                    unattributed.append(rec)
                _note(rec, pool)
                yield rec
    in_pool = _account(iter_usage_records(wk, stats=_stats))
    for rec in merge_requests(in_pool):
        # 【`<synthetic>` 不计价】它是标题生成那条本地合成记录，`session_state.py` 的
        # token 记账早就显式跳过它（`msg.get("model") != "<synthetic>"`）。这里原先不跳，
        # 于是同一行的 `cost` 含它的钱、`total` 不含它的 token —— 一行两个口径。
        # 统一成跳。实测本机 30 天窗口它是 0 tokens / $0.00，所以这一改**不动任何金额**。
        if rec["model"] == "<synthetic>":
            continue
        # 桶 key 带上 speed/geo：单价从此不只取决于模型名，按模型聚合已经不足以定价，
        # 而下面那张 `by_model` 是重构对拍闸的唯一数据源 —— 合桶会让它对修正项的 bug 变瞎。
        acc = per_model.setdefault((rec["model"], rec["speed"], rec["geo"]),
                                   [0, 0, 0, 0, 0, 0.0, 0.0])
        acc[0] += rec["i"]
        acc[1] += rec["o"]
        acc[2] += rec["cw"]
        acc[3] += rec["cr"]
        acc[4] += rec["cw1h"]
        usd = price_of(rec)
        acc[5] += usd
        acc[6] += usd - price_of(rec, gateway=True)
        if rec["session"]:
            by_session[rec["session"]] = by_session.get(rec["session"], 0.0) + usd
    files = _stats["files"]
    k = cost_k()
    route = {}

    def _gw(recs, sessions=True, since=None):
        merged = merge_requests(recs)
        # 会话列始终累计整周；池窗口在池内请求合并之前过滤，保留既有去重口径。
        if sessions:
            for rec in merged:
                if rec["model"] != "<synthetic>" and rec["session"]:
                    by_session[rec["session"]] = by_session.get(rec["session"], 0.0) + price_of(rec)
        billed = merged if since is None else merge_requests(r for r in recs if r["ts"] >= since)
        return round(sum(price_of(r, gateway=True) for r in billed if r["model"] != "<synthetic>") * k, 2)
    if ledger is not None or relay is not None:
        ledger = ledger or {"rows": {}}
        route = {"route_pools": None, "route_why": ledger["why"]} if "why" in ledger else {"route_pools": {}}
        if ledger.get("bad"):
            route["route_why"] = f"会话计费池台账有{ledger['bad']}行读不懂，涉及的会话按账号池算（出口池可能少算）"
        if relay is not None and relay["why"]:
            route["route_why"] = "；".join(w for w in (route.get("route_why"), *relay["why"]) if w)
        if relay is None and (off := _relay_off_why()):
            route["route_why"] = "；".join(w for w in (route.get("route_why"), off) if w)
        if route["route_pools"] is None and rids:   # 台账读不了，relay日志对上的照样分得出
            route["route_pools"] = {}
        for pool, recs in routed.items():
            firsts = [t for entries in rows.values() for t, p in entries if p == pool]
            firsts += [at for at, p, _ in starts if p == pool] or [min(r["ts"] for r in recs)]
            if route["route_pools"] is not None:
                route["route_pools"][pool] = {"cost_usd": _gw(recs, since=pool_starts.get(pool)),
                                               "since": round(max(wk, pool_starts.get(pool, wk), min(firsts)))}
    if relay is not None:
        # 这些钱已在主数里（上面 `_account` 照样yield），这里只量出来给计费视图扣；会话花费不再加一遍
        route["unattributed"] = {"cost_usd": _gw(unattributed, sessions=False) if unattributed else 0.0,
                                 "why": ("relay启用后这些请求没在relay日志里对上，判不了是否走了出口"
                                         if unattributed else "")}
    if ledger is not None or relay is not None:   # 没有任何分池时不出这个键，输出与没有这功能时一样
        route["session_pool"] = {s: p for s, (_, p) in session_pool.items()}
    if not per_model:
        # 见 docstring 里那段 ⚠️⚠️：有池却扫不到记录 = 这个池本周烧了 $0，是个**合法答案**；
        # 回 None 会让预算条整条消失，那严格更差。没有池（windows is None）时维持原行为。
        # 本周只有出口池的花费时也给全零的账号池，免得出口池的数跟着丢。
        if windows is None and not routed:
            return None
        return {"cost_usd": 0.0, "list_usd": 0.0, "cw1h_usd": 0.0, "tokens": 0,
                "by_kind": {"input": 0, "output": 0, "cache_write": 0, "cache_read": 0},
                "models": 0, "files_scanned": files,
                "by_session": {s: round(v, 6) for s, v in by_session.items()}, "by_model": {},
                "cost_by_model": {}, **route}
    list_usd = 0.0
    cw1h_usd = 0.0
    tot = [0, 0, 0, 0]
    by_model: dict = {}
    price_rows: dict = {}         # 价目行 → [i, o, cw, cr, cw1h, 网关口径目录价]，给 cost_by_model
    for (model, speed, geo), (i, o, cw, cr, cw1h, usd, usd1h) in per_model.items():
        list_usd += usd
        cw1h_usd += usd1h
        for n, v in enumerate((i, o, cw, cr)):
            tot[n] += v
        # 对拍与排查用。key 把 speed/geo 摊平进字符串，好让它能直接进 JSON、直接 diff。
        label = model + (f" speed={speed}" if speed and speed != "standard" else "") \
                      + (f" geo={geo}" if geo else "")
        b = by_model.setdefault(label, {"i": 0, "o": 0, "cw": 0, "cr": 0,
                                        "cw1h": 0, "usd": 0.0})
        for key, v in (("i", i), ("o", o), ("cw", cw), ("cr", cr), ("cw1h", cw1h)):
            b[key] += v
        b["usd"] = round(b["usd"] + usd, 6)
        r = price_rows.setdefault(model_row(model), [0, 0, 0, 0, 0, 0.0])
        for n, v in enumerate((i, o, cw, cr, cw1h, usd - usd1h)):
            r[n] += v
    cost_usd = round((list_usd - cw1h_usd) * k, 2)
    return {
        # 乘 K 的是网关口径（`price_of(gateway=True)`），K 只在这个口径下标定过。
        "cost_usd": cost_usd,
        "list_usd": round(list_usd, 2),      # 未打折的完整目录价，供排查
        "cw1h_usd": round(cw1h_usd, 2),      # 其中网关不计、被扣掉的 1 小时缓存写入目录价
        "tokens": sum(tot),
        "by_kind": {"input": tot[0], "output": tot[1], "cache_write": tot[2], "cache_read": tot[3]},
        "models": len(per_model),
        "files_scanned": files,
        # 逐会话目录价。看板的 per-session 花费列读它；`None` 归属（.trash 等）已被丢掉，
        # 所以 `sum(by_session.values()) <= list_usd`，两者不保证相等，别拿它当校验式。
        "by_session": {s: round(v, 6) for s, v in by_session.items()},
        # 逐模型分桶。**不是装饰**：价格表改动的对拍闸、`--verify` 的"认不出的模型名"
        # 都只能从它取。零额外 I/O —— `per_model` 本来就在手上。
        "by_model": by_model,
        # 按模型拆的预算读数（0.63.2起，悬停里那张表）：见 `_cost_by_model`。
        "cost_by_model": _cost_by_model(price_rows, k, cost_usd),
        **route,
    }


def _apportion(parts: list, total: float, digits: int) -> list:
    """把 `parts` 各自取到 `digits` 位小数，且加起来正好等于已取整的 `total`（最大余数法）。

    逐项 `round` 再相加会差一两分钱（三项各 $0.005 → 各 $0.01，和 $0.03，总数是 $0.02），
    悬停里「各模型加起来等于本机读数」就成了假话。`total` 必须是 `parts` 之和取整后的数，
    这时补齐的分数落在 0 到项数之间；别的数也不抛，补不齐的照最大余数尽量补。"""
    q = 10 ** digits
    scaled = [p * q for p in parts]
    out = [math.floor(s) for s in scaled]
    rest = round(total * q) - sum(out)
    order = sorted(range(len(parts)), key=lambda n: scaled[n] - out[n], reverse=True)
    for n in order[:max(0, rest)]:
        out[n] += 1
    return [v / q for v in out]


def _cost_by_model(rows: dict, k: float, cost_usd: float) -> dict:
    """按价目行（`model_row`）拆本周读数：`{行: {cost_usd, pct, i, o, cw5m, cw1h, cr}}`，金额从高到低。

    `cost_usd` 与总读数同口径（网关口径目录价 × K），各行加起来正好等于总读数（`_apportion`）；
    `pct` 是整数百分比、加起来是 100。token 五类：输入、输出、5 分钟档与 1 小时档缓存写入、缓存读取，
    `cw5m + cw1h` 就是 `by_kind` 的 `cache_write`。speed、geo 不同的同一模型并进一行（金额已逐笔定价）。"""
    keys = sorted(rows, key=lambda r: rows[r][5], reverse=True)
    raw = [rows[r][5] * k for r in keys]
    usd = _apportion(raw, cost_usd, 2)
    pct = _apportion([100 * v / sum(raw) for v in raw], 100, 0) if sum(raw) > 0 else [0] * len(keys)
    out = {}
    for r, c, p in zip(keys, usd, pct):
        i, o, cw, cr, cw1h, _ = rows[r]
        out[r] = {"cost_usd": c, "pct": int(p), "i": i, "o": o,
                  "cw5m": max(0, cw - cw1h), "cw1h": cw1h, "cr": cr}
    return out


def _session_of_path(path: str) -> "tuple | None":
    """从 transcript 路径反推它属于哪个会话，返回 `(session_id, project_dir)`。

    路径布局就是会话身份，这是「按会话算钱」能成立的全部依据：

        主会话   <PROJECTS_DIR>/<proj>/<sid>.jsonl
        它的边车 <PROJECTS_DIR>/<proj>/<sid>/subagents/**/*.jsonl  → 记在父会话 <sid> 头上

    边车**必须归给父会话**：编排主控派出去的 teammate 烧的是同一份预算，不算就系统性
    低估（本机实测差 29%，见 `_transcript_paths` 的 docstring）。

    认不出来的（`.trash/…`、别的什么东西）返回 `None` —— 调用方只保留点名了的那几个键，
    所以丢掉是正确的，不是兜底。
    """
    from session_state import PROJECTS_DIR
    try:
        rel = os.path.relpath(path, PROJECTS_DIR)
    except Exception:
        return None
    parts = rel.split(os.sep)
    if parts and parts[0] == os.pardir:
        return None                                    # 根本不在 PROJECTS_DIR 底下
    if len(parts) == 2 and parts[1].endswith(".jsonl"):
        return (parts[1][: -len(".jsonl")], parts[0])  # 主会话
    if len(parts) >= 4 and parts[2] == "subagents":
        return (parts[1], parts[0])                    # 边车 → 父会话
    return None


def estimate_sessions_usage(keys: list) -> dict:
    """按 `(session_id, project_dir)` **逐会话**估算全生命周期花费。

    返回 `{"per": {(sid, proj): {...}}, "total": {...}, "meta": {...}}`；
    每个桶都是 `{cost_usd, list_usd, tokens, by_kind}`。点名了但一条计费记录都没有的
    会话，桶是全零 —— **不是缺席**（调用方按键取值，缺席会让它分不清「没花钱」和「没算」）。

    ## 为什么是「正向按会话算」而不是「从周花费里反推」

    `estimate_week_usage()` 本来就是正向的（扫 transcript → 数四类 token → 乘价目表
    → 乘 K），"周"只是个时间过滤器。真正挡路的是**那条管线不告诉你每笔账属于谁**：
    `iter_usage_records()` 吐的字典里没有 sid 也没有 path。

    绕过这一点的办法不是去改造它，而是**利用文件布局本身就带会话身份**（见
    `_session_of_path`）：给定 (sid, proj) 直接圈出它的那几个文件，归因是天然的。
    于是 `_transcript_paths()` **一个字节都不用改**，`iter_usage_records()` 只多一个
    向后兼容的可选参数。（owner 2026-09-11 提出，替换掉了原本「给全局管线加会话维度」
    的方案 —— 那个要动三处，其中两处带着"改了会静默改变金额"的隐性契约。）

    ## ⛔ 三条不许破

    1. **不许自己拼 glob。** 路径一律走 `_transcript_paths()` 再筛。边车那条 glob 是
       「平铺一层漏掉 Workflow agent」事故的重灾区（修过 6 次），另拼一份就是第 7 次。
    2. **不许自己写解析。** 逐行解析走 `iter_usage_records()`，它里面装着 requestId
       去重依赖的字段名、四类 token 的键名、坏 JSON 单行跳过等踩过坑的知识。另写一个
       "小循环"就是 SSOT 双写（本仓为这病栽过两次）。
    3. **不许拿 `total_tokens` 乘单价。** 那个字段**故意不含 cache_read**，而本机 94%
       的 input 是 cache read（单价只有 input 的 1/10）。这么算会系统性少报且不报错。
       定价一律走 `price_of(rec)`（**逐笔**，它内部按四类分开算，并读 speed / geo /
       1h 缓存档三个修正项）。⚠️【2026-09-29 订正】本条原写「按模型四类累计后再定价」
       —— 随 那已经不够了：三个修正项是逐笔属性，聚合后还原不出来。

    ## 口径：全生命周期，不套周窗口、不套计费池

    - `since_ts=0` —— 一件事花的是它从头到尾的钱，不是"本周花的"。
    - **没有 `windows` 这个概念** —— `_pool_windows()` 那套回答的是「当前计费池还剩多少
      额度」，与「这件事总共花了多少」是两个问题。

    ## `total` 与各项之和的关系：**不重复计是构造出来的，逐分逐厘相等不是**

    ⚠️ **上一版这里写的是「`total` 恰好等于各项之和」，那句话是错的**（独立对抗复核
    实测证伪）。准确的说法分两半：

    - ✅ **不重复计、不漏计，是构造出来的**：所有点名会话的记录**一起**进
      `merge_requests()`，每个 `request_id` 只剩一条、归属给"第一个见到它的会话"，
      所以同一笔账不会被两个会话各算一遍；金额取该请求各记录的最大值（嫁接副本里
      先见到的那份若是截断的，也不会少算）。
    - ❌ **但 per-session 与 total 是两次独立取整**，`round(a)+round(b) ≠ round(a+b)`。
      实测反例：300 个会话各花 $0.004 → 每个都舍进 `$0.00`，**各项之和 = $0.00，
      而 total = $1.20**。

    **⇒ 以 `total` 为准。** 它是「全部记录一次性定价再取整」的结果，是那个真数；
    各项是每个会话各自取整后的**分布**。差额上界 `$0.005 × 会话数`。

    为什么不反过来（让 total = 各项之和）：那样 300 个小会话的事项就会报成 **$0.00**，
    而真实花了 $1.20 —— **少报一整笔钱远比"界面上差几分"严重**。消费方要让数字对得上，
    该在展示层处理（比如把余数并进最大的那一项），而不是让后端交出一个错的总数。

    遍历顺序是 `(project_dir, session_id)` **字典序，不是调用方给的顺序**。

    为什么不能按调用方顺序：`graft_session()` 是 copy 不是 move，同一个会话在两个
    project 目录下各留一份**内容重叠**的副本，于是同一个 requestId 真的会出现在两个
    复合键里。按调用方顺序扫，**换个传参顺序、同一件事的 per-session 金额分布就完全
    对调**（total 不变）。字典序让同样的输入集合永远给出同样的拆分。

    反过来「让各会话独立算再相加」会重复计，那种设计就得在文档里写"警告：别求和"——
    不如从构造上消灭。
    """
    keyset = {(s, p) for s, p in keys}
    # 扫描面 SSOT：调它拿全量列表再按键筛。**这一行就是"不另起 glob"那条纪律的落点。**
    buckets: dict = {k: [] for k in keyset}
    for path in _transcript_paths():
        who = _session_of_path(path)
        if who in buckets:
            buckets[who].append(path)

    order = sorted(keyset, key=lambda k: (k[1], k[0]))   # ⚠️ 字典序，见 docstring
    # 每条记录挂上它所在的会话键再**整体**合并：`merge_requests()` 的归属取先见到的那条，
    # 按字典序喂进去，同一个 requestId 就归给字典序靠前的会话（与原先跨会话共享去重表等价）。
    tagged = (dict(rec, _key=key) for key in order
              for rec in iter_usage_records(0, paths=buckets[key]))
    by_key: dict = {key: {} for key in order}   # 会话键 -> {(模型,speed,geo): [i,o,cw,cr,cw1h,usd,cw1h_usd]}
    grand: dict = {}
    for rec in merge_requests(tagged):
        # 【`<synthetic>` 不计价】与 `estimate_week_usage()` 对齐 —— 它是标题生成
        # 那条本地合成记录，全仓三条计价/记账路径（周口径、`statusline_probe` 的
        # 对拍、`session_state` 的 token 记账）都跳它，这条是第四条。
        # ⚠️ **位置必须在合并之后**：进 `merge_requests()` 的记录要与周口径一致，
        # 否则跨会话合并的归属会在两条路上分叉。
        if rec["model"] == "<synthetic>":
            continue
        # 【2026-09-29 改，随 main 的 】**计价改走 `price_of(rec)`，逐笔。**
        # 单价从此还取决于 `speed` / `geo` / 缓存档位，而那三个是**逐笔**属性 ——
        # 按模型聚合之后就还原不出来了，原先那个「按模型名查一次表」的算法因此失效
        # 。分桶键跟着扩成 `(模型, speed, geo)`。
        mkey = (rec["model"], rec.get("speed") or "", rec.get("geo") or "")
        acc = by_key[rec["_key"]].setdefault(mkey, [0, 0, 0, 0, 0, 0.0, 0.0])
        gacc = grand.setdefault(mkey, [0, 0, 0, 0, 0, 0.0, 0.0])
        usd = price_of(rec)
        usd1h = usd - price_of(rec, gateway=True)
        for n, f in enumerate(("i", "o", "cw", "cr", "cw1h")):
            acc[n] += rec[f]
            gacc[n] += rec[f]
        acc[5] += usd
        gacc[5] += usd
        acc[6] += usd1h
        gacc[6] += usd1h
    # `per` 按字典序建全部键（点名但一条记录都没有的会话出全零桶），插入顺序与重构前一致。
    per = {key: _price_buckets(by_key[key]) for key in order}
    return {"per": per, "total": _price_buckets(grand), "meta": cost_meta()}



def _price_buckets(per_model: dict) -> dict:
    """把「每 `(模型, speed, geo)` 桶的四类 token + 已定价金额」折成一个结果桶。

    ⚠️【2026-09-29 改，随 main 的 】**这里不再自己算单价。** 计价的唯一入口
    是 `price_of(rec)`，它逐笔读 `speed` / `inference_geo` / 1h 缓存档三个修正项
    —— 那些是**逐笔**属性，按模型聚合之后就还原不出来了。本函数只剩三件事：
    token 加总、乘 K、取整。

    原先这里是自己按模型名查一次价目表算的，那个查表函数已随 从全仓删除。
    ⭐ 它是个**「零冲突但运行时炸」**的形状：merge 时两边没碰同一行，git 一声不吭，
    不去看就是 `NameError`。

    `tokens` 只加四类、**不加 `cw1h`** —— 后者是 `cw` 的子集，加了就是重复计。

    `cost_usd` 与 `estimate_week_usage()` 同口径：网关口径（`price_of(gateway=True)`）再乘 K，
    K 只在这个口径下标定过；`list_usd` 仍是完整目录价。
    """
    k = cost_k()
    list_usd = 0.0
    cw1h_usd = 0.0
    tot = [0, 0, 0, 0]
    for (i, o, cw, cr, cw1h, usd, usd1h) in per_model.values():
        list_usd += usd
        cw1h_usd += usd1h
        for n, v in enumerate((i, o, cw, cr)):
            tot[n] += v
    return {
        "cost_usd": round((list_usd - cw1h_usd) * k, 2),
        "list_usd": round(list_usd, 2),                # 未打折的完整目录价，供排查
        "cw1h_usd": round(cw1h_usd, 2),                # 其中网关不计、被扣掉的 1 小时缓存写入目录价
        "tokens": sum(tot),
        "by_kind": {"input": tot[0], "output": tot[1],
                    "cache_write": tot[2], "cache_read": tot[3]},
    }

def cost_meta() -> dict:
    """跟着金额一起吐出去的口径元数据。**四项一个都不能省。**

    K 和价目表都是**写死的参数，必然会过期**。不跟数据一起回，下游就没人能发现
    "这个数是用三个月前的价目表算的"。`estimate: true` 那条尤其重要 —— 它是估算，
    不是账单，消费方在界面上有义务说清楚。
    """
    return {
        "estimate": True,
        "cost_k": cost_k(),
        "cost_k_measured": cost_k_measured(),
        "price_table_updated": PRICE_TABLE_UPDATED,
        "note": "估算值，不是账单",
    }



def _pool_diagnostics() -> dict:
    """Sample the optional diagnostic separately from cost scope and cache lifetime."""
    from remote_source import pool_provenance
    observed_at = time.time()
    try:
        prov = _billing()
        if prov is None:
            return pool_provenance(None, reason="billing_provider_unavailable", observed_at=observed_at)
        return pool_provenance(prov.diagnostics(), reason="diagnostic_failed", observed_at=observed_at)
    except Exception:
        return pool_provenance(None, reason="diagnostic_failed", observed_at=observed_at)


def usage_snapshot(force: bool = False) -> dict | None:
    """账单快照（周预算占比 + 今日花费），120s 文件缓存。账单来源由插件给（`adapter.billing()`），
    没有账单来源时按本机transcript估算：K 取 1.0、不设预算（除非设了 `CUTLET_BUDGET_USD`）。

    返回 {budget_usd, budget_source, week_cost_usd, week_pct, week_requests, today_usd} 或 None（取不到）。
    budget_source为override（显式设置）、billing（账单）或fallback（上限未知）；fallback不提供预算或占比。
    force=True 跳过缓存强刷。

    【账单来源的接口】插件模块的 `BILLING` 对象（格式说明的SSOT是 `docs/CONTRACT.md`「插件」一节）：
      `available()`：工具在不在；`fetch(period)`：`period` 为 `weekly` / `daily`，返回归一后的
      `{budget_cents, cost_cents, requests, tokens, by_tool: {名字: {cost_cents}}}`，取不到返回 None；
      `est_windows()`：估算时只算哪些时间段（`[(起, 止或None), ...]`，None 不过滤）；
      `est_pools()`（可选）：`{池: 它的区间列表}`，`week_by_pool` 按池拆本机本周花费用，None 只报当前池；
      `unbilled(tokens)`：账单回来了、本周期却没有花费时调，本地本周 token 数为 `tokens`，返回 True 就改按估算显示；
      `billed()`：账单里有花费时调；`known_unbilled()`：有没有「这台机器不由它结算」的长期判定；
      `scope()`：追加进口径参数（进估算缓存的哈希）；`default_cost_k`、`cost_k_measured`、`default_budget_usd`；
      `est_text`：`{成因: {zh, en}}`，估算时随快照放进 `est_text`。
    下面注释里的 外部账单插件 是宿主仓库的账单来源（插件 `宿主账单插件`），机制的来龙去脉照旧写在这里。

    【两级缓存，分文件放】
      ~/.cache/session-board/usage.json 实报快照，与口径参数无关
      ~/.cache/session-board/usage-est-<hash>.json 估算快照，一个口径一个文件
    分开的三个理由：
      ① 口径参数（K / 预算基数 / 周界时区）只影响估算，实报是 外部账单插件 算好的，混在
         一个文件里 = 一次 `PATH=/usr/bin:/bin sb` 的估算实验能把实报快照冲掉，随后
         120s 内的正常调用读回估算，预算条在「实报 ↔ 估算」之间抖；
      ② 面板每 5 秒刷新且宿主里没有 CUTLET_* 环境变量，跟命令行侧抢同一个文件，谁后
         写谁赢，命令行的口径实验不可复现；
      ③ 只在文件【内容】里比对口径的话，两边口径不同就双双恒不命中，等于把缓存废掉，
         而估算要全量扫 transcript——那是每 5 秒扫一遍全盘。哈希进文件名才两边都有缓存。
    """
    snap = _usage_snapshot(force=force)
    return {**snap, "pool_provenance": _pool_diagnostics()} if snap is not None else None


def _route_fields(est: dict) -> dict:
    """将逐笔归池结果投影为usage快照字段；账号池提示仅用于计费视图。"""
    out = {}
    if "route_pools" in est:
        out["est_route_pools"] = est["route_pools"]
    if est.get("route_why"):
        out["est_route_why"] = est["route_why"]
    # 宿主仓库 a：relay分账生效时才有未归属（`{cost_usd, why}`）；会话 → 最后一笔所归的池（account是账号池那一支）
    if "unattributed" in est:
        out["est_unattributed"] = est["unattributed"]
    if est.get("session_pool"):
        out["est_session_pool"] = est["session_pool"]
    hint = _account_pool_hint() if model_route() is not None else None   # 找得到解析器且台账非空
    if hint:
        out["est_account_pool"] = hint
    return out


def _account_pool_hint() -> "str | None":
    """认不出当前池时，账号那一支的池名；否则None。"""
    plug = _billing()
    if plug is None or _billing_scope().get("pool"):
        return None
    f = getattr(plug, "account_pool_hint", None)
    try:
        return f() if f else None
    except Exception:  # noqa: BLE001 —— 读不了台账：账号那一支在计费视图里进未归属
        return None


def _usage_snapshot(force: bool = False) -> dict | None:
    """Compute/cache billing data without diagnostic metadata."""
    # ⚠️ 【池探测必须排在最前面，在 _cost_scope() 之前】本函数在估算缓存命中（<120s）时
    # **直接 return**，下面的 estimate_week_usage() 根本走不到。探测写在那里的话，
    # A→B→A 且 hash(A) 那份缓存还新鲜时，「切回 A」这次切换不会被记录 —— 而 A→B→A
    # 正是 _pool_windows() 的区间列表要服务的场景。详见 _pool_note() 的 docstring。
    # （宿主仓库的账单插件在 `est_windows()` 里做池探测与台账。）
    prov = _billing()
    _windows = _billing_call(prov, "est_windows")
    scope = _cost_scope()
    est_path = _est_cache_path(scope)
    if not force:
        # 先看实报快照：它跟口径无关，且实报优先于估算。
        try:
            _mt = os.stat(_USAGE_CACHE).st_mtime
            if time.time() - _mt < _USAGE_TTL and _bill_cache_current(_mt):
                with open(_USAGE_CACHE, encoding="utf-8") as fh:
                    cached = json.load(fh)
                if cached and not cached.get("estimated"):
                    return {**cached, "budget_source": "billing" if cached.get("budget_usd") is not None else "fallback"}
        except Exception:
            pass  # 无缓存 / 过期 / 坏文件 → 往下走
        # 再看本口径自己的估算快照。文件名已含口径哈希，命中即口径相同，不必再比字段。
        #
        # ⚠️ 但不能无条件认它：有 外部账单插件 的机器上跑一次 `PATH=/usr/bin:/bin sb` 对照
        # 实验会留下估算快照，认了的话随后 120s 内的正常调用就读回那份估算，预算条又在
        # 「实报 ↔ 估算」之间抖。
        # ⚠️ 也不能简单地"有 外部账单插件 就不认"：外部账单插件 【在但取数失败】的机器（版本
        # 升级后参数对不上就是这样）永远拿不到实报，那样每次刷新都要全盘重扫 transcript
        # （本机实测 0.62s × 每 5 秒一次），缓存等于白建。
        # → 按【上次为什么估算】区分：外部账单插件 取数失败留下的快照可以继续用；
        # PATH 里临时摘掉 外部账单插件 造出来的快照，在 外部账单插件 还在的机器上不认。
        try:
            if time.time() - os.stat(est_path).st_mtime < _USAGE_TTL:
                with open(est_path, encoding="utf-8") as fh:
                    cached = json.load(fh)
                # ⚠️ 成因未登记的缓存**一律不认**，当缓存未命中重算。
                # 「没有 外部账单插件」那一支原先对 `est_reason` 零校验、直接 return，于是一份
                # 由**另一个版本**写下的快照（含已删/改名的成因）会在 120s 内被原样返回，
                # tooltip 静默退回「本机没有 外部账单插件」（五次对抗复核 R5-7）。
                # 版本错位就是这个 feature 的常态——它三轮里改过三次成因口径。
                # 顺带：这也是唯一一处 `force=False` 才会走到的路径，而 42 条用例
                # **全部**用 `force=True`，所以那道 fixture 层的成因闸够不着这里。
                if cached and cached.get("estimated") \
                        and cached.get("est_reason") in _EST_REASONS and (
                        not _billing_ready(prov)
                        or cached.get("est_reason") in _EST_REASONS_PROVIDER_PRESENT):
                    return cached
        except Exception:
            pass

    week = _billing_call(prov, "fetch", "weekly") if _billing_ready(prov) else None
    # 下面 no-bill 分支会把 `week` 清成 None 交给估算层，但**账单报的预算基数要留住** ——
    # 估算层原先无条件用 `budget_usd_default()`，导致预算条翻成估算时分母被悄悄换掉（R4-1）。
    week_budget_cents = week.get("budget_cents") if week else None

    # ——【账单里查无此线】：外部账单插件 正常返回、budget 也在，但 current 段整个缺失 ——
    #
    # 两种成因，JSON 长得一模一样，都是 `{"ai_gateway":{"budget":2000}}`：
    # ① 这条线的用量【不由 外部账单插件 网关结算】，或**服务端换代后我们解不出 current**
    #      （`_parse_usage_json` 只要 budget 与 cost 不同时为 None 就接受候选，已兼容三代
    #      schema、实撞过两次换代）；
    # ② 周期刚 reset、本周期【确实】零用量——本机 外部账单插件 用户周一早上就是这样。
    #
    # ⚠️ **①「Ona 容器」这个例子是错的，别再照抄**：Ona 容器**根本不装 外部账单插件**（用自带
    # 的 cc），那边本函数首行 `shutil.which` 就返回 None、`week` 为 None，**这整段判别一行
    # 都跑不到**；而 Ona 的算力**恰恰在** 外部账单插件 账单里（`--breakdown=tool` 拆分含
    # `ona-claude` / `ona-codex`，实测）。所以 `has_current=False` **只可能出现在装了
    # 外部账单插件 的本机上** —— 那里它多半是 ②，而 ① 的现实形态是 schema 漂移。
    #
    # 不区分的后果：把 ① 认成合法的实报 $0.00，于是 `if not week` 不成立、永不降级估算，
    # 预算条被永久钉死在 $0.00 —— 不是数字不准，是它一辈子不动。
    # 反过来把 ② 也当 ①，则本机用户周一早上会看到估算值顶掉真账单。
    #
    # 判据只能来自 外部账单插件 之外：**本地 transcript 本周有没有实质用量**。
    # 用 token 数不用金额做闸：金额依赖会过期的价目表与 K，token 是实数。
    #
    # ⚠️「有实质用量」取 **> 0**，不取某个下限。这里曾经用 `_NO_BILL_TOKEN_FLOOR`（20 万）
    # 当显示闸。改成 `> 0` 是**明知代价的产品选择**：一条写着 $0.00 的预算条，用户第一反应
    # 是「这工具坏了」；一个标着「估算」的近似值，读起来是「它在工作」。代价是本机 外部账单插件
    # 用户在出账延迟时会被估算顶掉一个本来正确的 $0.00 —— 完整权衡、以及「Ona 不经网关结算」
    # 这条错误前提的实测更正，都写在 `_NO_BILL_TOKEN_FLOOR` 的注释里，改这行前先读那段。
    #
    # ⚠️ 但周一早上本地也真的是 0，那一刻 ① 与 ② 长得一模一样、无从分辨。靠一次落盘判定
    # 兜住：**结论对这台机器是长期属性，不是每周重算的东西**（`_no_bill_verdict()`），判定
    # 一旦立住，此后周初直接走估算。落盘门槛仍守 20 万（宁紧勿松，别拿噪声把真计费的机器
    # 永久标错），与上面那个显示闸**是两把尺子，不要合并**。
    # 外部账单插件 哪天真报出 current 了，说明这条线开始计费，当场把判定作废——不作废的话
    # 机器改了计费方式我们还蒙在鼓里。
    # `estimate_week_usage()` 要全盘扫 transcript（作者实测 0.62s），而下面的控制流有三个
    # 可能的调用点。memo 掉，保证一次取数最多扫一遍。
    _est_memo: list = []

    def _est_once():
        if not _est_memo:
            _est_memo.append(estimate_week_usage(_windows))
        return _est_memo[0]

    no_bill_est = None
    # ⚠️⚠️ 【判据是「账单里有没有可用的花费数字」，不是「current 是不是个 dict」】
    #
    # 这两句听起来一样，实际差一个可以打穿整个机制的洞。`has_current` 由
    # `_parse_usage_json()` 按 `isinstance(cur, dict)` 算出来，只回答「current 这个键在不在、
    # 是不是字典」，**完全不管里面有没有解得出的 cost**。而 `_build_cli_usage` 明确接受
    # 「budget 解得出、cost 解不出」的候选（"只缺其一是合法的"），于是下面三种 JSON 会带着
    # `has_current=True` + `cost_cents=None` 一路走成**实报 $0.00**（2026-09-05 三次对抗
    # 复核 R-1，作者用真解析器逐一实测）：
    #     current: {}                              → REAL $0.00
    #     current: {"cost": {"total": null}}       → REAL $0.00
    #     current: {"spend": {...}}（cost 键改名）   → REAL $0.00
    # 更糟的是下面那句 `elif week:` 会**每次调用都把判定文件删掉**，而 `set_to=True` 只在
    # 本分支内可达 —— 一旦在这种 schema 下被删，判定**永远立不回来**。那正是本 PR 命名由来
    # 的「预算条永久钉死 $0.00」，只是从 ① 的另一个入口进来。
    # 作者自己在上面写着「①的现实形态是 schema 漂移」—— 为扛 ① 造的机制被 ① 打穿了。
    #
    # ✅ 【今天不可达，但必须修】作者在装了 外部账单插件 的真机上探了两种零用量场景
    # （`--tool <不存在的工具>`、`--start-date/--end-date` 指向无用量的历史区间），
    # **两种都把 `current` 整个省略**，不是 null、也不是空 dict。所以这是 schema 漂移的
    # 定时炸弹而非正在漏的血 —— 但这份 schema **已经换过两代**（见 _parse_usage_json），
    # 赌它不再换是没有依据的。
    #
    # 判据改成 `not week.get("cost_cents")`：None（解不出）与 0（报了零）都进本分支，
    # 交给本地 transcript 决定 —— 与本模块反复申明的「能显示值 > 显示得准」同口径。
    # `has_current` 保留在解析结果里（区分「缺失」与「报了 0」对诊断仍有意义），
    # **但不再当判据**。
    #
    # ⚠️ 判据要的是「**严格正数**的花费」，不是「真值」。初版写成 `not week.get("cost_cents")`，
    # 注释却说「走到这里 = cost_cents 是个正数」—— 两者对**负数**给相反答案
    # 。网关出一笔退款 / 跨月调账（`cost.total = -1.5`）时：
    # 每次调用都被当成「有花费」→ 删判定 → `week` 不清空 → 预算条钉在负数/被夹成 $0.00，
    # 估算层永不介入。只要账单保持负数，这就是「预算条永久钉死 $0.00」的第三个入口。
    # 一并挡住非数值：一代 schema 分支的 `cost_cents` 直接取自 JSON、**零类型校验**
    # （二/三代走 `_usd_to_cents` 有），一个字符串会走进 `elif` 删判定、随后在 `/100` 处崩。
    # `bool` 要单独排除：`True` 是 `int` 的子类，`True > 0` 成立。
    _cost = week.get("cost_cents") if week else None
    _billed = isinstance(_cost, (int, float)) and not isinstance(_cost, bool) and _cost > 0
    if week and not _billed:
        probe = _est_once()
        tokens = (probe.get("tokens") or 0) if probe else 0
        # ⚠️ `probe` 必须非空才转估算。原先只判 `tokens > 0 or 判定`，于是「判定立着 +
        # 本周本地零数据」（正是周一早上，也正是落盘判定被发明出来要服务的那一刻）会走进来、
        # 把 `week` 清成 None，而 `no_bill_est` 仍是 None、陈旧块又被跳过 → 最终 return None，
        # **预算条整条消失**。那比它要修的「有争议的 $0.00」严格更差，也正是估算层当初被
        # 造出来要消灭的原始症状。probe 为空就别动 week，照旧画实报 $0.00。
        # 显示决策（宁松勿紧）与落盘判定（宁紧勿松）由账单来源的 `unbilled()` 做
        if probe and _billing_call(prov, "unbilled", tokens):
            no_bill_est = probe
            week = None        # 交给下面的降级层，按估算走
    elif week:
        # 走到这里 = `week` 存在**且** cost_cents 是个正数 = 账单里确有这条线的花费记录
        # → 之前那条「不计费」的判定过期了，作废它。
        #
        # ⚠️ 【作废必须要有正面证据，不能靠"没看到反面证据"】原先这一支由 `has_current`
        # 反向兜底，于是「解不出 cost」也被当成"账单正常"、每次调用都删判定；而落判定
        # （`set_to=True`）只在上面那个分支里可达，删掉就再也立不回来 —— **不可逆**。
        # `has_current` 那条 fail-safe 默认 True 只护住了"别乱立"，没护住"别乱删"
        # （三次对抗复核 R-2）。现在两边都由 cost_cents 决定，方向天然对称。
        _billing_call(prov, "billed")
    if not week:
        # ⚠️ 先看有没有【过期但真实】的账单快照可用。外部账单插件 偶发超时/抽风时，直接掉进
        # 估算会让预算条在「实报 ↔ 估算」之间来回跳（用户实测：有时变估算，刷新又变回来）。
        # 陈旧的真账单 > 新鲜的估算，所以过期实报优先复用；只有连它都没有才降级估算。
        #
        # ⚠️ 但「账单里查无此线」不走这条：Ona 上那份陈旧实报正是被本次修复判定为无效的
        # $0.00 自身，复用它等于把刚修好的 bug 从缓存里又读回来。
        #
        # ⚠️ 同理，**一份 $0.00 的陈旧实报本身就不可无条件复用**。这条缓存没有年龄上限
        # （设计如此：陈旧真账单 > 新鲜估算），所以只要 外部账单插件 一直取不到（登录过期、
        # 版本不兼容），那个 0 会被永久复用——预算条又钉死了，和本次修复的原 bug 同型，
        # 只是这次从缓存进来。对 $0 的那份再用同一把尺子量一次：本地 transcript 本周**有
        # 任何用量**就说明人在干活，这个 0 就不可信，宁可显估算（与上面那个显示闸同口径，
        # 都取 `> 0` 而不取 floor）。非零的陈旧实报照旧优先复用。
        #
        # ⚠️ 那条落盘判定**只管 $0.00 这一支，不许挡在整个复用块前面**。
        # 曾经写成 `if no_bill_est is None and not _no_bill_verdict():`，本意是「判定立着时
        # 陈旧的零不可信」，实现出来却是「判定立着时整块复用都跳过」。后果实测：
        # 判定立着 + 外部账单插件 挂掉 + 缓存里一份 $412.50 / 20.6% / 4242 次请求的**真账单**
        #   → 被一个 $0.30 的估算静默顶掉，无任何提示。
        # 那直接推翻了本函数自己的原则「陈旧的真账单 > 新鲜的估算」。非零的真账单，判定立
        # 与不立都该复用；判定只用来判「这个 0 可不可信」。
        est_cached = None                      # 只为省一次全盘扫描，不参与 est_reason 判定
        rolled = False                         # 缓存里是上一个账单周的实报（见下）
        if no_bill_est is None:
            try:
                _mt = os.stat(_USAGE_CACHE).st_mtime
                with open(_USAGE_CACHE, encoding="utf-8") as fh:
                    stale = json.load(fh)
            except Exception:
                stale, _mt = None, None
            # ⚠️ 【上一个账单周的实报一律不复用】「陈旧的真账单 > 新鲜的估算」只在同一账单周里成立。
            # 这份缓存没有年龄上限，取数一直失败（门户令牌过期没续上）时，跨过周一00:00（UTC）后它就是
            # 上周的账单连同上周的出口池估算，被当成本周显示，`--pool-day` 跟着把上周的周占比交给选池
            # （2026-11-30实测：周一10:2x北京顶栏仍是上周的$4,205，选池读到Own 100.7%、2nd 91.9%，新线落到第4池）。
            # 改走下面的估算；上周账单报的预算是这个账号的周额度，留作估算的分母（override仍压过它）。
            if isinstance(stale, dict) and not stale.get("estimated") and _mt is not None \
                    and not _bill_cache_current(_mt):
                if week_budget_cents is None and type(stale.get("budget_usd")) in (int, float) \
                        and math.isfinite(stale["budget_usd"]) and stale["budget_usd"] > 0:
                    week_budget_cents = round(stale["budget_usd"] * 100)
                stale, rolled = None, True
            # ⚠️ 必须 isinstance 而不是 `if stale`：本函数把这段的 try 收窄成只包 open/load
            # 之后，`.get()` 就落在 try 外面了，快照若是**合法但非对象**的 JSON（`5` /
            # `"x"` / `[1]`）会抛 AttributeError 打穿整个看板——main 上这个 if 在 try 里，
            # 属本分支引入的回归（七次复核备案 1）。40 行之上的新鲜缓存支仍把 .get() 留在
            # try 内，两条路径本该同样安全。
            if isinstance(stale, dict) and not stale.get("estimated") \
                    and stale.get("budget_usd") is not None:
                stale["budget_source"] = "billing"
                if (stale.get("week_cost_usd") or 0) > 0:
                    stale["stale"] = True  # 供渲染端想标注时用；不标也不会显示成「估算」
                    return stale           # 非零真账单：判定立不立都优先复用
                # 只剩 $0.00 这一支才问判定：判定立着 = 这台机器已被认定不由 外部账单插件
                # 结算，那个 0 是本次修复要杀的原 bug 从缓存绕回来，不许复用。
                if not _billing_call(prov, "known_unbilled"):
                    est_cached = _est_once()
                    if not (est_cached and (est_cached.get("tokens") or 0) > 0):
                        stale["stale"] = True  # 本地也真是零 → 那个 $0.00 是真的，照旧复用
                        return stale
                # ⚠️ 判定立着，但**连估算都拿不出来**（本地本周零 transcript）→ 仍要复用那个
                # $0.00。少了这一支，下面 `est` 为空就 `return None`，**预算条整条不画**。
                # 这是 R3 那条护栏的孪生分支：R3 修的是 no-bill 分支里 probe 为空却清 week，
                # 同一个失败在这里原封不动留着：
                # 判定已落盘 + 外部账单插件 取不到（登录过期/版本不兼容/卸载）+ 缓存里是
                #   $0.00 真账单 + 本周本地无 transcript（周一早上）→ 本 PR 给 None，
                #   而 origin/main 同一输入给 `REAL $0.0 stale` —— **严格回归**。
                # 也直接违反本函数反复申明的口径：「什么都没有」严格差于「有争议的 $0.00」。
                # ⚠️ 判据取 `没有 tokens`（None 或 0）而不是 `_est_once()` 为空：兄弟分支
                # 上面用的就是 `tokens > 0`，两支必须对同一输入给同一答案。原先写成
                # `not _est_once()`，而 `{"tokens": 0}` 是个**真值**，于是「估算拿得到但
                # 是零」在两支里落点不同：判定不立 → 复用实报 $0.00，判定立着 → 显估算
                # $0.00。同一份数据、同一个金额，只因判定在不在而走两条路（R-8）。
                elif not (_est_once() or {}).get("tokens"):
                    stale["stale"] = True
                    return stale
        # 降级第二层：确实没有 外部账单插件（**纯 Ona 容器就是这样**）→ 本地 transcript 估算。
        # 一律标 estimated=True 并带上口径元数据，渲染端必须显示成「估算」。
        est = no_bill_est or est_cached or _est_once()
        if not est and rolled:
            # 上周账单不复用、本周本地又一笔都没有：本周就是$0（带沿用的预算），不让预算条整条消失（N-1同口径）
            est = {"cost_usd": 0.0, "list_usd": 0.0, "cw1h_usd": 0.0, "tokens": 0,
                   "by_kind": {"input": 0, "output": 0, "cache_write": 0, "cache_read": 0}}
        if not est:
            return None
        # ⚠️ 【预算基数优先用账单报的那个，不许无条件退回硬编码默认值】
        #
        # 实报路径用的是 `week["budget_cents"]`（下面 1200 行附近），估算路径原先一律用
        # `scope["budget_usd"]`（= `budget_usd_default()`，env 或写死的 2000）。于是预算条
        # 在「实报 ↔ 估算」之间翻转时会**悄悄换掉分母**，百分比直接错倍数、无任何提示。
        #
        # 这个洞本轮才变得可达：判据改成 `not cost_cents` 之后，「外部账单插件 报了 budget 但
        # cost 是 0 / 解不出」也走估算降级 —— 而那**恰恰是 budget 一定解得出的格子**
        # （`_build_cli_usage` 接受候选的条件就是 budget 与 cost 不同时为 None）。
        # 实测：外部账单插件 报 budget=$500 / cost=0，
        # main 与上一版都给 `REAL $0.0 budget=500`，本版给 `EST $1.5 budget=2000`、
        # week_pct 0.1（真值 0.3）。
        #
        # `budget_usd_default()` 的 docstring 自己写着它是为「Ona 侧拿不到」准备的 ——
        # 拿得到的时候用它，就是拿兜底值盖掉了真值。
        # 优先级：**显式 override > 账单报的 > 默认兜底**。
        # 「override」这个词在 README 与 tooltip 里都用了，语义就得是「压过一切」；
        # 而账单是真值，必须压过写死的 2000。R4-1 的第一版只做了后半句，于是
        # CUTLET_BUDGET_USD / cutletBro.budgetUsd 在装了 外部账单插件 的机器上静默失效
        # （五次对抗复核 R5-6b）—— 一个文档化的旋钮调了没反应，比数字不准更难查。
        #
        # ⚠️ 【已知的 120s 窗口】估算缓存的文件名哈希由 `_cost_scope()` 决定，而账单报的
        # budget **不在**里面（缓存查找发生在取账单之前，鸡生蛋）。所以账单预算变化后的
        # 120s 内可能读回旧分母。判断为可接受：预算不会分钟级变动，且 `force=True` 立即生效。
        #
        # 额度已按本人档位分配。插件默认值只供旧口径工具使用，不能充当本人的上限。
        # 来源独立于金额是否估算；没有可信预算时保留花费，不计算占比。
        _bill_budget = None if week_budget_cents is None else week_budget_cents / 100
        override = _budget_override()
        source = "override" if override is not None else "billing" if _bill_budget is not None else "fallback"
        budget = override or _bill_budget
        # 起点与时区名必须成对取（week_window 的合体设计），渲染也得用同一个 tz，
        # 否则时间是容器 UTC 的、标签是生效时区的，两者对不上。
        wk_ts, wk_tz = week_window()
        reason = (_R_PROVIDER_NO_DATA if no_bill_est is not None
                  else _R_NO_PROVIDER if not _billing_ready(prov)
                  else _R_PROVIDER_FAILED)
        snap = {
            "week_cost_usd": est["cost_usd"],
            "week_pct": round(est["cost_usd"] / budget * 100, 1) if budget else None,
            "week_requests": None,
            "today_usd": None,
            "week_by_tool": {},
            "today_by_tool": {},
            "estimated": True,
            "est_tokens": est["tokens"],
            # 逐会话 / 逐模型的目录价拆分。**这个 snap dict 是挑着搬字段的**，
            # 不在这里列一行，下游（看板的 per-session 花费列）就拿不到。
            "est_by_session": est.get("by_session") or {},
            "est_by_model": est.get("by_model") or {},
            # 按模型拆的读数，各项加起来等于 `week_cost_usd`；只在估算这一支给：实报一支的金额是账单，
            # 本机目录价拆出来的各项加不回它。
            "est_cost_by_model": est.get("cost_by_model") or {},
            # 出口池：`week_cost_usd` 不含的、按会话计费池台账分出去的花费；读不了台账时
            # 只有 `est_route_why`。键不在 = 没分（找不到解析器）。
            **_route_fields(est),
            "est_by_kind": est["by_kind"],
            "est_list_usd": est["list_usd"],
            # 完整目录价里网关不计费的 1 小时缓存写入。悬停里乘式的 $X = 上一项减它。
            "est_cw1h_usd": est.get("cw1h_usd", 0.0),
            "cost_k_measured": cost_k_measured(),
            "week_start": _fmt_in_tz(wk_ts, wk_tz),
            # 当前池从什么时候开始计的。**bootstrap（`since=0`，「此前历史都算这个池」
            # 只是个假设）不给值** —— 渲染端据此整行不显示。一个错的数字配上一句
            # 「我认得出池」的背书，比今天什么都不说更难被质疑。
            "pool_since_fmt": (
                _fmt_in_tz(_windows[0][0], wk_tz)
                if _windows and _windows[0][0] > 0 else None),
            "price_table_updated": PRICE_TABLE_UPDATED,
            # 为什么落到估算，三种：压根没有 外部账单插件（**Ona 容器就是这种**，容器用自带的
            # cc、不装 外部账单插件）/ 有但取数失败（版本升级后参数对不上就是这样）/ 取数成功
            # 但账单里还没有这个周期的用量（多半是刚过周界或出账延迟——注意这种**只可能发生
            # 在装了 外部账单插件 的本机上**，别再照旧写成「Ona 容器就是这样」，那条前提已被
            # 实测推翻，详见 `_NO_BILL_TOKEN_FLOOR` 的注释）。上面的缓存闸门靠它区分，
            # 渲染端也据此给不同提示——三种成因说错一种，用户就按错误方向排查。
            # ⚠️ 这里每加一种取值，**必须同步改 extension.ts 的 EST_WHY 与中英两张文案表**；
            # 漏改会静默退回默认文案。`src/test/est-reason.test.ts` 三条断言钉住了这条契约。
            "est_reason": reason,
            **({"est_text": _est_text(prov, reason)} if _est_text(prov, reason) else {}),
            # 口径三件套（cost_k / budget_usd / week_tz）由 _cost_scope() 一次性摊进来：
            # 输出标注与缓存文件名的哈希同源，不可能再出现「标的是 A、算的是 B」。
            **scope,
            # ⚠️ 必须排在 `**scope` **之后**：scope 里的 `budget_usd` 是口径默认值
            # （env 或写死的 2000），而 `budget` 优先取账单报的那个（R4-1）。写在前面会被
            # scope 覆盖回去 —— 第一版修复就踩了这个，`week_pct` 对了、`budget_usd` 还是
            # 2000，两个字段自相矛盾。缓存文件名的哈希仍由 scope 决定，不受这行影响。
            "budget_usd": budget,
            "budget_source": source,
        }
        try:
            os.makedirs(os.path.dirname(est_path), exist_ok=True)
            with open(est_path, "w", encoding="utf-8") as fh:
                json.dump(snap, fh)
            _prune_est_caches(keep=est_path)
        except Exception:
            pass
        return snap
    day = _billing_call(prov, "fetch", "daily") or {}

    # budget_cents 缺失/None → budget_usd=None（无预算，渲染端跳过预算条）；
    # budget_cents=0 是合法值（预算就是 0）→ budget_usd=0.0，照画空条，不被 `or None` 吞成 None。
    # 别用 `(x or 0)/100 or None`：那会把合法的 0 误当成「无预算」（同 current 缺失的 bug 同型）。
    bc = week.get("budget_cents")
    budget_usd = bc / 100 if bc is not None else None
    week_cost = (week.get("cost_cents") or 0) / 100
    today_cost = (day.get("cost_cents") or 0) / 100

    # 不变式兜底：weekly / daily 分两次查，外部账单插件 各自有 5min 缓存。周期切换的清晨那几分钟
    # 可能 weekly 命中旧空快照(本周 $0)、daily 已是新数据(今日 $X)，显示出反逻辑的「今日 $X /
    # 本周 $0」。今日花费必是本周子集(today ⊆ week)，故本周不可能小于今日——取 max 兜底，
    # 消除可见矛盾。零额外 fork（不走 --no-cache 每次重查的固定开销）。
    # 局限：仅消除 today>week 这一种可见矛盾，weekly 旧快照仍可能漏算本周前几天，会随缓存
    # 过期(≤5min)自愈。要绝对精确才值得加 --no-cache，代价是每刷新多 fork 一次。
    if today_cost > week_cost:
        week_cost = today_cost
    # 本周花费按工具拆（local-claude=本机 / ona-claude=Ona），供顶栏在总条下画一行小字。
    # 取不到 by_tool → {}，渲染端自动省掉拆分行。
    week_by_tool = {
        name: round((info.get("cost_cents") or 0) / 100, 2)
        for name, info in (week.get("by_tool") or {}).items()
        if isinstance(info, dict)
    }
    # 今日花费按工具拆（0.11.12）：顶栏 token 那一行的小字写成「今日 $X（Local $a · ONA-Claude $b）」，
    # 括号里的是**今日**的拆分，不能拿上面的本周拆分去填 —— 那样括号里的数加起来对不上紧挨着的今日金额。
    # daily 那次取数本来就带 by_tool（同一个 `_build_cli_usage`、同一套三代格式归一），零额外 fork。
    today_by_tool = {
        name: round((info.get("cost_cents") or 0) / 100, 2)
        for name, info in (day.get("by_tool") or {}).items()
        if isinstance(info, dict)
    }
    # 【实报分支也要出逐会话拆分】预算条这条路上的数字是 外部账单插件 的账单，**按网关结算、
    # 拿不到单会话拆分**；而 per-session 花费列是另一件东西——本机 transcript 的**目录价
    # 估算**，两个量纲。不在这里补一次 `_est_once()`，装了 外部账单插件 的机器上那一列会
    # 整列空着，而那恰恰是最该有它的机器。代价是多扫一遍 transcript，被 120s 文件缓存吸收。
    _split = _est_once() or {}
    snap = {
        "budget_usd": budget_usd,
        "budget_source": "billing" if budget_usd is not None else "fallback",
        "week_cost_usd": round(week_cost, 2),
        "week_pct": round(week_cost / budget_usd * 100, 1) if budget_usd else None,
        "week_requests": week.get("requests"),
        "today_usd": round(today_cost, 2),
        "week_by_tool": week_by_tool,
        "today_by_tool": today_by_tool,
        "est_by_session": _split.get("by_session") or {},
        "est_by_model": _split.get("by_model") or {},
        # 账单只含本账号的池；出口池的花费走别的账号，仍按台账从估算里取
        **_route_fields(_split),
    }
    try:
        os.makedirs(os.path.dirname(_USAGE_CACHE), exist_ok=True)
        with open(_USAGE_CACHE, "w", encoding="utf-8") as fh:
            json.dump(snap, fh)
    except Exception:
        pass  # 缓存写不了不致命，下次照常 fork
    return snap


def _selftest_sidecar_glob() -> list:
    """锁「边车发现必须递归」——Workflow 派的 agent 不能从成本估算里漏掉。

    钉的是 estimate_week_usage() 的枚举口径：`subagents/*.jsonl` 只看平铺一层，
    Workflow 工具派的 agent 落在 `subagents/workflows/<runId>/`，整批扫不到。它们
    烧的是同一份预算，漏掉 = 成本【系统性低估】且没有任何信号（少算不会报错）。

    ⚠️ 造完 fixture 先做阴性对照：确认旧的平铺 glob 在这套目录上真的漏了深层那份。
    不做这一步的话，万一 fixture 摆错（比如深层文件其实建在平铺层），本用例把修复
    退回去也照样绿——那就等于什么都没钉住。

    ⚠️ 本函数【有两个调用方】：本文件的 `--selftest`，以及 session_board.py 的聚合
    `--selftest`（真正会被人跑到的那个，也是 CI 卡下限的那个）。

    ⚠️ **这句话一度是假的**：本函数最初写好时，session_board 的聚合表里根本没有它，
    CI 里也没有跑 `system_metrics.py --selftest` 的步骤 —— 3 条断言一次都不执行，
    而 banner 仍是 145 项、毫无异样。那边的覆盖率反查当时只扫本模块的 globals，
    够不着别的模块，连「定义了没进表」都报不出来。现已补上：表里第三列写
    `sm:_selftest_sidecar_glob`，反查也连别的模块一起扫。

    条数**不用手数也不许手写**：session_board 的 `_ast_assert_counts()` 从本文件源码
    实算，两边对不上就当场红并告诉你该填几。（接上去当天它就逮到原来手写的 3 是错的
    —— 真值是 4，漏数了 `got is None` 那一支。）
    """
    import glob as _glob
    import tempfile
    import session_state as ss
    fails = []

    def ck(cond, msg):
        if not cond:
            fails.append(msg)

    def rec(rid, tok):
        """一行合法的 assistant usage 记录。三份文件的 input_tokens 取【互不相同】的
        值，总数一看就知道漏的是哪一份（比只数文件个数更能定位）。"""
        return json.dumps({
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "requestId": rid,
            "message": {"model": "sonnet", "usage": {"input_tokens": tok}},
        }) + "\n"

    with tempfile.TemporaryDirectory() as root:
        proj = os.path.join(root, "-workspaces-demo")
        sub = os.path.join(proj, "sess-parent", "subagents")
        deep = os.path.join(sub, "workflows", "run1")
        os.makedirs(deep)
        with open(os.path.join(proj, "sess-parent.jsonl"), "w", encoding="utf-8") as fh:
            fh.write(rec("r-main", 1000))                  # 主 transcript
        with open(os.path.join(sub, "agent-a.jsonl"), "w", encoding="utf-8") as fh:
            fh.write(rec("r-flat", 200))                   # 平铺边车（Agent 工具派的）
        with open(os.path.join(deep, "agent-b.jsonl"), "w", encoding="utf-8") as fh:
            fh.write(rec("r-deep", 30))                    # 深层边车（本用例的主角）
        # journal.jsonl：递归后会被 `*.jsonl` 扫到，但它没有 usage 行 → 必须贡献 0。
        # 钉住「口径比 discover() 的 agent-*.jsonl 宽」这个有意差异是无害的。
        with open(os.path.join(deep, "journal.jsonl"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "started", "agentId": "b"}) + "\n")

        # —— 阴性对照：旧的平铺 glob 必须在这套 fixture 上漏掉深层那份 ——
        flat_hits = _glob.glob(os.path.join(root, "*", "*", "subagents", "*.jsonl"))
        deep_hits = _glob.glob(os.path.join(root, "*", "*", "subagents", "**", "*.jsonl"),
                               recursive=True)
        ck(len(flat_hits) == 1 and len(deep_hits) == 3,
           "阴性对照：fixture 没摆对——平铺 glob 应只命中 1 个、递归应命中 3 个，"
           f"实得 {len(flat_hits)} / {len(deep_hits)}")

        # estimate_week_usage 在函数体里 from session_state import ...，故改模块属性即生效。
        keep = (ss.PROJECTS_DIR, ss.PROJECTS_GLOB)
        try:
            ss.PROJECTS_DIR = root
            ss.PROJECTS_GLOB = os.path.join(root, "*", "*.jsonl")
            got = estimate_week_usage()
        except Exception as ex:
            got = None
            fails.append(f"边车: 用例本身抛异常 {ex!r}")
        finally:
            ss.PROJECTS_DIR, ss.PROJECTS_GLOB = keep

    if got is None:
        fails.append("边车: estimate_week_usage 应扫到数据，得 None")
        return fails
    ck(got["files_scanned"] == 4,
       f"边车: 应枚举到 4 个文件（主 + 平铺 + 深层 + journal），得 {got['files_scanned']}")
    ck(got["by_kind"]["input"] == 1230,
       "边车: input 合计应为 1230（主 1000 + 平铺 200 + 深层 30）；"
       f"得 {got['by_kind']['input']}——1200 说明 Workflow 深层那份被漏掉了")
    return fails


def _selftest() -> int:
    """确定性自测，纯标准库、只写 tempdir，不碰用户真实 ~/.claude 与缓存。"""
    fails = _selftest_sidecar_glob()
    if fails:
        print("SELFTEST FAIL:")
        for f in fails:
            print("  -", f)
        return 1
    # ⚠️ 4 不是 3：除了三条 `ck()`，`got is None` 那一支也是一个断言点。
    # 原写 3 —— 手数漏了那一支。现在 session_board.py 的聚合表用 AST 实算核这个数，
    # 手改任何一边都会当场红（口径见那边 `_ast_assert_counts()` 的 docstring）。
    print("SELFTEST PASS (4 项：边车递归发现——阴性对照 1 + 文件数 1 + token 合计 1 + 取不到数 1)")
    return 0


# 按周控速：本周花费跑在进度前面多少。周初几小时「已过时间」的分母太小，一笔正常花费就显得
# 超进度，所以分母至少按这么多算（半天）。降档、减并发的阈值是调用方的判据（宿主仓库 `tools/spawn-session.py` 的 PACE_*），这里只出数。
# 已过时间至少按半天算（刚过周界或刚换池时，花几美元不会算出好几倍）。唯一定义在 remote_source（按池合计也用它）。
from remote_source import PACE_MIN_SEC  # noqa: E402


def _week_windows(wins, week_start: float) -> list:
    """区间列表里与本周相交的那些（`[(起, 止或None)]`）；形状不对的跳过。"""
    end = week_start + 7 * 86400
    return [(w[0], w[1]) for w in (wins or []) if isinstance(w, (list, tuple)) and len(w) == 2
            and isinstance(w[0], (int, float)) and w[0] < end and (w[1] is None or w[1] > week_start)]


def _pace_start(week_start: float, snap: dict) -> float:
    """进度从哪一刻起算：当前计费池本周最早一段区间的起点（钳到周一）。估算一支按计费池过滤（`est_windows`），
    当前池若是周中才开始计的（容器跨区迁移），从换池那一刻算：新池的额度从那时起才开始用。按周一算会把进度低估
    好几倍——2026-11-05 容器 11:17（北京）迁到 eu-central-1，8小时花了约428美元，按周一算是进度的0.43倍，
    按换池算约2.5倍。同一周里A→B→A回到A时从A本周第一段算（宿主仓库 ，与按池合计的 `since` 同一定义；
    原先取最近一段未闭合区间）。2026-11-20起本人账号各区合为一个池，区名台账求区间前先归池，
    跨区迁移不再算换池，区间从周一起。出口池不经过这里：台账只记区名，出口池的起算点由路由那一支自带的 `since` 给出。实报一支不按池过滤，照旧周一。"""
    if not snap.get("estimated"):
        return week_start
    wins = _week_windows(_billing_call(_billing(), "est_windows"), week_start)
    return max([week_start] + ([min(w[0] for w in wins)] if wins else []))


POOL_SPLIT_TTL = 6 * 3600   # 本机别的池的花费缓存这么久：价目在代码里改了而日期常量没跟着改时，最多旧这么久


def _pool_split_path() -> str:
    """本机按池拆花费的缓存（一个文件、只存一个键）。派生自 `_USAGE_CACHE`，名字避开 `-est-` 前缀。"""
    base, ext = os.path.splitext(_USAGE_CACHE)
    return f"{base}-pool-split{ext}"


def week_by_pool(snap: dict, week_start: float, pools=None, now=None) -> "dict | None":
    """本机本周在各计费池的花费 `{池: {cost_usd, since}}`。当前池取 `snap` 的数（与预算条
    同一个），其余本周待过的池各按它的区间估算一次（`estimate_week_usage(windows)`），`since` 是该池本周第一段
    的起点（钳到周一）。别的池的区间都已闭合，结果缓存成一个文件，键是（周起点、各池区间、去掉 `pool` 的估算
    口径、价目日期），键变整份覆盖，另 `POOL_SPLIT_TTL` 过期。只在 `--pace --local`（写环境快照）里算。
    认不出池、不是估算口径、台账缺失或去抖压住时返回None（调用方只报当前池）。`pools` 给单测注入 `est_pools()`。"""
    cur = snap.get("pool") if snap and snap.get("estimated") else None
    if not cur:
        return None
    pools = _billing_call(_billing(), "est_pools") if pools is None else pools
    if not isinstance(pools, dict) or cur not in pools:
        return None
    t = time.time() if now is None else now
    out = {cur: {"cost_usd": snap.get("week_cost_usd"), "since": round(_pace_start(week_start, snap))}}
    others = {p: _week_windows(w, week_start) for p, w in pools.items() if p != cur}
    others = {p: w for p, w in others.items() if w}
    if not others:
        return out
    scope = {k: v for k, v in _cost_scope().items() if k != "pool"}
    key = json.dumps({"week": week_start, "pools": others, "scope": scope, "price": PRICE_TABLE_UPDATED},
                     sort_keys=True, default=str)
    got = None
    try:
        with open(_pool_split_path(), encoding="utf-8") as fh:
            c = json.load(fh)
        if c.get("key") == key and t - float(c.get("at") or 0) < POOL_SPLIT_TTL:
            got = c.get("cost")
    except Exception:
        pass
    if not isinstance(got, dict) or set(got) != set(others):
        got = {}
        for p, w in others.items():
            est = estimate_week_usage(w)
            got[p] = float((est or {}).get("cost_usd") or 0.0)
        try:
            os.makedirs(os.path.dirname(_pool_split_path()), exist_ok=True)
            with open(_pool_split_path(), "w", encoding="utf-8") as fh:
                json.dump({"key": key, "at": t, "cost": got}, fh)
        except Exception:
            pass
    for p, w in others.items():
        out[p] = {"cost_usd": round(got[p], 2), "since": round(max(week_start, min(x[0] for x in w)))}
    return out


def _basis(snap: dict) -> "str | None":
    """估算口径的指纹（K、记账算法、价目日期）：对端按池合计时只把同一指纹的行放在一起取最大值。
    按台账分了出口池后账号池不再含走路由的会话，加 `|route` 与分池前（或台账读不了）的行分开，
    否则取最大值会让账号池停在分池前的高值上直到下周一。"""
    if not snap.get("estimated"):
        return None
    split = "|route" if isinstance(snap.get("est_route_pools"), dict) else ""
    # relay逐笔分账后账号池又少了台账没登记的那部分，理由同 `|route`
    split += "|relay" if isinstance(snap.get("est_unattributed"), dict) else ""
    return f"{snap.get('cost_k')}|{snap.get('cost_basis')}|{snap.get('price_table_updated')}{split}"


def _period_pace(cost, budget, since: float, week_start: float, t: float):
    """`(pct, pace)`：已花占周额度的百分比、它除以从 `since` 到下周一已过时间的比例；没有额度为 `(None, None)`。"""
    if not isinstance(budget, (int, float)) or budget <= 0:
        return None, None
    pct = round(cost / budget * 100, 1)
    period = week_start + 7 * 86400 - since
    frac = min(1.0, max(PACE_MIN_SEC, t - since) / period) if period > 0 else 1.0
    return pct, round(pct / 100 / frac, 3)


def _route_local(snap: dict, week_start: float) -> "tuple[dict | None, str]":
    """本机各出口池本周的花费 `({pool_id: {cost_usd, since, budget_usd}}, 原因)`：快照里按台账分出来的
    数，配了路由的池本周没花记0（台账读得到才算知道）。分不了（读不了台账、找不到解析器）为None；预算读不到时
    `budget_usd` 为None、原因写明。"""
    pools = snap.get("est_route_pools")
    if not isinstance(pools, dict):
        return None, snap.get("est_route_why") or ("" if "est_route_pools" not in snap and not snap.get("est_route_why")
                                                    else "出口池花费读不到")
    budgets, why = _route_budgets()
    why = "；".join(w for w in (snap.get("est_route_why"), why) if w)
    out = {}
    for p in dict.fromkeys([*pools, *(budgets or {})]):
        v = pools.get(p) or {}
        since = max(week_start, float(v.get("since") or week_start))
        out[p] = {"cost_usd": float(v.get("cost_usd") or 0.0), "since": round(since),
                  "budget_usd": (budgets or {}).get(p)}
    return out, why


FORECAST_MIN_H = 3


def registry_week_start(now):
    """登记表周期固定为北京时间周一08:00，即UTC周一00:00；不读取旧时区设置。"""
    from datetime import datetime, timezone, timedelta
    stamp = datetime.fromtimestamp(now, timezone.utc)
    return (stamp - timedelta(days=stamp.weekday())).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def _registry_enabled():
    mr = model_route()
    try:
        return mr is not None and hasattr(mr, "pools") and mr.pools() is not None
    except Exception:
        return False  # 配置错误仍由_registry_billing显式报告


def _registry_retired_at(mr, registry, now):
    """按策略位置记录首次观察到retired的时间；恢复active或移除后清除，避免下次停用继承旧日期。

    状态文件不是可重建的金额缓存；文件损坏不覆盖，也不把停用日期悄悄重置到本周。
    观察开始前的状态变更无法追溯；until只表示有效期，不冒充停用时刻。
    """
    # 与路由台账同目录保存事实状态，不能随可重建的usage缓存一起被清理。
    policy_path = mr.policy_file().resolve()
    path = str(policy_path.with_name("pool-lifecycle.json"))
    policy = policy_path.name  # 状态随配置目录迁移时，保留同一策略的观察时间
    os.makedirs(os.path.dirname(path), exist_ok=True)
    import fcntl
    with open(path + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(path, encoding="utf-8") as fh:
                doc = json.load(fh)
            if not isinstance(doc, dict) or not all(isinstance(v, dict) for v in doc.values()):
                raise ValueError("停用时间记录格式错误")
        except FileNotFoundError:
            doc = {}
        old = doc.get(policy, {})
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in old.values()):
            raise ValueError("停用时间记录含非法时间")
        current = {}
        for p, entry in registry.items():
            if entry["status"] == "retired":
                current[p] = old.get(p, now)
        if current != old:
            doc[policy] = current
            tmp = f"{path}.{os.getpid()}.tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump(doc, fh)
                os.replace(tmp, path)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
        return current


def _registry_period_estimate(wk, now):
    """复用估算缓存时限；固定周期与窗口参与缓存键，避免每次刷新重扫全部记录。"""
    windows = _billing_call(_billing(), "est_windows")
    path = _est_cache_path({**_cost_scope(), "registry_week_start": wk, "registry_windows": windows})
    try:
        with open(path, encoding="utf-8") as fh:
            saved = json.load(fh)
        if saved.get("period_start") == wk and 0 <= now - saved["at"] < _USAGE_TTL and isinstance(saved.get("estimate"), dict):
            return saved["estimate"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    estimate = estimate_week_usage(windows, week_start=wk)
    if estimate is not None:
        tmp = f"{path}.{os.getpid()}.tmp"
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"at": now, "period_start": wk, "estimate": estimate}, fh)
            os.replace(tmp, path)
        except OSError:
            pass
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    return estimate


def _registry_source(out, snap, now, wk, peers):
    """只为登记表投影准备同周期的本机与对端读数，不改旧pace或逐会话列。"""
    bill = dict(out.get("billing") or {})
    source = snap
    incomplete = set()
    if out.get("week_start") != wk and snap:
        source = dict(snap)
        est = _registry_period_estimate(wk, now)
        source["est_route_pools"] = (est or {}).get("route_pools")
        if snap.get("estimated") and est is not None:
            source["week_cost_usd"] = est["cost_usd"]
        else:
            # 实报账单只有接口自己的weekly周期，核不了是否等于固定周期，不改标成固定周期；估算重算失败同样未知
            source["account_period_unknown"] = True
        legacy_pools = bill.get("pools") or {}
        bill = {}
        if peers is not None:
            route, _ = _route_local(source, wk)
            acct = source.get("pool") or source.get("est_account_pool")
            live = {"pool": source.get("pool") if source.get("estimated") else None,
                    "account_pool": acct, "cost_usd": None if source.get("account_period_unknown") else source.get("week_cost_usd"),
                    "since": wk, "estimated": bool(source.get("estimated")), "by_pool": route or {},
                    "unattributed": (est or {}).get("unattributed")}
            lost = None  # None = 对端一台都没读到
            try:
                result, _ = peers(wk, live)
                bill = dict((result or {}).get("billing") or {})
                lost = {m.get("env") for m in bill.get("missing") or [] if isinstance(m, dict)}
            except Exception:
                pass  # 本机读数仍可显示；缺失部分不伪装成完整余额
            # 对端仍按各自week_window发布，差过WEEK_SKEW_SEC就按固定周期读不到（进missing）；它们在旧周界下花过钱的池
            # 只剩本机那部分，记金额不完整，不拿部分花费算余额与预测
            def spent(x):
                return type(x) in (int, float) and math.isfinite(x) and x > 0
            for p, v in legacy_pools.items():
                if not isinstance(v, dict):
                    continue
                envs = v.get("envs") if isinstance(v.get("envs"), dict) else {}
                if spent(v.get("peer_usd")) if lost is None else any(e in lost and spent(usd) for e, usd in envs.items()):
                    incomplete.add(p)
            if incomplete:
                bill["why"] = [*(bill.get("why") or []), "对端读数按旧周界发布，固定周期下读不到，所在池金额不完整"]
    previous = dict(bill.get("pools") or {})
    acct = source.get("pool") or source.get("est_account_pool")
    cost = source.get("week_cost_usd")
    known_cost = type(cost) in (int, float) and math.isfinite(cost)
    if acct == "account" and known_cost:
        previous.setdefault("account", {"cost_usd": cost, "budget_usd": out.get("budget_usd"),
                                        "pct": None, "envs": {}, "since": wk,
                                        "cost_known": not source.get("account_period_unknown", False)})
    elif known_cost and cost > 0 and not source.get("account_period_unknown"):
        bill.setdefault("unattributed", {"cost_usd": cost, "envs": {}, "why": ["本机账号池尚未识别"]})
    elif known_cost and cost > 0:
        # 实报账单的周期核不了是否等于固定周期，不当本周期花费进未归属；账号池金额未知已让余额判不足
        bill["why"] = [*(bill.get("why") or []), "本机实报账单的周期与固定周期不同，未计入本周期"]
    for p, value in (source.get("est_route_pools") or {}).items():
        if type(value.get("cost_usd")) in (int, float):
            previous.setdefault(p, {**value, "budget_usd": None, "pct": None, "envs": {}})
    period_unknown = bool(source.get("account_period_unknown"))
    for p in incomplete:
        # 本机按固定周期算出的那部分是下界（partial）；账号池的金额若来自周期核不了的实报账单，就不是下界
        previous[p] = {**previous.get(p, {"cost_usd": 0.0, "budget_usd": None, "pct": None, "envs": {}}),
                       "cost_known": False, "partial": p != "account" or not period_unknown}
    if "account" in incomplete:
        source["account_period_unknown"] = True  # 账号池只剩本机那部分：周占比记None，选池退回旧周界读数（pool_day）
    if source.get("account_period_unknown") and "account" in previous:
        previous["account"] = {**previous["account"], "cost_known": False}
    return bill, previous, source


def pool_forecast(v, week_start, now):
    """同一处计算单池与使用顺序的今日速率；量纲为美元/天，时间为epoch秒。"""
    budget, cost, day = v.get("budget_usd"), v["cost_usd"], v.get("day_usd")
    since = max(week_start, v.get("from") or week_start, v.get("since") or week_start)
    v["since"] = since
    elapsed = now - max(day_start_of(now, week_start=week_start), since)
    rate = day / elapsed * DAY_SEC if isinstance(day, (int, float)) and elapsed > 0 else None
    valid_budget = isinstance(budget, (int, float)) and budget > 0
    young = now - since < FORECAST_MIN_H * 3600
    if valid_budget and (young or rate is None):
        rate = max(rate or 0, budget / 7)
    v["rate_usd_day"] = rate
    v["exhaust_at"] = None
    if not valid_budget or v.get("cost_known") is False:
        v["forecast"] = "insufficient"
        return
    remaining = max(0, budget - cost)
    end = now + remaining / rate * DAY_SEC if rate else None
    if remaining == 0:
        end = now
    v["exhaust_at"] = end
    enough = end is None or end >= week_start + 7 * DAY_SEC
    v["forecast"] = "enough" if enough else "starting" if young else "runs_out"


def _registry_session_names(route):
    """复用会话解析器取路由所指会话的显示名；文件不可读时保留配置里的会话标识。"""
    import glob
    from session_state import PROJECTS_DIR, scan_session
    names = []
    for sid in route.get("session_ids", []):
        name = sid
        if os.path.basename(sid) == sid:
            for path in glob.glob(os.path.join(PROJECTS_DIR, "*", glob.escape(sid) + ".jsonl")):
                try:
                    info = scan_session(path, cache=True)
                    if info is not None:
                        name = info.title
                        break
                except Exception:
                    continue
        names.append(name)
    return ", ".join(names)


def _registry_billing(out, snap, now, peers=None, *, include_day=True):
    """可选pools仅增强显示契约；未配置时原对象原样返回，派线字段不变。"""
    mr = model_route()
    if mr is None or not hasattr(mr, "pools"):
        return out
    try:
        registry = mr.pools()
        if registry is None:
            return out
        routes = mr.routes() or []
        overflow = (mr.balance() or {}).get("overflow", [])
    except Exception as e:  # 配置错必须显示原因，不能伪装成未配置
        out["billing"] = {**out.get("billing", {}), "registry_error": str(e)}
        return out
    bill = dict(out.get("billing") or {})
    if bill.get("error"):
        return out
    wk = registry_week_start(now)
    bill, previous, snap = _registry_source(out, snap, now, wk, peers)
    try:
        retired = _registry_retired_at(mr, registry, now)
    except (OSError, ValueError) as e:
        out["billing"] = {"error": f"停用时间记录不可用：{e}"}
        return out
    # 账号池是保留池，登记表可省略它；已识别的本机/对端读数仍须补全元数据。
    if "account" not in registry and "account" in previous:
        registry = {"account": {"label": None, "budget_usd": None, "status": "active", "from": None, "until": None, "shared": False}, **registry}
    by_id = {r["id"]: r for r in routes}
    first = {}
    for r in routes:
        first.setdefault(r["pool_id"], r)
    try:
        ledger, bad = mr.read_ledger()
        path = mr.ledger_file()
        counts = {} if not bad and path is not None and path.is_file() else None
        if counts is not None:
            for entries in ledger.values():
                # 同一会话重复登记只算一次；回到账号池的null也认作account。
                for p in {p or "account" for at, p in entries if now - 3600 <= at <= now}:
                    counts[p] = counts.get(p, 0) + 1
    except Exception:
        counts = None
    try:
        day = pool_day(now=now) if include_day else {}
        day = day.get("pools", {}) if day.get("day_start") == round(day_start_of(now, week_start=wk)) else {}
    except Exception:
        day = {}
    pools, number = {}, 0
    for p, entry in registry.items():
        if p != "account":
            number += 1
        old = previous.get(p)
        v = dict(old or {"cost_usd": 0.0, "budget_usd": None, "pct": None, "envs": {}})
        evidence = old is not None and (old.get("cost_known") is False or v.get("cost_usd", 0) > 0 or p in (snap.get("est_route_pools") or {})
                                         or p == "account" and (snap.get("pool") or snap.get("est_account_pool")) == "account")
        r = first.get(p, {})
        scope = "account" if p == "account" else r.get("scope", "standby")
        rank = next((i + 1 for i, rid in enumerate(overflow) if by_id[rid]["pool_id"] == p), None)
        kind = _registry_session_names(r) if scope == "session" else scope
        v.update({k: entry[k] for k in ("label", "status", "from", "until", "shared")})
        v["retired_at"] = retired.get(p)
        v.setdefault("cost_known", old is not None or p != "account" and isinstance(snap.get("est_route_pools"), dict) and counts is not None)
        if p != "account":
            v["budget_usd"] = r.get("weekly_budget_usd", entry["budget_usd"])
        elif not old:
            v["budget_usd"] = out.get("budget_usd")
        v.update(order=0 if p == "account" else number, scope=scope,
                 who={"kind": kind, "sessions_1h": counts.get(p, 0) if counts is not None else None, "overflow_rank": rank},
                 day_usd=(day.get(p) or {}).get("day_usd"))
        if not evidence:
            v["registered_only"] = True
        v["pct"] = round(v["cost_usd"] / v["budget_usd"] * 100, 1) if v["budget_usd"] and v["cost_known"] else None
        if v.get("partial") and v["budget_usd"] and type(v.get("cost_usd")) in (int, float):
            v["floor_pct"] = round(v["cost_usd"] / v["budget_usd"] * 100, 1)  # 只给选池当下界，不进显示
        pool_forecast(v, wk, now)
        pools[p] = v
    # 本周仍有花费但已从登记表移除的池不能消失；不给它们编造登记顺序。
    pools.update({p: v for p, v in previous.items() if p not in pools})
    candidates = ["account"] if "account" in pools else []
    candidates += [r["pool_id"] for r in routes if r["scope"] == "container"]
    candidates += [by_id[rid]["pool_id"] for rid in overflow]
    order, skipped = [], []
    for p in dict.fromkeys(candidates):
        if pools.get(p, {}).get("scope") == "session":
            continue
        why = mr.pool_off_reason(p, now, registry=registry)
        if why:
            skipped.append({"pool_id": p, "why": why})
        elif p in pools:
            order.append(p)
    sufficient = bool(order) and all(pools[p].get("cost_known") is not False and pools[p].get("budget_usd") and pools[p].get("rate_usd_day") is not None for p in order)
    # 账号池尚未识别且还有未归属花费时，无法把登记占位的0当成实际已用。
    if pools.get("account", {}).get("registered_only") and (bill.get("unattributed") or {}).get("cost_usd", 0) > 0:
        sufficient = False
    rate = sum(pools[p]["rate_usd_day"] for p in order) if sufficient else 0
    remaining = sum(max(0, pools[p]["budget_usd"] - pools[p]["cost_usd"]) for p in order) if sufficient else 0
    account = pools.get("account") or {}
    account_cost, account_budget = (account["cost_usd"], account.get("budget_usd")) if account.get("cost_known") else (snap.get("week_cost_usd"), out.get("budget_usd"))
    bill["account_week_pct"] = round(account_cost / account_budget * 100, 1) if type(account_cost) in (int, float) and account_budget and not snap.get("account_period_unknown") else None
    bill.update(pools=pools, runway={"order": order, "exhaust_at": round(now + remaining / rate * DAY_SEC) if rate else None,
                                    "basis": "rate" if sufficient else "insufficient", "skipped": skipped},
                week_start=wk, at=now)
    out["billing"] = bill
    return out


def week_pace(now: "float | None" = None, snapshot: "dict | None" = None, local: bool = False, peers=None, *, registry_view: bool = True, registry_day: bool = True) -> dict:
    """本周花费进度：`{pace, week_pct, frac, since, week_start, week_cost_usd, budget_usd, estimated, pool}`。
    `pace` = 已花占周额度的比例 ÷ 这段额度已过时间的比例。这段额度从 `since` 到下周一：`since` 是本周一（`week_window()`），
    当前计费池周中才开始计时取换池时刻（`_pace_start`）；已过时间至少算 `PACE_MIN_SEC`。
    1.0 是正好按进度花，1.1 是比进度快一成。花费与额度取 `usage_snapshot()`（有账单先用实报、按计费池过滤、
    预算优先取账单报的数、120秒缓存），与看板的预算条同一个数。取不到快照或没有周额度 → `pace` 为 None、`why` 写原因。
    实报一支的周界来自账单、估算一支来自 `week_window()`，两边按同一个周一起算（`CUTLET_WEEK_TZ`）。`pool` 是本机
    计费池（估算一支才有，认不出为None），估算一支另有 `basis`（口径指纹）。
    宿主仓库跨环境派线：配了对端白名单时按计费池合计：
    主数换成本机所在池的合计（本机 + 同池对端，`peer_cost_usd` 是同池对端之和），`pools` 是各池的合计；
    别的池的花费不加进本池，写进 `peer_why`。本机认不出池时退回不分池相加。只在两边都是估算口径、同一周时相加。
    `local` 只算本机（对端写自己快照时用，免得两台互相加进对方），另出 `by_pool`（本机本周在各池的花费，
    `week_by_pool`）与 `models`（估算一支按模型拆的当前池读数，`estimate_week_usage` 的 `cost_by_model`）。`peers` 给单测注入，签名 `(week_start, live) -> (pool_totals结果或None, 原因)`。
    出口池：主数只含账号池；按会话计费池台账分出去的出口池，`local` 时并进 `by_pool`（带该池
    `budget_usd`，本机认不出账号池时不写 `by_pool`），否则出 `route_pools`：`{pool_id: {cost_usd, local_usd,
    peer_usd, budget_usd, pct, pace, since}}`，额度取路由策略的 `weekly_budget_usd`，配了对端时合上同池对端
    （本机那份经 `live.by_pool` 传给 `pool_totals`）。分不了池时没有 `route_pools`、`route_why` 写原因，不记0。"""
    snap = usage_snapshot() if snapshot is None else snapshot
    from remote_source import pool_provenance
    provenance = pool_provenance(snap.get("pool_provenance")) if snap else _pool_diagnostics()
    if not snap:
        empty = {"pace": None, "why": "取不到本周花费", "pool_provenance": provenance}
        return _registry_billing(empty, {}, time.time() if now is None else now, include_day=registry_day) if registry_view and not local else empty
    fallback = snap.get("budget_source") == "fallback"
    pct = None if fallback else snap.get("week_pct")
    budget = None if fallback else snap.get("budget_usd")
    # 上限未知只影响占比与进度，不应丢弃已知花费或其他池的独立预算。
    has_pct = isinstance(pct, (int, float))
    week_start, _tz = week_window()
    start = _pace_start(week_start, snap)
    t = time.time() if now is None else now
    period = week_start + 7 * 86400 - start
    frac = min(1.0, max(PACE_MIN_SEC, t - start) / period) if period > 0 else 1.0
    est = bool(snap.get("estimated"))
    pool = (snap.get("pool") or None) if est else None
    out = {"pace": round(pct / 100 / frac, 3) if has_pct else None, "week_pct": pct, "frac": round(frac, 3), "since": round(start),
           "week_start": round(week_start), "week_cost_usd": snap.get("week_cost_usd"),
           "budget_usd": budget, "budget_source": snap.get("budget_source"), "estimated": est, "pool": pool,
           "pool_provenance": provenance}
    if not has_pct:
        out["why"] = "没有周额度"
    if est:
        out["basis"] = _basis(snap)
    route, route_why = _route_local(snap, week_start)   # 实报一支（外部账单插件）也分：出口池花费不在本机账单里
    if route_why:
        out["route_why"] = route_why
    # 账号那一支的池：认得出就是 `pool`；认不出时relay逐笔分账给的 `est_account_pool`。只进计费视图，
    # `pool`、`by_pool` 与 `?` 不分池合计都不变
    # 实报一支（外部账单插件或门户读数）同样取：relay日志认出的账号池，缺了计费视图会把整笔实报账单记成未归属、顶栏不画账号池
    acct = pool or (snap.get("est_account_pool") or None)
    unatt = snap.get("est_unattributed") if est and isinstance(snap.get("est_unattributed"), dict) else None

    def _with_route(acc):
        for p, v in (route or {}).items():
            old = acc.get(p)
            acc[p] = {"cost_usd": round(v["cost_usd"] + float((old or {}).get("cost_usd") or 0), 2),
                      "since": min(v["since"], (old or {}).get("since") or v["since"]), "budget_usd": v["budget_usd"]}
        return acc
    if local:
        if unatt is not None:
            out["unattributed"] = unatt
        if pool:
            out["by_pool"] = _with_route(week_by_pool(snap, week_start, now=t)
                                         or {pool: {"cost_usd": snap.get("week_cost_usd"), "since": round(start)}})
        elif est:
            # 认不出账号池（本机经relay走出口时网关地址是127.0.0.1）：拆分写进只给计费视图读的键，`?` 是认不出的账号
            # 那一支；不写 `by_pool`，否则对端把本机拆进各池，派线读的 `?` 合计会跟着变
            out["billing_by_pool"] = _with_route(
                {acct or "?": {"cost_usd": snap.get("week_cost_usd"), "since": round(start)}})
        # 按模型拆（0.63.2起）：对端看板在这台那一行的悬停里列，各项加起来等于 `week_cost_usd`
        models = snap.get("est_cost_by_model") if est else None
        if isinstance(models, dict) and models:
            out["models"] = models
        return out
    live = {"pool": pool, "cost_usd": snap.get("week_cost_usd"), "since": round(start), "estimated": est}
    if route:
        live["by_pool"] = route
    live["account_pool"] = acct if not pool else None
    live["unattributed"] = unatt
    try:
        if peers is None:
            from remote_source import pool_week
            peers = lambda ws, lv: pool_week(ws, lv, billing=True, billing_budget=budget)  # noqa: E731 —— 计费视图只在这里要
        res, why = peers(week_start, live)
    except Exception as e:  # noqa: BLE001 —— 读不了对端照旧只算本机
        res, why = None, f"读不了对端环境文件：{type(e).__name__}"
    if fallback and res:
        # 旧对端可能仍把兜底值作为预算发来。账号上限以本人可信来源为准；出口池保留独立额度。
        def without_fallback(pools):
            return {p: v if p.startswith("route:") else {**v, "budget_usd": None, "pct": None, "pace": None}
                    for p, v in (pools or {}).items()}
        res = {**res, "pools": without_fallback(res.get("pools"))}
        if isinstance(res.get("billing"), dict) and isinstance(res["billing"].get("pools"), dict):
            res["billing"] = {**res["billing"], "pools": without_fallback(res["billing"]["pools"])}
    pools = (res or {}).get("pools") or {}
    key = (res or {}).get("pool") or "?"
    main = pools.get(key)
    notes = [why] if why else []
    if main and main.get("peer_usd"):
        if fallback:
            out.update(week_cost_usd=round(main["cost_usd"], 2), peer_cost_usd=main["peer_usd"])
        if isinstance(budget, (int, float)) and budget > 0:
            cost = main["cost_usd"]
            pct2 = cost / budget * 100
            since = main.get("since") or start
            per2 = week_start + 7 * 86400 - since
            frac2 = min(1.0, max(PACE_MIN_SEC, t - since) / per2) if per2 > 0 else 1.0
            out.update(pace=round(pct2 / 100 / frac2, 3), week_pct=round(pct2, 1), frac=round(frac2, 3),
                       since=round(since), week_cost_usd=round(cost, 2), peer_cost_usd=main["peer_usd"])
        else:
            notes.append("本机没有周额度，对端花费加不进进度")
    if pools:
        out["pools"] = pools
        from remote_source import pool_label
        for p, v in pools.items():
            if p != key and v.get("cost_usd"):
                notes.append(f"{pool_label(p)}池约${v['cost_usd']:g}不计入本池")
    if route is not None:
        out["route_pools"] = {}
        for p, v in route.items():
            tot = pools.get(p) or {}
            cost = float(tot["cost_usd"]) if isinstance(tot.get("cost_usd"), (int, float)) else v["cost_usd"]
            since = max(week_start, float(tot.get("since") or v["since"]))
            pct2, pace2 = _period_pace(cost, v["budget_usd"], since, week_start, t)
            out["route_pools"][p] = {"cost_usd": round(cost, 2), "local_usd": v["cost_usd"],
                                     "peer_usd": float(tot.get("peer_usd") or 0.0), "budget_usd": v["budget_usd"],
                                     "pct": pct2, "pace": pace2, "since": round(since)}
    if notes:
        out["peer_why"] = "；".join(dict.fromkeys(n for n in notes if n))
    # 计费视图：每池只在池内求和、未归属单列，给界面画顶栏与各环境；派线不读它
    if isinstance((res or {}).get("billing"), dict):
        out["billing"] = res["billing"]
        # 本机分池的原因（relay日志读不了、解析器旧等）随计费视图给顶栏悬停：两个池的数为什么是这样，界面上要看得到
        if route_why and not res["billing"].get("error"):
            out["billing"] = {**res["billing"], "why": [w for w in route_why.split("；") if w]}
    return _registry_billing(out, snap, t, peers, include_day=registry_day) if registry_view else out


DAY_SEC = 86400
POOL_DAY_TTL = 60   # `--pool-day` 的缓存秒数：同一分钟内的并发起线只扫一次当日记录


def days_left_of(now: "float | None" = None, *, week_start=None) -> int:
    """本周还剩几天（含今天）：周窗起点那天是7，周日是1。选池的日额度 = 今天起点时剩余周额度 ÷ 它（周一正好是周额度/7）。"""
    wk = week_window()[0] if week_start is None else week_start
    t = time.time() if now is None else now
    return 7 - min(6, max(0, int((t - wk) // DAY_SEC)))


def day_start_of(now: "float | None" = None, *, week_start=None) -> float:
    """「今日」的起点：旧模式沿用week_window；登记表调用方显式传入北京时间周一08:00的周界。
    从周窗起点每满24小时一天，与周额度同一把尺子，
    七天正好铺满一周，日额度即周额度/7。"""
    wk = week_window()[0] if week_start is None else week_start
    t = time.time() if now is None else now
    return wk + max(0, int((t - wk) // DAY_SEC)) * DAY_SEC


def day_pools(now: "float | None" = None) -> dict:
    """今日各池花费 `{day_start, usd: {池: 美元}}`：分池规则就是 `pool_of`（与周估算同一处），美元是网关口径目录价乘K
    （与 `estimate_week_usage` 的出口池一支同口径）。`?`（未归属）并进账号池，多报账号池，与「`?` 仍留在主数」同方向。
    账号池键是 `"account"`。取不到记录时各池为0（今天确实没花）。"""
    t = time.time() if now is None else now
    start = day_start_of(t, week_start=registry_week_start(t) if _registry_enabled() else None)
    ledger = _route_ledger()
    rows = (ledger or {}).get("rows") or {}
    relay = _relay_index()
    rids = (relay or {}).get("ids") or {}
    starts = (relay or {}).get("starts") or []
    seen: dict = {}
    by_pool: dict = {}
    pool_starts = _registry_pool_starts()
    for rec in iter_usage_records(start):
        if rec["model"] == "<synthetic>":
            continue
        rid = rec.get("request_id")
        if rid and rid in seen:
            pool = seen[rid]
        else:
            pool = pool_of(rec, rids, rows, ledger, starts)
            if rid:
                seen[rid] = pool
        if rec["ts"] >= pool_starts.get(pool, start):
            by_pool.setdefault("account" if pool in ("", "?") else pool, []).append(rec)
    k = cost_k()
    usd = {p: round(sum(price_of(r, gateway=True) for r in merge_requests(recs)) * k, 2)
           for p, recs in by_pool.items()}
    usd.setdefault("account", 0.0)
    return {"day_start": round(start), "usd": usd}


def _pool_day_path() -> str:
    base, ext = os.path.splitext(_USAGE_CACHE)
    return f"{base}-pool-day{ext}"


def pool_day(now: "float | None" = None) -> dict:
    """`--pool-day` 的输出，给模型路由的选池判据：
    `{day_start, days_left, at, pools: {池: {day_usd, week_pct, budget_usd}}}`，账号池键 `account`、出口池键是它的池ID。
    周占比与预算取 `week_pace()`（含同池对端合计，与看板同一个数）；今日花费取 `day_pools()`。
    读不全时 `pools` 里缺项，另给 `why`，调用方按「读数不可用」处理，不当0；周窗切换后最初 `WEEK_ROLL_STALE_SECONDS` 秒周占比记None（见下）。结果缓存 `POOL_DAY_TTL` 秒，缓存缺失时
    文件锁让并发调用只算一次。"""
    t = time.time() if now is None else now
    registered = _registry_enabled()
    wk = registry_week_start(t) if registered else week_window()[0]
    start = day_start_of(t, week_start=wk)
    path = _pool_day_path()

    def cached():
        try:
            with open(path, encoding="utf-8") as fh:
                c = json.load(fh)
            if c.get("day_start") == round(start) and 0 <= t - float(c.get("at") or 0) < POOL_DAY_TTL \
                    and isinstance(c.get("pools"), dict):
                return c
        except Exception:  # noqa: BLE001 —— 缓存坏了就重算
            pass
        return None

    got = cached()
    if got:
        return got
    lock = None
    try:
        import fcntl
        os.makedirs(os.path.dirname(path), exist_ok=True)
        lock = open(path + ".lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX)
        got = cached()
        if got:
            return got
    except Exception:  # noqa: BLE001 —— 拿不到锁不挡读数，各算各的
        pass
    try:
        day = day_pools(t)
        pace = week_pace(now=t, registry_view=registered, registry_day=False)
        pools = {"account": {"day_usd": day["usd"].get("account", 0.0), "week_pct": pace.get("week_pct"),
                             "budget_usd": pace.get("budget_usd")}}
        legacy = pace.get("route_pools") or {}
        billed = (pace.get("billing") or {}).get("pools", {}) if registered else {}

        def floor_or_legacy(v, old):
            # 登记表金额未知时选池仍要满池判据：对端读不到的池取 max(本机固定周期下界, 旧周界读数)；
            # 账号池实报账单周期核不了时退回旧周界读数（合并前的行为）；台账缺项等其余未知仍记None，选池跳过
            got = [x for x in (v.get("floor_pct"), old) if type(x) in (int, float)]
            return max(got) if got else None
        if registered:
            acct_pct = (pace.get("billing") or {}).get("account_week_pct")
            acct = billed.get("account") or {}
            pools["account"]["week_pct"] = acct_pct if acct_pct is not None else floor_or_legacy(acct, pace.get("week_pct"))
        for p, v in (billed if registered else legacy).items():
            if p == "account":
                continue
            pct = v.get("pct")
            if pct is None and registered and v.get("partial"):
                pct = floor_or_legacy(v, (legacy.get(p) or {}).get("pct"))
            pools[p] = {"day_usd": day["usd"].get(p, 0.0), "week_pct": pct, "budget_usd": v.get("budget_usd")}
        out = {"day_start": day["day_start"], "days_left": days_left_of(t, week_start=wk), "at": round(t, 3), "pools": pools}
        why = pace.get("route_why") or pace.get("why")
        if t - wk < WEEK_ROLL_STALE_SECONDS:
            # 周窗刚切换：`week_pace` 读的快照缓存只按修改时间判新鲜（`_USAGE_TTL`），这几分钟里的周占比可能还是上周末的
            # 数，上周末到过满池线的池会被误判满。宁可记读不到（调用方按 `balance` 判法选择可用池），也不拿旧数判满。
            for v in pools.values():
                v["week_pct"] = None
            why = why or "周窗刚切换，周占比读数可能还是上周的"
        if why:
            out["why"] = why
        try:
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(out, fh, ensure_ascii=False)
            os.replace(tmp, path)
        except OSError:
            pass
        return out
    finally:
        if lock:
            lock.close()


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--selftest", action="store_true",
                    help="跑边车发现自测（Workflow 深层 agent 必须算进成本），输出 PASS/FAIL")
    ap.add_argument("--pace", action="store_true",
                    help="打印本周花费进度一行JSON（week_pace()；hub spawn-session 起会话前限时调它）")
    ap.add_argument("--pool-day", action="store_true",
                    help="打印各池今日花费与周占比一行JSON（pool_day()；hub tools/model_route.py 给新会话选池时限时调它）")
    ap.add_argument("--local", action="store_true",
                    help="与 --pace 合用：只算本环境，不加对端环境文件里的花费（宿主写环境快照时用）")
    _args = ap.parse_args()
    if _args.selftest:
        raise SystemExit(_selftest())
    if _args.pool_day:
        try:
            out = json.dumps(pool_day(), ensure_ascii=False)
        except Exception as e:  # noqa: BLE001 —— 读不出来也要给调用方一行能解析的JSON
            out = json.dumps({"pools": {}, "why": f"{type(e).__name__}: {e}"}, ensure_ascii=False)
        try:
            print(out, flush=True)
        except BrokenPipeError:
            os._exit(0)
        raise SystemExit(0)
    if _args.pace:
        out = json.dumps(week_pace(local=_args.local), ensure_ascii=False)   # 缓存在 usage_snapshot 里已写好，打印在最后
        try:
            print(out, flush=True)
        except BrokenPipeError:   # spawn-session 限时2秒取它，超时就不读了；这时缓存已写好，打印失败不算错
            os._exit(0)           # 不走正常退出：解释器收尾时再刷一次stdout会再报一次
        raise SystemExit(0)

    # 无参数：打印三个数据源（原行为）
    print("=== proc_map ===")
    for sid, m in proc_map().items():
        print(f"  {sid[:8]}  {m['rss_mb']:.0f}MB  {m['cpu_pct']}%  {m['etime']}")
    print("=== wsl_stats ===")
    print(" ", wsl_stats())
    print("=== usage_snapshot ===")
    print(" ", usage_snapshot())
