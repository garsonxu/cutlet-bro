#!/usr/bin/env python3
"""`--sessions` 按复合键精确取数的回归。对应契约 P0 §2.4 与 §5 的 C 组。

## 这组测试真正要守的是什么

不是"能取到会话"——那太容易过了。要守的是**它与 `--json` 的三点差异**,
每一点都是有意为之,而每一点都可以被一个"看起来更简洁"的实现悄悄抹掉:

| 差异 | 抹掉它的写法 | 后果 |
|---|---|---|
| 不走 window/top | 复用 `iter_sessions()` | 久未活动的会话**凭空消失且不报错** |
| 不按 sid 去重 | 同上 | graft 的两份被挑掉一份,调用方点名的那份可能正是被挑掉的 |
| 不按最终状态重排 | 走 `finalize_snapshot()` | 调用方点单的顺序被打乱 |

⚠️【2026-09-23 改，】第 3 行原先写的是「不丢忽略名单 / 点名要的会话被静默省略」。
那在当时是真的，也是绕开 `finalize_snapshot()` 的头号理由；但「关 tab 忽略名单」整套
已随 (`9739d5175`, v0.7.26)删除,**这句话变成了现在时的假话**,而且与
`README.md` 里「整套已删除,别加回来」那句直接打架。
⇒ 这次漏掉它的原因值得记:补救时 `git grep` 的是**符号名** `_drop_ignored`,
而这句话用的是**概念名**「忽略名单」——**符号名扫不到概念名**。

所以每条断言旁边都尽量放了**对照**:证明"换个偷懒实现会红"。

## ⭐ 退化写法清单

**要改 `_manage_sessions` 或 `sessions_by_key` 的人，先看这张表。** 它记的不是
「红了几条」（那个数随测试集和注入形态两头变，钉了必然过期），是**哪种写法会被哪条逮到**：

| 退化写法（都很自然，不是刻意使坏） | 逮到它的测试 |
|---|---|
| `sessions_by_key` 整个换成「走 `iter_sessions` 再过滤」 | 一大片，含底层 C/D/F 各组 |
| CLI 层同样换，用 `iter_sessions()` 默认参数 | `test_CLI_点名20条不许被top截断` |
| CLI 层换，但 `top` 给 >20 的固定值 | `..._graft的两份点名都要给` / `..._四种reason一个都不许糊成notfound` |
| 结尾顺手 `sort_sessions(found, "state")` | `test_CLI_返回顺序必须等于点单顺序` |
| 开头顺手 `keys = list(set(keys))` 去重 | 同上 —— ⚠️ **逮到的是它顺带打乱了顺序**，不是去重本身（`PYTHONHASHSEED` 还会让这发的顺序每次跑都不同）；保序的 `dict.fromkeys()` 今天**全绿**，第 ② 点「不去重」在 CLI 层仍无直接闸（第十三轮复核判 🟠，按只修 P0 的口径未补） |
| 先 `iter_sessions` 扫、`missing` 再补一次 | 同上（恰好错在 graft 那一对） |
| `finalize_snapshot(found, "state")` **副作用式**调用（不接返回值） | `..._点名要的会话不许被finalize吞掉` |
| `sessions_by_key(keys)` 丢掉 `idle_min` | `test_CLI_idle参数必须透传下去` |
| `_is_trashed` 的缓存 key 换成常量（跨目录串味） | `test_F4c_跨目录批量取数不许串味` |
| `_enrich_teammates(found, 30)` 硬编码，丢掉 `idle_min` | `test_CLI_idle参数必须透传下去` —— ⚠️ 只守 `_manage_sessions` 里那一处；这个形状**全文件有 2 处**，`snap()` 里那处由 `test_main_idle的每个消费点都必须收到args_idle` 守 |
| 每条 `cost_usd` 写成**整批总额**（`est["per"][k]` → `est["total"]`） | `..._每条会话的cost_usd是它自己的不是总额` |
| 整块费用逻辑摘掉（`cost_usd` 恒 0、不吐 `total`/`cost_meta`） | 同上 + `test_CLI_输出形状` |
| `scan_session(path, idle_min)` 丢掉实参（两个默认值都是 30） | `test_idle_min要真的影响state不是只被传下去` |
| 费用回填改成 `zip(found, est["per"].values())`（金额张冠李戴） | `..._每条会话的cost_usd是它自己的不是总额` |
| `_within_projects` 的 `realpath` → `abspath`（穿符号链接出沙箱） | `test_F1d_projects下的符号链接不许把人带出沙箱` |
| `main()` 里 `_manage_sessions(spec, 30)` 硬编码，丢掉 `args.idle` | `test_main_idle必须从命令行走到取数层` |
| `main()` **任意一行**取值型分发写成 `if args.X:`（空串 / `0` 掉进看板渲染） | `..._取值型flag传空值不许掉进看板渲染分支`（行为）+ `..._取值型分发一律用is_not_None`（AST） |
| `_classify` 的 `assistant+thinking` / `assistant+tool_use` 改成恒 `RUN` | `test_idle_min要真的影响state_三条分支都要覆盖` |
| `_enrich_proc(found)` 丢掉 `cpu_sample_sec`，或改传 `0.0` | `test_CLI_进程与队友字段也要回填` |
| `startswith(base + os.sep)` → `startswith(base)`（兄弟目录蹭前缀） | `test_F1e_兄弟目录不许靠前缀蹭进来` |
| ~~设事项归属的入口函数 的 `args.work_id is None` → `if not args.work_id:`（解除归属功能整个消失）~~ | 【0.65.0】事项归属 work index 整套删除，设事项归属的入口函数 与 `--work-id` 都没了，这行与对应的行为闸 「解除归属必须真的解除得掉」那条用例 一并移除；AST 结构闸仍在 |
| `_manage_explain` 里 `explain_session(...)` 丢掉 `idle_min` | `test_main_explain的idle也要一路走到底` |
| `main()` 的 `--explain` 分发硬编码 `30`，丢掉 `args.idle` | 同上 |
| `snap()` 的 `iter_sessions(...)` 丢掉 `idle_min` kwarg（⚠️ 同文件另两处 `iter_sessions(` 本来就不传，「跟隔壁统一」的靶子就在旁边） | `test_main_看板默认路径的idle也要一路走到底`（行为）+ `..._idle的每个消费点都必须收到args_idle`（结构） |
| `snap()` 的 `iter_sessions(idle_min=30)` 硬编码 | 同上 |
| `snap()` 的 `_enrich_teammates(sessions, 30)` 硬编码 | **只有结构闸逮得到** —— 行为闸射程不到（它影响的是 teammate 上卷，不是本夹具的 state） |
| `eeg_enrich` 里 `_count_running_teammates(sub_dir, 30)` 硬编码（**跨文件的下一跳**） | `test_idle_min在全仓每一次转发都不许被换成常量` |
| `eeg_enrich` 里 `_classify(rec, activity, 30)` 硬编码（**再下一跳**，且有注释可照抄） | 同上 |
| `snap()` 末行 `finalize_snapshot(sessions, "mtime")` 硬编码（**`--sort state` 静默失效**） | `test_main_sort_state必须真的按状态排`（行为）+ `..._每个消费点都不许收到常量[sort]`（结构） |
| `snap()` 的 `iter_sessions(sort="mtime")` 硬编码 | **只有结构闸逮得到** —— 那只是粗判态下的预排，finalize 还会按真状态重排一次 |

**这张表里后 27 行是第六~十五轮独立复核逼出来的 —— 它们当时全都整棵树全绿。**
⚠️ 表尾那三行（`idle` 与费用两行）尤其值得看一眼：它们和 `sessions_by_key` 那一半
**住在同一个函数体里**，而那一半在第六、七轮已经因为「守卫全长在底层、CLI 层是 0」
被修过一次。**同一个教训在同一个函数里犯了两次** —— 补完一处别以为整条路都覆盖了，
挨着的下一段很可能是同一个形状。

⚠️⚠️【第十一轮，2026-09-23】**上面那句「补完一处别以为整条路都覆盖了」自己又应验了
一次，而且是在同一个 flag 上。** 第七、八轮给 `--idle` 补的两条闸都是**打桩观察出参**
（下游收到了什么数），于是守住的是链条中间一跳；实测那条链**上下两端都还是 0**：

```
  main() --idle=N ─①─> _manage_sessions ─②─> sessions_by_key ─③─> scan_session
        │ ↑第十一轮补 ↑第七/八轮补的两条 ↑第十一轮补
        ├──────────④─> _manage_explain ─⑤─> explain_session
        │ ↑第十三轮才补 —— 上一版图里根本没画这条分支
        └──────────⑥─> snap(): iter_sessions(idle_min=…)
                   ⑦─> _enrich_teammates(sessions, …)
                       ↑第十四轮才补 —— 而这是「什么子命令都不给」时走的**默认**路径，
                         --json / --json-full / 表格 / --watch 四种输出全共用它
```

⚠️⚠️⚠️⚠️⚠️【第十四轮，2026-09-24】**别再往这张图上添线了 —— 图本身就是那条线。**

同一个形状被逮到**三次**，每次都是「把闸补在我正看着的那一处」：

| 轮次 | 补了哪一处 | 当时以为收口了 | 实际线外还有 |
|---|---|---|---|
| 十一 | `--sessions`（①） | 退化清单写「`main()` 里硬编码 30」 | ④⑤⑥⑦ |
| 十三 | `--explain`（④⑤） | 图上补了第二条分支 | ⑥⑦ |
| 十四 | `snap()`（⑥⑦） | —— | 用**实扫**回答，不再靠图 |

第十三轮**自己刚兑出**第四条规矩（「画作用域之前，先用实扫回答这个形状全文件有几处」），
却只把它用在了 AST 哨兵上，**没用在这条链上**。

⇒ 所以第十四轮不再补图，改成一条**从函数签名算出来**的结构闸
（`test_main_idle的每个消费点都必须收到args_idle`）：`main()` 里每一处调用
「签名含 `idle_min`」的函数都必须收到 `args.idle`。实扫今天命中 4 处、零误报，
**将来新增第五个消费者而忘了传，它自动会红** —— 不需要谁记得回来更新这张图。

**能算出来的就别手写。** 手写的清单（和手画的图）迟早会落后于代码，
而且它落后的时候**长得跟收口了一模一样**。

⚠️⚠️⚠️⚠️⚠️⚠️【第十五轮，2026-09-24】**第四次。而这次栽在「全文件」那三个字上。**

第十三轮兑出的规矩是「先实扫这个形状**全文件**有几处」。第十四轮照做了 ——
**但把「全文件」读成了「`session_board.py` 这一个文件」**。链条根本没在那儿结束：

```
  _enrich_teammates(sessions, idle_min) ← session_board.py 到此为止
    └─> _count_running_teammates(sub_dir, idle_min) ← eeg_enrich.py，没人守
          └─> _classify(rec, activity, idle_min) ← 也没人守
```

两跳各注入一发，各自 580 全绿。第二发还有注释可照抄（`eeg_enrich.py` 里写着
「收工之后的整整 `idle_min`（**默认 30 分钟**）里它们一律算 RUN」）。

⇒ 第六条规矩：**作用域按「这个值流经哪些函数」画，不按「哪个文件 / 哪个函数」画。**
现在那条跨文件闸（`test_idle_min在全仓每一次转发都不许被换成常量`）是这么算的：
凡是形参里有 `idle_min` 的函数，其体内每一处调用签名也含 `idle_min` 的函数，
都必须把值原样递下去。实扫全仓 9 个函数 / 9 处转发，零误报。

⚠️ 同轮还逮到这条闸**自己的两个毛病**（详见它自己的 docstring）：
① 上一版对「把 `args.idle` 提成局部变量」这种**正确重构假红** —— 而
**误报比漏报更能杀死一道闸**（本仓有先例），何况它是唯一逮得到
`_enrich_teammates` 硬编码的那条；② 上一版 docstring 自称「新增第五个消费者
会自动红」，**实测证伪**（`getattr` 解析不到的被调方静默跳过）。
⇒ 判据放宽成「不许是常量字面量」，自述改准，并把数量闸升级成**身份闸**。

⇒ 通则：**「观察参数递出去了」不等于「它递到底了」。**
一个 flag 要过几只手，就得有几条闸 —— 或者一条真正端到端、拿最终 `state` 说话的。

⚠️⚠️⚠️【第十二轮，2026-09-23】**上面这段自己又不够用了 —— 这次不是链条长度，
是「一条闸停在哪条线上」。** 本轮 3 条 P0 全部是**上一轮那几条修复的射程边界**：

| 上一轮补了什么 | 边界在哪 | 线外原样敞着 |
|---|---|---|
| `main()` 的 `--sessions` 分发（第十一轮） | 只补了**五行里的一行** | 另外四行各注入一发全绿 |
| 端到端 idle 测试（第十一轮） | 只造了 `user+tool_result` **一种夹具** | `_classify` 另两条看 mtime 的分支恒 RUN 全绿 |
| 桩改「记调用」式（第八轮） | 只记了「**有没有调**」 | 桩签名自带默认值 ⇒「带了什么参数」全盲 |

⇒ 三条规矩，都是从这一轮直接兑出来的：

1. **补一条闸之前，先数清楚这个形状在代码里有几处。** 补一处、却把形状写进上面
   那张退化清单（原话是「`main()` 分发写成 `if args.sessions:`」），
   **读起来像收口了 —— 这比不补更坏**，它会让下一个人跳过这一片。
2. **看 X 的分支有几条，夹具就得有几种。** `_mk_shape` 的前身 `_mk_tool_result`
   在 docstring 里已经写明「`_classify` 里看 `idle_min` 的分支只有三条」，
   却只造了一条的夹具 —— **自己写下的清单就是自己的待办**。
3. **桩的签名一律不给默认值。** 少传一个参数要 TypeError，不能被默默吃掉。

⚠️ 还有一条配套：**「行为闸 + 结构闸」要成对。** 参数化的行为闸被人顺手删掉一行，
**测试会变少但不会变红**（下限闸只看总数，加一条减一条就抵消）⇒ 凡是「同一形状
有 N 处」的闸，都要再配一条把 N 钉死的结构闸（本文件里是
`test_main_取值型分发一律用is_not_None` 那条 AST 实扫）。

⚠️⚠️⚠️⚠️【第十三轮，2026-09-24】**连「结构闸」自己也有一条线，而线外就有一处。**
上一轮那条 AST 哨兵把扫描面画在 `main()` 这个 FunctionDef 上，数出 5 处并全部钉死。
实扫全文件才发现这个形状有 **6 处** —— 第 6 处 设事项归属的入口函数 里的
`if args.work_id is None:` 是**全文件唯一一个出现在 `main()` 之外的 `args.X` 引用**，
正好落在线外，退成真值判断 576 全绿、**解除归属这个功能整个消失**。

⇒ 补第四条规矩：**画作用域之前，先用实扫回答「这个形状在全文件里有几处」，
而不是「在我正在看的这个函数里有几处」。**「我只扫 `main()`」听上去是个保守选择，
实际上它把 1/6 的目标划到了视野外。（现在那条哨兵扫整份 `session_board.py`，
实测零误报：命中恰好 6 处。）

⚠️ 同轮还发现那条哨兵的判据方向也钉窄了：设事项归属的入口函数 写的是
`if args.work_id is None: 报错`（**反方向**）而那是对的 ⇒ 真正的不变量不是
「必须 `is not None`」，是「**必须与 `None` 做身份比较**」，两个方向都算。
表因此改名 `_MUST_BE_IS_NOT_NONE` → `_MUST_COMPARE_TO_NONE`。

⚠️ 但**对照的射程要说准**。2026-09-23 实测：把 CLI 层 `_manage_sessions` 换成
「只走 `iter_sessions` 再过滤」但 `top` 给 9999、`window_min` 给 0 —— **整棵树 555 全绿**,
而它交出去的答案 4/4 全错(graft 两份少一份 / 旧那份查无此人 / 归档的说成不存在 /
越界键的 `bad_key` 糊成 `not_found`)。上面三点差异的守卫原先**全长在底层函数上**,
CLI 层只有 `test_CLI_点名20条不许被top截断` 一条,而它只挡得住 `top` 的默认值 15。
现已补 `test_CLI_graft的两份点名都要给` 与 `test_CLI_四种reason一个都不许糊成notfound`,
那一发 B4 从「555 全绿」变成「红 2 条」。
"""
from __future__ import annotations

import json
import os
from collections.abc import Mapping
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session_state as st  # noqa: E402


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    """把**所有会落盘的路径**整个指到 tmp。

    ⚠️ `autouse=True`,与已删除的 `test_work_index.py` 同一个理由:非 autouse 的隔离 fixture
    只要有一条测试忘了声明就会写进开发机的真实配置,**而且不报错**。

    【0.65.0】`work_index.py` 整个删除，下面那段「CLI 层 → 事项归属回填函数
    → 事项索引的读取函数」的复核记录成了历史：work index 与 ⏸ 各一个路径常量（⏸的路径常量 等）
    两个路径常量随功能一起删掉，`_WRITABLE_PATHS` 里对应两行也已移除。教训不变——
    隔离表由哨兵从源码实扫，不靠人记。

    ## ⚠️⚠️ 上一版只 patch 了 projects 那三个常量,漏了 `~/.config` 那批 —— 复发了

    独立对抗复核实测:CLI 层的测试会走到 `_manage_sessions` → 事项归属回填函数 →
    事项索引的读取函数,而它读的是**真实的** `~/.config/session-board/work-index.json`。
    那份文件若恰好是坏 JSON,跑一次 `pytest` 就把开发机上的它**静默改名成 `.bad`**。
    (当时那台机器上该文件不存在,纯属运气。)这与 P1 那轮逮到的是同一类问题,
    **隔了一个 P 就复发了** —— 说明「记得多 patch 几个」不是解法。

    ## ⇒ 判据改成机械的:凡是模块级、带 `~` 展开的路径常量,一个不落地重定向

    下面那张表由 `test_隔离覆盖了所有落盘路径` 那条哨兵盯着 ——
    它**从源码 AST 实扫**,漏一个就红,不用靠人记得。
    """
    proj = tmp_path / "projects"
    proj.mkdir()
    cfg = tmp_path / "config"
    cfg.mkdir()
    # ⚠️ `_CLAUDE_HOME` 是 (`CLAUDE_CONFIG_DIR`)新加的**读取根**,不写盘,
    #    所以不进 `_WRITABLE_PATHS` 那张表(那张表是给「会被写坏的文件」用的)。
    #    **今天它没有真实泄漏**:唯一的消费者就是下一行的 `PROJECTS_DIR`,而那个已经
    #    被重定向了。这里仍然钉住它,是纵深防御 —— 哪天有第二处从 `_CLAUDE_HOME`
    # 派生路径,
    #    这条已经先站在那儿了。
    # ⭐ 它是哨兵在 rebase 到含 的 main 之后**当场逮出来的**,
    #    那正是哨兵存在的理由:新常量由别人的 PR 引入,没人会记得回来改这张表。
    monkeypatch.setattr(st, "_CLAUDE_HOME", str(tmp_path))
    monkeypatch.setattr(st, "PROJECTS_DIR", str(proj))
    monkeypatch.setattr(st, "PROJECTS_GLOB", str(proj / "*" / "*.jsonl"))
    monkeypatch.setattr(st, "TRASH_DIR", str(proj / ".trash"))
    for mod, attr, name in _WRITABLE_PATHS:
        monkeypatch.setattr(mod, attr, str(cfg / name))
    # ⭐ `_GROUPS_BAK` 是**哨兵加上「派生」那一档之后当场挖出来的**(见
    #    `_module_path_consts`)。它是 `GROUPS_PATH + ".bak"`,在 import 时就绑死了 ——
    #    **patch `GROUPS_PATH` 搬不动它**,而 `_save_groups_doc(legacy=True)` 会
    #    `shutil.copyfile` 写进去。
    #    ⚠️ 说准:**今天整套 pytest 跑完不会真的写出它** —— 拿一个空的哨兵 HOME 跑
    #    全量、跑完 find 整个 HOME,只出现 done-sessions.json / session-groups.json
    # 两个,没有 .bak。
    #    也就是说这是个**潜在洞、不是活着的泄漏**;但它写的正是
    #    `~/.config/session-board/` 那一族,补上的成本是一行。
    monkeypatch.setattr(st, "_GROUPS_BAK", str(cfg / "session-groups.json.bak"))
    return proj


