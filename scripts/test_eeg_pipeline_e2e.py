"""端到端锁 `_enrich_proc`：它此前的变异杀掉率是 **0 / 14**。

## 为什么单给它写一个文件

E0 的变异体检（10 个 EEG 函数、204 个变异体）里，**只有它是 0%**：

    删 `_reclassify_with_proc(sessions)`   ← 删掉一整个流水线步骤，345 条断言全绿
    删 `pm = proc_map(...)`                ← 取数整个不做，全绿
    删 `s.pid` / `s.rss_mb` / `s.cpu_pct`  ← 三行回填，全绿
    `"pid"` / `"rss_mb"` / `"cpu_pct"` 键名加尾巴  ← 键名写错，全绿

它是主流水线三个锚点之一，而入口清单闸只管得住「某条路径**漏调**了它」，
**管不住「它自己什么都没做」**。

⚠️ **本文件不是黄金主控。** 黄金主控（3 fixture × 5 组 CLI、掩码后逐字节比）是
**搬运期的比对工具**，它需要"改动前"那一侧，天然进不了 CI。本文件是它的常驻替身：
把那 14 种改法各钉一条，**合并之后这个函数仍然有人守**。

## 怎么造出「有活进程」这个前提（不起真进程）

`proc_map()` 先认 CLI 会话注册表，再认 `ps` 里同时含 `native-binary/claude` 和 `--resume`
的行 —— 造真 claude 进程会**全机可见**，污染同机其他人的看板。改用确定性桩。
（注册表那条路不打桩的端到端在 `test_cli_registry.py`：起一个 `sleep`、把记录写进临时
`CLAUDE_CONFIG_DIR`，别人的看板读不到那个目录。）

⚠️ **时机是关键**：`session_board.py:46` 是 `from system_metrics import proc_map`，
名字在 import 那一刻就复制进消费者了。所以桩必须赶在 `session_board` 被 import
**之前**打到 `system_metrics` 上 —— `sitecustomize.py` 由解释器的 site 机制导入，正好。

（同一条 import 绑定规则在本仓已经用出三面：提速那次是**打晚了**、
本处是**赶早**、`_selftest_has_teammates_done` 那次是**打错了模块**。）

## fail-loud

- **桩没装上 ⇒ 当场红**（`sitecustomize` 抛异常时 Python 只在 stderr 打一行然后
  **照常继续跑**，所以没有凭据文件的话，桩失效是纯静默的）。
- **fixture 产出为空 ⇒ 当场红**（空 HOME 下 `--json` 是 `[]`，比什么都不比）。
"""
import json
import os
import pathlib
import subprocess
import sys
import time
import uuid

import pytest

BOARD = pathlib.Path(__file__).with_name("session_board.py")

STUB_PID, STUB_RSS, STUB_CPU = 424242, 517.5, 12.5
FRESH_SID = str(uuid.UUID(int=11))      # 1 分钟前，末条是 user
OLD_SID = str(uuid.UUID(int=22))        # 10 天前，已答 —— 超过 冷标记阈值（默认 7 天）
OLD_AGE_MIN = 10 * 24 * 60
# proc_map 的条目恒带这十个键（0.9.0 起多了 CLI 会话注册表的三个 cli_*，0.10.0 又多了
# 「开在哪」的 in_host 与 cli_holder，0.11.23 多了后台命令 bg_shells）。桩也得给齐：
# `_enrich_proc` 一律下标直取，少一个就是 KeyError —— 那正是想要的行为（见下面几条键名用例）。
_NO_CLI = {"cli_status": "", "cli_waiting_for": "", "cli_status_ts": 0.0,
           "in_host": None, "cli_holder": "", "bg_shells": []}
STUB = {"pid": STUB_PID, "rss_mb": STUB_RSS, "cpu_pct": STUB_CPU, "etime": "01:00:00", **_NO_CLI}
_SITECUSTOMIZE = '''
import os, sys, json
sys.path.insert(0, os.environ["EEG_SCRIPTS"])
import system_metrics as sm
_F = json.loads(os.environ["EEG_FAKE_PROCMAP"])
sm.proc_map = lambda cpu_sample_sec=0.0: {k: dict(v) for k, v in _F.items()}
with open(os.environ["EEG_STUB_MARK"], "w") as fh:
    fh.write("ok")
'''


