#!/usr/bin/env python3
"""对外线上契约 —— 「哪些字段可以离开这台机器」的唯一定义处。

## 它为什么存在

鸡排哥有**不止一个**把会话状态送出本机的消费者：

    VSCode 扩展的多环境看板 本机用 ona CLI 进各环境取数，合进一张表（拉）
                              ← 与本模块同批进 upstream，是今天唯一**接线了**的消费者
    status_server.py 容器里起 HTTP，ssh -R 反向隧道到本机桌面宠物（推）
                              ← 已于 2026-09-28 合入（`37d1a76e3`），本笔把它接上来

两边**各写了一份白名单**，而且是各自独立想到「要有白名单」这件事的。
这不是重复劳动的问题 —— 是**同一个字段在两处可以漂成两个意思**的问题。
本仓已经栽过一次同型：实心/空心圆点的规则三个渲染器各写一份，
三处注释都写着同一句话，规则却已经不一致（`cold` 在一处压倒一切、在另一处根本不存在）。

⇒ 本模块把「字段清单 + 每个字段凭什么可以出境 + 出境前必须过的断言」收成一份。
**它不统一取数方式，也不统一 payload 的外层形状** —— 推和拉各有各的适用场景，
外层形状则由各自的消费者定。它只统一**行的字段语义**，那是唯一两边非一致不可的东西。

## 三个概念

- **注册表 `WIRE_FIELDS`**：字段 → 它凭什么可以离开这台机器。
  只有登记在册的字段才允许出境。加一个字段 = 改对外契约 = 要在这里写清理由。
- **档位 `PROFILES`**：一个消费者取注册表的哪个子集。
  不同消费者需要的东西不一样，**强行让所有消费者收同一批字段 = 让不需要的那些
  白白出境**，那与白名单的初衷相反。
- **断言 `check_rows()`**：出境前跑一遍，多一个键就炸。
  **宁可 500 也不要静默把 prompt 正文送出去** —— 这条是 的 status_server
  先立的，这里只是把它提升成所有消费者共用的一道。

## 刻意不做的事

**不改 `--json-full`。** 主契约（`session_state.contract()`）管的是本机进程间那份
55 字段全量（0.9.0 加了 CLI 会话注册表的四个 `cli_*` 与 `pending_interactive`，0.10.0 加了
`in_host` 与 `cli_holder`）；本模块管的是
**出境**那一小撮。
⚠️ 别把主契约读成「不出境」—— 多环境看板远端跑的就是 `--json-full`，**那 55 字段整份跨机**，
`extension.ts` 的 `scrub()` 是到岸之后才裁。本模块定义的是「哪些字段**应当**可以出境」，
**不是一道拦在传输前的闸**（同一件事写在 `extension.ts` 的「【合规】」那段与合规台账的 cutlet-bro 行）。
两者是包含关系不是竞争关系，混成一个会让「出境面」这件事失去焦点。

**`cost_usd` 不进任何档位。** 它是 v0.8.0给主契约新加的第 48 个字段，
由 `session_board._enrich_cost()` 拿**本机**那份价目表（`system_metrics` 的
`usage_snapshot()["est_by_session"]`）算出来。跨机之后它就是「用 A 机的目录价去标 B 机的
会话」—— 与 `ctx_tokens`/`ctx_pct`（上下文窗口口径本机 ≈1M、远端多为 ≈200k）、
`cpu_pct`/`rss_mb` 同属**跨机不可比**那一类，不是「敏感」那一类。
所以远端行那一格**留空，连 `—` 都不给**：`—` 在本机行读作「本周没有计费记录」，
放到远端行上是假话。对应的渲染侧写在 `extension.ts` 的 `costCell`。

**`bucket` 这个名字在本模块里不存在。** 主契约的 `bucket` 是
`busy`/`ready`/`done` 三档（`session_state.CONTRACT_BUCKETS`）；
桌面小工具关心的 `await_perm`/`takeover` 是**另一根轴**（「哪一类需要你来」）。
两者撞名会造成正是本模块要防的那种静默漂移，故后者叫 `NOTIFY_SECTIONS`。
"""
from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from session_state import await_perm_ts  # noqa: E402