# 所有「模块级 + expanduser」的落盘路径。哨兵拿它与源码实扫的结果比对,漏一个就红。
_WRITABLE_PATHS = [
    (st, "CONFIG_PATH", "config.json"),
    # ⚠️【2026-09-23 删掉了 `IGNORE_PATH`（`closed-sessions.json`），】
    # 它随「关 tab 忽略名单」整套被 （`9739d5175`, v0.7.26）删除。
    #    ⭐ **这是本次 rebase 里第二个「零冲突 + 运行时炸」** —— 本文件是 PR 新增的，
    #    `git merge` 给不出任何冲突标记，而 `monkeypatch.setattr` 默认 `raising=True`，
    #    于是这一行把**整个文件 43 条**一起打成 ERROR（fixture 挂了，不是某条断言红）。
    #    第一个是 `test_CLI_点名要的会话不许被finalize吞掉` 里的 `_drop_ignored`。
    #    ⇒ 上游删符号，下游分支要靠 `git grep`，**指望不上 git 的冲突标记**。
    # 【0.65.0删 ⏸的路径常量（⏸「稍后再说」整套删除）。】
    (st, "DONE_PATH", "done-sessions.json"),
    (st, "GROUPS_PATH", "session-groups.json"),
    (st, "CLEAR_PENDING_PATH", "clear-pending.json"),
    (st, "CLEAR_LINKS_PATH", "clear-links.json"),
    (st, "PERM_FLAG_DIR", "await-perm"),
    # ⭐ 第三次由哨兵逮到的 —— （接线体检）新加的心跳落盘目录，
    # 合 main 时当场红。前两次是 的 `_CLAUDE_HOME` 与派生档挖出的 `_GROUPS_BAK`。
    (st, "HOOK_ALIVE_DIR", "hook-alive"),
    # 【0.65.0删 work index 的路径常量：该模块整个删除。
    #  它当年是被下面那个哨兵当场逮出来的（手写这张表时漏了它，而它恰好是独立复核实测
    #  会污染开发机的那一个）——哨兵有用的直接证据，留作历史。】
]


def _target_names(t) -> list:
    """赋值目标里**真正被绑定的常量名**。

    `D["k"] = …` / `o.attr = …` **下钻到根名**（`D` / `o`）——那个根就是装着路径的
    容器，`_path_values()` 会把它摊开。

    ⚠️ 不能图省事用 `ast.walk(t)` 收走所有 `Name`：那样 `os.environ["X"] = …`
    会连 `os` 一起收，而 `os` 一进不动点就会把每个提到它的模块级赋值级联拉进来。
    **实测今天这个级联集是空的**（两个被扫文件里每一条引用 `os` 的模块级赋值
    本来就已经是路径常量），但代价方向是「更红」，所以照样关门 ——
    办法是在 `_module_path_consts` 里把 `import` 绑定的名字剔掉，而不是不下钻
    （第四轮复核实测：不下钻会让 `D["k"] = expanduser(...)` 这种**容器装路径**
    整条漏掉，那是「更绿」，比误红严重）。
    """
    import ast
    if isinstance(t, ast.Name):
        return [t.id]
    if isinstance(t, ast.Starred):                  # `A, *B = …`
        return _target_names(t.value)
    if isinstance(t, (ast.Tuple, ast.List)):        # 解包，含嵌套
        return [n for e in t.elts for n in _target_names(e)]
    if isinstance(t, (ast.Subscript, ast.Attribute)):   # `D["k"] = …` / `o.a = …`
        return _target_names(t.value)                   # 下钻到根名（`D` / `o`）
    return []


def _module_path_consts(src_path: str, derive: bool = True) -> list:
    """从源码 AST 找出一个模块里的模块级路径常量名。

    两档,第二档是独立对抗复核逼出来的:

    ① **种子**:值里真的调到 `expanduser` 的赋值。
    ② **派生**:值里引用了任何一个已认定名字的赋值 —— **迭代到不动点**。

    `derive=False` 只跑①,那是**上一版的判据** —— 留着给阴性对照用
    (`test_哨兵自己认得出派生常量`),不是给生产路径用的。

    ## ⚠️ 为什么必须有第二档(这不是想当然,是实测)

    上一版只有①。复核方注入

        SIDECAR_DIR = os.path.join(_CLAUDE_HOME, "sidecars")

    ⇒ **哨兵全绿**,而 `SIDECAR_DIR` 指着开发机真实的 `~/.claude/sidecars`。
    两个机制同时失效:①的判据看不见派生式;而 `monkeypatch.setattr(st, "_CLAUDE_HOME", …)`
    对**模块级派生常量毫无作用** —— 它们在 import 时就把值绑死了,改根不改枝。
    加上②当场就挖出一个真的:`_GROUPS_BAK = GROUPS_PATH + ".bak"`。

    ## ⚠️⚠️ 种子那一档是整条链的【单点故障】,而它坏掉时是静默的

    第二轮复核实测:把 `_CLAUDE_HOME` 换成语义等价、字面上没有 `expanduser` 的写法
    (拿 `os.environ` 取 HOME 再 `os.path.join` 拼上那个目录名 —— 具体代码这里
    **故意不写全**: 那道扫描闸会把「home 表达式 ∧ 配置根字面量」判成写死,
    它分不出这是反例还是真代码。能不绕就不绕,改写一句比加一条绕闸声明干净),
    哨兵认出的常量从 13 掉到 9(**连 `PROJECTS_DIR` 都没了**),而全量 pytest 一条不红。
    ⇒ 所以另有 `test_种子那一档没瞎` 在真文件上钉了一组锚点。**别把它删了。**
    ⚠️ **但那条锚点是「⊆」不是「==」**:
    它只钉今天已经存在的那几个根,**新增**一个不用 `expanduser` 的落盘根照样看不见 ——
    实测注入 `SIDECAR_DIR = os.path.join(os.environ.get(...), ...)` ⇒ 全量 pytest 一条不红。
    种子档的真实盲区仍然全开,锚点只挡「既有的根不再被认出」这一种退化。

    ## 已知盲区(明写,不假装全覆盖 —— 每一条都是实测过的)

    · **模块清单是手写的**(调用处那两行)。今天够不着的真实路径常量至少两个:
      `spawn_hook.py` 的 `FLAG_DIR`、`system_metrics.py` 的 `_USAGE_CACHE`
      (后者自己的 docstring 还写着「隔离只靠 monkeypatch 它」)。
      **这正是本函数自称要消灭的那个病搬高了一层**:手写的「常量表」换成了 AST 实扫,
      手写的「模块表」留着。要收得另开一件事,不在 范围内。
    · **只在模块内闭包**。跨模块派生(`work_index` 里引用 `session_state.X`)认不出来。
    · 只看模块级 `Assign`。函数体内、类体内、`AnnAssign`(带类型标注的赋值)都不在扫描面;
      模块级 `try:` / `if:` **块内**的赋值也不在 `tree.body` 顶层,同样漏。
    · **会有假阳性**:从路径常量派生出来的**非路径**值也会被拉进来
      (注入 `_PROJECTS_PREFIX_LEN = len(PROJECTS_DIR)` 实测被报成「没重定向的落盘路径」
      —— 那是复核方造的假设体,真代码里没有这个常量)。
      方向是「更红」不是「更绿」,不致命;调用处用 `_path_values()` 摊平后把
      「明确不是路径的标量」过掉 —— ⚠️ 注意是**按值摊平**,不是按类型一刀切,
      上一版那句 `isinstance(cur, (str, os.PathLike))` 会把装着路径的容器一起吞掉。
    · **`as` 别名认不出**:`from os.path import expanduser as _eu` 之后 `X = _eu(...)`
      种子档漏。这是最普通的一种写法,盲区里**最该先补的一条**。
    · **`模块.属性 = 路径` 认不出**:`shutil.SIDE_DIR = os.path.expanduser(...)` ——
      下钻到根名拿到 `shutil`,而它是 import 绑定名、会被剔掉,整条丢弃。
      (剔除是为挡 `os.environ[…] =` 的级联,这是它的代价;今天无此写法。)
    · **动态取到的 `expanduser` 认不出**:`getattr(os.path, "expanduser")(...)`
      种子档漏(上一版拿 `ast.dump` 子串判时反而收得到 —— 这是修字面量假阳性时
      连带丢的一点覆盖,第三轮复核量过)。`Path.home()` / `Path.expanduser()`
      这类方法调用同样不在判据里。
    """
    import ast
    tree = ast.parse(open(src_path, encoding="utf-8").read())
    # 模块名不是路径常量。不剔掉的话 `os.environ["X"] = expanduser(...)` 会把 `os`
    # 收进来，不动点再顺着它级联污染（见 `_target_names` 的 docstring）。
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            imported |= {(al.asname or al.name).split(".")[0] for al in node.names}
    assigns = []                                    # [(names, 值里引用到的自由名, 是否种子)]
    for node in tree.body:                          # 只看模块级赋值
        if not isinstance(node, ast.Assign):
            continue
        names = []
        for t in node.targets:
            if isinstance(t, (ast.Subscript, ast.Attribute)):
                # 下钻出来的**根名**才剔 import —— 这正是剔除的初衷(挡 `os.environ[…] =`)。
                # ⚠️ 别对普通 `Name` 目标也剔:第五轮复核实测,那样
                # `annotations = expanduser(…)`(撞 `from __future__ import annotations`)
                # 会被整条静默丢掉;而剔除集是 `ast.walk` 建的,**连函数体内的 import 也算**
                # (`session_state.py` 里那个 `import work_index` 就在集合里),撞名面比想象大。
                names += [n for n in _target_names(t) if n not in imported]
            else:
                names += _target_names(t)
        if not names:
            continue
        refs = {n.id for n in ast.walk(node.value) if isinstance(n, ast.Name)}
        # ⚠️ 判种子要看**真的调到了 expanduser**,不能拿 `ast.dump` 里有没有这串字去判 ——
        #    `ast.dump` 会把字符串字面量的内容也 dump 进去,实测
        #    `HELP = "调用 expanduser 展开 ~"` 会被误判成种子(复核方逮到)。
        seed = any((isinstance(n, ast.Attribute) and n.attr == "expanduser")
                   or (isinstance(n, ast.Name) and n.id == "expanduser")
                   for n in ast.walk(node.value))
        assigns.append((names, refs, seed))

    found = {n for names, _, seed in assigns if seed for n in names}
    while derive:                                   # 迭代到不动点
        grew = {n for names, refs, _ in assigns if refs & found for n in names} - found
        if not grew:
            break
        found |= grew
    return sorted(found)


def _path_values(v) -> list:
    """把一个常量的值摊平成「里面所有像路径的字符串」。明确不是路径的标量给空。

    ## ⚠️ 为什么不是一句 `isinstance(v, str)`

    上一版为了挡假阳性写的是 `if not isinstance(cur, (str, os.PathLike)): continue`。
    复核方注入 `EXTRA_DIRS = [os.path.expanduser("~/.config/session-board/extra")]`：
    **判据这一侧认得出（`EXTRA_DIRS in found` 为 True），断言循环把它静默吞了**，
    而去掉那两行就当场红。`list / tuple / set / dict / bytes / None` 全被吞。
    我自己复现了。

    ⭐ 两件比这个 bug 本身更该记的：

    1. **它换来的东西不存在。** 那个过滤是为挡 `_PROJECTS_PREFIX_LEN = len(PROJECTS_DIR)`
       加的，而这个常量在真代码里**根本没有** —— 它是上一轮复核方注入的假设体。
       ⇒ 用一个**真实的检测能力**换掉了一个**不存在**的烦扰。
    2. **旁边那句兜底声明是假的。** 上一版写「漏判那一侧由 `test_种子那一档没瞎`
       的锚点兜着」—— 同一注入下实测**锚点测试照样绿**：锚点查的是 5 个既有名字能不能
       被 AST 认出，与断言循环吃不吃这个值**是两套机制，结构上不可能兜住**。

    ⇒ 判据改成：容器递归摊平；**只有 `int/float/bool/complex` 这一支静默**，
      其余不认识的类型一律按路径判（fail-loud，宁可更红）。
      找回的形态：`list / tuple / set / frozenset / Mapping 的**值** / bytes / bytearray`；
      未知类型（`SimpleNamespace`、dataclass 等）走 `str(v)` 兜底判。
      假阳性仍然挡住 —— `_PROJECTS_PREFIX_LEN = len(PROJECTS_DIR)` 实测照样不红。

    ## ⚠️ 两处**有意的**不收，理由是「修不好的红」比「窄一点的盲区」更危险

    第五轮复核指出：上一版「Mapping 连**键**一起收」和「`None` 也走 `str()` 判」这两条，
    会让两种**完全正当**的写法变成**改不好的红** ——

        _ROOT_MAP = {"cache": expanduser(...), "logs": expanduser(...)} # 符号键
        E_DIR = expanduser(...) if _ENABLED else None # 可选常量

    fixture 把它们**正确地整个重定向到 tmp** 之后照样红（`"cache"` 永远不会以 tmp 开头、
    `str(None)` 也不会），**无路可修**。而本仓刚栽过一次：第三轮那个静默更绿的回归，
    成因正是「有人被假阳性烦到，回去削弱判据」。
    ⇒ 一条**修不好的红**的真实后果不是更安全，是**整条哨兵被删掉**。
      这两处收窄换来的盲区已明写在下面的清单里；`None` 更不必犹豫 —— 它确定装不下路径，
      上一版把它列进「找回的检测能力」是把一个策略选择说成了能力。
    """
    if isinstance(v, (bytes, bytearray)):
        return [bytes(v).decode("utf-8", "replace")]
    if isinstance(v, (str, os.PathLike)):
        return [str(v)]
    if v is None:                   # 见下：不是「不认识」，是**确定装不下路径**
        return []
    if isinstance(v, Mapping):      # dict / MappingProxyType 等 —— **只收值，不收键**
        return [s for x in v.values() for s in _path_values(x)]
    if isinstance(v, (list, tuple, set, frozenset)):
        return [s for x in v for s in _path_values(x)]
    if isinstance(v, (int, float, complex)):    # bool 是 int 的子类，一并在内
        return []                               # 明确不是路径
    # ⚠️ 兜底**必须 fail-loud**:不认识的类型一律按路径判(宁可更红)。
    #    上一版这里是 `return []`,于是 MappingProxyType / SimpleNamespace /
    #    bytearray / None 四种装着路径的值全部静默漏判(第四轮复核 8 种形态矩阵实测,
    #    只找回 3 种)。`return []` 这种 catch-all else 配上「明确不是路径」的注释,
    #    正是本仓「白名单叙述 + 黑名单实现」那类假绿。
    return [str(v)]


def test_摊平器不吞容器里的路径():
    """⭐ 给 `_path_values` 的回归守卫 —— **这条是为一次真回归加的，别删。**

    上一版那句 `isinstance(cur, (str, os.PathLike))` 把「装着路径的容器」和
    「派生出来的非路径标量」一刀切了，于是前者静默漏判。这条把两边都钉死：
    容器里的路径必须被摊出来，非路径标量必须被排除。
    """
    from pathlib import Path
    assert _path_values("/a") == ["/a"]
    assert _path_values(Path("/a")) == ["/a"]
    assert _path_values(b"/a") == ["/a"]
    assert _path_values(["/a", ("/b",)]) == ["/a", "/b"]        # 嵌套容器
    assert _path_values({"/a"}) == ["/a"]                       # set
    assert _path_values(frozenset({"/a"})) == ["/a"]            # frozenset
    assert _path_values({"/k": "/a"}) == ["/a"]                 # Mapping:**只看值不看键**
    assert _path_values(bytearray(b"/a")) == ["/a"]
    for nope in (28, 3.5, True, 1j, None):      # 数值型与 None 才允许静默
        assert _path_values(nope) == [], nope
    # ⚠️ 兜底是 fail-loud:不认识的类型走 str() 按路径判,**不许回到 `return []`**。
    #    上一版这里用 `object()` 断言「返回空」,那一行等于在给静默漏判背书。
    import types
    assert _path_values(types.SimpleNamespace(p="/a")) != []


def test_隔离覆盖了所有落盘路径(home, tmp_path):
    """⭐ 哨兵:**从源码实扫**出 `session_state` 里所有模块级路径常量,
    逐个断言此刻指向 tmp。（0.65.0 起 `work_index` 已删，原先两个模块一起扫。）

    为什么要从源码实扫而不是手写一张表去比:手写的表和 fixture 里那张是同一批人
    同时写的,**可以一起漏**(本仓假绿清单第 8 条「两个手写数字互比」的同型)。
    从 AST 里数,新加常量时这条会自己红。

    判据(含「派生常量」那一档)见 `_module_path_consts` 的 docstring。
    """
    missed = []
    for mod, src in ((st, "session_state.py"),):
        for name in _module_path_consts(
                os.path.join(os.path.dirname(__file__), src)):
            for val in _path_values(getattr(mod, name, "")):
                if not val.startswith(str(tmp_path)):
                    missed.append(f"{src}:{name} → {val}")
    assert not missed, (
        "这些落盘路径没被 fixture 重定向,跑测试会写到开发机真实目录:\n  "
        + "\n  ".join(missed))