def _write_session(projdir: pathlib.Path, sid: str, age_min: float, last_role: str):
    projdir.mkdir(parents=True, exist_ok=True)
    t0 = time.time() - age_min * 60 - 300
    lines = []
    for i, role in enumerate(("user", last_role)):
        lines.append(json.dumps({
            "type": role, "sessionId": sid,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t0 + i * 30)),
            "cwd": "/w/repo", "gitBranch": "main", "version": "2.0.14",
            "message": {"role": "user" if role == "user" else "assistant",
                        "content": [{"type": "text", "text": "x"}]},
        }, ensure_ascii=False))
    p = projdir / f"{sid}.jsonl"
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    mt = time.time() - age_min * 60
    os.utime(p, (mt, mt))


@pytest.fixture()
def board(tmp_path):
    """返回 `run(fake_procmap) -> [会话字典]`：真跑 `--json` 子进程，带确定性 proc_map 桩。

    ⚠️ 必须走**子进程** —— 数据根 `PROJECTS_DIR` 是 import 时就固化的常量，
    改 `HOME` 对已 import 的模块无效（`test_work_index.py` 的 docstring 也写着这条）。
    """
    home = tmp_path / "home"
    proj = home / ".claude" / "projects" / "-w-repo"
    (home / ".config" / "session-board").mkdir(parents=True)
    fresh, old = FRESH_SID, OLD_SID
    _write_session(proj, fresh, 1, "user")                  # 新鲜 + 末条是 user
    _write_session(proj, old, OLD_AGE_MIN, "assistant")     # 10 天前 + 已答（够冷）
    shim = tmp_path / "shim"
    shim.mkdir()
    (shim / "sitecustomize.py").write_text(_SITECUSTOMIZE, encoding="utf-8")
    mark = tmp_path / "stub.mark"

    def run(fake, expect_crash: bool = False):
        mark.unlink(missing_ok=True)
        # `CLAUDE_CONFIG_DIR` 必须跟着 HOME 一起钉死，别只改 HOME：`**os.environ`
        # 会把开发机真实的那一份继承进子进程，而 session_state 认它【优先于】HOME
        # （跟 Claude Code 同口径）—— 于是子进程绕过 tmp_path 去读真树，fixture 写的
        # 两个会话一个都找不到，断言以 KeyError 炸在"取不到 sid"上，看起来像管线坏了。
        # 设了这个变量的容器（本仓库的 Ona 环境就是）100% 命中，没设的机器完全无感。
        env = {**os.environ, "HOME": str(home), "LANG": "en_US.UTF-8",
               "CLAUDE_CONFIG_DIR": str(home / ".claude"),
               "PYTHONDONTWRITEBYTECODE": "1",
               "PYTHONPATH": os.pathsep.join(
                   [str(shim), __import__("site").getusersitepackages()]),
               "EEG_SCRIPTS": str(BOARD.parent), "EEG_STUB_MARK": str(mark),
               "EEG_FAKE_PROCMAP": json.dumps(fake)}
        r = subprocess.run([sys.executable, str(BOARD), "--json", "--window", "0"],
                           cwd=BOARD.parent, env=env, capture_output=True,
                           text=True, timeout=180)
        assert mark.exists(), (
            "**桩没装上** —— sitecustomize 没留下凭据。桩失效是静默的："
            "`sitecustomize` 抛异常时 Python 只在 stderr 打一行然后照常跑，"
            "结果就是 pid 全 0、跟没打桩一模一样，而断言可能照样过。")
        if expect_crash:
            assert r.returncode != 0, (
                "本该崩却退了 0 —— 见 `test_wrong_key_name_crashes_it_does_not_silently_default`")
            return r, fresh, old
        assert r.returncode == 0, f"--json 退出码 {r.returncode}：{r.stderr[-400:]}"
        out = json.loads(r.stdout)
        assert out, "fixture 产出为空 —— 什么都没比，先修 fixture"
        return {s["session_id"]: s for s in out}, fresh, old

    return run


def test_pid_rss_cpu_are_filled_from_procmap(board):
    """三行回填各钉一条 —— 删任意一行都必须红（原来三行全删都全绿）。"""
    got, fresh, old = board({OLD_SID: STUB})
    s = got[old]
    assert s["pid"] == STUB_PID, "pid 没被回填"
    assert s["rss_mb"] == STUB_RSS, "rss_mb 没被回填"
    assert s["cpu_pct"] == STUB_CPU, "cpu_pct 没被回填"


