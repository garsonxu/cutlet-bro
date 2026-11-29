"""Codex线结束后读取rollout并物化用量；看板不调用本模块的采集入口。

只读sessions/rollout-*.jsonl。权限不足时仅采集子进程以codex身份经sudo运行；文件由调用者原子写入，
不包含会话正文。events保存累计值的差值及时间戳，读取时可按当前周界筛选。
"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tempfile
import time

TOKEN_FIELDS = ("input_tokens", "cached_input_tokens", "output_tokens")
USAGE_VERSION = 1


def token_usage(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("invalid token usage")
    out = {key: raw.get(key) for key in TOKEN_FIELDS}
    if any(type(n) is not int or n < 0 for n in out.values()):
        raise ValueError("invalid token count")
    if out["cached_input_tokens"] > out["input_tokens"]:
        raise ValueError("cached input exceeds input")
    return out


def _belongs(cwd, run_dir: Path) -> bool:
    if not isinstance(cwd, str):
        return False
    root, path = PurePosixPath(str(run_dir)), PurePosixPath(cwd)
    try:
        name = path.relative_to(root.parent).parts[0]
    except (ValueError, IndexError):
        return False
    # Codex评审由codex-line在同级的<run>-r1目录运行，不能漏掉，也不能误收相邻线。
    return name == root.name or re.fullmatch(re.escape(root.name) + r"-r\d+", name) is not None


def collect_usage(sessions_dir: Path, run_dir: Path) -> dict:
    models, events, errors = {}, [], set()
    files = 0

    def denied(exc):
        raise exc

    for directory, _dirs, names in os.walk(sessions_dir, onerror=denied):
        for name in sorted(names):
            if not (name.startswith("rollout-") and name.endswith(".jsonl")):
                continue
            path = Path(directory) / name
            # codex能在会话目录里放链接或FIFO：不跟链接、不阻塞，只读普通文件。
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError as exc:
                if isinstance(exc, PermissionError):
                    raise
                continue
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                os.close(fd)
                continue
            with os.fdopen(fd, encoding="utf-8") as stream:
                try:
                    meta = json.loads(next(stream))
                except (ValueError, StopIteration):
                    continue
                if not isinstance(meta, dict) or meta.get("type") != "session_meta":
                    continue
                payload = meta.get("payload")
                if not isinstance(payload, dict) or not _belongs(payload.get("cwd"), run_dir):
                    continue
                files += 1
                model = "<unknown>"
                seen_usage = False
                previous = {key: 0 for key in TOKEN_FIELDS}
                for line in stream:
                    try:
                        row = json.loads(line)
                        payload = row.get("payload") or {}
                        if row.get("type") == "turn_context":
                            model = payload.get("model") or "<unknown>"
                            if not isinstance(model, str):
                                raise ValueError("invalid model")
                            models.setdefault(model, dict.fromkeys(TOKEN_FIELDS, 0))
                        if row.get("type") != "event_msg" or payload.get("type") != "token_count":
                            continue
                        info = payload.get("info")
                        if info is None:
                            continue
                        total = token_usage(info.get("total_token_usage"))
                        delta = {key: total[key] - previous[key] for key in TOKEN_FIELDS}
                        if any(n < 0 for n in delta.values()) or delta["cached_input_tokens"] > delta["input_tokens"]:
                            raise ValueError("cumulative usage decreased")
                        at = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
                        if at.tzinfo is None:
                            raise ValueError("timestamp has no time zone")
                        seen_usage = True
                        bucket = models.setdefault(model, dict.fromkeys(TOKEN_FIELDS, 0))
                        for key in TOKEN_FIELDS:
                            bucket[key] += delta[key]
                        # 重复通知的累计数相同，不能再次计费；首条全零仍是一份有效读数。
                        if any(delta.values()) or not any(previous.values()):
                            events.append([at.timestamp(), model, *delta.values()])
                        previous = total
                    except (ValueError, KeyError, TypeError, AttributeError):
                        errors.add("invalid_rollout_usage")
                if not seen_usage:
                    errors.add("missing_rollout_usage")
    return dict(version=USAGE_VERSION, models=models, events=events, rollout_files=files,
                read_at=time.time(), errors=sorted(errors))


def materialize(sessions_dir: Path, run_dir: Path, output: Path, started: float, ended: float) -> dict:
    """只在_run结束后调用；同一轮结束的重复调用不再扫描rollout。"""
    identity = dict(run_dir=str(run_dir), started=started, ended=ended)
    try:
        old = json.loads(output.read_text(encoding="utf-8"))
        if old.get("version") == USAGE_VERSION and all(old.get(k) == v for k, v in identity.items()):
            return old
    except (OSError, ValueError, AttributeError):
        pass
    try:
        usage = collect_usage(sessions_dir, run_dir)
    except PermissionError:
        # 以codex身份采集，不用root：会话目录归codex，root去读会跟着codex放的链接走。脚本经stdin交给
        # python -I，codex不需要能读宿主仓库工作树；cwd取/，免得codex进不去调用方的当前目录。
        with open(__file__, encoding="utf-8") as source:
            result = subprocess.run(["sudo", "-n", "runuser", "-u", "codex", "--", sys.executable, "-I", "-", "collect",
                                     "--sessions-dir", str(sessions_dir), "--run-dir", str(run_dir)],
                                    stdin=source, check=True, capture_output=True, text=True, timeout=60, cwd="/")
        usage = json.loads(result.stdout)
    # 标价的唯一来源在codex_source；提权的采集子进程不加载看板模块。
    from codex_source import CODEX_PRICE_USD_PER_M
    usage.update(identity, unknown_models=sorted(set(usage["models"]) - CODEX_PRICE_USD_PER_M.keys()))
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix=".codex-usage-", dir=output.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(usage, stream, ensure_ascii=False)
            stream.write("\n")
            os.fchmod(stream.fileno(), 0o644)
        os.replace(temp, output)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    return usage


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("collect", "materialize"))
    parser.add_argument("--sessions-dir", type=Path, required=True)
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--started", type=float)
    parser.add_argument("--ended", type=float)
    args = parser.parse_args()
    try:
        if args.action == "collect":
            print(json.dumps(collect_usage(args.sessions_dir, args.run_dir)))
        else:
            if args.output is None or args.started is None or args.ended is None:
                parser.error("materialize requires --output, --started and --ended")
            materialize(args.sessions_dir, args.run_dir, args.output, args.started, args.ended)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Codex usage unavailable: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