def test_种子那一档没瞎():
    """⭐ 在**真文件**上钉一组锚点 —— **这几个既有的根**一旦不再被认出,这条当场红。

    ⚠️ 先说清它**不**管什么:它是「⊆」不是「==」,
    **新增**一个不用 `expanduser` 的落盘根它看不见。那个盲区仍然开着,见
    `_module_path_consts` 的盲区清单。

    ## 为什么单要这一条(第二轮独立复核逼出来的)

    隔壁 `test_哨兵自己认得出派生常量` 喂进去的假模块**永远带一个 `expanduser` 种子**,
    所以它只能证明第②档活着,**对第①档瞎掉完全无感**。而①是整条链的单点故障:

        - _CLAUDE_HOME = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
        + _CLAUDE_HOME = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.environ["HOME"], ...)

    语义完全等价,而实测哨兵认出的常量从 13 掉到 9(**连 `PROJECTS_DIR` 都没了**),
    全量 pytest **全绿、一个数都不掉**(当时 446 条,那一版还没有本条);
     那道扫描闸也逮不到
    (`CLAUDE_CONFIG_DIR` 还在,不算「写死根」)。

    ⇒ 「量具坏掉的表现恰好就是全绿」这条规矩,上一版**在自检自己身上又重演了一遍**。
    这条就是补上的那只眼睛:锚点是真文件里今天必然存在的几个根,成本近零。
    """
    here = os.path.dirname(__file__)
    got_st = set(_module_path_consts(os.path.join(here, "session_state.py")))
    # 【0.65.0删 `work_index.py` 与它的 事项索引的路径常量 锚点。】
    for want, got, src in ((("_CLAUDE_HOME", "PROJECTS_DIR", "GROUPS_PATH",
                             "_GROUPS_BAK"), got_st, "session_state.py"),):
        missing = sorted(set(want) - got)
        assert not missing, (
            f"{src} 里这些路径常量哨兵**认不出来**了:{missing}\n"
            "两档都可能:①种子失灵(某个根改成了不用 expanduser 的等价写法)、\n"
            "或②派生那一档失灵(锚点里 PROJECTS_DIR / _GROUPS_BAK 是**派生**出来的,\n"
            "不是种子)。看隔壁 test_哨兵自己认得出派生常量 有没有同时红就能分开。\n"
            "而那会让整张表静默缩水、全量测试一条不红 —— 见本函数 docstring。")


def test_哨兵自己认得出派生常量(tmp_path):
    """⭐ 给上面那条哨兵的**量具自检** —— 证明它收得到「派生常量」这个信号。

    本仓硬纪律:取证/哨兵类代码的第一发必须是一个**已知必红**的注入,
    证明量具不瞎;不然「全绿」既可能是真干净,也可能是量具坏了,
    而**量具坏掉的表现恰好就是全绿**(本仓实测:取证脚本出错 4/4 全部朝「更绿」偏)。

    这条把注入写成固定源文本,不动真文件。**种子那一档的自检在
    `test_种子那一档没瞎`** —— 本条喂的假模块永远带一个 `expanduser`,对①瞎掉无感。
    """
    # ⚠️ 假根故意**不**写成 `~/.claude`: 那道「写死 Claude 配置根」的扫描闸
    #    扫的是源文本,它分不出这是真代码还是测试夹具里的字符串 —— 实测当场红。
    #    换个与真实配置无关的假根即可,这条测试要的只是「派生」这个形状。
    src = tmp_path / "fake_mod.py"
    src.write_text(
        'import os\n'
        '_ROOT = os.path.expanduser("~/.fakeroot")\n'        # ① 种子
        'SIDECAR_DIR = os.path.join(_ROOT, "sidecars")\n'    # ② 一层派生
        'DEEP = os.path.join(SIDECAR_DIR, "x")\n'            # ② 两层派生(不动点)
        'A, B = os.path.join(_ROOT, "a"), os.path.join(_ROOT, "b")\n'   # 元组解包
        '_MAP = {}\n'                                        # ⭐ 容器装路径:
        '_MAP["k"] = os.path.join(_ROOT, "m")\n'             #    Subscript 目标要下钻到根名
        'os.environ["Q"] = os.path.join(_ROOT, "q")\n'       # ⭐ 根是 import 名:必须整条剔掉
        'HELP = "调用 expanduser 展开 ~"\n'                   # 字面量里提到它,不算种子
        'UNRELATED = 3\n'                                    # 与路径无关,不许混进来
        'OTHER = os.path.join(UNRELATED, "z")\n',            # ⭐有 Name 引用,但引的不是路径根
        encoding="utf-8")
    got = _module_path_consts(str(src))
    # ⭐ `_MAP` 与 `os.environ["Q"]` 这两行是**给 `_target_names` 的守卫**
    #    (第五轮复核逮到:上一版把「下钻 Subscript 根名」和「剔除 import 绑定名」
    #    两处修复都做了,却**没有任何东西钉住它们** —— 原样删掉，43 条全绿、条数不掉。
    #    而那两处修的正是上一轮那个静默更绿的洞)。
    #      `_MAP`  在 ⇒ 证明下钻生效（不下钻则漏掉这个装着路径的容器）
    #      `os`    不在 ⇒ 证明 import 剔除生效（不剔则 `os` 进 found 后级联污染）
    assert got == ["A", "B", "DEEP", "SIDECAR_DIR", "_MAP", "_ROOT"], got
    assert "os" not in got, (
        "`os` 被当成路径常量收了 ⇒ import 绑定名没被剔掉，"
        "接下来不动点会把每个提到 `os` 的模块级赋值都级联拉进来")
    # ⭐ `OTHER` 是给**派生档**的反例:它**有** Name 引用,
    #    但引的是 `UNRELATED` 而不是任何路径根 —— 一个「只要值里有 join 就收」的
    #    冒牌派生规则会把它收进来,真的不动点规则不会。没有这一行,夹具证明不了
    #    第②档真的是「顺着根传递」,只能证明它对那几行碰巧给出同一答案。
    assert "OTHER" not in got, (
        "`OTHER` 被收了 ⇒ 第②档不是在顺着【已认定的根】传递,"
        "而是在按某种形状(比如「值里有 join」)瞎收")
    # ⚠️ 上面那条等值断言已经蕴含下面两条,留着只为**失败时能读懂是哪一类退化** ——
    #    别把它们当独立判据(本仓「同义反复别当判据」那条)。
    assert "HELP" not in got, (
        "字符串字面量里出现 `expanduser` 就被判成种子了 —— 判种子得看 AST 有没有"
        "真调到它,不能拿 `ast.dump` 的子串去判(dump 会把字面量内容也 dump 进去)")
    assert "UNRELATED" not in got

    # ⭐ **真正的阴性对照**:拿【上一版的判据】(只有种子那一档)跑同一份源码,
    #    断言它**逮不到**派生的那几个。
    #    上一版这里写的是 `assert "SIDECAR_DIR" in got` —— 第二轮复核指出它
    #    **在逻辑上不可能变红**(被前一行等值断言蕴含),写好的诊断一个字也印不出来。
    #    「阴性对照」要跑退化版判据、断言它确实漏,而不是把正向断言再说一遍。
    degraded = _module_path_consts(str(src), derive=False)
    assert degraded == ["_ROOT"], degraded
    for name in ("SIDECAR_DIR", "DEEP", "A", "B"):
        assert name in got and name not in degraded, (
            f"`{name}` 在两档判据下结果相同 ⇒ 这份夹具证明不了第②档有用,"
            f"换个真的会派生的写法")


def mk(home, sid: str, proj: str = "-w-repo", age_sec: float = 60.0,
       empty: bool = False):
    """造一个 transcript。`age_sec` 同时写进 timestamp 与文件 mtime。"""
    d = home / proj
    d.mkdir(exist_ok=True)
    p = d / f"{sid}.jsonl"
    when = time.time() - age_sec
    ts = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(when))
    lines = []
    if not empty:
        lines.append({"type": "user", "sessionId": sid, "cwd": "/w/repo",
                      "timestamp": ts, "message": {"role": "user", "content": "嗨"}})
    else:
        # 纯元数据空壳:文件在,但一条真实消息都没有。`scan_session` 对它回 None。
        lines.append({"type": "summary", "sessionId": sid, "summary": "空壳"})
    p.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
    os.utime(p, (when, when))
    return p


# —— C1:绕开 window / top ——

def test_C1_久未活动的会话仍取得到(home):
    mk(home, "old-1", age_sec=30 * 86400)          # 30 天没动
    found, missing = st.sessions_by_key([("old-1", "-w-repo")])
    assert [s.session_id for s in found] == ["old-1"]
    assert missing == []


def test_C1_对照_同一条会话走iter_sessions是取不到的(home):
    """**这条是 C1 的全部意义所在。** 没有它,C1 只证明了"能读文件",
    证明不了"绕开了那两个默认值"——而一个复用 `iter_sessions()` 的实现
    在夹具都是新会话时照样能过 C1。"""
    mk(home, "old-1", age_sec=30 * 86400)
    assert st.iter_sessions() == [], "默认 window=1440 分钟,30 天前的本就该被切掉"
    found, _ = st.sessions_by_key([("old-1", "-w-repo")])
    assert len(found) == 1, "按键直取必须无视那个窗口"


def test_C1b_超过top条数也不截断(home):
    """`iter_sessions` 默认 `top=15`。一次点名 20 条必须 20 条都给。"""
    keys = []
    for i in range(20):
        mk(home, f"s{i:02d}")
        keys.append((f"s{i:02d}", "-w-repo"))
    found, missing = st.sessions_by_key(keys)
    assert len(found) == 20 and missing == []


# —— ⭐ 不去重:复合键的存在理由 ——

def test_不按sid去重_graft的两份都要给(home):
    """`graft_session()` 是 copy 不是 move,同一个 sid 会在两个 project 目录下各留一份。
    `iter_sessions` 按「新鲜度 + 是否主区」挑掉一份——**而调用方明确点名了是哪个
    目录的那一份,替它做主挑另一份是错的**。这正是复合键存在的理由。"""
    mk(home, "dup-1", proj="-w-repo")
    mk(home, "dup-1", proj="-w-repo-wt")
    found, _ = st.sessions_by_key([("dup-1", "-w-repo"), ("dup-1", "-w-repo-wt")])
    assert len(found) == 2
    assert {s.project_dir for s in found} == {"-w-repo", "-w-repo-wt"}


def test_对照_iter_sessions确实会去重(home):
    """证明上一条守的东西真实存在,不是假想敌。"""
    mk(home, "dup-1", proj="-w-repo")
    mk(home, "dup-1", proj="-w-repo-wt")
    assert len(st.iter_sessions(window_min=0, top=0)) == 1, "它就是会挑掉一份"


def test_只点其中一份时不许给另一份(home):
    """按键取数必须**精确**。返回"另一个目录里那份"看着人畜无害,
    但金额、状态、归属全是另一条记录的。"""
    mk(home, "dup-1", proj="-w-repo")
    mk(home, "dup-1", proj="-w-repo-wt")
    found, _ = st.sessions_by_key([("dup-1", "-w-repo-wt")])
    assert len(found) == 1 and found[0].project_dir == "-w-repo-wt"


# —— C2 / C3:missing 的分类 ——

def test_C2_混合批_部分命中部分缺失不整批失败(home):
    """v1 的验收只测单个 missing,那样一个"遇到第一个 missing 就 return"的实现
    照样能过。混合批 + 缺失夹在中间才测得出来。"""
    mk(home, "ok1"); mk(home, "ok2")
    found, missing = st.sessions_by_key([
        ("ok1", "-w-repo"), ("没有这个", "-w-repo"), ("ok2", "-w-repo")])
    assert [s.session_id for s in found] == ["ok1", "ok2"], "缺失项后面的必须还在"
    assert len(missing) == 1 and missing[0]["reason"] == "not_found"


def test_C3_被归档的会话reason是trashed不是notfound(home):
    """用户只是"清理了一下已完成的会话",事项总花费就无声缩水——又一个静默错误,
    而且发生在一个完全无辜的动作之后。给了 reason,协作层才能如实说
    「有 N 个会话已归档,金额不含它们」。"""
    mk(home, "gone-1", age_sec=99999)
    assert st.trash_session("gone-1", "-w-repo")
    found, missing = st.sessions_by_key([("gone-1", "-w-repo")])
    assert found == []
    assert missing[0]["reason"] == "trashed"


def test_C3b_重复删同一会话留下jsonl点N也认得出(home):
    """`trash_session()` 同名不覆盖,第 n 次落成 `<sid>.jsonl.<n>`。
    判据写成精确文件名(`== f"{sid}.jsonl"`)就漏掉后来那几份,
    它们会退化成 `not_found`。口径与 `system_metrics._transcript_paths()`
    里 `.trash` 那支的 `*.jsonl*` 是同一个理由。"""
    mk(home, "gone-1", age_sec=99999)
    st.trash_session("gone-1", "-w-repo")
    mk(home, "gone-1", age_sec=99999)          # 同一个会话又出现、又被删一次
    st.trash_session("gone-1", "-w-repo")
    names = sorted(os.listdir(home / ".trash" / "-w-repo"))
    assert names == ["gone-1.jsonl", "gone-1.jsonl.1"], names
    os.remove(home / ".trash" / "-w-repo" / "gone-1.jsonl")   # 只留 .1 那份
    _, missing = st.sessions_by_key([("gone-1", "-w-repo")])
    assert missing[0]["reason"] == "trashed"


def test_空壳会话的reason是empty不是notfound(home):
    """文件在、但一条真实消息都没有(新建未对话)。**不能静默丢** ——
    调用方给了这个键,它有权知道这与"被删了"是两回事。"""
    mk(home, "shell-1", empty=True)
    found, missing = st.sessions_by_key([("shell-1", "-w-repo")])
    assert found == [] and missing[0]["reason"] == "empty"


def test_三种reason互不混淆(home):
    """一次把三类凑齐:分类逻辑写错时,这条比三条单测更容易看出是哪两类粘在了一起。"""
    mk(home, "ok1")
    mk(home, "shell-1", empty=True)
    mk(home, "gone-1", age_sec=99999)
    st.trash_session("gone-1", "-w-repo")
    found, missing = st.sessions_by_key([
        ("ok1", "-w-repo"), ("shell-1", "-w-repo"),
        ("gone-1", "-w-repo"), ("查无此人", "-w-repo")])
    assert [s.session_id for s in found] == ["ok1"]
    assert {m["session_id"]: m["reason"] for m in missing} == {
        "shell-1": "empty", "gone-1": "trashed", "查无此人": "not_found"}


def test_missing项带全复合键两段(home):
    """只回 session_id 的话,调用方在 graft 场景下分不清是哪个目录那份没了。"""
    _, missing = st.sessions_by_key([("查无此人", "-w-repo")])
    assert missing[0]["session_id"] == "查无此人"
    assert missing[0]["project_dir"] == "-w-repo"


def test_顺序按调用方给的来(home):
    """协作层通常按自己的展示顺序点单,原样回去它就不用再排一遍。"""
    for s in ("c", "a", "b"):
        mk(home, s)
    found, _ = st.sessions_by_key([("c", "-w-repo"), ("a", "-w-repo"), ("b", "-w-repo")])
    assert [s.session_id for s in found] == ["c", "a", "b"]


def test_空名单回两个空列表而不是抛(home):
    assert st.sessions_by_key([]) == ([], [])


def test_project_dir原样不做任何解析(home):
    """含 `.` 和 `:` 的目录名要能原样查到。这两个字符在别处都有特殊含义
    (slug 规则 / 复合键分隔符),此处一律当普通字符。"""
    for proj in ("-w-repo.git", "-w-a:b"):
        mk(home, "s1", proj=proj)
        found, _ = st.sessions_by_key([("s1", proj)])
        assert len(found) == 1 and found[0].project_dir == proj


# —— ⭐ F1:路径穿越。键来自调用方,却被直接拼进文件路径 ——

@pytest.mark.parametrize("sid,proj", [
    ("secret", "/etc"),                    # 绝对路径:os.path.join 会把 base 整个丢弃
    ("/etc/passwd", "-w-repo"),
    ("secret", "../../.."),                # .. 回溯
    ("../secret", "-w-repo"),
    ("secret", "a/b"),                     # 多层:真实 project_dir 是单层(slug 换掉了 /)
    ("secret", ""),
    ("", "-w-repo"),
    ("s\x00x", "-w-repo"),                 # NUL
    ("s\nx", "-w-repo"),
])
def test_F1_越界的键一律拒绝(home, sid, proj):
    """`os.path.join(base, "/etc")` **把 base 整个丢弃** —— 这是 join 的既定语义,
    用在拼调用方输入上就是任意文件读取。独立对抗复核实测:传一个绝对路径,
    `--sessions` 就把沙箱外那个 `.jsonl` 的 cwd / first_prompt 原样吐出来了,`ok:true`。"""
    found, missing = st.sessions_by_key([(sid, proj)])
    assert found == [], "越界的键不该取到任何东西"
    assert missing and missing[0]["reason"] == "bad_key"


def test_F1b_真能读到沙箱外的文件才算逮住(home, tmp_path):
    """阴性对照:先证明「外面那个文件确实存在且可读」,否则上面那组可能只是
    因为文件不存在而恰好为空 —— 一个典型的永真式。"""
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.jsonl").write_text(json.dumps({
        "type": "user", "sessionId": "secret", "cwd": "/绝密",
        "timestamp": "2026-09-11T00:00:00.000Z",
        "message": {"role": "user", "content": "机密"}}) + "\n", encoding="utf-8")
    # 直接扫它:证明这个文件是能被 scan_session 读出内容的
    assert st.scan_session(str(outside / "secret.jsonl")) is not None
    # 但通过复合键就够不着
    found, missing = st.sessions_by_key([("secret", str(outside))])
    assert found == [] and missing[0]["reason"] == "bad_key"


def test_F1d_projects下的符号链接不许把人带出沙箱(home, tmp_path):
    """⭐【2026-09-23 第十一轮独立复核补，】`_within_projects` 用的是
    `realpath` 而不是 `abspath`/`normpath` —— **这一条此前没有任何闸守着**。

    ## 为什么上面那 9 个参数覆盖不了它

    `test_F1` 枚举了绝对路径 / `..` / 多层 / 空 / NUL / 换行，**唯独没有符号链接**。
    而 `_within_projects` 的 docstring 最后一句白纸黑字写着：

      > `realpath` 而不是 `normpath`：后者不解符号链接，`projects/link → /etc`
      > 照样穿出去。

    **那句散文是承重的，而它底下没有柱子。** 实测把两行都换成 `abspath`：

    ```diff
    - base = os.path.realpath(PROJECTS_DIR)
    - target = os.path.realpath(_transcript_path(session_id, project_dir))
    + base = os.path.abspath(PROJECTS_DIR)
    + target = os.path.abspath(_transcript_path(session_id, project_dir))
    ```

    ⇒ **整棵树 563 全绿**，而沙箱外那个 transcript 的 `cwd` / `first_prompt`
    被原样吐进 JSON 输出、`ok:true`。

    ⚠️ `abspath` 不是刻意使坏的写法 —— 它比 `realpath` 常见得多，而且因为 `..`
    已经被上面那条 `os.sep` 检查挡掉了，改完**唯一**的行为差异就是符号链接这一项。
    正因为差异这么窄，它才特别容易在"顺手统一一下路径处理"时被换掉。

    ## 射程说准

    这条要成立，需要 `PROJECTS_DIR` 底下真有一个指向外面的符号链接。
    `~/.claude` 自己是软链**不触发**（base 与 target 一起不解析，仍然自洽）。
    前提比别的 F 组强，但这是**安全边界**，且缺的恰好是 docstring 自己声明的向量。
    """
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.jsonl").write_text(json.dumps({
        "type": "user", "sessionId": "secret", "cwd": "/绝密/客户数据",
        "timestamp": "2026-09-11T00:00:00.000Z",
        "message": {"role": "user", "content": "合并案代号 PROJECT-X"}}) + "\n",
        encoding="utf-8")
    (home / "link").symlink_to(outside, target_is_directory=True)

    # ⭐ 夹具自检：证明链接确实通、外面那个文件确实读得出来，
    #    否则下面的 `found == []` 可能只是因为根本没东西可读（永真式）。
    assert (home / "link" / "secret.jsonl").exists(), "符号链接没建成，本条已成空壳"
    assert st.scan_session(str(outside / "secret.jsonl")) is not None

    found, missing = st.sessions_by_key([("secret", "link")])
    assert found == [], (
        "穿过符号链接读到了 projects 外面的文件 —— `_within_projects` 多半从 "
        "`realpath` 退成了 `abspath`/`normpath`")
    assert missing and missing[0]["reason"] == "bad_key"