def test_procmap_keys_are_exactly_these(board):
    """键名写错（`"pid"` → `"pidX"`）原来全绿。这条锁死它读的就是这几个键。

    桩里**只给这几个键**（进程三项 + CLI 注册表三项 + 「开在哪」两项 + 后台命令），回填成功即证明
    读的就是它们。cli_* 与 in_host / cli_holder / bg_shells 给的是**非默认值**：给默认值的话，「读错了键所以
    落成默认」与「读对了」长得一样，这条就证明不了任何事。
    「键名不同会怎样」由下面几条单独钉 —— 答案是崩，不是落空。
    """
    got, fresh, old = board({OLD_SID: {"pid": 7, "rss_mb": 1.5, "cpu_pct": 2.5,
                                       "etime": "0:01", "cli_status": "idle",
                                       "cli_waiting_for": "", "cli_status_ts": 1.0,
                                       "in_host": True, "cli_holder": "vscode",
                                       "bg_shells": [30]}})
    assert (got[old]["pid"], got[old]["rss_mb"], got[old]["cpu_pct"]) == (7, 1.5, 2.5)
    assert (got[old]["cli_status"], got[old]["cli_status_ts"]) == ("idle", 1.0), (
        "CLI 注册表的字段没被回填 —— 所有改判都会静默失效")
    assert (got[old]["in_host"], got[old]["cli_holder"]) == (True, "vscode"), (
        "「开在哪」没被回填 —— 扩展会把本窗口的会话全画成空心环")
    assert got[old]["bg_cmds"] == 1, (
        "后台命令没被回填 —— 说完话、后台还在跑的会话会一直显示成「接管」")


def test_wrong_key_name_crashes_it_does_not_silently_default(board):
    """⭐ 键名对不上时 **`--json` 整个崩**，不是「回填落空」。

    ⚠️ 这条是独立复核逼出来的，而且逼出来的**不只是「散文写了没实现」**：
    上一版 docstring 写的是「再给一份键名不同的，回填必须落空」——
    **它描述的行为根本不存在**。实测是 `KeyError: 'pid'` → 子进程退出码 1。
    照着那句话去补测试的人，会去追一个不存在的行为。

    为什么值得单独钉：`m["pid"]` 是直接下标。哪天有人"好心"把它改成
    `m.get("pid", 0)`，崩就没了，**取而代之的是 pid 静默变 0** ——
    界面上就是「进程没了」，而 E0 量过，这一类改动此前 345 条断言一条都不响。
    所以这里断言的是**它必须崩**：崩是可见的，静默归零不是。

    （为什么 E0 那次「键名写错」是全绿：那次没有任何匹配项，`m` 是 `None`、
    `if m:` 整段没执行。这 5 条测试正是靠**喂进一个匹配得上的会话**才把它逼出来的。）
    """
    r, fresh, old = board({OLD_SID: {"pidX": 7, "rss_mb": 1.5, "cpu_pct": 2.5}},
                          expect_crash=True)
    assert "KeyError" in r.stderr and "pid" in r.stderr, (
        f"崩了，但不是因为键名对不上 —— 实际 stderr：{r.stderr[-300:]}")


def test_wrong_cli_key_name_crashes_too(board):
    """同上一条，换成 CLI 注册表那三个键（0.9.0）。

    `cli_status` 要是被"好心"改成 `.get("cli_status", "")`，写错键名的后果是**所有会话都
    不被注册表覆盖**：改判全部静默失效，看板退回 0.8 的行为 —— 正是这次要修的那个假绿。
    """
    bad = {**STUB, "cli_statusX": "waiting"}
    del bad["cli_status"]
    r, fresh, old = board({OLD_SID: bad}, expect_crash=True)
    assert "KeyError" in r.stderr and "cli_status" in r.stderr, (
        f"崩了，但不是因为 cli_status 键名对不上 —— 实际 stderr：{r.stderr[-300:]}")


