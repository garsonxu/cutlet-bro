"""顶栏 CPU 读哪一层、怎么平滑（0.59.2）。

2026-11-12 在 Ona 上：Resource Usage 报 72.6%，鸡排哥顶栏报 27%。今天的 Ona 是一个环境一台 8 核虚拟机，
容器 cgroup 没有配额，约一半 CPU 在容器外（宿主侧进程与内核线程），读 cgroup 就只看到一半。
判据见 `system_metrics._cpu_mode` 的 docstring：容器分到的核数少于整机核数才读 cgroup，否则读整机 /proc/stat。

守四件事：① 能用满整机的容器读整机；② 多租户节点（有配额）读 cgroup，不回到 2026-07 那次恒显 100%；
③ 上一次快照在 1~60 秒内就取两次之间的平均、不 sleep；④ 没有快照或快照过旧照旧现采一次。

只走公开面 `wsl_stats()`；桩一律按字符串名打（`monkeypatch.setattr(sm, "<名>", …)`），不新增私名取用。
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import system_metrics as sm  # noqa: E402


class Clock:
    def __init__(self, t: float = 1_000_000.0):
        self.t = t
        self.sleeps: list[float] = []

    def time(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.sleeps.append(s)
        self.t += s


@pytest.fixture
def env(tmp_path, monkeypatch):
    """Linux 容器形态的桩：累计量按时钟算（整机忙 `busy`、容器用 `cg_cores` 核），不受调用次数影响。"""
    if sys.platform == "darwin":
        pytest.skip("darwin 走 _darwin_cpu_pct，另见 test_darwin_metrics")
    dockerenv = tmp_path / "dockerenv"
    dockerenv.write_text("")
    clk = Clock()
    st = {"busy": 0.5, "cg_cores": 1.0, "host_n": 8, "ncpu_cg": 8.0, "aff": 8, "clock": clk}
    monkeypatch.setattr(sm, "_DOCKERENV", str(dockerenv))
    monkeypatch.setattr(sm.time, "time", clk.time)
    monkeypatch.setattr(sm.time, "sleep", clk.sleep)
    monkeypatch.setattr(sm.os, "sched_getaffinity", lambda _pid: set(range(st["aff"])), raising=False)
    monkeypatch.setattr(sm, "_cgroup_ncpu", lambda: st["ncpu_cg"])
    # 速率恒定时累计量 = 速率 × 时刻；改速率时把已累计的部分记进 base，曲线连续
    acc = {"t": clk.t, "busy_j": 0.0, "cg_s": 0.0}

    def roll():
        dt = clk.t - acc["t"]
        acc["busy_j"] += dt * 100 * st["host_n"] * st["busy"]
        acc["cg_s"] += dt * st["cg_cores"]
        acc["t"] = clk.t

    def stat():
        roll()
        total = (clk.t - 1_000_000.0) * 100 * st["host_n"] + 1_000_000
        return int(total), int(total - acc["busy_j"]), st["host_n"]

    def cg():
        roll()
        return int(acc["cg_s"] * 1e6) + 5_000_000_000

    monkeypatch.setattr(sm, "_proc_stat_cpu", stat)
    monkeypatch.setattr(sm, "_cgroup_cpu_usage_usec", cg)
    st["roll"] = roll
    return st


def cpu() -> float:
    return sm.wsl_stats()["cpu_pct"]


def test_vm_owned_container_reads_whole_machine_and_smooths(env):
    """今天的 Ona：cgroup 无配额、亲和性 8 核、/proc/stat 8 核 ⇒ 读整机；5 秒前的快照 ⇒ 取 5 秒平均、不 sleep。"""
    clk = env["clock"]
    env["busy"], env["cg_cores"] = 0.5, 1.0     # 容器只占 1 核（12.5%），整机一半
    assert cpu() == pytest.approx(50.0, abs=0.5) # 没有快照 ⇒ 现采 0.2 秒（160 个 jiffy，取整误差）
    assert clk.sleeps == [0.2]
    # 接下来 2 秒整机 90%、3 秒 60%：5 秒平均 72%，不是最后那一瞬的 60%
    env["busy"] = 0.9; clk.t += 2; env["roll"]()
    env["busy"] = 0.6; clk.t += 3
    assert cpu() == pytest.approx(72.0, abs=0.1)
    assert clk.sleeps == [0.2], "有可用快照时不该再 sleep"


def test_multi_tenant_node_reads_cgroup(env):
    """有配额（2 核）而 /proc/stat 是 64 核的宿主：读本容器 cgroup，不读宿主（2026-07 恒显 100% 的那次）。"""
    env.update(host_n=64, ncpu_cg=2.0, busy=1.0, cg_cores=0.2)
    assert cpu() == 10.0


def test_cpuset_limited_container_reads_cgroup(env):
    """没配额但 cpuset 只给 4 核，/proc/stat 是 16 核：也是和别人共用，读 cgroup（分母仍按 cgroup 核数）。"""
    env.update(host_n=16, ncpu_cg=16.0, aff=4, busy=1.0, cg_cores=2.0)
    assert cpu() == 12.5


def test_stale_snapshot_samples_afresh(env):
    """上一次快照超过 60 秒：那段平均不是「现在」，照旧现采一次。"""
    clk = env["clock"]
    cpu()
    env["busy"] = 0.3; clk.t += 120
    assert cpu() == 30.0
    assert clk.sleeps == [0.2, 0.2]