def test_F1e_兄弟目录不许靠前缀蹭进来(home, tmp_path):
    """⭐【2026-09-23 第十二轮独立复核补，】边界判据末尾那个 `os.sep` 也没有闸。

    ```diff
    - return target.startswith(base + os.sep)
    + return target.startswith(base)
    ```
    ⇒ **整棵树 568 全绿**。

    少一个分隔符，`~/.claude/projects` 的**兄弟目录**只要名字以它开头就全进来了：
    `projects-evil/` · `projects.bak/` · `projects_old/` —— 后两个是**备份目录**
    最常见的命名，真实机器上很可能就摆在那儿。

    ⚠️ 这条的利用路径比 `test_F1d` 窄（仍要求 projects 下有个符号链接指过去，
    因为 `os.sep` 在两段键里都被禁），所以第十二轮复核把它判为「不到 P0 线」。
    但**一条闸都没有**、而补它只要一个 case ⇒ 顺手补上。
    与 F1d 的分工：F1d 管「链接指向完全无关的地方」，本条管「链接指向**名字撞前缀**
    的兄弟目录」—— 前者 `realpath` 退化就破，后者 `+ os.sep` 掉了就破。
    """
    evil = home.parent / (home.name + "-evil")      # ~/.claude/projects-evil
    evil.mkdir()
    (evil / "secret.jsonl").write_text(json.dumps({
        "type": "user", "sessionId": "secret", "cwd": "/绝密/兄弟目录",
        "timestamp": "2026-09-11T00:00:00.000Z",
        "message": {"role": "user", "content": "备份目录里的东西"}}) + "\n",
        encoding="utf-8")
    (home / "link").symlink_to(evil, target_is_directory=True)

    # ⭐ 夹具自检：① 兄弟目录名必须真的以 projects 为前缀（否则测的不是这个洞）
    #              ② 那个文件必须真读得出来（否则是永真式）
    assert str(evil).startswith(str(home)), (
        f"夹具没构成前缀关系：{evil} 不以 {home} 开头，本条已成空壳")
    assert st.scan_session(str(evil / "secret.jsonl")) is not None

    found, missing = st.sessions_by_key([("secret", "link")])
    assert found == [], (
        "名字撞前缀的兄弟目录蹭进来了 —— 边界判据多半从 `startswith(base + os.sep)` "
        "退成了 `startswith(base)`")
    assert missing and missing[0]["reason"] == "bad_key"


def test_F1c_对照_正常的键不许被越界检查误伤(home):
    """收窄过头就等于把功能关了。这条与上面两组把范围两头夹住。"""
    for proj in ("-w-repo", "-home-x-a.b", "-home-x-a:b", "-带中文的目录"):
        mk(home, "s1", proj=proj)
        found, missing = st.sessions_by_key([("s1", proj)])
        assert len(found) == 1, f"{proj} 是合法目录名,不该被拒"


# —— F4 / F5:`_is_trashed` 的判据与性能 ——

def test_F4_无关的点后缀不许误报成trashed(home):
    """裸前缀 `startswith(f"{sid}.jsonl.")` 会把 `<sid>.jsonl.bak` / `.orig`
    这类**别人留下的文件**判成「这个会话被归档了」—— 于是一条其实压根不存在的会话
    被报成 `trashed`,协作层照着它在卡片上写「已归档」。
    后缀必须**全是数字**,那才是 `trash_session()` 真正会产生的形态。

    ⚠️【2026-09-23 改走公开 API，】本条与 F4b 原先直接断 `st._is_trashed(...)`。
    第六轮独立复核指出：`sessions_by_key()` 的 `reason` 就能观察到同一件事，
    判别力一个字不损失 —— 而 `test_eeg_boundary_gate` 那张跨模块私名白名单是
    **只减不增的棘轮**，能不占一格就不该占。改完那一格已经退掉。
    顺带它还更贴近调用方真正看到的东西（协作层看的是 `reason`，不是那个布尔）。
    """
    d = home / ".trash" / "-p"
    d.mkdir(parents=True)
    (d / "abc.jsonl.bak").write_text("", encoding="utf-8")
    _, missing = st.sessions_by_key([("abc", "-p")])
    assert missing[0]["reason"] == "not_found", "别人留下的 .bak 被当成了「已归档」"
    # 阴性对照:真的归档形态必须仍然认得
    (d / "abc.jsonl.2").write_text("", encoding="utf-8")
    _, missing = st.sessions_by_key([("abc", "-p")])
    assert missing[0]["reason"] == "trashed"


def test_F4b_别的会话的文件不许命中(home):
    d = home / ".trash" / "-p"
    d.mkdir(parents=True)
    (d / "abcdef.jsonl").write_text("", encoding="utf-8")
    _, missing = st.sessions_by_key([("abc", "-p")])
    assert missing[0]["reason"] == "not_found", "`abcdef` 的归档文件被 `abc` 命中了"
    _, missing = st.sessions_by_key([("abcdef", "-p")])
    assert missing[0]["reason"] == "trashed"


def test_F4c_跨目录批量取数不许串味(home):
    """缓存 key 必须是 `project_dir` —— 所有目录共用一份 listdir 会张冠李戴。

    ⚠️【2026-09-23 第七轮复核补，】实测把 `_is_trashed` 的缓存 key 换成常量
    （即所有 project 目录共用第一次 `listdir` 的结果）⇒ **整棵树全绿**。

    而 `sessions_by_key` 的存在理由就是「一个事项底下的会话散在多个 project 目录」，
    **graft 按定义就是两个目录** —— 这个盲区正对着它最核心的用法。
    失效时：`dup` 在 A 目录下被归档、在 B 目录下压根不存在，B 那份会被报成
    `trashed`，协作层照着它在卡片上写「已归档」。

    `test_F5` 只钉了「**同一个**目录只 listdir 一次」，没钉「**不同**目录不许串味」——
    性能优化自带的盲区，与 F4/F4b 改不改走公开 API 无关（老写法根本不传 cache，
    同样逮不到）。
    """
    (home / ".trash" / "-p1").mkdir(parents=True)
    (home / ".trash" / "-p1" / "abc.jsonl").write_text("", encoding="utf-8")
    (home / ".trash" / "-p2").mkdir(parents=True)          # 空目录，什么都没归档
    _, missing = st.sessions_by_key([("abc", "-p1"), ("abc", "-p2")])
    got = {m["project_dir"]: m["reason"] for m in missing}
    assert got == {"-p1": "trashed", "-p2": "not_found"}, (
        f"跨目录串味了：{got} —— `_is_trashed` 的缓存 key 多半不是 project_dir")


def test_F5_批量取数时每个目录只listdir一次(home, monkeypatch):
    """`_is_trashed` 原来对每个 missing 键单独 `os.listdir`。实测 2000 个键 ×
    5000 个 trash 文件要好几秒,而批量取数正是「一次几百个键」的场景。
    断言调用次数而不是耗时 —— 计时断言在慢 runner 上会假红。"""
    (home / ".trash" / "-p").mkdir(parents=True)
    n = [0]
    real = os.listdir
    monkeypatch.setattr(os, "listdir", lambda p: (n.__setitem__(0, n[0] + 1), real(p))[1])
    st.sessions_by_key([(f"miss-{i}", "-p") for i in range(50)])
    assert n[0] == 1, f"50 个键只该 listdir 一次,实得 {n[0]} 次"


# —— CLI 层:入参解析 ——

def test_键解析_坏片段不许静默吞掉():
    """⚠️ 与 `--trash-many` 的**唯一有意差异**。那边对切不出来的片段直接 `continue`,
    因为删除少删一个是安全侧;取数少给一条却会让调用方以为
    "这个事项就这么点花费"——同一个写法在两个场景里的安全方向相反。"""
    import session_board as sb
    keys, bad = sb._parse_key_spec("a:p1,没有冒号,b:p2,:空sid,c:")
    assert keys == [("a", "p1"), ("b", "p2")]
    assert bad == ["没有冒号", ":空sid", "c:"]


def test_键解析_冒号从左切因为sid是UUID():
    """project_dir 可能含 `:`(slug 规则只换 `/` 和 `.`),而 session_id 是 UUID
    永远不含 `:` ⇒ 从左切是安全的。`rpartition` 或 `split(':')` 都会切坏。"""
    import session_board as sb
    keys, bad = sb._parse_key_spec("uuid-1:-home-x-a:b:c")
    assert keys == [("uuid-1", "-home-x-a:b:c")] and bad == []


def test_键解析_空白与空片段():
    import session_board as sb
    assert sb._parse_key_spec("") == ([], [])
    assert sb._parse_key_spec("  a:p  ,  , b:q ") == ([("a", "p"), ("b", "q")], [])


# —— ⭐ CLI 层:`--sessions` 不走 finalize_snapshot,几件事必须自己做 ——

def _run_sessions(capsys, spec: str) -> dict:
    """跑 `_manage_sessions` 并把它打出来的那行 JSON 解析回来。"""
    import session_board as sb
    sb._manage_sessions(spec, 30)
    return json.loads(capsys.readouterr().out)


def test_CLI_点名要的会话不许被finalize吞掉(home, capsys, monkeypatch):
    """⛔ **实算**：`--sessions` 的取数路径运行时真的没有经过 `finalize_snapshot()`。

    桩让它返回空列表 —— 只要这条路踩了它一脚，结果就是空的，断言当场红。

    与 `test_eeg_entry_gate.py` 那条 bypass 登记断言**不重复，是配对的**：
    那条验**声明**（登记表里写了本路径省略 finalize），这条验**实算**（运行时确实没走）。
    只有声明会腐烂成一句没人兑现的话；只有实算则没人知道这是有意为之还是碰巧。

    ## ⚠️【2026-09-23 重写，】原版打的桩是 `_drop_ignored`，那个符号已经没了

    原版让 `_drop_ignored` 返回空来模拟「你点名要的这条在忽略名单里，所以不给你」
    —— 当时那是绕开 finalize 最有说服力的理由（静默丢数据，而且连报都不报）。
    **（`9739d5175`, v0.7.26）把「关 tab 忽略名单」整套删了**，全仓命中为 0。

    ⚠️ 这次事故的形状值得记：**上游删一个符号，对下游分支是「零冲突 + 运行时炸」**。
    本文件是 PR 新增的，`git merge` 不会给任何冲突标记，而
    `monkeypatch.setattr(..., raising=True)`（默认值）遇到不存在的属性直接
    `AttributeError`。⇒ rebase 后必须 `git grep` 一遍上游删掉的符号，别等冲突标记。

    **被删的是证据，不是风险**：finalize 仍然活着、仍然会按最终状态重排，而调用方
    是按名字点的单，给进来的顺序才是它要的顺序。所以桩直接打在 `finalize_snapshot`
    本身 —— 比打它的一个内部调用更直接，也不再依赖任何一个可能被删的内部符号。
    """
    import session_board as sb
    mk(home, "s1")
    # 【桩打在消费者所在的模块上】消费者是 `_manage_sessions`，住在 `session_board`，
    # 它若调 finalize 会从本模块的全局查 —— 所以打在 `sb` 上。
    #
    # ⚠️【2026-09-23 第七轮复核：桩换成「记调用」，原来那个咬不住，】
    # 原版桩是 `lambda *a, **k: []`，**只在返回值被接走时才咬得住**。
    # 而真身 `eeg_finalize.finalize_snapshot` 是**原地改**
    # （`事项归属回填函数(sessions); sort_sessions(sessions, sort); return sessions`），
    # 所以 `finalize_snapshot(found, "state")` 这种**副作用式调用**——恰恰是本函数里
    # 紧挨着的 `_enrich_proc(found, …)` / `_enrich_teammates(found, …)` /
    # `事项归属回填函数(found)` 三行用的那个风格 —— 直接穿过去：
    # （0.65.0删 事项归属回填函数：`finalize_snapshot` 现在只剩 `sort_sessions`
    #  一步，`_manage_sessions` 也只剩 `_enrich_proc` / `_enrich_teammates` 两行回填；
    #  「副作用式调用穿得过桩」这个论点不依赖那一行，照旧成立。）
    # 实测注入后本条 **1 passed**，全树只有 `test_eeg_entry_gate` 那道 AST 符号名闸红。
    # ⇒ **「自称验实算、实际只验了返回值有没有被用」比没有诊断更糟**：
    #   docstring 里写着「只有声明会腐烂」，会让下一个人确信行为侧已经守住了。
    called = []
    monkeypatch.setattr(
        sb, "finalize_snapshot",
        lambda *a, **k: (called.append((a, k)), [])[1])
    d = _run_sessions(capsys, "s1:-w-repo")
    assert called == [], f"取数路径调用了 finalize_snapshot：{called}"
    assert [s["session_id"] for s in d["sessions"]] == ["s1"], (
        "取数路径不该经过 finalize_snapshot")


def test_CLI_点名20条不许被top截断(home, capsys):
    """⭐ 守的是 **CLI 那一层**，与 `test_C1b_超过top条数也不截断` 不重复。

    `test_C1b` 调的是 `sessions_by_key()` 本人；本条走完整 CLI 路径（`_manage_sessions`）。
    **两层各有一次「改成只走 iter_sessions」的机会**，而 2026-09-23 实测这两层的
    守卫强度差了整整 21 条：

      · 在 `sessions_by_key()` 里把实现换成「只走 `iter_sessions()` 再过滤」
        ⇒ **21 条当场红**
      · 在 `_manage_sessions()` 里注入**同样**的偷懒写法
        ⇒ **一条都不红**（43 条全绿）

    ⚠️ 这个 0 是本 PR 自己的洞，不是别人留的：三点差异的守卫全长在底层函数上，
    而真正会被人顺手改写的是 CLI 那一层 —— 它离「我只要拿到会话列表」这个念头最近。

    ## ⚠️【射程，别把它读大了】本条只挡 ① 的一个特例

    它挡的是 `iter_sessions()` **今天**那个 `top=15` 默认值。第六轮独立复核实测：
    同样的偷懒写法，只要把 `top` 给一个 >20 的固定值（`iter_sessions(window_min=0,
    top=9999)`），**整棵树 555 全绿**，而交出去的答案 4/4 全错。
    ⇒ 上一版这里写「**本条就是来堵那个 0 的**」是过头的断言：它堵的是 ① 的一个特例，
    不是那个 0。CLI 层的 ② 不去重 与 `reason` 四态由另外两条配对测试守
    （`test_CLI_graft的两份点名都要给` / `test_CLI_四种reason一个都不许糊成notfound`），
    补上之后那一发 B4 才从「555 全绿」变成「红 2 条」。

    **一条测试红了不等于那一类都被守住** —— 这三条是三个独立的点，不是一张网。
    """
    keys = []
    for i in range(20):
        mk(home, f"s{i:02d}")
        keys.append(f"s{i:02d}:-w-repo")
    d = _run_sessions(capsys, ",".join(keys))
    assert len(d["sessions"]) == 20, (
        f"CLI 只回了 {len(d['sessions'])} 条 —— 取数层多半被换成了走 iter_sessions")
    assert d["missing"] == []


def test_CLI_graft的两份点名都要给(home, capsys):
    """CLI 层的**② 不去重**。与底层 `test_不按sid去重_graft的两份都要给` 配对。

    `iter_sessions` 会按「新鲜度 + 是否主区」从同 sid 的两份里挑掉一份 —— 走那条路
    的偷懒实现，这里只会回一条，而且 `ok:true`、另一条被塞进 `missing` 报
    `not_found`。**协作层看到的是「事项卡片里少了一个会话」，没有任何报错。**
    """
    mk(home, "dup-1", proj="-w-repo")
    mk(home, "dup-1", proj="-w-repo-wt")
    d = _run_sessions(capsys, "dup-1:-w-repo,dup-1:-w-repo-wt")
    assert len(d["sessions"]) == 2, f"CLI 把 graft 的两份去重成了 {len(d['sessions'])} 条"
    assert {s["project_dir"] for s in d["sessions"]} == {"-w-repo", "-w-repo-wt"}
    assert d["missing"] == []