# ⚠️ **这里刻意没有 `WIRE_VERSION`。** 初稿写了一个，然后发现它没有任何消费者：
# 不进 payload、没有任何断言看它、bump 它不产生任何可观察效果 —— 正是本文件的
# `test_no_registered_field_is_dead` 在禁止的那种「挂着没人用、下一个人看到就当依据」。
# 版本号要等到**某个 payload 真的带着它出境**、消费者真的据此分支时再加，
# 那时它才有意义，也才有东西可以测。
#
# ── 注册表：字段 → 它凭什么可以离开这台机器 ──────────────────────────────
#
# 这些理由不是注释，是这份契约的实体内容：将来有人想加字段，得先在这一栏里
# 写出一句站得住的话。写不出来，就说明那个字段不该出境。
WIRE_FIELDS: dict[str, str] = {
    "engine":
        "会话引擎的固定类别名，供新版看板区分Claude Code与Codex；不含提示词、目录或用户数据。",
    "session_id":
        "会话 UUID。消费者用它做行 key 与去重。本身不含语义，跨机也认得出是同一条。",
    "title":
        "⚠️ 敏感度最高的一个，且**必须留**——消费者要靠它认出是哪个会话。"
        "无名会话的 title 就是首句 prompt 的前若干字（看板自己钉上去的），"
        "所以这个契约最多泄到那个粒度，**不能再多**。"
        "整条出境面判「黄」就是因为它，别在别处再找理由。",
    "cwd":
        "工作目录绝对路径。只给需要**认项目**的消费者（桌面宠物要显示"
        "「哪个项目在等你」）。看板不需要——它靠 title + session_id 就够了，"
        "所以 board 档位刻意不含它。",
    "state":
        "取值集合就是 `session_state.CONTRACT_STATES`（**实测 9 个**）。渲染与排序主键。"
        "⚠️ 别写「11 态」—— 那是含 `RETIRED_STATES` 里 PINNED / IDLE 的历史总数，"
        "`test_contract_gate.py` 专门断言两个集合不相交，把退役态当合法值收会静默出错。",
    "awaiting_user":
        "布尔，「是不是在等人」。排序第二键；也是消费者决定要不要提醒的判据。",
    "waiting_sec":
        "已经等了多少秒，**在产出侧算好**。跨机的关键设计：两台机器的时钟不必一致，"
        "消费者拿到的是一个纯时长、不需要知道产出侧的 now 是几点。",
    "real_state":
        "teammate overlay 之前的真实态。消费者要区分「它自己停了」和"
        "「它的队友还在跑所以显示成 RUN」时用。",
    "bucket":
        "主契约的三档 `busy`/`ready`/`done`，后端算好的。"
        "**前端不许自己从 state 推** —— 推法变过，推错的那次是静默的。",
    "cold":
        "保留字段，恒为false。后端的冷标记0.65.0删除（并入扩展的「久未动」段），"
        "字段留着是为了不改小屏协议；消费者别拿它做判断，也别用 mtime 自己推。",
    "live":
        "权威的「在不在跑」。⚠️ 不要拿 pid 替代：CLI 会话注册表里没有、命令行又不带 "
        "`--resume` 的会话（老 CLI 新开的）pid 恒为 0，拿它当判据会把活会话显示成「进程已退出」。",
    "mtime":
        "最后活动时间戳（秒）。排序第三键。"
        "⚠️ 跨机比较它是有风险的（时钟），要「等了多久」请用 waiting_sec。",
}

