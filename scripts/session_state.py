#!/usr/bin/env python3
"""session-board 状态判断 SSOT —— 扫一个 Claude Code transcript，判断会话当前状态。

被 session_board.py（看板）和 session_toast_hook.py（toast hook）共享 import，
状态机只在这里实现一次。

判定逻辑（逐行读 transcript，保留最后一条 user/assistant 消息再判断）：
- assistant + 末项 tool_use，mtime 在 idle 阈值内 → RUN（运行中）
- assistant + 末项 tool_use，mtime 超过 idle 阈值     → STALLED（疑似卡住，可能卡在工具权限等授权）
- assistant + 末项 text                              → TAKEOVER（停下等你接管）
- user + 首项 tool_result                            → RUN（工具结果刚回传，agent 在消费）
  · 其中那条 tool_result 是「权限交互被 AbortError 打断」→ AWAIT_PERM（在 scan_session 里改判）
- user + 本地命令回显（`<local-command-stdout>`）      → TAKEOVER（/compact、/model 跑完，没有轮次要跑）
- user 其他                                          → PENDING（你刚发话待应答）

固有局限：transcript 末条是 assistant+tool_use 时，分不清"正在跑工具"还是"卡在工具
权限等你授权"——两者末条完全一样，权限 prompt 不产生新 transcript 行。看板只能用
mtime 近似（超 idle 标 STALLED）。精确的权限等待信号靠 Notification hook 推送。

不用 64KB tail 截断读：实测单行 JSON 最大可达 ~600KB（大 tool_use 参数），固定尾读会
截断大行致解析失败。改逐行读全文件（窗口内 ~10 个文件实测 0.35s，可接受）。
"""
from __future__ import annotations

from cutlet_models import bucket_for, sort_values

import glob
import hashlib
import json
import os
import re
import shutil
import time
import unicodedata
import uuid
from dataclasses import dataclass, asdict, field
from datetime import datetime

# Claude Code 的配置根。**必须认 `CLAUDE_CONFIG_DIR`，不能写死 `~/.claude`** ——
# 这个环境变量一设，Claude Code 就把 transcript 全写进 `$CLAUDE_CONFIG_DIR/projects`，
# `~/.claude/projects` 从那一刻起【停止更新但仍然存在】。写死的后果不是报错而是
# **读到一棵冻住的旧树**：看板照常出行、预算照常出数，只是全部停在切换那一刻，
# force 刷新也一样（数据源本身不动）。2026-09-12 实测：旧树最后写入 9/8 16:19、
# 新树已到 9/12，面板的 wk token 数四天没变过一位。
#
# 【fail 方向】没设 → 回落 `~/.claude`（绝大多数人的情况，行为不变）；
# 设了但指向不存在的目录 → 照样用它，让 glob 自然扫出 0 个会话。
# **刻意不做「哪棵树新用哪棵」的自动择优**：那会让看板在两棵树之间随机漂移，
# 而且 Claude Code 自己只认 env 那一棵 —— 旧树里的会话它根本 resume 不了，
# 列出来只是一排点不动的死行。口径必须跟 Claude Code 完全一致，不能自作聪明。
_CLAUDE_HOME = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
PROJECTS_DIR = os.path.join(_CLAUDE_HOME, "projects")
PROJECTS_GLOB = os.path.join(PROJECTS_DIR, "*", "*.jsonl")
# 删除会话 = 移到回收站（可逆，Claude Code 不再扫到）。不真 rm。
TRASH_DIR = os.path.join(PROJECTS_DIR, ".trash")

# toast 配置文件（看板 --toast 改它，hook 每次读它）。SSOT，两边 import 这个常量。
CONFIG_PATH = os.path.expanduser("~/.config/session-board/config.json")
# 默认：两类都开。配置文件不存在 / 读失败 → 用默认（默认弹，不因没配置就静默）。
_DEFAULT_TOAST = {"stop": True, "notification": True}


def load_toast_config() -> dict:
    """读 toast 开关配置。失败 fail-open 返回默认（都开）。"""
    cfg = dict(_DEFAULT_TOAST)
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        t = data.get("toast", {})
        if isinstance(t, dict):
            cfg["stop"] = bool(t.get("stop", cfg["stop"]))
            cfg["notification"] = bool(t.get("notification", cfg["notification"]))
    except Exception:
        pass  # 文件不存在 / 坏 JSON → 默认都开
    return cfg


def save_toast_config(stop: bool, notification: bool) -> None:
    """写 toast 开关配置（看板 --toast 用）。建目录 + 保留其他字段。"""
    data = {}
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        pass
    data["toast"] = {"stop": bool(stop), "notification": bool(notification)}
    os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
    with open(CONFIG_PATH, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


# —— 会话管理（改名 / 删除）——
# 写能力，与上面 custom-title 的【读】（_scan_file）成对：schema 改了两处一起修。
# 路径构造复用 PROJECTS_DIR，与 PROJECTS_GLOB 同源。live 保护不在这层（调用方负责）。

def _transcript_path(session_id: str, project_dir: str) -> str:
    """会话 transcript 绝对路径：~/.claude/projects/<project_dir>/<session_id>.jsonl。"""
    return os.path.join(PROJECTS_DIR, project_dir, f"{session_id}.jsonl")


def sessions_by_key(keys: list, idle_min: int = 30) -> tuple:
    """按 `(session_id, project_dir)` 复合键精确取会话。返回 `(命中列表, 缺失列表)`。

    缺失项形如 `{"session_id", "project_dir", "reason"}`，`reason` ∈
    `bad_key` / `not_found` / `trashed` / `empty`。**四种，别只接三种** ——
    `bad_key`（`_within_projects` 拒掉的越界键）**只在这条路径上出现**，
    走 `--json` 的调用方永远见不到它，恰恰是最需要被下游看见的那一类。
    （独立对抗复核逮到：上一版这里只列了后三种，而同一个函数体里就在产 `bad_key`。）

    ## 为什么不能复用 `iter_sessions()`

    ① **它有 `window_min` / `top` 两个默认值**（24 小时 / 15 条）。协作层一个事项底下
       绑的会话完全可能三周没动过 —— 走那条路它会**凭空消失且不报错**，正是本仓
       「绑着的会话不见了」那类事故的成因。这里按键直取，压根没有窗口的概念。
    ② **⭐ 它按 `session_id` 去重，而复合键的存在理由恰恰是不能去重。**
       `graft_session()` 是 copy 不是 move，同一个 sid 会在两个 project 目录下各留一份；
       `iter_sessions` 会按「新鲜度 + 是否主区」挑掉一份。调用方明确点名了是哪个目录的
       那一份，**替它做主挑另一份是错的**。

    ## `trashed` 必须与 `not_found` 分开

    被 `--trash` 归档的会话文件移去了 `.trash/`，按键直取自然找不到。若笼统报
    `not_found`，用户只是「清理了一下已完成的会话」，协作层那边就无从解释这几条为什么
    没了 —— 给了 `reason` 它才能如实说「有 2 个会话已归档」。
    `trash_session()` 重复删同一会话会留 `.jsonl.1` / `.jsonl.2`，所以这里用前缀匹配探。
    """
    found, missing = [], []
    trash_cache: dict = {}
    for sid, proj in keys:
        # ⚠️⚠️ 【越界检查必须排在最前面】sid 与 project_dir 都来自调用方，而它们被直接
        # 拼进文件路径。不查的话 `--sessions="x:/etc"` 或 `"x:../../.."` 能把
        # `~/.claude/projects` 之外的任意 .jsonl 读出来塞进 JSON 输出，且 `ok:true`。
        # （独立对抗复核实测:传一个绝对路径就把沙箱外文件的 cwd / first_prompt 拿走了。）
        if not _within_projects(sid, proj):
            missing.append({"session_id": sid, "project_dir": proj,
                            "reason": "bad_key"})
            continue
        path = _transcript_path(sid, proj)
        if not os.path.isfile(path):
            missing.append({"session_id": sid, "project_dir": proj,
                            "reason": "trashed" if _is_trashed(sid, proj, trash_cache)
                                      else "not_found"})
            continue
        info = scan_session(path, idle_min)
        if info is None:
            # 纯元数据空壳（新建未对话）。**不能静默丢** —— 调用方给了这个键，
            # 它有权知道「文件在、但里面一条真实消息都没有」，那与「被删了」是两回事。
            missing.append({"session_id": sid, "project_dir": proj, "reason": "empty"})
            continue
        found.append(info)
    return found, missing


def _within_projects(session_id: str, project_dir: str) -> bool:
    """这对键拼出来的路径,是不是老老实实落在 `PROJECTS_DIR` 下面的一层里。

    三件事一起挡（少一件都不够）:

    ① **绝对路径**。`os.path.join(base, "/etc")` 会把 `base` **整个丢弃** ——
       这是 `os.path.join` 的既定语义,不是 bug,但用在拼用户输入上就是任意文件读取。
    ② **`..` 回溯**。`realpath` 之后必须仍在 `PROJECTS_DIR` 之内。
    ③ **多层嵌套**。真实的 project_dir 是一层目录名（slug 把 `/` 换成了 `-`）,
       所以 `a/b` 这种带分隔符的值本身就不合法,即便它没跑出边界。
       不挡的话 `--sessions` 就成了「读 projects 下任意深度任意文件」的通道。

    `realpath` 而不是 `normpath`:后者不解符号链接,`projects/link → /etc` 照样穿出去。
    """
    if not session_id or not project_dir:
        return False
    if os.path.isabs(project_dir) or os.path.isabs(session_id):
        return False
    # 分隔符只允许出现在「project_dir 是单层目录名」这个前提被破坏的时候 —— 即不允许。
    for part in (session_id, project_dir):
        if os.sep in part or (os.altsep and os.altsep in part):
            return False
        if "\x00" in part or "\n" in part:
            return False
    base = os.path.realpath(PROJECTS_DIR)
    target = os.path.realpath(_transcript_path(session_id, project_dir))
    return target.startswith(base + os.sep)


def _is_trashed(session_id: str, project_dir: str,
                cache: "dict | None" = None) -> bool:
    """这个会话是不是被归档到 `.trash/` 了。

    `trash_session()` 同名不覆盖，第 n 次删同一个会话落成 `<sid>.jsonl.<n>`，
    所以判据不能是精确文件名（`<sid>.jsonl` 捞不到后来那几份）。
    这条口径与 `system_metrics._transcript_paths()` 里 `.trash` 那支的
    `*.jsonl*` 是同一个理由，改一处要回头核另一处。

    ⚠️ **但也不能写成裸前缀 `startswith(f"{sid}.jsonl.")`** —— 那会把
    `<sid>.jsonl.bak`、`<sid>.jsonl.orig` 这类**别人留下的无关文件**误判成
    「这个会话被归档了」，于是一条其实压根不存在的会话被报成 `trashed`，
    协作层照着它在卡片上写「已归档」。后缀必须**全是数字**（那才是
    `trash_session()` 真正会产生的形态）。

    `cache`：调用方传一个 dict 进来，按 `project_dir` 复用目录列表。
    不传就每次 `listdir` —— 实测 2000 个 missing 键 × 5000 个 trash 文件要好几秒，
    而批量取数正是「一次几百个键」的场景。
    """
    d = os.path.join(TRASH_DIR, project_dir)
    if cache is not None and project_dir in cache:
        names = cache[project_dir]
    else:
        try:
            names = os.listdir(d)
        except Exception:
            names = []
        if cache is not None:
            cache[project_dir] = names
    exact = f"{session_id}.jsonl"
    for n in names:
        if n == exact:
            return True
        if n.startswith(exact + ".") and n[len(exact) + 1:].isdigit():
            return True
    return False


def rename_session(session_id: str, project_dir: str, new_title: str,
                   source: str = "user") -> bool:
    """给会话改名：往 transcript 追加一行 custom-title。

    _scan_file 取最后一条匹配 sessionId 的 custom-title，所以追加即生效，不改旧行。
    schema 与 _scan_file 读的对齐：{type, sessionId, customTitle} 三字段（实测 5 样本一致）。
    new_title 空白 / 文件不存在 → 返回 False。

    ## `source` 是干什么的

    本函数有四类调用方，**只有 `user` 那一类代表「人的意图」**，要记进改名台账
    （`RENAMES_PATH`）好让 `defend_rename()` 后续守住它：

    - `user`：经 `session_board.py --rename` 的改名。调用方不只是看板改名按钮：`spawn-session.py`
      给编排会话补「总台：」前缀（`ensure_orch_title`）、派线认领前台会话（`_claim-tab`）、
      接力会话里 agent 手跑的改名都走这里。它们要的都是「CLI 拿旧摘要写回来时守住」；
      用户之后在官方面板 / `/rename` 里改名，由 `defend_rename()` 改认、一律取代它们
      （见台账说明「面板改名怎么认」）。
    - `heal`：`_heal_scrolled_title()` 把滑出窗口的名字补回尾部
    - `pin` ：`_pin_untitled_title()` 给无名会话钉一个派生名
    - `defend`：`defend_rename()` 自己的追写 —— **绝不能再记一次台账**，否则 `ts` 被刷新、
      TTL 永不到期，而且 `tries` 会被重置成 0

    ⚠️ **加这个参数时四条 monkeypatch 要一起改**（`test_session_title.py` 的
    `lambda sid, pd, t:` 三位置参），否则产线一传 `source=` 当场 TypeError。
    """
    title = (new_title or "").strip()
    if not title:
        return False
    path = _transcript_path(session_id, project_dir)
    if not os.path.isfile(path):
        return False
    line = {"type": "custom-title", "sessionId": session_id, "customTitle": title}
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(line, ensure_ascii=False) + "\n")
    except Exception:
        return False
    if source == "user":
        record_rename(session_id, project_dir, title)
    return True


# —— 虚拟分组：从 transcript 元数据【派生】的组，绝不落盘 ——
# 现在只剩一类：SDK 无头会话（三个标题常年空，看板上一片“(无标题 a1b2c3d4)”，
# 且没有可 resume 的交互会话）。它不该跟人手开的会话混在一起，但也不能真过滤掉
# ——用户随时要能展开捞回来。故做成「虚拟分组 + 默认折叠」。
# 0.11.13起这一组也收别的会话用 `claude -p` 开的测试会话，见 `_opened_by_session`。
#
# 【2026-08-25 撤掉 worktree 虚拟组】原来 worktree 会话也自动收一组，理由是两条：
# ①「主窗口 resume 不了」要提示 ②「一堆临时 worktree 吵」要收纳。这两条现在都由
# 别的机制答了：①→ 标题后的 ⑂<worktree名> 徽章（行属性，归任何组都在）+ ⤵ 嫁接按钮；
# ②→ 未分组里沉寂会话自动折进「已结束 / 空闲」段（跑完就扔的 agent worktree 基本都
# 落在那儿）。而它的代价很实：虚拟组是「没归组时的默认收纳」，Ungrouped 的定义也是
# 「没归组」——两者互斥，于是用户【没有任何办法】把一个 worktree 会话放回 Ungrouped，
# 唯一出口是归进真实组，删了那个组它又掉回来。用户实测撞上，遂撤。
# worktree 身份改由 SessionInfo.worktree 承载（见 worktree_name）。
#
# 【绝不写 session-groups.json】：一旦落盘就会跟用户的手动分组打架。只在显示层算，
# 且【用户手动归过组的会话不进虚拟组】（显式意图 > 自动推断，这也是“捞回来”的正路）。
VG_HEADLESS = "headless"      # SDK 通道会话：entrypoint == sdk-cli，或别的会话用 claude -p 开的（见下方判据注释）
VG_SCRATCH = "scratch"        # 实验与临时（0.57.0）：cwd 在 /tmp 下、没归组没归属也不在链上的会话（如嵌套无头实验），默认折叠
_WORKTREE_MARK = "--claude-worktrees-"
_HEADLESS_ENTRYPOINT = "sdk-cli"


def _opened_by_session(s) -> bool:
    """别的会话用 `claude -p` 开出来的、又不是 auto-handoff / spawn-session 接手的会话（0.11.13）。

    判据是首条提示记录的 `turnOrigin`：人在 CLI 或 VS Code 里敲的是 `human`，`claude -p` 的是 `sdk`。
    2026-10-10 本机 29 个会话：人开的 17 个全是 human，`claude -p` 开的 12 个全是 sdk。
    首条是斜杠命令时也取它那一条（0.11.19），取法见 `_collect_handoff`。
    auto-handoff 与 spawn-session 起的子会话也是 sdk，但它在接手一件长活，得留在主列表里跟着接力链走，
    所以有 `handoff_parent_hint`（hook 写在首条消息里的「上一棒会话 <uuid>」）的排除。
    老版本 CLI 不写 turnOrigin，空串按人开的处理：宁可多显示，不把人开的会话收起来。
    """
    return s.first_turn_origin == "sdk" and not s.handoff_parent_hint


# —— 流水线会话（0.63.0）——
# 流水线起的一次性 `claude -p`：消息监视的判读、Codex线的评审、会议纪要、回放与连通测试。结论由起它的程序读走，
# 没人会去打开它，进程退出就是做完。原来它们落在「无头」组里，但停下后停在「等你接管」、不了结；挂在线下的
# （Codex评审）还被扩展当成交接出去的子会话、跑完记成未读。
#
# 认法两条，先认启动方给的标记：
#   1. 会话名以 PIPELINE_TITLE_PREFIX 开头：启动方用 `claude -p --name "流水线·<标签>"` 起，CLI把名字写进
#      transcript 的 custom-title 记录。环境变量与 `--append-system-prompt` 都不进 transcript，看板读不到，
# 所以标记只能放在名字里。宿主仓库 的 `tools/claude-sandboxed.sh` 一律这样起；
#   2. 改不了启动方的（各会话临时敲的连通测试、标记加上之前的老会话）：首句以适配配置 `pipelinePrompts`
#      里某一项开头，且是程序起的（sdk-cli，或首条提示的 turnOrigin 是 sdk），人在面板里敲同一句不算；
#      Codex评审的 cwd（CODEX_REVIEW_CWD_RE）也算。
# 接力与分支的子会话（首句带「上一棒会话」）不是流水线：它们在接长活，由交接与回报了结。
PIPELINE_TITLE_PREFIX = "流水线·"


def is_pipeline(s) -> bool:
    title = getattr(s, "custom_title", "") or ""
    if title.startswith(PIPELINE_TITLE_PREFIX):
        return True
    if getattr(s, "handoff_parent_hint", ""):
        return False
    if CODEX_REVIEW_CWD_RE.match(getattr(s, "cwd", "") or ""):
        return True
    if not (getattr(s, "entrypoint", "") == _HEADLESS_ENTRYPOINT or getattr(s, "first_turn_origin", "") == "sdk"):
        return False
    import adapter
    fp = (getattr(s, "first_prompt", "") or "").lstrip()
    return any(fp.startswith(p) for p in adapter.config().get("pipelinePrompts") or ())


def worktree_name(project_dir: str) -> str:
    """从 project 目录名切出 worktree 名；不是 worktree 则空串。

    目录名是 cwd 路径压扁来的（`/` 和 `.` 都换成 `-`），所以
    `/workspaces/repo/.claude/worktrees/feat-x`
    → `-workspaces-repo--claude-worktrees-feat-x`，标记之后那截就是名字。

    【为什么单拎出来】这是行的一个**属性**（它住在哪），不是分组。判据挂属性，
    功能（⤵ 嫁接）才不会因为用户手动归了组、虚拟组消失而跟着失灵——那是实测踩到的：
    把 worktree 会话归进自己的组后，嫁接按钮没了，可它人还在 worktree 里。
    """
    pd = project_dir or ""
    i = pd.find(_WORKTREE_MARK)
    return pd[i + len(_WORKTREE_MARK):] if i >= 0 else ""


def is_worktree_project(project_dir: str) -> bool:
    """project 目录名形如 <工作区>--claude-worktrees-<分支>。"""
    return bool(worktree_name(project_dir))


# 真实路径里的 worktree 标记。**与上面 `_WORKTREE_MARK` 形状不同，不能合并**：
# 那个切的是 project 目录名（cwd 被压扁过，`/` 和 `.` 都成了 `-`），这个切的是
# `cwd` 字段里的**原样路径**。两个常量放在一起，就是为了让下一个人一眼看出
# 它们指的是同一件事的两种写法，而不是有人抄漏了。
_WORKTREE_PATH_MARK = "/.claude/worktrees/"


def worktree_seen_name(cwd: str) -> str:
    """从 cwd 切出 worktree 名；不在 worktree 里则空串。

    **必须取 marker 之后的「下一个路径段」，不能按带尾斜杠的模式匹配。** 实测一份
    transcript 里 `.../worktrees/starmap-page`（**根形态，无尾斜杠**）出现 334 次、
    `.../worktrees/starmap-page/apps/community-site/web`（子目录形态）170 次 ——
    按 `/.claude/worktrees/<名>/` 匹配会把最常见的那种判成空。

    【覆盖边界，不假装全覆盖】只认 harness 建在 `.claude/worktrees/` 下的树。
    `git worktree list` 里另有几棵在 `/tmp/`（验证脚本临时建的），本函数看不见 ——
    实测最近 60 个会话**零个**在那种目录下干过活，故不为它引入 git 子进程
    （那要对每个会话 fork 一次）。真需要路径无关的判据时用
    `.claude/hooks/shared-tree-write-notice.py` 的 `in_worktree()`（比 git-dir 与
    git-common-dir），那条是给单次命令用的、负担得起。
    """
    c = cwd or ""
    i = c.find(_WORKTREE_PATH_MARK)
    if i < 0:
        return ""
    return c[i + len(_WORKTREE_PATH_MARK):].split("/")[0]


def graft_session(session_id: str, from_project: str, to_project: str) -> "str | None":
    """把 worktree / 别处的会话 transcript【复制】进目标 project 目录，使其能在本工作区 resume。

    原文件保留不动（所以叫 graft 嫁接，不是 move）。目标已存在同名 → 覆盖，
    语义是“刷新这份快照”（原会话还在写，用户可能想再抓一次新的）。

    ⚠️ 拿到的是【一次性快照】：原 worktree 会话若仍在跑，它会继续往【原文件】写，
    这份复制品不会自动更新；两边都续话就会分叉。调用方必须在确认弹窗里说清。
    返回目标路径；源不存在 / 复制失败 → None。
    """
    if not session_id or not from_project or not to_project:
        return None
    if from_project == to_project:
        return None                       # 同一个目录，没有嫁接的意义
    src = _transcript_path(session_id, from_project)
    if not os.path.isfile(src):
        return None
    dst_dir = os.path.join(PROJECTS_DIR, to_project)
    dst = os.path.join(dst_dir, f"{session_id}.jsonl")
    try:
        os.makedirs(dst_dir, exist_ok=True)
        tmp = f"{dst}.tmp.{os.getpid()}"   # 先落临时再 replace：中途失败不会留半个坏 transcript
        shutil.copyfile(src, tmp)
        # 【必须同步 mtime】copyfile 只搬内容，目标 mtime 会变成「现在」——于是这份快照
        # 看起来永远比原件新，去重时永远赢。那正好把作者的修法废掉了：原 worktree 会话
        # 继续写也盖不过快照，且会话会立刻从 worktree 组跳到未分组。
        # 同步之后两份初始一样新（去重回落到「同样新鲜才偏爱主区」），原件后续一写就赢。
        shutil.copystat(src, tmp)
        os.replace(tmp, dst)
        return dst
    except Exception:
        try:
            os.remove(tmp)                # 清理半成品，失败无所谓
        except Exception:
            pass
        return None


# —— 删除守卫的第二道判据：transcript 新鲜度 ——
# 【为什么不能只信 proc_map】：它要求 argv 同时含 native-binary/claude 和 --resume，
# 而从面板/命令行【新开】（非 resume）的会话 argv 里根本没有 session id，无从反查
# → 不进 proc_map → pid=0 → 守卫形同虚设。于是出现「看板显示 RUN、守卫却认为已死」。
#
# 后果不是「误删一次」那么轻：删掉活会话的 transcript 不会让它停下，进程下次写入时
# 在原路径【重建】文件，可以反复删——Ona 侧实测把同一条会话的历史切成了 5 片，
# 重建出来的那片没有 summary/首条 user message，标题回落成「(无标题 xxxx)」。
#
# 修法：叠一层 mtime 判活，与看板状态同源（看板的 RUN/IDLE 也是看 transcript 新鲜度）。
# 阈值取 120s：会话真在跑时每次工具调用都写 transcript，间隔远小于 2 分钟；
# 而「刚关掉的会话想立刻删」这个合理需求也就等 2 分钟。宁可拒删，不可误删。
#
# 【0.11.28 收窄】上面这段写在 CLI 会话注册表之前。CLI 给每个活进程写一份
# `~/.claude/sessions/<pid>.json`、正常退出即删（2.1.286 实测，见 `system_metrics.cli_registry`），
# 会写注册表的 CLI 活着就一定有记录。于是 mtime 这道只再管两种：写这份 transcript 的是不写
# 注册表的老 CLI，或调用方没查注册表、注册表不可用、注册表里有这个会话的记录（认不出的也算）。
# 原来对所有会话一律等 2 分钟：2026-10-24 维护者关掉一个会话的标签页后连点几次删除都被拒，
# 中间点开看了一眼又关上，关闭时 CLI 补写的 cost-state 让 2 分钟重新计起。
LIVE_MTIME_SEC = 120
REGISTRY_MIN_CLI = (2, 1, 286)
_WRITER_TAIL_BYTES = 1024 * 1024


def _writer_registers(path: str) -> bool:
    """写这份 transcript 的 CLI 会不会写注册表：看末尾最近一条带顶层 `version` 的记录。

    关闭时补写的 cost-state / mode / last-prompt 不带 version，所以往前找；只认顶层键，
    工具输出里的 package.json 之类在 message 里面，不会被当成 CLI 版本。读不到、末尾
    1 MiB 里没有、版本号认不出 → False（按老 CLI 处理，守卫照旧）。"""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            fh.seek(max(0, fh.tell() - _WRITER_TAIL_BYTES))
            tail = fh.read()
    except OSError:
        return False
    for raw in reversed(tail.split(b"\n")):
        if b'"version"' not in raw:
            continue
        try:
            rec = json.loads(raw)
        except ValueError:
            continue                    # 从中间切开的第一行
        if not isinstance(rec, dict) or "version" not in rec:
            continue
        m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", str(rec["version"]))
        return bool(m) and tuple(int(x) for x in m.groups()) >= REGISTRY_MIN_CLI
    return False


def looks_live(session_id: str, project_dir: str,
               registry_seen: "bool | None" = None) -> bool:
    """transcript 在 LIVE_MTIME_SEC 内动过 → 视为活体（删除守卫用，不信 pid）。

    `registry_seen`：调用方查过的「注册表里有没有这个会话的记录」（`system_metrics.registry_trace`）。
    给 False 且写它的 CLI 会写注册表 → 进程已经退出，新鲜也不算活着。None = 没查或注册表
    不可用，只看新鲜度。"""
    path = _transcript_path(session_id, project_dir)
    try:
        if time.time() - os.stat(path).st_mtime >= LIVE_MTIME_SEC:
            return False
    except Exception:
        return False        # 文件不在 = 没什么可删的，交给下游报 missing
    return not (registry_seen is False and _writer_registers(path))


def trash_session(session_id: str, project_dir: str) -> "str | None":
    """删除会话 = 移到 ~/.claude/projects/.trash/<project_dir>/<session_id>.jsonl。

    可逆（手动从 .trash 移回即恢复），且移走后 PROJECTS_GLOB 扫不到 → 看板不再列。
    同名已在回收站 → 加 .<n> 后缀避免覆盖。文件不存在 / 移动失败 → 返回 None。
    返回回收站目标路径（成功）。
    """
    src = _transcript_path(session_id, project_dir)
    if not os.path.isfile(src):
        return None
    dst_dir = os.path.join(TRASH_DIR, project_dir)
    try:
        os.makedirs(dst_dir, exist_ok=True)
        dst = os.path.join(dst_dir, f"{session_id}.jsonl")
        n = 1
        while os.path.exists(dst):  # 同名已存在不覆盖（保留历史删除）
            dst = os.path.join(dst_dir, f"{session_id}.jsonl.{n}")
            n += 1
        os.replace(src, dst)
        set_group_id(session_id, "")  # 清孤儿成员条目，防 session-groups.json 无限增长
        clear_forget(session_id)      # 同理清 /clear 延续链条目
        set_done(session_id, False)   # 同理清「已结束」标记
        forget_rename(session_id, project_dir)  # 同理清改名台账条目
        return dst
    except Exception:
        return None


# 状态常量
# PINNED 2026-08-25不再是状态，降成 ⏸ 标记；0.65.0连标记一起删，
# 「先不碰」并入 ✓（同样会被新动静撤回）。老的 pinned-sessions.json 不读不删。
INTERRUPTED = "INTERRUPTED"  # 已中断（进程没了 pid=0，但活干到一半 tool_use/tool_result 结尾
                             # → reload/API 断流腰斩，该你回去重启）。最该处理，排最顶。
THINKING_STALL = "THINKING_STALL"  # 疑似中断（你发话后进程还活着，但超 THINK_STALL_MIN 分钟
                             # 没任何返回——thinking 不落盘，长时间无新行多半卡在 thinking/API
                             # 没返回）。橙黄警示，弱于红色已中断（进程还在，可能马上就好）。
RUN = "RUN"            # 运行中
STALLED = "STALLED"    # 疑似卡住（tool_use 结尾 + 超 idle 但进程还活着，mtime 近似）
AWAIT_PERM = "AWAIT_PERM"  # 确认在等授权（Notification hook 落标记 → 精确，非近似）
TAKEOVER = "TAKEOVER"  # 等你接管
PENDING = "PENDING"    # 待应答
# IDLE 已删除。它曾经是「TAKEOVER / PENDING 超 30 分钟」的改名，
# 也就是纯粹被时钟降级的「该你动手」——晾得越久越不显眼，激励方向是反的。
# 时间现在只表达在 ago 列与排序里，不再改状态名。别再加回来。
DONE = "DONE"          # 已结束（进程已退出 pid=0 且超长 idle，会话事实上收摊了）
UNKNOWN = "UNKNOWN"    # 无有效消息行

# 你发话后、进程还活着，但超过这么久没任何返回 → THINKING_STALL（疑似卡在 thinking）。
# thinking 不写 transcript，长时间无新行是它唯一的磁盘信号。10min：正常思考远不到，
# 到这个份上多半是 API 没返回/卡住。
THINK_STALL_MIN = 10


# —— #2 权限等待精确化：Notification hook 落标记文件，看板读到就把会话标成 AWAIT_PERM ——
# transcript 末条是 tool_use 时，“在跑”和“卡在权限”长得一模一样（权限 prompt 不产生
# 新 transcript 行）。靠 hook 在 Notification 时落一个 <session_id>.json 标记（带时间戳），
# 看板扫到且仍“看起来在 tool_use”时，用它把 STALLED/RUN 覆盖成精确的 AWAIT_PERM。
PERM_FLAG_DIR = os.path.expanduser("~/.config/session-board/await-perm")
# 标记新鲜度上限（秒）：超过认为那次权限提示已被处理（你已点过授权/拒绝），标记作废。
PERM_FLAG_TTL = 15 * 60


def mark_await_perm(session_id: str) -> None:
    """hook 侧调：落一个等授权标记文件。失败静默（fail-open，不卡主流程）。"""
    if not session_id:
        return
    try:
        os.makedirs(PERM_FLAG_DIR, exist_ok=True)
        path = os.path.join(PERM_FLAG_DIR, f"{session_id}.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"session_id": session_id, "ts": time.time()}, fh)
    except Exception:
        pass


def clear_await_perm(session_id: str) -> None:
    """会话恢复活动（Stop/新消息）时清标记。看板回填时也会按 TTL 自动过期。"""
    if not session_id:
        return
    try:
        os.remove(os.path.join(PERM_FLAG_DIR, f"{session_id}.json"))
    except Exception:
        pass


def await_perm_ts(session_id: str) -> "float | None":
    """新鲜标记的**落标时刻**（epoch 秒）；没有 / 过期 / 读不出 → None。过期的顺手删掉。

    为什么要把时刻交出去、而不是只回一个 bool：看板拿它跟 `SessionInfo.mtime`（最后一条
    user/assistant 记录的 timestamp）比大小，才能区分「**还在**等你点」与「**已经**点过了」。
    权限 prompt 不产生 transcript 行 —— 所以等待期间必然 `marker_ts > mtime`，而你一批准、
    `tool_result` 一落盘，mtime 就越过标记。少了这个比较，标记会一直把会话染成 AWAIT_PERM
    直到本轮 Stop 或 15 分钟 TTL，一个跑五分钟的 turn 就紫五分钟 —— 而 AWAIT_PERM 的定义
    是「**确认**在等授权」、排序里排第 2，一行谎话会被顶到最前。

    ⚠️ `ts` 缺失 / 坏 JSON 一律 **None（= 不提升）**，不是「当成 0」也不是「当成现在」：
    与 hook 侧「宁可漏报、别造误报」同口径。fail-closed 在这里是对的 —— 漏报退回今天的
    绿色（少一个信号），误报是给一行假的紫色背书。
    """
    path = os.path.join(PERM_FLAG_DIR, f"{session_id}.json")
    try:
        with open(path, encoding="utf-8") as fh:
            ts = json.load(fh).get("ts")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool):
            return None
        if time.time() - ts <= PERM_FLAG_TTL:
            return float(ts)
        os.remove(path)  # 过期标记清理
    except Exception:
        pass
    return None


def await_perm_fresh(session_id: str) -> bool:
    """该会话是否有“新鲜”的等授权标记（存在且未超 TTL）。过期的顺手删掉。

    ⚠️ 从 `await_perm_ts()` 派生，**别把读文件那段再抄一遍** —— 两份实现会各自漂移，
    而「过期顺手删」这个副作用只在其中一份里的话，另一条路径上的过期标记永远不会被清理。
    """
    return await_perm_ts(session_id) is not None


# —— CLI 会话注册表改判：会话此刻在不在等你、在不在忙，以 CLI 自己写的为准 ——
#
# 注册表本身的读法、校验与语义在 `system_metrics.cli_registry()`。这里只管一件事：拿到
# `status` / `waitingFor` 之后，transcript 判出的粗状态该改成什么。原则：
#   **注册表决定会话此刻在不在等你、在不在忙；transcript 决定等的是什么。**
# 「等的是什么」必须问 transcript：CLI 只把 AskUserQuestion 与 `dialog:*` 记成
# "input needed"，ExitPlanMode 的计划审批框记成 "permission prompt" —— 只看注册表会把它判成
# 「等授权」、丢掉提问框标记。
#
# 已知的一处粗糙：AskUserQuestion 与另一个要授权的工具在同一条消息里并行发出、而顶上那个
# 弹窗是后者时，这里会显示成「提问框开着」而不是「等授权」。两者同色同档，只差窄面板的字形；
# 要分清得再给 SessionInfo 加一个「末条是哪个工具」的字段，不值。
CLI_PERM_REASONS = ("permission prompt", "sandbox request")
# 注册表比 transcript 旧多少秒算「还没跟上」，以及这种让步最多持续多久。
# 让步必须有时限：并行跑两个工具时，一个停在权限弹窗（注册表 waiting 的时刻停在 t1），
# 另一个的结果晚于 t1 落盘 —— transcript 永远比注册表新。不设时限的话，这一行会在整个
# 等待期间退回 transcript 的判定（绿色运行），等于原来那个 bug 换个形态回来。
CLI_STALE_TOL = 1.0
CLI_RACE_SEC = 5.0


def cli_override(state: str, awaiting_user: bool, mtime: float, cli_status: str,
                 waiting_for: str, status_ts: float,
                 now: "float | None" = None) -> "tuple[str, bool]":
    """按 CLI 会话注册表改判。返回 `(state, awaiting_user)`；调用方只对 `cli_status` 非空的会话调。

    | 注册表 | transcript 判出 | 结果 |
    |---|---|---|
    | waiting | 还有没回结果的交互式工具（调用方传 `awaiting_user or pending_interactive`） | TAKEOVER + 提问框（计划审批框靠这一行） |
    | waiting，原因是 permission prompt / sandbox request | 其余 | AWAIT_PERM |
    | waiting，其他原因（含将来新增的） | 其余 | TAKEOVER + 提问框 |
    | busy | RUN / STALLED / PENDING | 不变（PENDING 由调用方接着判「无响应」） |
    | busy | 其余 | RUN（压缩中、后台队友在跑） |
    | idle / shell | RUN / STALLED / PENDING / AWAIT_PERM | TAKEOVER |
    | idle / shell | 其余 | 不变 |

    `awaiting_user` 只在两行「提问框」里为真，其余一律为假 —— 不沿用 transcript 里可能过期的值
    （末条是没答的 AskUserQuestion、注册表却是 idle，说明那个框已经不在了）。

    **注册表还没跟上时暂不改判**：waiting / idle / shell 的 `status_ts` 比 transcript 末条早过
    `CLI_STALE_TOL`，且末条落盘不到 `CLI_RACE_SEC` —— 你刚发了话或刚点了允许，注册表这一拍
    还是旧值。原样返回 transcript 的判定。busy 不比（一轮里它一直不变，transcript 本来就更新）。
    """
    if cli_status not in ("busy", "idle", "waiting", "shell"):
        return state, awaiting_user
    if now is None:
        now = time.time()
    if (cli_status != "busy" and status_ts and status_ts < mtime - CLI_STALE_TOL
            and now - mtime <= CLI_RACE_SEC):
        return state, awaiting_user
    if cli_status == "waiting":
        if awaiting_user:
            return TAKEOVER, True
        if waiting_for in CLI_PERM_REASONS:
            return AWAIT_PERM, False
        return TAKEOVER, True
    if cli_status == "busy":
        return (state if state in (RUN, STALLED, PENDING) else RUN), False
    if state in (RUN, STALLED, PENDING, AWAIT_PERM):
        return TAKEOVER, False
    return state, False


# —— 接线体检：这条信号链断了，看板不许再装作若无其事 ——
#
# 上面那套等授权标记有一个**沉默失败**：hook 没注册时，它跟「注册了、但此刻没人在等
# 授权」在磁盘上长得一模一样（都是目录里没文件）。于是看板照旧渲染一个自信的绿色 RUN,
# 而用户屏幕上正摆着 `Allow write to …? 1 Yes / 2 No`。README 早写明了这个后果，但
# 48K 的 README 不是运行时信号 —— 2026-09-13 实测本容器 5 个项目一个都没接线。
#
# 判据分两路，**心跳是 ground truth，配置解析只用来区分几类失败**：
#   · 心跳新鲜                      → ok       （它真的在跑，不必管配置长什么样）
#   · 无心跳 + 注册是刚写的          → pending  （还没机会证明自己，**不报警**）
#   · 无心跳 + 注册指的脚本没了       → silent   （路径失效，扩展升级换目录名的症状）
#   · 心跳过期 + 那儿此刻没人         → dormant  （它曾经通过，只是这阵子没人用，**不报警**）
#   · 无心跳 + 注册已经放了一阵      → silent   （配置错：python 起不来）
#   · 无心跳 + 配置里没有            → unwired  （未配置）
# 这么分是 AGENTS.md §10 ⑧（「未配置」与「配置错」要分得开）与 ⑨（配置定位得在所有
# 运行时都成立）—— 心跳是实测的，直接绕开「到底该去哪几个文件里找配置」这个问题。
#
# **`pending` 这一档是实测逼出来的**：一键修复刚写完，五个项目全都
# 「注册在、还没有心跳」，于是横幅从「未接线」立刻变成「没信号」继续挂着 —— 而它们
# 明明都是好的，只是那些项目此刻没人在用。**一个清不掉的警告比没有警告更糟**：
# 人会学会无视它，而这个功能的全部价值就建立在横幅可信上。
# 注意 `pending` 只是**不进横幅**，行级的 `?` 照挂 —— 拿不到判据这件事是真的，
# 「不确定」要如实说，只是不必为此吵人。
#
# **`dormant` 是同一条道理的第三半**：那两半管「注册刚写上」
# 和「那儿根本没人」，这半管**「它曾经通过」**。判据从「有没有**新鲜**心跳」换成
# 「有没有**存在过**心跳」—— 一个九月中旬之后就没打开过的项目，注册在、心跳文件也在，
# 只是时间戳停在最后一次用它那天，老口径把它算成「配置错」，而 `pending` 那档的豁免
# 挂在「注册写得新不新」上，护不住「注册很久 + 项目闲置」这种再正常不过的组合。
#
# **但「曾经通过」单独一条会把两类真故障一起静默掉**，所以 `dormant` 要同时满足三条：
#   ① 心跳文件在**且读得出 ts**（`expired`）—— 「读坏」什么都不证明，不许并进来；
#   ② 注册指的脚本还在 —— `registered_stale` 是硬证据，压过「曾经通过」。升级换目录名
#      的那些项目升级**之前**是好的、心跳文件一定在，判成 dormant 会让它们整类拿不到
#      「为什么修不了」那颗按钮，而那恰恰是 0.7.32 自动重指要救的一格；
#   ③ 此刻**没人在这个项目里**（at_risk=False）。心跳文件永不清理（`mark_hook_alive`
#      只写不删），「曾经通过」一旦成立就永远成立 —— 不拿 at-risk 兜住的话，体检从此
#      再也报不出「一个曾经好过的项目现在坏了」，而那正是它存在的理由。
#
# **fail 方向朝「显示警告」偏**：settings 读不出来且没心跳，一律报 unwired；活性判断
# 给不出来（`at_risk` 默认 True）一律不放 dormant。这次要修的就是假绿，宁可多提醒一次，
# 别再给一行假绿背书。
#
# 档位清单的 SSOT。`extension.ts` 的 `PermWiring["projects"][].status` 是它的**手抄第二
# 副本**，两边没有任何编译期关系 —— `test_perm_wiring.py` 里有一条闸按这个元组核对那个
# 联合类型。闸架在 Python 侧是因为**加档位的人动的是这里**（同 `schema-contract.test.ts`
# 开头那句：闸要架在被抄的那一侧能触发的地方）。
WIRING_TIERS = ("ok", "pending", "dormant", "silent", "unwired")
HOOK_ALIVE_DIR = os.path.expanduser("~/.config/session-board/hook-alive")
# 心跳新鲜度上限（秒）。取 24h 而不是等授权标记那个 15min：SessionStart/Stop 只在你真去
# 用那个项目时才触发，一个两天没碰的项目没有心跳是**正常**的，不该报成「接线坏了」。
HOOK_ALIVE_TTL = 24 * 3600
# 注册判据只认这个文件名。命令串可能是 `python3 /abs/path/session_toast_hook.py`、可能带
# 引号、可能前缀 env、可能走 wrapper —— 逐字匹配整条命令必然漏，认脚本名最稳。
HOOK_SCRIPT_NAME = "session_toast_hook.py"


def _cwd_slug(cwd: str) -> str:
    """把 cwd 编成能当文件名的键。跟 Claude Code 编 project 目录名同一路数（非字母数字
    换 `-`），但**不复用它的编码** —— 那是官方实现细节，这里只需要一个稳定的键，
    可逆性无所谓。"""
    return re.sub(r"[^A-Za-z0-9]+", "-", (cwd or "").rstrip("/")) or "-"


def mark_hook_alive(cwd: str, event: str = "") -> None:
    """hook 侧调：证明「这个项目的 hook 真的在跑」。任意事件都落，失败静默（fail-open）。

    **为什么按 cwd 分文件、不落一个全局心跳**：注册可以是项目级的
    （`.claude/settings.local.json` —— Ona 上还是推荐写法，因为平台每次登录会整份重写
    `~/.claude/settings.json`）。此时 宿主仓库 接了线不代表 另一个仓库 也接了。一个全局心跳会把
    「某一个项目接了」错读成「全都接了」，而这恰恰是最容易让人放心得太早的那种错。
    """
    if not cwd:
        return
    try:
        os.makedirs(HOOK_ALIVE_DIR, exist_ok=True)
        with open(os.path.join(HOOK_ALIVE_DIR, f"{_cwd_slug(cwd)}.json"),
                  "w", encoding="utf-8") as fh:
            json.dump({"cwd": cwd, "ts": time.time(), "event": event}, fh)
    except Exception:
        pass


def _hook_alive_probe(cwd: str) -> "tuple[float | None, str]":
    """读一次心跳文件，把 `hook_alive_ts` 压平成 `None` 的那几种情况分开交出去：
    `(ts, reason)`，reason ∈ `fresh` / `expired` / `missing` / `broken`。

    **这三种 `None` 的含义完全不同**，而上层判档正要靠它们分辨：
      · `missing` —— 文件压根没有，这条链**从没通过**；
      · `expired` —— 它曾经通过，只是这个项目最近没人用（`dormant` 的必要条件之一）；
      · `broken`  —— 文件在、但 JSON 坏或 ts 不是数。**它什么都不证明**，按从没通过处理，
                     不许并进「曾经通过」—— 拿一个读不出来的文件给故障背书是最糟的那种。

    `ts` 只在 `fresh` / `expired` 两档给值（后者是**未裁剪**的原始时刻，给排错的人看
    「多久以前跑过」）；`missing` / `broken` 一律 `None`，读不出来就别编一个。
    """
    if not cwd:
        return None, "missing"
    try:
        with open(os.path.join(HOOK_ALIVE_DIR, f"{_cwd_slug(cwd)}.json"),
                  encoding="utf-8") as fh:
            ts = json.load(fh).get("ts")
    except FileNotFoundError:
        return None, "missing"
    except Exception:
        return None, "broken"
    if not isinstance(ts, (int, float)) or isinstance(ts, bool):
        return None, "broken"
    return float(ts), ("fresh" if time.time() - ts <= HOOK_ALIVE_TTL else "expired")


def hook_alive_ts(cwd: str) -> "float | None":
    """该 cwd 最近一次 hook 心跳的时刻（epoch **秒**）；没有 / 过期 / 读坏 → None。

    ⚠️ 单位是**秒**，与 `await_perm_ts` 同量纲。读侧别 ×1000 —— `hook-freshness.test.ts`
    头部记着 spawn 标记那次就是栽在这个单位上。

    它刻意只回「新鲜」那一格：**这是新鲜度判据**，过期的心跳不许再拿来说「它此刻在跑」。
    要分辨三种 `None` 去用 `_hook_alive_probe`。
    """
    ts, why = _hook_alive_probe(cwd)
    return ts if why == "fresh" else None


def settings_paths_for(cwd: str) -> "list[str]":
    """Claude Code 为这个 cwd 会读到的 settings 文件，按层列全。

    自 cwd 逐级向上找 `.claude/`（项目根不一定等于 cwd —— 你可能在子目录里开会话），
    命中第一层就停；再加上用户级那份。**企业托管那层有意不列**：它不归用户改，
    报「未配置」让人去改一个他改不了的文件毫无意义；真装了的话心跳自然会认出来。
    """
    # 用户级那份走 `_CLAUDE_HOME`（认 CLAUDE_CONFIG_DIR），别写死 `~/.claude` ——
    # 那个 env 一设，Claude Code 读的是另一棵树，我们会去体检一份它根本不加载的配置。
    out = [os.path.join(_CLAUDE_HOME, "settings.json")]
    d = os.path.abspath(cwd or ".")
    while True:
        cand = os.path.join(d, ".claude")
        if os.path.isdir(cand):
            out += [os.path.join(cand, "settings.json"),
                    os.path.join(cand, "settings.local.json")]
            break
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return out


# path -> ((mtime, size), 已注册事件集)。settings 文件极少变，按 stat 指纹缓存，
# 变了才重新解析；一次看板刷新里同一份文件会被多个 cwd 问到。
_SETTINGS_CACHE: dict = {}


def _hook_script_in(cmd: str) -> str:
    """从注册的命令串里抠出脚本路径。抠不出 / 带变量（`${CLAUDE_PROJECT_DIR}`）→ 空串。

    只用来判「那个文件还在不在」，所以**带 `$` 的一律回空**：展开不了就别猜，
    宁可不声称它陈旧（假的「路径失效」会把人指去改一个本来是对的注册）。
    """
    m = re.search(r'([^\s"\']*' + re.escape(HOOK_SCRIPT_NAME) + r')', cmd or "")
    p = m.group(1) if m else ""
    return "" if ("$" in p) else p


def _hook_events_in(path: str) -> tuple:
    """这份 settings 里注册了本 hook 的事件集、文件 mtime，以及**注册是否指向一个
    已经不存在的脚本**。读不出/坏 JSON → 空集。

    mtime 一起交出去是为了判 `pending`：注册是**什么时候**写的，决定了「还没有心跳」
    到底是「配置错」还是「刚写上、还没轮到它跑」。

    `stale` 把 `silent` 的两种成因分开（AGENTS.md §10 ⑧ 的同一条道理）：**路径失效**
    （扩展升级后目录名带版本号会变 —— 重指就能好）vs **python 起不来**（得去那台机器上看）。
    混成一句「没信号」会把人指向错误的排查方向。
    """
    try:
        st = os.stat(path)
        fp = (st.st_mtime, st.st_size)
    except OSError:
        _SETTINGS_CACHE.pop(path, None)
        return set(), 0.0, False
    hit = _SETTINGS_CACHE.get(path)
    if hit and hit[0] == fp:
        return hit[1], st.st_mtime, hit[2]
    events, stale = set(), False
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        for ev, groups in ((data or {}).get("hooks") or {}).items():
            for g in groups or []:
                for h in (g or {}).get("hooks") or []:
                    cmd = str((h or {}).get("command") or "")
                    if HOOK_SCRIPT_NAME in cmd:
                        events.add(ev)
                        script = _hook_script_in(cmd)
                        if script and not os.path.exists(script):
                            stale = True
                        break
    except Exception:
        events, stale = set(), False   # 坏 JSON 一律当没注册（fail 朝「显示警告」偏）
    _SETTINGS_CACHE[path] = (fp, events, stale)
    return events, st.st_mtime, stale


_WIRING_MEMO: dict = {}      # (cwd, at_risk) -> (算出来的时刻, 结果)
_WIRING_MEMO_SEC = 1.0       # 一次刷新内所有会话共用同一份答案；下一帧自然重算
# ⚠️ key 里的 `at_risk` 不是装饰：`dormant` 那档要它，只按 cwd 缓存会串档。
# 它顺带修掉一个既有的别名 bug —— `perm_wiring()` 的 `v["at_risk"] = …` 改写的是 memo 里
# 那个**共享**对象，而 `session_board.py` 的底栏与 `--json-full` 吃的是两个不同的会话集合，
# 1 秒窗口内先后调用时后一次会把前一次已返回的 dict 改脏。分家之后各落各的槽位。


def perm_wiring_for(cwd: str, at_risk: bool = True) -> dict:
    """这个 cwd 的等授权信号链体检：`{status, registered, registered_events,
    registered_ts, registered_stale, alive_ts, last_alive_ts}`。

    status ∈ ok / pending / dormant / silent / unwired，口径见本节顶部注释。
    `registered_stale` 只在 `silent` 这档有意义：True = 注册指向的脚本文件没了（能修），
    False = 路径是对的、脚本也在，那就是那台机器上 hook 跑不起来（得人去看）。
    `last_alive_ts` 是**未裁剪**的心跳时刻（`alive_ts` 过期就变 None，它不会），
    给读 `summary` 排错的人回答「多久以前跑过」。

    ⚠️ `at_risk` = 这个项目**此刻有没有人在里面干活**（判据在 `at_risk_cwds_of`）。
    默认 `True` 是保守方向，于是**默认参数下永远不会回 `dormant`** —— 别拿
    `perm_wiring_for(cwd)["status"]` 直接去显示，那会对一个闲置项目得到 `silent`，
    跟 `perm_wiring()` 给的 `summary` 自相矛盾，而那正是 修的那类错。
    """
    now = time.time()
    key = (cwd, bool(at_risk))
    hit = _WIRING_MEMO.get(key)
    if hit and now - hit[0] < _WIRING_MEMO_SEC:
        return hit[1]
    alive, alive_why = _hook_alive_probe(cwd)
    events: set = set()
    reg_ts = 0.0                       # 最近一次写入注册的时刻（取各层里最新的那份）
    reg_stale = False                  # 注册指向的脚本已经不在磁盘上（升级换目录名的症状）
    for p in settings_paths_for(cwd):
        ev, mtime, stale = _hook_events_in(p)
        if "Notification" in ev:
            reg_ts = max(reg_ts, mtime)
        events |= ev
        reg_stale = reg_stale or stale
    registered = "Notification" in events
    if alive_why == "fresh":
        status = "ok"
    elif not registered:
        status = "unwired"
    elif now - reg_ts < HOOK_ALIVE_TTL:
        # 注册是最近才写的，而 hook 只在会话 start/stop/要权限时才被调用 ——
        # 这个项目多半只是这阵子没人用。**不报警**（行级的 ? 照挂，见本节顶部）。
        status = "pending"
    elif reg_stale:
        # 注册指的脚本已经不在磁盘上 —— 这是**硬证据**，压过下面那条「它曾经通过」。
        # 升级换目录名的项目升级前都是好的、心跳文件一定在，放走它们等于把
        # 0.7.32 自动重指要救的那一整格静默掉。
        status = "silent"
    elif alive_why == "expired" and not at_risk:
        # 它曾经通过，而此刻没人在这个项目里 —— 「没有新鲜心跳」证明的是没人用，
        # 不是链子断了。**不报警**（行级的 ? 照挂，与 pending 同待遇）。
        status = "dormant"
    else:
        # 剩下的：从没落过心跳 / 心跳读坏 / 有人正在里面干活却收不到信号。
        status = "silent"
    out = {
        "status": status,
        "registered": registered,
        "registered_events": sorted(events),
        "registered_ts": reg_ts or None,
        "registered_stale": reg_stale,
        "alive_ts": alive if alive_why == "fresh" else None,
        "last_alive_ts": alive,
    }
    _WIRING_MEMO[key] = (now, out)
    return out


def perm_wiring_ok(cwd: str) -> bool:
    """等授权这条链在这个 cwd 上到底通不通。`_reclassify_with_proc` 标脏行时用。

    ⚠️ 判据是 `== "ok"`，**`pending` / `dormant` 都不算通**。那两档只是「先别吵人」，
    拿不到判据这件事是真的 —— 行上那个 ? 该挂还得挂，否则又回到「静默降级」。
    """
    return perm_wiring_for(cwd)["status"] == "ok"


def perm_wiring(cwds, at_risk_cwds=None) -> dict:
    """汇总给 `--json-full` 的消费者：逐项目状态 + 两套计数。

    · `summary` —— **全部**项目的原始体检（五档计数），语义从来没变过，排错读它。
    · `active` —— **只统计 at-risk 项目**，多一个 `total`。**报警口径就是它**，
                   CLI 底栏与 webview 横幅共用这一份，别各自再过滤一遍（SSOT）。

    **为什么要分这两套**：`silent` 的判据是「24h 内没心跳」，而心跳只在
    那个目录**真有会话在跑**时才产生 —— 一个跑完就结束的子目录必然没心跳，于是横幅上
    永久挂着一条清不掉的警告。这与 `pending` 那档是同一条道理的另一半：`pending` 管的是
    「注册刚写上、还没轮到它跑」，这里管的是「那儿根本没人」。两种情形下「没心跳」都
    **不构成证据** —— 它证明的是那个项目没人用，不是链子断了。

    **2026-09-23**：at-risk 从「只用来过滤报警」升格成**判档的入参** ——
    逐个传给 `perm_wiring_for`，于是「它曾经通过 + 那儿没人」在 `summary` 里就是
    `dormant`，不再被算成 `silent`。`active.dormant` 按定义恒为 0（dormant 的判据
    自带「非 at-risk」）⇒ **横幅行为一格没变**，变的只有排错时读到的那个数。

    `at_risk_cwds=None` → 全部视为 at-risk（= 旧行为，`dormant` 一个都不出）。
    **fail 方向仍朝「显示警告」偏**：调用方给不出活性判断时宁可全报，
    别让这档豁免顺着「没传参数」这条路把警告默默关掉。
    """
    at_risk = None if at_risk_cwds is None else set(at_risk_cwds)
    def _at_risk(c: str) -> bool:
        return True if at_risk is None else (c in at_risk)
    projects = {c: perm_wiring_for(c, at_risk=_at_risk(c))
                for c in sorted({c for c in cwds if c})}
    summary = {k: 0 for k in WIRING_TIERS}
    active = {"total": 0, **{k: 0 for k in WIRING_TIERS}}
    for cwd, v in projects.items():
        summary[v["status"]] += 1
        v["at_risk"] = _at_risk(cwd)
        if v["at_risk"]:
            active["total"] += 1
            active[v["status"]] += 1
    return {"hook_script": HOOK_SCRIPT_NAME, "alive_dir": HOOK_ALIVE_DIR,
            "projects": projects, "summary": summary, "active": active}


def perm_wiring_cwds_of(sessions) -> set:
    """只有Claude Code会话依赖Notification hook，其他来源不参加接线体检。

    dsh的兼容桥不支持Notification事件；其权限等待由宿主事实的pending字段表达。
    不过滤传给perm_wiring的目录以外的会话，保留看板与状态服务的完整会话列表。
    """
    return {s.cwd for s in sessions if s.cwd and getattr(s, "source", "cc") == "cc"}


# at-risk 的判据：**这个项目现在有没有可能被误读的Claude Code行**。
#
# 取 `RUN/STALLED`（= `perm_blind` 认定「这行可能在骗你」的那个 WORKING 集，见
# `eeg_reclassify.py`）并上 `live`（pid>0 或 transcript 120s 内动过）—— 并集，fail 朝报警偏。
# **别只用 `live`**：它是给删除守卫设计的，而权限 prompt 不写 transcript，pid 又可能映射不上。
#
# **被 CLI 会话注册表覆盖的会话（`cli_status` 非空）不算**：它在不在等授权，注册表已经
# 直接说了，不存在「这行可能在骗你」。CLI 2.1.x 下所有活会话都在注册表里，于是横幅只剩
# 一种情形会响：同机还跑着不写注册表的老 CLI、而它所在的项目没接 hook。
#
# ⚠️ **没被覆盖的那一格仍有已知边界**：进程认不出、且等授权超过 `idle_min`（默认 30min）
# 的会话会被 `_reclassify_with_proc` 从 STALLED 改判 INTERRUPTED，掉出 at-risk、横幅灭掉。
# 现有信号里没有任何东西能区分「等很久」与「真死了」；把 INTERRUPTED 收进来只会换条路
# 把「清不掉的警告」请回来（那一档里绝大多数是真死的）。写在 README 里，不假装解决。
def at_risk_cwds_of(sessions) -> set:
    """这批会话里，哪些项目现在可能被误读。`sessions` 必须是**已物化**的序列（生成器
    只能消费一次，而调用方还要再取一次 cwd —— 那样必有一边为空，症状恰好长得像修好了）。"""
    return perm_wiring_cwds_of(s for s in sessions
                              if not getattr(s, "cli_status", "")
                              and (s.state in (RUN, STALLED) or getattr(s, "live", False)))


# —— 【已删除，别加回来】「关 tab 的 X → 看板不再监控这个会话」的忽略名单 ——
#
# 2026-06-19 `34212204` 引入（塞在一个四合一大 commit 的一条 bullet 里，git 历史里
# **没有任何需求来源**），2026-09-15 `` 整套删除。中间它一直是死的 —— 那个
# SessionEnd hook 从没被注册过，直到 09-13 才随接线修复被打开，**开了两天就吞掉了
# 5 个会话**，其中 2 个是 INTERRUPTED。
#
# **它和看板存在的理由是冲突的，不是判据没调好。** 用户原话：「tab 的 X 关掉只是为了
# 临时清理工作区域」—— 而鸡排哥的全部价值恰恰是替你盯住**tab 里已经看不见**的会话。
#
# 硬证据（两条机制读同一个事实、给出相反结论，而删除那条跑在后面所以赢）：
#   · `INTERRUPTED` 的判据 = 进程没了 + 活干一半 ⇒ **红灯、_STATE_ORDER 排第 0**
#   · 忽略名单那道过滤的判据 = 进程没了              ⇒ **整行删掉**
#   ⇒ 最该被看见的那一类（reload / 容器重启腰斩的），恰恰被吞得最干净。
#
# 当初那句「唯一可靠信号是 SessionEnd hook（仅正常结束触发）」本身就是错的：CLI 的
# SessionEnd 带四种 reason（`clear` / `logout` / `prompt_input_exit` / **`other`**），
# `other` 就是「进程没了」这一支 —— 关终端、Reload Window、容器重启全走它。
# 想靠 reason 收窄也救不回来：`other` 里「我关掉了」和「它被腰斩了」仍然分不开，
# 而这正是看板要替你区分的那件事。
#
# 要「这事办完了」或「先不碰」用 ✓（`DONE_PATH`），它不删行，有新动静自动撤回。


# —— 名单类文件的公共读法：坏值【逐条】跳过，不因一条烂数据丢掉整张表 ——
#
# 为什么单独抽出来：这几张表老写法都是把整个
# 解析包在一个 try 里，**一条坏值 → 返回空 → 紧接着任何一次写操作就把整张表永久写空**，
# 而用户完全无感。done 名单尤其值钱——它是 60 天归档线的依据，丢了等于把「用户手动
# 点过结束」降级成「机器猜的」，归档时机跟着变。
#
# 另外区分两种「读不出来」：
#   - JSON 整个解析不了（截断 / 手改坏）→ 挪成 `<path>.bad` 留个尸体再返回空。
#     下一次写盘反正要覆盖它，先留一份至少事后查得了。
#   - IO 类错误（权限、占用）→ **不动文件**，返回空，下次再读。文件本身可能是好的。
def _quarantine(path: str) -> None:
    """整份文件坏掉时挪到 <path>.bad。只留最近一份（重复坏就覆盖）。失败静默。"""
    try:
        os.replace(path, path + ".bad")
    except Exception:
        pass


# 【裸列表形态的那个名单加载器已随忽略名单一起删】它读 `[id, ...]`，而那种形态
# 只有忽略名单在用；done 走下面的 `_load_id_ts`（`{id: ts}`）。留着就是一个没有调用者的加载器。


def _load_id_ts(path: str) -> dict:
    """读 {id: 时刻} 形态的名单。单条值转不成 float 就跳过这一条，不牵连其余。

    ⚠️ **`utf-8-sig` 与 `_load_groups_doc` 同一个理由，不是顺手统一风格。** 本函数
    `JSONDecodeError` 走 `_quarantine()`，而带 BOM 的 UTF-8 文件（记事本存的）内容
    完好却正好抛 `JSONDecodeError` —— 用 `utf-8` 读它就会把一份好文件挪成 `.bad`，
    done 标记当场清空。`utf-8-sig` 读不带 BOM 的普通 UTF-8 行为不变。
    """
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError:
        _quarantine(path)
        return {}
    except Exception:
        return {}
    if isinstance(data, dict):
        out = {}
        for k, v in data.items():
            try:
                out[str(k)] = float(v)
            except (TypeError, ValueError):
                continue          # 逐条跳过 —— 一条烂数据不该带走整张表
        return out
    _quarantine(path)
    return {}


# —— 手动「结束」名单（✓）——
# done 的价值就是给批量归档一个【用户授权过】的安全入口——现在的 trash-stale 是机器
# 猜你干完了（pid=0 + 超长 idle），60 天后就把 transcript 移进回收站，用户从没表过态。
#
# 存 {session_id: done_ts}：之后又有新消息（last_msg_ts > done_ts）→ 自动撤销。
DONE_PATH = os.path.expanduser("~/.config/session-board/done-sessions.json")


def _load_done() -> dict:
    """返回 {session_id: done_ts}。单条坏值只丢那一条，不丢整张表（见 _load_id_ts）。"""
    return _load_id_ts(DONE_PATH)


def _save_done(d: dict) -> bool:
    return _save_json_dict(DONE_PATH, d)


def is_done(session_id: str) -> bool:
    return bool(session_id) and session_id in _load_done()


def set_done(session_id: str, done: bool) -> bool:
    """标记 / 取消「已结束」。"""
    if not session_id:
        return False
    d = _load_done()
    if done:
        d[session_id] = time.time()
    else:
        d.pop(session_id, None)
    return _save_done(d)


def set_done_many(session_ids: list, done: bool = True) -> int:
    """批量标记 / 取消「已结束」。一次读改写，不是逐个开文件。返回实际改动数。"""
    ids = [s for s in (session_ids or []) if s]
    if not ids:
        return 0
    d = _load_done()
    n = 0
    for sid in ids:
        if done:
            if sid not in d:
                n += 1
            d[sid] = time.time()
        elif d.pop(sid, None) is not None:
            n += 1
    _save_done(d)
    return n


_SID_ARG = re.compile(r"[0-9a-fA-F-]{4,36}(?:\.c\d+)?")


def resolve_session_id(arg: str) -> str:
    """命令行会话ID或前缀 → 本机transcript、原生线程或派线记录的完整ID。
    完整ID对上、或前缀在已支持来源合起来只对上一个ID才算，否则回空串；同ID的两份记录只算一次。
    `--done` / `--pin` 原来原样存参数、回ok：编排会话照摘要的缩写传8位前缀，名单里存的是前缀，看板拿完整ID查不到，
    13个了结全没生效、照样白着。派到对端环境的线认本机的外派占位（键即看板行ID），对端会话ID不认。"""
    arg = (arg or "").strip().lower()      # 会话ID都是小写；大写前缀原来glob不到
    if not _SID_ARG.fullmatch(arg):
        return ""
    stems = {os.path.basename(f)[:-6] for f in glob.glob(os.path.join(PROJECTS_DIR, "*", arg + "*.jsonl"))}
    if arg in stems:
        return arg
    # 与codex_source共用spawn-session状态目录；环境变量只供测试隔离，不读运行日志或按时间窗过滤。
    state_dir = os.environ.get("CUTLET_CODEX_STATE_DIR") or HANDOFF_STATE_DIR
    for path in glob.glob(os.path.join(state_dir, arg + "*.json")):
        try:
            with open(path, encoding="utf-8") as stream:
                record = json.load(stream)
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict):
            continue
        key = os.path.basename(path)[:-5]
        resume = CONTINUE_REC_RE.fullmatch(os.path.basename(path))
        if (record.get("engine") == "codex" or
                resume and record.get("kind") == "continue" and record.get("parent")
                and record.get("session") == resume[1]):
            stems.add(key)
    # Reuse the board's verified native identity source. Manual cleanup also
    # applies to old threads outside the display window; it never edits a rollout.
    from native_rollouts import native_facts
    stems.update(fact["id"] for fact in native_facts(window_min=0, prefix=arg))
    # 外派到对端环境的线在本机只有占位记录，看板行ID就是占位键。原来不认，总台了结派到对端的线一律回
    # 「no local session matches」，这些线每轮巡检都列成待处理、叫醒总台。照 `iter_sessions` 并入远端行那处延迟import。
    from remote_source import placeholder_keys
    stems |= placeholder_keys(arg)
    # claim前失败的Claude线没有transcript；其了结动作仍用本机记录中的完整ID与唯一前缀。
    stems.update(sid for sid in dispatch_failures() if sid.startswith(arg))
    if arg in stems:
        return arg
    return stems.pop() if len(stems) == 1 else ""


def undone_if_active(session_id: str, last_msg_ts: float) -> bool:
    """看板回填时调：会话标了「结束」之后又有新消息 → 自动撤销。"""
    d = _load_done()
    ts = d.get(session_id)
    if ts is None:
        return False
    if last_msg_ts > ts:
        d.pop(session_id, None)
        _save_done(d)
        return True
    return False


# —— 会话分组：组是有 id 的实体（可改名、可排序），成员归属挂 id 不挂名字 ——
# 用户把会话归进命名分组（如“环境配置”），看板按组折叠。
#
# 存储 ~/.config/session-board/session-groups.json：
#   {"groups":  [{"id": "3f8a1c02", "name": "环境配置"}],   ← 数组顺序 = 显示顺序
#    "members": {"<session_id>": "3f8a1c02"},
#    "orderedByUser": false}                               ← 用户手动拖过组顺序就置 true
#
# 归属挂 id 不挂名字，是“组能改名”的根本原因：老结构组名即主键，改名等于换组，
# 且拼错一个空格就分裂成两个长得一样的组。
#
# 老格式（扁平 {session_id: 组名}）兼容——读兼容 + 写升级：
# - 读路径：检测到扁平 dict → 内存转换，【不落新格式】。只读操作不改正本，多窗口刷新
#   才不互踩；用户不做归组操作就一直保持老文件，装回旧版扩展仍能读。
#   ⚠️ 「绝不落盘」这四个字**已经不准了**：JSON 解析不了时 `_load_groups_doc` 会把原
#   文件 `os.replace` 成 `.bad`（唯一一处写盘，理由见那个函数的 docstring）。
#   它不产生新格式、也不造新内容，但确实动了盘，连纯渲染路径也会动。
# - 写路径：任何一次写操作才落新格式。备份是**两份**、性质不同，别混为一谈：
#   · `.bak`            —— 每次写盘前滚动，只能退回上一步；
#   · `.premigrate.bak` —— 迁移前那一份，认领一次之后**永不再动**。
#   （老版本只有一个「仅首次转换才留」的 `.bak`，那份东西今天叫 `.premigrate.bak`。）
# - 迁移时把 strip 后同名的组合并（历史脏数据“环境配置”+“环境配置 ”→ 一个组）：
#   【有意的行为变更】，组数量可能少一个，会话一个不少。
#
# 已知限制（不上锁）：多窗口并发写 last-write-wins。缓解=原子写 + 读改写窗口短；
# 跨平台文件锁在 WSL/Windows 上麻烦，收益不匹配。
#
# 快照层每次 load 一次（_load_groups_doc），批量回填 SessionInfo.group/group_id，
# 而非每会话开文件。
GROUPS_PATH = os.path.expanduser("~/.config/session-board/session-groups.json")
_GROUPS_BAK = GROUPS_PATH + ".bak"    # 滚动：每次写盘前留上一步（见 _save_groups_doc）


def _empty_groups_doc() -> dict:
    return {"groups": [], "members": {}, "orderedByUser": False}


def _new_gid(taken: set) -> str:
    for _ in range(8):
        gid = uuid.uuid4().hex[:8]
        if gid not in taken:
            return gid
    return uuid.uuid4().hex          # 极端碰撞（几乎不可能）：退化成全长 id


def _migrate_flat_groups(flat: dict) -> dict:
    """老扁平 {sid: 组名} → 新结构。strip 后同名合并；组顺序沿用老版的名字字母序，
    这样升级后用户看到的上下位置跟升级前一致（老结构没地方存顺序，只能拿名字凑合）。"""
    doc = _empty_groups_doc()
    by_name: dict = {}
    for sid, raw in flat.items():
        name = str(raw).strip()
        if not sid or not name:
            continue
        by_name.setdefault(name, []).append(str(sid))
    for name in sorted(by_name):
        gid = _new_gid({g["id"] for g in doc["groups"]})
        doc["groups"].append({"id": gid, "name": name})
        for sid in by_name[name]:
            doc["members"][sid] = gid
    return doc


def _norm_groups_doc(data) -> "tuple[dict, bool]":
    """磁盘上的任意形态 → 规范化 doc。返回 (doc, legacy)，legacy=True 表示源是老扁平格式
    （写盘时要先留一份 `.premigrate.bak`；滚动的那份 `.bak` 与 legacy 无关，每次写都留）。
    空文件 {} 不算 legacy——没内容可备份。

    顺带自愈：丢掉无 id / 无名 / 重复 id 的组，以及指向已不存在的组的悬空成员条目
    （删会话时的清理若漏掉，这里兜底，防 members 无限增长）。
    """
    if not isinstance(data, dict):
        return _empty_groups_doc(), False
    if not isinstance(data.get("groups"), list) and not isinstance(data.get("members"), dict):
        doc = _migrate_flat_groups(data)          # 老扁平格式
        return doc, bool(doc["groups"])
    doc = _empty_groups_doc()
    seen = set()
    for g in data.get("groups") or []:
        if not isinstance(g, dict):
            continue
        gid, name = str(g.get("id") or ""), str(g.get("name") or "").strip()
        if not gid or not name or gid in seen:
            continue
        seen.add(gid)
        doc["groups"].append({"id": gid, "name": name})
    members = data.get("members")
    if isinstance(members, dict):
        for sid, gid in members.items():
            if sid and str(gid) in seen:          # 悬空成员（组已删）直接丢
                doc["members"][str(sid)] = str(gid)
    doc["orderedByUser"] = bool(data.get("orderedByUser"))
    return doc, False


def _load_groups_doc() -> "tuple[dict, bool]":
    """读盘 → (doc, legacy)。文件缺失 / 坏 JSON → 空 doc。

    **【唯一一处写盘】：JSON 解析不了时把原文件挪成 `.bad`。** ⚠️ 这条写盘**连纯渲染
    路径也会走**（本函数十余个调用点多数是渲染），测试里同样会走 —— 所以凡是会调到
    `iter_sessions` / 快照的用例，都得把 `GROUPS_PATH` 一起重定向，否则它会去动
    开发机上真实的分组文件（`test_session_title.py` 那条「一行都不许写」就踩过）。
    上一版这里写着
    「只读，绝不写盘」，配的是一句 `except Exception: 返回空` —— 于是「文件坏了」
    和「第一次用、还没有这个文件」走同一个出口：不报错、不留残骸，直接当用户
    从来没分过组，而只要之后再动一次分组，那份空的就被原子写正式落盘顶掉原件。
    **这个文件存的是用户手点的组名与成员归属，程序推不出来** —— 同目录的
    `done-sessions.json` 走 `_load_id_ts`，坏了反而有 `_quarantine()`
    留 `.bad`：防护做在了可再生的那一边。

    ⚠️ **只对 `JSONDecodeError` 隔离，其余异常行为一个字不动。** 本函数有十余个
    调用点，多数是纯渲染路径；`except Exception` 还会兜住编码错、乃至
    `_norm_groups_doc` 自己的 bug —— 那些情况下文件很可能是好的，挪走它等于
    拿一个我们自己的错误去销毁用户数据。

    ⚠️ **`utf-8-sig` 不是可有可无的讲究，是上面那条判据能不能站住的前提。**
    带 BOM 的 UTF-8 文件内容完全正常（Windows 记事本 / 某些 PowerShell 重定向
    默认就这么写），但 Python 里 BOM 抛的是 `JSONDecodeError`（实测原文：
    `Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)`）
    **而不是** `UnicodeDecodeError` —— 用 `utf-8` 读它就会正好
    落进上面那条隔离分支：**内容完好的文件被挪走**，而真正编码错的（比如 GBK 中文）
    抛 `UnicodeDecodeError`、被 `except Exception` 放过。判据方向会整个反过来，
    与上一段写的理由自相矛盾。`utf-8-sig` 读**不带** BOM 的普通 UTF-8 行为不变。
    """
    try:
        with open(GROUPS_PATH, encoding="utf-8-sig") as fh:
            return _norm_groups_doc(json.load(fh))
    except json.JSONDecodeError:
        _quarantine(GROUPS_PATH)          # 留尸体：至少能看出「坏过」，也还能手工捞
        return _empty_groups_doc(), False
    except Exception:
        return _empty_groups_doc(), False


def _is_legacy_flat_file(path: str) -> bool:
    """这个文件是不是【老扁平格式】（`{session_id: 组名}`）。读不出来 / 不是 → False。

    只给 `_save_groups_doc` 判「既存 `.bak` 该不该被认领成迁移前快照」用。
    判据：顶层 dict 且非空 且**没有** `groups` 键 = 老格式。

    ⚠️ **别写成「判据跟 `_norm_groups_doc` 一致」——实测不一致**（2026-09-17 逐形态比，
    11 种里 4 种判得不一样，例如 `{"sid":""}` 本函数判老格式而那边判非 legacy、
    `{"groups":"x"}` 反过来）。两者**在实际可达的两种形态上**（老扁平 / 新格式）才一致，
    而 `.bak` 按构造只可能是这两种之一，所以行为无碍 —— 但它俩不是同一个判据，
    别按「改一个要同步改另一个」去维护。这里要的只是**粗判「像不像迁移前那份老东西」**，
    判错的代价是「一份备份的文件名不准」，不是数据丢失。
    """
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except Exception:
        return False
    return isinstance(data, dict) and bool(data) and "groups" not in data


def _save_groups_doc(doc: dict, legacy: bool = False) -> bool:
    """原子写（同目录 tmp + os.replace）。**每次成功写盘前，把旧内容留一份 `.bak`。**

    原子写不是锦上添花：老结构一次坏写最坏丢一个标签，新结构丢的是整个组定义连带
    全部成员归属——损失量级变了，这是新结构的风险增量，必须对冲。

    ⚠️ **`.bak` 从「仅 legacy 迁移首次留一次」改成「每次写前都留」。** 老写法的
    后果实测过：一台机器上的 `.bak` 停在四周前的老格式（`{"sid-a": "环境配置"}`），
    与当下的组毫无关系 —— **那不是备份，是诱饵**：真出事时看见有个 `.bak` 会以为
    有救，打开发现对不上。

    ⚠️ **但「迁移前那一份」是另一个性质，不能被滚动备份顺手冲掉。** 老代码的
    `if legacy and not exists(.bak)` 留的是一份**永不覆盖**的迁移前快照；改成每次
    滚动就等于销毁它。所以拆成两个文件：`.bak` 滚动留上一步，
    `.premigrate.bak` 只在老格式迁移时写一次、此后永不再动。

    ⚠️ **光拆成两个文件救不了【存量机器】—— 必须配一次改名搬迁。** 第一版只写了
    `if legacy and not exists(premigrate)`，而 `legacy` 是 `_load_groups_doc` 按
    盘上文件的**形状**判的：正本已经是新格式的机器，`legacy` **恒为 False**，
    那条分支这辈子都不会跑。结果是：老 `.bak`（真正的迁移前快照）照旧被滚动覆盖，
    `.premigrate.bak` 从不出现 —— 这个「修复」在已迁移的机器上一点忙没帮上，
    而它偏偏是绝大多数机器。所以下面那段改名不看 `legacy`：**只要 `.bak` 在、
    `.premigrate.bak` 不在，就先把 `.bak` 改名过去再开始滚动。**
    依据是改动前的代码里 `.bak` **只有** `legacy and not exists` 这一个写入点
    （见 `4130927e`），故盘上任何一份既存 `.bak` 按构造就是迁移前快照，改名不丢信息。
    这顺带还解决了「诱饵」：那份四周前、与当下组对不上的 `.bak` 一旦叫
    `premigrate`，就不再冒充「当前备份」了。

    ⚠️ **`.premigrate.bak` 故意【不】做成模块级常量，而是在这儿从 `GROUPS_PATH`
    就地算出来。** `_GROUPS_BAK` 那种写法要在每个自测 / 测试里被手工重定向，而且
    **必须与 `GROUPS_PATH` 同目录**（下面有一句 `os.rename` 在这两者之间搬文件，
    只改一个就是跨目录搬）。就地算则跟着 `GROUPS_PATH` 的重定向走，不用挂。
    别好心把它提升成模块常量。

    ⚠️ **【这段话原先在这儿写「本仓现有 N 处重定向」，写了三版、错了三版
    （5 → 4 → 6，实为 7）。所以删掉数字，不是改对数字。】**
    一个要靠人手数、又会随每次新增测试变化的数，注定在下一个 commit 里变成假话；
    而它一旦写进注释，就会主动劝退下一个真去数的人 —— 那比没有这句话更糟。
    留下来的是**不会过期的那部分**：

      **规矩**：重定向 `GROUPS_PATH` 的地方，和**会走到写分组**的地方，是两个集合；
      对不齐就毁用户数据。新增任何写 `~/.config/session-board/` 的路径，
      都要把这两个集合当面比一遍 —— **按「这条路会写哪些文件」去补，
      别按「我这次在改哪个文件」去补。**

    这条规矩是这么打出来的，都是「只补了自己眼前那个」：
      · **打响过**：`_selftest_live_guard` 走 `trash_session → set_group_id` 会写
        分组，却只重定向了 `PROJECTS_DIR` ⇒ `--selftest` 冲掉用户真实的 `.bak`
        （实测确认过）；
      · **打响过**：同一个函数、同一条 `trash_session` 上还有第二个分叉
        `→ set_done`，补第一个的时候漏了它 ⇒ 真实的 `done-sessions.json` 照样被
        改写（实测确认过）；
      · **没打响，是潜在**：`test_work_inherit.py` 只换 `GROUPS_PATH`、不换
        `_GROUPS_BAK` ⇒ 下面那句 `os.rename` 会把用户真实的 `.bak` 搬进 pytest 的
        临时目录 —— 但实测该文件 30 条用例**没有一条走到 `_save_groups_doc`**，
        且那个窗口从头到尾没离开过本 PR。
    ⚠️ 上一版这里把第三条一并写成了「实际事故」，**是把潜在升格成了已发生** ——
    而更早那版自己还带着诚实的限定「今天没有用例走到写分组，是还没打响」。
    这种升格比数字写错更难查：它读起来更有说服力，而它引用的那次「事故」不存在。
    三处都已修。**结构性的那一半在 `conftest.py` 的 autouse 夹具**：会写盘的派生
    常量在那儿统一兜底，新用例默认安全 —— 优先靠它，别再逐个用例补。

    ⚠️ **滚动那份只让你退回一步，不阻止并发覆盖。** 本模块的组 CRUD 全是
    「读整份 → 改 → 写整份」且**没有任何锁**；两个进程同时改，后写完的会把先写的
    整份盖掉。连着被盖两次，`.bak` 也跟着被顶掉。真要防住得加锁或比较-交换，
    是另一件事 —— 别把「能恢复」读成「不会出事」。
    """
    try:
        os.makedirs(os.path.dirname(GROUPS_PATH), exist_ok=True)
        premigrate = GROUPS_PATH + ".premigrate.bak"   # 就地算：跟着 GROUPS_PATH 的重定向走
        if not os.path.exists(premigrate):
            try:
                if _is_legacy_flat_file(_GROUPS_BAK):
                    # 存量机器：既存 .bak 按构造就是迁移前快照（改动前只有 legacy
                    # 首次那一个写入点），改名认领走，别让下面的滚动把它冲掉。
                    # 不看入参 legacy —— 已迁移的机器上它恒为 False。
                    # ⚠️ 但要看 **.bak 自己是不是老扁平格式**：全新机器上第一次写盘
                    # 就会造出一份【新格式】的滚动 .bak，第二次写盘再无脑认领它，
                    # 就得到一个叫 premigrate、内容却根本不是迁移前的文件 —— 无害，
                    # 但名字在说谎，而这个文件的全部价值就是「名字可信」。
                    os.rename(_GROUPS_BAK, premigrate)
                elif legacy:
                    # 全新迁移：正本此刻还是老格式，拷一份当迁移前快照。
                    shutil.copyfile(GROUPS_PATH, premigrate)
            except Exception:
                pass                              # 迁移前快照；失败不挡正事（fail-open）
        try:
            # 退路自己也要原子写：裸 copyfile 拷到一半崩了，`.bak` 就是截断的 ——
            # 在一个「专门为了造一条退路」的函数里，退路没有与正本同等的保护说不过去。
            btmp = f"{_GROUPS_BAK}.tmp.{os.getpid()}"
            try:
                shutil.copyfile(GROUPS_PATH, btmp)
                os.replace(btmp, _GROUPS_BAK)
            finally:
                if os.path.exists(btmp):          # 拷到一半失败，别把半截留在目录里
                    os.unlink(btmp)
        except Exception:
            pass                                  # 首次写没有原件；备份失败不挡正事（fail-open）
        tmp = f"{GROUPS_PATH}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False)
        os.replace(tmp, GROUPS_PATH)              # 同目录 rename，POSIX 原子
        return True
    except Exception:
        return False


# —— 组的 CRUD（组本身）——

def list_groups() -> list:
    """[{id, name, count}]，按存储顺序（= 显示顺序）。count = 组内会话数（含空组）。"""
    doc, _ = _load_groups_doc()
    n: dict = {}
    for gid in doc["members"].values():
        n[gid] = n.get(gid, 0) + 1
    return [{"id": g["id"], "name": g["name"], "count": n.get(g["id"], 0)} for g in doc["groups"]]


def groups_ordered_by_user() -> bool:
    """用户是否手动拖动过组顺序。True → 看板不再把“有待办的组”自动置顶
    （自动重排会把用户刚拖好的顺序冲掉；待办仍靠组头的 ● 角标提示）。"""
    return _load_groups_doc()[0]["orderedByUser"]


def create_group(name: str) -> str:
    """建组（允许空组）。已存在 strip 后同名的组 → 直接返回它的 id，不重复建。
    返回组 id；名字为空或落盘失败 → 空串。"""
    name = (name or "").strip()
    if not name:
        return ""
    doc, legacy = _load_groups_doc()
    for g in doc["groups"]:
        if g["name"] == name:
            return g["id"]
    gid = _new_gid({g["id"] for g in doc["groups"]})
    doc["groups"].append({"id": gid, "name": name})
    return gid if _save_groups_doc(doc, legacy) else ""


def rename_group(group_id: str, name: str) -> bool:
    """改组名。归属挂 id，改名不动任何成员。改成了另一个组的名字 → 合并进那个组
    （不留两个同名组，否则又回到老结构“看着一样其实两个”的坑）。"""
    name = (name or "").strip()
    if not group_id or not name:
        return False
    doc, legacy = _load_groups_doc()
    if group_id not in {g["id"] for g in doc["groups"]}:
        return False
    dup = next((g["id"] for g in doc["groups"] if g["name"] == name and g["id"] != group_id), "")
    if dup:
        doc["groups"] = [g for g in doc["groups"] if g["id"] != group_id]
        doc["members"] = {s: (dup if v == group_id else v) for s, v in doc["members"].items()}
    else:
        for g in doc["groups"]:
            if g["id"] == group_id:
                g["name"] = name
    return _save_groups_doc(doc, legacy)


def delete_group(group_id: str) -> bool:
    """删组。不删会话——成员只是移出分组，回未分组。"""
    if not group_id:
        return False
    doc, legacy = _load_groups_doc()
    if group_id not in {g["id"] for g in doc["groups"]}:
        return False
    doc["groups"] = [g for g in doc["groups"] if g["id"] != group_id]
    doc["members"] = {s: v for s, v in doc["members"].items() if v != group_id}
    return _save_groups_doc(doc, legacy)


def reorder_groups(order: list) -> bool:
    """整序覆盖组顺序，并置 orderedByUser。整序而非 move-to-index 是为了抗并发：
    order 里没提到的组（别的窗口刚建的）按原相对顺序补在末尾，不会被挤掉；不存在的 id 忽略。"""
    doc, legacy = _load_groups_doc()
    by_id = {g["id"]: g for g in doc["groups"]}
    ranked, seen = [], set()
    for gid in order or []:
        g = by_id.get(str(gid))
        if g and g["id"] not in seen:
            seen.add(g["id"])
            ranked.append(g)
    ranked += [g for g in doc["groups"] if g["id"] not in seen]
    doc["groups"] = ranked
    doc["orderedByUser"] = True
    return _save_groups_doc(doc, legacy)


# —— 成员归属（会话 → 组）——

def get_group(session_id: str) -> str:
    """会话所属组名（空=未分组）。对外一直吐组名字符串，签名与老版一致。"""
    doc, _ = _load_groups_doc()
    gid = doc["members"].get(session_id, "") if session_id else ""
    return next((g["name"] for g in doc["groups"] if g["id"] == gid), "")


def get_group_id(session_id: str) -> str:
    """会话所属组 id（空=未分组）。归组 QuickPick 用它定位当前组。"""
    doc, _ = _load_groups_doc()
    return doc["members"].get(session_id, "") if session_id else ""


def set_group_id(session_id: str, group_id: str) -> bool:
    """按组 id 归组；group_id 空 / 指向不存在的组 → 移出分组（回未分组）。"""
    if not session_id:
        return False
    doc, legacy = _load_groups_doc()
    gid = str(group_id or "")
    if gid and gid in {g["id"] for g in doc["groups"]}:
        doc["members"][session_id] = gid
    else:
        doc["members"].pop(session_id, None)
    return _save_groups_doc(doc, legacy)


def set_group_id_many(session_ids: list, group_id: str) -> "tuple[int, str]":
    """批量按组 id 归组。返回 (写了几个, 错误)，错误为空串即成功。

    一次读改写：原来 CLI 逐个会话调 set_group_id、各开一次文件，中途失败会留下写了一半的单位。
    group_id 空 = 批量移出分组；**非空却不在组表里就一个都不写、回错误**，不学 set_group_id 当成
    移出分组 —— 别的窗口刚删了这个组时，那样会把整个单位连同列表外的成员静默移出分组还报成功。
    """
    ids = [s for s in dict.fromkeys(session_ids or []) if s]
    if not ids:
        return 0, ""
    doc, legacy = _load_groups_doc()
    gid = str(group_id or "")
    if gid and gid not in {g["id"] for g in doc["groups"]}:
        return 0, "unknown group id"
    for sid in ids:
        if gid:
            doc["members"][sid] = gid
        else:
            doc["members"].pop(sid, None)
    if not _save_groups_doc(doc, legacy):
        return 0, "write error"
    return len(ids), ""


def set_group(session_id: str, name: str) -> bool:
    """【兼容别名】按组名归组：找不到 strip 后同名的组就建一个。空名=移出分组。

    保留是因为 README 和既有脚本调过 CLI --set-group，不破坏它们。
    新代码走 set_group_id（挂 id 那条路，组才能改名）。
    """
    if not session_id:
        return False
    name = (name or "").strip()
    doc, legacy = _load_groups_doc()
    if not name:
        doc["members"].pop(session_id, None)
        return _save_groups_doc(doc, legacy)
    gid = next((g["id"] for g in doc["groups"] if g["name"] == name), "")
    if not gid:
        gid = _new_gid({g["id"] for g in doc["groups"]})
        doc["groups"].append({"id": gid, "name": name})
    doc["members"][session_id] = gid
    return _save_groups_doc(doc, legacy)


# —— /clear 延续：清空上下文后，新会话继承旧会话的分组与名字 ——
# /clear 会换一个新 session_id，于是精心归好的组、改好的名字全丢，看板上冒出一个陌生
# 新行、旧行变「已结束」。这是多会话用户最常撞见的一处断裂。
#
# 机制（两段式，挂在已有的 SessionEnd/SessionStart hook 上，用户【不用改 hook 注册】）：
#   SessionEnd(reason=clear)   → 按 cwd 落一个 pending 标记（旧 sid + 组 + 名字 + 时刻）
#   SessionStart(source=clear) → 按 cwd 认领，继承过去，【认领即消费】立刻删标记
# 认领即消费 + 120s 时窗是并发安全的关键：同一 cwd 并行多个会话各自 /clear 时，
# 陈旧标记超窗自动作废，不会把 A 的名字贴到 B 头上。
#
# 分组直接落 members（不碰 transcript）；名字走一张链表在【显示层】回填，不写 transcript：
# SessionStart 触发那一刻新 transcript 往往还没落第一行，写进去也没处写；而且用户自己
# 改过名（有 custom-title）就该以他的为准，显示层回填天然让位（见 iter_sessions）。
CLEAR_PENDING_PATH = os.path.expanduser("~/.config/session-board/clear-pending.json")
CLEAR_LINKS_PATH = os.path.expanduser("~/.config/session-board/clear-links.json")
_CLEAR_LINK_WINDOW = 120        # 秒。pending 标记的有效期，超时作废（防陈旧误链）
_CLEAR_LINK_TTL_DAYS = 30       # 天。继承来的名字保留多久，过期清掉防文件无限增长


def _load_json_dict(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_json_dict(path: str, d: dict) -> bool:
    """原子写（同目录 tmp + os.replace）。失败静默——延续是锦上添花，不该拖垮 hook。"""
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(d, fh, ensure_ascii=False)
        os.replace(tmp, path)
        return True
    except Exception:
        return False


# ── 改名台账：记住「用户亲手改的名字」，并在 CLI 把它盖回去时守住 ──────────────
#
# ## 为什么需要
#
# tab 名就是官方面板记着的会话摘要，CLI 在 restore 时会把它**写回 transcript**。
# 而我们自己（`_pin_untitled_title`）给无名会话钉的那个派生名，正是被它吃进 summary 的
# 那一个 —— 于是链条成了：**我们钉名 → CLI 长期持有 → 用户改名打不过它**。
#
# 按写入者指纹分开数（我们 `json.dumps` 默认分隔符带空格、CLI 写紧凑形）：
# `24b6c96b` 里用户改成「生态报告」之后 **42 秒**被 CLI 盖回，其后 13.5 小时 / 101 次
# CLI 写旧名、一次都没认，直到用户第二次改名才立住。全语料 27 个用户改名事件里
# **5 个（18.5%）最终名字丢了**，最坏的 `d3b57d25` 被 CLI 写旧名 **140 次从未采纳**。
#
# ## 为什么上限是 20 而不是 140
#
# **20 不是为了赢，是给我们自己的写入量封顶。** 这个毛病的根子就是「我们写太多」
# ；
# 为了赢某一类再写 140 次，等于把自己定的罪原地复刻一遍。
# 触顶之后**按设计认输**，把 `rename_lost` 亮在行上 —— 明确告诉用户「这个名字我守不住了」，
# 比假装守得住诚实。
#
# ## 面板改名怎么认
#
# 台账守的是**用户最近一次表达的名字**，不只是经 `--rename` 记下的那一个。原来的判据只比
# 「台账名」与「末位 custom-title」，不看末位是谁写的：用户在官方面板或 `/rename` 里改名，
# 被当成 CLI 写回旧摘要，下一轮扫描（约 5 秒）就被盖回。凡经 `--rename` 进过台账的会话
# （看板按钮、spawn-session 给编排会话补前缀、派线认领、接力会话手跑的改名）30 天内都会这样，
# 实测一个编排会话一天被盖回两次。
#
# 三种写入者的行首不一样（本机 152 份 transcript，CLI 2.1.306–2.1.331）：
#
# | 写入者 | 行首 | 行数 |
# |---|---|---|
# | 官方面板 / `/rename` | `{"type":"custom-title","sessionId":`（紧凑、sessionId 在前），随后一行 customTitle 在前的同名行 | 9，全在改名时刻 |
# | CLI 回写摘要 | `{"type":"custom-title","customTitle":`（紧凑、customTitle 在前） | 2988 |
# | 我们（`rename_session`） | `{"type": "custom-title"`（json.dumps 默认分隔符带空格） | 141 |
#
# `agent-name` 行不能当信号：它记的是 CLI 内存里那个名字，可能就是旧摘要。
# 所以 `_scan_file_raw` 记下最后一条原生改名行的名字（之后我们又写过就清空），
# `defend_rename` 见它跟台账不同就改认：台账改记它、`tries` 归零，再照旧比较。
#
# 已知认不出的两种：CLI 若把回写摘要也改成 sessionId 在前，会把旧摘要当新意图改认（退回到没有
# 台账时的样子）；改名只落旁挂文件 `custom-title.json`、不写 transcript 行时认不出，照旧被盖回。
RENAMES_PATH = os.path.expanduser("~/.config/session-board/renames.json")
_RENAME_TTL_DAYS = 30
RENAME_DEFEND_MAX = 20          # 最多替用户追写几次，见上面「为什么是 20」
NATIVE_RENAME_PREFIX = '{"type":"custom-title","sessionId":'   # 官方面板 / `/rename` 的改名行
OURS_TITLE_PREFIX = '{"type": "custom-title"'                  # `rename_session` 写的行


def _rename_key(session_id: str, project_dir: str) -> str:
    return f"{session_id}|{project_dir}"


def load_renames() -> dict:
    """读台账，**并在读的时候就把过期 / 坏条目滤掉**。

    ⚠️ TTL 必须在读侧也拦一道，别学 `_load_clear_links()` —— 它只在写路径清理，
    于是过期条目会一直被读出来用（同文件里那条已知的懒清理 bug）。
    """
    doc = _load_json_dict(RENAMES_PATH)
    cutoff = time.time() - _RENAME_TTL_DAYS * 86400
    out = {}
    for k, v in doc.items():
        if not isinstance(v, dict):
            continue
        ts, title = v.get("ts"), v.get("title")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool) or ts < cutoff:
            continue
        if not isinstance(title, str) or not title:
            continue
        out[str(k)] = v
    return out


def _merge_rename(key: str, mutate) -> bool:
    """**重读 + 只合并自己那一条**，不整表 read-modify-write。

    改名走的是另一个进程（扩展的 `runScript`），而看板一轮扫描要 5~7 秒。
    若看板在轮首 load、轮尾整表写回，用户在这中间按下的改名条目会被整表覆盖 ——
    守名永不启动，而所有闸都是绿的。

    ⚠️ 【已知残留，别写成"解决了"】这只是把窗口从秒级压到微秒级，**不是锁**。
    两个进程仍可能同时 load 到同一份旧表、各自写回，后写的赢（lost-update）。
    与 `_heal_scrolled_title` 的写前复核同一性质：收窄，不是消除。
    """
    doc = _load_json_dict(RENAMES_PATH)
    cur = doc.get(key)
    nxt = mutate(dict(cur) if isinstance(cur, dict) else {})
    if nxt is None:
        if key not in doc:
            return True
        doc.pop(key, None)
    else:
        doc[key] = nxt
    return _save_json_dict(RENAMES_PATH, doc)


def record_rename(session_id: str, project_dir: str, title: str) -> bool:
    """记下「用户要这个名字」。`tries` 归零 —— 这是一次新的意图，不是上一轮的延续。"""
    return _merge_rename(_rename_key(session_id, project_dir),
                         lambda _cur: {"title": title, "ts": time.time(), "tries": 0})


def _bump_rename_tries(session_id: str, project_dir: str) -> bool:
    """争夺次数 +1。**只在真的追写了那一轮调**，`ts` 不动（否则 TTL 永不到期）。"""
    return _merge_rename(
        _rename_key(session_id, project_dir),
        lambda cur: {**cur, "tries": int(cur.get("tries") or 0) + 1})


def forget_rename(session_id: str, project_dir: str) -> bool:
    """删条目（会话进回收站时调，与 set_group_id / clear_forget / set_done 同一做法）。"""
    return _merge_rename(_rename_key(session_id, project_dir), lambda _cur: None)


def clear_mark_pending(cwd: str, session_id: str, title: str, group_id: str) -> bool:
    """SessionEnd(reason=clear) 调：记下这个 cwd 刚 /clear 掉的会话，等新会话来认领。
    顺手清掉同文件里已超窗的陈旧标记（别的 cwd 上次没被认领的）。
    事项归属（work index）0.65.0删除，pending 只记分组与名字。
    """
    if not cwd or not session_id:
        return False
    d = _load_json_dict(CLEAR_PENDING_PATH)
    now = time.time()
    d = {k: v for k, v in d.items()
         if isinstance(v, dict) and now - float(v.get("ts") or 0) <= _CLEAR_LINK_WINDOW}
    ent = {"sid": session_id, "title": title or "", "gid": group_id or "", "ts": now}
    d[cwd] = ent
    return _save_json_dict(CLEAR_PENDING_PATH, d)


def clear_claim(cwd: str, new_session_id: str) -> bool:
    """SessionStart(source=clear) 调：认领本 cwd 的 pending 标记，继承分组与名字。
    认领即消费（无论继承是否全部成功都删标记），防同一标记被二次认领误链。
    返回是否真的认领到。"""
    if not cwd or not new_session_id:
        return False
    d = _load_json_dict(CLEAR_PENDING_PATH)
    ent = d.pop(cwd, None)
    if not isinstance(ent, dict):
        return False
    _save_json_dict(CLEAR_PENDING_PATH, d)          # 先消费，后继承
    if time.time() - float(ent.get("ts") or 0) > _CLEAR_LINK_WINDOW:
        return False                                # 陈旧标记：已消费掉，但不继承
    if ent.get("gid"):
        set_group_id(new_session_id, str(ent["gid"]))
    title = str(ent.get("title") or "")
    if title:
        links = _load_json_dict(CLEAR_LINKS_PATH)
        cutoff = time.time() - _CLEAR_LINK_TTL_DAYS * 86400
        links = {k: v for k, v in links.items()
                 if isinstance(v, dict) and float(v.get("ts") or 0) >= cutoff}
        links[new_session_id] = {"title": title, "ts": time.time()}
        _save_json_dict(CLEAR_LINKS_PATH, links)
    return True


# 事项归属（work index）的 `/clear` 延续0.65.0删除：老 clear-links.json 里
# 留着的 `wid`/`wtitle` 键不读即可，不迁移；名字与分组的延续照旧（`_load_clear_links`）。


def _load_clear_links() -> dict:
    """{session_id: 继承来的名字}。快照层每次 load 一次，批量回填。"""
    out = {}
    for sid, v in _load_json_dict(CLEAR_LINKS_PATH).items():
        if isinstance(v, dict) and v.get("title"):
            out[str(sid)] = str(v["title"])
    return out


def clear_forget(session_id: str) -> None:
    """会话被删时清链条目（跟清孤儿分组同理，防文件无限增长）。"""
    if not session_id:
        return
    links = _load_json_dict(CLEAR_LINKS_PATH)
    if links.pop(session_id, None) is not None:
        _save_json_dict(CLEAR_LINKS_PATH, links)


# —— 上下文占用百分比：transcript 记的 model 无 [1m] 后缀，无法区分 1M/200k 窗口。
# 启发式：观测 ctx_tokens>200k 必是 1M 会话（200k 早压缩了）；否则按 200k 算。
# CUTLET_CTX_WINDOW 环境变量可显式覆盖（扩展按用户配置传入）。——
_CTX_WINDOW_LARGE = 1_000_000
_CTX_WINDOW_SMALL = 200_000


def _ctx_window(ctx_tokens: int) -> int:
    env = os.environ.get("CUTLET_CTX_WINDOW")
    if env:
        try:
            v = int(env)
            if v > 0:
                return v
        except Exception:
            pass
    return _CTX_WINDOW_LARGE if ctx_tokens > _CTX_WINDOW_SMALL else _CTX_WINDOW_SMALL


def _ctx_pct(ctx_tokens: int) -> float:
    """返回 0-100 的百分比（1 位小数），封顶 99（避免显示 100%+）。ctx=0 → 0。"""
    if ctx_tokens <= 0:
        return 0.0
    return min(99.0, round(ctx_tokens / _ctx_window(ctx_tokens) * 100.0, 1))


# —— i18n（SSOT）——
# 所有【用户可见】串集中在此，看板/toast hook/VSCode 扩展都引用同一份 key。
# 改文案、加语言只动这里。注意：英文标签宽度影响终端列宽对齐，已选短词。
_STR = {
    "zh": {
        "state.RUN": "运行", "state.STALLED": "卡住?", "state.TAKEOVER": "接管",
        "state.PENDING": "待答", "state.UNKNOWN": "未知",
        "state.AWAIT_PERM": "等授权", "state.DONE": "已结束", "state.INTERRUPTED": "已中断",
        "state.THINKING_STALL": "无响应",
        "col.state": "状态", "col.title": "标题", "col.branch": "分支",
        "col.proj": "项目", "col.mem": "内存", "col.cpu": "CPU", "col.ago": "活动",
        "col.total": "累计", "col.ctx": "上下文",
        "act.group": "归组", "group.ungrouped": "未分组",
        "bar.budget": "预算", "bar.mem": "内存", "bar.cpu": "CPU", "bar.disk": "磁盘",
        "bar.est": "估算", "bar.priceTable": "价格表", "bar.spend": "本周花费", "bar.budgetUnknown": "周上限未知",
        "bar.env": "开发环境", "bar.avail": "可用",
        "board.title": "会话看板", "board.total": "共 {n} 个",
        "board.empty": "（窗口内无活跃会话）",
        "watch.refresh": "每 {s}s 刷新", "watch.scroll": "滚轮/↑↓ 滚动",
        "watch.quit": "Ctrl-C/q 退出",
        "watch.page": "第 {a}–{b} / 共 {n}", "watch.pagehint": "滚轮/↑↓/PgUp-PgDn 滚动",
        "err.fetch": "看板取数失败",
        # 接线体检。这两条**必须出现在界面上**：它们要说的正是「我这会儿判不准」，
        # 而原来这种情况下看板什么都不说、照常给一个自信的绿色。
        "wiring.unwired": "[!] 等授权探测未接线（{n} 个项目）：标 ? 的行分不清在跑、还是卡在权限等你点。修法见 README「hook注册」",
        "wiring.silent": "[!] 等授权 hook 注册了但收不到信号（{n} 个项目）：路径失效，或 python 起不来",
    },
    "en": {
        "state.RUN": "run", "state.STALLED": "stuck?", "state.TAKEOVER": "ready",
        "state.PENDING": "wait", "state.UNKNOWN": "?",
        "state.AWAIT_PERM": "perm?", "state.DONE": "done", "state.INTERRUPTED": "broken",
        "state.THINKING_STALL": "quiet?",
        "col.state": "state", "col.title": "title", "col.branch": "branch",
        "col.proj": "project", "col.mem": "mem", "col.cpu": "CPU", "col.ago": "ago",
        "col.total": "total", "col.ctx": "ctx",
        "act.group": "group", "group.ungrouped": "Ungrouped",
        "bar.budget": "budget", "bar.mem": "RAM", "bar.cpu": "CPU", "bar.disk": "disk",
        "bar.est": "est.", "bar.priceTable": "prices", "bar.spend": "week spend", "bar.budgetUnknown": "Weekly limit unknown",
        "bar.env": "dev env", "bar.avail": "free",
        "board.title": "Session Board", "board.total": "{n} total",
        "board.empty": "(no active sessions in window)",
        "watch.refresh": "refresh {s}s", "watch.scroll": "wheel/↑↓ scroll",
        "watch.quit": "Ctrl-C/q quit",
        "watch.page": "{a}–{b} / {n}", "watch.pagehint": "wheel/↑↓/PgUp-PgDn to scroll",
        "err.fetch": "board fetch failed",
        "wiring.unwired": "[!] permission detection not wired ({n} projects): rows marked ? may be running, or stuck waiting for your approval. See README \"hook registration\"",
        "wiring.silent": "[!] permission hook is registered but has gone quiet ({n} projects): stale path, or python cannot run",
    },
}


def resolve_lang(explicit: str | None = None) -> str:
    """定语言：显式 --lang 优先；否则看 LANG/LC_ALL（zh* → zh）；默认 en。

    默认 en 而非 zh：marketplace 面向全公司，非中文环境拿到英文更合理；
    中文用户系统 locale 多为 zh_CN.UTF-8，会自动命中 zh。
    """
    if explicit in ("zh", "en"):
        return explicit
    loc = (os.environ.get("LC_ALL") or os.environ.get("LANG") or "").lower()
    return "zh" if loc.startswith("zh") else "en"


def tr(lang: str, key: str, **kw) -> str:
    """取译文，缺失回退 en 再回退 key 本身；kw 做 .format 插值。"""
    s = _STR.get(lang, _STR["en"]).get(key) or _STR["en"].get(key) or key
    return s.format(**kw) if kw else s


def _short_prompt(text: str, width: int = 26) -> str:
    """把用户输入压成一行短标题：折行/多空白压成单空格，按【显示宽度】截断（CJK 占 2 列）。"""
    t = " ".join((text or "").split())
    if not t:
        return ""
    out, w = [], 0
    for ch in t:
        cw = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if w + cw > width:
            return "".join(out) + "…"
        out.append(ch)
        w += cw
    return "".join(out)


# 不是人话的文本块，从开头匹配：以`<`加小写字母开头的注入标签（如`<system-reminder>`，
# 标签名后须紧跟空白或`>`），或顶格的中断标记`[Request interrupted by user…]`。
# 中断标记前不许有空白：`_human_text`拿原文直接比，`_first_prompt_from`已先去过空白。
_PROMPT_SKIP_RE = re.compile(r"\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\]")
# slash command的命令名：第1组是标签之间的原文，不跨行、不去空白，可以为空。
_CMD_NAME_RE = re.compile(r"<command-name>(.*?)</command-name>")
# `!`开头的shell输入：第1组是标签之间的命令，可以跨行。
_BASH_INPUT_RE = re.compile(r"<bash-input>(.*?)</bash-input>", re.S)
_FIRST_PROMPT_MAX = 200   # 首句最多保留的码点数，超过截断加省略号


def _first_prompt_from(rec: dict, state: dict) -> str:
    """从一条transcript记录里抽「像人打的第一句话」，抽不到返回空串。

    第一条user记录未必是人打的字：可能是注入的上下文块、工具回填、中断标记或slash command，
    这些都跳过。slash command的命令名记进`state["cmd_fallback"]`，只记整份扫描里见到的
    第一个，没有人话时由调用方拿来兜底。工具回填的记录整条作废，不管前面有没有文本块。
    """
    if rec.get("type") != "user":
        return ""
    # 只认布尔真：别的真值不是这两个标记的写法
    if rec.get("isMeta") is True or rec.get("isCompactSummary") is True:
        return ""
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return ""
    content = msg.get("content")
    texts: list = []
    if isinstance(content, str):
        texts.append(content)
    elif isinstance(content, list):
        for blk in content:
            if not isinstance(blk, dict):
                continue
            kind = blk.get("type")
            if kind == "tool_result":
                return ""
            if kind == "text" and isinstance(blk.get("text"), str):
                texts.append(blk["text"])
    for raw in texts:
        t = raw.replace("\n", " ").strip()
        if not t:
            continue
        m = _CMD_NAME_RE.search(t)
        if m:
            if "cmd_fallback" not in state:
                state["cmd_fallback"] = m.group(1)
            continue
        m = _BASH_INPUT_RE.search(t)
        if m:
            return "! " + m.group(1).strip()
        if _PROMPT_SKIP_RE.match(t):
            continue
        if len(t) > _FIRST_PROMPT_MAX:
            return t[:_FIRST_PROMPT_MAX].strip() + "…"
        return t
    return ""


@dataclass
class SessionInfo:
    session_id: str        # transcript 文件名（去 .jsonl）
    slug: str              # plan mode 的随机代号（= `~/.claude/plans/<slug>.md` 的文件名）
                           # ——**不是 VSCode tab 名**，整个不在标题链里，见 title()
    custom_title: str      # 用户手动命名的 tab 名（最高优先级）。**扫全文取最后一条**：
                           # tab 用的是内存里那份，跟 64 KiB 窗口无关，见 title()
    custom_title_windowed: bool  # 那一行还落在官方窗口里吗。**只影响要不要补写**
                                 # （restore 时官方按窗口重读），不影响显示。见 _heal_scrolled_title
    ai_title: str          # AI 生成的 tab 名（次优先级）。同样扫全文
    ai_title_windowed: bool      # 同 custom_title_windowed
    cwd: str               # 会话工作目录
    git_branch: str
    last_ts: str           # 最后一条消息的 timestamp（ISO 字符串）
    mtime: float           # 最后活动时刻（epoch 秒）：最后一条真实消息的 timestamp，取不到才退回文件 mtime。
                           # 名字是历史遗留，**不是文件 mtime**（元数据行也会刷新文件 mtime，见 `activity =` 那段）
    state: str
    project_dir: str       # transcript 所在的 project 目录名
    # 同一个 session_id 还在【别的】 project 目录下出现过（graft 的原件 / 快照），去重时
    # 被丢掉的那些目录名。为什么必须留着：graft 只复制 .jsonl，**不复制 subagents/ 边车
    # 目录**，而去重偏爱主区那份 —— 幸存者的 project_dir 底下没有边车目录，
    # has_teammates 就假阴了（内容其实完好，只是入口没了）。见 iter_sessions 去重段
    # 与看板 _teammate_dir_of。dataclass 的可变默认值必须走 default_factory。
    alt_project_dirs: list[str] = field(default_factory=list)
    # 进程指标（由看板调 system_metrics.proc_map() 后回填；hook 不填，留默认）
    pid: int = 0           # 对应 claude 进程 PID（0=未匹配到/进程已退出）。先按 CLI 会话
                           # 注册表认，再按 argv 的 --resume 补；两条都认不出才是 0。
    rss_mb: float | None = 0.0  # 常驻内存MB；None=未采集
    cpu_pct: float | None = 0.0  # 瞬时 CPU%（/proc jiffies 差）；None=未采集或首帧无基线，显 '…'
    # —— CLI 会话注册表给的事实（`system_metrics.cli_registry()`，看板 _enrich_proc 回填）——
    # 这六个都**只在本机有意义**：不进 session_wire 的出境档位，不进扩展 scrub()。
    in_host: bool | None = None  # 进程是不是本窗口扩展宿主起的（扩展经 CUTLET_HOST_PID 传入宿主 pid，
                                 # 往上找至多 4 层）。None = 不知道（没设环境变量：终端版看板、
                                 # --explain），**不是**「不在本窗口」。见 system_metrics.in_host
    cli_holder: str = ""        # 注册表说它开在哪：terminal / vscode / desktop / other；空 = 没有被
                                # 采用的记录（argv 认出的、认不出的）。见 system_metrics.cli_holder
    cli_status: str = ""        # busy / idle / waiting / shell；空 = 这个会话没有被采用的记录
                                # （含 CLI 用了我们不认识的状态名）。非空 ⇒ 由 cli_override() 改判
    cli_waiting_for: str = ""   # status=waiting 时的原因（permission prompt / input needed …）
    cli_status_ts: float = 0.0  # 注册表最近一次改 status 的时刻（秒）。比 transcript 旧时暂不改判
    cli_unreadable: str = ""    # 注册表里有这个会话的记录但认不出（格式可能变了）时的原因。
                                # 非空 ⇒ 这一行「说不准」：干活形态挂 ?、进程认不出也不判已中断
    real_state: str = ""   # 被 overlay 覆盖前的真实判定（现在只剩 teammate 上卷会覆盖）；否则留空。
    bucket: str = ""        # 三档主状态：busy / ready / done。UI 按它分栏，按 state 上色。
                            # 【口径 SSOT 在后端】前端别自己再推一遍，三套口径并存必然打架。
    teammates_running: int = 0   # 活跃 teammate 数（编排主控用；看板 _enrich_teammates 回填，hook 不填）
    has_teammates: bool = False  # 这个会话**有没有过** subagent（含已全部结束的）。
                                 # 与 teammates_running 语义不同：后者是「此刻还在跑几个」。
    teammates_total: int = 0     # 这个会话**一共派过几个** agent（含已结束、含 Workflow 深层）。
                                 # running ⊂ total，**是子集不是同类项**，UI 写 `2/5` 不相加。
                                 # 0 有两种含义：没派过（has_teammates=False），或没数出来
                                 # （取不到时前端退化成不带数字的 `▸`，别把 0 当"没派过"渲染）。
                                 # 判据是边车目录存不存在（一次 stat），所以对 Workflow 工具派生的
                                 # agent 同样成立 —— 它们落在 subagents/workflows/<runId>/ 下，
                                 # 深两层但目录在（teammates_running 也已改成递归枚举，两者不再打架）。
                                 # 看板 _enrich_teammates 回填。
    awaiting_user: bool = False  # 末条是交互式工具(AskUserQuestion/ExitPlanMode)=真在等你，禁止被 teammate overlay 盖掉
    pending_interactive: bool = False  # 你上一句话之后还有没回结果的交互式工具调用（末条可能是并行
                                       # 工具的结果，见 `_scan_file_raw`）。只在 CLI 会话注册表说「在等」
                                       # 时参与判断等的是什么（`cli_override`），不单独改状态
    perm_blind: bool = False # 「这一行说不准」：它本**有资格**被 AWAIT_PERM 覆盖（进程活着 +
                             # 干活形态 + 静默超宽限期），但该项目的 hook 没接线，拿不到判据。
                             # 【标记不是状态】—— 不动 state、不动颜色、不进 _STATE_ORDER，
                             # 只让 UI 加个问号。口径在后端算（复用 _reclassify_with_proc 里的
                             # WORKING），前端别自己再推一遍，同 bucket 那条。
    total_tokens: int = 0   # 累计处理 token（input+output+cache_creation，排除 cache_read 重读）
    ctx_tokens: int = 0     # 当前上下文规模，同官方「N tokens in context」：最后一条主线程
                            # assistant 的 input+cache_creation+cache_read+output，压缩边界归零
    ctx_pct: float = 0.0    # ctx_tokens 占上下文窗口的百分比（0-100，见 _ctx_pct 启发式）
    # Claude Code：本周目录价；Codex：流水线Claude调用累计成本（不含Codex额度）。
    # 金额单位美元；`None` = 对应口径没有计费记录，渲染端画 `-`。
    # ⚠️ **本文件不计算它**，也**不许为它 import `system_metrics`**（那边惰性 import 本文件，
    # 连上就成环）。由 `session_board._enrich_cost()` 从 `usage_snapshot()["est_by_session"]`
    # 事后赋值 —— 这是个纯数据字段，`asdict(self)` 自动把它带进 `--json` / `--json-full`。
    cost_usd: "float | None" = None
    own_cost_usd: "float | str | None" = ""  # Codex自身：空串=未物化，None=无法计价，0=有效零用量。
    group: str = ""         # 会话所属组名（用户归组，空=Ungrouped）。对外契约一直是组名字符串
    group_id: str = ""      # 所属组 id（空=未分组）。归组 QuickPick 用；渲染仍按 group 名分桶
    title_inherited: bool = False  # 名字是 /clear 延续来的（非用户在本会话改的）→ UI 挂 ↻ 角标
    rename_lost: str = ""   # 非空 = 你改的这个名字**我们守不住了**（替你追写 RENAME_DEFEND_MAX
                            # 次仍被 CLI 盖回）→ UI 挂角标。值就是你当初改的那个名字。
                            # 【进公开面】前端要显示它，与 scanned_size 相反，别 pop。
    native_rename: str = ""  # 用户在官方面板 / `/rename` 里改的名字：最后一条原生改名行的 customTitle，
                             # 它之后鸡排哥又写过 custom-title 行就为空。**只给 defend_rename 改认用**，
                             # 内部工序、与 scanned_size 同类，as_dict 里 pop 掉。指纹见台账说明「面板改名怎么认」。
    scanned_size: int = 0   # 本轮 _scan_file 开读那一刻的文件大小，**只给写前复核用**。
                            # 【必须有默认值】前 12 个字段无默认，而 SessionInfo(...) 有 9 处
                            # 手写构造点（自测/用例），加无默认字段会让 --selftest 在第一条
                            # 断言之前 TypeError、整套零执行而 CI 全绿 —— 这个坑发生过两次，
                            # 见 .github/workflows/ci.yml cutlet-bro job 里那段沿革。
                            # 【不进公开面】as_dict() 会 pop 掉它：它是内部工序，
                            # 漏出去就成了 --json-full 契约的一部分，而没有任何闸管这件事。
    manual_done: bool = False  # 你亲手点过 ✓ 结束（现在是 DONE 的【唯一】来源）→ ✓ 角标 + 60 天归档线
    first_prompt: str = ""  # 会话的**第一句人话**，用 `_first_prompt_from` 抽。
                            # 无名会话钉名时写的就是它，钉上之前也拿它占位。见 title()。
    first_command: str = ""  # 首个真实用户slash命令；内部任务事实，不参与标题、不进入as_dict。
    prompt_count: int = 0   # 这个会话前后换过几次话题（相邻去重后的 lastPrompt 条数）。
                            # **只用来判该不该钉名**：==1 说明首条即末条，两边怎么算都一样，
                            # 不用钉；>=2 才有分歧空间。见 _pin_untitled_title。
    live: bool = False      # 【删除相关 UI 的唯一判据】pid>0 或 transcript 2 分钟内动过。
                            # 别再在前端各算各的：pid>0 / state 属活跃态 / 后端 looks_live
                            # 三套口径并存时，同为 ready 的两行会一个灰一个亮，且【亮的那个
                            # 才是不该点的】（pid=0 的活会话正是 P0 的根源）。看板回填。
    entrypoint: str = ""    # 会话入口（claude-vscode / cli / sdk-cli…）。sdk-cli=SDK 无头通道
    virtual_group: str = ""  # 派生的虚拟分组（worktree / headless），空=正常会话。【不落盘】
    pipeline: bool = False   # 流水线起的一次性 `claude -p`（0.63.0，见 `is_pipeline`）。【不落盘】
    handler: str = "human"  # 本帧接手者：human / agent。derive_handlers每帧派生，不落盘。
    worktree: str = ""       # 【出生地】transcript 落在哪个 worktree 的 project 目录下。
                             # 与 virtual_group 解耦：手动归组后 virtual_group 会清空，
                             # 但这条事实不变。**⤵ 嫁接的资格判据只认它**——它回答的是
                             # 「transcript 不在本工作区目录下、本窗口 resume 不到」。
    worktree_seen: str = ""  # 【干活的地方】本会话**最后一次**把 cwd 落在哪棵 worktree 里。
                             # 与上面那个是两个事实，别合并：会话可以出生在主 checkout
                             # 却整天在 worktree 里干活（Bash 里 cd，不改会话根），
                             # 也可以出生在 worktree 却此刻站在主树上（回去 approve/merge）。
                             # 只用于徽章显示，**不参与嫁接判据**。
    # —— 接力链。原料由 `_scan_file_raw` 顺手采，`derive_chains` 每帧派生，
    #    **不落盘**。边只从 transcript 推：上一棒用 Write/Edit/Bash 写过 `handoff-*.md`、
    #    下一棒的首条人话提到它。auto-handoff 或 spawn-session 起的子会话首条消息里还有一句「上一棒会话 <uuid>」，
    #    那句话是两边唯一的约定（`tools/spawn-session.py` 的 `build_prompt`）。
    handoff_ref: str = ""         # 首条人话里提到的第一个交接文件（原样路径）
    handoff_parent_hint: str = "" # 起会话前缀里的上一棒 sid
    handoff_branch_prefix: bool = False  # 首条人话以「（分支交接：」开头（0.11.27）：交接文件没有声明时据此判分支
    handoff_writes: list = field(default_factory=list)  # [[路径, ts], ...]；内部工序，as_dict 里 pop 掉
    handoff_kinds: list = field(default_factory=list)   # [[路径, 声明时刻, 类型], ...]：本会话
                             # 写进交接文件第一行的「交接类型」，类型 relay / branch / ""（删掉了声明）。
                             # 跟 handoff_writes 分开存：只改声明行的 Edit 不算写入，两者的时刻不是同一个。同上 pop 掉
    first_user_ts: float | None = None  # 首条人话的时刻：选「写在它之前的最后一个写入者」、排棒次
    first_turn_origin: str = ""   # 首条提示记录（含斜杠命令）的 `turnOrigin`：人敲的是 human，
                                  # `claude -p` 开的是 sdk。老版本 CLI 不写这个字段，空串按人开的处理
    pending_tool: dict = field(default_factory=dict)  # 扫完时仍没回结果的最后一个工具 {name, brief}。
                             # 只喂「等你」那句 tooltip。brief 可能含命令原文，**不出境**
                             # （不在 scrub 白名单里，status_server 也不放行）。
    # 定时（0.11.22）：/loop 在等下一次触发。【标记不是状态】—— 状态照旧是 TAKEOVER，前端据此把
    # 「接管」换成「定时」、不算该你动手。原料 `timers` 来自扫描（只存事实，进缓存）；
    # 两个对外字段在 `_reclassify_with_proc` 里按 now 与进程启动时刻现算，见 `pick_wake`。
    timers: list = field(default_factory=list)   # [{kind, next, set, ...}]，内部工序，as_dict 里 pop
    proc_started: float = 0.0   # 进程启动时刻（epoch 秒，由 ps 的 etime 换算）；0 = 不知道。内部，pop
    wake_next_ts: float = 0.0   # 下次触发（epoch 秒）；0 = 没有在等的定时
    wake_every: str = ""        # 循环任务、又不知道下次时刻时：CLI 给的 humanSchedule 原文
    # 后台（0.11.23）：说完一轮、run_in_background 的命令还在跑。同样是【标记不是状态】。原料两样：
    # `bg_elapsed` 来自进程树（system_metrics._bg_shells），`last_human_ts` 来自扫描（进缓存）；
    # 两个对外字段在 `_reclassify_with_proc` 里现算，见 `pick_bg`。
    bg_elapsed: list = field(default_factory=list)  # 各条后台命令已跑秒数，内部，as_dict 里 pop
    last_human_ts: float = 0.0  # 你最后一句话的时刻（epoch 秒）；0 = 没找到。内部，pop
    last_sdk_ts: float = 0.0    # 最后一条 `claude -p` 提示的时刻（0.15.0，不算人话，只给后台用）。内部，pop
    bg_cmds: int = 0            # 算数的后台命令条数；0 = 不显示「后台」
    bg_since: float = 0.0       # 其中最早一条的启动时刻（epoch 秒）
    chain_id: str = ""       # 链根 sid（本帧里最早那一棒）；空 = 不在任何 ≥2 棒的链里
    chain_pos: int = 0       # 第几棒（1 起，按 first_user_ts 排）
    chain_len: int = 0       # 本帧里这条链有几棒
    chain_parent: str = ""   # 上一棒 sid（链根为空）
    chain_truncated: bool = False  # 链根自己也是读交接文件开场的，但上一棒不在本帧（更早的棒没加载）
    handed_off: bool = False # 已交接（v0.11.13）：有下一棒，且下一棒开场后自己没再干活。
                             # 进不进 done 还要看分桶时的状态，见 `closed_by_handoff`
    branch_of: str = ""      # 派出它的会话 sid：只记声明为分支的边，
                             # 一棒交出好几件接力活的不算（那一棒是交接完了，不是在编排）。前端据此排扇出组
    # —— 回报边。`attach_reports` 每帧从 spawn-session 的状态目录读，
    #    不进扫描缓存、不出境（不在 session_wire.PROFILES 里）。没有状态记录的会话全是空值。
    report_state: str = ""   # none（还没回报）/ unread / read / changed（读后又改）
    report_status: str = ""  # 回报文件第二行 `状态：` 后的原文：完成 / 未完成 / 等拍板 / 未完成（兜底）
    report_path: str = ""    # 回报文件绝对路径（前端点徽章打开它）
    stop_cause: str = ""     # 最新一份状态记录是环境停机打断、还没被revive处理时为 "env_stop"
    report_mtime: float = 0.0
    report_read_at: float = 0.0  # 派出者最后一次 `read` 的时刻；0 = 没读过
    # —— 生命周期判定。`attach_verdicts` 每帧从 `LIFECYCLE_LEDGER` 读，同回报边：
    #    不进扫描缓存、不出境。没判过的会话全是空值。
    verdict: str = ""          # 最新判定：完成 / 未完成 / 等拍板 / 判定失败；空 = 没判过
    verdict_reason: str = ""   # 一句理由
    verdict_pending: str = ""  # 等拍板时要拍的事与选项、未完成时还差什么
    verdict_upto: float = 0.0  # 判定覆盖到的最后一条消息的时刻（epoch 秒，同 `mtime` 的口径）
    verdict_at: float = 0.0    # 判定时刻
    verdict_mem_n: int = 0     # 这次判定写进记忆的条数
    verdict_dispatched: str = ""  # 编排会话已为它派出的新会话ID（`session-lifecycle.py mark-dispatched`）
    superseded_by: str = ""       # 接着做它手上的事的会话：分支型交接写了 `接替：` 它，或ledger的dispatched行
    queued_by: str = ""           # 在编排派线队列里等续跑（0.57.0）：`orch-timers.json` 里未办的 spawn-queue 定时器点了它的ID前缀，值是定时器id
    pickup: str = ""              # 断线有人接（0.57.0）：`superseded` 已接替 / `queued` 排队续跑，`apply_pickup` 写；有它时 state 已覆盖成 TAKEOVER、real_state 存原来的 INTERRUPTED
    superseded_at: float = 0.0    # 被接替的时刻：接替者第一条消息的 `first_user_ts`（不在本帧的ledger接替者取行的 `at`）
    verdict_governs: bool = False  # 判定说了算：覆盖到最后一条消息、没有回报压着（见 `verdict_governs`）。巡检摘要据它定线的状态
    # —— 归属。`derive_work` 每帧派生，不落盘、不出境（不在 session_wire.PROFILES 里）。
    work_item: str = ""      # 归属：`plan NNN` / `编排会话`；空 = 散会话（照原来的分组显示）
    also_on: str = ""        # 兼做：编排会话链上的会话声明了或被认领进的plan（`plan NNN`），只挂标记、不改归属
    orch_group: str = ""     # 事务组slug：只在 work_item 是编排会话时有值，`derive_groups` 每帧派生；
                             # 与上面UI本地的「分组」`group`/`group_id` 是两回事
    # 搜索靠你说过的话命中时那句话：`{ts, text}`，text是命中词前后各约40字。只在搜索帧里由
    # `iter_sessions` 填，每次扫描都是新的 SessionInfo，普通帧里恒为 None。不出境（不在 session_wire.PROFILES 里）。
    said_hit: "dict | None" = None
    native_origin: "dict | None" = None  # Read-only native provenance; never dispatch authority.
    native_parent_reason: str = ""       # Per-frame unresolved native edge evidence.
    source: str = "cc"     # 本机来源；Codex不走Claude进程重判与transcript归档。

    engine_run_dir: str = ""  # Codex运行目录；仅本机展示，不进入出境档位。
    # 外派到对端环境的线：`{env, session, attempt}`，`remote_source.remote_infos` 写；本机行为None。
    # 仅本机展示（「在哪」一列与悬停），不进出境档位。
    peer: "dict | None" = None

    @property
    def native_observation_only(self) -> bool:
        return bool(self.native_origin and self.native_origin.get("kind") in ("subagent", "child")
                    and not self.native_origin.get("managed"))

    @property
    def engine(self) -> str:
        """公开引擎名；dsh仅预留，目前没有对应的本机来源。"""
        return {"cc": "claude-code", "codex": "codex", "dsh": "dsh"}.get(self.source, "claude-code")

    @property
    def title(self) -> str:
        """看板标题：`customTitle > aiTitle > 首条 prompt`。

        ## 别再试图「复刻 tab 那条链」—— 这是本文件被改坏四次的唯一原因

        v1就是 `customTitle || aiTitle || 兜底`，**跟 tab 读同一批字段**，
        用了两个多月没人抱怨。后来为了「更忠实地对齐 tab」陆续加进 lastPrompt 槽、
        firstPrompt 槽、64 KiB 窗口，从此每版都在漂。

        加那些东西的理由是错的。官方 tab 名只在①发出第一条 prompt（还没有名字时才赋值）
        ②面板 restore/resume（用存下的摘要重新赋值）这两个时刻被赋值，之后再聊多少轮都不动。

        所以 tab 冻着首条还是某条历史末条，**取决于那个面板的经历，文件里读不出来**。
        「取首条」和「取末条」各对一半、互为对方的 bug 报告 —— 四版就是这么来回打的。

        ## 正确的做法是让两边读同一个字段，而不是猜对方读到了什么

        - **有 customTitle / aiTitle 的会话**：tab 也读它，天然一致。实测 123 个会话里
          114 个属于这类 —— 它们从来就没出过问题。
        - **一条 prompt 都没重复过的会话**：首条即末条，两边怎么算都一样。
        - **剩下的（无名 + 多轮）**：`_pin_untitled_title()` 主动写一行 custom-title
          把名字钉死，tab 随即跟上（官方列表同步会把 customTitle 灌进 summary）。
          实测这类只有 5 个 —— 整件事的规模就是 5 个会话。

        所以本属性里的「首条 prompt」只是**钉名落地前的占位**，不承担对齐职责。

        ## 三条别再踩

        - **slug 不在链里**。它是 plan mode 的随机代号（=
          `~/.claude/plans/<slug>.md` 的文件名），48 个有 slug 的会话里 46 个与 plan
          文件名逐字相同，且无一出现在没开过 plan 的会话里。
        - **别拿 64 KiB 窗口卡显示**。官方只在 restore 那一刻按窗口重读文件，平时 tab
          用的是内存里那份，看不看得见跟窗口无关。拿窗口卡显示 = 追着一个降级行为对齐，
          反而更不准。窗口现在只用来判「要不要补写」，见 `_heal_scrolled_title`。
        - **别去读 `window.tabGroups` 的标签反推**（v0.7.11/0.7.12 走过这条路，已删）。
          口头语「继续吧」在并行会话里必然撞名，认领需要候选池 + 歧义否决 + 约束传播，
          三层机制只为伺候 5 个会话，而钉名一行 append 就够了。
        """
        return (self.custom_title or self.ai_title
                or _short_prompt(self.first_prompt)   # 钉名落地前的占位，见上
                or f"(无标题 {self.session_id[:8]})")

    def as_dict(self) -> dict:
        d = asdict(self)
        d["title"] = self.title  # JSON 里也暴露最终显示标题
        d.pop("source", None)  # 内部分流名仍不公开；engine才是已登记的显示契约。
        if self.native_origin is not None:
            d["native_observation_only"] = self.native_observation_only
        else:
            d.pop("native_origin", None)
            d.pop("native_parent_reason", None)
        d["engine"] = self.engine  # 可加字段，不改变状态/bucket契约版本。
        # engine_run_dir有意留在本机JSON供引擎签悬停展示；已登记于CONTRACT，不进出境档位，远端scrub丢弃。
        # scanned_size 是内部工序（写前复核用的那个字节数），**不是对外契约**。
        # 这里 pop 掉是有意的：asdict() 会把新字段自动带进 --json / --json-full，
        # 加了没有任何闸会红，然后它就悄悄变成消费者依赖的契约了。
        d.pop("scanned_size", None)
        # native_rename 同理：守名改认的原料，不是对外契约。
        d.pop("native_rename", None)
        # handoff_writes 同理：它是推边的原料（一串路径 + 时刻），推完就没用了，
        # 留在 JSON 里只会让每行多背一份本机路径清单。handoff_kinds 一样。
        d.pop("handoff_writes", None)
        d.pop("handoff_kinds", None)
        # timers / proc_started 同理：是现算 wake_* 的原料，算完就没用了，不是对外契约。
        d.pop("timers", None)
        d.pop("proc_started", None)
        d.pop("bg_elapsed", None)        # 后台的原料，同上
        d.pop("last_human_ts", None)
        d.pop("last_sdk_ts", None)
        d.pop("first_command", None)
        return d


TAB_WINDOW_BYTES = 65536


def _tab_window_flags(off: int, nbytes: int, size: int) -> "tuple[bool, bool]":
    """一行落不落在文件首尾窗口里，返回`(in_head, in_window)`。

    `off`是这一行的起始字节偏移，`nbytes`是这一行含换行的字节数，`size`是开读前的文件
    字节数。in_head：行首落在头窗口里；in_window：在头窗口里，或这一行的最后一个字节落在
    文件最后一个窗口之内。面板恢复时只读得到这两段里的标题行。每次都现读模块级的
    `TAB_WINDOW_BYTES`，为None时视为不设窗口，两项都为真。
    """
    win = TAB_WINDOW_BYTES
    if win is None:
        return True, True
    in_head = off < win
    return in_head, in_head or off + nbytes > size - win


# ── 扫描缓存：没变的文件不重读 ────────────────────────────────────────────────
#
# ## 为什么需要（实测，不是"顺手优化"）
#
# 一次 `--json-full --window 0 --top 60` 要 7.1~7.6 秒，其中 `_scan_file` 411 次调用占
# 9.5 秒 CPU、`json.loads` 被调 138,888 次。而**6 秒内 127 个 transcript 只有 0~1 个变过**。
# 扩展 5 秒轮一次、上一拍没回来还跳拍 ⇒ 一行状态能落后 10~18 秒 ——
# 用户反复问的「需要我接管了，为什么看板还是绿的」有一半是这么来的。
#
# ## 正确性靠 `size`，不靠 mtime
#
# transcript 是纯追加（全仓唯一内容写入是 `rename_session()` 的 `open(path,"a")`），
# 所以 **size 不变 ⇒ 内容不变**，这一条就够了。`mtime_ns` 只是给 `graft_session()` 的
# `copystat()` 兜底 —— 那是全仓唯一会让 transcript 的 mtime 非单调前进的产线路径；
# 将来谁再加一条 `copystat`/`utime` 的路子，就可能造出真正的 key 碰撞。
# sid 也要校验：title 过滤依赖它（`d.get("sessionId") == session_id`）。
#
# ## 版本号进【文件名】，不进文件内字段
#
# 装机副本（.vsix 里那份）与源码树是两份独立产物，还会分批升级。两边共用一个缓存文件时，
# 只要 schema 对不上，双方每一拍都「丢弃整表 → 全量重扫 → 写回自己的版本」——
# **比不做缓存更慢，而三道闸一道都逮不到**（CI 只有一份副本）。
# 先例与口供见 `system_metrics.py` 的 `_est_cache_path()`：「分文件之后两边各缓存各的」。
#
# ## 路径【派生】，不另立顶层常量
#
# 同一份先例的第二条（`_no_bill_verdict_path()`）：「另立常量 = 用例写进用户真实缓存目录
# （TRASH_DIR 踩过）」，而且「开发者真实 HOME 里只要存在这个文件，101 条自测里就有 3 条
# 走错分支，CI 用空 HOME 跑恰恰是唯一看不见它的配置」。
# 所以 **`SCAN_CACHE_BASE` 是那个可被重定向的基准常量（它进 selftest 的 keep 元组），
# 真实路径由它派生**。
SCAN_CACHE_BASE = os.path.expanduser("~/.cache/session-board/scan-cache.json")
_SCAN_CACHE_VERSION = 16       # 增加native_rename；旧缓存必须重扫，不能把缺字段当成没有面板改名。
#   v1 → v2（0.7.29）：替身加了顶层 `local_echo`。老条目没有这个键，
#   `_is_local_cmd_echo` 会退回读正文 —— 而替身里正文已被丢成空串 ⇒ 恒判 False，
#   压缩完那些会话会继续绿着。**这正是「旧 schema 被当真」的样子**，所以要换文件名。
#   v2 → v3（0.9.0）：替身加了顶层 `user_interrupt`，同一个道理：替身把 text 项的正文
#   丢了，老条目判不出「你按了 Esc」。
#   v3 → v4（0.10.0）：`ctx_tokens` 改成官方口径（加 output、压缩边界归零）。键没变、值变了，
#   老条目照样读得出来却是旧口径 —— 不换文件名的话，没再动过的会话会一直显示旧数。
#   v5 → v6（0.11.13）：加了 `first_turn_origin`。老条目缺这个键会按人开的处理，
#   `claude -p` 开的探针就一直留在未分组，所以换文件名重扫。
# v6 → v7：加了 `handoff_kinds`（交接类型），`handoff_writes` 也不再收
#   只改声明行的 Edit。老条目读不到声明，标了分支的交接会一直按接力连着。
#   v7 → v8（0.11.19）：`first_turn_origin` 改从首条提示记录取（含斜杠命令）。键没变、值变了，
#   斜杠命令开场的 `claude -p` 探针在老条目里是空串，不换文件名就一直留在未分组。
#   v8 → v9（0.11.22）：加了 `timers`（/loop 的定时原料）。老条目没有它，在等定时的会话
#   会一直显示成「接管」。
#   v9 → v10（0.11.23）：加了 `last_human_ts`（后台的原料）。老条目没有它，后台命令一律不认。
# v10 → v11：加了 `handoff_branch_prefix`。老条目没有它，没声明的分支开场白认不出、按接力。
# v11 → v12：`claude -p` 的提示从 `last_human_ts` 挪到新键 `last_sdk_ts`。老条目里
#   续跑过的会话 `last_human_ts` 是续跑那一刻，回报读过、做完了也一直不自动了结。
#   v12 → v13（0.29.1）：不再收 `api-request-blob` 重放的消息。键没变、值变了：老条目里交接声明与写入的时刻
#   可能是空值，标了分支的交接被更早的接力声明盖过，不换文件名的话已停下的会话一直连错。
#   v13 → v14（0.57.0）：替身加顶层 `structured_done`。老条目没有这个键，替身里正文已丢，`StructuredOutput`
#   交完的一次性调用会一直按已中断显示。
#   v14 → v15：加了 `first_command`。
#   v15 → v16：加了 `native_rename`（守名改认的原料）。老条目没有它，用户在面板里改的名字认不出、照旧被盖回。
# 下面两个是**公开名**（同 `scan_cache_reset` / `scan_cache_file`）：增长封顶那两条闸要把
# 它们调小才跑得快，而 `test_eeg_boundary_gate` 的棘轮按「测试模块 → 模块.私名」记账 ——
# 为了让用例摸得着就给棘轮添一条债不划算。版本号仍是私的：用例从文件名里读得出来。
SCAN_CACHE_TTL_DAYS = 7         # 多久没被看见就淘汰。死 path（已 trash / 已删）靠它出局
SCAN_CACHE_MAX = 4000           # 硬上限，防病态增长（本机语料 ~630 个文件）
# 冷扫期间每隔多少秒把整表写一次盘。**默认 0 = 不周期写**，只在退出时写一次。
# 由 `session_board.py` 在一次性取数进程里打开（2.0）：扩展给取数进程 15 秒超时，
# 被超时掐掉（SIGTERM）时 atexit 不跑；只靠退出时写的话，缓存一冷就每拍从 0 扫、每拍超时，
# 看板一直是空的。周期写之后被掐掉最多丢一个间隔的进度。
# 默认关的理由：`status_server.py` 是 ThreadingHTTPServer，线程里周期写会和别的线程往表里插
# 条目撞上（遍历时 dict 变长）、还共用一个 `.tmp.<pid>`；`--watch` 是长寿进程，手里是开机时
# load 的旧表，周期写会把看板进程刚写的条目反复冲掉。这两类照旧只在退出时写。
SCAN_CACHE_FLUSH_EVERY_S = 0.0

# `--no-cache` 的总开关。**必须有一条真通到两个开缓存点的路** —— 否则闸②的
# 「带 / 不带对拍」根本没有入口可走，那条闸就成了摆设。
SCAN_CACHE_ENABLED = True

_SCAN_CACHE: "dict | None" = None      # 本进程那一张表，**load 一次、退出写回一次**（打开周期写时冷扫中途也写，见上）
_SCAN_CACHE_DIRTY = False
_SCAN_CACHE_LAST_FLUSH = 0.0           # time.monotonic()：load 时、每次写盘后更新
_SCAN_CACHE_STATS = {"hit": 0, "miss": 0, "degraded": ""}


def scan_cache_file() -> str:
    """缓存文件的真实路径 = 基准常量 + 版本号后缀。

    **公开名是有意的**（同 `scan_cache_reset`）：三道闸里有两道要摸这个文件
    （注入坏缓存、验版本号真的在文件名里），而 `test_eeg_boundary_gate` 的白名单棘轮
    按「测试模块 → 模块.私名」登记 —— 让用例去摸私名会平白给棘轮加一条债。
    """
    base, ext = os.path.splitext(SCAN_CACHE_BASE)
    return f"{base}-v{_SCAN_CACHE_VERSION}{ext}"


def _scan_cache_table() -> dict:
    """本进程的缓存表。**整个进程只 load 这一次** —— `_enrich_teammates` 挂在
    `iter_sessions` 外面，是第二个独立入口；两处各自 load / 写回就是进程内的 lost-update。
    """
    global _SCAN_CACHE, _SCAN_CACHE_LAST_FLUSH
    if _SCAN_CACHE is None:
        _SCAN_CACHE_LAST_FLUSH = time.monotonic()
        _drop_orphan_cache_tmps()
        # 写回挂 atexit，而不是指望每个调用方记得收尾：本进程有两个独立入口
        # （iter_sessions / _enrich_teammates），还有 --watch 这类不会正常走到底的路径。
        # 只在**真的用到缓存**时注册，所以 hook 那条路一行都不会多跑。
        import atexit
        atexit.register(scan_cache_flush)
        try:
            with open(scan_cache_file(), encoding="utf-8") as fh:
                data = json.load(fh)
            _SCAN_CACHE = data if isinstance(data, dict) else {}
        except FileNotFoundError:
            _SCAN_CACHE = {}
        except Exception as e:
            # 【降级必须说出来】坏缓存回落全量扫描是对的，但**静默**回落跟"一切正常"
            # 长得一模一样。把原因塞进 meta.cache.degraded，让它在界面上有迹可循。
            _SCAN_CACHE = {}
            _SCAN_CACHE_STATS["degraded"] = f"cache-unreadable: {type(e).__name__}"
    return _SCAN_CACHE


def _drop_orphan_cache_tmps() -> None:
    """删掉超过 10 分钟的 `scan-cache-vN.json.tmp.<pid>`。

    `_save_json_dict` 先写 tmp 再 `os.replace`，进程被掐在两者之间就留下一份（约 0.7 MB）。
    打开周期写之后写盘次数多了，留下的机会也多了。**只匹配扫描缓存自己的 tmp**：同目录的
    `usage-est-*.json`、`usage-pool-ledger.json` 也用同样的后缀写盘，不能碰。超过 10 分钟说明
    写它的进程早没了（一次写只要几毫秒）；万一误删，对方的 `os.replace` 失败、
    `_save_json_dict` 返回 False，失败方向安全。
    """
    cutoff = time.time() - 600
    for f in glob.glob(glob.escape(scan_cache_file()) + ".tmp.*"):
        try:
            if os.stat(f).st_mtime < cutoff:
                os.remove(f)
        except OSError:
            pass


def scan_cache_reset() -> None:
    """丢掉本进程这张表与计数，下次访问重新 load。

    **公开名是有意的**：用例要能把缓存归位，而 `test_eeg_boundary_gate` 的白名单棘轮
    按「测试模块 → 模块.私名」登记 —— 让用例去摸 `_SCAN_CACHE` 会平白给棘轮加一条债。
    """
    global _SCAN_CACHE, _SCAN_CACHE_DIRTY
    _SCAN_CACHE = None
    _SCAN_CACHE_DIRTY = False
    _SCAN_CACHE_STATS.update({"hit": 0, "miss": 0, "degraded": ""})


def scan_cache_stats() -> dict:
    """给 `--json-full` 的 `meta.cache` 用：命中 / 未命中 / 降级原因。

    `hit` 是**闸**不是装饰：没有它，「缓存根本没启用」与「缓存工作正常」在带 / 不带
    `--no-cache` 的对拍里长得一模一样（两边语义都对），而计时闸只是软闸。
    """
    return dict(_SCAN_CACHE_STATS)


def scan_cache_flush() -> bool:
    """退出前整表写回一次（只在真有变化时）。顺手按 TTL / 上限淘汰。

    打开了 `SCAN_CACHE_FLUSH_EVERY_S` 的进程，冷扫中途也会从 `_scan_file` 的未命中分支
    调到这里，被掐掉最多丢一个间隔的进度、下一拍接着扫；命中分支不触发，缓存热的时候
    写盘次数和以前一样（退出时一次）。

    **整表替换，不做合并 —— 这是有意的，且残留写在这里。** 看板每 5 秒起一个新进程，
    `--watch` 又可能有个长命进程在旁边，两者退出时会互相覆盖对方的条目（lost-update）。
    没修它，因为**这个竞态的失败方向是安全的**：被覆盖掉的条目下一拍读不到
    ⇒ 算一次 miss ⇒ 重扫一遍，拿到的仍是正确结果。代价是慢一拍，不是错一拍。
    （改名台账那边就不能这么办，所以那边走的是「重读 + 只合并自己那一条」——
    它丢的是"用户改过名"这个事实，丢了就再也不会重新出现。）
    """
    global _SCAN_CACHE_DIRTY, _SCAN_CACHE_LAST_FLUSH
    if not _SCAN_CACHE_DIRTY or _SCAN_CACHE is None:
        return False
    _SCAN_CACHE_LAST_FLUSH = time.monotonic()
    cutoff = time.time() - SCAN_CACHE_TTL_DAYS * 86400
    # 死 path（已 trash / 已删 / 用例 tmp 目录）不会再被访问 ⇒ `seen` 停住 ⇒ TTL 带走。
    # 不逐个 stat：几百次 stat 换不来什么，TTL + 上限已经把增长锁死了。
    tbl = {k: v for k, v in _SCAN_CACHE.items()
           if isinstance(v, dict) and (v.get("seen") or 0) >= cutoff}
    if len(tbl) > SCAN_CACHE_MAX:
        tbl = dict(sorted(tbl.items(), key=lambda kv: kv[1].get("seen") or 0,
                          reverse=True)[:SCAN_CACHE_MAX])
    ok = _save_json_dict(scan_cache_file(), tbl)
    _SCAN_CACHE_DIRTY = False
    return ok


def _is_perm_abort(block: dict) -> bool:
    """这个 `tool_result` 是不是「权限交互被 AbortError 打断」。

    三个条件**各自独立必要**（全语料 1550 条 `is_error` 的 tool_result 里精确命中 33 条）：
    少了块级 `is_error`，会多收维护者自己 grep 语料时 Bash 打印出来的那几条；
    少了长短语、只用 `AbortError`，会多收一条 Bash traceback。

    ⚠️ **这条判据依赖 CLI 的英文文案**，但脆性方向是对的：CLI 改文案 ⇒ 退回今天的行为
    （少一个信号、不造误报），fail-open。

    现在只负责在写缓存时把结论算出来存下（算它需要 tool_result 正文，而正文不进缓存）；
    消费方是下一步「权限被打断不再显示成在跑」。
    """
    if not block.get("is_error"):
        return False
    c = block.get("content")
    s = c if isinstance(c, str) else json.dumps(c, ensure_ascii=False)
    return "Tool permission request failed" in s and "AbortError" in s


def _perm_abort_in(rec: dict) -> bool:
    """这条记录里有没有「权限交互被 AbortError 打断」的 tool_result。

    **两种入参形状都吃，但判据只有一份**：替身里 `perm_abort` 是写缓存时
    `_is_perm_abort()` 算好存下的（正文不进缓存，事后算不出来）；万一拿到的是原始记录
    （没经过 `_scan_file`），就当场调**同一个** `_is_perm_abort()`。
    不是两份实现 —— 是同一个函数的「现算」与「查表」两种取法。
    """
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    content = msg.get("content")
    if not isinstance(content, list):
        return False
    for x in content:
        if not isinstance(x, dict) or x.get("type") != "tool_result":
            continue
        if "perm_abort" in x:
            if x["perm_abort"]:
                return True
        elif _is_perm_abort(x):
            return True
    return False


# `/compact`、`/model` 这类**本地命令**跑完，CLI 会往 transcript 里写一条
# `type:"user"`、content 是这个包裹的纯文本记录。它是命令回显，**不是你发的话**，
# 后面没有轮次要跑。
_LOCAL_CMD_ECHO = "<local-command-stdout>"


def _is_local_cmd_echo(record: dict) -> bool:
    """末条是不是本地命令的回显。取法同 `_perm_abort_in`：替身查表 / 原始记录现算。"""
    if "local_echo" in record:
        return bool(record["local_echo"])
    msg = record.get("message") if isinstance(record.get("message"), dict) else {}
    c = msg.get("content") if isinstance(msg, dict) else None
    return isinstance(c, str) and _LOCAL_CMD_ECHO in c


# 你按 Esc 打断之后，CLI 往 transcript 里写一条 `user` 记录，正文只有这一句
# （`[Request interrupted by user]` 或 `… for tool use]`）。它不是你发的话，后面也没有轮次
# 要跑 —— 会话停下来等你。不认它的话落进「user 其他 → PENDING」：认得出进程时先显示
# 「运行」、10 分钟后变「无响应」，认不出时一直挂「待答」。
_USER_INTERRUPT_RE = re.compile(r"^\s*\[Request interrupted by user[^\]]*\]\s*$")


def _interrupt_text(rec: dict) -> bool:
    """原始记录的正文是不是**只有**打断标记（str，或全是 text 项的 list）。混着别的项不算。"""
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    c = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(c, str):
        texts = [c]
    elif isinstance(c, list) and c:
        texts = [x.get("text") for x in c if isinstance(x, dict) and x.get("type") == "text"]
        if len(texts) != len(c):
            return False
    else:
        return False
    return all(isinstance(t, str) and _USER_INTERRUPT_RE.match(t) for t in texts)


def _is_user_interrupt(record: dict) -> bool:
    """末条是不是你按 Esc 留下的打断标记。取法同 `_is_local_cmd_echo`：替身查表 / 原始记录现算。"""
    if "user_interrupt" in record:
        return bool(record["user_interrupt"])
    return _interrupt_text(record)


# `claude -p --json-schema` 的一次性调用：模型调 `StructuredOutput` 交结论，CLI回这一句后整轮结束、进程退出（inbox-watch、
# evo复核这类）。末条于是是 `user` + tool_result，进程又没了，不认它会落进「user+tool_result → STALLED」再被
# `_reclassify_with_proc` 改判已中断：11-11本机看板顶栏「已中断70」里60条是它。字面量取自CLI 2.1.322的结果原文。
_STRUCTURED_OK = "Structured output provided successfully"


def _structured_text(rec: dict) -> bool:
    """原始记录是不是 `StructuredOutput` 的结果：每一项都是 tool_result、正文就是那一句（str，或只含这一句的text项）。"""
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    c = msg.get("content") if isinstance(msg, dict) else None
    if not (isinstance(c, list) and c):
        return False
    for x in c:
        if not (isinstance(x, dict) and x.get("type") == "tool_result") or x.get("is_error"):
            return False
        body = x.get("content")
        if isinstance(body, list):
            body = "".join(b.get("text") or "" for b in body if isinstance(b, dict) and b.get("type") == "text")
        if not (isinstance(body, str) and body.strip() == _STRUCTURED_OK):
            return False
    return True


def _is_structured_done(record: dict) -> bool:
    """末条是不是结构化输出交完的那一句。取法同 `_is_local_cmd_echo`：替身查表 / 原始记录现算。"""
    if "structured_done" in record:
        return bool(record["structured_done"])
    return _structured_text(record)


def _redact_last_msg(rec: "dict | None") -> "dict | None":
    """把末条记录换成**脱正文替身**：保留下游真正消费的那几个标量，丢掉全部正文。

    ## 为什么一律替身，不是「只在缓存命中时给替身」

    做成「命中给替身、未命中给原记录」，判据就会存在两份实现（一份从正文算、一份读缓存
    里的布尔），而闸①（写一行 → 取数）必然走 miss 路径、闸②只数 hit 不比语义 ——
    两条路悄悄岔开，没有任何东西会红。所以**两条路径返回同一种东西**。

    ## 消费面（逐个核过，被丢掉的字段没有任何消费者）

    - `_classify`：`role` / 末项 `type` / 末项 `name` / 首项 `type` / content 是 list 还是 str
    - `awaiting_user`：末项 `type` + `name`
    - `scan_session`：`slug` `cwd` `gitBranch` `timestamp` `entrypoint`
    - `eeg_enrich` 的 teammate 计数：`last_msg` + `last_msg_ts`，再喂 `_classify`

    ⚠️ **content 原本是裸 `str` 时要保持 `str`** —— 转成 list 不改 `_classify` 的返回值，
    但会让 `--explain` 把「content 形状」印成 `list`，那是一句诊断谎话。
    """
    if not isinstance(rec, dict):
        return rec
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    content = msg.get("content")
    if isinstance(content, list):
        slim = []
        for x in content:
            if not isinstance(x, dict):
                slim.append({"type": None})
                continue
            item = {"type": x.get("type")}
            if x.get("name"):
                item["name"] = x.get("name")
            if x.get("type") == "tool_result":
                item["is_error"] = bool(x.get("is_error"))
                item["perm_abort"] = _is_perm_abort(x)
            slim.append(item)
        new_content = slim
    elif isinstance(content, str):
        new_content = ""
    else:
        new_content = content
    return {
        # 【和 perm_abort 同一个道理】判据要正文，而正文不进缓存 ⇒ 结论现在就算好存下。
        # 它放顶层而不是放进 content 项里：content 原本是裸 `str` 时替身必须**保持 str**
        # （转成 list 会让 `--explain` 把「content 形状」印成 list，那是一句诊断谎话），
        # 而字符串上挂不了布尔。
        "local_echo": isinstance(content, str) and _LOCAL_CMD_ECHO in content,
        "user_interrupt": _interrupt_text(rec),
        "structured_done": _structured_text(rec),
        "slug": rec.get("slug", "") or "",
        "cwd": rec.get("cwd", "") or "",
        "gitBranch": rec.get("gitBranch", "") or "",
        "timestamp": rec.get("timestamp", "") or "",
        "entrypoint": rec.get("entrypoint", "") or "",
        "message": {"role": msg.get("role"), "content": new_content},
    }


def _scan_file(path: str, session_id: str, cache: bool = False) -> dict:
    """`_scan_file_raw` 的缓存壳。**`cache` 默认 False，由调用方显式打开。**

    要打开的是两处：`iter_sessions`（经 `scan_session` 透传）与 `eeg_enrich` 扫 agent
    边车那一处 —— 后者是 411 次调用里的大头（本机 ~500 个边车 / 200 MB），
    只开前者够不到「1 秒内」。**其余调用方一律不开**：
    `session_toast_hook` 扫的是刚刚变过的那一个文件（必然 miss、零收益，
    却要 load 整表并挂在 CLI 的同步关键路径上），而 pytest 里那几处直接调 `_scan_file`
    的用例不开就不会写到开发机真实 HOME。
    """
    global _SCAN_CACHE_DIRTY
    if cache and SCAN_CACHE_ENABLED:
        tbl = _scan_cache_table()
        try:
            st = os.stat(path)
            sig = [st.st_size, st.st_mtime_ns, session_id]
        except OSError:
            sig = None
        if sig is not None:
            ent = tbl.get(path)
            if (isinstance(ent, dict) and ent.get("sig") == sig
                    and isinstance(ent.get("out"), dict)):
                _SCAN_CACHE_STATS["hit"] += 1
                ent["seen"] = time.time()
                _SCAN_CACHE_DIRTY = True
                return dict(ent["out"])
            _SCAN_CACHE_STATS["miss"] += 1
            out = _scan_file_raw(path, session_id)
            out["last_msg"] = _redact_last_msg(out["last_msg"])
            # **每个文件恰好一条**：以 path 为 dict 键、签名放值里当校验位。
            # 拿四元组当 dict 键的话每次 append 都新增一条、旧条永不淘汰，一天涨到几十 MB，
            # 而三道闸都在秒级窗口内跑、一条都逮不到。
            tbl[path] = {"sig": sig, "seen": time.time(), "out": out}
            _SCAN_CACHE_DIRTY = True
            # 冷扫中途写盘（只有打开了周期写的一次性进程才走得到，见 SCAN_CACHE_FLUSH_EVERY_S）
            if (SCAN_CACHE_FLUSH_EVERY_S > 0
                    and time.monotonic() - _SCAN_CACHE_LAST_FLUSH >= SCAN_CACHE_FLUSH_EVERY_S):
                scan_cache_flush()
            return dict(out)
    out = _scan_file_raw(path, session_id)
    out["last_msg"] = _redact_last_msg(out["last_msg"])
    return out


def _scan_file_raw(path: str, session_id: str) -> dict:
    """单遍逐行读 transcript，收集：最后一条 user/assistant 消息 + 本会话的
    最后一个 customTitle / aiTitle。

    title 行（type=custom-title / ai-title）带自己的 sessionId，resume/fork 时一个文件
    可能混入别的会话的 title——只采 sessionId 匹配本文件的，避免显示成别人的标题。

    **标题一律扫全文取最后一条**（tab 用的是内存里那份，跟窗口无关，见 TAB_WINDOW_BYTES）；
    `*_windowed` 只记「那行还在不在官方窗口里」，供自愈判断要不要补写。
    """
    out = {"last_msg": None, "last_msg_ts": None, "custom_title": "", "ai_title": "",
           # 标题那一行还落在官方窗口里吗（restore 时它才重读文件）。只喂自愈，不影响显示。
           "custom_title_windowed": False, "ai_title_windowed": False,
           # 用户在官方面板 / `/rename` 里改的名字，见 SessionInfo 同名字段与台账说明「面板改名怎么认」。
           "native_rename": "",
           "first_prompt": "", "first_command": "", "prompt_count": 0,
           # head 窗口里第一条 last-prompt 记录。**次级来源**：`_first_prompt_from` 抽不到人话时
           # （首条整条是 tool_result、或全是注入块）拿它顶上，覆盖面严格更大。
           "first_prompt_lp": "",
           "total_tokens": 0, "ctx_tokens": 0, "worktree_seen": "",
           # 开读那一刻的文件大小。**给写前复核用**：补写 / 钉名 / 守名之前拿它跟
           # 当前大小比，就知道"我读完之后还有没有人往里写过东西"（transcript 纯追加）。
           "size": 0,
           # 你上一句话之后，还有没有**没回结果**的交互式工具调用（AskUserQuestion /
           # ExitPlanMode）。末条不一定是它：模型常在同一条消息里并行发出 Write（写计划文件）
           # 与 ExitPlanMode，Write 先跑完、结果晚于 ExitPlanMode 落盘，审批框弹着的时候
           # 末条是 Write 的结果。CLI 会话注册表说「在等」时，靠这一位分清等的是提问框还是授权。
           "pending_interactive": False,
           # 接力链的原料，各字段含义见 SessionInfo 同名字段。
           "handoff_writes": [], "handoff_kinds": [], "handoff_ref": "", "handoff_parent_hint": "",
           "handoff_branch_prefix": False,
           "first_user_ts": None, "first_turn_origin": "", "pending_tool": {},
           # 定时原料（0.11.22），见 `_track_timers`。
           "timers": [],
           # 后台原料（0.11.23），见 `_track_human`。
           "last_human_ts": 0.0, "last_sdk_ts": 0.0}
    # 接力链采集的工作状态。**不放 out 里**：out 整份进扫描缓存。
    hstate: dict = {"first_done": False, "origin_done": False,
                    "writes": {}, "pend": {}, "kinds": {}, "kpend": {}}
    prev_prompt = None            # 相邻去重用，见 prompt_count
    fp_state: dict = {}           # 首句提取跨行的状态：记下见过的命令名，没有人话时兜底
    pending_ids: set = set()      # 没回结果的交互式工具调用 id，见 out["pending_interactive"]
    tstate: dict = {"pend": {}, "wake": None, "crons": {}}   # 定时采集的工作状态，同样不进 out
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    out["size"] = size
    off = 0                       # 当前行的起始字节偏移
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                # 本行是否落在首尾窗口里（见 _tab_window_flags）
                nbytes = len(line.encode("utf-8", "replace"))
                in_head, in_window = _tab_window_flags(off, nbytes, size)
                off += nbytes
                # 粗筛：只解析可能含 role/Title 的行，外加压缩边界（那一行既没有 role 也没有
                # Title：`{"type":"system","subtype":"compact_boundary",…}`，不单列会在解析前被跳过）
                has_role = '"role"' in line
                has_title = "Title" in line or "lastPrompt" in line  # customTitle / aiTitle / last-prompt
                maybe_compact = '"compact_boundary"' in line
                if not (has_role or has_title or maybe_compact):
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                # 压缩边界：上下文归零，之后第一条 assistant 再覆盖（与官方面板显示的上下文数一致）
                if (maybe_compact and d.get("type") == "system"
                        and d.get("subtype") == "compact_boundary" and not d.get("isSidechain")):
                    out["ctx_tokens"] = 0
                if has_role:
                    msg = d.get("message")
                    role = msg.get("role") if isinstance(msg, dict) else None
                    # 只认对话记录本身（type 与 role 同名）。2.1.310 实测 transcript 里还有
                    # `api-request-blob`：按内容哈希存发给 API 的消息，带 message.role，没有 timestamp、
                    # cwd、isSidechain，重放的是前面早已落盘的 tool_use 与 tool_result。放它进来，重放的
                    # Edit 会把交接声明的时刻冲成空（kind_of 按时刻取最晚，真那次反而输了）、重放的人话
                    # 清掉没回结果的工具、末条变成没有 cwd 的记录。认已知类型而不是只挡这一种：下一种
                    # 带 role 的新记录默认进不来。2026-11-01 本机 2133 份 transcript，带 user/assistant
                    # role 的记录只有 user、assistant、api-request-blob 三种 type。
                    if role in ("user", "assistant") and d.get("type") == role:
                        out["last_msg"] = d
                        _track_interactive(pending_ids, role, msg.get("content"))
                        # 【自己包一层 try】本函数外层是 `except: pass`，新采集一抛异常，
                        # 这一行之后的标题、token、首条全都跟着丢。宁可少一条边。
                        if not d.get("isSidechain"):
                            if role == "user" and not out["first_command"]:
                                command: dict = {}
                                _first_prompt_from(d, command)
                                out["first_command"] = command.get("cmd_fallback", "")
                            try:
                                _collect_handoff(out, hstate, d, role, msg.get("content"))
                            except Exception:
                                pass
                            try:
                                _track_timers(tstate, d, role, msg.get("content"))
                            except Exception:
                                pass
                            try:
                                _track_human(out, d, role)
                            except Exception:
                                pass
                        # 【粘性 worktree】记住**最后一次**落在 worktree 里的 cwd。
                        #
                        # 为什么不用 last_msg 的 cwd（实时口径）：会话为了 approve/merge
                        # 必须回主 checkout（docs/ops/merge-main.md），末条消息的 cwd 几乎
                        # 总在主树 —— 实测最近 60 个会话里，实时口径只有 2 个能显示，
                        # 粘性口径有 17 个。而且实时口径把最危险的情形画反：出生在 worktree、
                        # 此刻 cd 回主树办事的会话会顶着徽章看起来「已隔离」。
                        #
                        # 为什么不列全集：数据里有会话先后用过 7 棵树，列全没有意义。
                        #
                        # 零额外 I/O：这些行本来就在解析，cwd 就在上面。
                        wt = worktree_seen_name(d.get("cwd") or "")
                        if wt:
                            out["worktree_seen"] = wt
                        # 活动时间取“最后一条真实消息”的 timestamp，而非文件 mtime——
                        # mode/custom-title/summary 等元数据行也会刷新 mtime，导致久未对话的
                        # 会话被“续命”显得刚活动过。只认真实对话往来才算活动。
                        ts = _parse_ts(d.get("timestamp"))
                        if ts:
                            out["last_msg_ts"] = ts
                        # token 记账：只认真 assistant 轮（跳 <synthetic> 标题生成、跳
                        # isSidechain 子代理行）。total 累加“新处理 token”——排除
                        # cache_read（它每轮重报整个上下文，累加会把同批 token 重复计数
                        # 上千次，成为无意义的天文数）。ctx 同官方「N tokens in context」：
                        # 该轮四项相加（含缓存读、含 output），last wins = 最后一轮即当前占用。
                        if role == "assistant" and not d.get("isSidechain") and isinstance(msg, dict):
                            u = msg.get("usage")
                            if isinstance(u, dict) and msg.get("model") != "<synthetic>":
                                inp = u.get("input_tokens") or 0
                                out_t = u.get("output_tokens") or 0
                                cc = u.get("cache_creation_input_tokens") or 0
                                cr = u.get("cache_read_input_tokens") or 0
                                out["total_tokens"] += inp + out_t + cc
                                out["ctx_tokens"] = inp + cr + cc + out_t
                # title 行：匹配本会话 sessionId 才采（防 cross-session 污染）。
                # **扫全文 last wins**，不按窗口筛 —— 窗口只决定要不要补写，见 TAB_WINDOW_BYTES。
                if d.get("sessionId") == session_id:
                    if d.get("customTitle"):
                        out["custom_title"] = d["customTitle"]
                        out["custom_title_windowed"] = in_window
                        # 按行首认写入者：原生改名行记下名字，鸡排哥写过的行把它清掉，
                        # CLI 回写摘要的行（customTitle 在前）不动它。
                        if line.startswith(NATIVE_RENAME_PREFIX):
                            out["native_rename"] = d["customTitle"]
                        elif line.startswith(OURS_TITLE_PREFIX):
                            out["native_rename"] = ""
                    if d.get("aiTitle"):
                        out["ai_title"] = d["aiTitle"]
                        out["ai_title_windowed"] = in_window
                # 首条 prompt：head 窗口内用 `_first_prompt_from` 抽第一句人话。
                # **不是「第一条 last-prompt 记录」** —— 那种记录每轮才写一条，首轮输出一超
                # 64 KiB 就整条被挤出 head，实测 18% 的会话因此取不到首条。
                if in_head and not out["first_prompt"]:
                    fp = _first_prompt_from(d, fp_state)
                    if fp:
                        out["first_prompt"] = fp
                # last-prompt 行没有 sessionId 字段（一个文件一个会话，不存在串会话问题）。
                # 现在只用来 ① 数换过几次话题（判该不该钉名）② 兜首条。
                # **它不再进标题链** —— 追着末条走正是 v0.7.6–0.7.12 那几版漂移的源头。
                if d.get("lastPrompt"):
                    if d["lastPrompt"] != prev_prompt:
                        out["prompt_count"] += 1
                        prev_prompt = d["lastPrompt"]
                    if in_head and not out["first_prompt_lp"]:
                        out["first_prompt_lp"] = d["lastPrompt"]
    except Exception:
        pass
    # 首条的三级来源，从准到糙：`_first_prompt_from` > head 里第一条 last-prompt 记录 >
    # slash command 名（head 里一句人话都没有时用命令名兜底）。
    if not out["first_prompt"]:
        out["first_prompt"] = out["first_prompt_lp"] or fp_state.get("cmd_fallback", "")
    out["pending_interactive"] = bool(pending_ids)
    crons = list(tstate["crons"].values())[-TIMERS_CAP:]
    out["timers"] = ([tstate["wake"]] if tstate["wake"] else []) + crons
    # 写入按时刻排、封顶：同一文件写多次只留最后一次（选父看的是「最后一次写在子会话开场之前」）。
    ws = sorted(hstate["writes"].items(), key=lambda kv: kv[1] or 0)
    out["handoff_writes"] = [[p, t] for p, t in ws[-HANDOFF_WRITES_CAP:]]
    ks = sorted(hstate["kinds"].items(), key=lambda kv: kv[1][0] or 0)
    out["handoff_kinds"] = [[p, t, k] for p, (t, k) in ks[-HANDOFF_WRITES_CAP:]]
    if hstate["pend"]:
        name, brief = list(hstate["pend"].values())[-1]
        out["pending_tool"] = {"name": name, "brief": brief}
    return out


# —— 接力链原料的采集————————————————————————————————————————
# Bash 写文件只认重定向与 tee：`cat > x <<EOF`、`>> x`、`tee [-a] x`。
# `git add handoff-x.md`、`cat handoff-x.md` 这类只是**提到**，不算写。
_HANDOFF_BASH_RE = re.compile(
    r"(?:>>?|\btee\s+(?:-a\s+)?)\s*[\"']?((?:[A-Za-z0-9_.~-]*/)*handoff-[A-Za-z0-9_.-]+\.md)")
_HANDOFF_WRITE_TOOLS = {"Write", "Edit", "MultiEdit"}
HANDOFF_WRITES_CAP = 20
HANDOFF_RELAY, HANDOFF_BRANCH = "relay", "branch"
_HANDOFF_KIND_WORD = {"接力": HANDOFF_RELAY, "分支": HANDOFF_BRANCH}
_PENDING_BRIEF_MAX = 80
_PENDING_FILE_TOOLS = {"Write", "Edit", "MultiEdit", "Read", "NotebookEdit"}


def _pending_brief(name: str, inp: dict) -> str:
    """「等你」tooltip 里那半句：Bash 取命令首行、文件类工具取文件名，其余不给。
    不给比给错强 —— 别的工具的参数长什么样没有统一形状。"""
    if name == "Bash":
        cmd = str(inp.get("command") or "").strip().splitlines()
        return cmd[0][:_PENDING_BRIEF_MAX] if cmd else ""
    if name in _PENDING_FILE_TOOLS:
        return os.path.basename(str(inp.get("file_path") or inp.get("notebook_path") or ""))
    return ""


def _human_text(rec: dict) -> str:
    """一条 user 记录里「人打的字」的原文（不截断、不换行折叠）；不是人话返回 ""。

    跳过规则与 `_first_prompt_from` 同：meta / 压缩摘要 / 工具回填 / 以 `<tag` 开头的注入块 /
    中断标记 / slash command。区别只在它要原文：交接文件的路径常在 200 字之后。"""
    if rec.get("isMeta") is True or rec.get("isCompactSummary") is True:
        return ""
    content = (rec.get("message") or {}).get("content")
    blocks = [content] if isinstance(content, str) else content if isinstance(content, list) else []
    texts = []
    for blk in blocks:
        if isinstance(blk, dict):
            if blk.get("type") == "tool_result":
                return ""
            blk = blk.get("text") if blk.get("type") == "text" else None
        if not isinstance(blk, str) or not blk.strip():
            continue
        if _PROMPT_SKIP_RE.match(blk) or _CMD_NAME_RE.search(blk):
            continue
        texts.append(blk)
    return "\n".join(texts)


def _first_line_kind(text) -> "str | None":
    """写入内容第一个非空行上的交接类型；那一行不是声明返回 None。"""
    for line in str(text or "").splitlines():
        if line.strip():
            m = HANDOFF_KIND_RE.match(line)
            return _HANDOFF_KIND_WORD[m.group(1)] if m else None
    return None


def _drop_first_decl(text) -> str:
    """去掉第一个非空行（仅当它是声明时），再去首尾空白。判「只改了声明行」用。"""
    lines = str(text or "").splitlines()
    for i, line in enumerate(lines):
        if line.strip():
            if HANDOFF_KIND_RE.match(line):
                del lines[i]
            break
    return "\n".join(lines).strip()


def _edit_kind(old, new) -> "tuple[str | None, bool]":
    """一处替换对声明的影响：(新类型, 是否只改了声明行)。

    新类型：替换后第一行是声明就取它；替换前是声明、替换后不是 = 删掉了声明，记 ""（回到没写）；
    两边都不是声明 = 没碰声明，记 None。「只改了声明行」要求至少一边有声明，且两边各去掉声明行后相同。
    """
    ok, nk = _first_line_kind(old), _first_line_kind(new)
    kind = nk if nk else ("" if ok else None)
    only = kind is not None and _drop_first_decl(old) == _drop_first_decl(new)
    return kind, only


def _bash_heredoc_kind(cmd: str) -> "str | None":
    """Bash 写交接时的声明：第一个 heredoc（`<<`）起始行之后的第一个非空行。"""
    lines = cmd.splitlines()
    for i, line in enumerate(lines):
        if "<<" in line:
            return _first_line_kind("\n".join(lines[i + 1:]))
    return None


def _collect_handoff(out: dict, hs: dict, rec: dict, role: str, content) -> None:
    """单遍扫描里顺手采接力链原料。调用方保证只喂非 sidechain 的 user/assistant 行。

    交接类型另记在 `hs["kinds"]`，**工具成功返回才算数**：先按 tool_use id 暂存在
    `hs["kpend"]`，等到不带 `is_error` 的 tool_result 再落。被拒、没读过就改、old_string 找不到的
    那几次，文件里并没有那一行。写入（`hs["writes"]`）照旧在 tool_use 时记，不在本次改动范围。
    **只改声明行的 Edit 不算写交接**：不刷新写入时刻。选父要求「最后一次写入不晚于下一棒开场」，
    写交接的老会话事后补一行声明时，刷新了写入时刻，这条边就整条丢了。
    """
    if role == "assistant" and isinstance(content, list):
        ts = _parse_ts(rec.get("timestamp"))
        for b in content:
            if not isinstance(b, dict) or b.get("type") != "tool_use":
                continue
            name, inp = b.get("name") or "", b.get("input") or {}
            if not isinstance(inp, dict):
                continue
            paths = []
            kind, only = None, False
            if name in _HANDOFF_WRITE_TOOLS:
                fp = str(inp.get("file_path") or "")
                if HANDOFF_FILE_RE.fullmatch(fp) or HANDOFF_FILE_RE.fullmatch(os.path.basename(fp)):
                    paths.append(fp)
                    if name == "Write":
                        kind = _first_line_kind(inp.get("content"))
                    else:
                        edits = inp.get("edits") if name == "MultiEdit" else [inp]
                        res = [_edit_kind(e.get("old_string"), e.get("new_string"))
                               for e in (edits if isinstance(edits, list) else ()) if isinstance(e, dict)]
                        changed = [k for k, _ in res if k is not None]
                        kind = changed[-1] if changed else None
                        only = bool(res) and all(o for _, o in res)
            elif name == "Bash":
                cmd = str(inp.get("command") or "")
                paths += _HANDOFF_BASH_RE.findall(cmd)
                # 一条命令写了几份交接时分不清声明属于哪一份，都不认
                if len(set(paths)) == 1:
                    kind = _bash_heredoc_kind(cmd)
            for p in paths:
                if not only:
                    hs["writes"][p] = ts
            if kind is not None and paths and b.get("id"):
                hs["kpend"][b["id"]] = [(p, ts, kind) for p in set(paths)]
            if b.get("id") and name not in INTERACTIVE_TOOLS:
                hs["pend"][b["id"]] = (name, _pending_brief(name, inp))
        return
    if role != "user":
        return
    is_result = False
    if isinstance(content, list):
        for b in content:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                is_result = True
                hs["pend"].pop(b.get("tool_use_id"), None)
                for p, kts, k in hs["kpend"].pop(b.get("tool_use_id"), None) or ():
                    if not b.get("is_error"):
                        hs["kinds"][p] = (kts, k)
    # turnOrigin 取自第一条提示记录：非 meta、非压缩摘要、非工具回填的第一条 user 记录（0.11.19）。
    # 不跟首条人话绑：`claude -p` 的首条常是斜杠命令（`<command-name>/x</command-name>`），
    # `_human_text` 跳过它、之后可能再没有人话，turnOrigin 却就写在这一条上。人话开场的会话
    # 两种取法落在同一条记录上。2026-10-19 本机 251 个会话，改取法只变了两个斜杠命令开场的探针。
    if (not hs["origin_done"] and not is_result and rec.get("isMeta") is not True
            and rec.get("isCompactSummary") is not True):
        hs["origin_done"] = True
        out["first_turn_origin"] = str(rec.get("turnOrigin") or "")
    text = _human_text(rec)
    if not text:
        return
    hs["pend"].clear()        # 你说了一句真话：上一轮没回结果的工具不算数（同 _track_interactive）
    if hs["first_done"]:
        return
    hs["first_done"] = True
    out["first_user_ts"] = _parse_ts(rec.get("timestamp"))
    out.update(first_message_facts(text))


def first_message_facts(text: str) -> dict:
    """首条人话 → 交接三件事：`handoff_ref`（提到的第一个交接文件）、`handoff_parent_hint`（「上一棒会话 <uuid>」）、
    `handoff_branch_prefix`（以「（分支交接：」开头）。前两项认不出时不给键。
    Claude Code的transcript与中立会话事实共用这一处，两个来源认交接的口径一样。"""
    out: dict = {}
    m = HANDOFF_FILE_RE.search(text)
    if m:
        out["handoff_ref"] = m.group(0)
    m = HANDOFF_PARENT_RE.search(text)
    if m:
        out["handoff_parent_hint"] = m.group(1)
    out["handoff_branch_prefix"] = text.lstrip().startswith(HANDOFF_BRANCH_PREFIX)
    return out


# 定时工具（0.11.22）。ScheduleWakeup = 不带间隔的 /loop；CronCreate = 带间隔的 /loop 或一次性
# 提醒；CronDelete 撤掉一个。结构化结果都在 tool_result 那一行**顶层**的 `toolUseResult` 里
# ：
#   ScheduleWakeup → {scheduledFor: 毫秒, clampedDelaySeconds, wasClamped}；stop → {scheduledFor: 0, stopped: true}
#   CronCreate     → {id, humanSchedule, recurring, durable, nextFireAt: 毫秒（2.1.301 起才有）}
#   CronDelete     → {id}
# 闹钟只在进程内存里，进程一退就没了 —— transcript 看不出这件事，所以判「还在不在」要配进程
# 启动时刻（见 `pick_wake`）。名单之外的新定时工具只会漏显示（照旧「接管」），不会误判。
TIMER_TOOLS = ("ScheduleWakeup", "CronCreate", "CronDelete")
TIMERS_CAP = 20              # 一个会话留几条 cron（只删不建的极端情况下防增长）
WAKE_GRACE_SEC = 30          # 到点后还算「在等」多久：注册表变 busy 之前有几秒空档，看板最多晚约 10 秒
CRON_TTL_SEC = 7 * 86400     # 循环任务 7 天自动过期（CronCreate 结果原文 "Auto-expires after 7 days"）


def _track_timers(ts: dict, rec: dict, role: str, content) -> None:
    """单遍扫描里采定时的**原始事实**：tool_use 按 id 暂存，不带 is_error 的 tool_result 回来才算数
    （同 `_collect_handoff` 的交接类型）。调用方保证只喂非 sidechain 的 user/assistant 行。

    **你说话不清空**（不同于 `_track_interactive`）：闹钟不因你说了一句话就失效。
    **跟时间有关的判断一律不在这里做**：扫描结果按文件 size/mtime 进缓存，「过没过期」随时间变。
    """
    if not isinstance(content, list):
        return
    if role == "assistant":
        for b in content:
            if (isinstance(b, dict) and b.get("type") == "tool_use"
                    and b.get("name") in TIMER_TOOLS and b.get("id")):
                inp = b.get("input")
                ts["pend"][b["id"]] = (b["name"], inp if isinstance(inp, dict) else {})
        return
    if role != "user":
        return
    res = rec.get("toolUseResult")
    for b in content:
        if not (isinstance(b, dict) and b.get("type") == "tool_result"):
            continue
        hit = ts["pend"].pop(b.get("tool_use_id"), None)
        if not hit or b.get("is_error") or not isinstance(res, dict):
            continue
        name, inp = hit
        at = _parse_ts(rec.get("timestamp")) or 0.0
        if name == "ScheduleWakeup":       # 新的一次覆盖旧的；stop 清掉
            ms = res.get("scheduledFor")
            ok = isinstance(ms, (int, float)) and ms > 0 and not res.get("stopped")
            ts["wake"] = {"kind": "wakeup", "next": ms / 1000, "set": at} if ok else None
        elif name == "CronCreate":
            jid = res.get("id")
            if not (isinstance(jid, str) and jid):
                continue
            nf = res.get("nextFireAt")
            rec_flag = res.get("recurring", inp.get("recurring", True))   # 工具默认 recurring
            ts["crons"].pop(jid, None)       # 重新插到末尾，封顶时留最新的
            ts["crons"][jid] = {"kind": "cron", "id": jid,
                                "next": nf / 1000 if isinstance(nf, (int, float)) and nf > 0 else 0.0,
                                "set": at, "recurring": bool(rec_flag),
                                "every": str(res.get("humanSchedule") or inp.get("cron") or "")}
        elif name == "CronDelete":
            ts["crons"].pop(str(res.get("id") or inp.get("id") or ""), None)


def pick_wake(timers, proc_started: float, now: float) -> "tuple[float, str]":
    """从扫描的定时原料里挑出此刻还在等的那一个，返回 `(wake_next_ts, wake_every)`；没有 → `(0.0, "")`。

    - 只认**当前进程**设的：`set` 早于进程启动时刻的，是上一个进程的闹钟，已经随进程没了。
      **进程启动时刻不知道（0）就一律不认** —— 否则上一个进程留下的闹钟会全被当真，把一个
      真在等你的会话藏成「定时」。fail 方向是「显示回接管」。
    - 有下次时刻的：`next > now - WAKE_GRACE_SEC` 取最早一个（宽限见常量注释）。
    - 都没有、但有 7 天内的循环任务（CLI 没给 nextFireAt，又不解析 cron）：给 humanSchedule 原文。
    已知残留：同一个进程里 `/resume` 了一个会话，而它的闹钟是另一个更晚启动、已退出的进程设的，
    会被误认为还在。
    """
    if not proc_started or not timers:
        return 0.0, ""
    best, every = 0.0, ""
    for t in timers:
        if not isinstance(t, dict):
            continue
        at = t.get("set") or 0
        if not at or at < proc_started:
            continue
        nxt = t.get("next") or 0
        if nxt and nxt > now - WAKE_GRACE_SEC:
            if not best or nxt < best:
                best = float(nxt)
        elif not nxt and t.get("recurring") and now - at < CRON_TTL_SEC and not every:
            every = str(t.get("every") or "") or "?"
    return (best, "") if best else (0.0, every)


# 后台（0.11.23）。进程树那一半在 system_metrics._bg_shells，这里是 transcript 那一半。
BG_MAX_SEC = 3 * 3600        # 一条后台命令跑满这么久就不再算：同一轮起的 `tail -f` 最多藏这么久


def _track_human(out: dict, rec: dict, role: str) -> None:
    """记下你最后一句话的时刻（`out["last_human_ts"]`）。调用方只喂非 sidechain 的 user/assistant 行。

    有 `origin` 的按它认：`human` 才算，任务通知（`task-notification`）、定时触发、跨会话消息都不算
    （2.1.304 实测）。**没有 `origin` 的记录当前版本也大量在写**（压缩摘要、`/compact`、SDK 提示），
    这些按 `_human_text` 认 —— 它已排除 meta、压缩摘要、工具回填、注入块、中断标记与斜杠命令。
    压缩摘要被当成人话的话，一次自动压缩就会把压缩前起的后台命令全筛掉。

    `claude -p` 的提示（`turnOrigin: "sdk"`、没有 `origin`，2.1.301 实测）不是人话，另记 `last_sdk_ts`
    ：编排会话续跑一次（`spawn-session continue`）不该刷新「回报后没人话」
    （`closed_by_report`）；后台命令仍从它算起（`pick_bg` 取两者晚的那个），无头会话这一轮起的命令照样认。"""
    if role != "user":
        return
    origin = rec.get("origin")
    if isinstance(origin, dict):
        if origin.get("kind") != "human":
            return
    elif not _human_text(rec):
        return
    t = _parse_ts(rec.get("timestamp"))
    if t:
        out["last_sdk_ts" if rec.get("turnOrigin") == "sdk" and not isinstance(origin, dict) else "last_human_ts"] = t


def pick_bg(elapsed, last_human_ts: float, now: float) -> "tuple[int, float]":
    """从进程树报上来的后台命令里挑出算数的，返回 `(bg_cmds, bg_since)`；一条都不算 → `(0, 0.0)`。

    - 只认**你最后一句话之后**起的（启动时刻 = now − 已跑秒数，留 1 秒给 etime 的取整）。几轮之前
      留下的 watcher 不会把这一轮的提问藏成「后台」；你说了新话之后那条还在跑的旧命令也不算 ——
      它跑完照样会叫醒会话，只是这期间显示回「接管」，fail 方向是安全的那边。
    - 最后一句话的时刻不知道（0）就一律不认：`/clear` 之后进程不变、新 transcript 里还没有人话，
      上一段对话留下的命令不该算到新会话头上。
    - 跑满 `BG_MAX_SEC` 的不算。
    """
    if not last_human_ts or not elapsed:
        return 0, 0.0
    keep = [e for e in elapsed
            if isinstance(e, (int, float)) and 0 <= e <= BG_MAX_SEC and now - e >= last_human_ts - 1]
    if not keep:
        return 0, 0.0
    return len(keep), now - max(keep)


def _track_interactive(pending: set, role: str, content) -> None:
    """维护「没回结果的交互式工具调用」集合：assistant 发出交互式 tool_use 就记下 id，
    带同一 id 的 tool_result 落盘就划掉；你说了一句真话（不是纯 tool_result 的 user 记录）
    就清空 —— 上一轮剩下的不算数（进程被杀时 CLI 来不及补那条 tool_result）。"""
    if not isinstance(content, list):
        if role == "user":
            pending.clear()
        return
    results = [b for b in content if isinstance(b, dict) and b.get("type") == "tool_result"]
    if role == "user" and len(results) != len(content):
        pending.clear()
        return
    for b in content:
        if not isinstance(b, dict):
            continue
        if role == "assistant" and b.get("type") == "tool_use" \
                and b.get("name") in INTERACTIVE_TOOLS and b.get("id"):
            pending.add(b["id"])
        elif role == "user" and b.get("type") == "tool_result":
            pending.discard(b.get("tool_use_id"))


def _parse_ts(ts: "str | None") -> "float | None":
    """ISO8601（含末尾 Z）→ epoch 秒。解析失败返回 None。"""
    if not ts or not isinstance(ts, str):
        return None
    try:
        from datetime import datetime
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


# 交互式工具：末项 tool_use 是这些时，语义就是“停下等你输入/确认”，不是“在跑活”。
# 它们在 transcript 里与普通工具（Bash/Read…）形态完全一样（末项 tool_use），但本质是
# 阻塞等人——直接判 TAKEOVER，不看 mtime（不必等超时，这是确定信号，比 mtime 近似可靠）。
INTERACTIVE_TOOLS = {"AskUserQuestion", "ExitPlanMode"}


def _classify(record: dict, mtime: float, idle_min: int, trace: "dict | None" = None) -> str:
    """根据最后一条 message 记录 + mtime 判定状态。

    `trace` 是**可选出参**，给 `--explain` 用：传一个 dict 进来，函数把「看到了什么原始
    信号、命中了哪条分支」填进去。返回值与所有既有调用点的行为**完全不变**。

    为什么用出参而不是改成返回 `(state, branch)`：本函数是看板 / hook / VSCode 扩展
    共享的判据 SSOT，改返回值等于动所有调用点（AGENTS.md §1 的「改写已有机制的判据」）；
    而在 explain 里照着 if 链重推一遍分支，就是造第二份判据——本文件到处都在警告这件事
    （见 `await_perm_fresh` 的「别把读文件那段再抄一遍」、`title()` 的「本文件被改坏四次」）。
    出参是唯一两头都不沾的写法：判据仍只有这一份，诊断只是搭个便车。
    """
    msg = record.get("message", {})
    role = msg.get("role") if isinstance(msg, dict) else None
    content = msg.get("content") if isinstance(msg, dict) else None

    # content 可能是 str（取末项前判类型且非空）。tool_use 时一并取 name。
    last_type = first_type = last_name = None
    if isinstance(content, list) and content:
        last = content[-1] if isinstance(content[-1], dict) else {}
        last_type = last.get("type")
        last_name = last.get("name")
        first_type = content[0].get("type") if isinstance(content[0], dict) else None
    elif isinstance(content, str):
        last_type = first_type = "text"

    idle = (time.time() - mtime) > idle_min * 60

    if trace is not None:
        trace.update({"role": role, "last_type": last_type, "first_type": first_type,
                      "last_name": last_name, "idle": idle, "idle_min": idle_min,
                      "activity_ts": mtime,
                      "content_shape": ("list" if isinstance(content, list)
                                        else "str" if isinstance(content, str)
                                        else type(content).__name__)})

    def _hit(branch: str, state: str) -> str:
        if trace is not None:
            trace["branch"] = branch
            trace["state"] = state
        return state

    if role == "assistant" and last_type == "tool_use":
        # 交互式工具（问你问题 / 等你批计划）= 确定的“该你动手”，不看 mtime。
        if last_name in INTERACTIVE_TOOLS:
            return _hit("assistant+tool_use+交互式工具（不看mtime）", TAKEOVER)
        return _hit("assistant+tool_use+普通工具", STALLED if idle else RUN)
    if role == "assistant" and last_type == "thinking":
        # 末项是 thinking（扩展思考块还没接 text/tool）= agent 正在生成回应，未停下。
        # 当作 RUN（在跑），别误判成“等你接管”——它马上会接着写 text。
        return _hit("assistant+thinking", STALLED if idle else RUN)
    if role == "assistant":  # text / 其他收尾
        # 【2026-08-25 删掉 IDLE】原来这里是 `IDLE if idle else TAKEOVER`——超 30 分钟
        # 就把「该你接管」改名成「空闲」。第 31 分钟什么都没发生，是时钟在改状态名。
        # 后果是【晾得越久越不显眼】：灰掉、沉底、被折进"已结束"，最该翻出来的反而被埋。
        # 时间该表达在 ago 列（它本来就干这个），不该吃掉一个状态名。
        return _hit("assistant+text/其他收尾（不看mtime）", TAKEOVER)
    if role == "user" and first_type == "tool_result" and _is_structured_done(record):
        # 结构化输出交完，这一轮就结束了（见 `_STRUCTURED_OK`）。同 assistant 收尾判 TAKEOVER，不看 mtime。
        return _hit("user+tool_result（StructuredOutput交完，轮次结束）", TAKEOVER)
    if role == "user" and first_type == "tool_result":
        return _hit("user+tool_result", STALLED if idle else RUN)
    if role == "user" and _is_local_cmd_echo(record):
        # 【本地命令的回显，不是你发的话】`/compact` 跑完，CLI 落的最后一条带 role 的记录是
        # `user` + 纯文本 `<local-command-stdout>Compacted </local-command-stdout>`，
        # **和你手打一句话在盘上逐字节同形**。落到下面那条 ⇒ PENDING ⇒ 进程还活着时
        # `eeg_reclassify` 再把 PENDING 提成 RUN ⇒ **压缩完停在那儿，看板绿着转圈**；
        # 超 THINK_STALL_MIN 还会翻成橙色「疑似中断」—— 两句都是假的。
        #
        # 那条 PENDING→RUN 本身是对的（你真发话时 agent 在 thinking，thinking 不落盘，
        # 盘上一片死寂只能靠"进程还在"推断）。**错的是把命令回显当成了你发话。**
        #
        # 判 TAKEOVER：会话就是在等你开口，那正是看板的默认静息态。
        #
        # 实测口径（本机 127 文件）：这种记录 78 条，`/compact` 68 / `/model` 4；
        # 68 条 `/compact` 后面**一次**都没有紧跟 assistant。两条 `/model` 后面跟了，
        # 那两种会有几秒钟显示成「该你接管」而其实在跑，下一条记录落盘就自己纠正 ——
        # **失效方向是往「不绿」偏，而抱怨的正是假绿**，方向对。
        # 压缩完到你下一次开口：中位 1.7 分钟，**26% 超过 10 分钟**（那批原本会翻橙）。
        return _hit("user+本地命令回显（/compact、/model 等，没有轮次要跑）", TAKEOVER)
    if role == "user" and _is_user_interrupt(record):
        # 【你按了 Esc】同上一条的道理：盘上是一条 `user` 记录，但它不是你发的话，CLI 停下来
        # 等你开口。判 TAKEOVER 之后，CLI 注册表那条改判自然对上：idle → 接管；后台还有队友
        # 在跑时注册表是 busy → 运行（官方扩展也显示运行）。不认它的话，认得出进程的会话
        # 10 分钟后会翻成「无响应」，一直挂到你回来。
        return _hit("user+打断标记（你按了 Esc，没有轮次要跑）", TAKEOVER)
    # user 其他（你发话待应答）。同上：超时不改名，PENDING 就是 PENDING。
    return _hit("user+其他（你发话待应答，不看mtime）", PENDING)


_SIDECAR_TITLE_MAX_BYTES = 64 * 1024


_OFFICIAL_TITLE_MAX = 200   # 清洗后的标题最多保留的码点数
_TITLE_LINE_SEPS = ("\u2028", "\u2029")   # 行分隔符、段分隔符


def _is_title_ctrl(ch: str) -> bool:
    """行分隔符、段分隔符，以及控制字符（Cc）与格式字符（Cf，如零宽空格）算「控制类」。"""
    return ch in _TITLE_LINE_SEPS or unicodedata.category(ch) in ("Cc", "Cf")


def clean_official_title(t: str) -> str:
    """把一个标题洗成能放进一行的样子。

    去首尾空白；连续的一串控制类字符换成一个半角空格，换行、制表符、零宽字符都不会把
    标题撑成多行或藏字；再删掉残留的C0、C1控制字符；最后取前200个码点、去首尾空白。
    """
    t = t.strip()
    out: list = []
    in_run = False
    for ch in t:
        if _is_title_ctrl(ch):
            if not in_run:
                out.append(" ")
                in_run = True
        else:
            out.append(ch)
            in_run = False
    s = "".join(ch for ch in out
                if not ("\x00" <= ch <= "\x1f" or "\x7f" <= ch <= "\x9f"))
    return s[:_OFFICIAL_TITLE_MAX].strip()


def read_sidecar_title(transcript_path: str, session_id: str) -> str:
    """读旁挂文件`<transcript所在目录>/<会话ID>/custom-title.json`里的customTitle。

    文件不存在、超过64 KiB、读不了、不是合法JSON对象、或customTitle不是字符串时返回空串；
    否则返回清洗后的标题。不进扫描缓存：缓存按transcript失效，旁挂会单独变。
    """
    p = os.path.join(os.path.dirname(transcript_path), session_id, "custom-title.json")
    try:
        if os.path.getsize(p) > _SIDECAR_TITLE_MAX_BYTES:
            return ""
        with open(p, encoding="utf-8") as fh:
            d = json.load(fh)
    except Exception:
        # 读失败、编码错误、解析失败（含嵌套过深）一律当没有，不让旁挂拖垮整行扫描
        return ""
    if not isinstance(d, dict):
        return ""
    t = d.get("customTitle")
    if not isinstance(t, str):
        return ""
    return clean_official_title(t)


def scan_session(path: str, idle_min: int = 30,
                 trace: "dict | None" = None, cache: bool = False) -> "SessionInfo | None":
    """扫一个 transcript 文件，返回 SessionInfo；无任何真实消息时返回 None（不进列表）。

    一条 user/assistant 消息都没有的文件 = 纯元数据空壳（新建未对话 / 只有 summary 等），
    不是有意义的会话，过滤掉不显示（调用方负责剔除 None）。

    活动时间（mtime 字段）用“最后一条真实消息的 timestamp”，而非文件 mtime——避免
    元数据写入刷新 mtime 把久未对话的会话伪装成刚活动过（见 _scan_file 注释）。

    `trace` 透传给 `_classify`（见那边的出参说明），只给 `--explain` 用，不影响返回值。
    """
    session_id = os.path.basename(path)[:-6] if path.endswith(".jsonl") else os.path.basename(path)
    project_dir = os.path.basename(os.path.dirname(path))

    scanned = _scan_file(path, session_id, cache=cache)
    rec = scanned["last_msg"]
    if rec is None:
        return None  # 空壳会话，不显示

    # 活动时间：最后消息 ts 优先；万一 ts 缺失（老格式），回退文件 mtime 兜底。
    activity = scanned["last_msg_ts"]
    if activity is None:
        try:
            activity = os.stat(path).st_mtime
        except Exception:
            activity = 0.0

    state = _classify(rec, activity, idle_min, trace=trace)
    # 末条是交互式工具(AskUserQuestion/ExitPlanMode)=主控真在等你，不能被 teammate overlay 盖掉。
    # 仅 TAKEOVER 时才检查末项，避免多余解析。
    awaiting_user = False
    if state == TAKEOVER:
        content = rec.get("message", {}).get("content") if isinstance(rec.get("message"), dict) else None
        if isinstance(content, list) and content and isinstance(content[-1], dict):
            last = content[-1]
            awaiting_user = last.get("type") == "tool_use" and last.get("name") in INTERACTIVE_TOOLS
    elif state == RUN and _perm_abort_in(rec):
        # 【只提升 RUN，不提升 STALLED】两者同形，差别只是新不新鲜（超 idle_min）。
        # 放过 STALLED 是有意的：那一档进 `_reclassify_with_proc` 之后，
        # **进程没了会变 INTERRUPTED（红）**——已经停更、进程也没了，那个框早就不在屏幕上了，
        # 说「被腰斩」比说「在等你授权」准。在这里提升会把那条路堵死（AWAIT_PERM 走的是
        # 冷分支，永远到不了 INTERRUPTED）。
        # 【权限交互被 AbortError 打断】屏幕上那个框还活着、还能答，而磁盘上的信号被抹掉了。
        #
        # 成因：AbortError 命中后 CLI **立刻写一条 `is_error` 的 `tool_result`**，
        # 末条于是变成 `user + tool_result` ⇒ `_classify` 判 RUN（绿色在跑）。
        # 本该救场的 `await_perm_ts()` 标记也救不了 —— 它要求 `marker_ts >= s.mtime`，
        # 而那条假 `tool_result` 把 mtime 推过了标记 ⇒ 提升被拒。**两个机制互相抵消。**
        #
        # 判 AWAIT_PERM 而不是 TAKEOVER：`_STATE_ORDER` 里 AWAIT_PERM 排第 2、洋红、
        # `key` 图标；TAKEOVER 排第 6 且 `.s-TAKEOVER` **刻意没有颜色规则**（它占 95%，
        # 是常态不是例外）。判 TAKEOVER = 从「绿色排第 4」变成「无色排第 6、和另外
        # 一百多行一样」——说对了，但更看不见。
        #
        # 自清：用户一回答，新记录落盘、mtime 前进 ⇒ 回常规判定，不需要额外的退出条件。
        state = AWAIT_PERM
        # `awaiting_user` 一并置真：它现在只在 `state == TAKEOVER` 且末项是 tool_use 时
        # 才算（上面那半），两层条件本类会话都不满足。它的消费者是 `explain_session`
        # 的诊断输出 —— 不置的话 `--explain` 会说「没人在等你」，而这行正紫着。
        awaiting_user = True
        if trace is not None:
            trace["branch"] = "user+tool_result+权限被AbortError打断"
            trace["state"] = AWAIT_PERM
    custom = scanned["custom_title"]
    custom_windowed = scanned.get("custom_title_windowed", False)
    if not custom:
        side = read_sidecar_title(path, session_id)
        if side:
            # windowed=True：不进补写。它本来就不在 transcript 里，官方在 tail 没有 customTitle 时
            # 读的正是这个文件，两边已经一致；补写反而会往 transcript 里多写一行。
            custom, custom_windowed = side, True
            if trace is not None:
                trace["custom_title_src"] = "sidecar"
    return SessionInfo(
        session_id=session_id,
        slug=rec.get("slug", "") or "",
        first_prompt=scanned.get("first_prompt", ""),
        first_command=scanned.get("first_command", ""),
        prompt_count=scanned.get("prompt_count", 0),
        custom_title=custom,
        custom_title_windowed=custom_windowed,
        native_rename=scanned.get("native_rename", ""),
        ai_title=scanned["ai_title"],
        ai_title_windowed=scanned.get("ai_title_windowed", False),
        cwd=rec.get("cwd", "") or "",
        git_branch=rec.get("gitBranch", "") or "",
        last_ts=(rec.get("timestamp", "") or "")[:19],
        mtime=activity,
        state=state,
        project_dir=project_dir,
        awaiting_user=awaiting_user,
        pending_interactive=scanned.get("pending_interactive", False),
        total_tokens=scanned.get("total_tokens", 0),
        ctx_tokens=scanned.get("ctx_tokens", 0),
        ctx_pct=_ctx_pct(scanned.get("ctx_tokens", 0)),
        entrypoint=rec.get("entrypoint", "") or "",
        # 【粘性，不是 rec.get("cwd")】理由见 _scan_file 里那段：末条消息的 cwd 几乎
        # 总在主树（回去 approve/merge），实时口径 60 个会话只有 2 个非空。
        worktree_seen=scanned.get("worktree_seen", ""),
        scanned_size=scanned.get("size", 0),
        # `.get` 带默认：旧形状的缓存条目（版本号没升时）也不炸。
        handoff_ref=scanned.get("handoff_ref", ""),
        handoff_parent_hint=scanned.get("handoff_parent_hint", ""),
        handoff_branch_prefix=bool(scanned.get("handoff_branch_prefix")),
        handoff_writes=list(scanned.get("handoff_writes") or []),
        handoff_kinds=list(scanned.get("handoff_kinds") or []),
        first_user_ts=scanned.get("first_user_ts"),
        first_turn_origin=scanned.get("first_turn_origin", ""),
        pending_tool=dict(scanned.get("pending_tool") or {}),
        timers=list(scanned.get("timers") or []),
        last_human_ts=float(scanned.get("last_human_ts") or 0.0),
        last_sdk_ts=float(scanned.get("last_sdk_ts") or 0.0),
    )


# 排序：该你动手/留意的顶到最前，再在跑的，然后暂停，最后沉寂态。
# 已中断(死)>疑似中断(可能卡，该你留意)>接管>等授权>待答>运行>卡住>已结束>未知。
# 排序位次。**改过一次：RUN 从第 6 提到第 5，TAKEOVER 从第 3 降到第 7。**
#
# 原来的排法按「有多急」，把 TAKEOVER（等你接管）排在很前面。问题是三档重构之后
# **TAKEOVER 成了所有会话的默认静息态** —— 本机 51 条未分组里 28 条是它，它不再区分
# 任何东西（同一处教训在 extension.ts 的「取消强制展开」注释里也记过：ready 几乎人人
# 有份，于是每一段都命中）。而 RUN 只有 1-2 条，是你此刻真正盯着的那几行。
# 结果就是：**你要找的两行被 28 行静息态压在下面，每次都得往下翻。**
#
# 现在的分层：
#   0-3 少而精确、真的堵在你这儿的（被打断 / 疑似卡 / 等授权 / 待应答）—— 不能被 RUN 压掉
#   4   RUN：活的、少的、你正在看的
#   5-6 STALLED / TAKEOVER：量大的静息态
#   7-8 DONE / UNKNOWN：收摊的
_STATE_ORDER = {INTERRUPTED: 0, THINKING_STALL: 1, AWAIT_PERM: 2, PENDING: 3,
                RUN: 4, STALLED: 5, TAKEOVER: 6, DONE: 7, UNKNOWN: 8}


# 三档主状态。【只有这一处定义】：细粒度 state 回答"为什么"，bucket 回答"要不要你管"。
# 原来 11 个状态全挤在一个维度上，逼用户每次做一道分类题才能回答后面那个问题。
BUCKET_BUSY = "busy"     # 它自己在干活
BUCKET_READY = "ready"   # 停下了，有事没完 —— 这就是"要我接手"的清单
BUCKET_DONE = "done"     # 你说了算，且只有你说了算


# —— 契约：把「有哪些状态」从注释里搬成数据 ——
#
# 在这之前，状态名这件事只以三种形态存在：本文件里九个常量、各家副本里手抄的字面量、
# 以及散文（「11 态」「照抄 upstream」之类）。三者之间**没有任何东西在比对**——
# 2026-08-25 `7d6a3d0b` 把 PINNED 降级、删掉 IDLE，小屏那条链一次都没跟上，
# 半个月没人发现，就是因为「跟没跟上」压根不是一个可被机器问出来的问题。
#
# 这个块把契约变成数据：`session_board.py --contract` 吐 JSON、`--json-full` 的
# `meta` 块随每次取数带上，`test_contract_gate.py` 拿它去逐个站点对账。
#
# ⚠️ `CONTRACT_STATES` 是**手写声明**，别当它是真相。真相是本文件里那九个
# `X = "X"` 常量，由 `test_contract_gate.py` 用 AST 实算出来跟这里对；对不上就红。
# 加第 10 个态时，改完常量必然被闸推着回来改这里，以及所有副本。
CONTRACT_VERSION = 1
CONTRACT_STATES = (INTERRUPTED, THINKING_STALL, AWAIT_PERM, TAKEOVER, PENDING,
                   RUN, STALLED, DONE, UNKNOWN)
CONTRACT_BUCKETS = (BUCKET_BUSY, BUCKET_READY, BUCKET_DONE)

# 退役状态名。删掉的态不会从副本里自动蒸发（副本是手抄的），所以得留个名单让闸认得出
# 「这儿还挂着一个已经不存在的态」。两个都是 2026-08-25 `7d6a3d0b` 那一笔删的，
# 上面的常量区有完整原因。**别把它们当成「还能用的态」**——它们只用于对账。
RETIRED_STATES = ("PINNED", "IDLE")


def contract() -> dict:
    """契约的机器可读形态。`--contract` 与 `--json-full` 的 `meta` 块都取这一份。"""
    return {
        "version": CONTRACT_VERSION,
        "states": list(CONTRACT_STATES),
        "buckets": list(CONTRACT_BUCKETS),
        "retired": list(RETIRED_STATES),
    }


def explain_session(session_id: str, project_dir: str = "",
                    idle_min: int = 30) -> "dict | None":
    """回答「这个会话的标题和状态，是怎么判出来的」。找不到返回 None。

    ## 为什么要有这个入口

    看板的两条判定链（标题链 / 状态机 + 覆盖层）都是**多级 fallback**，界面上只看得到
    结果、看不到过程。本文件 `title()` 的 docstring 自述「本文件被改坏四次」，AGENTS.md §1
    记着看板标题连改五版、其中三版在修前一版自己造成的副作用 —— 那类排查的成本几乎全在
    「猜是哪一级生效了」。灵感来自 Herdr 的 `herder agent explain`：**让判定自己说出命中了
    哪条规则**，比人肉复刻一遍链子可靠得多。

    ## 定位方式：全扫 + 前缀匹配，不走 iter_sessions

    `iter_sessions` 的 grep 比 title / cwd / project_dir，0.11.26起也按前缀比 session_id，但默认受
    window(24h) + top(30) 两道裁剪。explain 的典型场景恰恰是「这个老会话状态看着不对」——
    受裁剪就等于查不到。所以这里直接 glob 全量按 id 前缀匹配（~百来个文件，代价可接受），
    `project_dir` 只作可选的消歧参数，不强制（与 `--rename`/`--trash` 不同：那两个会写文件，
    必须精确定位；explain 只读，宽松匹配更好用）。

    ## 副作用（**不是纯只读**，如实标注）

    `await_perm_fresh()` 读标记时会**顺手删掉过期标记**（见 `await_perm_ts` 的 `os.remove`）。
    这里照调不误、并在输出里声明：它是幂等清理，下一次看板渲染本来也会做；而绕开它自己读
    一遍文件 = 造第二份读法，正是那个函数的 docstring 明令禁止的。
    """
    cands = []
    if project_dir:
        p = _transcript_path(session_id, project_dir)
        if os.path.exists(p):
            cands = [p]
    if not cands:
        cands = [f for f in glob.glob(PROJECTS_GLOB)
                 if os.path.basename(f)[:-6].startswith(session_id)]
    if not cands:
        return None
    # 多个命中（前缀太短 / graft 留下的同 id 副本）：取最近活动的那份，并把其余报出来
    cands.sort(key=lambda f: os.stat(f).st_mtime, reverse=True)
    path, others = cands[0], cands[1:]

    trace: dict = {}
    s = scan_session(path, idle_min=idle_min, trace=trace)
    if s is None:
        return None

    # 标题链：把每一级的值与是否胜出摊开。`title` 属性是 SSOT，这里只标注谁赢了，不重推。
    from_sidecar = trace.pop("custom_title_src", "") == "sidecar"
    won = ("sidecar" if from_sidecar else
           "custom_title" if s.custom_title else
           "ai_title" if s.ai_title else
           "first_prompt" if s.first_prompt else "session_id")
    manual_done = is_done(s.session_id)
    return {
        "session_id": s.session_id,
        "project_dir": s.project_dir,
        "path": path,
        "also_matched": others,
        # transcript 末条 user/assistant 记录的时刻。看板拿它跟 CLI 注册表的 status 时刻比，
        # 判「注册表还没跟上」（`cli_override`），所以 explain 也得交出来。
        "mtime": s.mtime,
        "title": {
            "result": s.title,
            "won": won,
            "custom_title": s.custom_title,
            "custom_title_windowed": s.custom_title_windowed,
            # 旁挂文件 `<会话ID>/custom-title.json` 里的名字（transcript 没有 customTitle 时才用它）
            "sidecar_title": read_sidecar_title(path, s.session_id),
            "ai_title": s.ai_title,
            "ai_title_windowed": s.ai_title_windowed,
            "first_prompt": (s.first_prompt or "")[:80],
            # windowed=False 会触发 _heal_scrolled_title 补写一行，把名字救回 tail
            "will_heal": bool((s.custom_title and not s.custom_title_windowed)
                              or (not s.custom_title and s.ai_title
                                  and not s.ai_title_windowed)),
        },
        "classify": trace,                       # 原始信号 + 命中的分支，由 _classify 自己填
        "overlay": {
            "state": s.state,
            "real_state": s.real_state or "(未被覆盖)",
            "awaiting_user": s.awaiting_user,
            "pending_interactive": s.pending_interactive,
            "await_perm_fresh": await_perm_fresh(s.session_id),
            "manual_done": manual_done,
        },
        "bucket": {
            "result": bucket_of(s.state, manual_done),
            "inputs": {"state": s.state, "manual_done": manual_done},
        },
        "side_effects": ["await_perm_fresh() 会清理已过期的等授权标记（幂等）"],
    }


def bucket_of(state: str, manual_done: bool) -> str:
    """三档归属。进 done 有五个入口：你点过 ✓，交接完了，派出去的分支交了「完成」的回报、派出者读过（0.11.29），
    会话停下后会话外的判定读了对话、判它做完了，或别的会话接着做了它手上的事。
    调用方传 `s.manual_done or auto_closed(s)`。
    机器不会因为会话很久没动就猜它做完了：闲置两小时只是触发判定的时机，了结看判定读到的内容；
    交接与回报都是发生过的事（你写了交接文件、新会话读了它接着干；子会话写了回报、派出者读了）。"""
    return bucket_for(state, manual_done, run=RUN, busy=BUCKET_BUSY,
                      ready=BUCKET_READY, done=BUCKET_DONE)


# grep 搜索时的安全上限：绕过 window/top 后最多扫这么多文件，防 corpus 爆炸（当前 ~149 全进）
SEARCH_CAP = 500


# —— 你说过的话——
# 搜索原来只比标题、目录、会话ID，找不到原话。
# 每份 transcript 里你打的字抽出来存一份索引，搜索时并上内容命中。量（10-30本机）：566份transcript、5.4GB，
# 你打的字约3100条、0.6MB；按字节预筛之后冷建一遍约22秒（页缓存热时），所以首次建不放进搜索，由扩展起后台的
# `session_board.py --said-build`，搜索只增量补变了的文件、补满 SAID_BUDGET_S 就停。
# 索引路径由 SCAN_CACHE_BASE 派生（同扫描缓存，conftest 与 selftest 重定向那一个就够）。
# v1 → v2（0.55.0）：加收忙时插进来的话（`queued_command`）。老索引里读过的文件不会再读，不换版本号的话
# 那些会话里插进来的话一直搜不到。
SAID_INDEX_VERSION = 2
SAID_BUDGET_S = 3.0          # 搜索时增量补索引最多花几秒；超了 `complete` 记 False，扩展起后台的 --said-build 补完
SAID_SNIPPET = 40            # 命中词前后各留几个字
# 人话里夹着的注入：VS Code 的 `<ide_opened_file>` / `<ide_selection>` 与系统提醒。标签开头的块 `_human_text` 已整块跳过，
# 这里去的是跟人话写在同一块里的（系统提醒常追加在你那句话后面）。
_SAID_TAG_RE = re.compile(r"<(ide_[a-z_]+|system-reminder)\b[^>]*>.*?</\1>", re.S)
# session-lifecycle 的 SKIP_USER_PREFIX 里不以 `<` 开头的两条（以 `<` 开头的 `_human_text` 已跳过）
_SAID_SKIP_PREFIX = ("Caveat:", "[SYSTEM NOTIFICATION")
_SAID_STATS: "dict | None" = None   # 最近一次搜索时索引的状态，`said_stats()` 读


def said_index_path() -> str:
    return os.path.join(os.path.dirname(SCAN_CACHE_BASE), "said-index.json")


def queued_human_prompt(rec: dict):
    """忙时插进来的人话的 `prompt`（字符串，或带图时的内容块列表）；不是返回 None。

    会话在跑的时候你再敲的话，transcript 里不记成 `type: user`，记成 `type: attachment` +
    `attachment.type: queued_command`，来源在 `attachment.origin.kind`（2.1.318 实测）。这类记录里同一句话没有第二份
    （压缩摘要里的转述不算），不收就搜不到。`origin.kind` 只认 `human`：同一类记录里还有跨会话消息（`peer`）与
    任务通知（`task-notification`），数量是人话的两到三倍。"""
    att = rec.get("attachment") if isinstance(rec, dict) and rec.get("type") == "attachment" else None
    if not isinstance(att, dict) or att.get("type") != "queued_command":
        return None
    origin = att.get("origin")
    if not isinstance(origin, dict) or origin.get("kind") != "human":
        return None
    prompt = att.get("prompt")
    return prompt if isinstance(prompt, (str, list)) else None


def said_text(rec: dict) -> str:
    """一条 transcript 记录里你打的字：空白压成一个空格，去掉IDE标签与系统提醒；不是你打的返回 ""。

    来源判法同 `_track_human`：有 `origin` 的只认 `human`（任务通知、跨会话消息都不算）；没有 `origin` 的，
    `claude -p` 的提示（`turnOrigin: "sdk"`，spawn-session起会话的首条就是）不算。文字判法用 `_human_text`
    （meta、压缩摘要、工具回填、注入块、中断标记、斜杠命令都已排除）。子agent（sidechain）不算。
    忙时插进来的话（`queued_command`，见 `queued_human_prompt`）也算，文字判法同上。"""
    if not isinstance(rec, dict) or rec.get("isSidechain"):
        return ""
    if rec.get("type") == "attachment":
        prompt = queued_human_prompt(rec)
        raw = "" if prompt is None else _human_text({"message": {"content": prompt}})
    elif rec.get("type") == "user":
        origin = rec.get("origin")
        if isinstance(origin, dict):
            if origin.get("kind") != "human":
                return ""
        elif rec.get("turnOrigin") == "sdk":
            return ""
        raw = _human_text(rec)
    else:
        return ""
    text = " ".join(_SAID_TAG_RE.sub(" ", raw).split())
    return "" if text.startswith(_SAID_SKIP_PREFIX) else text


def _said_load() -> dict:
    try:
        with open(said_index_path(), encoding="utf-8") as fh:
            d = json.load(fh)
        if isinstance(d, dict) and d.get("v") == SAID_INDEX_VERSION and isinstance(d.get("files"), dict):
            return d
    except Exception:
        pass
    return {"v": SAID_INDEX_VERSION, "complete": False, "files": {}}


def _said_save(idx: dict) -> None:
    path = said_index_path()
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(idx, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except OSError:
        pass


def _said_read(path: str, ent: dict, size: int, mtime: float) -> None:
    """把 `path` 从 `ent["off"]` 读到最后一个换行，你打的字追加进 `ent["said"]`。

    transcript 是纯追加（同 `_new_title_since_scan`），所以只读新增的那段；文件比记下的偏移短了（换了内容）才从头读。
    读到半行（正在写）就停在它前面，下次从那里接着读。按字节预筛：不含 `"type":"user"`（冒号后带不带空格都认）
    也不含 `"queued_command"` 的行、工具回填（含 `"tool_use_id"` 键；人话里写这几个字会被转义成 `\\"`，不会误伤）
    都不解析。"""
    off = ent.get("off", 0)
    if size < off:
        off, ent["said"] = 0, []
    said = ent.setdefault("said", [])
    try:
        with open(path, "rb") as fh:
            fh.seek(off)
            for line in fh:
                if not line.endswith(b"\n"):
                    break
                off += len(line)
                is_user = b'"type":"user"' in line or b'"type": "user"' in line
                if not (is_user or b'"queued_command"' in line) or b'"tool_use_id"' in line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                text = said_text(rec)
                if text:
                    said.append([_parse_ts(rec.get("timestamp")) or 0.0, text])
    except OSError:
        return
    ent.update(off=off, size=size, mtime=mtime)


def said_refresh(budget_s: "float | None" = SAID_BUDGET_S, flush_every_s: float = 0.0) -> dict:
    """按（路径、大小、mtime）增量补索引并落盘，返回索引本体。`budget_s=None` 不设上限（`--said-build` / `--said`）。

    新的先补：补满上限就停、`complete` 记 False，最近的会话总是先进索引。`flush_every_s` 给后台的 `--said-build`：
    冷建中途每隔这么久写一次盘，进程被杀了下次接着建。两个进程同时补（扩展的搜索 + 后台建）各自整份替换，
    后写的可能少了先写的那几份文件的新增，下次按偏移对不上会再读一遍，不会重复也不会错，只是晚一拍。"""
    global _SAID_STATS
    idx = _said_load()
    files = idx["files"]
    stamped = []
    for p in glob.glob(PROJECTS_GLOB):
        try:
            st = os.stat(p)
        except OSError:
            continue
        stamped.append((st.st_mtime, st.st_size, p))
    live = {p for _, _, p in stamped}
    dirty = False
    for p in [p for p in files if p not in live]:
        del files[p]
        dirty = True
    stamped.sort(reverse=True)
    t0 = last_flush = time.monotonic()
    complete = True
    for mt, size, p in stamped:
        ent = files.get(p)
        if ent and ent.get("size") == size and ent.get("mtime") == mt:
            continue
        if budget_s is not None and time.monotonic() - t0 >= budget_s:
            complete = False
            break
        ent = files.setdefault(p, {"sid": os.path.basename(p)[:-len(".jsonl")], "off": 0, "said": []})
        _said_read(p, ent, size, mt)
        dirty = True
        if flush_every_s and time.monotonic() - last_flush >= flush_every_s:
            idx["complete"] = False
            _said_save(idx)
            last_flush = time.monotonic()
    if dirty or idx.get("complete") != complete:
        idx["complete"] = complete
        _said_save(idx)
    _SAID_STATS = {"complete": complete, "files": len(files)}
    return idx


def said_stats() -> "dict | None":
    """最近一次 `said_refresh` 的结果 `{complete, files}`；这个进程没补过索引（不是搜索帧）为 None。`--json-full` 的 `meta.said`。"""
    return _SAID_STATS


def said_snippet(text: str, needle: str, width: int = SAID_SNIPPET) -> str:
    """`text` 里第一处 `needle`（大小写不敏感）前后各 `width` 字，截掉的那头补「…」。"""
    i = text.lower().find(needle.lower())
    if i < 0:
        return text[:2 * width] + ("…" if len(text) > 2 * width else "")
    a, b = max(0, i - width), min(len(text), i + len(needle) + width)
    return ("…" if a else "") + text[a:b] + ("…" if b < len(text) else "")


def said_search(term: str, idx: "dict | None" = None) -> list:
    """索引里含 `term` 的每一句（大小写不敏感的子串，空白压成一个空格再比），按时刻新到旧：
    `[{path, session_id, ts, text}]`，text 是 `said_snippet`。`idx` 不给就读盘（不补）。"""
    needle = " ".join((term or "").lower().split())
    if not needle:
        return []
    files = (idx if idx is not None else _said_load()).get("files") or {}
    out = []
    for p, ent in files.items():
        for ts, text in ent.get("said") or ():
            if needle in text.lower():
                out.append({"path": p, "session_id": ent.get("sid") or "", "ts": ts,
                            "text": said_snippet(text, needle)})
    out.sort(key=lambda h: h["ts"], reverse=True)
    return out


def _new_title_since_scan(s: "SessionInfo", needle: "bytes | None" = None) -> bool:
    """本轮扫完之后，文件里又冒出新的 title 行了吗？——**写之前复核，别盖掉人家刚写的**。

    transcript 是纯追加（全仓唯一内容写入是 `rename_session()` 的 `open(path,"a")`），
    所以「从 `scanned_size` 到 EOF」这一段就是「我读完之后发生的一切」。通常是 0 字节。

    为什么需要：一轮扫描要 5~7 秒，而我们手里的 `s.custom_title` 是开头读到的值。
    用户在这几秒里改了名，补写就会把旧名字压在新名字上面 —— 而 `_scan_file` 取
    「全文最后一条」，于是旧名字赢。实测我们自己造成的这类回退只有 4/531，
    所以这道闸是**顺手收紧，不是主角**（主角是 `defend_rename`）。

    ⚠️ 【已知残留，别写成"解决了"】这是 TOCTOU 窗口收窄，**不是锁**。复核完到写完之间
    仍有缝，看板 / TUI / hook 三路并发时仍可能有人插进来。与 `_merge_rename` 那条同性质。

    `scanned_size` 为 0（没记到大小）时一律返回 False：宁可维持今天的行为，
    也不要因为拿不到基准就把补写整个关死。

    `needle`：不传（heal、pin）时认任何 custom-title / ai-title 行，行为同原来；
    `defend_rename` 传原生改名行的行首，只认用户在面板里的改名。它不能用默认匹配：
    CLI 每轮都写 title 行，在本仓库开发的会话里 tool 输出也满是 `"custom-title"` 这个词。
    原生行首里的引号没有转义，不会原样出现在别的记录的 JSON 字符串里，所以子串匹配就够准。
    """
    if not s.scanned_size:
        return False
    path = _transcript_path(s.session_id, s.project_dir)
    try:
        if os.path.getsize(path) <= s.scanned_size:
            return False
        with open(path, "rb") as fh:
            fh.seek(s.scanned_size)
            tail = fh.read()
    except OSError:
        return False
    if needle is not None:
        return needle in tail
    return b'"custom-title"' in tail or b'"ai-title"' in tail


def defend_rename(s: "SessionInfo", renames: dict) -> bool:
    """守住用户手改的名字：CLI 把它盖回旧名，就再写一遍。返回本轮是否追写过。

    判据：台账里记着用户要 `T`，而文件里最后一条 custom-title 不是 `T`。
    末位已经是 `T` 的那些轮**纯 no-op** —— 不追写、不动 `tries`、**一次盘写都没有**。

    ## 先改认面板改名

    比较之前先看 `s.native_rename`：用户在官方面板 / `/rename` 里改了名、且我们之后没再写过，
    而它跟 `T` 不同，就是新的意图 —— 台账改记它（`tries` 归零），再照旧比较。台账写失败就本轮
    什么都不写：照样追写会把 native 清掉，台账却还是旧名，下一轮又写回旧名。改认只写一次台账，
    之后各轮 native 与台账相等，回到零盘写。认法见台账说明「面板改名怎么认」。
    （台账整表每轮只 load 一次，与 `_load_groups_doc` / `_load_clear_links` 同量级；
    「只在追写那一轮写盘」正是把 `tries` 放进台账而不另立文件的全部依据。）

    ## `tries` 是「争夺次数」，只增不减

    曾经设计成「相等就清零」——那是死代码：追写之后下一轮必然相等 ⇒ 计数在 1↔0 之间摆动 ⇒
    永远到不了 `RENAME_DEFEND_MAX` ⇒ 上限与 `rename_lost` 都不会触发，
    对某一类（CLI 连 140 次不认）我们会无限跟写。

    ## graft 之后台账键会对不上，所以要连 alt_project_dirs 一起找

    `graft_session()` 把同一个 sid 复制到另一个 project 目录，去重偏爱主区那份快照，
    于是幸存者的 `project_dir` 不是用户改名时那个。`alt_project_dirs` 记的正是被丢掉的
    那些目录名 —— 拿它们一起当候选键，条目才找得回来。
    """
    key_pd = ""
    entry = None
    for pd in [s.project_dir] + list(s.alt_project_dirs or []):
        cand = renames.get(_rename_key(s.session_id, pd))
        if isinstance(cand, dict):
            entry, key_pd = cand, pd
            break
    if not entry:
        return False
    want = entry.get("title") or ""
    tries = int(entry.get("tries") or 0)
    native = s.native_rename
    if native and native != want:
        if not record_rename(s.session_id, key_pd, native):
            return False                 # 台账没写上：本轮什么都不写，见上面「先改认面板改名」
        want, tries = native, 0
        s.rename_lost = ""
    if not want or s.custom_title == want:
        return False                     # no-op 轮：零盘写
    if tries >= RENAME_DEFEND_MAX:
        s.rename_lost = want             # 认输了，但要让用户看见
        return False
    if _new_title_since_scan(s, needle=NATIVE_RENAME_PREFIX.encode()):
        return False                     # 扫描之后用户又在面板里改了名：本轮不写，下一轮改认
    if not rename_session(s.session_id, key_pd, want, source="defend"):
        return False
    _bump_rename_tries(s.session_id, key_pd)
    # 本帧即生效：只 append 不改内存的话，这一帧看板仍显示 CLI 那个错名字，
    # 而链路可落后 10~18 秒 —— 等于修了文件、症状照旧。
    # 置 windowed=True 还有第二个作用：让紧随其后的 _heal_scrolled_title 当帧判 no-op，
    # 免得同一帧再追加第二行。
    s.custom_title = want
    s.custom_title_windowed = True
    if tries + 1 >= RENAME_DEFEND_MAX:
        s.rename_lost = want
    return True


def _heal_scrolled_title(s: "SessionInfo") -> None:
    """标题行滑出了文件首尾窗口时，往文件尾补写一行同名标题。

    面板恢复时只看得到首尾窗口里的标题行，会话聊长了那一行滑到中间，tab就丢了名字。
    customTitle优先：有customTitle时只看它，写没写都不再看aiTitle。先判windowed再做写前
    复核：复核要读文件，标题还在窗口里时不必读；扫描之后文件里又冒出新标题行时本轮不补，
    免得盖掉别人刚写的名字。活跃会话补回去的那行会再次滑出尾窗，下一次照样触发，
    所以复核不能省。
    """
    if s.custom_title:
        if not s.custom_title_windowed and not _new_title_since_scan(s):
            rename_session(s.session_id, s.project_dir, s.custom_title, source="heal")
        return
    if s.ai_title and not s.ai_title_windowed and not _new_title_since_scan(s):
        rename_session(s.session_id, s.project_dir, s.ai_title, source="heal")


def _pin_untitled_title(s: "SessionInfo") -> None:
    """**无名会话主动钉名** —— 这就是「看板和 tab 显示同一个名字」的全部机制。

    ## 为什么必须写，不能靠算

    tab 名只在「发出第一条 prompt」和「面板 restore」两个
    时刻被赋值，之后冻住。冻的是首条还是某条历史末条，取决于那个面板的经历，
    **文件里读不出来**（详见 `SessionInfo.title`）。所以想让两边一致，只有一条路：
    给它一个两边都认的名字。`customTitle` 就是那个字段 —— 官方链最高优先级，
    列表同步会把它灌进 `summary`，tab 随即跟上。

    ## 三个前提，缺一不写

    1. **没有任何名字**（customTitle / aiTitle 都没有）。有名字的两边本来就一致，
       实测 123 个会话里 114 个属于这类，一个都不该碰。
    2. **`prompt_count >= 2`**。只发过一条 prompt 时首条即末条，两边怎么算都一样，
       不用钉；更要紧的是 **AI 标题只为第一条 prompt 生成**，这时候抢着写 customTitle
       会让官方「已有自定义标题就不再起名」的规则跳过，
       **那个会话就永远拿不到 AI 起的名字了**。等到第二条 prompt，AI 标题该来早来了。
    3. **抽得到首条人话**。抽不到就不编。

    ## 写什么：**首句的截断**，短到 tab 不会再截一次

    官方tab标签超过25个字符时只显示前24个加「…」。钉进去的名字
    只要不超过 25 个字符，tab 就原样显示 —— 两边**逐字相同**。钉原文则看板显示全文、
    tab 显示前 24 字，又差那么一点点。这正是用户要的默认名：
    「要么是会话启动时首句提示词的截断，要么是我重命名的标题」。
    """
    if s.custom_title or s.ai_title:
        return
    if s.prompt_count < 2 or not s.first_prompt:
        return
    # 写前复核：我读完之后又有人往里写过 title 行 ⇒ 本轮不写。
    # ⚠️ 被拦下时 `s.custom_title = name` **必须一起不执行** —— 否则这一帧看板会显示
    # 一个文件里根本没有的名字。
    if _new_title_since_scan(s):
        return
    name = _pin_name(s.first_prompt)
    if rename_session(s.session_id, s.project_dir, name, source="pin"):
        s.custom_title = name                    # 本帧即生效，不等下一轮扫描


def _pin_name(text: str) -> str:
    """把首句压成一个 tab 不会再截一次的名字：折行压成空格，超 25 字符截到 24 + `…`。

    阈值与官方tab标签的截断一致：超过25个字符时tab只显示前24个加「…」，空名显示「Claude Code」。

    是**字符数**不是显示宽度，CJK 不折算成 2 列 —— 别拿 `_short_prompt`（宽度 26、
    CJK 算 2）代替它，那样中文名会正好越过 25 字符，被 tab 再截一次，两边又差两个字。
    """
    t = " ".join((text or "").split())
    return t[:24] + "…" if len(t) > 25 else t


def iter_sessions(window_min: int = 1440, top: int = 15, idle_min: int = 30,
                  grep: str | None = None, sort: str = "mtime",
                  write_back: bool = True) -> list[SessionInfo]:
    """遍历所有 transcript：mtime 窗口粗筛 → 取 top → scan → grep/sort。

    window_min=0 表示不限窗口。先 stat 粗筛（不读内容），只对窗口内文件做扫描。
    grep 非空 = 显式查找信号：绕过 window+top（全扫，封顶 SEARCH_CAP）。否则 grep
    只能命中被 window/top 切剩的近期会话，捞不到古老会话（如别的项目的旧 session）。
    标题、目录、会话ID之外还比你说过的话（`said_search`，0.25.0），靠它命中的行带 `said_hit`。

    **`write_back=False` = 纯只读**：关掉下面那三处写盘（守名 / 补名 / 钉名），
    其余行为（窗口、top、缓存）一律不变。给「高频轮询的只读消费者」用 ——
    典型是 `status_server.py`，它每 10 秒被本机轮一次，若带着写盘跑，等于每 10 秒
    往用户的 transcript 里追加一次、还会把无名会话的 tab 名反复钉掉。
    **不要用 `grep` 来达到同样目的**：那条路会顺带把窗口清零、top 抬到 SEARCH_CAP，
    每拍多扫几百个陈年文件 —— 代价比写盘还大。
    """
    files = glob.glob(PROJECTS_GLOB)
    now = time.time()

    searching = bool(grep)
    eff_window = 0 if searching else window_min
    eff_top = SEARCH_CAP if searching else top

    stamped = []
    for f in files:
        try:
            mt = os.stat(f).st_mtime
        except Exception:
            continue
        if eff_window and (now - mt) > eff_window * 60:
            continue
        stamped.append((mt, f))

    # mtime 倒序取 top（先按时间砍，避免扫太多）
    stamped.sort(key=lambda x: x[0], reverse=True)
    if eff_top:
        stamped = stamped[:eff_top]

    # 你说过的话（0.25.0）：搜索时并上索引里的内容命中。命中的文件可能比上面那 SEARCH_CAP 份还老，并进扫描集，
    # 不然语料一过500份，最老的原话就搜不到了。每个文件只留最新的那一句。
    global _SAID_STATS
    _SAID_STATS = None            # 每帧复位：不是搜索帧时 `said_stats()` 为 None，不带上一次搜索的状态
    said_by_path: dict = {}
    if searching:
        for h in said_search(grep, said_refresh(SAID_BUDGET_S)):
            said_by_path.setdefault(h["path"], h)
        have = {f for _, f in stamped}
        for p in said_by_path:
            if p not in have:
                try:
                    stamped.append((os.stat(p).st_mtime, p))
                except OSError:
                    pass

    # 【这里不做任何"隐藏会话"的过滤，而且不该有】曾经有过一道（关 tab 忽略名单），
    # 2026-09-15 整套删了 —— 理由见本文件上方那块墓碑注释。扫到的会话一律进快照，
    # 要弱化用 ⏸ / ✓，别删行。
    # 【缓存只在这条路上开】默认 False，两个 hook 调用点是裸调用、天然不开。
    # 搜索态也开（0.11.5 起）。原先怕一次搜索往缓存里灌几百条陈年条目，所以关着；代价是每次
    # 搜索把全部 transcript 从头解析一遍 —— 2026-10-02 实测 172 个文件、16 秒，其中解析占
    # 14.4 秒，而扩展给取数进程的超时是 15 秒。缓存上限 SCAN_CACHE_MAX=4000、7 天没被看见
    # 就淘汰，这个规模灌不满；开了之后同一批文件第二次搜，解析只要 0.03 秒。
    infos = [s for s in (scan_session(f, idle_min, cache=True)
                         for _, f in stamped) if s is not None]

    # 延迟import：codex_source经session_source回到本模块，顶层导入会成环。
    from codex_source import codex_infos
    infos.extend(codex_infos(now=now, idle_min=idle_min, window_min=eff_window))
    # 外派到对端环境的线：占位记录 → 中立会话事实，同Codex行在去重与 attach_reports 之前并入。
    from remote_source import remote_infos
    infos.extend(remote_infos(now=now, idle_min=idle_min, window_min=eff_window))
    # claim失败的Claude线没有transcript；仍从本机执行记录补入，沿用同一套链、归属与了结派生。
    infos.extend(dispatch_failure_infos(infos, now, idle_min, eff_window))

    # graft 过的会话会同时存在于两个 project 目录（原件 + 主区快照），同一 session_id
    # 出现两行。去重键 = (新鲜度, 是否在主区) 取 max：【先比新鲜度，同样新鲜才偏爱主区】。
    # ⚠️ 不能无条件偏爱主区那份——快照是一次性的，原 worktree 会话还在写，
    # 偏爱主区就会把一条活会话显示成“卡死了几小时”（作者实测踩到过：6.7M 的活原件
    # 被 5.9M 的陈旧快照盖掉）。偏爱主区只在同样新鲜时才有意义（那份深链能打开）。
    if len(infos) > 1:
        best: dict = {}
        seen_dirs: dict = {}          # session_id -> 出现过的所有 project 目录（遇见顺序）
        for s in infos:
            key = (s.mtime, 0 if is_worktree_project(s.project_dir) else 1)
            cur = best.get(s.session_id)
            if cur is None or key > cur[0]:
                best[s.session_id] = (key, s)
            dirs = seen_dirs.setdefault(s.session_id, [])
            if s.project_dir not in dirs:
                dirs.append(s.project_dir)
        if len(best) != len(infos):
            keep = {id(v[1]) for v in best.values()}
            infos = [s for s in infos if id(s) in keep]
            # 【被丢弃那份的目录不能跟着丢】graft 只复制 .jsonl，不复制 subagents/ 边车目录，
            # 于是两份内容逐字相同 → last_msg_ts 必然相等（mtime 字段取的是 transcript
            # 【内容】里的时间戳，不是文件 mtime，所以这个平局是结构性的）→ 平局由第二分量
            # 「主区 1 > worktree 0」决定，赢的恰恰是【没有边车目录】的那份。
            # 幸存者于是 has_teammates 假阴：协作树其实渲染得出来（agent-trace 的
            # find_session 跨 project 目录搜），只是行内按钮不给入口。
            # 这里是唯一同时握着两个 project_dir 的时刻，记下来给下游逐个 isdir 兜底——
            # 比跨 project 目录 glob 便宜得多（重度用户 200 个 project 目录）。
            for s in infos:
                s.alt_project_dirs = [pd for pd in seen_dirs.get(s.session_id, ())
                                      if pd != s.project_dir]

    # 批量回填分组：整个快照 load 一次 session-groups.json，而非每会话开文件。
    # 对外吐的仍是组名字符串（渲染层按名字分桶，一行不用改），另附 group_id 给归组 QuickPick。
    gdoc, _ = _load_groups_doc()
    gname = {g["id"]: g["name"] for g in gdoc["groups"]}
    # /clear 延续来的名字：只在会话自己没有 custom-title 时顶上（用户手动改过就以他的为准，
    # 天然让位）。在显示层做，不写 transcript。
    clinks = _load_clear_links()
    # 改名台账：整表每轮只 load 这一次（与上面 gdoc / clinks 同量级）。
    # 盘写只发生在 defend_rename 真的追写了那一轮 —— 这正是 tries 敢放台账里的依据。
    may_write = (not searching) and write_back
    renames = load_renames() if may_write else {}
    for s in infos:
        # 【三处写盘都只在常规视图做，搜索时一律不写】搜索会绕过 window/top 全扫，
        # 上限 SEARCH_CAP=500 —— 在那条路径上补写/钉名/守名，等于用户按一次回车就往几百个
        # 陈年 transcript 里追加行（守名还会白白烧掉 RENAME_DEFEND_MAX 次预算）。
        # 而且搜出来的古老会话根本没显示在看板上，不存在「和 tab 对不上」的问题。
        # 【write_back=False 走同一道闸】只读消费者（status_server）也不该写盘，
        # 理由同上一条：它 10 秒一轮，比搜索还密。
        if may_write:
            # 【守名必须排在 heal 之前】此刻 s.custom_title 装的是 CLI 写回的**错名字**，
            # 正是守名的触发条件；跑在 heal 之后的话，heal 会拿着这个错名字再 append 一次，
            # 当轮把守名的写入盖掉。
            # 【也必须排在 clinks 之前】clinks 会把 /clear 继承名写进 s.custom_title，
            # 排在它后面会把继承名当成"被篡改"反复误触发。
            defend_rename(s, renames)
            _heal_scrolled_title(s)
        # 【排在 clinks 之前】/clear 继承来的名字不是启动方给的标记
        s.pipeline = is_pipeline(s)
        s.group_id = gdoc["members"].get(s.session_id, "")
        s.group = gname.get(s.group_id, "")
        if not s.custom_title and s.session_id in clinks:
            s.custom_title = clinks[s.session_id]
            s.title_inherited = True
        # 【必须排在 clinks 之后】延续来的名字优先于我们编的默认名；而且它只活在显示层，
        # 先钉名会把它挡掉。到这里还没名字的，才是真正的无名会话。
        if may_write:
            _pin_untitled_title(s)
        # worktree 名【无条件填】：它是行属性不是分组成员资格，归不归组都成立。
        s.worktree = worktree_name(s.project_dir)
        # 虚拟分组【派生，不落盘】。用户手动归过组的一律不进虚拟组——显式意图优先，
        # 这也是把无头会话“捞出来”的正路：归一次组它就不在噪音堆里了。
        # 【worktree 不在这儿了】它现在只是 s.worktree 这个行属性，不再自动成组：
        # 虚拟组 = 没归组时的默认收纳，而 Ungrouped 的定义就是没归组，两者互斥，
        # 结果 worktree 会话【永远回不到 Ungrouped】。理由全文见文件顶部 VG_ 注释。
        if not s.group_id:
            if s.entrypoint == _HEADLESS_ENTRYPOINT or _opened_by_session(s) or s.pipeline:
                # 【只认 entrypoint，不再要求"三个标题全空"】2026-08-20 修：
                # 原判据是 `sdk-cli and not custom_title and not ai_title and not slug`。
                # 那三个标题条件是**拿症状当判据**——当初观察到的无头会话恰好三标题全空
                # （看板上一片"(无标题 a1b2c3d4)"），就把那个现象写进了条件。
                #
                # 但 SDK 会话跑一阵子**会自己生成 aiTitle**，于是条件不成立、逃出本组，
                # 混进用户自己开的会话里。实测：会议转写工具 每转写完一场会就调 SDK 生成纪要，
                # 那次调用留下的 transcript 顶着"某某项目周会纪要"这种会议名，
                # 看着像一条正经工作会话，点开却什么都没有（无头调用没有可 resume 的交互会话）。
                # 本容器 2 个 sdk-cli 会话，被归进本组的 0 个 —— 规则等于没生效。
                #
                # 真正的判据只有 entrypoint 这一条：它**是什么**（SDK 通道）是稳定事实，
                # 它**长什么样**（有没有标题）会随时间变。
                #
                # 代价（明确接受）：真拿 SDK 跑正经活的会话也会被折进来。可以接受，因为本组
                # 是**默认折叠、可展开**，不是过滤掉；而且上面那句 `if not s.group_id` 还留了
                # 逃生门 —— 手动归过组的一律不进虚拟组，捞一次就永久出来了。
                #
                # 【0.11.13 补第二条：别的会话用 `claude -p` 开出来的】主会话在 VS Code 里用 Bash
                # 跑 `claude -p` 开探针，子进程继承父会话的 CLAUDE_CODE_ENTRYPOINT=claude-vscode，
                # 上面那条认不出它，于是混进未分组。
                # 首条提示记录的 turnOrigin 分得开，见 `_opened_by_session`。
                s.virtual_group = VG_HEADLESS

    unfiltered = infos
    if grep:
        g = grep.lower()
        # 会话ID按前缀比（0.11.26）：UUID列显示前8位，复制过来就能对上；不做子串，免得短串在
        # UUID中间随机命中。标题改过名之后，按ID是唯一认得出它的办法。
        def named(s) -> bool:
            return (g in s.title.lower() or g in s.cwd.lower()
                    or g in (s.project_dir or "").lower()
                    or s.session_id.lower().startswith(g))
        # 内容命中按会话ID认（graft 过的会话两份文件同一个ID，取较新的那句）。只有靠内容命中的行带 said_hit：
        # 按项目名搜时几乎每行的原话里都有项目名，行行都挂一句灰字是噪音。
        said_sid: dict = {}
        for h in said_by_path.values():
            cur = said_sid.get(h["session_id"])
            if cur is None or h["ts"] > cur["ts"]:
                said_sid[h["session_id"]] = h
        infos = [s for s in infos if named(s) or s.session_id in said_sid]
        for s in infos:
            if not named(s):
                h = said_sid[s.session_id]
                s.said_hit = {"ts": h["ts"], "text": h["text"]}

    # 【排在 grep 之后】搜索时链长只数命中的那几棒，徽章上的数字与眼前的行对得上。
    # 交接类型却按过滤前的全部会话认：补标常常是第三个会话做的，它没命中搜索词时，
    # 标了分支的边不能因此又按接力连上。
    # 归属按过滤前的全部会话推（同上：继承要沿上一棒、派它的会话走，它们没命中搜索词也得在）。
    # 搜索时先在全集上推一遍链，再按命中的那几棒重推一遍给徽章用；不搜索时两者是同一份。
    return derive_all(infos, unfiltered, sort, write_back)


def derive_all(infos: list, unfiltered: "list | None" = None, sort: str = "mtime", write_back: bool = True) -> list:
    """会话列表上与宿主无关的那一段：接力链、归属、事务组、回报、判定、被接替，最后排序。
    `iter_sessions` 扫完transcript走这里，中立会话事实也走这里。
    `unfiltered` 是搜索过滤前的全集（不搜索时就是 `infos` 本身），规则见 `iter_sessions` 末尾的注释。"""
    if unfiltered is None:
        unfiltered = infos
    if infos is not unfiltered:
        derive_chains(unfiltered)
        derive_work(unfiltered)
        derive_groups(unfiltered)
    derive_chains(infos, decl_from=unfiltered)
    if infos is unfiltered:
        derive_work(infos)
        derive_groups(infos)
    attach_reports(infos)
    derive_handlers(infos, _last_work)
    attach_verdicts(infos)
    attach_superseded(unfiltered, save=write_back)
    attach_queued(unfiltered)
    assign_scratch(infos)
    sort_sessions(infos, sort)
    return infos


def derive_chains(infos: list, decl_from: "list | None" = None) -> None:
    """就地给本帧会话写接力链字段。纯派生：只读各会话扫出来的原料，不读盘、不落盘。

    认上一棒的顺序，从硬到软：
      1. 首条消息里起会话前缀写明的「上一棒会话 <uuid>」（auto-handoff 与 spawn-session），且那个会话在本帧；
      2. 按首条消息提到的交接文件**绝对路径**找写过它的会话，取「写入时刻不晚于本会话开场」的
         最后一个（同一文件可能被几棒先后改过），排除自己；
      3. 路径对不上时退到文件名匹配，**仅当写过这个文件名的会话恰好一个** —— 宁缺不错，
         连错了会把两件不相干的事画成一条链。
    父指针成森林，只给成员 ≥2 的树写字段。棒次按 `first_user_ts` 排（缺了退到活动时间）。
    **不碰`virtual_group`**：无头组的分段与远端丢弃按它判，挪到一起显示是前端的事；提醒按`handler`判。

    **交接类型**：认出上一棒之后，再看下一棒开场提到的那份交接文件声明了什么。
    声明为「分支」的边不进链、不算交接完，但 `chain_parent` 照旧记着。取 `decl_from`（默认即
    `infos`）里对这份文件**最晚的一次声明，不管是否早于下一棒开场**：事后补标是拆错链的唯一入口
    （例外见下面开场白一段）。
    按文件名找，只有两边都是绝对路径且不相同时才当成两份文件（同一份交接常被一个会话写成相对路径、
    另一个写成绝对路径）。代价：一份交接被几棒复用时，几条边共用一个类型；`/handoff` 本来就要求同名换名。

    **没有声明时看开场白**：下一棒首条消息以「（分支交接：」开头、且前缀里的
    上一棒就是认出的上一棒，按分支。声明认不到的写法（Bash heredoc、cp、子agent里写的交接文件）
    靠这一条不被当成接力：2026-10-23 一个会话用Bash写了6份分支交接，自己被收进了已了结。
    有声明时只认声明（不取或）：事后补标仍是改判的唯一入口，带前缀的边也能补标改回接力。
    **例外（0.34.2）**：声明早于下一棒开场、开场白是点名同一个上一棒的分支前缀时按分支。`spawn-session.py spawn`
    只在交接文件当时声明为分支时才起会话，前缀就是开场那一刻的声明；早先的声明是旧的，后来的改写没被认成声明时
    它会赢（`sed -i` 改的，或长寿会话的声明被 `HANDOFF_WRITES_CAP` 挤掉）。2026-11-01 编排会话用 `sed -i` 把别人
    写成接力的交接改成分支派出，之后补的那次Edit声明被它后来写的20份交接挤掉，子会话被接成编排会话的末棒，
    `--orch-digest` 的 `orch` 换了人。
    """
    by_sid = {s.session_id: s for s in infos}
    by_path: dict = {}
    by_name: dict = {}
    for s in infos:
        for ent in s.handoff_writes or ():
            if not (isinstance(ent, (list, tuple)) and ent):
                continue
            p, ts = ent[0], (ent[1] if len(ent) > 1 else None)
            by_path.setdefault(p, []).append((ts, s.session_id))
            by_name.setdefault(os.path.basename(p), []).append((ts, s.session_id))
    decls: dict = {}
    for s in (infos if decl_from is None else decl_from):
        for ent in s.handoff_kinds or ():
            if isinstance(ent, (list, tuple)) and len(ent) >= 3:
                decls.setdefault(os.path.basename(ent[0]), []).append((ent[1] or 0.0, ent[0], ent[2]))

    def kind_of(ref: str) -> tuple:
        """这份交接文件最晚的一次声明 `(时刻, 类型)`；没有 `(0.0, "")`。"""
        if not ref:
            return 0.0, ""
        cands = [(ts, k) for ts, p, k in decls.get(os.path.basename(ref), ())
                 if not (os.path.isabs(p) and os.path.isabs(ref) and p != ref)]
        return max(cands) if cands else (0.0, "")

    def start_of(s) -> float:
        return s.first_user_ts if s.first_user_ts is not None else (s.mtime or 0.0)

    # Native provenance is separate from business handoffs. Resolve aliases only
    # within the full native reference (or one local collection if env is unknown).
    def native_key(origin, parent=False):
        ref = origin.get("parent_ref" if parent else "session_ref")
        sid = origin.get("parent_id" if parent else "id")
        if ref:
            return (ref["harness"], "env", ref["env"], sid)
        return ("codex", "collection", origin["scope"], sid) if origin.get("scope") and sid else None

    native_by, display_counts = {}, {}
    for s in infos:
        display_counts[s.session_id] = display_counts.get(s.session_id, 0) + 1
        origin = s.native_origin
        s.native_parent_reason = origin.get("reason", "") if origin else ""
        if origin and s.engine == "codex":
            key = native_key(origin)
            if key:
                native_by.setdefault(key, []).append(s)
    native_parent = {}
    for s in infos:
        origin = s.native_origin
        if not s.native_observation_only or s.native_parent_reason:
            continue
        targets = native_by.get(native_key(origin, parent=True), ())
        if len(targets) != 1:
            s.native_parent_reason = "missing_parent" if not targets else "ambiguous_parent"
        elif display_counts[s.session_id] != 1 or display_counts[targets[0].session_id] != 1:
            s.native_parent_reason = "ambiguous_display_id"
        elif targets[0] is s:
            s.native_parent_reason = "self_parent"
        else:
            native_parent[s.session_id] = targets[0].session_id
    # Reject every edge in a native cycle, independently of input order.
    cyclic = set()
    for sid in native_parent:
        path, cur = [], sid
        while cur in native_parent and cur not in path:
            path.append(cur)
            cur = native_parent[cur]
        if cur in path:
            cyclic.update(path[path.index(cur):])
    for sid in cyclic:
        native_parent.pop(sid, None)
        by_sid[sid].native_parent_reason = "cycle"

    parent: dict = {}
    codex_rv: set = set()      # Codex线运行器起的评审会话（0.57.0）：cwd 认出线ID，挂成那条线的分支
    sids = sorted(by_sid)
    for s in infos:
        if s.native_observation_only:
            if s.session_id in native_parent:
                parent[s.session_id] = native_parent[s.session_id]
            continue  # Missing native evidence must not fall back to inherited prompts.
        m = CODEX_REVIEW_CWD_RE.match(s.cwd or "")
        hits = [i for i in sids if i.startswith(m.group(1)) and i != s.session_id] if m else []
        if len(hits) == 1:
            parent[s.session_id] = hits[0]
            codex_rv.add(s.session_id)
            continue
        hint = s.handoff_parent_hint
        if hint and hint in by_sid and hint != s.session_id:
            parent[s.session_id] = hint
            continue
        ref = s.handoff_ref
        if not ref:
            continue
        start = start_of(s)
        cands = [(ts or 0.0, sid) for ts, sid in by_path.get(ref, ())
                 if sid != s.session_id and (ts is None or ts <= start)]
        if cands:
            parent[s.session_id] = max(cands)[1]
            continue
        writers = {sid for ts, sid in by_name.get(os.path.basename(ref), ())
                   if sid != s.session_id and (ts is None or ts <= start)}
        if len(writers) == 1:
            parent[s.session_id] = next(iter(writers))

    for sid in tuple(native_parent):
        path, cur = [], sid
        while cur in parent and cur not in path:
            path.append(cur)
            cur = parent[cur]
        if cur in path:
            for child in path[path.index(cur):]:
                if child in native_parent:
                    parent.pop(child, None)
                    by_sid[child].native_parent_reason = "cycle"

    # 【分叉处断开】一个会话交出去好几件事（写了几份交接文件、各被一个新会话接走），那几件事
    # 是不同的活，并成一块就把不相干的工作画成了一条链。实测本机：一个会话写了 3 份交接，
    # 三个接手的会话一份讲 auto-handoff、一份讲花费估算、一份讲公开文档。
    # 所以有 ≥2 个下一棒时，每个下一棒各自起一条新链；`chain_parent` 照旧指回分叉点，
    # 前端据此写「从哪一棒分出来」。
    # 【声明为分支的，】也是另一件事：不进链，也不算进上面那个「几个下一棒」——
    # 一棒交出一条支线、自己再接力下去时，接力那条照常连上。
    def is_branch(c: str) -> bool:
        if c in native_parent:
            return True
        if c in codex_rv:      # 评审提示词里引的是线的交接文件，不是它自己的；按分支挂，不进线的接力链
            return True
        s = by_sid[c]
        pre = s.handoff_branch_prefix and s.handoff_parent_hint == parent[c]
        ts, k = kind_of(s.handoff_ref)
        if k and not (pre and ts <= start_of(s)):
            return k == HANDOFF_BRANCH
        return pre

    branch = {c for c in parent if is_branch(c)}
    for s in infos:
        s.branch_of = parent[s.session_id] if s.session_id in branch else ""
    kids: dict = {}
    for c, p in parent.items():
        if c not in branch:
            kids.setdefault(p, []).append(c)
    link = {c: p for c, p in parent.items() if c not in branch and len(kids.get(p, ())) < 2}

    def root_of(sid: str) -> str:
        # 环保护。有时刻时环不可能出现（A 开场前 B 已写、B 开场前 A 已写，推出来自相矛盾），
        # 只有时间戳缺失时才可能。成环时取环上最小的 sid 当根，从哪个成员走进来都落到同一个根。
        path: list = []
        while sid in link and sid not in path:
            path.append(sid)
            sid = link[sid]
        if sid in path:
            return min(path[path.index(sid):])
        return sid

    trees: dict = {}
    for s in infos:
        # 先复位：搜索时 iter_sessions 先在全集上推一遍（给归属用），再按命中的几棒重推，
        # 同一批对象推两次，上一遍写下的链字段不清掉就会留在单棒上。
        s.chain_id, s.chain_pos, s.chain_len, s.chain_truncated = "", 0, 0, False
        trees.setdefault(root_of(s.session_id), []).append(s)
        # 单棒的也记上一棒（分叉出来、还没往下接的那种）：它是事实，给第二期的任务归属用。
        s.chain_parent = parent.get(s.session_id, "")
    for root, members in trees.items():
        if len(members) < 2:
            continue
        members.sort(key=start_of)
        rs = by_sid.get(root)
        truncated = bool(rs and (rs.handoff_ref or rs.handoff_parent_hint)
                         and root not in parent)
        for i, s in enumerate(members, 1):
            s.chain_id = root
            s.chain_pos = i
            s.chain_len = len(members)
            # 链根也留着上一棒：分叉出来的链，它的上一棒在别的链上（见上面「分叉处断开」）。
            s.chain_parent = parent.get(s.session_id, "")
            s.chain_truncated = truncated

    # 【已交接，0.11.13】有下一棒、且最晚那个下一棒开场之后自己没再干活的会话，标 handed_off。
    # 分叉出去的下一棒也算（用 kids，不用 link）：交出去的几件事各有人接着干，这一棒的活就完了。
    # 声明为分支的不算：交出去的是另一件事，这一棒自己的活没交出去。
    # 2026-10-11 某条线 交出两条支线后停着，被这里判成交接完、收进了已了结，而它自己
    # 还有一处设计异议没讨论完。
    # 时刻比的是自己最后一条消息（mtime）和下一棒的首条人话，留 LIVE_MTIME_SEC 的余量给交接
    # 那一刻两边同时写的几条。下一棒缺 first_user_ts 的不算数，退到活动时间会把这一棒在下一棒
    # 干活期间做的事也算成「交接前」。2026-10-10 本机 8 次交接：7 次新会话一开工老会话就再没动过；
    # 1 次老会话交出两件支线活后自己又干了 51 小时 —— 这一条就是为了不把它判成交接完。
    # 进不进 done 还要看分桶时的状态，见 `closed_by_handoff`。
    for s in infos:
        s.handed_off = False
    for p, cs in kids.items():
        ps = by_sid.get(p)
        starts = [by_sid[c].first_user_ts for c in cs
                  if c in by_sid and by_sid[c].first_user_ts is not None]
        if ps is not None and starts and ps.mtime <= max(starts) + LIVE_MTIME_SEC:
            ps.handed_off = True


def closed_by_handoff(s) -> bool:
    """交接完的会话自动了结（0.11.13）：已交接，且分桶时停在「说完话等你」。

    在跑、等授权、已中断、卡住的不算，活着并开着提问框的也不算（同前端 `isIdle` 的口径）：
    那些是要你处理的提醒，进了 done 就不再点亮状态栏和组头。进程没了、停在提问框上的照样了结 ——
    你已经去新会话接着干了。只在状态精确化之后调（`_reclassify_with_proc` 末尾与 `_enrich_teammates`），
    `derive_chains` 跑的时候状态还没定。
    """
    return s.handed_off and s.state == TAKEOVER and not (s.awaiting_user and s.live)


# ══ 编排数据的常量表═══════════════════════════════════════════════════
# 看板只读、宿主仓库的工具写的那些文件：路径、文件名与中文关键字都收在这一处（原先散在各节）。格式说明的SSOT是
# `docs/CONTRACT.md`「编排数据」一节，那里标明写入方是宿主仓库的哪个工具；写入方的代码一律不调，键名与关键字由对照测试
# 钉住（test_report_edge.py、test_verdict.py、test_work_item.py）。上游没有这些文件时，编排段与回报、归属都不显示。
# 编排数据根怎么找见下面的 `work_root()`（环境变量名读适配配置的 `workRootEnv`）。

# 文件名约定的 SSOT 是 AGENTS.md §交接给新会话 与 `.claude/commands/handoff.md`：
# 交接文件一律叫 `handoff-<topic>.md`。不守约定命名的认不出，这是有意的窄口 ——
# 认宽了，任何提到某个 md 文件的首条消息都会被连到写过它的会话上。
# 路径段只认 ASCII：`\w` 在 Python 里含汉字，「读/workspaces/…」会把「读」吃进路径。
HANDOFF_FILE_RE = re.compile(r"(?:[A-Za-z0-9_.~-]*/)*handoff-[A-Za-z0-9_.-]+\.md")
# 起会话给子会话的前缀（`tools/spawn-session.py` 的 `build_prompt`，接力与分支共用）：
# 「（自动交接，上一棒会话 <uuid>。…」或「（分支交接：这是从上一棒会话 <uuid> 分出来的…」
# 。改那句话要同步改这里。
HANDOFF_PARENT_RE = re.compile(
    r"上一棒会话\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")
# 分支开场白的开头。只认**开头**：讨论这个功能的会话会在提示词中间引用这串字。
HANDOFF_BRANCH_PREFIX = "（分支交接："
# 交接类型。格式的 SSOT 是 AGENTS.md §交接给新会话：交接文件第一行写
# 「交接类型：接力」或「交接类型：分支」。容加粗，别的写法（英文、错字、句中提到）都当没写，
# 按接力处理 —— 就是加这一行之前的行为。只看写入内容的第一个非空行：正文里引用这个约定的行不算。
HANDOFF_KIND_RE = re.compile(r"[ \t*_]*交接类型[ \t*_]*[:：][ \t*_]*(接力|分支)")
# spawn-session 的状态目录（`tools/spawn-session.py` 的 STATE_DIR）。**鸡排哥只读**：子会话状态记录
# `<sid>.json` 的 `parent` / `report`，已读记录 `reads/*.json` 的 `report` / `sha` / `read_at`。
# 只认这几个键，不调 spawn-session 的代码；sha 的算法（sha256 前 16 位）由 `test_report_edge.py` 对照。
HANDOFF_STATE_DIR = os.path.expanduser("~/.cache/claude-auto-handoff")
# 回报状态：前三种也是生命周期判定的闭集，判定没有后两种。
# 允许集的SSOT是 `tools/spawn-session.py` 的 REPORT_STATUSES（`commit-report` 校验），这里对齐，`test_report_edge.py` 钉住。
# 兜底回报写「未完成（兜底）」，不在这几个常量里，判法里落进未完成
REPORT_DONE = "完成"
REPORT_UNFINISHED = "未完成"
REPORT_DECIDE = "等拍板"
REPORT_WAITING = "等外部"
REPORT_DROPPED = "无事了结"
VERDICT_FAILED = "判定失败"   # 同一覆盖点判定失败3次（ledger 的 `final`），只出现在判定里、不出现在回报里
# 续跑记录的文件名（spawn-session `_continue` 的记录键 `<目标会话ID>.c<开始时刻整数秒>`）
# 公开：巡检摘要也按它读续跑记录的 `round`
CONTINUE_REC_RE = re.compile(r"^(.+)\.c(\d+)\.json$")
_REPORT_STATUS_RE = re.compile(r"\s*状态\s*[:：]\s*(.+?)\s*$")
# 会话停下两小时后，`tools/session-lifecycle.py sweep` 在会话外判它做完没有、该沉淀什么，结果追加进这份ledger。
# **鸡排哥只读**，格式SSOT在 session-lifecycle.py 文件头；这里只认三种行的这几个键：
#   result     {sid, upto, ok, final, verdict, reason, pending, mem_n, at}：ok 的取 verdict；不 ok 但 final（同一覆盖点
#              失败3次）记成「判定失败」；其余失败行跳过，不盖掉上一次成功的判定
#   dispatched {sid, to, at}：编排会话已为这个游离会话派出新会话；`at` 只给被接替的时刻兜底（0.24.0，`attach_superseded`），
#              不进判定的 `at`（那是判定时刻）
#   其余（start、push）不读。不调 session-lifecycle 的代码，键名由 test_verdict.py 对照。
LIFECYCLE_LEDGER = os.path.expanduser("~/.config/session-board/lifecycle.jsonl")
# sweep 每轮写的心跳（同样只读；写法见 session-lifecycle.py 的 `_heartbeat`）。巡检摘要据它把三种「不在判」分开写：
# 没有文件（或 sweep 从没写过 `sweep_at`）= 没配置，`sweep_at` 过了30分钟没更新 = 挂了，认证自检失败 = 配置错
LIFECYCLE_HEARTBEAT = os.path.expanduser("~/.cache/session-board/lifecycle.heartbeat")
# 0.16.0 前写的是 `工作项：` 与 `总台`，照读
WORK_LINE_RE = re.compile(r"[ \t*_]*(?:归属|工作项)[ \t*_]*[:：][ \t*_]*(?:(编排会话|总台)|[Pp]lan[ \t-]*(\d{3}[a-z]?))(?![0-9A-Za-z])")
WORK_ORCH = "编排会话"   # 0.16.0 前叫「总台」：认领记录、交接文件里的老值照读
WORK_CLAIMS = "claims.jsonl"
# 事务组：交接头部可选的 `事务组：<slug>` 行（插在 `归属：` 行之后），只在归属是编排会话时有效；
# 认领记录里的组是不带 `work` 键的一行 `{session, group, at}`（`group` 空串 = 清组），上面的归属解析读不到它。
# 组 = `<根>/handoffs/groups/<slug>.md`（frontmatter是组的元数据）。写入方是 `tools/spawn-session.py`（GROUP_RE），
# 正则字面量由 test_work_item.py 对照。
GROUP_LINE_RE = re.compile(r"[ \t*_]*事务组[ \t*_]*[:：][ \t*_]*([a-z0-9][a-z0-9-]*)(?![0-9A-Za-z_-])")
GROUP_SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]*")
WORK_GROUPS_DIR = "groups"
# 工单：宿主应用接单程序开的棒，交接头部在 `归属：` 行之后多一行 `工单：<issue的URL>`。写入方是
# 核心 `orch_ticket.py`（宿主应用网关的接单模块调它出正文、落盘）；看板现在不读它，字面量由
# test_orch_ticket.py 对照。
TICKET_LINE_RE = re.compile(r"[ \t*_]*工单[ \t*_]*[:：][ \t*_]*(https://\S+)")
_PLAN_PATH_RE = re.compile(r"plans/(\d{3}[a-z]?)_[^\s/`'\")\]]*?\.md")   # plan文件名常带中文
# 前面不许紧贴英文字母
_PLAN_WORD_RE = re.compile(r"(?<![A-Za-z])[Pp]lan[ \t-]?(\d{3}[a-z]?)(?![0-9A-Za-z])")
_PLAN_FILE_RE = re.compile(r"^(\d{3}[a-z]?)_.+\.md$")
# 分支型交接头部可写一行 `接替：<会话ID或前8位>[，…]`：这份交接接着做的，是哪几个停下的会话手上的事（它们的回报或判定
# 写着等拍板、没做完）。被接替、之后没再动过的会话自动了结（`closed_by_superseded`）。编排会话 `mark-dispatched` 在
# ledger里记的 dispatched 行同一个口径。格式SSOT是AGENTS.md §交接给新会话；不调 spawn-session 的代码，它也不解析这一行。
# 交接头部常被照抄（`归属：` 那边专门处理过），后来的交接抄了 `接替：`，你回头聊过的老会话会被再收一次：同一个被接替
# 会话只认最早点名它的那个，落 SUPERSEDED_PATH 先到先得（只会被更早的点名替换）。点名者掉出看板的时间窗之后，
# 帧里最早的就成了照抄的那份，所以不能按帧现算；看板与 `--orch-digest` 读同一份，结论一致。
SUPERSEDE_LINE_RE = re.compile(r"[ \t*_]*接替[ \t*_]*[:：](.*)")
# 没有工作数据目录时的本机根：成员没有工作数据目录时，交接、回报与认领记录落这里。SSOT是 tools/spawn-session.py 的
# DEFAULT_ROOT，这里是同一个字面量（auto-handoff.test.sh 对账）；是不是它一律按realpath比（Ona上是软链）。
DEFAULT_WORK_ROOT = "~/.config/session-board/workroot"
# spawn-session `read` 记的已读记录：`HANDOFF_STATE_DIR/reads/*.json`（`{report, sha, read_at}`）
REPORT_READS_DIR = "reads"
# VS Code里开着标签页的会话：鸡排哥扩展宿主写 `HANDOFF_STATE_DIR/open-tabs/<宿主>.json`，spawn-session 与看板读
# （格式SSOT在 `tools/spawn-session.py` 文件头）
OPEN_TABS_DIR = "open-tabs"
# 回报里「没做完与阻塞」那一节的标题（spawn-session `report_section` 规定的四节之一），巡检摘要摘它的第一句
REPORT_BLOCKER_HEAD = "## 没做完与阻塞"
# 编排会话写在 `<根>/handoffs/` 下的拍板清单与到点事项（格式见 session_board.py 的 `orch_asks_check` / `orch_timer_check`）
ORCH_ASKS_NAME = "orch-asks.json"
ORCH_TIMERS_NAME = "orch-timers.json"


# —— 回报边——
_report_facts_cache: dict = {}


def report_facts(path: str):
    """回报文件的 `(sha, 第二行状态, mtime)`；文件不在返回 `(None, "", 0.0)`。按 (mtime, size) 缓存。"""
    try:
        st = os.stat(path)
    except OSError:
        return None, "", 0.0
    key = (st.st_mtime_ns, st.st_size)
    hit = _report_facts_cache.get(path)
    if hit and hit[0] == key:
        return hit[1], hit[2], st.st_mtime
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        return None, "", 0.0
    lines = data.decode("utf-8", "ignore").splitlines()
    m = _REPORT_STATUS_RE.match(lines[1]) if len(lines) > 1 else None
    sha, status = hashlib.sha256(data).hexdigest()[:16], (m.group(1) if m else "")
    _report_facts_cache[path] = (key, sha, status)
    return sha, status, st.st_mtime


def report_facts_cache_reset() -> None:
    """清掉回报文件的 sha 缓存（测试夹具用，同 `scan_cache_reset`）。"""
    _report_facts_cache.clear()


def dispatch_failures(state_dir: str | None = None) -> dict:
    """本机最新执行记录中派单没成的 `{会话ID: (记录键, 记录)}`；只读，不替总线确认失败或授予重试权。

    续跑记录按原会话合并，先取最新一轮，再核failed与dispatch_blocked，旧失败不能盖过后来启动或完成的记录。
    """
    from pathlib import Path
    import orch_store
    latest = {}
    for key, rec in orch_store._states(Path(state_dir or HANDOFF_STATE_DIR)):
        if not rec.get("parent") or not rec.get("status"):
            continue
        sid = rec.get("session") if rec.get("kind") == "continue" else key
        if not isinstance(sid, str) or not sid:
            continue
        started = rec.get("started")
        started = started if isinstance(started, (int, float)) and not isinstance(started, bool) else 0
        if sid not in latest or (started, key) > latest[sid][:2]:
            latest[sid] = (started, key, rec)
    return {sid: (key, rec) for sid, (_, key, rec) in latest.items()
            if rec.get("status") == "failed" and rec.get("dispatch_blocked")}


def dispatch_failure_infos(infos: list, now: float, idle_min: int, window_min: int) -> list:
    """没有transcript、Codex行或外派占位的派单失败记录补成会话事实；不创建transcript。"""
    from session_source import info_from_facts
    have = {s.session_id for s in infos}
    out = []
    for sid, (key, rec) in dispatch_failures().items():
        if sid in have or key in have:
            continue
        last = rec.get("ended") or rec.get("started") or 0
        if not isinstance(last, (int, float)) or isinstance(last, bool):
            last = 0
        if window_min > 0 and now - last > window_min * 60:
            continue
        s = info_from_facts({"id": sid, "name": rec.get("title") or "", "last_active": last,
                             "last_role": "tool", "started": rec.get("started"),
                             "first_message": rec.get("opening") or "", "cwd": rec.get("cwd") or ""},
                            now, idle_min)
        s.source = "codex" if rec.get("engine") == "codex" else "cc"
        s.handoff_ref = rec.get("handoff") or rec.get("of_handoff") or s.handoff_ref
        s.handoff_parent_hint = s.handoff_parent_hint or rec["parent"]
        s.handoff_branch_prefix = s.handoff_branch_prefix or rec.get("kind") == "branch"
        out.append(s)
    return out


def attach_reports(infos: list, state_dir: str | None = None) -> None:
    """就地给本帧里由 spawn-session 派出、带回报义务的会话写 `report_*` 字段。

    只打开本帧里有的会话对应的那几份状态记录（先列一次目录取交集）：状态记录只增不减。
    先看会话自己的状态记录，它没带回报（你开的、手动接力的会话没有这份记录；有回报义务之前派出的老分支有记录、
    `report` 为空），就看编排会话续跑留下的 `<会话ID>.c<开始时刻>.json`，
    新的在前，取第一份带回报的。
    已读按**回报文件**认，不按子会话：一条线接力下去几棒共用一份回报，状态自然一致；同一份回报
    重派过时 `reads/` 里有几条，取 `read_at` 最晚的。每帧先复位：扫描缓存会复用 SessionInfo。"""
    d = state_dir or HANDOFF_STATE_DIR
    for s in infos:
        s.report_state = s.report_status = s.report_path = s.stop_cause = ""
        s.report_mtime = s.report_read_at = 0.0
    try:
        names = set(os.listdir(d))
    except OSError:
        return
    conts: dict = {}
    for n in names:
        m = CONTINUE_REC_RE.match(n)
        if m:
            conts.setdefault(m.group(1), []).append((int(m.group(2)), n))
    want = [(s, [n for n in [f"{s.session_id}.json"] if n in names]
             + [n for _, n in sorted(conts.get(s.session_id, ()), reverse=True)])
            for s in infos if f"{s.session_id}.json" in names or s.session_id in conts]
    if not want:
        return
    reads: dict = {}
    rd_dir = os.path.join(d, REPORT_READS_DIR)
    try:
        rd_names = [n for n in os.listdir(rd_dir) if n.endswith(".json")]
    except OSError:
        rd_names = []
    for n in rd_names:
        try:
            with open(os.path.join(rd_dir, n), encoding="utf-8") as fh:
                r = json.load(fh)
        except Exception:
            continue
        if not (isinstance(r, dict) and isinstance(r.get("report"), str) and r.get("sha")):
            continue
        k = os.path.realpath(r["report"])
        if k not in reads or (r.get("read_at") or 0) > (reads[k].get("read_at") or 0):
            reads[k] = r
    import orch_store   # 停机判据在编排核心，只在有状态记录时才用到
    epoch = orch_store.host_epoch()
    for s, files in want:
        rep = ""
        newest: dict = {}
        for n in files:
            try:
                with open(os.path.join(d, n), encoding="utf-8") as fh:
                    st = json.load(fh)
            except Exception:
                continue
            if isinstance(st, dict) and (st.get("started") or 0) >= (newest.get("started") or 0):
                newest = st
        # 停机：按 started 取最新一份记录判（<sid>.json 是最早那份，续跑记录在后），处理过的（cause_handled_at）不再算
        if newest and not newest.get("cause_handled_at") and orch_store.env_stopped(newest, epoch):
            nrep = newest.get("report")
            done = (isinstance(nrep, str) and orch_store.report_is_current(nrep, newest.get("started"))
                    and report_facts(nrep)[1] in (REPORT_DONE, REPORT_DECIDE, REPORT_WAITING, REPORT_DROPPED))
            if not done:   # 这一轮的回报已是终态：活交回来了，按回报显示
                s.stop_cause = orch_store.CAUSE_ENV_STOP
        for n in files:
            try:
                with open(os.path.join(d, n), encoding="utf-8") as fh:
                    st = json.load(fh)
            except Exception:
                continue
            r = st.get("report") if isinstance(st, dict) else None
            if isinstance(r, str) and r and st.get("parent"):
                rep = r
                break
        if not rep:
            continue
        s.report_path = rep
        sha, s.report_status, s.report_mtime = report_facts(rep)
        if sha is None:
            s.report_state = "none"
            continue
        rd = reads.get(os.path.realpath(rep))
        s.report_state = "unread" if not rd else "read" if rd["sha"] == sha else "changed"
        if rd and isinstance(rd.get("read_at"), (int, float)):
            s.report_read_at = float(rd["read_at"])


# —— 生命周期判定——
_verdicts_cache: dict = {}


def lifecycle_verdicts(path: str | None = None) -> dict:
    """ledger → `{sid: {verdict, reason, pending, upto, at, mem_n, dispatched, dispatched_at}}`，同一会话取最后一行。按 (mtime, size) 缓存。"""
    p = path or LIFECYCLE_LEDGER
    try:
        st = os.stat(p)
    except OSError:
        return {}
    key = (st.st_mtime_ns, st.st_size)
    hit = _verdicts_cache.get(p)
    if hit and hit[0] == key:
        return hit[1]
    out: dict = {}
    try:
        with open(p, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if not isinstance(r, dict) or not isinstance(r.get("sid"), str):
                    continue
                kind = r.get("kind")
                if kind == "dispatched" and isinstance(r.get("to"), str):
                    out.setdefault(r["sid"], {}).update(
                        dispatched=r["to"], dispatched_at=float(r["at"]) if isinstance(r.get("at"), (int, float)) else 0.0)
                    continue
                if kind != "result":
                    continue
                if r.get("ok"):
                    v = r.get("verdict")
                elif r.get("final"):
                    v = VERDICT_FAILED
                else:
                    continue
                num = lambda k: float(r[k]) if isinstance(r.get(k), (int, float)) else 0.0  # noqa: E731
                out.setdefault(r["sid"], {}).update(
                    verdict=v if isinstance(v, str) else "", reason=str(r.get("reason") or ""),
                    pending=str(r.get("pending") or ""), upto=num("upto"), at=num("at"),
                    mem_n=int(r["mem_n"]) if isinstance(r.get("mem_n"), int) else 0)
    except OSError:
        return {}
    _verdicts_cache[p] = (key, out)
    return out


def attach_verdicts(infos: list, path: str | None = None) -> None:
    """就地写 `verdict_*` 字段。每帧先复位（扫描缓存会复用 SessionInfo）。"""
    got = lifecycle_verdicts(path)
    for s in infos:
        v = got.get(s.session_id) or {}
        s.verdict, s.verdict_reason, s.verdict_pending = v.get("verdict", ""), v.get("reason", ""), v.get("pending", "")
        s.verdict_upto, s.verdict_at, s.verdict_mem_n = v.get("upto", 0.0), v.get("at", 0.0), v.get("mem_n", 0)
        s.verdict_dispatched = v.get("dispatched", "")
        s.verdict_governs = verdict_governs(s)


LIFECYCLE_STALE_SEC = 1800
LIFECYCLE_HEALTH = ("unconfigured", "dead", "misconfigured", "stopped", "budget", "ok")


def lifecycle_health(path: str | None = None, now: float | None = None) -> dict:
    """`{state, spent_today, judged_today, at, error}`，state 取 `LIFECYCLE_HEALTH` 之一，先命中先算。"""
    try:
        with open(path or LIFECYCLE_HEARTBEAT, encoding="utf-8") as fh:
            hb = json.load(fh)
    except Exception:
        hb = None
    # 只认 sweep 写的 `sweep_at`：手动 `judge` 也写心跳（`at`），不能把「有人手动判过」当成 sweep 在跑
    if not isinstance(hb, dict) or not isinstance(hb.get("sweep_at"), (int, float)):
        return {"state": "unconfigured", "spent_today": 0.0, "judged_today": 0, "at": 0, "error": ""}
    at = hb["sweep_at"]
    if at < (time.time() if now is None else now) - LIFECYCLE_STALE_SEC:
        state = "dead"
    elif hb.get("auth_ok") is False:
        state = "misconfigured"
    elif hb.get("stopped"):
        state = "stopped"
    elif hb.get("budget_exhausted"):
        state = "budget"
    else:
        state = "ok"
    err = (hb.get("auth_error") if state == "misconfigured" else hb.get("stopped") if state == "stopped"
           else hb.get("last_error") or hb.get("last_push_error") or hb.get("last_index_error"))
    num = hb.get("spent_today")
    return {"state": state, "spent_today": float(num) if isinstance(num, (int, float)) else 0.0,
            "judged_today": int(hb.get("judged_today") or 0) if isinstance(hb.get("judged_today"), int) else 0,
            "at": int(at), "error": str(err or "")[:300]}


def verdict_current(s) -> bool:
    """判定覆盖到了会话现在的最后一条消息吗（之后又说过话就不算，下次停下再判）。`mtime` 与 `upto` 同一口径，差1秒内算覆盖。"""
    return bool(getattr(s, "verdict", "")) and getattr(s, "verdict_upto", 0.0) >= s.mtime - 1


def human_spoke_after_report(s) -> bool:
    """最后一句人话晚于回报；SDK提示与跨会话通知不计入last_human_ts。"""
    return getattr(s, "last_human_ts", 0.0) > getattr(s, "report_mtime", 0.0)


def derive_handlers(infos: list, work: dict) -> None:
    """接手者只在此处判；缓存复用对象，每帧无条件覆盖，不沿接力或分支继承。"""
    orch = set(work.get("orch_chain") or [])
    for former in work.get("orch_former") or []:
        orch.update(former.get("chain") or [])
    for s in infos:
        agent = (s.native_observation_only or s.virtual_group == VG_HEADLESS or s.pipeline
                 or (bool(s.report_path) and not human_spoke_after_report(s)))
        s.handler = "agent" if agent and s.session_id not in orch else "human"


def verdict_governs(s) -> bool:
    """判定说了算吗：覆盖到最后一条消息，且**不压过回报**——没有回报，或写完回报之后又有人话（`last_human_ts`）。
    有回报、之后没人再跟它说话的，由回报说了算，判定只用来沉淀记忆。了结（`closed_by_verdict`）与巡检摘要定线的状态都按这一句。"""
    if not verdict_current(s):
        return False
    return not getattr(s, "report_path", "") or human_spoke_after_report(s)


# —— 归属——
# 会话归属哪个plan（`plan NNN`）或编排会话（根）。判法只在这里一处，读三样文件，都只读：
#   · 交接文件头部的 `归属：` 行（格式SSOT是AGENTS.md §交接给新会话）；
# · 工作数据目录 `handoffs/claims.jsonl`：人在看板上「设为编排会话」「归入plan…」，由宿主调
#     `tools/spawn-session.py claim` 追加，鸡排哥自己不写；
# · 工作数据目录 `plans/NNN_*.md` 的H1：plan的标题。
# 不调 spawn-session 的代码：`归属：` 行的正则与它的 WORK_RE、认领记录的读法与它的 load_claims，
# 都由 test_work_item.py 对账。
_work_file_cache: dict = {}
_last_work: dict = {"root": "", "items": [], "orch_chain": [], "orch_former": []}


def _work_cached(path: str, parse):
    """按 (mtime, size) 缓存的文件解析结果；读不了返回 None。"""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = (path, parse.__name__)
    hit = _work_file_cache.get(key)
    if hit and hit[0] == (st.st_mtime_ns, st.st_size):
        return hit[1]
    try:
        with open(path, encoding="utf-8", errors="ignore") as fh:
            val = parse(fh.read())
    except OSError:
        return None
    _work_file_cache[key] = ((st.st_mtime_ns, st.st_size), val)
    return val


# 跟会意图与tools/spawn-session.py的会议分支同口径；test_board_presence逐例对拍。
# 此处不采信“前台：是”：普通交互任务也会开前台，前台模式不等于实时会议。
_MEETING_COMMAND_RE = re.compile(r"(?<![A-Za-z0-9_./\\-])/meeting-live(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])")
_MEETING_FILENAME_RE = re.compile(r"(?:^|[-_])meeting-live(?:[._-]|$)", re.I)


def handoff_meeting_fact(text: str) -> bool:
    """交接头部、H1的实时会议标记，或正文中明确执行/meeting-live的指令。"""
    lines = text.splitlines()
    body_at = next((i for i, line in enumerate(lines) if line.startswith("#")), len(lines))
    title = next((line for line in lines[body_at:] if line.startswith("# ")), "")
    if any(word in "\n".join([*lines[:body_at], title]) for word in ("跟会", "会中陪同", "实时会议")):
        return True
    for line in lines[body_at:]:
        for hit in _MEETING_COMMAND_RE.finditer(line):
            before = line[:hit.start()].rstrip(" \t`*_\"'「『“（(:：")
            if not re.sub(r"^\s*(?:[-*>#]|\d+[.)、])\s*", "", before).strip():
                return True
            verb = re.search(r"(?:运行|执行|启动|调用|使用|用|跑)\s*(?:(?:命令|技能|现成的|已有的)\s*)?$"
                             r"|\b(?:run|invoke|execute|start|launch|use)(?:\s+the)?(?:\s+command)?\s*$", before, re.I)
            if verb and not re.search(r"(?:不要|不用|无需|不必|不需要|禁止|勿|别|不再|不)(?:再)?\s*$"
                                      r"|\b(?:do\s+not|don't|never|avoid)\s*$", before[:verb.start()], re.I):
                return True
    return False


def meeting_session(s) -> bool:
    """真实slash命令独立于首句；交接正文按stat缓存读取，旧路径移位沿用归属的回退。"""
    if getattr(s, "first_command", "").strip().lstrip("/") == "meeting-live":
        return True
    if re.match(r"^\s*/meeting-live(?:\s|$)", s.first_prompt or ""):
        return True  # 中立来源和旧扫描数据仍可带纯命令首句。
    ref = s.handoff_ref or ""
    if not ref:
        return False
    root = _last_work.get("root") or ""
    moved = os.path.join(root, "handoffs", os.path.basename(ref)) if root else ""
    for path in dict.fromkeys(p for p in (ref if os.path.isabs(ref) else moved or ref, moved) if p):
        fact = _work_cached(path, handoff_meeting_fact)
        if fact is not None:
            return fact
    return bool(_MEETING_FILENAME_RE.search(os.path.basename(ref)))


def handoff_work_facts(text: str) -> tuple:
    """交接文件正文 → `(声明, 推断)`。声明：头部（第一个 `#` 标题之前）的 `归属：` 行。
    没有这一行时才推断：正文里第一个 `plans/NNN_*.md` 路径；没有路径就取「plan NNN」提了两次以上的那个
    （顺带一提的不算）。都没有是 `("", "")`。"""
    for line in text.splitlines():
        if line.startswith("#"):
            break
        m = WORK_LINE_RE.match(line)
        if m:
            return (WORK_ORCH if m.group(1) else f"plan {m.group(2)}"), ""
    m = _PLAN_PATH_RE.search(text)
    if m:
        return "", f"plan {m.group(1)}"
    counts: dict = {}
    for num in _PLAN_WORD_RE.findall(text):
        counts[num.lower()] = counts.get(num.lower(), 0) + 1
    if counts:
        num, n = max(counts.items(), key=lambda kv: kv[1])   # 并列取先出现的（dict 保序，max 取第一个最大）
        if n >= 2:
            return "", f"plan {num}"
    return "", ""


# —— 接替——
_SID_TOKEN_RE = re.compile(r"(?<![0-9A-Fa-f-])[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){0,3}(?:-[0-9A-Fa-f]{12})?(?![0-9A-Fa-f])")
SUPERSEDED_PATH = os.path.expanduser("~/.config/session-board/superseded.json")


def handoff_supersedes(text: str) -> tuple:
    """交接文件正文 → `接替：` 点名的会话ID或前缀（小写，去重保序）。只认分支型交接：第一个非空行是 `交接类型：分支`
    （`HANDOFF_KIND_RE`，容许加粗）；接力是整份接过去，有 `handed_off` 管。只看头部（第一个 `#` 标题之前），
    遇空行不停：没有类型行时 `spawn` 往最前面补 `归属：`，会多出一个空行。"""
    lines = text.splitlines()
    m = HANDOFF_KIND_RE.match(next((ln for ln in lines if ln.strip()), ""))
    if not m or m.group(1) != "分支":
        return ()
    out = []
    for line in lines:
        if line.startswith("#"):
            break
        m = SUPERSEDE_LINE_RE.match(line)
        if m:
            out += [t.lower() for t in _SID_TOKEN_RE.findall(m.group(1))]
    return tuple(dict.fromkeys(out))


def attach_superseded(infos: list, save: bool = True) -> None:
    """就地写 `superseded_by` / `superseded_at`，每帧先复位（扫描缓存会复用 SessionInfo）。点名两路：本帧会话交接头部的
    `接替：`（前缀在本帧里唯一才算；接替者的 `first_user_ts` 为空这次不记，等它有了再记），ledger的 dispatched 行
    （接替者在本帧取它的 `first_user_ts`、为空不记，不在本帧取行的 `at`）。同一个被接替会话取最早的点名，与
    SUPERSEDED_PATH 里记过的比，更早才替换、有变化才写盘；`save` 为假（只读消费者）时只读不写。"""
    for s in infos:
        s.superseded_by, s.superseded_at = "", 0.0
    if not infos:
        return
    by = {s.session_id: s for s in infos}
    ids = sorted(by)

    def resolve(tok: str) -> str:
        if tok in by:
            return tok
        hits = [i for i in ids if i.startswith(tok)]
        return hits[0] if len(hits) == 1 else ""

    cand: dict = {}

    def offer(target: str, who: str, at) -> None:
        if target and who and target != who and isinstance(at, (int, float)) and at > 0:
            cur = cand.get(target)
            if cur is None or at < cur["at"]:
                cand[target] = {"by": who, "at": float(at)}

    root = _last_work.get("root") or ""
    for s in infos:
        ref = s.handoff_ref
        if not ref or s.first_user_ts is None:
            continue
        moved = os.path.join(root, "handoffs", os.path.basename(ref)) if root else ""
        toks = _work_cached(ref, handoff_supersedes) if os.path.isabs(ref) else None
        if toks is None and moved:
            toks = _work_cached(moved, handoff_supersedes)   # 同 `derive_work` 的「旧绝对路径挪进 handoffs/」
        for t in toks or ():
            offer(resolve(t), s.session_id, s.first_user_ts)
    for sid, v in lifecycle_verdicts().items():
        to = v.get("dispatched") or ""
        if to:
            n = by.get(to)
            offer(sid, to, (n.first_user_ts if n is not None else v.get("dispatched_at")))
    store = _load_json_dict(SUPERSEDED_PATH)
    dirty = False
    for t, c in cand.items():
        old = store.get(t)
        if not (isinstance(old, dict) and isinstance(old.get("at"), (int, float))) or c["at"] < old["at"]:
            store[t], dirty = c, True
    if dirty and save:
        _save_json_dict(SUPERSEDED_PATH, store)
    for s in infos:
        r = store.get(s.session_id)
        if isinstance(r, dict) and r.get("by") and isinstance(r.get("at"), (int, float)):
            s.superseded_by, s.superseded_at = str(r["by"]), float(r["at"])


def plan_h1(text: str) -> str:
    return next((ln[2:].strip() for ln in text.splitlines() if ln.startswith("# ")), "")




def _is_default_work_root(p: str) -> bool:
    return bool(p) and os.path.realpath(p) == os.path.realpath(os.path.expanduser(DEFAULT_WORK_ROOT))


def work_root(infos: list) -> str:
    """工作数据目录根：本帧里绝对路径、父目录叫 `handoffs`、且 `<根>/plans` 存在（本机根不要求）的 `handoff_ref`，取最近
    活动的那个会话的；推不出再读 `工作根环境变量`（同样要有 `plans/`）；再推不出落没有工作数据目录时的本机根（目录还没建也
    返回，认领时 spawn-session 会建）。不只读环境变量：VS Code 扩展起 Python 的环境不一定有它，Ona 与 外部账单插件 上
    交接文件路径都在。
    本机根有一道护栏：变量设了，或本帧有绝对路径落在别的 `…/handoffs/` 下的交接文件（工作数据目录在，只是推不出来），
    照旧返回 ""，看板据此报「没找到工作数据目录」，免得维护者的认领悄悄写进本机根。"""
    seen: set = set()
    elsewhere = False
    for s in sorted(infos, key=lambda x: x.mtime, reverse=True):
        ref = s.handoff_ref
        if not ref or not os.path.isabs(ref):
            continue
        d = os.path.dirname(ref)
        root = os.path.dirname(d)
        if os.path.basename(d) != "handoffs" or root in seen:
            continue
        seen.add(root)
        if _is_default_work_root(root) or os.path.isdir(os.path.join(root, "plans")):
            return root
        elsewhere = True
    import adapter      # 环境变量名由适配配置给（`workRootEnv`）：宿主仓库是 工作根环境变量，上游默认 CUTLET_BRO_WORK_ROOT
    if adapter.config_error():
        return ""       # 配置读不了就不知道该读哪个变量，同样别退到本机根（看板报配置错误）
    env = os.environ.get(adapter.work_root_env(), "")
    if env:
        return env if os.path.isdir(os.path.join(env, "plans")) else ""
    return "" if elsewhere else os.path.expanduser(DEFAULT_WORK_ROOT)


def _claim_time(at) -> "float | None":
    """认领记录的 `at`（spawn-session `append_claim` 写的 `%Y-%m-%dT%H:%M:%S%z`，`+0000` 不带冒号）→ epoch秒；
    缺或解析不了返回 None。"""
    try:
        return datetime.strptime(at, "%Y-%m-%dT%H:%M:%S%z").timestamp()
    except (TypeError, ValueError):
        return None


def _parse_work_claims(path: str) -> tuple:
    """认领记录 → `(编排会话的会话ID或"", {会话ID: 归属}, {前任编排会话的会话ID: 卸任时刻epoch秒})`，一次读完。

    按行序，同一会话以最新一条为准；编排会话同时只有一个：最新一条认领为编排会话的那个会话，且它自己最新一条仍是编排会话
    （后来改归plan就不再是编排会话）；早先被认领为编排会话、后来编排会话换了人的会话不再算认领。
    编排会话任期：`编排会话` 认领开始一任；下一条把别的会话认领为编排会话、或把现任编排会话认领进某个plan，
    这一任结束，卸任时刻取那一条的 `at`。后来又被设回编排会话的不算前任；`at` 缺或解析不了的那次换任不记前任。
    与 `tools/spawn-session.py` 的 `_parse_claims` 同一判法，test_work_item.py 对照。"""
    last: dict = {}
    former: dict = {}
    cur = ""
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return "", {}, {}
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict):
            continue
        sid, w = d.get("session"), str(d.get("work") or "").strip()
        m = re.fullmatch(r"(?:(编排会话|总台)|(?:[Pp]lan[ \t_-]*)?(\d{3}[a-z]?))", w)
        if not (isinstance(sid, str) and sid and m):
            continue
        work = WORK_ORCH if m.group(1) else f"plan {m.group(2)}"
        last[sid] = work
        ends = bool(cur) and (cur != sid if work == WORK_ORCH else cur == sid)
        if ends:
            t = _claim_time(d.get("at"))
            if t is not None:
                former[cur] = t
        if work == WORK_ORCH:
            cur = sid
            former.pop(sid, None)
        elif ends:
            cur = ""
    return cur, {s: w for s, w in last.items() if w != WORK_ORCH or s == cur}, former


def load_work_claims(path: str) -> tuple:
    """认领记录 → `(编排会话的会话ID或"", {会话ID: 归属})`，判法见 `_parse_work_claims`。"""
    return _parse_work_claims(path)[:2]


def load_work_former(path: str) -> dict:
    """认领记录里的前任编排会话 → `{会话ID: 卸任时刻epoch秒}`，判法见 `_parse_work_claims`。"""
    return _parse_work_claims(path)[2]


def plan_titles(root: str) -> dict:
    """`{编号: H1}`，取自 `<根>/plans/NNN_*.md`。同一编号有几份文件取文件名排序第一个。"""
    d = os.path.join(root, "plans")
    try:
        names = sorted(os.listdir(d))
    except OSError:
        return {}
    out: dict = {}
    for n in names:
        m = _PLAN_FILE_RE.match(n)
        if m and m.group(1) not in out:
            out[m.group(1)] = _work_cached(os.path.join(d, n), plan_h1) or ""
    return out


def orchestrator_chains(infos: list, orch: str, former: dict) -> dict:
    """编排会话各任的接力链：归属与派线显示计数共用；分叉处停，前任不跨卸任时刻。只读节点身份、边与开始时刻。"""
    by = {s.session_id: s for s in infos}
    relay_kids: dict = {}
    for s in infos:
        if s.chain_parent in by and not s.branch_of:
            relay_kids.setdefault(s.chain_parent, []).append(s.session_id)

    def start(s) -> float:
        return s.first_user_ts if s.first_user_ts is not None else (s.mtime or 0.0)

    def walk(head: str, stop: set, until: "float | None" = None) -> list:
        """从head沿接力往后（分叉处停）；碰到stop里的会话、或开始不早于until的就停（都不含）。"""
        out, cur = [], head
        while cur and cur not in out:
            if cur != head and (cur in stop or (until is not None and start(by[cur]) >= until)):
                break
            out.append(cur)
            ks = relay_kids.get(cur, ())
            cur = ks[0] if len(ks) == 1 else ""
        return out

    orch_chain = walk(orch, set()) if orch in by else []
    heads = set(orch_chain) | {f for f in former if f in by}
    orch_former = [{"chain": walk(f, heads, t), "until": t}
                   for f, t in sorted(former.items(), key=lambda kv: kv[1]) if f in by and f not in orch_chain]
    return {"orch_chain": orch_chain, "orch_former": orch_former}


def derive_work(infos: list, root: "str | None" = None) -> dict:
    """就地写每个会话的 `work_item`、`also_on`，返回本帧的归属摘要 `{root, items, orch_chain}`。
    纯派生，每帧算（不进扫描缓存）；排在 `derive_chains` 之后，靠它的 `chain_parent` / `branch_of`。

    归属按顺序判，先命中先算：
      1. 编排会话链：认领为编排会话的会话沿接力往后走（分叉处停），整条链归编排会话；链上谁声明了或被认领进某个plan，
         记成兼做 `also_on`，不改归属；
      2. 认领：claims.jsonl，同一会话取最新一条；
      3. 声明：起始交接文件里的 `归属：` 行；缺这一行时才推断（第一个plan路径，或提了两次以上的plan编号）；
      4. 继承：接力从上一棒，分支从派它的会话（派它的在编排会话链上就归编排会话）；没有交接的链头沿接力往后找
         第一棒命中2或3的，从它继承，中途某一棒接力出去不止一个下家就停；
      5. 都不命中：空串，看板照原来的分组显示。

    编排会话任期：前任编排会话在任那一段也按第1条归编排会话
    （`orch_former`：从前任沿接力往后，只取开始早于卸任时刻、排在现任链头与别的任期链头之前的会话），
    其中被认领进plan的按认领走。从前任那一段上的会话起、开始时刻不早于卸任时刻的会话（卸任后的接力与新派的线）
    不再继承编排会话，改继承上一棒兼做的plan，交接文件里照抄的 `归属：编排会话` 也不算（同 spawn-session `inherited_work`）。
    只有一次编排会话认领时与没有任期时相同。

    摘要里每个归属：`id`（`plan NNN` / `编排会话`）、`title`（plan的H1；编排会话为空，前端按语言显示）、
    `members`（按开场时刻）、`current`（当前这一棒）、`under_orch`（块摆在编排会话里面）、`takeovers`（接手边；
    编排会话的是各任之间的：前任在任最后一棒 → 下一任链头，同一条链上换任时那本来就是接力，不加）。
    `orch_former` 每段 `{"chain": [...], "until": 卸任时刻epoch秒}`，从早到晚。

    plan项另有两个可选字段，由 `derive_groups` 写入：`group`（按线投票得出的事务组slug，
    没有或并列为空串）、`group_votes`（`{slug: 线数}`，只含写了事务组的线）。"""
    global _last_work
    for s in infos:
        s.work_item = s.also_on = ""
    if root is None:
        root = work_root(infos)
    if not root:
        _last_work = {"root": "", "items": [], "orch_chain": [], "orch_former": []}
        return _last_work
    by = {s.session_id: s for s in infos}
    relay_kids: dict = {}
    for s in infos:
        if s.chain_parent in by and not s.branch_of:
            relay_kids.setdefault(s.chain_parent, []).append(s.session_id)
    orch, claims, former = _parse_work_claims(os.path.join(root, "handoffs", WORK_CLAIMS))
    hdir = os.path.join(root, "handoffs")

    def start(s) -> float:
        return s.first_user_ts if s.first_user_ts is not None else (s.mtime or 0.0)

    def own(s) -> str:        # 第2、3条：认领，否则声明（缺声明时推断）
        if s.session_id in claims:
            return claims[s.session_id]
        ref = s.handoff_ref
        if not ref:
            return tmp_plan(s)
        moved = os.path.join(hdir, os.path.basename(ref))
        facts = _work_cached(ref if os.path.isabs(ref) else moved, handoff_work_facts)
        if facts is None and os.path.isabs(ref):
            # 10-23 把工作数据目录交接文件从根目录挪进 handoffs/，之前的会话记的还是旧绝对路径（约四分之三）
            facts = _work_cached(moved, handoff_work_facts)
        return (facts[0] or facts[1]) if facts else ""

    chains = orchestrator_chains(infos, orch, former)
    orch_chain, orch_former = chains["orch_chain"], chains["orch_former"]
    memo: dict = {sid: WORK_ORCH for sid in orch_chain}
    cut_at: dict = {}         # 前任那一段上的会话 → 卸任时刻
    for seg in orch_former:
        for sid in seg["chain"]:
            cut_at[sid] = seg["until"]
            memo[sid] = claims.get(sid, WORK_ORCH)      # 换任后被认领进plan的按认领走
    for sid in orch_chain + list(cut_at):
        w = own(by[sid])
        by[sid].also_on = w if memo[sid] == WORK_ORCH and w and w != WORK_ORCH else ""

    def work_of(sid: str, seen: set) -> str:
        if sid in memo:
            return memo[sid]
        if sid in seen:        # 环保护（时间戳缺失时 derive_chains 可能推出环）
            return ""
        seen.add(sid)
        s = by[sid]
        w = own(s)
        p = s.chain_parent if s.chain_parent in by else ""
        cut = p in cut_at and start(s) >= cut_at[p]       # 前任卸任后从它那一段上起的
        if cut and w == WORK_ORCH:
            w = ""
        if not w:
            if p:
                w = work_of(p, seen)            # 接力从上一棒，分支从派它的会话
                if cut and w == WORK_ORCH:
                    w = by[p].also_on           # 卸任后起的只继承它兼做的plan
            elif not s.handoff_ref:             # 没有交接的链头：沿接力往后找
                nxt = sid
                while not w:
                    ks = relay_kids.get(nxt, ())
                    if len(ks) != 1:
                        break
                    nxt = ks[0]
                    w = own(by[nxt])
        memo[sid] = w
        return w

    groups: dict = {}
    for s in infos:
        s.work_item = work_of(s.session_id, set())
        if s.work_item:
            groups.setdefault(s.work_item, []).append(s)
    titles = plan_titles(root) if any(w != WORK_ORCH for w in groups) else {}
    items = [_work_item(w, ms, by, relay_kids, orch_chain, titles) for w, ms in groups.items()]
    items.sort(key=lambda it: (it["id"] != WORK_ORCH, -it["active"]))
    # 编排会话的接手边只画各任之间的：前任在任最后一棒 → 下一任链头
    tenures = [seg["chain"] for seg in orch_former if seg["chain"]] + ([orch_chain] if orch_chain else [])
    for it in items:
        if it["id"] == WORK_ORCH:
            it["takeovers"] = [[a[-1], b[0]] for a, b in zip(tenures, tenures[1:])
                               if b[0] not in relay_kids.get(a[-1], ())]
    _last_work = {"root": root, "items": items, "orch_chain": orch_chain, "orch_former": orch_former}
    return _last_work


def handoff_group_fact(text: str) -> str:
    """交接文件正文 → 头部（第一个 `#` 标题之前）`事务组：` 行的slug；没有是空串。不推断。"""
    for line in text.splitlines():
        if line.startswith("#"):
            break
        m = GROUP_LINE_RE.match(line)
        if m:
            return m.group(1)
    return ""


def parse_group_claims_text(text: str) -> dict:
    """认领记录全文 → `{会话ID: slug或""}`：只看带 `group` 键的行，同一会话取最新一条（空串 = `组 -` 清过）。
    与 `tools/spawn-session.py` 的 `parse_claim_groups` 同一判法，test_work_item.py 对照。"""
    out: dict = {}
    for line in text.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or "group" not in d:
            continue
        sid, g = d.get("session"), d.get("group")
        if isinstance(sid, str) and sid and isinstance(g, str) and (g == "" or GROUP_SLUG_RE.fullmatch(g)):
            out[sid] = g
    return out


def derive_groups(infos: list, root: "str | None" = None) -> None:
    """就地写每个会话的 `orch_group`。排在 `derive_work` 之后，只读它写的 `work_item` 与 `derive_chains` 的边，
    不改归属的判法。只有归编排会话、又不在编排会话链（现任与前任在任那一段）上的会话才有组；判定顺序：
      1. 认领记录里最新一条带 `group` 键的（空串 = 清过，到此为止、不再往下判）；
      2. 起始交接文件头部的 `事务组：` 行；
      3. 继承：接力从上一棒，分支从派它的会话（`chain_parent`）；上一棒不归编排会话或在编排会话链上就停。
    组名指不指向存在的组文件这里不管，由巡检摘要标配置错。

    另给 `_last_work["items"]` 里的plan项写 `group` 与 `group_votes`：plan自己没有组，按它的线投票，
    每条线一票、线头取上面的 `own()`、不继承，得票最多的组为plan的组，并列第一或没有票得空串。"""
    for s in infos:
        s.orch_group = ""
    if root is None:
        root = _last_work.get("root") or ""
    if not root:
        return
    claims = _work_cached(os.path.join(root, "handoffs", WORK_CLAIMS), parse_group_claims_text) or {}
    on_chain = set(_last_work.get("orch_chain") or [])
    on_chain |= {sid for seg in _last_work.get("orch_former") or [] for sid in seg.get("chain") or []}
    hdir = os.path.join(root, "handoffs")
    by = {s.session_id: s for s in infos}
    memo: dict = {}

    def own(s):
        if s.session_id in claims:
            return claims[s.session_id]          # 空串也是答案：清过组
        ref = s.handoff_ref
        if not ref:
            return None
        g = _work_cached(ref if os.path.isabs(ref) else os.path.join(hdir, os.path.basename(ref)), handoff_group_fact)
        return g or None

    def group_of(sid: str, seen: set) -> str:
        if sid in memo:
            return memo[sid]
        s = by[sid]
        if s.work_item != WORK_ORCH or sid in on_chain or sid in seen:
            return ""
        seen.add(sid)
        g = own(s)
        if g is None:
            p = s.chain_parent if s.chain_parent in by else ""
            g = group_of(p, seen) if p else ""
        memo[sid] = g
        return g

    for s in infos:
        s.orch_group = group_of(s.session_id, set())

    # plan归组：plan本身没有组，按它的线投票。每条线一票（不是每个会话：长接力链不压过几条短线），
    # 线头取 `own()`，不继承，空值不算票；得票最多的组为这个plan的组，并列第一或一票没有得空（扩展挂到总台直管）。
    # 只写 `items[]` 的 `group` 与 `group_votes`：不动 `orch_group`、摘要的 `lines[].group` 与 `counts`。
    relay_kids: dict = {}
    for s in infos:
        if s.chain_parent in by and not s.branch_of:
            relay_kids.setdefault(s.chain_parent, []).append(s.session_id)
    for it in _last_work.get("items") or []:
        if not str(it.get("id", "")).startswith("plan "):
            continue
        members = [by[m] for m in it.get("members") or [] if m in by]
        votes: dict = {}
        for ln in _work_lines(members, by, relay_kids):
            g = own(ln[0])
            if g:
                votes[g] = votes.get(g, 0) + 1
        top = max(votes.values()) if votes else 0
        leaders = [g for g, n in votes.items() if n == top]
        it["group"] = leaders[0] if len(leaders) == 1 else ""
        it["group_votes"] = votes


def _work_lines(members: list, by: dict, relay_kids: dict) -> list:
    """一个归属里的会话按接力连成的线（分叉处另起一段），每条线是会话列表、线头在前。
    `_work_item` 与 `derive_groups` 的plan归组共用这一处判法，不各写一份。"""
    def start(s) -> float:
        return s.first_user_ts if s.first_user_ts is not None else (s.mtime or 0.0)

    members = [s for s in members if not s.native_observation_only]
    mine = {s.session_id for s in members}
    kids_in = {p: [k for k in ks if k in mine] for p, ks in relay_kids.items() if p in mine}
    lines = []
    for s in sorted(members, key=start):
        p = s.chain_parent
        if not s.branch_of and p in mine and len(kids_in.get(p, ())) == 1:
            continue                      # 接在同一归属里上一棒后面，不是线头
        line, cur = [s], s.session_id
        while len(kids_in.get(cur, ())) == 1:
            cur = kids_in[cur][0]
            line.append(by[cur])
        lines.append(line)
    return lines


def _work_item(w: str, members: list, by: dict, relay_kids: dict, orch_chain: list, titles: dict) -> dict:
    """一个plan（或编排会话）的摘要。线 = 其中的会话按接力连成的段（分叉处另起一段）；主线 = 线头不是被派出来的线。"""
    def start(s) -> float:
        return s.first_user_ts if s.first_user_ts is not None else (s.mtime or 0.0)

    lines = _work_lines(members, by, relay_kids)
    act = {id(ln): max(x.mtime for x in ln) for ln in lines}
    mains = [ln for ln in lines if not ln[0].branch_of]
    if w == WORK_ORCH and orch_chain:
        current = orch_chain[-1]
    elif not lines:
        current = ""  # Observations alone do not select a current business session.
    elif mains:
        current = max(mains, key=lambda ln: act[id(ln)])[-1].session_id
    else:                                 # 会话全是被派出来的：取派出者所在链的当前那一棒
        line = max(lines, key=lambda ln: act[id(ln)])
        cur = line[0].branch_of
        seen: set = set()
        while cur in by and cur not in seen:
            seen.add(cur)
            ks = relay_kids.get(cur, ())
            if len(ks) != 1:
                break
            cur = ks[0]
        current = cur if cur in by else line[-1].session_id
    # 主线一条接一条：后一条开始时前一条已经停了（没再干活），画接手边
    takeovers = []
    mains.sort(key=lambda ln: start(ln[0]))
    for i, ln in enumerate(mains):
        t0 = start(ln[0])
        prev = [m for m in mains[:i] if m[-1].mtime <= t0 + LIVE_MTIME_SEC]
        if prev:
            takeovers.append([max(prev, key=lambda m: m[-1].mtime)[-1].session_id, ln[0].session_id])
    under = w != WORK_ORCH and any(
        (by.get(ln[0].branch_of or ln[0].chain_parent) is not None
         and by[ln[0].branch_of or ln[0].chain_parent].work_item == WORK_ORCH) for ln in lines)
    num = w[5:] if w.startswith("plan ") else ""
    return {"id": w, "title": titles.get(num, ""), "members": [s.session_id for s in sorted(members, key=start)],
            "current": current, "under_orch": under, "takeovers": takeovers,
            "active": max(act.values()) if act else 0.0}


# 编排派线队列（0.57.0）：`orch-timers.json` 里 id 以它开头、还没办（`done` 为 0）的一次性定时器，文本点到的会话算「排队续跑」
SPAWN_QUEUE_PREFIX = "spawn-queue"


def queued_tokens(text: str) -> tuple:
    """派线队列定时器里点到的 (会话ID前缀, 定时器id)。格式见 session_board.py 的 `orch_timer_check`。"""
    try:
        d = json.loads(text)
    except ValueError:
        return ()
    out = []
    for t in (d.get("timers") or []) if isinstance(d, dict) else []:
        if not (isinstance(t, dict) and str(t.get("id", "")).startswith(SPAWN_QUEUE_PREFIX)) or t.get("done"):
            continue
        blob = " ".join([str(t.get("title") or ""), str(t.get("prompt") or "")]
                        + [str(x) for x in (t.get("sids") or []) if isinstance(x, str)])
        out += [(k.lower(), t["id"]) for k in _SID_TOKEN_RE.findall(blob)]
    return tuple(out)


def attach_queued(infos: list, root: "str | None" = None) -> None:
    """就地写 `queued_by`，每帧先复位。前缀在本帧里唯一才算（同 `attach_superseded` 的 `接替：`）。`root` 缺省取本帧归属的根。"""
    for s in infos:
        s.queued_by = ""
    root = (_last_work.get("root") or "") if root is None else root
    toks = _work_cached(os.path.join(root, "handoffs", ORCH_TIMERS_NAME), queued_tokens) if root else None
    if not toks or not infos:
        return
    ids = sorted(s.session_id for s in infos)
    by = {s.session_id: s for s in infos}
    for tok, tid in toks:
        hits = [i for i in ids if i.startswith(tok)]
        if len(hits) == 1 and not by[hits[0]].queued_by:
            by[hits[0]].queued_by = tid


def apply_pickup(sessions) -> None:
    """断线三态（0.57.0）：INTERRUPTED 里已被接替（`superseded_unmoved`）的、在派线队列里等续跑（`queued_by`）的
    覆盖成 TAKEOVER，`real_state` 存原来的 INTERRUPTED，`pickup` 记是哪一种；剩下的才是没人接的断线（broken）。
    在 `apply_marks` 之后、`apply_buckets` 之前调：手点 ✓ 的不动；已接替的随后由 `closed_by_superseded` 收进已了结，
    排队的留在待你那一档等编排会话续跑。覆盖层同 teammate 上卷，计数、提醒、巡检摘要都不再把它们算断线。"""
    for s in sessions:
        s.pickup = ""
        if s.state != INTERRUPTED or getattr(s, "manual_done", False):
            continue
        kind = "superseded" if superseded_unmoved(s) else "queued" if getattr(s, "queued_by", "") else ""
        if kind:
            s.real_state, s.state, s.pickup = INTERRUPTED, TAKEOVER, kind


# /tmp 下的实验会话从 cwd 或首条提示词认 plan 号（0.57.0），认出来就归那个 plan，认不出的进「实验与临时」
TMP_PLAN_RE = re.compile(r"plan[\s_-]?(\d{3,4})(?!\d)", re.I)


def tmp_plan(s) -> str:
    """cwd 在 /tmp 下、没有交接也没认领的会话：cwd 或首条提示词里写了 `plan NNN` 就归它；别处的会话不猜。"""
    if not (s.cwd or "").startswith("/tmp/"):
        return ""
    m = TMP_PLAN_RE.search(s.cwd) or TMP_PLAN_RE.search((s.first_prompt or "")[:300])
    return f"plan {m.group(1)}" if m else ""


CODEX_REVIEW_CWD_RE = re.compile(r"^/tmp/codex-line-([0-9a-f]{8})-rv/?$")


def assign_scratch(infos: list) -> None:
    """「实验与临时」虚拟组（0.57.0）：cwd 在 /tmp 下、没手动归组、没归属（plan、事务组）、不在接力链上的会话。
    嵌套无头实验、临时探针落在这里，默认折叠；无头组优先（它的判据更窄）。认出归属的照常跟着归属走。"""
    for s in infos:
        if s.virtual_group or s.group_id or s.work_item or s.chain_id:
            continue
        if (s.cwd or "").startswith("/tmp/"):
            s.virtual_group = VG_SCRATCH


def work_summary() -> dict:
    """最近一次 `derive_work` 的摘要（`--json-full` 的 `work` 块取它，不再算一遍）。"""
    return _last_work

def closed_by_report(s) -> bool:
    """回报交了、派出者读过、活也做完了的子会话自动了结。

    五个条件都要：
      · 派出者读的是现在这一版回报（sha 对得上）；
      · 回报第二行写的是「完成」：兜底回报、「等拍板」「没做完」的读过了活也还没完，收进已了结就是
        把没收尾的活藏起来；没写状态行的老回报永远不自动了结，是安全的方向；
      · 写完回报之后没人再跟它说话（`last_human_ts`，跨会话消息与任务通知不算人话）：派出者读之前
        你先在面板里跟它接着聊了，回报说的就不是现在的它；
      · 读之后它没再干活（同 `handed_off` 的「下一棒开场后没再干活」）。基准取回报与已读里晚的那个：
        派出者是被唤醒才去读的，唤醒在提交之后，子会话写完回报后提交、唤醒那几步都算在里面；
      · 停在等你，与 `closed_by_handoff` 同一句。
    剩一种会误收：写完回报后没人理它、它自己又干了活，派出者又很晚才读。少见，README 写着。"""
    if not (getattr(s, "report_state", "") == "read" and getattr(s, "report_status", "") == REPORT_DONE):
        return False
    wrote = getattr(s, "report_mtime", 0.0)
    return (getattr(s, "last_human_ts", 0.0) <= wrote
            and s.mtime <= max(wrote, getattr(s, "report_read_at", 0.0)) + LIVE_MTIME_SEC
            and s.state == TAKEOVER and not (s.awaiting_user and s.live))


def closed_by_verdict(s) -> bool:
    """会话外的判定说做完了。四个条件都要：
      · 最新判定是「完成」，且覆盖到现在的最后一条消息（`verdict_current`）；
      · **判定不压过回报**：有回报、写完回报之后没人再跟它说话的，由回报说了算（`closed_by_report`），判定只用来沉淀记忆。
        不然回报「等拍板」被判成完成时，整条线会落成已了结、从「等你拍板」里消失。回报之后你又跟它聊过（9ddc6f40），
        回报说的就不是现在的它了，归判定；
      · 停在等你，与 `closed_by_handoff` 同一句。
    判定的口径（问答答完、你说了不做、已被别处接手都算完成）在 session-lifecycle.py 的提示里。"""
    if getattr(s, "verdict", "") != REPORT_DONE or not verdict_governs(s):
        return False
    return s.state == TAKEOVER and not (s.awaiting_user and s.live)


def auto_closed(s) -> bool:
    """机器替你记的「已了结」，六种：交接完；回报交了、读过、做完了；会话外的判定说做完了；被接替了；Codex评审跑完了；
    流水线会话的进程退出了。分桶只调这一个。"""
    return (closed_by_handoff(s) or closed_by_report(s) or closed_by_verdict(s) or closed_by_superseded(s)
            or closed_by_codex_review(s) or closed_by_pipeline(s))


def closed_by_pipeline(s) -> bool:
    """流水线会话（`is_pipeline`）的进程退出了（0.63.0）：结论由起它的程序读走，退出就是做完。停下时是接管还是
    已中断都收：被掐掉的那一次由流水线自己重试或报错，这里留着也没人来接。进程还在（`live`）的照常显示。"""
    return (bool(getattr(s, "pipeline", False)) and not getattr(s, "live", False)
            and getattr(s, "state", "") in (TAKEOVER, INTERRUPTED))


def closed_by_codex_review(s) -> bool:
    """Codex线的评审会话跑完了（0.57.0）：cwd 是 `/tmp/codex-line-<线ID>-rv`、已挂到线下（`branch_of`）、停在接管、进程不在。
    评审是运行器起的一次性 `claude -p`，结论由运行器读走，停下就是做完；挂到线下之后不收，plan块里会多出一串「未结」。"""
    return (bool(CODEX_REVIEW_CWD_RE.match(getattr(s, "cwd", "") or "")) and bool(getattr(s, "branch_of", ""))
            and getattr(s, "state", "") == TAKEOVER and not getattr(s, "live", False))


def superseded_unmoved(s) -> bool:
    """被接替之后它自己没再动过（`closed_by_superseded` 的前两条）。巡检摘要排除游离会话也用这一句：提问框开着、
    进程活着的进不了已了结，照样不算游离；之后又跟它聊了就不成立，回到正常判法。"""
    by = s.get("superseded_by") if isinstance(s, dict) else getattr(s, "superseded_by", "")
    at = (s.get("superseded_at") if isinstance(s, dict) else getattr(s, "superseded_at", 0.0)) or 0.0
    mt = (s.get("mtime") if isinstance(s, dict) else getattr(s, "mtime", 0.0)) or 0.0
    return bool(by) and mt <= at + LIVE_MTIME_SEC


def closed_by_superseded(s) -> bool:
    """被接替了：分支型交接写了 `接替：` 它、或编排会话为它派过新会话（ledger的dispatched行），
    之后它自己没再动过（同 `closed_by_report` 的「读之后没再干活」），停在等你（同 `closed_by_handoff`）。
    之后又跟它聊了就回到没了结；同一个会话第二次被接着做，`接替：` 不再生效（只认最早的点名），要直接 ✓。"""
    return superseded_unmoved(s) and s.state == TAKEOVER and not (s.awaiting_user and s.live)


def sort_tier(s) -> int:
    """`--sort state` 的档位。「提问框开着」（TAKEOVER + `awaiting_user`）与「等授权」同档。

    提问框不是一个状态，是 TAKEOVER 里**真有个框开着等你答**的那个子集；不给它单开状态是
    有意的（新增状态要连带动 CONTRACT、cc-display 固件的状态表、语音播报口径和四份状态表
    副本）。它以前只在接管档里排第一，于是排在所有绿色「运行」之后；0.9.0 起它与等授权
    同色同义（官方扩展的 waiting，优先级高于 running），就该同档。档内按最近活动排，
    不再让提问框插在等授权前面。终端看板（`--sort state`）用它；VS Code 扩展 0.11.8 起固定
    `--sort mtime`，段内顺序不再按状态档排，原来那份 TS 副本 `sortMerged` 已删。
    """
    if s.state == TAKEOVER and s.awaiting_user:
        return _STATE_ORDER[AWAIT_PERM]
    return _STATE_ORDER.get(s.state, 9)


def sort_sessions(infos: list, sort: str) -> None:
    """就地排序。**独立成函数是因为它必须能在状态定稿之后再跑一次。**

    2026-08-30 修的 bug：`iter_sessions` 在这里排完就返回，而调用方随后还要跑
    `_enrich_proc`（回填 pid → 精确化出真正的 DONE / cold）和 `_enrich_teammates`
    （有活跃队友的 TAKEOVER 上卷成 RUN）—— **状态是在排序之后才改准的**，于是
    `--sort state` 排的是一份过时的状态。症状：正在跑的会话被排到 51 条里的最后两位，
    比 DONE 还靠后；而 `--sort mtime` 反而把它们排在最前（它们正在被写，mtime 最新）。
    默认恰好是 state，所以默认视图是最差的那个。

    别的排序键（mtime）不受影响，但一并走这里，免得下次有人只补一处。
    """
    sort_values(infos, sort, sort_tier=sort_tier)