def test_CLI_返回顺序必须等于点单顺序(home, capsys):
    """CLI 层的 **③ 不按最终状态重排**。与底层 `test_顺序按调用方给的来` 配对。

    ## ⚠️ 这一格在第七轮独立复核之前是 **0 行为覆盖**，而全部重量都压在它身上

    本 PR 在第六轮把 4 处失效散文（README 中英各一、本文件纲领那张表、CLI docstring）
    全部改写成「不按最终状态重排」，又把 bypass 登记的判据词改成「重排」——
    **等于把承重墙挪到了三点差异里唯一没有行为闸的那根柱子上**。
    第七轮复核实测三种都很自然的写法，全都 557 全绿而交出乱序答案：

      · 结尾顺手加一行 `sort_sessions(found, "state")`
      · 开头顺手 `keys = list(set(keys))` 去重 —— **更坏**：`set` 顺序随
        `PYTHONHASHSEED` 变，同一份输入每次跑的顺序都不一样，照样全绿
      · 先 `iter_sessions(window_min=0, top=SEARCH_CAP)` 扫一遍、`missing` 再补一次 ——
        **恰好在 graft 那一对上错**（被去重挑掉的那份落到队尾），而 graft 正是 ② 的存在理由

    ## ⚠️【承重的是 `age_sec` 差，不是 graft 对、也不是「混状态」】

    上一版这里写「故意同时含 graft 对与混状态：少任何一样都漏掉上面某一种写法」——
    **两半都是假的，而且是会把人引向错误修法的那种假**（第八轮独立复核实测）：

      · **没有「混状态」**：这四条 `state` 全是 `PENDING`。`sort_sessions` 的键是
        `(_STATE_ORDER.get(state,9), 0 if awaiting_user else 1, -mtime)` ——
        前两格在这四条上恒等，**判别力 100% 来自 `-mtime`**，而 `mtime` 取自
        transcript 时间戳，完全由 `age_sec` 决定。
      · **graft 对零贡献**：把 `dup` 那一对换成两个互不相同的 sid（混龄保留），
        注入 (a)(b)(c) 三发照样全红。
      · 照上一版那句话去「简化」夹具（把四个 `age_sec` 统一成 60）**其余一字不动**
        ⇒ 注入 (a) 从「1 failed」变成 **49 passed**。说明书正好在教人怎么弄坏它。

    ⇒ 所以下面先有一条**夹具自检**：mtime 至少要有两个不同值。
    散文会腐烂，这行断言不会 —— 谁把 `age_sec` 拉平，谁当场红。
    （graft 对留着是有理由的：它让本条同时覆盖注入 (c) 那种「被去重挑掉的那份落到
    队尾」的形态，只是**它不是顺序判别力的来源**。别把「有用」和「承重」混为一谈。）

    ⚠️ 失效时的表现是 `ok:true` / `missing:[]` / 条数也对 —— **只有顺序错**，
    协作层按自己的展示顺序点单，拿回来的卡片顺序被打乱，没有任何报错。
    """
    mk(home, "dup", proj="-w-repo", age_sec=99999)      # graft 对的旧那份
    mk(home, "dup", proj="-w-repo-wt", age_sec=60)      # graft 对的新那份
    mk(home, "fresh", proj="-w-repo", age_sec=60)
    mk(home, "stale", proj="-w-repo", age_sec=99999)
    # 故意点一个「按状态/新鲜度排过就会变」的顺序：老的在前、新的夹在中间
    want = [("stale", "-w-repo"), ("dup", "-w-repo-wt"),
            ("fresh", "-w-repo"), ("dup", "-w-repo")]
    d = _run_sessions(capsys, ",".join(f"{s}:{p}" for s, p in want))
    # ⭐ 夹具自检（必须排在真断言之前）：mtime 有两个以上不同值，排序才可能改变顺序。
    #    拉平了的话任何稳定排序都是 no-op，本条就成了恒绿空壳而没人知道。
    assert len({s["mtime"] for s in d["sessions"]}) >= 2, (
        "夹具退化：四条会话 mtime 全同 ⇒ 任何稳定排序都是 no-op，本条已成恒绿空壳。"
        "承重的是 `age_sec` 差，别把它统一掉。")
    got = [(s["session_id"], s["project_dir"]) for s in d["sessions"]]
    assert got == want, (
        f"返回顺序与点单顺序不一致。\n  点单：{want}\n  返回：{got}\n"
        "  ⇒ 取数路径多半踩了 finalize / sort_sessions，或者对 keys 做了去重。")
    assert d["missing"] == []


def test_CLI_四种reason一个都不许糊成notfound(home, capsys):
    """CLI 层的 **reason 四态**。与底层 `test_三种reason互不混淆` 配对，另加 `bad_key`。

    ⚠️ `bad_key` **只在这条路径上出现**（见 `session_state.sessions_by_key` 的 docstring）——
    走 `--json` 的调用方永远见不到它，所以它在 CLI 层没有覆盖 = 完全没有覆盖。

    任何「先拿全量再过滤」的偷懒实现都会把四态压成一种 `not_found`：
    归档的说成不存在、越界的说成不存在 —— 而「你点的这个键越界了」恰恰是最需要
    被下游看见的那一类，糊成 `not_found` 之后调用方只会以为自己打错了 id。
    """
    mk(home, "ok1")
    mk(home, "shell-1", empty=True)
    mk(home, "gone-1", age_sec=99999)
    st.trash_session("gone-1", "-w-repo")
    d = _run_sessions(
        capsys, "ok1:-w-repo,shell-1:-w-repo,gone-1:-w-repo,查无此人:-w-repo,越界:/etc")
    assert [s["session_id"] for s in d["sessions"]] == ["ok1"]
    assert {m["session_id"]: m["reason"] for m in d["missing"]} == {
        "shell-1": "empty", "gone-1": "trashed",
        "查无此人": "not_found", "越界": "bad_key"}


def test_CLI_idle参数必须透传下去(home, capsys, monkeypatch):
    """`--idle` 不能在 CLI 这一层被丢掉。

    ⚠️【2026-09-23 第七轮复核补，】这一格原先**零覆盖**，而且是个很典型的形状：
    全部 CLI 测试都走 `_run_sessions(...)` → `_manage_sessions(spec, **30**)`，
    而 `sessions_by_key` 的默认值**恰好也是 30** ⇒ 把 `sessions_by_key(keys, idle_min)`
    写成 `sessions_by_key(keys)`，整棵树全绿（实测）。
    协作层传 `--idle=5` 会静默拿到 30 分钟口径的 IDLE 判定。

    ⇒ 通则：**夹具值与默认值撞上时，那一格等于没测。** 所以这里故意用 7，不用 30。

    ## ⚠️【上一版只守住两个消费者里的一个，第八轮复核逮到】

    `idle_min` 在 `_manage_sessions` 里有**两个**下游，上一版只观察了第一个：

      · `sessions_by_key(keys, idle_min)` —— 决定 `empty` / `trashed` / IDLE 判定
      · `_enrich_teammates(found, idle_min)` —— **原先无人守**。它往下传到
        `_count_running_teammates(sub_dir, idle_min)`，决定 `teammates_running`，
        进而决定 TAKEOVER → RUN 的上卷。

    实测把第二个写成 `_enrich_teammates(found, 30)`（硬编码，丢掉 `idle_min`）
    ⇒ **整棵树 561 全绿**。而那正是本条 docstring 第一句描述的那个故障，
    只是发生在它下面 6 行 —— 测试名与首句都是「`--idle` 不能在 CLI 这一层被丢掉」
    这种**整句覆盖的口吻**，射程却只有一格。⇒ 两个下游一起观察。
    """
    import session_board as sb
    seen, seen_te = [], []
    real = st.sessions_by_key
    monkeypatch.setattr(
        sb, "sessions_by_key",
        lambda keys, idle_min=30: (seen.append(idle_min), real(keys, idle_min))[1])
    # `_enrich_teammates` 是副作用式调用（不接返回值），桩回 None 不影响本条。
    monkeypatch.setattr(
        sb, "_enrich_teammates", lambda rows, idle_min: seen_te.append(idle_min))
    mk(home, "s1")
    sb._manage_sessions("s1:-w-repo", 7)
    capsys.readouterr()
    assert seen == [7], f"--idle 没有透传到取数层 sessions_by_key：收到 {seen}，期望 [7]"
    assert seen_te == [7], (
        f"--idle 没有透传到 _enrich_teammates：收到 {seen_te}，期望 [7]。"
        "队友活跃度会按 30 分钟口径算，TAKEOVER→RUN 的上卷跟着错。")


# `_classify` 里**看 `idle_min`** 的三条分支，各配一个末项形态。
# ⚠️ 这三条是 `STALLED if idle else RUN`；其余分支（assistant+text、交互式工具、
#    user+纯文本、本地命令回显）**不看 mtime**，拿它们验 idle 是零判别力。
_IDLE_SENSITIVE_SHAPES = {
    # 末项是工具结果 —— 你回了工具输出、agent 该接着跑
    "user+tool_result": {
        "type": "user", "message": {
            "role": "user", "content": [{"type": "tool_result", "content": "ok"}]}},
    # 末项是普通工具调用 —— agent 发起了工具、还没等到结果（崩在这儿最常见之一）
    # ⚠️ name 必须**不在** INTERACTIVE_TOOLS 里，否则走的是「不看 mtime」的 TAKEOVER 分支
    "assistant+tool_use": {
        "type": "assistant", "message": {
            "role": "assistant",
            "content": [{"type": "tool_use", "name": "Bash", "input": {}}]}},
    # 末项是思考块 —— agent 正在生成（崩在这儿是另一种最常见）
    "assistant+thinking": {
        "type": "assistant", "message": {
            "role": "assistant",
            "content": [{"type": "thinking", "thinking": "嗯"}]}},
}


def _mk_shape(home, sid: str, shape: str, proj: str = "-w-repo", *, age_sec: float):
    """造一条末项形态为 `shape` 的 transcript（`shape` 取自 `_IDLE_SENSITIVE_SHAPES`）。

    `mk()` 造的是 `user` + 纯文本 ⇒ 落到 `_classify` 最后那条 `PENDING`，
    **对 `idle_min` 完全不敏感** ⇒ 拿它验 idle 是零判别力。
    """
    rec = dict(_IDLE_SENSITIVE_SHAPES[shape])
    d = home / proj
    d.mkdir(exist_ok=True)
    p = d / f"{sid}.jsonl"
    when = time.time() - age_sec
    rec["sessionId"] = sid
    rec["cwd"] = "/w/repo"
    rec["timestamp"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(when))
    p.write_text(json.dumps(rec) + "\n", encoding="utf-8")
    os.utime(p, (when, when))
    return p


def _mk_tool_result(home, sid: str, proj: str = "-w-repo", *, age_sec: float):
    """`_mk_shape(..., "user+tool_result")` 的简写，给只需要一种形态的用例用。"""
    return _mk_shape(home, sid, "user+tool_result", proj, age_sec=age_sec)


@pytest.mark.parametrize("shape", sorted(_IDLE_SENSITIVE_SHAPES))
def test_idle_min要真的影响state_三条分支都要覆盖(home, shape):
    """⭐【2026-09-23 第十二轮独立复核补，】上一版只造了 `user+tool_result`
    一种夹具，而 `_classify` 里看 `idle_min` 的分支有**三条**。

    ## 另外两条此前是 0 覆盖，改成恒 RUN 整棵树 568 全绿

    ```diff
    - return _hit("assistant+thinking", STALLED if idle else RUN)
    + return _hit("assistant+thinking", RUN)
    ```
    ```diff
    - return _hit("assistant+tool_use+普通工具", STALLED if idle else RUN)
    + return _hit("assistant+tool_use+普通工具", RUN)
    ```

    **两发都是 568 passed。**

    ## 为什么真会有人这么写

    紧挨着的两条分支**本来就是无条件返回**，分支名里直接带着「（不看mtime）」；
    而 thinking 那条的注释原话是「agent 正在生成回应，未停下。**当作 RUN（在跑）**」——
    照着这句把三元式「简化」掉，是最典型的「读注释写代码」。

    `_selftest_explain` 那 8 条用例只比对**分支名**与 trace 一致性，
    **从不断言返回的 state 是 RUN 还是 STALLED**（thinking 那条甚至只喂过 `now`
    一个 mtime，从没喂过陈旧的）⇒ 给不出任何判别力。

    ## 用户可见后果：红灯那条路被整个掐断

    `eeg_reclassify` 的规则是 `if state == STALLED: state = INTERRUPTED`，
    而 `RUN + pid=0` **有意维持 RUN**。所以恒 RUN 之后：

    | | 原版 | 注入版 |
    |---|---|---|
    | 崩在 thinking / 工具调用途中的会话 | INTERRUPTED（红「已中断」） | **RUN（绿着转圈，永远）** |

    而末项是 `thinking` 或「还没等到 `tool_result` 的 `tool_use`」**恰恰是最常见的
    两种崩法**。不折叠、不沉底、无任何报错 —— 又是假绿方向。

    ⇒ 三条分支各造一个夹具，参数化跑。
    """
    _mk_shape(home, "s1", shape, age_sec=600)     # 10 分钟没动

    found5, _ = st.sessions_by_key([("s1", "-w-repo")], 5)
    found30, _ = st.sessions_by_key([("s1", "-w-repo")], 30)
    assert len(found5) == 1 and len(found30) == 1, f"{shape} 的夹具没造出来"
    got5 = found5[0].as_dict()["state"]
    got30 = found30[0].as_dict()["state"]

    # ⭐ 夹具自检：这条分支必须真的看 mtime，否则本参数等于没测
    assert got5 != got30, (
        f"{shape}：idle=5 与 idle=30 给出同一个 state（{got5}）—— "
        f"要么这条分支不再看 mtime，要么 age_sec 没落在两者之间（当前 600 秒）")

    assert (got5, got30) == (st.STALLED, st.RUN), (
        f"{shape}：期望 (STALLED, RUN)，实得 ({got5}, {got30})。"
        "`STALLED if idle else RUN` 多半被「简化」成了恒 RUN —— "
        "后果是崩在这个形态上的会话永远绿着（STALLED 才会被改判成 INTERRUPTED）")


def test_idle_min要真的影响state不是只被传下去(home):
    """⭐【2026-09-23 第十一轮独立复核补，】`idle_min` 的传递链有**三跳**，
    上面那条只守住中间一跳。

    ## 链条与此前的覆盖情况

    ```
      main() --idle=N ──①──> _manage_sessions(spec, N)
                        ──②──> sessions_by_key(keys, N) ← 上面那条守的是这里
                        ──③──> scan_session(path, N) ← 没人守
                                   └─> _classify(rec, mtime, N) → STALLED / RUN
    ```

    第七、八轮把闸补在**出参**上（打桩观察下游收到了什么数），那只能证明
    「参数递出去了」，证明不了「递到底了」。实测把 `sessions_by_key` 里那行
    `info = scan_session(path, idle_min)` 改成 `scan_session(path)`
    ⇒ **整棵树 563 全绿**。

    ## 为什么全绿：两个 30 撞上了

    `sessions_by_key(keys, idle_min=30)` 与 `scan_session(path, idle_min=30)`
    的默认值**恰好相同** ⇒ 丢掉实参跟传对了一模一样。
    这正是上面那条 docstring 自己写下的通则：
    **夹具值与默认值撞上时，那一格等于没测** —— 而全仓 25 个 `sessions_by_key`
    调用点里，在这条之前**没有任何一处传过非默认的 `idle_min`**。

    ## 用户可见后果

    协作层传 `--idle=5`、会话已经 10 分钟没动：

    | | 原版 | 丢掉实参 |
    |---|---|---|
    | `state` | `STALLED` | **`RUN`** |

    **一个已经卡住 10 分钟的会话在卡片上绿着转圈**，`ok:true`、无任何报错。
    这正是本仓最痛恨的「假绿」方向。

    ⇒ 所以这一条**不打桩**，直接拿 `state` 说话：桩观察参数只能守一跳，
    而断言最终状态是对整条链的端到端判据。
    """
    _mk_tool_result(home, "s1", age_sec=600)     # 10 分钟没动

    found5, _ = st.sessions_by_key([("s1", "-w-repo")], 5)
    found30, _ = st.sessions_by_key([("s1", "-w-repo")], 30)
    assert len(found5) == 1 and len(found30) == 1, "夹具没造出来"
    got5 = found5[0].as_dict()["state"]
    got30 = found30[0].as_dict()["state"]

    # ⭐ 夹具自检：两个口径必须给出**不同**的答案，否则本条恒绿。
    #    （age_sec 必须落在 5 分钟与 30 分钟之间；一旦有人「顺手」把它改成 60 秒
    #     或 3 天，两边就一样了，这条立刻退化成空壳而不会报错。）
    assert got5 != got30, (
        f"夹具退化：idle=5 与 idle=30 给出同一个 state（{got5}）—— "
        f"age_sec 必须落在两者之间（当前 600 秒）")

    assert got5 == st.STALLED, (
        f"idle_min=5 + 已静默 10 分钟，state 应为 STALLED，实为 {got5} —— "
        "`idle_min` 多半没有传到 `scan_session`/`_classify`（链条第 ③ 跳断了）")
    assert got30 == st.RUN, (
        f"idle_min=30 + 只静默 10 分钟，state 应为 RUN，实为 {got30}")


# 【2026-09-29 随 main 的 换表】默认模型名改成新价目表里**真实存在**的那个。
# 原先那个 `claude-opus-4-1` 已不在表内，会静默落 fallback（单价只有 3/15），
# 于是「cheap」那条会话的金额被 round 成 $0.00，夹具自检当场判本条退化成空壳。
# ⇒ 测试夹具不该依赖 fallback 价：那条路存在的意义是「认不出的模型也别崩」，
#   拿它当基准等于把一个兜底行为钉成契约。
def _add_usage(home, sid, proj="-w-repo", *, model="claude-opus-5",
               i=0, o=0, cw=0, cr=0, rid="r1"):
    """往 `mk()` 造好的 transcript 追加一条带 usage 的 assistant 记录。

    ⚠️ `mk()` 只写一条 user 消息 ⇒ 造出来的会话 `cost_usd` 恒 0，
    **而 0 == 0 对「每条的钱是不是它自己的」这个问题没有判别力**。
    要验费用那一半，夹具必须造出两个**互不相同且非零**的金额。
    """
    p = home / proj / f"{sid}.jsonl"
    with open(p, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({
            "type": "assistant", "requestId": rid,
            "timestamp": "2026-09-11T00:00:00.000Z",
            "message": {"role": "assistant", "model": model,
                        "usage": {"input_tokens": i, "output_tokens": o,
                                  "cache_creation_input_tokens": cw,
                                  "cache_read_input_tokens": cr}}}) + "\n")