# ── 档位：一个消费者取注册表的哪个子集 ────────────────────────────────────
#
# ⚠️ **两档被守的方式不一样，别把它们当成一回事**：
#   · `notify` 两层都有：一条**逐字段的元组断言**钉着一份内联副本（改坏必红），
# 外加 6 条打在**真消费者** `status_server.py` 上的端到端用例（合入后补的，
#     其中两条专钉「调用方真的调了闸」与「带着真数据调的」）。
#   · `board-engine`（旧board加engine）由与 TS 侧 `scrub()` 的**交叉校验**钉着
#     （`test_contract_gate.py::test_board_profile_matches_the_ts_scrub_whitelist`），
#     那是真消费者，对账拿得到比较对象。
#
# ⚠️ **下面这段旧话已被推翻，留着是为了让人看懂它错在哪**：2026-09-24 那版注释写
# 「board 不是冻结的，守它的只有三条侧面断言，**改 board 档位没有机器拦你**」——
# 当时成立（那份 TS 还没进 upstream，交叉校验做不了）。**本笔把 TS 一并带进来之后
# 就不成立了**：2026-09-25 实测，往 `WIRE_FIELDS` 注册 `first_prompt` 再塞进 board 档，
# 对账那条与它的四路变异阴性对照**同时红**（具体红几条随注入写法而异，别当常数抄）。
# ⇒ 现在两档都有机器拦。
PROFILES: dict[str, tuple[str, ...]] = {
    # 桌面小工具 / 宠物：只回答「谁在等你、等了多久、哪个项目」。
    # 这一档的六个字段与 落地时的 `_FIELDS` **逐字相同**，
    # 不是巧合也不是将就 —— 那六个就是这个用途的最小集，动它要有新理由。
    #
    # ⚠️ **这一档曾经是「知情的例外」—— 立契约时它还没有生产消费者**（本模块别处奉行
    # 「无消费者 = 死条目」，所以没有 WIRE_VERSION）。当时留它的理由是：契约先立、
    # 消费者后接，才谈得上「在契约之上建」。 于 2026-09-28 合入后前提消失，
    # 本笔把 `status_server.py` 真接上来了 —— `_FIELDS = PROFILES["notify"]`，
    # 行由 `wire_row()` 构造，出境前调 `check_rows()`。例外就此收掉。
    # 守它的现在是两层：`test_session_wire.py` 里那份**内联的搬家前实现**（逐字段钉，
    # ⚠️ 是**逐字段 `==` 不是逐字节** —— 不比键序，而且 Python 里 `1 == True`），
    # 外加 6 条打在真消费者上的端到端用例。TODO 里还剩 2 条主动没补，列在那个文件末尾。
    "notify": ("session_id", "title", "cwd", "state", "waiting_sec", "awaiting_user"),

    # 整张看板：要渲染一行、要排序、要折叠，但**不认项目路径**。
    # 与 VSCode 扩展多环境看板 `extension.ts` 里 `scrub()` 那份白名单**同源**，
    # 两边由 `test_contract_gate.py` 的交叉校验钉住（那份 TS 与本模块同批进 upstream，
    # 所以这道闸今天就有比较对象，不会恒绿）。
    #
    # ⚠️ 初稿这里还有一个 `waiting_sec`，**是死字段**：`extension.ts` 全文对它
    # 零引用（看板的「活动」列走 `mtime` → `ago()`）。交叉校验刚接上就逮到了它 ——
    # 这正是「档位不能凭想象列」的一个实例：多列一个字段 = 白白多一份出境。
    # 它在 notify 档里是活的（桌面宠物要显示「等了多久」），两档因此不同，不是笔误。
    "board": ("session_id", "title", "state", "awaiting_user",
              "real_state", "bucket", "cold", "live", "mtime"),
}
# 新版看板需要引擎标识；旧board与notify的字段集保持不变。
# 0.65.0起新版看板不再读 `cold`（冷标记并入「久未动」段），这一档不带它；
# 旧board与notify照旧带、恒为false，不改小屏协议。
PROFILES["board-engine"] = (*(f for f in PROFILES["board"] if f != "cold"), "engine")

# 契约保证是布尔的字段。**只强制布尔，不强制字符串和数字**，这是有取舍的：
#   · `bool(x)` 是全域的，把 1 / 0 归一成 true / false 只会让线上表示更规整；
#     不归一的话，`SessionInfo` 哪天把 `awaiting_user` 填成 1，JSON 里就从
#     `true` 变成 `1`，而消费者那边 `=== true` 会静默变假。
#   · 反过来 `str(x)` **会掩盖 bug**：`None` 变成字符串 "None"，看起来像个正常值，
#     比直接炸难查得多。所以字符串字段一律原样透传，坏了就让它坏得明显。
WIRE_BOOLS = frozenset({"awaiting_user", "cold", "live"})

# 「哪一类需要你来」。注意这**不是**主契约的 bucket（见模块 docstring）。
# 值是 state 名的元组，留元组而不是单值是因为将来可能有第二个 state 归进同一段
# （例如 INTERRUPTED 也算「该你接管」），那时候只改这里。
NOTIFY_SECTIONS: dict[str, tuple[str, ...]] = {
    "await_perm": ("AWAIT_PERM",),
    "takeover": ("TAKEOVER",),
}