def test_wrong_host_key_name_crashes_too(board):
    """同上，换成 0.10.0 的 `in_host`：改成 `.get("in_host")` 的话写错键名就静默得 None，
    扩展把本窗口的会话全画成空心环、未读一个都不标。"""
    bad = {**STUB, "in_hostX": True}
    del bad["in_host"]
    r, fresh, old = board({OLD_SID: bad}, expect_crash=True)
    assert "KeyError" in r.stderr and "in_host" in r.stderr, (
        f"崩了，但不是因为 in_host 键名对不上 —— 实际 stderr：{r.stderr[-300:]}")


def test_no_match_leaves_defaults(board):
    """匹配不上的会话保持默认 —— `pm.get()` 那半边。

    ⚠️ **这条自带配对，不许拆成单条。** 独立复核实测：只断言"匹配不上时是默认值"
    的话，**桩整个死掉它照样绿**（桩死了真 `proc_map` 也匹配不上，默认值当然还在）。
    凭据文件 `EEG_STUB_MARK` 也救不了 —— 那一发注入里凭据是写了的，
    死的是"桩换上去的那个函数"本身。

    真正保护它的原本是**同文件另外 4 条正向断言** —— 一条没写下来的跨测试依赖：
    它哪天被单独拆走、或那 4 条被改，它就变成一条永远绿的空壳。
    ⇒ 改成在同一条测试里跑两次（匹配得上 / 匹配不上），断言**两者必须不同**。
    """
    hit, _, old_hit = board({OLD_SID: STUB})
    miss, _, old_miss = board({"不存在的-sid": {"pid": 9, "rss_mb": 1.0, "cpu_pct": 1.0,
                                               "etime": "0:01", **_NO_CLI}})
    assert miss[old_miss]["pid"] == 0, "匹配不上却有 pid"
    assert hit[old_hit]["pid"] == STUB_PID, (
        "**桩没起作用** —— 匹配得上的那次也没拿到 pid。"
        "没有这半边，本条测试在桩整个死掉时会假绿。")


def test_live_is_pid_or_freshness(board):
    """`live` 的两条分支在同一次运行里都被覆盖：

    · 老会话（10 天前）**因为 pid** 变成 live ⇒ 隔离出 `bool(s.pid)` 那支
    · 新鲜会话没有 pid，**靠 looks_live()** 也是 live ⇒ 另一支
    ⚠️ 桩打在**老**会话上是有意的：打在新鲜那条上它本来就 live，那支等于没被证明。
    """
    got, fresh, old = board({OLD_SID: STUB})
    assert got[old]["live"] is True, "老会话有 pid 却不是 live —— bool(s.pid) 那支坏了"
    assert got[fresh]["live"] is True, "新鲜会话不是 live —— looks_live() 那支坏了"
    got2, fresh2, old2 = board({})
    assert got2[old2]["live"] is False, "没 pid 的老会话不该是 live"


def test_reclassify_runs_after_backfill(board):
    """⭐ 删掉 `_reclassify_with_proc(sessions)` 整行原来全绿 —— 这条锁死它跑过。

    判据不是"它被调用了"，是**它的效果出现在输出里**：没有 pid 的老会话必须被
    重新分类成冷/结束态；有 pid 的则不是。两者在同一次运行里对照，
    所以「重分类整个没跑」和「重分类跑了但判错」都逮得到。
    """
    dead, _, old_dead = board({})
    alive, _, old_alive = board({OLD_SID: STUB})
    # 【0.65.0】原先这里还断言「没进程的老会话 cold 为真、有进程的为假」，「冷」标记整个删除，
    # 这两条随之移除；「重分类整个没跑」改由下面的差异集合逮（pid 相关字段不同就说明它跑了）。
    # ⚠️ 我第一版这里写的是「state 必须不同」—— **那是个没验证过的假设，实测不成立**
    # （两边都是 TAKEOVER）。改成实测出来的、而且更强的一条：**差异集合恰好是这五个**。
    # 它同时钉两头：少一个 ⇒ 该动的没动；多一个 ⇒ pid 影响到了不该影响的地方。
    diff = {k for k in set(dead[old_dead]) | set(alive[old_alive])
            if dead[old_dead].get(k) != alive[old_alive].get(k)}
    assert diff == {"live", "pid", "rss_mb", "cpu_pct"}, (
        f"有无进程造成的字段差异变了：{sorted(diff)}。"
        f"少了 = 该动的没动；多了 = pid 影响到了不该影响的字段")