def test_CLI_每条会话的cost_usd是它自己的不是总额(home, capsys):
    """⭐ **费用那一半在 CLI 层的第一条行为闸**。

    ## 这一格此前是 0 覆盖，而它输出的是**钱**

    `test_sessions_cost.py` 那 26 条全是 `system_metrics` 的单元测试，
    **一条都不经过 `_manage_sessions`**；而本文件（CLI 契约那个文件）在这条之前
    **整个文件没出现过 `cost_usd` / `total` / `cost_meta`**。契约与实现之间那一段没有闸。

    第九轮实测两发注入，**都是整棵树 561 全绿**：

      · 把整块费用逻辑摘掉（`cost_usd` 恒 0、不再吐 `total` / `cost_meta`）
      · 把每条会话的 `cost_usd` 写成**整批总额**（`est["per"][key]` → `est["total"]`，
        一个很自然的 copy/paste）

    后者的用户可见后果：5 个各 $0.10 的会话，**每张卡片都显示 $0.50**，
    界面上一求和是 $2.50 —— 真实值的 5 倍，而且 `ok:true`、没有任何报错。

    ⚠️ 这和本 PR 第六、七轮已经认定必修并真的修了的那个缺陷**是同一个形状**
    （守卫全长在底层函数、CLI 层是 0）—— 只是那次在 `sessions_by_key` 那一半，
    这次在同一个函数体里紧挨着的费用那一半。**同一个教训在同一个函数里犯了两次。**

    ## ⛔⛔ 点单顺序必须与「字典序」不同 —— 别把它「整理」成升序

    【2026-09-23 第十一轮独立复核，】上一版点的是 `cheap,pricey`，
    而 `est["per"]` 是按 `(project_dir, session_id)` **字典序**建的
    （`estimate_sessions_usage` 里 `sorted(keyset, key=lambda k: (k[1], k[0]))`），
    `found` 则是**点单顺序** —— 两者恰好一致，于是下面这个很自然的「简化」
    （既然是两条平行序列，何必再查一次字典）：

    ```diff
    - for s in found:
    + for s, bucket in zip(found, est["per"].values()):
             d = s.as_dict()
    - d["cost_usd"] = est["per"][(s.session_id, s.project_dir)]["cost_usd"]
    + d["cost_usd"] = bucket["cost_usd"]
    ```

    **整棵树 563 全绿**，而两张卡片的钱**整个对调**：点单顺序是 `zzz`（$0.01）、
    `aaa`（$0.73），界面上显示成 `zzz` $0.73、`aaa` $0.01。`total` 仍然正确、
    条数也对、`ok:true` —— **只有「谁花了多少」是错的**，会话越多错得越乱
    （字典序 vs 点单序的一个置换）。

    ⇒ 现在点的是 **`pricey` 在前、`cheap` 在后**（与字典序相反）。
    这一个字的改动让上面那发注入当场红在夹具自检那一行。
    **谁要是把它"整理"回字母升序，这条就退回恒绿空壳，而且不会报错。**
    """
    import system_metrics as sm
    mk(home, "cheap")
    _add_usage(home, "cheap", i=1000, o=100, rid="r-cheap")
    mk(home, "pricey")
    _add_usage(home, "pricey", i=100000, o=10000, cw=5000, rid="r-pricey")
    # ⛔ 顺序有意与 (project_dir, session_id) 字典序**相反**，理由见上方 docstring 末节。
    d = _run_sessions(capsys, "pricey:-w-repo,cheap:-w-repo")
    got = {s["session_id"]: s["cost_usd"] for s in d["sessions"]}

    # ⭐ 夹具自检：两个金额必须非零且互不相同，否则「是自己的还是总额」无从分辨
    assert got["cheap"] > 0 and got["pricey"] > got["cheap"], (
        f"夹具退化：两条会话的金额没拉开（{got}），本条已成恒绿空壳")

    # 每条必须等于**单独**算它一个时的结果 —— 这一条直接杀死「写成总额」
    for sid in ("cheap", "pricey"):
        alone = sm.estimate_sessions_usage(
            [(sid, "-w-repo")])["per"][(sid, "-w-repo")]["cost_usd"]
        assert got[sid] == alone, (
            f"`{sid}` 的 cost_usd={got[sid]}，单独算却是 {alone} —— "
            "多半把 `est['per'][key]` 写成了 `est['total']`")

    # ⛔【2026-09-23 撤掉一条钉反了的断言，】上一版这里写的是
    #    `assert abs(d["total"]["cost_usd"] - (got["cheap"] + got["pricey"])) < 1e-9`
    #    并配注释「`total` 是两条之和」。**那与 README §4.5 的 SSOT 直接打架**：
    #      > per-session 与 `total` 是两次独立取整，`round(a)+round(b) ≠ round(a+b)`。
    #      > 实测反例：300 个会话各花 $0.004，**各条之和 = $0.00 而 `total` = $1.20**。
    #      > **别拿 `sum(cost_usd) == total` 去对账** …… 按各条之和报会**少报一整笔钱**。
    #    它当时绿纯属夹具凑巧（$0.01 + $0.76 恰好等于 total）。第十轮实测：把 CLI 的
    #    `total` 换成各条之和 ⇒ **整棵树 562 全绿**，端到端 300 个会话报出 $0.00
    #    而真实 $1.20。⇒ **那是这一层 `total` 的唯一守卫，而它守反了方向。**
    #    正确的形态化判据在 `test_CLI_total不是各条之和_小额会话形态`。
    #    这里只留一条弱下界：`total` 不许比各条之和低出取整误差以外。
    #    ⛔【2026-10-02 订正】原写「取整只会把 per 抹小」、断言 `total >= 各条之和`——
    #    **错的**：四舍五入也会把 per 进上去。K 从 0.97 改 0.93 后本夹具 cheap 是
    #    $0.006975 → 0.01、pricey $0.7266 → 0.73，各条之和 0.74，total $0.7335 → 0.73。
    #    误差上界是 README 写的 `$0.005 × 会话数`，下界照它放宽。（10-31 K 改 0.99，
    #    这几个数跟着变，判据不变。）
    assert d["total"]["cost_usd"] >= sum(got.values()) - 0.005 * len(got) - 1e-9

    # `cost_meta` 一项都不能省 —— 少了 `estimate` 那一项，界面上就没人说得清
    # 「这是估算不是账单」（README 把这条写成了消费方的义务）
    assert set(d["cost_meta"]) >= {
        "estimate", "cost_k", "cost_k_measured", "price_table_updated", "note"}
    assert d["cost_meta"]["estimate"] is True


def test_CLI_total不是各条之和_小额会话形态(home, capsys):
    """⛔ **别拿 `sum(cost_usd) == total` 去对账** —— README §4.5 的原话。

    per-session 与 `total` 是**两次独立取整**，`round(a)+round(b) ≠ round(a+b)`。
    在「一堆小额会话」这个**最常见**的形态上，每条各自舍成 `$0.00`，而 `total` 是实数。
    **按各条之和报 = 少报一整笔钱。**

    ## ⚠️ 这条是第十轮独立复核逼出来的，而被它替下去的判据是第九轮亲手写反的

    第九轮给 CLI 层的 `total` 补了它的**第一条、也是唯一一条**断言，写的却是
    `total == cheap + pricey` —— 正是 SSOT 明令禁止的那个对账式。它当时绿纯属夹具凑巧
    （$0.01 + $0.76 恰好等于 total）。实测：把 CLI 的 `total` 换成各条之和
    ⇒ **整棵树 562 全绿**，端到端 300 个会话报出 **$0.00 而真实 $1.20**、`ok:true` 无报错。

    ⚠️ 更坏的是它**会把人引向错误修法**：哪天夹具金额一动或 K 一调，那条断言就红，
    而它指向的「修法」恰恰是 README 说会少报一整笔钱的那一个。
    `test_sessions_cost.py::test_F2` 兜不住 —— 它测的是 `estimate_sessions_usage()`
    这个函数，**不经过 `_manage_sessions`**（实测：注入后 `test_F2` 绿）。

    ⇒ 所以这一条把 `test_F2` 那个形态**驱到 CLI 上**：这才是那道闸该待的地方。
    """
    n = 60
    keys = []
    for i in range(n):
        sid = f"tiny{i:03d}"
        mk(home, sid)
        _add_usage(home, sid, i=825, rid=f"r{i}")   # 825 tok × opus × K ≈ $0.004
        keys.append(f"{sid}:-w-repo")
    d = _run_sessions(capsys, ",".join(keys))
    per = [s["cost_usd"] for s in d["sessions"]]
    # ⭐ 夹具自检：这些会话必须各自小到舍成 $0.00，否则本条形态不成立、判别力归零
    assert len(per) == n and sum(per) == 0.0, (
        f"夹具退化：{n} 条小额会话应各自舍成 $0.00，实为 {sorted(set(per))}")
    assert d["total"]["cost_usd"] > 0, (
        f"各条之和是 $0.00 而 total 也是 $0.00 —— total 多半被算成了各条之和。"
        f"README §4.5：这会少报一整笔钱（实测 300 条时真实值是 $1.20）。")


def test_CLI_输出形状(home, capsys):
    mk(home, "s1")
    d = _run_sessions(capsys, "s1:-w-repo,查无此人:-w-repo")
    assert d["ok"] is True and d["error"] is None
    # ⚠️【2026-09-23 补上费用那三个，】原先只列了前四个，而这是**超集判据**
    # （`>=`）—— 少了 `total` / `cost_meta` 它一声不吭，而下面那个 for 循环又逐个列了
    # 六个归属字段，读的人会以为形状已经钉全了。第九轮复核逮到。
    assert set(d) >= {"ok", "error", "sessions", "missing", "total", "cost_meta"}
    assert "cost_usd" in d["sessions"][0]
    assert d["missing"][0]["reason"] == "not_found"
    # 【0.65.0】原先这里还逐个断言六个归属字段（事项id、事项名、
    # `work_from` / `work_by` / `needs_review_score` / `review_gate`）就算没归属也要在；
    # 事项归属 work index 整套删除，`SessionInfo` 不再有这六个字段，这一段随之移除。
    for k in ("work_id", "work_title", "work_from", "work_by",
              "needs_review_score", "review_gate"):
        assert k not in d["sessions"][0], f"已删除的归属字段 {k} 又出现了"


def test_CLI_坏片段整批拒绝而不是按残片取数(home, capsys):
    """⚠️ **这条曾经断言的是相反的事(坏片段记进 missing、其余照常返回),
    是独立对抗复核之后有意翻过来的,别当回归改回去。**

    翻的理由见下一条:残片可能**恰好命中另一个真实目录**,于是调用方点了 A、
    拿回一个长得很像的 B 且 `ok:true`。参数拼坏了就该整批红 —— 这与
    「找不到的进 missing、不整批失败」不冲突:后者讲的是**数据状态**,
    前者是**调用方 bug**。
    """
    mk(home, "s1")
    d = _run_sessions(capsys, "s1:-w-repo,没有冒号")
    assert d["ok"] is False
    assert "sessions" not in d, "参数坏了就不该交出任何数据"
    assert {"session_id": "没有冒号", "project_dir": "", "reason": "bad_key"} in d["missing"]


def test_CLI_含逗号的目录名不许静默取回另一个目录(home, capsys):
    """⭐⭐ **本组最重要的一条。** 独立对抗复核实测出来的:

        目录 `proj,with,comma` 与目录 `proj` 同时存在,两边都有会话 `target`
        --sessions="target:proj,with,comma"
          → 逗号切碎 → 返回了 **`proj` 目录里那条**(完全不同的另一个会话),`ok:true`

    这不是「取不到」,是**取回了错的东西且不报错** —— 严重得多。
    (project_dir 的 slug 规则只换 `/` 和 `.`,逗号原样保留,所以是真实可能的输入。)

    上一版代码注释声称「逗号安全性由 事项索引的入口校验 的入口校验保证」,
    **那句话是错的** —— `--sessions` 接受任意键,根本不经过那道校验。
    """
    mk(home, "target", proj="proj")                    # 陷阱:同名前缀目录
    mk(home, "target", proj="proj,with,comma")         # 调用方真正想要的
    d = _run_sessions(capsys, "target:proj,with,comma")
    assert d["ok"] is False, "宁可整批红,也不能交出 `proj` 目录里那条"
    assert "sessions" not in d


def test_CLI_进程与队友字段也要回填(home, capsys, monkeypatch):
    """⚠️ 补一个独立复核指出的覆盖盲区:**把 `_enrich_proc` / `_enrich_teammates`
    两行一起删掉,原来那 23 条全绿。**

    `--sessions` 不走 `finalize_snapshot()`,这三个回填全得自己调 —— 而原来只有
    事项归属回填函数 那行有断言盯着（0.65.0起它已删，剩下两个回填）。删掉另外两行,协作层拿到的每条会话
    pid / 内存 / 队友数全是默认值,看着像「所有会话都没在跑」。

    这里不断言具体数值(CI 上没有真进程),只断言**回填函数确实被调到了**
    以及**调用时带了什么参数**。

    ## ⛔【2026-09-23 第十二轮复核，】桩的签名不许带默认值

    上一版的桩是 `lambda rows, cpu_sample_sec=0.0: called.append("proc")` ——
    **桩自己的默认值把这个 kwarg 藏掉了**，于是「传了 1.0」和「压根没传」
    在它眼里一模一样。实测：

    ```diff
    - _enrich_proc(found, cpu_sample_sec=_ONESHOT_CPU_SAMPLE_SEC)
    + _enrich_proc(found)
    ```
    ⇒ **整棵树 568 全绿**。而这一刀很顺手：`_enrich_proc` 本身就有默认值，
    同一个文件 830 行处就写着 `_enrich_proc(sessions, cpu_sample_sec=0.0)`，
    「跟隔壁统一一下 / 默认就是 0，传它干嘛」。

    后果不是「少采一次样」而是**这个字段被静默关掉**：`cpu_sample_sec=0` 走的是
    「跨调用差分」那一支，靠模块级 `_CPU_PREV` 做基线；而 `--sessions` 是**一次性
    命令**，每次都是全新进程、`_CPU_PREV` 恒为空 ⇒ `cpu_pct = None`。
    协作层每张卡片的 CPU **永远是 `null`**（界面显 `…`），所有会话、每一次，
    `ok:true` 无任何报错。`--json` / `--watch` 两条路都不受影响 ⇒ **对拍也发现不了**。

    ⇒ 第八轮「桩要记调用」那条通则，射程从「有没有调」扩到「**带了什么参数**」：
    **桩的签名一律不给默认值**，缺参数就让它 TypeError。

    ## ⚠️ 判据是「>0」而不是「== _ONESHOT_CPU_SAMPLE_SEC」，有两个理由

    ① **不引用别的模块的私名。** 断言 `== sb._ONESHOT_CPU_SAMPLE_SEC` 会让
       `test_eeg_boundary_gate` 那张只减不增的白名单多一条（实测当场红）——
       而这一条**完全可以不欠**。
    ② **对准后果，不对准实现。** 真正会伤到用户的是「传 0」这件事本身
       （0 ⇒ 走跨调用差分 ⇒ 一次性命令没有基线 ⇒ CPU 永远 null），
       而不是「传的不是那个常量」。哪天实测把采样窗从 1.0 调到 2.0，
       钉常量的写法会**假红**，钉 `>0` 的不会。
    """
    import session_board as sb
    mk(home, "s1")
    called = []
    # ⛔ 两个桩都**不给默认值** —— 少传一个参数就 TypeError，而不是被默默吃掉
    monkeypatch.setattr(sb, "_enrich_proc",
                        lambda rows, cpu_sample_sec: called.append(("proc", cpu_sample_sec)))
    monkeypatch.setattr(sb, "_enrich_teammates",
                        lambda rows, idle: called.append(("teammates", idle)))
    _run_sessions(capsys, "s1:-w-repo")
    assert [c[0] for c in called] == ["proc", "teammates"], (
        f"取数路径漏了回填,实得 {called} —— 协作层会看到一堆默认值")
    assert called[0][1] > 0, (
        f"`_enrich_proc` 收到 cpu_sample_sec={called[0][1]} —— 必须是**正数**。"
        "给 0 走的是跨调用差分那一支，靠模块级 `_CPU_PREV` 做基线；而 `--sessions` "
        "是一次性命令，每次都是全新进程、基线恒空 ⇒ 每张卡片的 CPU 永远是 null，"
        "所有会话、每一次，ok:true 无报错。")


def test_CLI_全空的spec报错而不是回空成功(home, capsys):
    """回 `ok:true, sessions:[]` 的话,调用方分不清"这个事项没有会话"
    和"我的参数拼错了"。

    ⚠️【2026-09-23 第十一轮复核，】**这条守在故障发生的那一层下面。**
    它直调 `_manage_sessions("")`，而真正会出事的是 `main()` 里那行分发
    （`if args.sessions is not None`）—— 那一跳此前整行零覆盖。
    端到端那一条在 `test_main_空sessions不许掉进看板渲染分支`。
    """
    import session_board as sb
    rc = sb._manage_sessions("", 30)
    d = json.loads(capsys.readouterr().out)
    assert rc != 0 and d["ok"] is False


# —— ⭐ main() 的分发：第十一轮独立复核逮到的整行零覆盖 ——

def _run_main(capsys, monkeypatch, *argv: str) -> "tuple[int, str]":
    """走真正的 `main()`（而不是直调 `_manage_sessions`），拿回 `(rc, stdout)`。

    ⚠️ 全部 CLI 测试此前都从 `_manage_sessions(spec, 30)` 进，
    `test_subprocess_isolation.py` 起的子进程也只跑 `--selftest` / 裸命令 / `--json`
    ⇒ **`main()` 里那几行 `--sessions` / `--set-work` / `--list-works` /
    `--rebuild-works` 的分发，没有任何测试经过**
    （0.65.0 起后三个随事项归属 work index 整套删除，只剩 `--sessions`）。
    起子进程太慢也太脆，monkeypatch `sys.argv` 就够。
    """
    import session_board as sb
    monkeypatch.setattr(sys, "argv", ["session_board.py", *argv])
    rc = sb.main()
    return rc, capsys.readouterr().out


# `main()` 里**必须**用 `is not None` 分发的取值型 flag。
#
# ⚠️ 这是一张**棘轮表**：只许加不许减。每一项都对应一行「空串 / 0 是合法输入」的
#    分发，写成真值判断就会让它静默掉进看板渲染分支。
#    清单本身由 `test_main_取值型分发一律用is_not_None` 用 AST 实扫核对。
_MUST_COMPARE_TO_NONE = {
    "sessions":       "--sessions=",        # 空串：扩展侧从变量拼参数拼出来的
    # 【0.65.0删 设归属、重建索引、归属id 三项】
    #  事项归属 work index 整套删除（`--set-work` / `--rebuild-works` / `--work-id` 都没了），
    #  表项跟着功能走：减的理由是「那一行已经不存在」，不是「那一行不再需要身份比较」。
    "trash_stale":    "--trash-stale=0",    # ⚠️ 0 是**合法值**（dry-run 预览全部），而 0 falsy
    "reorder_groups": "--reorder-groups=",  # 空串 = 清空排序，是合法输入
    # 【历史，第十三轮复核补的那一项 `work_id` 已随 0.65.0 删除】它**不在 `main()` 里**，在
    #  设事项归属的入口函数，方向是反的（`if args.work_id is None: 报错`），是当年全文件
    #  唯一一处线外的同形状判据——「先数全文件有几处，再画作用域」那条规矩由它而来，
    #  规矩留着，靶子没了。
}


# —— ⭐ 「CLI flag 的值必须一路流到底」：参数名 → 它在两道结构闸里的期望 ——
#
# ⚠️【2026-09-24 第十五轮之后参数化，】原先 `idle_min` 那两条闸是写死的。
#    给 `--sort` 补同样的闸时，本可以照抄一份 —— 但**「同一形状有 N 处」正是这个
#    PR 被逮了四次的那个病**，再复制一份就是第五次。改成一张表 + 参数化。
#
# 每一项的三个字段：
#   flag   —— 对应的命令行 flag（只用于报错文案）
#   cli    —— `main()` 里调用「签名含该参数」的函数**名字集合**（钉身份不只钉数量）
#   fwd    —— 全仓「形参含该参数的函数体内，转发给另一个含该参数的函数」的处数
# 【2026-11-04， PR 1】`--facts` 那一路：`infos_from_facts` 收 `--idle` 与 `--sort`（idle 经 `info_from_facts`
# 到 `judge`，sort 到 `derive_all`）；`iter_sessions` 末尾的派生段抽成 `derive_all`，sort 多一跳到 `sort_sessions`。
_FLOW_PARAMS = {
    "idle_min": {
        "flag": "--idle",
        "cli": {"_manage_explain", "_manage_sessions", "iter_sessions", "_enrich_teammates"},
        "fwd": 18,  # 派单失败来源增加iter_sessions→dispatch_failure_infos→info_from_facts两跳，均原样传idle_min。
    },
    "sort": {
        "flag": "--sort",
        "cli": {"iter_sessions", "finalize_snapshot"},
        "fwd": 6,  # 新增finalize_values及sort_values两跳，仍逐跳核参数。
    },
}


