"""macOS 上的整体资源与每会话 CPU。

0.38 在 macOS 上顶栏画成「cpu 0% · ram undefined%」、每会话 CPU 一直是「…」：`wsl_stats()` 与
`proc_map()` 的 CPU 采样只认 /proc，macOS 上静默返空。

只走公开面（`wsl_stats` / `proc_map`），不点内部私名（`test_eeg_boundary_gate` 的棘轮）。跑在哪个系统上
都一样：`sys.platform` 钉成 darwin，子进程（sysctl / vm_stat / ps）与 Mach 调用（ctypes）都换成桩，
桩的输出取自 2026-11-06 一台 64G、18 核 Mac 的真实读数。
"""
from __future__ import annotations

import ctypes
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import system_metrics as sm  # noqa: E402

VM_STAT = """Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   747290.
Pages active:                                1513904.
Pages inactive:                              1506092.
Pages speculative:                            131039.
Pages throttled:                                   0.
Pages wired down:                             212740.
Pages purgeable:                               53983.
"Translation faults":                      280676568.
File-backed pages:                           1339634.
Anonymous pages:                             1811401.
Pages stored in compressor:                        0.
Pages occupied by compressor:                      0.
"""
SYSCTL = "68719476736\n16384\n1809789\n"
SID = "4041e597-0000-4000-8000-000000000001"
PS_TABLE = ("  PID    RSS ELAPSED ARGS\n"
            f" 2344 456704 01:02:03 /x/native-binary/claude --resume {SID}\n")


class _Run:
    """按命令分派的 `subprocess.run` 桩。`ps -o time=` 依次吐 `times` 里的值，用完重复最后一个。"""

    def __init__(self, times=("0:13.50",), **over):
        self.out = {"sysctl": (0, SYSCTL), "vm_stat": (0, VM_STAT), "ps_table": (0, PS_TABLE),
                    "ps_cpu": (0, " 90.0\n 45.0\n 45.0\n")}
        self.out.update(over)
        self.times = list(times)

    def __call__(self, argv, **_kw):
        if argv[0] == "ps" and "time=" in argv:
            t = self.times.pop(0) if len(self.times) > 1 else self.times[0]
            rc, out = (1, "") if t is None else (0, f"  {t}\n")
        elif argv[0] == "ps" and "%cpu=" in argv:
            rc, out = self.out["ps_cpu"]
        elif argv[0] == "ps":
            rc, out = self.out["ps_table"]
        else:
            rc, out = self.out.get(argv[0], (1, ""))
        return subprocess.CompletedProcess(argv, rc, out, "")


class _Mach:
    """`ctypes.CDLL("/usr/lib/libSystem.B.dylib")` 的桩：host_statistics 依次给出 `seq` 里的
    (user, system, idle, nice) tick，用完重复最后一个；`kr` 非 0 模拟调用失败。"""

    def __init__(self, seq, kr=0):
        self.seq, self.kr = list(seq), kr

    def __call__(self, _path):
        mach = self

        class Lib:
            class mach_host_self:  # noqa: N801  —— 只为让 `.restype = …` 能赋值
                restype = None

                def __new__(cls):
                    return 7

            @staticmethod
            def host_statistics(_host, flavor, arr, _count):
                assert flavor == 3, "HOST_CPU_LOAD_INFO"
                v = mach.seq.pop(0) if len(mach.seq) > 1 else mach.seq[0]
                for i, x in enumerate(v):
                    arr[i] = x
                return mach.kr
        return Lib


def _clock(monkeypatch):
    """`proc_map` 两次采样之间的墙钟：第一次 100 秒，之后都是 101 秒（正好 1 秒）。"""
    calls = []
    monkeypatch.setattr(sm.time, "time", lambda: calls.append(1) or (100.0 if len(calls) == 1 else 101.0))


