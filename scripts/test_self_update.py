"""自动升级（0.62.0）：main 上的鸡排哥比在跑的新才装、只从 main 装、装失败不吞掉下一轮。

用真 git：一个裸仓库当 origin，一个克隆当工作区。main 上的 `install_extension.sh` 换成替身，
它只在 `$FAKE_EXT_DIR` 里建 `<id>-<版本>` 目录（真装要 npm 与 VS Code）。
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import adapter  # noqa: E402
import self_update as su  # noqa: E402

SUB = "tools/cb"
EXT_ID = "cutletbro.cutlet-bro"
FAKE_INSTALL = """#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ver="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['version'])" "$here/../vscode-extension/package.json")"
echo "fake install $ver from $here"
[ -n "${FAKE_FAIL:-}" ] && { echo "boom" >&2; exit 1; }
[ -n "${FAKE_NOWHERE:-}" ] && exit 0
mkdir -p "$FAKE_EXT_DIR/cutletbro.cutlet-bro-$ver"
echo "$here" > "$FAKE_EXT_DIR/cutletbro.cutlet-bro-$ver/from"
"""


def git(cwd, *args):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return r.stdout


def publish(work: Path, version: str, publisher="cutletbro", name="cutlet-bro"):
    """在工作区里提交一版扩展源码并推上 origin/main。"""
    ext = work / SUB / "vscode-extension"
    ext.mkdir(parents=True, exist_ok=True)
    (ext / "package.json").write_text(json.dumps({"publisher": publisher, "name": name, "version": version}))
    sc = work / SUB / "scripts"
    sc.mkdir(parents=True, exist_ok=True)
    (sc / "install_extension.sh").write_text(FAKE_INSTALL)
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", f"v{version}")
    git(work, "push", "-q", "origin", "HEAD:main")


@pytest.fixture
def env(tmp_path, monkeypatch):
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    work = tmp_path / "work"
    subprocess.run(["git", "clone", "-q", str(origin), str(work)], check=True, capture_output=True)
    git(work, "config", "user.email", "t@example.com")
    git(work, "config", "user.name", "t")
    git(work, "checkout", "-q", "-b", "main")
    publish(work, "0.61.2")
    git(work, "fetch", "-q", "origin")
    cfg = tmp_path / "cutlet-bro.config.json"
    cfg.write_text(json.dumps({"version": 1, "selfUpdate": {"dir": SUB}}))
    adapter.set_path(str(cfg))
    monkeypatch.setattr(su, "STATE_DIR", str(tmp_path / "state"))
    extdir = tmp_path / "extensions"
    extdir.mkdir()
    monkeypatch.setenv("FAKE_EXT_DIR", str(extdir))
    for k in ("FAKE_FAIL", "FAKE_NOWHERE"):
        monkeypatch.delenv(k, raising=False)
    yield {"work": work, "ext": extdir, "cfg": cfg, "tmp": tmp_path}
    adapter.set_path(None)


def run(env, current, repos=None):
    return su.run(current, EXT_ID, str(env["ext"]), repos or [str(env["work"])])


def test_version_compare():
    assert su.newer("0.62.0", "0.61.2") and su.newer("0.61.10", "0.61.9") and su.newer("1.0", "0.99.99")
    assert not su.newer("0.61.2", "0.61.2") and not su.newer("0.61.0", "0.61.2")
    assert not su.newer("0.62.0-beta", "0.61.2") and not su.newer("0.62.0", "") and not su.newer(None, "0.1")


def test_unconfigured_does_nothing(env, tmp_path):
    cfg = tmp_path / "plain.json"
    cfg.write_text(json.dumps({"version": 1}))
    adapter.set_path(str(cfg))
    assert run(env, "0.0.1") == {"status": "unconfigured"}
    assert not list(env["ext"].iterdir())


def test_bad_config_reports_not_installs(env):
    env["cfg"].write_text(json.dumps({"version": 1, "selfUpdate": {"dir": "/abs"}}))
    adapter.reset()
    r = run(env, "0.0.1")
    assert r["status"] == "config-error" and "selfUpdate" in r["error"]


def test_up_to_date_and_never_downgrades(env):
    assert run(env, "0.61.2")["status"] == "up-to-date"
    assert run(env, "0.63.0")["status"] == "up-to-date"      # 手动从分支装了更高的版本
    assert not list(env["ext"].iterdir())


def test_newer_on_main_installs_from_main_only(env):
    publish(env["work"], "0.62.0")
    # 工作区里改了还没推的东西不该进自动装的包：main 上的才算
    (env["work"] / SUB / "vscode-extension" / "package.json").write_text(
        json.dumps({"publisher": "cutletbro", "name": "cutlet-bro", "version": "0.99.0"}))
    r = run(env, "0.61.2")
    assert r["status"] == "installed" and r["version"] == "0.62.0" and r["by"] == "self", r
    got = env["ext"] / f"{EXT_ID}-0.62.0"
    assert got.is_dir()
    assert not str(env["work"]) in (got / "from").read_text()      # 装的是导出的临时目录，不是工作区
    state = json.loads((Path(su.STATE_DIR) / "self-update.json").read_text())
    assert state["ok"] and state["version"] == "0.62.0"
    # 同一版本第二轮不再装
    (got / "from").unlink()
    r2 = run(env, "0.61.2")
    assert r2["status"] == "installed" and r2["by"] == "already" and not (got / "from").exists()


def test_fetch_picks_up_new_main(env, tmp_path):
    """别人往 origin 推了新版：本地还没 fetch，这一轮先 fetch 再比。"""
    other = tmp_path / "other"
    subprocess.run(["git", "clone", "-q", str(tmp_path / "origin.git"), str(other)], check=True, capture_output=True)
    git(other, "config", "user.email", "t@example.com")
    git(other, "config", "user.name", "t")
    publish(other, "0.62.1")
    r = run(env, "0.61.2")
    assert r["status"] == "installed" and r["version"] == "0.62.1"


def test_fetch_failure_skips_round(env):
    publish(env["work"], "0.62.0")
    git(env["work"], "remote", "set-url", "origin", str(env["tmp"] / "gone.git"))
    r = run(env, "0.61.2")
    assert r["status"] == "fetch-failed" and r["error"]
    assert not list(env["ext"].iterdir())


def test_install_failure_logs_and_retries_next_round(env, monkeypatch):
    publish(env["work"], "0.62.0")
    monkeypatch.setenv("FAKE_FAIL", "1")
    r = run(env, "0.61.2")
    assert r["status"] == "failed" and r["version"] == "0.62.0" and "退出码" in r["error"]
    assert "boom" in (Path(su.STATE_DIR) / "self-update.log").read_text()
    monkeypatch.delenv("FAKE_FAIL")
    assert run(env, "0.61.2")["status"] == "installed"


def test_exit_zero_but_not_in_our_extension_dir_is_failure(env, monkeypatch):
    publish(env["work"], "0.62.0")
    monkeypatch.setenv("FAKE_NOWHERE", "1")
    r = run(env, "0.61.2")
    assert r["status"] == "failed" and "没有" in r["error"]


def test_other_extension_in_repo_is_not_ours(env):
    publish(env["work"], "9.0.0", publisher="someone", name="else")
    assert run(env, "0.61.2")["status"] == "no-repo"


def test_repo_found_from_subdir_and_non_repo_skipped(env, tmp_path):
    publish(env["work"], "0.62.0")
    plain = tmp_path / "plain"
    plain.mkdir()
    r = run(env, "0.61.2", repos=[str(plain), str(env["work"] / SUB)])
    assert r["status"] == "installed" and r["repo"] == str(env["work"])
    assert run(env, "0.61.2", repos=[str(plain)])["status"] == "no-repo"


def test_busy_when_another_window_installs(env):
    import fcntl
    publish(env["work"], "0.62.0")
    os.makedirs(su.STATE_DIR, exist_ok=True)
    with open(su._paths()[0], "a") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        assert run(env, "0.61.2")["status"] == "busy"
    assert not list(env["ext"].iterdir())


def test_cli_prints_one_json_line(env, capsys):
    assert su.main(["--current", "0.61.2", "--ext-id", EXT_ID, "--ext-dir", str(env["ext"]),
                    "--repo", str(env["work"])]) == 0
    out = capsys.readouterr().out.strip().splitlines()
    assert json.loads(out[-1])["status"] == "up-to-date"


def test_cli_installs_into_macos_local_extensions(env, monkeypatch, capsys):
    extdir = env["tmp"] / "home" / ".vscode" / "extensions"
    monkeypatch.setenv("FAKE_EXT_DIR", str(extdir))
    publish(env["work"], "0.62.0")
    assert su.main(["--current", "0.61.2", "--ext-id", EXT_ID, "--ext-dir", str(extdir),
                    "--repo", str(env["work"])]) == 0
    result = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert result["status"] == "installed" and result["by"] == "self", result
    assert (extdir / f"{EXT_ID}-0.62.0" / "from").is_file()