@pytest.mark.parametrize("argv", [
    ("--sessions=",),
    # 【0.65.0删 `--set-work=` / `--rebuild-works=` 两条端到端：功能整套删除。】
    ("--trash-stale=0",),
    # ⛔ `--reorder-groups=` 不在端到端这一组：它会**落盘**（把分组顺序清空）。
    #    隔离 fixture 顶得住，但没必要 —— 它由下面那条 AST 哨兵覆盖。
], ids=lambda a: a[0])
def test_main_取值型flag传空值不许掉进看板渲染分支(home, capsys, monkeypatch, argv):
    """⭐【第十一轮补 `--sessions` 一行；第十二轮复核发现另外四行全裸，遂参数化，】

    ## 最自然的那一发退化

    同一个文件里 `--rename` / `--trash` 写的就是 `if args.rename or args.trash:`，
    照着抄一行是再自然不过的事：

    ```diff
    - if args.sessions is not None:
    + if args.sessions:
    ```

    （上表划掉的两行是 0.65.0 已删除的 `--set-work` / `--rebuild-works`，留作当年的事故记录。）

    第十一轮只钉住了 `--sessions` 那一行，而模块 docstring 的退化清单写成了
    「`main()` 分发写成 `if args.sessions:`」—— **读起来像这个形状已经收口了**。
    第十二轮实测：另外四行各注入一发，**全部 568 全绿**。

    ## 后果：JSON 消费方拿到一屏给人看的表格

    | 命令 | 原版 | 真值判断 |
    |---|---|---|
    | ~~`--set-work= --work-id=W1 …`~~ | `{"ok":false,"error":"session_id 为空"}` rc=1 | 看板表格 **rc=0** |
    | ~~`--rebuild-works=`~~ | `{"ok":false,"error":"文件不存在"}` rc=1 | 看板表格 **rc=0** |
    | `--trash-stale=0` | `{"ok":true,…,"candidates":[]}` rc=0 | 看板表格 rc=0 |
    | `--reorder-groups=` | `{"ok":true,"groups":[]}` rc=0 | 看板表格 rc=0 |

    协作层以为自己在写归属 / 重建索引 / 预览归档，拿回来的是一张给人看的表格
    且 `ok` —— `JSON.parse` 当场炸，或更糟：被 `catch` 接住变成「这个事项没有会话」。

    ⚠️ **`--trash-stale=0` 那条最毒**：`0` 是完全合法的值（dry-run 预览「所有会话」），
    不是拼参数拼坏的意外，而 `0` 恰好 falsy。

    ⚠️ 紧挨着这批分发的代码注释**已经把这个事故写明白了**（「扩展侧从变量拼参数，
    拼出空串完全可能」「新命令不继承这个弱点」）—— **散文全对，底下当时只有一根柱子。**

    ## 判据：只断言「输出是 JSON」

    各 flag 的空值语义不同（两个报错、两个成功），但**共同的契约是「回 JSON」**。
    掉进看板渲染分支就会打出表格 ⇒ `json.loads` 当场炸。
    """
    rc, out = _run_main(capsys, monkeypatch, *argv)
    try:
        d = json.loads(out)
    except json.JSONDecodeError:
        raise AssertionError(
            f"`{' '.join(argv)}` 掉进了看板渲染分支（输出不是 JSON，rc={rc}）—— "
            f"分发判据多半从 `is not None` 退成了真值判断。输出开头：{out[:120]!r}")
    assert isinstance(d, dict) and "ok" in d, f"输出不是命令型 JSON：{d!r}"


def test_main_取值型分发一律用is_not_None(home):
    """⭐【第十二轮补，第十三轮扩大扫描面并放宽判据方向，】
    上面那条是**行为闸**（一个 flag 一条），这条是**结构闸**：扫 AST 把整批钉死。

    两条一起才够：行为闸证明「今天这几行是对的」，结构闸挡住「明天删掉一行」——
    因为上面那张参数表如果有人顺手删一行，**测试会变少但不会变红**
    （闸挡得住「测试失败」，挡不住「测试被抽走」；pytest 下限那道闸是兜底，
    但它只看总数，加一条减一条就抵消了）。

    ## ⚠️⚠️ 第十三轮改了两处，两处都是上一版自己画出来的线

    ### ① 扫描面：`main()` → **整份 `session_board.py`**

    上一版只扫 `main()` 这一个 FunctionDef。而全文件**唯一**一处线外的同形状判据，
    就贴在线外：设事项归属的入口函数 里的 `if args.work_id is None:`
    （0.65.0 起 设事项归属的入口函数 已删，这段是历史，扫整份文件的做法保留）。
    实测把它退成 `if not args.work_id:` ⇒ **整棵树 576 全绿**，而
    **「解除归属」这个功能整个消失** —— `--work-id=` 空串是继承来的错误归属
    **唯一**的撤销手段（README.md:419 / README.en.md:450 明文），退化后它回
    `ok:false`，而报错文案自己还写着「传空 `--work-id=` 表示解除归属」，自相矛盾。

    ⇒ 这是**第三次**在同一个形状上被逮到（第 11 轮补 1 行 / 第 12 轮数出 5 行 /
    第 13 轮发现是 6 行）。**上一版把射程画在 `main()` 边界上，线外那一处原样敞着。**

    ### ② 判据方向：`is not None` → **「与 None 做身份比较」（两个方向都算对）**

    设事项归属的入口函数 那一处写的是 `if args.work_id is None: 报错`，**方向是反的**
    （「没给就报错」而不是「给了就处理」）—— 而它是**正确**的。
    所以判据不能一刀切要求 `is not None`，真正的不变量是：

      **这批 flag 必须区分 `None`（没给）和 `""`/`0`（显式给了空值），
      因此判据必须与 `None` 做身份比较，不能是真值判断。**

    两个方向都满足这条；`if args.X:` / `!= None` / `not (X is None)` / 复合条件
    则一律落红（第十三轮实测：复合条件那发把行为闸一起带红了）。

    ⚠️ 仍然**不做**「全仓取值型 flag 都必须如此」的全称判据 —— 实扫发现
    `--toast` / `--explain` / `--trash-many` / `--watch` 今天都是真值判断，
    改它们属于动生产代码。**这是一张棘轮表，不是一条全称规则。**
    """
    import ast
    import session_board as sb
    with open(sb.__file__, encoding="utf-8") as fh:
        src = fh.read()
    # ⛔ 扫**整份文件**，不是只扫 main() —— 见上方 ①
    tree = ast.parse(src)

    seen = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.If):
            continue
        for a in ast.walk(node.test):
            if (isinstance(a, ast.Attribute) and isinstance(a.value, ast.Name)
                    and a.value.id == "args" and a.attr in _MUST_COMPARE_TO_NONE):
                # ⛔ `is None` 与 `is not None` 都算对 —— 要的是「与 None 做身份比较」，
                #    不是某一个方向。见上方 ②
                ok = (isinstance(node.test, ast.Compare)
                      and len(node.test.ops) == 1
                      and isinstance(node.test.ops[0], (ast.Is, ast.IsNot))
                      and isinstance(node.test.comparators[0], ast.Constant)
                      and node.test.comparators[0].value is None)
                seen.setdefault(a.attr, []).append((node.lineno, ok))

    missing = sorted(set(_MUST_COMPARE_TO_NONE) - set(seen))
    assert not missing, (
        f"这些 flag 在 session_board.py 里找不到判据：{missing} —— "
        "要么改名了、要么整行被删了，两种都得有人知道")

    bad = [(f, ln) for f, hits in seen.items() for ln, ok in hits if not ok]
    assert not bad, (
        f"这些判据没有与 `None` 做身份比较：{bad}。"
        "空串 / 0 是**合法输入**（显式解除 / dry-run 预览全部），真值判断分不出"
        "「没给这个 flag」和「给了空值」⇒ 前者会静默掉进看板渲染分支打印表格 rc=0，"
        f"后者会让功能整个消失。对应的 flag：{[_MUST_COMPARE_TO_NONE[f] for f, _ in bad]}")

    # ⭐ 声明 == 实算：表长钉死，删一项当场红（否则删表项是静默的）
    assert len(_MUST_COMPARE_TO_NONE) == 3, (
        f"`_MUST_COMPARE_TO_NONE` 现有 {len(_MUST_COMPARE_TO_NONE)} 项。"
        "这是一张只许加不许减的棘轮表 —— 加了请连同这个数一起改，"
        "减了请先说明为什么那一行不再需要与 `None` 做身份比较"
        "（0.65.0 从 6 项减到 3 项：设归属、重建索引、归属id 随功能整套删除）")


def test_main_explain的idle也要一路走到底(home, capsys, monkeypatch):
    """⭐【2026-09-24 第十三轮独立复核补，】`--idle` 的**第四个消费者**。

    模块 docstring 里那张链条图只画了 `--sessions` 那一条路：

    ```
      main() --idle=N ─①─> _manage_sessions ─②─> sessions_by_key ─③─> scan_session
    ```

    但 `main()` 里 `--idle` 还有**第二条分支**，两跳一条闸都没有：

    ```
      main() --idle=N ─④─> _manage_explain ─⑤─> explain_session(idle_min=…)
    ```

    两发注入各自 **576 全绿**：

    ```diff
    - info = explain_session(session_id, project_dir, idle_min=idle_min)
    + info = explain_session(session_id, project_dir)
    ```
    ```diff
    - return _manage_explain(args.explain, args.project, args.idle, args.json)
    + return _manage_explain(args.explain, args.project, 30, args.json)
    ```

    ## 又是「两个 30 撞上了」

    `_manage_explain(idle_min)` 与 `explain_session(idle_min=30)` 的默认值**恰好相同**
    ⇒ 丢掉实参跟传对了一模一样。这是第十一轮**亲笔写下**的那条教训的逐字复刻
    （原话：「夹具值与默认值撞上时，那一格等于没测」），只是发生在**隔壁那条分支**上。

    ## 后果：诊断命令对着你确认一个错的答案

    `--explain` 存在的唯一理由就是「**让判定自己说出命中了哪条规则**」（它自己的
    docstring）。退化后 `--explain --idle=5` 按 30 分钟口径判，吐出
    `state: RUN` / `idle: false` / `idle_min: 30`，而同口径下看板给的是 `STALLED`。
    **两个工具对同一个会话给出互相矛盾的答案，而你正拿着那个用来排查问题。**

    ⚠️ 射程如实说：比别的窄。VSCode 扩展全仓不传 `--idle`（`.ts`/`.js` 零命中），
    所以出货形态里两边都是 30、无差异；受影响的是**人手跑 CLI 带非默认 `--idle`**
    那条路。仍然补，理由是口径要一致 —— 第十一轮接受的
    `_manage_sessions(spec, 30)` 有完全相同的折扣。
    """
    _mk_shape(home, "s1", "user+tool_result", age_sec=600)     # 10 分钟没动

    rc, out = _run_main(capsys, monkeypatch,
                        "--explain=s1", "--project=-w-repo", "--json", "--idle=5")
    assert rc == 0, f"--explain 跑挂了：{out[:200]}"
    got5 = json.loads(out)["explain"]["classify"]

    capsys.readouterr()
    rc, out = _run_main(capsys, monkeypatch,
                        "--explain=s1", "--project=-w-repo", "--json")
    got30 = json.loads(out)["explain"]["classify"]

    # ⭐ 夹具自检：两个口径必须给出不同答案，否则本条恒真
    assert got5["state"] != got30["state"], (
        f"`--idle=5` 与默认 30 给出同一个 state（{got5['state']}）—— "
        f"要么 flag 没走到 explain_session，要么 age_sec 没落在两者之间（当前 600 秒）")

    assert (got5["state"], got30["state"]) == (st.STALLED, st.RUN), (
        f"期望 (STALLED, RUN)，实得 ({got5['state']}, {got30['state']})")

    # `--explain` 的本职是「说出自己按什么判的」—— 它自报的口径必须是真用的那个。
    # ⭐ 这一条是独立的第二个观察点：即便哪天 state 因为别的原因恰好对上，
    #    自报的 idle_min 对不上也说明这条链断了。
    assert (got5["idle_min"], got30["idle_min"]) == (5, 30), (
        f"`--explain` 自报 idle_min={got5['idle_min']} / {got30['idle_min']}，"
        "而命令行给的是 5 / 默认 30。诊断命令报错了自己的口径，"
        "人会拿着它去追一个不存在的 bug")
    assert (got5["idle"], got30["idle"]) == (True, False), (
        f"`idle` 布尔也该跟着口径变，实得 {got5['idle']} / {got30['idle']}")


def test_main_看板默认路径的idle也要一路走到底(home, capsys, monkeypatch):
    """⭐【2026-09-24 第十四轮独立复核补，】`--idle` 的**第三、四个消费者**，
    在「什么子命令都不给」的那条默认路径上（`snap()`）。

    第十一轮补了 `--sessions` 那个分发点，第十三轮补了 `--explain` 那个，
    而 `snap()` 里还有**两个**：

    ```diff
    - sessions = iter_sessions(..., idle_min=args.idle, ...) # 少这个 kwarg ⇒ 578 全绿
    - _enrich_teammates(sessions, args.idle) # 硬编码 30 ⇒ 578 全绿
    ```

    三发注入（丢 kwarg / 硬编码 30 / teammates 硬编码 30）**各自 578 全绿**。

    ## 这条路比前两条都宽

    `snap()` 是 **`--json` / `--json-full` / 表格 / `--watch` 四种输出共用**的那条。
    前两条守的是子命令（`--sessions` 给协作层、`--explain` 给排查），
    而这一条命中的是 `session_board.py --idle=5` 这个**最基本的调用形态**。

    用户把阈值调到 5 分钟，**目的恰恰就是把「看着在跑、其实卡住了」的会话揪出来**；
    退化后看板照 30 分钟判，那些会话**全部照常绿着 RUN**，rc=0、无任何报错。
    第二发另有一层：`_enrich_teammates → _count_running_teammates(sub_dir, idle_min)`
    决定 `teammates_running`，虚报之后会把「该你接手」错误上卷成「在跑」。

    ## 为什么真会有人写

    · 丢 kwarg 这一刀：同一份文件里**另外两处 `iter_sessions(` 调用（L829 / L1070）
      本来就不传 `idle_min`** —— 「跟隔壁统一风格 / 默认就是 30，传它干嘛」的靶子
      就摆在旁边。与第八轮判定「这一刀很顺手」的 `_enrich_proc(found)` 完全同形。
    · 第二发**逐字出现在本文件的退化清单里**（「`_enrich_teammates(found, 30)` 硬编码」）
      —— 团队自己早就认定这个写法自然。**但那一行的射程只到 `_manage_sessions`**，
      而这个形状全文件有 **2 处**，闸只守住 1 处。
    """
    _mk_shape(home, "s1", "user+tool_result", age_sec=600)     # 10 分钟没动

    rc, out = _run_main(capsys, monkeypatch, "--json", "--idle=5")
    assert rc == 0, f"--json 跑挂了：{out[:200]}"
    got5 = {s["session_id"]: s["state"] for s in json.loads(out)}

    capsys.readouterr()
    rc, out = _run_main(capsys, monkeypatch, "--json")
    got30 = {s["session_id"]: s["state"] for s in json.loads(out)}

    assert "s1" in got5 and "s1" in got30, f"夹具没进看板：{got5} / {got30}"
    # ⭐ 夹具自检：两个口径必须给出不同答案，否则本条恒真
    assert got5["s1"] != got30["s1"], (
        f"`--idle=5` 与默认 30 在看板默认路径上给出同一个 state（{got5['s1']}）—— "
        "要么 flag 没走到 iter_sessions，要么 age_sec 没落在两者之间（当前 600 秒）")
    assert (got5["s1"], got30["s1"]) == (st.INTERRUPTED, st.RUN), (
        f"期望 (INTERRUPTED, RUN)，实得 ({got5['s1']}, {got30['s1']})。"
        "STALLED + 进程不在 ⇒ 改判 INTERRUPTED；`--idle` 失效的话会一直是 RUN")


