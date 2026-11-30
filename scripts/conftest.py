"""全目录共用的夹具：把**会写盘的基准常量**统统指进各用例自己的 tmp 目录。

## 为什么是 autouse，而不是各用例自己 monkeypatch

扫描缓存上线当天就实测到了：`test_session_title.py` 里那条搜索用例调
`ss.iter_sessions(window_min=0, top=50)`（常规视图 ⇒ 开缓存），而它只重定向了
`PROJECTS_GLOB`。于是**开发者真实 `~/.cache/session-board/` 里多出一条
`/tmp/pytest-of-.../...jsonl` 的条目**，测试全绿。

这不是新教训，是本仓记过口供的那一条（`宿主账单插件._no_bill_verdict_path`，0.36.0 前在核心）：

> 开发者真实 HOME 里只要存在这个文件，101 条自测里就有 3 条走错分支，
> **而 CI 用空 HOME 跑恰恰是唯一看不见它的配置。**

逐个用例去补 monkeypatch 是**一次性**的修法 —— 下一个写 `iter_sessions` 用例的人
照样漏，而且照样全绿。放在 conftest 里 autouse 才是结构性的：
**新用例对【下面那张表里列出的输出常量】默认安全。**

⚠️ **这句承诺的范围改过两版，两版都还是说大了，所以第三版把它压到「一张表」上。**
  · v1「新用例默认安全」—— 没边界，别的模块一概没兜。
  · v2「新用例在 `session_state` 这个模块内默认安全」—— **实测在这个模块内也不成立**：
    `graft_session()` / `rename_session()` 都是 `session_state` 自己的函数，都往
    `PROJECTS_DIR` 底下写（前者 `makedirs` + `copyfile` + `replace` 凭空造出一个会话
    文件，后者 `open(path, "a")` 往真实 transcript 追加内容），而 `PROJECTS_DIR`
    按下面的口径算「输入」、夹具不碰。3 行新用例实测：绿，真实 transcript 被改。
  · v3（现在）：只承诺**这张表**。表以外的一律「各用例自理」，不做任何暗示。

已知**没兜住**、仍靠各用例自觉的（实测过，不是列举）：
`session_state.PROJECTS_DIR`（上面那两个写入点）、0.65.0前的 事项索引的路径常量
（3 行新用例调 `rebuild()` 就写进真实 `~/.config/session-board/work-index.json`，绿）、
`system_metrics._USAGE_CACHE`、`spawn_hook.FLAG_DIR`（后者的写函数 `record` /
`_sweep` 都可注入 `flag_dir`，风险最小）。
（`test_work_index.py` 自己的 docstring 有「## HOME 隔离」整节在交代这件事。）
**不写范围的承诺比没有承诺更危险** —— 它会让下一个人以为自己被兜住了。

## 口径：只管「会写盘的派生物」，不管输入

`PROJECTS_DIR` / `PROJECTS_GLOB` 是**输入**，各用例按自己的夹具指，这里不碰。
这里只兜**输出**——不重定向就会落进用户真实 HOME 的那几个。

**常量按这个口径分三类，维护方式各不相同：**

1. **独立输出**（`GROUPS_PATH` / `DONE_PATH` / …）：直接指进 `_fake_home`，完事。
   **只有这一类在下面那张表里，也只有这一类享受「默认安全」。**
2. **配对派生**：与另一个常量之间有**代码层面的耦合**（`os.rename` / `os.replace`
   在两者之间搬文件），**必须同目录**。这一类里又分两种，别混：
   - 主常量本身是输出的（`_GROUPS_BAK` 之于 `GROUPS_PATH`）⇒ 两个一起指进
     `cfg/` 就自洽，**在表里**；
   - 主常量是输入的（`TRASH_DIR` 之于 `PROJECTS_DIR`）⇒ **故意不在表里**，
     在这里给它默认落点反而更糟（理由和实测见函数体里 `TRASH_DIR` 那段）。
     归各用例连同主常量一起改。
3. **既是输入又是输出**（`PROJECTS_DIR`）：本夹具**不碰**。它是各用例的输入，
   同时 `graft_session` / `rename_session` 又会往它底下写 —— 真要兜它就得推翻
   上面「不碰输入」的整个口径，那是另一件事，别顺手做。**登记在此，不是没看见。**

## 例外：本机实况输入（`system_metrics.CLI_SESSIONS_DIR`，0.11.16 起加上 `_ONA_MARKER`）

「不碰输入」说的是**用例自己造出来喂进去的输入**。还有一种输入不是用例造的，是开发机
此刻的实况：CLI 会话注册表（`~/.claude/sessions/<pid>.json`，每个活着的 claude 进程一份）。
不兜它的话，进程内调到 `proc_map()` / `cli_registry()` 的用例在开发机上读到真实注册表、
在 CI 上读到空目录 —— 正是上面那段口供说的「CI 用空 HOME 跑恰恰是唯一看不见它的配置」。
所以它默认指向一个空目录，要注册表的用例自己再指。
Ona 容器的标记同理（`/usr/local/gitpod/secrets/token` 在不在，`ona_env_lifetime()` 拿它判是不是 Ona）：
不兜的话进程内调到它的用例在Ona开发机上真去fork `ona` CLI、在CI上什么都不做。默认指向
一个不存在的路径，要它的用例自己造一份。
本人 PAT 同理（`/etc/profile.d/ona-secrets.sh` 与环境变量 `ONA_USER_PAT`，`ona_pat_expiry()` 读它们）：
文件指向不存在的路径、环境变量删掉，要它的用例自己造。
**范围：只对进程内生效。** 子进程看不到 monkeypatch，跑 `session_board.py` 子进程的
用例照旧得自己钉 `HOME` 与 `CLAUDE_CONFIG_DIR`（`test_subprocess_isolation.py` 守着这条）。

## 例外二：跨环境派线的三项环境变量

`CC_AUTO_HANDOFF_PEERS`、`CC_AUTO_HANDOFF_ACCEPT_PEERS`、`CC_AUTO_HANDOFF_ENV_ID` 也是本机实况：
开发机上配了白名单，CI上没有。不清的后果实测过：
`test_orch_wait.py` 在隔离HOME下起 `session_board.py --orch-digest`，`orch_patrol.peer_tick`
照真白名单调 `spawn-session.py peer-tick`，往真 `orch-bus` 推了一行本环境快照；隔离HOME里没有
transcript，那一行的本周花费是$0.00，对端读到的跨环境合计跟着间歇少算。
所以 `_no_real_peers` 默认把这三项设成空串，不是删掉：`orch_patrol.peer_tick` 与子进程里的 `spawn-session.py`
都经宿主仓库 `tools/project_settings.py` 的 `env_value` 读白名单，键不在进程env时读宿主仓库自己的
`.claude/settings.local.json`、`settings.json`（与HOME无关），只有显式空串挡得住。用例起的子进程默认继承
`os.environ`，一并是空串。要这几项的用例自己 `monkeypatch.setenv`，或像 `test_remote_source.py` 那样显式传 `environ`；
用例里 `delenv` 这三项就是让它回落到真实项目设置。
**范围**：只管进程环境里的这三项。子进程环境从头拼、不继承 `os.environ` 的（`test_hub_parity.run_board`、
`test_session_source._board`）要自己带上 `PEER_ENV_BLANK`。`spawn-session.py` 的其余编排配置同样经 `env_value(HUB_DIR, …)` 读宿主仓库的项目设置，
在本套件里测这些要连 `HUB_DIR` 与 `SETTINGS_LOCAL` 一起指走。

## 例外三：简报的本机连接健康（`orch_local_health`）

`ONA_TUNNEL_USER`、`ONA_TUNNEL_KEY`、`ONA_TUNNEL_PORT` 与 `orch_local_health.CONFIG_DIR`（cookie文件与接收器
`runtime.json` 所在）也是本机实况：不兜的话，调到 `render_brief` 的用例会读开发机真实cookie文件的修改时间，
工作时段疑似停更时还会向真实接收器发 `/health`。`_no_real_local_health` 把三项环境变量设成空串、
`CONFIG_DIR` 指向空目录；钉了 `HOME` 的子进程落进各自的空HOME。要这些输入的用例自己传 `environ`、`config_dir`、`probe`。
"""

