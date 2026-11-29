"""自动升级（0.62.0）：仓库 main 上的鸡排哥比本机在跑的新，就从 main 打包装进本机 VS Code。

合并和安装原来是两件事：安装只在 `/env-init`、迁移末尾，或改版本的那条线自己记得时才跑，而改版本的线常在 worktree、
对端或无头会话里，合完就退出。这里把安装交给扩展自己：激活时和
每 30 分钟调一次本脚本，判据、锁、日志都在这里，扩展只管调、弹「已升级到 x.y.z，Reload Window 生效」。

一轮做什么：
  1. 适配配置 `selfUpdate.dir` 没写 → `unconfigured`，什么都不做（上游与不在源码仓库里用的人）；
  2. 在 `--repo` 给的目录里找 git 仓库，`origin/main` 上有 `<dir>/vscode-extension/package.json`、且
     publisher.name 就是在跑的这个扩展的，才算源码仓库；先 `git fetch origin main`，失败就跳过这一轮（`fetch-failed`）；
  3. main 上的版本不比 `--current` 新 → `up-to-date`。只升不降：手动从分支装了更高的版本，main 追上之前不动它；
  4. 扩展目录里已有这个版本（别的窗口或手动装过）→ `installed`，不再装；
  5. 否则 `git archive` 出 main 上的 `<dir>`，跑里面的 `scripts/install_extension.sh`。只装 main：共享工作树上
     别人没合的改动不进自动装的包，要带它们得手动装。装完扩展目录里有这个版本才算 `installed`，否则 `failed`，
     不弹错误框，下一轮重试。

同一时刻只有一个进程在装（几个 VS Code 窗口各自调，`busy` 的直接返回）。每轮结果写进状态文件，装的输出追加进日志，
都在 `~/.config/session-board/`。最后一行打印一个 JSON 对象，退出码恒为 0（参数错除外），扩展只读那一行。

用法：
  python3 self_update.py --current 0.61.2 --ext-id 宿主仓库.cutlet-bro \\
      --ext-dir ~/.vscode-server/extensions --repo /workspaces/宿主仓库 [--repo ...]
  macOS本机：
  python3 self_update.py --current 0.61.2 --ext-id 宿主仓库.cutlet-bro \\
      --ext-dir ~/.vscode/extensions --repo ~/宿主仓库 [--repo ...]
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

import adapter

STATE_DIR = os.path.expanduser("~/.config/session-board")
REMOTE, BRANCH = "origin", "main"
FETCH_TIMEOUT_S = 60
INSTALL_TIMEOUT_S = 15 * 60      # npm ci + 打包 + 安装，冷缓存实测两分钟内；remote-cli 自己限时 60 秒
LOG_KEEP_BYTES = 256 * 1024      # 日志超过这么大就只留后半截


def _paths() -> tuple:
    """(锁, 状态, 日志)。锁单独一个文件，理由同 `session_board._auto_archive_paths`。"""
    return (os.path.join(STATE_DIR, "self-update.lock"),
            os.path.join(STATE_DIR, "self-update.json"),
            os.path.join(STATE_DIR, "self-update.log"))


def parse_version(v) -> "tuple | None":
    """`0.61.2` → (0, 61, 2)；认不出返回 None（不拿认不出的版本号去比大小）。"""
    if not isinstance(v, str):
        return None
    parts = v.strip().split(".")
    if not parts or not all(p.isdigit() for p in parts):
        return None
    return tuple(int(p) for p in parts)


def newer(main_v: str, current_v: str) -> bool:
    a, b = parse_version(main_v), parse_version(current_v)
    return a is not None and b is not None and a > b


def _git(repo: str, *args, timeout: float = 30) -> "subprocess.CompletedProcess":
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=timeout)


def _main_package(repo: str, sub: str) -> "dict | None":
    try:
        r = _git(repo, "show", f"{REMOTE}/{BRANCH}:{sub}/vscode-extension/package.json")
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode != 0:
        return None
    try:
        d = json.loads(r.stdout)
    except ValueError:
        return None
    return d if isinstance(d, dict) else None


def _ext_id(pkg: dict) -> str:
    return f"{pkg.get('publisher', '')}.{pkg.get('name', '')}".lower()


def find_repo(cands: list, sub: str, ext_id: str) -> str:
    """候选目录里第一个 origin/main 上有这个扩展源码的 git 仓库的根；没有返回空串。比的是上一次 fetch 到的 main。"""
    seen = set()
    for c in cands:
        try:
            r = _git(c, "rev-parse", "--show-toplevel", timeout=10)
        except (OSError, subprocess.SubprocessError):
            continue
        top = r.stdout.strip()
        if r.returncode != 0 or not top or top in seen:
            continue
        seen.add(top)
        pkg = _main_package(top, sub)
        if pkg and _ext_id(pkg) == ext_id.lower():
            return top
    return ""


def _installed_dir(ext_dir: str, ext_id: str, ver: str) -> str:
    """扩展目录里这个版本的目录；没有返回空串。VS Code 用 `<publisher>.<name>-<版本>`，大小写照 package.json。"""
    try:
        names = os.listdir(ext_dir)
    except OSError:
        return ""
    want = f"{ext_id}-{ver}".lower()
    hit = next((n for n in names if n.lower() == want), "")
    return os.path.join(ext_dir, hit) if hit else ""


def _log(text: str) -> None:
    path = _paths()[2]
    try:
        if os.path.getsize(path) > LOG_KEEP_BYTES:
            with open(path, "rb") as fh:
                fh.seek(-LOG_KEEP_BYTES // 2, os.SEEK_END)
                tail = fh.read()
            with open(path, "wb") as fh:
                fh.write(tail)
    except OSError:
        pass
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(text if text.endswith("\n") else text + "\n")


def _save(state: dict) -> None:
    path = _paths()[1]
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, ensure_ascii=False)
    os.replace(tmp, path)


def _install(repo: str, sub: str, ver: str) -> "tuple[int, str]":
    """把 main 上的 `<sub>` 导出到临时目录，跑里面的 install_extension.sh。→ (退出码, 输出)。"""
    tmp = tempfile.mkdtemp(prefix="cutlet-bro-update-")
    try:
        tar = os.path.join(tmp, "src.tar")
        r = _git(repo, "archive", "--format=tar", f"--output={tar}", f"{REMOTE}/{BRANCH}", sub, timeout=120)
        if r.returncode != 0:
            return 1, f"git archive 失败：{r.stderr.strip()[-400:]}"
        r = subprocess.run(["tar", "-xf", tar, "-C", tmp], capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            return 1, f"解包失败：{r.stderr.strip()[-400:]}"
        script = os.path.join(tmp, sub, "scripts", "install_extension.sh")
        if not os.path.isfile(script):
            return 1, f"main 上没有 {sub}/scripts/install_extension.sh"
        try:
            r = subprocess.run(["bash", script], capture_output=True, text=True, timeout=INSTALL_TIMEOUT_S,
                               stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return 1, f"安装超过 {INSTALL_TIMEOUT_S} 秒没跑完"
        return r.returncode, (r.stdout + r.stderr)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def run(current: str, ext_id: str, ext_dir: str, repos: list, now: "float | None" = None) -> dict:
    now = time.time() if now is None else now
    if adapter.config_error():
        return {"status": "config-error", "error": adapter.config_error()}
    cfg = adapter.config().get("selfUpdate")
    if not cfg:
        return {"status": "unconfigured"}
    sub = cfg["dir"]
    repo = find_repo(repos, sub, ext_id)
    if not repo:
        return {"status": "no-repo"}
    try:
        r = _git(repo, "fetch", "--quiet", REMOTE, BRANCH, timeout=FETCH_TIMEOUT_S)
        fetch_err = "" if r.returncode == 0 else (r.stderr.strip()[-400:] or f"退出码{r.returncode}")
    except (OSError, subprocess.SubprocessError) as e:
        fetch_err = f"{type(e).__name__}: {e}"
    if fetch_err:
        return {"status": "fetch-failed", "repo": repo, "error": fetch_err}
    pkg = _main_package(repo, sub)
    ver = (pkg or {}).get("version", "")
    if not pkg or _ext_id(pkg) != ext_id.lower() or parse_version(ver) is None:
        return {"status": "no-repo", "repo": repo}
    if not newer(ver, current):
        return {"status": "up-to-date", "version": ver, "repo": repo}
    if _installed_dir(ext_dir, ext_id, ver):
        return {"status": "installed", "version": ver, "repo": repo, "by": "already"}
    os.makedirs(STATE_DIR, exist_ok=True)
    lock = open(_paths()[0], "a")
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {"status": "busy", "version": ver}
        if _installed_dir(ext_dir, ext_id, ver):      # 拿锁前别的窗口刚装完
            return {"status": "installed", "version": ver, "repo": repo, "by": "already"}
        _log(f"=== {time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(now))}Z 从 {repo} 的 {REMOTE}/{BRANCH} 装 {ver}"
             f"（在跑 {current}）")
        rc, out = _install(repo, sub, ver)
        _log(out)
        ok = rc == 0 and bool(_installed_dir(ext_dir, ext_id, ver))
        err = "" if ok else (f"退出码{rc}" if rc else f"装完 {ext_dir} 里没有 {ext_id}-{ver}（装进了别的 VS Code 服务端？）")
        _save({"version": ver, "at": now, "ok": ok, "error": err})
        if ok:
            return {"status": "installed", "version": ver, "repo": repo, "by": "self"}
        return {"status": "failed", "version": ver, "repo": repo, "error": err, "log": _paths()[2]}
    finally:
        lock.close()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="main 上的鸡排哥比在跑的新就装上")
    ap.add_argument("--current", required=True, help="在跑的扩展版本")
    ap.add_argument("--ext-id", required=True, help="publisher.name")
    ap.add_argument("--ext-dir", required=True, help="扩展装在哪个目录（在跑的扩展所在目录的上一级）")
    ap.add_argument("--repo", action="append", default=[], help="找源码仓库的候选目录（工作区目录），可多个")
    args = ap.parse_args(argv)
    try:
        out = run(args.current, args.ext_id, os.path.expanduser(args.ext_dir), args.repo)
    except Exception as e:      # 扩展只读最后一行；这里任何意外都不该变成一个弹窗
        out = {"status": "failed", "error": f"{type(e).__name__}: {e}"}
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
