#!/usr/bin/env python3
"""本机进程与Python版本探针，只依赖标准库和系统命令。

只支持sys.platform为linux或darwin的进程信息；其他平台返回读不到的值。
Linux的stat启动时刻保留第22字段的原样字符串，argv保留NUL分隔的原始字节，
调用方按原有规则解码或比较，不改变参数边界。

darwin的lstart同时受时区与locale影响。我们自己写、自己读的等待心跳使用
proc_starttime，固定TZ=UTC、LC_ALL=C，避免不同进程的locale导致不相等。
CLI注册表procStart的写入locale无法核实，proc_start_matches分别以UTC+C和
UTC+当前locale读取，任一相等就采用；都读不到返回None。不能把CLI记录直接
按自有心跳的固定locale比较。Linux不需要这两次读取。

本模块须能在Python 3.9上import并运行--check-python；下限检查由入口显式调用。
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

PY_MIN = (3, 10)
_COMMAND_TIMEOUT = 2
_OWN_PID_DOMAIN = None


def _command(argv: list[str], *, env=None) -> str | None:
    try:
        res = subprocess.run(argv, capture_output=True, text=True,
                             timeout=_COMMAND_TIMEOUT, check=False, env=env)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return res.stdout if res.returncode == 0 else None


def darwin_ps(pid: int, field: str, *, c_locale: bool = False) -> str | None:
    """ps字段去首尾空白；lstart总在UTC下读，c_locale另固定LC_ALL=C。"""
    if sys.platform != "darwin":
        return None
    try:
        argv = ["ps", "-ww", "-o", f"{field}=", "-p", str(int(pid))]
    except (TypeError, ValueError, OverflowError):
        return None
    env = {**os.environ, "TZ": "UTC"} if field == "lstart" else None
    if env is not None and c_locale:
        env["LC_ALL"] = "C"
    raw = _command(argv, env=env)
    return raw.strip() if raw is not None else None


def registry_checkable() -> bool:
    """能否校验注册表；macOS先确认ps可用，避免把读失败当进程消失。"""
    if sys.platform == "darwin":
        return darwin_ps(os.getpid(), "pid") is not None
    return sys.platform == "linux" and os.path.isdir("/proc/self")


def proc_alive(pid: int) -> bool:
    if sys.platform == "darwin":
        return darwin_ps(pid, "pid") is not None
    return sys.platform == "linux" and os.path.isdir(f"/proc/{pid}")


def proc_stat_fields(pid: int) -> list[str] | None:
    """Linux stat最后一个')'之后的字段，下标0为字段3，19为启动时刻。"""
    if sys.platform != "linux":
        return None
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as fh:
            data = fh.read()
    except Exception:
        return None
    return data[data.rfind(")") + 2:].split()


def proc_is_zombie(pid: int) -> bool | None:
    """僵尸进程为True；读不到进程状态返回None。"""
    if sys.platform == "darwin":
        state = darwin_ps(pid, "stat")
        return state.startswith("Z") if state else None
    fields = proc_stat_fields(pid)
    return fields[0] == "Z" if fields else None


def proc_starttime(pid: int) -> str | None:
    """进程启动标识：Linux原样clock tick，darwin的UTC+C locale lstart。"""
    if sys.platform == "darwin":
        return darwin_ps(pid, "lstart", c_locale=True) or None
    f = proc_stat_fields(pid)
    return f[19] if f is not None and len(f) > 19 else None


def proc_start_matches(pid: int, recorded: str) -> bool | None:
    """CLI注册表的procStart是否匹配；全部读不到返回None。"""
    if sys.platform == "darwin":
        starts = [darwin_ps(pid, "lstart", c_locale=True) or None,
                  darwin_ps(pid, "lstart") or None]
    else:
        starts = [proc_starttime(pid)]
    readable = [start for start in starts if start is not None]
    return recorded in readable if readable else None


def proc_ppid(pid: int) -> int:
    """父进程pid；读不到返回0。"""
    if sys.platform == "darwin":
        v = darwin_ps(pid, "ppid")
        return int(v) if v and v.isdigit() else 0
    f = proc_stat_fields(pid)
    try:
        return int(f[1]) if f is not None and len(f) > 1 else 0
    except ValueError:
        return 0


def proc_argv(pid: int) -> list[bytes] | None:
    """Linux保留cmdline.split(NUL)的字节；macOS的ps只能按空白切参数。"""
    if sys.platform == "darwin":
        args = darwin_ps(pid, "args")
        return [a.encode("utf-8") for a in args.split()] if args is not None else None
    if sys.platform != "linux":
        return None
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            return fh.read().split(b"\0")
    except Exception:
        return None


def all_argv() -> list[list[bytes]] | None:
    """全机进程argv；Linux保留NUL边界，macOS一次ps快照按空白切分。读不到表返回None。"""
    if sys.platform == "darwin":
        table = _command(["ps", "-A", "-ww", "-o", "args="])
        return [[a.encode("utf-8") for a in line.split()] for line in table.splitlines()] if table is not None else None
    if sys.platform != "linux":
        return None
    proc = Path("/proc")
    if not proc.is_dir():
        return None
    try:
        entries = list(proc.iterdir())
    except OSError:
        return None
    out = []
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            out.append((entry / "cmdline").read_bytes().split(b"\0"))
        except OSError:
            continue
    return out


def proc_children(pid: int) -> list[int] | None:
    """直接子进程；Linux遍历所有线程，macOS只取一次全机pid/ppid表。"""
    if sys.platform == "darwin":
        # BSD ps把最后一个关键字=之后到参数结尾都当表头：pid=,ppid=只出pid一列，须分两个-o。
        table = _command(["ps", "-A", "-o", "pid=", "-o", "ppid="])
        if table is None:
            return None
        try:
            pairs = [tuple(map(int, line.split())) for line in table.splitlines() if line.strip()]
            return sorted({child for child, parent in pairs if parent == int(pid)})
        except (TypeError, ValueError, OverflowError):
            return None
    if sys.platform != "linux":
        return None
    try:
        tasks = os.listdir(f"/proc/{int(pid)}/task")
        out = set()
        for task in tasks:
            try:
                with open(f"/proc/{int(pid)}/task/{task}/children", encoding="utf-8") as fh:
                    out.update(int(x) for x in fh.read().split())
            except FileNotFoundError:
                continue  # 采样期间线程退出
        return sorted(out)
    except (OSError, TypeError, ValueError, OverflowError):
        return None


def own_pid_domain() -> str | None:
    """CLI使用的pid命名空间标识；Linux进程内缓存，macOS为darwin。"""
    global _OWN_PID_DOMAIN
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform != "linux":
        return None
    if _OWN_PID_DOMAIN is None:
        try:
            with open("/etc/machine-id", encoding="utf-8") as fh:
                mid = fh.read().strip()
        except Exception:
            mid = ""
        try:
            ns = os.readlink("/proc/self/ns/pid")
        except Exception:
            ns = ""
        _OWN_PID_DOMAIN = f"linux:{mid}:{ns}"
    return _OWN_PID_DOMAIN


def host_epoch() -> str | None:
    """本次本机启动标识：boot_id/bootsessionuuid加PID 1启动时刻。"""
    if sys.platform == "darwin":
        boot = (_command(["sysctl", "-n", "kern.bootsessionuuid"]) or "").strip()
        start = proc_starttime(1)
        return f"{boot}:{start}" if boot and start else None
    if sys.platform != "linux":
        return None
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="utf-8") as fh:
            boot = fh.read().strip()
        with open("/proc/1/stat", encoding="utf-8") as fh:
            stat = fh.read()
        start = stat.rsplit(")", 1)[1].split()[19]
        return f"{boot}:{start}" if boot else None
    except (OSError, IndexError):
        return None


def boot_time() -> int:
    """开机时刻，Unix整数秒；读不到返回0。"""
    if sys.platform == "darwin":
        raw = _command(["sysctl", "-n", "kern.boottime"])
        match = re.search(r"\bsec\s*=\s*(\d+)\b", raw or "")
        return int(match[1]) if match else 0
    if sys.platform != "linux":
        return 0
    try:
        with open("/proc/stat", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("btime "):
                    return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return 0


def loadavg() -> list[float] | None:
    """1、5、15分钟负载，保持调用方原有list形状；读不到返回None。"""
    if sys.platform not in ("linux", "darwin"):
        return None
    try:
        return list(os.getloadavg())
    except (AttributeError, OSError):
        return None


def proc_cwd(pid: int) -> str | None:
    """进程工作目录；macOS缺少lsof或命令超时均返回None。"""
    if sys.platform == "darwin":
        try:
            raw = _command(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", str(int(pid))])
        except (TypeError, ValueError, OverflowError):
            return None
        for line in (raw or "").splitlines():
            if line.startswith("n"):
                return line[1:] or None
        return None
    if sys.platform == "linux":
        try:
            return os.readlink(f"/proc/{pid}/cwd")
        except OSError:
            return None
    return None


def require_python() -> None:
    """供入口显式检查Python下限；模块本身能由Python 3.9加载。"""
    if sys.version_info[:2] < PY_MIN:
        need = "%d.%d" % PY_MIN
        current = "%d.%d" % sys.version_info[:2]
        print(f"需要Python {need}或更新，当前为{current}；macOS可用Homebrew装：brew install python",
              file=sys.stderr)
        sys.exit(2)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-python", action="store_true", required=True)
    parser.parse_args(argv)
    current = "%d.%d" % sys.version_info[:2]
    if sys.version_info[:2] < PY_MIN:
        print(f"cutlet-python too-old {current} need {'%d.%d' % PY_MIN}")
    else:
        print(f"cutlet-python ok {current}")
    require_python()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