@pytest.mark.parametrize("param", sorted(_FLOW_PARAMS))
def test_main_CLI_flag的每个消费点都不许收到常量(home, param):
    """⭐【第十四轮补 `idle_min`，第十五轮之后参数化并加上 `sort`，】
    CLI flag 那条链的**入口结构闸**。

    ## 为什么这次不再「补一处、留一处」

    这是同一个形状**第三次**被逮到：

      · 第十一轮：补了 `--sessions` 那个分发点，退化清单写成「`main()` 里
        `_manage_sessions(spec, 30)` 硬编码」——读起来像收口了
      · 第十三轮：发现 `--explain` 那条分支两跳全裸，补上，链条图补了第二条分支
      · 第十四轮：发现 `snap()` 里**还有两个**，而它才是最常走的那条路

    每一次都是「把闸补在我正看着的那一处」，而第十三轮自己刚兑出的第四条规矩就是
    **「画作用域之前，先用实扫回答这个形状在全文件里有几处」**。上一轮把那条规矩
    用在了 AST 哨兵上，**没用在 `--idle` 这条链上**。

    ⇒ 所以这一条不数手写清单，**从函数签名算**：

      `main()` 里每一处调用「签名含 `idle_min` 参数」的函数，都必须把 `args.idle`
      传进去 —— 不许丢、不许硬编码。

    实扫今天命中 **4 处**（`_manage_explain` / `_manage_sessions` / `iter_sessions` /
    `_enrich_teammates`），零误报。

    ## 这条闸的价值在于它**不依赖清单**

    将来有人在 `main()` 里新增第五个 `idle_min` 消费者而忘了传 `args.idle`，
    它自动会红 —— 不需要谁记得回来更新一张表。这与 `eeg.py` 里那句
    「内核那些名字由入口清单闸**算**出来，不手写」是同一个路子：
    **能算出来的就别手写，手写的清单迟早会落后于代码。**

    ## ⚠️⚠️ 第十五轮改了两处，两处都是这条闸自己的毛病（**上一版是我写的，这两条是它的账**）

    ### ① 判据放宽：从「实参必须字面是 `args.idle`」改成「**实参不许是常量字面量**」

    上一版会对一次**行为完全正确的重构**假红 —— 把 `args.idle` 提成局部变量：

    ```python
    def snap(...):
        idle = args.idle # ← 很自然的一步
        sessions = iter_sessions(..., idle_min=idle, ...)
    ```

    实测 `1 failed`。`idle_min=int(args.idle)` / `args.idle or 30` 同理。

    **误报比漏报更能杀死一道闸** —— 本仓有过「闸误报 ⇒ 整道闸被关掉，而关的人是
    对的」的先例。而这道闸恰恰是**唯一**能逮到 `snap()` 里 `_enrich_teammates`
    硬编码的那一条（行为闸射程不到），关掉就等于退回第十四轮之前。
    ⇒ 现在只禁两件事：**实参缺失** 和 **实参是常量字面量**。变量、属性、表达式一律放行。
    代价是 `idle_min=args.window`（传错了 flag）这种手滑它不管 —— 那种归行为闸。

    ### ② 自述改准：`getattr` 解析不到的被调方会**静默跳过**

    上一版这段 docstring 写着「将来有人新增第五个 `idle_min` 消费者而忘了传，
    它自动会红」。**那句话是过头的，第十五轮复核实测证伪：**
    本条只认 `getattr(sb, <被调名>)` 能解析到的对象，而
    `getattr(sb, 'scan_session')` / `getattr(sb, '_count_running_teammates')`
    都是 `None` ⇒ 若将来有人在 `main()` 里写 `st.scan_session(path, idle_min=30)`，
    **这一处会被静默跳过，数量仍是 4 ⇒ 全绿**。今天 `main()` 里 148 次调用中
    有 88 次处在这个不可见区里。

    真实射程：**它罩住的是「名字已经进了 `session_board` 命名空间」的那些被调方**
    （`from session_state import iter_sessions` 这类，本文件里全是这种写法）。
    跨命名空间那一半由下面那条 `test_idle_min在全仓每一次转发都不许被换成常量` 罩住 ——
    那条按**形参**扫全仓，不受命名空间限制。

    ## ⚠️ `sort` 这一份是第十五轮之后补的，来历值得记

    最后一轮复核报了一条 `--sort` 的 P0：`snap()` 末行
    `finalize_snapshot(sessions, args.sort)` 硬编码成 `"mtime"` ⇒ **580 全绿**，
    而 `--sort state` 静默退化成 mtime 序（DONE 会排在 TAKEOVER 前面）。
    它的阴性对照最有说服力：**删掉被调方 `eeg_finalize` 里那行 `sort_sessions`
    立刻红** ⇒ **被调方有闸、调用方 0 覆盖**。

    这与本文件反复兑出的那条通则正好互为反面：「观察参数递出去了 ≠ 它递到底了」，
    这次是「观察被调方会排序 ≠ 调用方真把用户要的那个序递给了它」。

    ⚠️ 补 `sort` 时本可以照抄一份 `idle_min` 的闸 —— **但「同一形状有 N 处」
    正是这个 PR 被逮了四次的病，再复制一份就是第五次。** 所以改成
    `_FLOW_PARAMS` 一张表 + 参数化。

    ⚠️ 射程说准：它只管「有没有把一个非常量的东西传进去」，不管传进去的是不是对的、
    也不管下游怎么用（那是端到端行为闸的事）。**三类闸配对，缺一不可。**
    """
    import ast
    import inspect
    import session_board as sb
    spec = _FLOW_PARAMS[param]
    with open(sb.__file__, encoding="utf-8") as fh:
        src = fh.read()
    main = next(n for n in ast.walk(ast.parse(src))
                if isinstance(n, ast.FunctionDef) and n.name == "main")

    def _callee(c):
        f = c.func
        if isinstance(f, ast.Name):
            return f.id
        if isinstance(f, ast.Attribute):
            return f.attr
        return None

    def _arg_for(c, names):
        """取这次调用传给 `param` 的实参节点；没传回 None。"""
        for k in c.keywords:
            if k.arg == param:
                return k.value
        if param in names:
            i = names.index(param)
            if i < len(c.args):
                return c.args[i]
        return None

    consumers, bad = [], []
    for c in ast.walk(main):
        if not isinstance(c, ast.Call):
            continue
        nm = _callee(c)
        obj = getattr(sb, nm, None) if nm else None
        if obj is None or not callable(obj):
            continue
        try:
            sig = inspect.signature(obj)
        except (ValueError, TypeError):      # 内建 / C 实现，拿不到签名
            continue
        if param not in sig.parameters:
            continue
        consumers.append((c.lineno, nm))
        passed = _arg_for(c, list(sig.parameters))
        # ⛔ 只禁两件事：没传、或传了个常量字面量。见上方 ①
        if passed is None or isinstance(passed, ast.Constant):
            bad.append((c.lineno, nm,
                        "（没传）" if passed is None else ast.unparse(passed)))

    assert not bad, (
        f"这些调用接受 `{param}`，却没传 / 传了常量字面量：{bad}。"
        f"丢掉实参或硬编码默认值都会让 `{spec['flag']}` 在那条路上**静默失效**，"
        "整棵树全绿、rc=0、无任何报错。")

    # ⭐ 声明 == 实算：不只钉数量，**连身份一起钉**。
    #    只钉数量的话，「换掉一个 + 新增一个」它看不见；更要紧的是
    #    「把 `snap()` 提到模块级」这种自然重构会让数量掉下来，而报错文案
    #    只说「少了说明某条路被删/改名了」—— 做搬迁的人确认一下就把数字改小了，
    #    于是那几处**永久脱离本闸**（其中 `_enrich_teammates` 那处行为闸还够不着）。
    #    钉身份之后，报错会直接说出少的是谁，人才知道该把它搬去哪条闸底下。
    assert {n for _, n in consumers} == spec["cli"], (
        f"`main()` 里 `{param}` 的消费点变了：现有 "
        f"{sorted({n for _, n in consumers})}，`_FLOW_PARAMS` 里记的是 "
        f"{sorted(spec['cli'])}。"
        "新增的请连同那张表一起改，并给它配一条端到端行为闸；"
        "少了的请确认它是真没了，还是只是搬了家（搬家的话本闸就看不见它了）。")


@pytest.mark.parametrize("param", sorted(_FLOW_PARAMS))
def test_CLI_flag在全仓每一次转发都不许被换成常量(home, param):
    """⭐【第十五轮补 `idle_min`，同轮之后参数化并加上 `sort`，】
    CLI flag 那条链的**跨文件**结构闸。

    ## 第十四轮把「全文件」读成了「`session_board.py` 这一个文件」

    第十三轮兑出的规矩是「画作用域之前，先用实扫回答**这个形状全文件有几处**」。
    第十四轮照做了 —— 但只扫了 `session_board.py`。而这条链根本没在那个文件结束：

    ```
      _enrich_teammates(sessions, idle_min) ← session_board.py 到此为止
        └─> _count_running_teammates(sub_dir, idle_min) ← eeg_enrich.py，没人守
              └─> _classify(rec, activity, idle_min) ← 也没人守
    ```

    两跳各注入一发，**各自 580 全绿**（`_count_running_teammates(sub_dir, 30)` /
    `_classify(rec, activity, 30)`）。而且第二发有注释可照抄 —— `eeg_enrich.py` 里
    白纸黑字写着「收工之后的整整 `idle_min`（**默认 30 分钟**）里它们一律算 RUN」。

    **同一个形状第四次被逮到。** ⇒ 这一轮把作用域按「**这个值流经哪些函数**」画，
    不按「哪个文件 / 哪个函数」画：

      凡是**形参里有 `idle_min`** 的函数，其函数体内每一处调用**签名也含 `idle_min`**
      的函数，都必须把那个值原样递下去 —— 不许缺、不许换成常量。

    实扫全仓（跳过 `test_*.py`）：9 个函数带 `idle_min` 形参，9 处转发点，
    **今天全部合格、零误报**。

    ## 用户可见后果（这段不是我编的，是 `eeg_enrich.py` 自己的注释写的）

    `--idle=5` 时一个已静默 10 分钟的 teammate 本该判 STALLED、不计入，
    退化后按 30 分钟口径算成 RUN ⇒ `teammates_running` 虚报 ⇒
    `n > 0 and state == TAKEOVER` 触发 TAKEOVER→RUN overlay ⇒
    **本该「等你接管」的主控会话显示成绿色「在跑」，从 ready 桶挪进 busy 桶，
    「要我接手」那张清单静静少几行**，rc=0、无任何报错。

    ## 为什么现有测试逮不到

    `eeg_selftest.py` 有 4 处 `_enrich_teammates([...], idle_min=5)` —— 看得出
    作者本想验 idle 敏感性，但那些夹具的活动时间都足够新鲜，**5 与 30 给出同一个
    答案** —— 正是本文件 docstring 里反复写的那条「夹具与默认值撞上 ⇒ 零判别力」。
    复核方还做了阴性对照：在 `_count_running_teammates` 开头 `raise`，selftest 三组
    当场炸 ⇒ **这条路确实被测试跑到了，只是没有任何断言对 `idle_min` 敏感**。

    ## 与上面那条 CLI 边界闸的分工

    · 上面那条管**入口**：`main()` 把 `args.idle` 递给第一跳（受限于命名空间可见性）
    · 本条管**中途**：每一跳都不许把它换成常量（按形参扫全仓，不受命名空间限制）
    · 端到端行为闸管**出口**：最终 `state` 真的跟着变

    三条缺一不可。
    """
    import ast
    import glob
    import os
    import session_board as sb
    spec = _FLOW_PARAMS[param]

    here = os.path.dirname(os.path.abspath(sb.__file__))
    trees = {}
    for path in sorted(glob.glob(os.path.join(here, "*.py"))):
        base = os.path.basename(path)
        if base.startswith("test_"):
            continue
        with open(path, encoding="utf-8") as fh:
            try:
                trees[base] = ast.parse(fh.read())
            except SyntaxError:               # 不是我们的文件就别拦路
                continue

    def _params(fn):
        return [a.arg for a in fn.args.args + fn.args.kwonlyargs]

    # 全仓「签名含该参数」的函数：名字 → 它的形参表
    sigs = {}
    for tree in trees.values():
        for n in ast.walk(tree):
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                p = _params(n)
                if param in p:
                    sigs[n.name] = p

    assert len(sigs) >= 2, (
        f"只扫到 {len(sigs)} 个带 `{param}` 形参的函数（{sorted(sigs)}）—— "
        "本闸多半没扫到该扫的文件，先查清楚")

    forwards, bad = [], []
    for base, tree in trees.items():
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if param not in _params(fn):
                continue
            for c in ast.walk(fn):
                if not isinstance(c, ast.Call):
                    continue
                nm = (c.func.id if isinstance(c.func, ast.Name)
                      else c.func.attr if isinstance(c.func, ast.Attribute) else None)
                if nm not in sigs:
                    continue
                passed = None
                for k in c.keywords:
                    if k.arg == param:
                        passed = k.value
                if passed is None:
                    names = sigs[nm]
                    i = names.index(param)
                    if i < len(c.args):
                        passed = c.args[i]
                forwards.append((base, c.lineno, fn.name, nm))
                if passed is None or isinstance(passed, ast.Constant):
                    bad.append((f"{base}:{c.lineno}", f"{fn.name}()→{nm}()",
                                "（没传）" if passed is None else ast.unparse(passed)))

    assert not bad, (
        f"这些转发把 `{param}` 弄丢了或换成了常量：{bad}。"
        f"链条上任何一跳被换成常量，`{spec['flag']}` 在那条路下游就整个失效，"
        "而整棵树会全绿、rc=0、无任何报错。")

    # ⭐ 声明 == 实算：转发点数量钉死。新增一跳要有人看一眼它有没有把值递下去。
    assert len(forwards) == spec["fwd"], (
        f"`{param}` 的转发点现有 {len(forwards)} 处："
        f"{[f'{b}:{ln} {h}→{n}' for b, ln, h, n in forwards]}，"
        f"`_FLOW_PARAMS` 里记的是 {spec['fwd']} 处。"
        f"这条链每加一跳，就多一个能把 `{spec['flag']}` 静默掐断的地方。")


def test_main_sort_state必须真的按状态排(home, capsys, monkeypatch):
    """⭐【2026-09-24 第十五轮独立复核报，本轮补，】`--sort` 的**端到端行为闸**。

    ## 缺陷：被调方有闸，调用方 0 覆盖

    `snap()` 末行 `finalize_snapshot(sessions, args.sort)` 是**决定看板最终顺序的
    唯一一跳**（`iter_sessions` 那次只是粗判态下的预排 —— `sort_sessions` 的
    docstring 专门讲过这件事：状态是在预排之后才被 `_enrich_proc` /
    `_enrich_teammates` 改准的，所以必须定稿后再排一次）。

    把实参换成 argparse 的默认字面量：

    ```diff
    - return finalize_snapshot(sessions, args.sort)
    + return finalize_snapshot(sessions, "mtime")
    ```

    ⇒ **整棵树 580 全绿**，`--sort state` 静默退化成 mtime 序。

    ## 复核方的阴性对照，最有说服力的一半

    把同样的退化改到**被调方** —— 删掉 `eeg_finalize.py` 里那行
    `sort_sessions(sessions, sort)` —— **立刻红**（`test_eeg_group_gate` +
    selftest 的 `sort-run-first` 都报）。

    ⇒ **被调方守得严严实实，调用方一条闸都没有。** 这与本文件反复兑出的那条通则
    正好互为反面：「观察参数递出去了 ≠ 它递到底了」，这次是
    **「观察被调方会排序 ≠ 调用方真把用户要的那个序递给了它」**。
    `finalize_snapshot` 的 docstring 还写着「提成独立函数是为了可测」——
    可测到的只是函数本身。

    ## 夹具：让两种排序给出**完全相反**的顺序

    `_STATE_ORDER` 里 `PENDING=3` < `TAKEOVER=6`，而 mtime 是倒序（新的在前）。所以：

    | | `--sort mtime`（= 默认） | `--sort state` |
    |---|---|---|
    | 旧 + PENDING | 第 2 | **第 1** |
    | 新 + TAKEOVER | **第 1** | 第 2 |

    两种排序的答案**互为逆序** —— 判别力最大。退化后 `--sort state` 会和默认一样。

    ⚠️ `--sort` 与本 PR 的三件事（work index / `--sessions` / 按会话估费）没有交集，
    是复核顺路逮到的既有缺口。补它是因为**留着它就是一个已知洞**，而判据现成
    （照 `--idle` 那条的样子），成本只有一条测试。
    """
    def _mk_raw(sid, age_sec, rec):
        d = home / "-w-repo"
        d.mkdir(exist_ok=True)
        p = d / f"{sid}.jsonl"
        when = time.time() - age_sec
        rec = dict(rec, sessionId=sid, cwd="/w/repo",
                   timestamp=time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(when)))
        p.write_text(json.dumps(rec) + "\n", encoding="utf-8")
        os.utime(p, (when, when))

    # 旧 + PENDING（user 纯文本，`_classify` 最后那条兜底分支，不看 mtime）
    _mk_raw("old-pending", 7200, {"type": "user",
                                  "message": {"role": "user", "content": "嗨"}})
    # 新 + TAKEOVER（assistant 收尾文本，同样不看 mtime）
    _mk_raw("new-takeover", 60, {"type": "assistant", "message": {
        "role": "assistant", "content": [{"type": "text", "text": "做完了"}]}})

    def _order(*flags):
        capsys.readouterr()
        rc, out = _run_main(capsys, monkeypatch, "--json", *flags)
        assert rc == 0, f"--json {' '.join(flags)} 跑挂了：{out[:200]}"
        return [s["session_id"] for s in json.loads(out)]

    by_state = _order("--sort", "state")
    by_mtime = _order("--sort", "mtime")
    default_ = _order()

    assert sorted(by_state) == sorted(by_mtime) == ["new-takeover", "old-pending"], (
        f"夹具没进看板：state={by_state} mtime={by_mtime}")

    # ⭐ 夹具自检：两种排序必须给出不同的顺序，否则本条恒真
    assert by_state != by_mtime, (
        f"`--sort state` 与 `--sort mtime` 给出同一个顺序（{by_state}）—— "
        "夹具退化了（两条会话的 state 权重或 mtime 没拉开），本条已成空壳")

    assert by_state == ["old-pending", "new-takeover"], (
        f"`--sort state` 实得 {by_state}。PENDING(权重 3) 该排在 TAKEOVER(6) 前面 —— "
        "多半是 `finalize_snapshot(sessions, args.sort)` 的实参被换成了常量，"
        "于是 `--sort state` 静默退回 mtime 序")
    assert by_mtime == ["new-takeover", "old-pending"], (
        f"`--sort mtime` 实得 {by_mtime}，新的那条该在最前")
    # 默认就是 mtime —— 顺带钉住「不给 --sort 时的行为」
    assert default_ == by_mtime, f"默认排序应当等于 mtime，实得 {default_}"


def test_main_没给sessions时不许被误判成给了(home, capsys, monkeypatch):
    """对照：`is not None` 收窄过头就是把看板关了。

    与上面那条把范围两头夹住 —— 证明改成 `is not None` 不会让**不传**
    `--sessions` 的人也掉进取数分支（默认值是 `None`，所以不会）。
    """
    rc, out = _run_main(capsys, monkeypatch, "--json")
    assert rc == 0
    assert isinstance(json.loads(out), list), "不带 --sessions 时应当走正常的看板输出"


def test_main_idle必须从命令行走到取数层(home, capsys, monkeypatch):
    """⭐【2026-09-23 第十一轮独立复核补，】`--idle` 链条的**第 ① 跳**。

    `test_CLI_idle参数必须透传下去` 守的是 `_manage_sessions` 往下那两跳，
    `test_idle_min要真的影响state不是只被传下去` 守的是再往下那一跳，
    而 `main()` → `_manage_sessions` 这最上面一跳此前没人守。实测：

    ```diff
    - return _manage_sessions(args.sessions, args.idle)
    + return _manage_sessions(args.sessions, 30)
    ```

    ⇒ **整棵树 563 全绿**，后果与链条下游那两跳完全相同：协作层要 5 分钟口径，
    拿回来的是 30 分钟口径，**卡住 10 分钟的会话在卡片上绿着转圈**。

    ⚠️ 三条测试守三跳，缺任何一跳这条链都能被静默掐断 ——
    **`--idle` 这个 flag 从命令行到 `_classify` 中间要过四只手。**

    ## ⚠️ 端到端的答案是 `INTERRUPTED`，不是 `STALLED` —— 这不是笔误

    `_classify` 给的是 `STALLED`（见 `test_idle_min要真的影响state不是只被传下去`
    直调底层的那条），但 CLI 路径上 `_enrich_proc` / `eeg_reclassify` 还会**再改判一次**：
    卡住 + 进程已经不在了 ⇒ `INTERRUPTED`（「疑似中断」而不是「疑似卡住」）。
    测试环境里那个 pid 当然不存在，所以端到端必然落到 `INTERRUPTED`。

    ⇒ 这正是「端到端判据」比「打桩看参数」多守住的那一段：
    **同一个 `idle_min`，在链条的两头给出的是两个不同的状态名。**
    照着底层那条把这里也写成 `STALLED` 会红 —— 别把它「统一」掉。
    """
    _mk_tool_result(home, "s1", age_sec=600)     # 10 分钟没动
    rc, out = _run_main(capsys, monkeypatch, "--sessions=s1:-w-repo", "--idle=5")
    assert rc == 0
    d = json.loads(out)
    assert [s["session_id"] for s in d["sessions"]] == ["s1"]
    got5 = d["sessions"][0]["state"]

    # ⭐ 夹具自检：不给 --idle 时必须是另一个答案，否则上面那条恒真
    capsys.readouterr()
    _, out30 = _run_main(capsys, monkeypatch, "--sessions=s1:-w-repo")
    got30 = json.loads(out30)["sessions"][0]["state"]
    assert got5 != got30, (
        f"`--idle=5` 与默认 30 给出同一个 state（{got5}）—— 要么 flag 没走到取数层，"
        f"要么夹具的 age_sec 没落在 5~30 分钟之间（当前 600 秒）")

    assert got5 == st.INTERRUPTED, (
        f"`--idle=5` 没有从命令行走到取数层：state={got5}，期望 INTERRUPTED "
        "（已静默 10 分钟 ⇒ _classify 给 STALLED ⇒ 进程不在 ⇒ 改判 INTERRUPTED）")
    assert got30 == st.RUN, (
        f"默认 30 分钟口径下 state 应为 RUN，实为 {got30}")