import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import orch_decisions as od  # noqa: E402
import session_state as ss  # noqa: E402
import system_metrics as sm  # noqa: E402


def process_start(pid: int) -> str:
    """独立读取CLI的procStart：Linux为clock tick，macOS为UTC的ps lstart原文。"""
    if sys.platform == "darwin":
        result = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)],
                                capture_output=True, text=True, check=True, timeout=5,
                                env={**os.environ, "TZ": "UTC"})
        assert result.stdout.strip(), f"ps没有返回进程{pid}的启动时刻"
        return result.stdout.strip()
    with open(f"/proc/{pid}/stat", encoding="utf-8") as fh:
        return fh.read().rsplit(")", 1)[1].split()[19]


@pytest.fixture(autouse=True)
def _isolate_state_files(tmp_path, monkeypatch):
    home = tmp_path / "_fake_home"
    monkeypatch.setattr(ss, "SCAN_CACHE_BASE", str(home / "cache" / "scan-cache.json"))
    monkeypatch.setattr(ss, "RENAMES_PATH", str(home / "config" / "renames.json"))
    # ⚠️ 2026-09-17 补齐：上面那两条是这个夹具刚上线时兜的，而**本文件自己的
    # docstring 早就把「逐点补不行」论证完了** —— 却只兜了这一族里的 2 个，其余全靠
    # 各用例自觉。这次是被实测逼出来的：`_load_groups_doc` 从「只读，绝不写盘」变成了
    # 「JSON 解析不了就 os.replace 成 .bad」，于是一条名叫「搜索路径一行都不许写」的
    # 用例都会去动开发机真实的分组文件。写一条 3 行新用例（只调 `ss.set_group`、
    # 自己不 monkeypatch）实测：**绿**，同时把用户真实的 session-groups.json 改写、
    # 把真实的 .bak 改名搬走。论证既然成立，就该把口径覆盖完。
    #
    # ⚠️⚠️ **这段注释的数字被删过两次，第二次是被第一次的教训自己打的脸。**
    #   第一版写「8 个会写盘的派生常量里的 2 个」—— 8 错了，而且错法很典型：
    #   它恰好等于「本夹具当时自己 patch 的那些」，即**按「我这次在改哪个文件」去数**。
    #   第二版诊断出了这一点，然后写「实为 11 个」—— 而 11 **恰好等于本夹具补完之后
    #   patch 的那 11 个**：同一种数法，篱笆只挪了两格。（而且那句话里的 8 和 11
    #   口径还互相矛盾：8 要排除 `_GROUPS_BAK` 才成立，11 要包含它才凑得出来。）
    #
    # ⇒ **所以这里不写数字，写判据**（判据不会随「这次改了什么」漂移）：
    #   **`session_state` 里凡是从 `~` 展开、且有写入点（`open(…, "w")` /
    #   **`open(…, "a")`** / `os.replace` / `os.rename` / `os.makedirs` / `copyfile`）
    #   的常量，都该在这张表里 —— 除非它落进上面第 2 类后半或第 3 类。**
    #   新增这种常量时顺手加一行，别等下一条新用例去踩。
    #
    #   ⚠️ **判据本身也被检验过两轮，两轮都不完备，别把它当免检金牌：**
    #     · `TRASH_DIR` 是靠它逮出来的第一个漏网，而**照它办反而更糟** ⇒ 加了「主常量
    #       是输入」这条例外。
    #     · 清单最初漏了 `open(…, "a")` —— 而那正是**全仓唯一往 transcript 写内容**
    #       的地方（`rename_session()`，`session_state.py` 自己别处也这么写着），
    #       顺着它又挖出 `PROJECTS_DIR` 同时是输入和输出（第 3 类）。
    #   判据比数字耐用，因为它**可以被拿去扫、被证伪、被修正**；数字只能烂掉。
    cfg = home / "config"
    for attr, name in (
        ("GROUPS_PATH", "session-groups.json"),
        ("DONE_PATH", "done-sessions.json"),
        ("SUPERSEDED_PATH", "superseded.json"),
        ("CLEAR_PENDING_PATH", "clear-pending.json"),
        ("CLEAR_LINKS_PATH", "clear-links.json"),
        ("CONFIG_PATH", "config.json"),
        # 这两个是**目录**不是文件（`mark_await_perm` / `mark_hook_alive` 在里面
        # 逐会话 / 逐 cwd 落标记文件）。第一版按「我在改分组」去挑常量，正好漏掉
        # 它们 —— 复核方拿 3 行新用例当场证明「新用例默认安全」对这两条不成立。
        ("PERM_FLAG_DIR", "await-perm"),
        ("HOOK_ALIVE_DIR", "hook-alive"),
    ):
        monkeypatch.setattr(ss, attr, str(cfg / name))
    # 编排决定账不在 session_state 里，同一判据：`~` 展开、`open(…, "a")` 往里写
    monkeypatch.setattr(od, "PATH", str(cfg / "orch-decisions.jsonl"))
    # 宿主插件的状态文件（装了巡检插件才有）：读真实家目录会让摘要随本机状态而变
    try:
        import orch_patrol as _op
        monkeypatch.setattr(_op, "INBOX_STATE", str(cfg / "inbox-state.json"))
    except ImportError:
        pass
    # —— 配对派生·主常量是【输出】的那种（口径见模块 docstring 第 2 类前半）——
    # 给默认落点，但用例自己改了主常量就得跟着改。
    # `_GROUPS_BAK` ←→ `GROUPS_PATH`：`_save_groups_doc` 在两者之间 os.rename
    # （认领 .premigrate.bak）。
    monkeypatch.setattr(ss, "_GROUPS_BAK", str(cfg / "session-groups.json.bak"))
    # ⛔ `TRASH_DIR` ←→ `PROJECTS_DIR`：**故意【不】在这里 patch，试过，更糟。**
    #
    # 它确实满足上面那条判据（`~` 展开 + `makedirs` + `os.replace`），复核也确实用
    # 3 行新用例证明了危害存在：不 monkeypatch 就调 `trash_session`，会把真实
    # transcript 挪进真实的 `~/.claude/projects/.trash`。
    # 但**在这里给它一个默认落点是错的修法**：那样 `TRASH_DIR` 落在 pytest 的
    # `tmp_path` 下，而 `PROJECTS_DIR` 还在各用例自己那棵树上 —— 两者被拆开，
    # **而 `trash_session` 的全部意义就是在这两者之间搬文件**。
    # 本机实测（数字是这台机器的观测，别当普遍值；要紧的是「不同设备」这个事实）：
    #   PROJECTS_DIR = <真实 HOME>/.claude/projects        st_dev = 2096
    #   TRASH_DIR    = <tmp_path>/_fake_home/.../.trash    st_dev = 71 (tmpfs)
    # 跨设备时 `os.replace` 抛 `OSError(EXDEV)`，`trash_session` 吞掉并返回
    # **`None`**（它的签名是 `-> str | None`，没有 `False` 这个返回值），
    # 看起来「安全」—— 但那是**意外**不是设计：TMPDIR 与 `$HOME` 同设备时移动会成功
    # （已实测），开发者的真实 transcript 被挪进 pytest 的临时目录、随 teardown 消失。
    # **比不打这个补丁更糟** —— 不打时它至少是挪进真实 `.trash`，还捞得回来
    #   （全仓没有任何删 `.trash` 的代码；同名还会加 `.<n>` 后缀，不覆盖）。
    #
    # ⇒ 判据要加一条例外：**配对派生里，主常量属于「输入」的那种（`TRASH_DIR` 之于
    #   `PROJECTS_DIR`），归各用例连同主常量一起改，这里不碰。**
    #   正确样板是 `test_work_inherit.py:39-41`（`PROJECTS_DIR` / `PROJECTS_GLOB` /
    #   `TRASH_DIR` 三个一起 monkeypatch）。
    #   ⚠️ 别把 `test_config_root.py::test_trash_dir_follows_the_same_root` 当样板 ——
    #   它一个常量都不 monkeypatch，走的是子进程 + `CLAUDE_CONFIG_DIR` 环境变量，
    #   本夹具对它根本不生效；它是在**验证**这个耦合成立，不是在**做**隔离。
    #   （`_GROUPS_BAK` 不适用这条例外：它的主常量 `GROUPS_PATH` 本身就是输出，
    #     两个一起指进 `cfg/` 就自洽了。）
    #   真要结构性堵住 `trash_session` 这条，得连 `PROJECTS_DIR` 一起兜 —— 那会改掉
    #   本夹具「不碰输入」的口径，是另一件事，别顺手做。
    # 进程内那张缓存表也要归位：它比 monkeypatch 活得久，不清就会跨用例串味
    # （上一条用例写的条目被下一条命中 —— 而两条用例的 tmp 路径不同，看不出来）。
    # —— 本机实况输入（口径见模块 docstring 末节）——
    empty = home / "cli-sessions-empty"
    empty.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(empty))
    monkeypatch.setattr(sm, "_LAST_REG_UNREADABLE", {})
    monkeypatch.setattr(sm, "_ONA_MARKER", str(home / "no-ona-marker"))
    # 顶栏 CPU 的上一次快照（0.59.2）是写盘的派生物：不指开，用例会读到开发机上一拍的快照
    monkeypatch.setattr(sm, "_CPU_SNAP_CACHE", str(home / "cache" / "cpu-snap.json"))
    # 本人 PAT（0.59.1）同理：Ona 开发机上 ona-secrets.sh 与环境变量里有真 PAT，CI 上没有
    monkeypatch.setattr(sm, "_ONA_SECRETS_SH", str(home / "no-ona-secrets.sh"))
    monkeypatch.delenv("ONA_USER_PAT", raising=False)
    # spawn-session 的状态目录（0.11.29 回报边）也是本机实况：开发机上有真实的子会话记录，CI 上没有
    monkeypatch.setattr(ss, "HANDOFF_STATE_DIR", str(home / "no-handoff-state"))
    # 生命周期判定的 ledger（0.19.0）同理：开发机上 sweep 在写，CI 上没有
    monkeypatch.setattr(ss, "LIFECYCLE_LEDGER", str(home / "no-lifecycle.jsonl"))
    monkeypatch.setattr(ss, "LIFECYCLE_HEARTBEAT", str(home / "no-lifecycle.heartbeat"))
    # 没有工作数据目录时的本机根同理：成员的开发机上有真实的认领与交接，CI 上没有
    monkeypatch.setattr(ss, "DEFAULT_WORK_ROOT", str(home / "no-default-work-root"))
    ss.report_facts_cache_reset()
    ss.scan_cache_reset()
    yield
    ss.scan_cache_reset()