@pytest.fixture
def mac(monkeypatch, tmp_path):
    monkeypatch.setattr(sm.sys, "platform", "darwin")
    monkeypatch.setattr(sm.time, "sleep", lambda _s: None)
    monkeypatch.setattr(sm.os, "cpu_count", lambda: 18)
    monkeypatch.setattr(sm, "CLI_SESSIONS_DIR", str(tmp_path / "sessions"))   # 不读真注册表

    def setup(run=None, mach=None):
        monkeypatch.setattr(sm.subprocess, "run", run or _Run())
        monkeypatch.setattr(ctypes, "CDLL", mach or _Mach([(1000, 500, 900, 0), (1040, 532, 1188, 0)]))
    return setup


def test_内存按活动监视器口径_文件缓存不算(mac):
    mac()
    w = sm.wsl_stats()
    # (App 内存 1809789 − 可清除 53983) + 联动 212740 + 被压缩 0，每页 16384 字节 ≈ 29.8G
    used = (1809789 - 53983 + 212740) * 16384 / 1024 ** 3
    assert w["mem_total_gb"] == 64.0
    assert w["mem_used_gb"] == round(used, 1)
    assert w["mem_avail_gb"] == round(64 - used, 1)
    assert w["mem_pct"] == round(used / 64 * 100)
    assert w["host"] is False


@pytest.mark.parametrize("over", [
    {"sysctl": (1, "")},
    {"vm_stat": (1, "")},
    {"vm_stat": (0, VM_STAT.replace("Pages wired down", "Pages wired"))},
    {"sysctl": (0, "68719476736\n16384\n")},
])
def test_内存读不全就整行不画(mac, over):
    mac(run=_Run(**over))
    assert sm.wsl_stats() == {}


def test_cpu_用两次tick的差(mac):
    mac()   # 0.2 秒里 18 核共走了 360 tick，其中 idle 288 ⇒ 忙 20%
    assert sm.wsl_stats()["cpu_pct"] == 20.0


def test_cpu_tick没涨就再等一个窗口_不报0(mac):
    mac(mach=_Mach([(1000, 500, 900, 0), (1000, 500, 900, 0), (1040, 532, 1188, 0)]))
    assert sm.wsl_stats()["cpu_pct"] == 20.0


def test_cpu_tick一直不涨退到ps求和(mac):
    mac(mach=_Mach([(1000, 500, 900, 0)]))
    assert sm.wsl_stats()["cpu_pct"] == 10.0        # (90 + 45 + 45) / 18


def test_cpu_mach调用失败也退到ps求和(mac):
    mac(mach=_Mach([(0, 0, 0, 0)], kr=5))
    assert sm.wsl_stats()["cpu_pct"] == 10.0


@pytest.mark.parametrize("t0,t1,pct", [
    ("0:13.50", "0:15.30", 10.0),            # 1 秒里用了 1.8 秒 CPU，18 核 ⇒ 10%
    ("12:01:02", "12:01:02.90", 5.0),         # 时:分:秒
    ("1-02:03:04.50", "1-02:03:06.30", 10.0),  # 天-时:分:秒
    ("23:59:59.50", "1-00:00:01.30", 10.0),    # 两次采样之间跨过一天：天数折错就成了负数
])
def test_每会话cpu_读ps累计时间(mac, monkeypatch, t0, t1, pct):
    mac(run=_Run(times=[t0, t1]))
    _clock(monkeypatch)
    got = sm.proc_map(cpu_sample_sec=1.0)
    assert got[SID]["pid"] == 2344
    assert got[SID]["cpu_pct"] == pct


@pytest.mark.parametrize("times", [[None], ["x", "y"]])
def test_每会话cpu_读不出时是None_不是0(mac, monkeypatch, times):
    mac(run=_Run(times=times))
    _clock(monkeypatch)
    assert sm.proc_map(cpu_sample_sec=1.0)[SID]["cpu_pct"] is None


@pytest.mark.skipif(sys.platform != "darwin", reason="只在 macOS 上能真调 sysctl / vm_stat / Mach")
def test_真机macOS读得出来():
    w = sm.wsl_stats()
    assert 0 < w["mem_used_gb"] <= w["mem_total_gb"]
    assert w["cpu_pct"] is not None and 0 <= w["cpu_pct"] <= 100