def compute_waiting_sec(s, now: float) -> int:
    """已经等了多久。**在产出侧算**，见 WIRE_FIELDS["waiting_sec"]。

    在等你的会话单独走一条：它们的 `mtime` 是 transcript 最后被写的时间，而人真正开始等
    是从**弹窗出来**那一刻起算的，两者可以差很远。
    - CLI 会话注册表说 waiting：用它改 status 的时刻 `cli_status_ts`（秒，已从毫秒换算）。
    - 否则 AWAIT_PERM 用 hook 标记的落标时刻（秒，**别 ×1000**），但**只认不早于 transcript
      末条的标记**（与 `eeg_reclassify` 提升 AWAIT_PERM 同一条 `marker_ts >= mtime`）：同一轮
      早先那次授权留下的旧标记（15 分钟 TTL，只在 Stop 清）会把等待时长算长、把「等最久」
      的排序排错。拿不到就退回 mtime。

    夹到 0 以上：时钟回拨或 ts 比 now 新时不要吐负数，消费者那边常常直接
    格式化成「等了 -3 秒」。
    """
    if s.cli_status == "waiting" and s.cli_status_ts:
        base = s.cli_status_ts
    elif s.state == "AWAIT_PERM":
        ts = await_perm_ts(s.session_id)
        base = ts if ts and ts >= s.mtime else s.mtime
    else:
        base = s.mtime
    return max(0, int(now - base))


def wire_row(s, now: float, profile: str = "notify") -> dict:
    """SessionInfo → 可出境的 dict。

    **构造一个新对象，永远不要「从原对象上删字段」**：SessionInfo 多出一个字段时，
    「删法」会让它直接漏进来，而「拷法」不会。
    这条与 VSCode 扩展那边的 `scrub()` 是同一条纪律。

    ⚠️ 这不再是假想：本 PR 在途期间 main 就加了第 48 个字段 `cost_usd`，
    而拷法下它一声不响地没出现在任何档位里 —— 这正是想要的默认。要让它出境得**显式**
    往 `WIRE_FIELDS` 加一行并写出理由，不是忘了删就自动跟着走。
    """
    row: dict = {}
    for name in _profile_fields(profile):
        if name == "waiting_sec":
            row[name] = compute_waiting_sec(s, now)
        elif name in WIRE_BOOLS:
            row[name] = bool(getattr(s, name, False))   # cold 已无来源，恒为false（见 WIRE_FIELDS）
        else:
            row[name] = getattr(s, name)
    return row


def check_rows(rows, profile: str) -> None:
    """出境前的断言。多一个键就炸 —— 宁可 500 也不要静默把 prompt 正文送出去。

    **少**一个键也炸：档位是契约，缺字段的行会让消费者拿到 `undefined` 并
    静默渲染成空白，那比 500 难查得多。
    """
    want = set(_profile_fields(profile))
    for i, row in enumerate(rows):
        got = set(row)
        if got != want:
            extra = sorted(got - want)
            missing = sorted(want - got)
            raise AssertionError(
                f"第 {i} 行不符合档位 {profile!r}："
                f"多出 {extra}、缺少 {missing}")


# 候选 CLI，按优先级。`ona` 是新名、`gitpod` 是旧名，容器里两个都可能只有其一。
ENV_CLIS = ("ona", "gitpod")


def env_probe_budget(names=None) -> "tuple[list[str], float]":
    """`describe_env()` 要试哪几个 CLI，以及每个分到多少秒。

    拆出来单独一个函数是为了能测 —— 下面那个真去 `subprocess.run` 的函数没法在
    单元测试里跑。

    **总预算恒定 10 秒**，与只有一个 CLI 时相同。2026-09-24 对抗复核实测：初版
    无条件依次试 `ona` 和 `gitpod`、各给 10 秒，两个都挂住时首次探测要 **20 秒**
    （基线 10 秒）。而 `_ENV` 是第一个 `/status` 请求才算的、又没有锁，桌面小工具
    10 秒一轮 ⇒ 那 20 秒里每一轮都各自去起两个子进程。⇒ 分预算，不加预算。

    `shutil.which` 先筛一道：装了哪个就只试哪个，一个都没装就不起进程。

    ⚠️ `names` 这个形参是**为了可测**才留的，不是给调用方用的。第 2 轮对抗复核 P2-E
    实测：本机只装了 `ona`、CI runner 两个都没装 ⇒ 「总预算不许随 CLI 个数增长」
    那条断言在任何真实环境里都取不到「两个都装」这一格，**在 CI 上是恒真的空转**。
    """
    cands = [c for c in (names or ENV_CLIS) if shutil.which(c)]
    return cands, 10.0 / max(1, len(cands))