_PEER_ENV = ("CC_AUTO_HANDOFF_PEERS", "CC_AUTO_HANDOFF_ACCEPT_PEERS", "CC_AUTO_HANDOFF_ENV_ID")
PEER_ENV_BLANK = dict.fromkeys(_PEER_ENV, "")   # 从头拼的子进程环境展开它（docstring「例外二」的范围）


@pytest.fixture
def regions_as_pools(monkeypatch):
    """把区名当成各自独立的池：按池分桶、换池截断这些机制
    用区名举例的老用例挂它，验的是机制本身；合并后的判据在 `test_budget_pool.py`。"""
    import remote_source
    monkeypatch.setattr(remote_source, "budget_pool", lambda p: p)


@pytest.fixture(autouse=True)
def _no_real_peers(monkeypatch):
    """开发机的跨环境白名单不进用例（口径见模块 docstring「例外二」）。设空串不删键：删了会回落到宿主仓库的项目设置。"""
    for k in _PEER_ENV:
        monkeypatch.setenv(k, "")


@pytest.fixture(autouse=True)
def _no_real_portal_token(tmp_path, monkeypatch):
    """账单插件的门户来源读 `~/.config/billing-portal/token.json`（进程内 `expanduser`，不经子进程HOME）。
    本机采到过本人门户令牌时，不隔离就会在测试里真去请求门户、把估算用例变成实报（2026-11-27实测）。
    令牌路径默认指向不存在的文件，`visit` 续期的客户端也指空；要门户的用例自己设。"""
    monkeypatch.setenv("CUTLET_PORTAL_TOKEN", str(tmp_path / "_fake_home" / "billing-portal" / "token.json"))
    monkeypatch.setenv("CUTLET_BRIDGE_REQUEST", str(tmp_path / "_fake_home" / "no-bridge-request.py"))


@pytest.fixture(autouse=True)
def _no_real_feishu_bridge(tmp_path, monkeypatch):
    """飞书桥的状态目录与 `FEISHU_BRIDGE_ENV` 是本机实况（`orch_patrol.feishu_items` 读）：桥所在环境上不指开就会把真实的心跳与problems混进摘要。"""
    monkeypatch.delenv("FEISHU_BRIDGE_ENV", raising=False)
    monkeypatch.setenv("FEISHU_BRIDGE_HOME", str(tmp_path / "_fake_home" / "feishu-bridge"))


@pytest.fixture(autouse=True)
def _no_real_native_rollouts(tmp_path, monkeypatch):
    """原生线程是开发机实况输入；默认隔离，要验证的用例自行造rollout。"""
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "_fake_home" / "codex"))


@pytest.fixture(autouse=True)
def _no_real_local_health(tmp_path, monkeypatch):
    """简报健康段读本机实况（隧道环境变量、~/.config下的cookie文件与接收器端口）：默认指向空目录、清空隧道配置，用例不读开发机的cookie文件、不向真实接收器发/health。"""
    for k in ("ONA_TUNNEL_USER", "ONA_TUNNEL_KEY", "ONA_TUNNEL_PORT"):
        monkeypatch.setenv(k, "")
    try:
        import orch_local_health as olh      # 宿主插件，本仓库没有就无需隔离
    except ImportError:
        return
    monkeypatch.setattr(olh, "CONFIG_DIR", tmp_path / "_fake_home" / "config")


@pytest.fixture(autouse=True)
def _isolate_line_index(tmp_path, monkeypatch):
    """正式简报的派生索引只写临时目录，含所有mark=True简报用例。"""
    monkeypatch.setenv("CUTLET_LINE_INDEX", str(tmp_path / "_fake_home" / "deliveries-line-index.json"))


@pytest.fixture(autouse=True)
def _reset_decided_rows_cache():
    """每个用例从空代定账记忆开始。"""
    import orch_store
    orch_store.decided_rows_cache_reset()