def describe_env() -> dict:
    """「你现在看的是哪个环境」。

    多环境并存时消费者那头常常只连得上其中一个，不显示身份就会看错环境 ——
    cookie-bridge 真出过这事（`receiver/ona_identity.py` 的 docstring 记着）。

    这里刻意**不去解平台令牌**：那套逻辑是 cookie-bridge 的，复制过来就是 SSOT 双写，
    跨 demo import 又要靠猜路径。对「让人一眼看出看错了」这个用途，主机名 + 环境名
    比环境 UUID 更管用，而且零依赖。CLI 在手就再补一个名字，best-effort。

    
    """
    out = {"host": socket.gethostname(), "name": ""}
    cands, per = env_probe_budget()
    for cli in cands:
        try:
            r = subprocess.run([cli, "environment", "get", "-f", "name",
                                "--timeout", f"{max(1, int(per * 0.8))}s"],
                               capture_output=True, text=True, timeout=per)
            if r.returncode == 0 and r.stdout.strip():
                out["name"] = r.stdout.strip()
                break
        except (OSError, subprocess.SubprocessError):
            continue
    return out


def split_sections(sessions, now: float, profile: str = "notify") -> dict:
    """按 NOTIFY_SECTIONS 把会话分段，**`notify` 档下**每段内等得最久的在前。

    排序键取 `waiting_sec` 而不是 `-mtime`：这个消费者的排序意义就是
    「谁等得最久」，而 mtime 在 AWAIT_PERM 那一类上根本不代表开始等的时刻。

    ⚠️ **`board` 档下不排序，这是已知行为不是 bug** —— 那一档没有 `waiting_sec`
    （它的排序在消费者侧按 `mtime` 做），于是下面的 `.get(..., 0)` 全取到 0，
    排序退化成无操作。2026-09-25 第 3 轮独立对抗复核实测：三条 AWAIT_PERM 会话
    在 `notify` 档下按等待时长正确排序，在 `board` 档下原样保持输入序。
    没有把它改成「未知档位直接炸」，是因为分段本身对 board 档仍然有意义；
    但**别再往上面那句承诺里加「所有档位」**，那句话对 board 不成立。
    """
    out: dict[str, list] = {}
    for section, states in NOTIFY_SECTIONS.items():
        rows = [wire_row(s, now, profile) for s in sessions if s.state in states]
        rows.sort(key=lambda r: -r.get("waiting_sec", 0))
        out[section] = rows
    return out


def _profile_fields(profile: str) -> tuple[str, ...]:
    """档位名 → 字段元组。未知档位**直接炸**，不回落到某个默认档。

    回落是这里最危险的写法：拼错档位名会静默拿到另一档的字段集，
    而两档的差别恰恰是「cwd 出不出境」。
    """
    try:
        return PROFILES[profile]
    except KeyError:
        raise KeyError(
            f"未知档位 {profile!r}，已登记的只有 {sorted(PROFILES)}") from None


# 谁在守着这两档（改档位之前先看这里）：
#
#   board-engine   ✅ `test_contract_gate.py::test_board_profile_matches_the_ts_scrub_whitelist`
#              拿 `extension.ts` 里 `scrub()` 的键集逐一对账。那份 TS 与本模块
#              **同批进 upstream**，所以这道闸有真的比较对象，不是恒绿。
#              （它接上的第一跑就逮到本档多了个 `waiting_sec`，见上面那段注释。）
#
#   notify  两层：`test_session_wire.py` 里那份内联的搬家前实现（副本，逐字段 `==`），
#              外加 6 条打在真消费者 `status_server.py` 上的端到端用例
# 。⚠️ 那 6 条刻意覆盖三个不同形状：
#              闸有牙 ≠ 调用方调了它 ≠ 调用方带着真数据调了它 —— 三轮复核里各犯过一次。
#              TODO 里还有 2 条是**主动**没补的，清单在那个文件末尾，别当成已补。
#
# 判例（写新交叉校验时照这个抄）：`test_contract_gate.py` 里已有的
# `_STR` ↔ `STR` 与 `_STATE_ORDER` ↔ `STATE_ORDER` 两道。
