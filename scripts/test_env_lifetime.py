"""`ona_env_lifetime()`（看板顶栏右上角那行到期日）的回归守卫。

守三件事：
① **不在 Ona 与「在 Ona 却取不到」分得开**：前者 None、不 fork CLI；后者带成因的 `{error}`，
   扩展据此说出原因。两者都不画的话，提醒坏了和本来就没有从外面看一模一样。
② **绝不抛**：它在 `--json-full` 的字典字面量里，抛一次整份看板就取数失败。
③ **缓存**：看板每 5 秒调一次，缓存失灵就是每 5 秒 fork 一次 CLI；负缓存要带着成因。

认哪台环境交给 CLI（不解平台令牌），理由写在 `system_metrics.py` 那一节的注释里。
"""

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

import system_metrics as sm

ENV_A = "01a11ecc-987d-758b-ac7e-812e20bd6ad0"
CREATED = "2026-10-09T03:54:47.293385Z"
LOCKDOWN = "2026-11-08T03:54:47.293385Z"
# 期望值在这里自己算，不借 `sm._parse_ts`（测试不许跨模块取私名，见 test_eeg_boundary_gate.py）
CREATED_TS = datetime.fromisoformat(CREATED.replace("Z", "+00:00")).timestamp()
LOCKDOWN_TS = datetime.fromisoformat(LOCKDOWN.replace("Z", "+00:00")).timestamp()
EXPIRES_TS = CREATED_TS + 28 * 86400


def _env_doc(env_id=ENV_A, lockdown=LOCKDOWN):
    meta = {"createdAt": CREATED}
    if lockdown is not None:
        meta["lockdownAt"] = lockdown
    # 照实测形状：`-o json` 回单元素数组
    return json.dumps([{"id": env_id, "metadata": meta}])


@pytest.fixture
def env(tmp_path, monkeypatch):
    """Ona 标记、缓存、CLI 三样都指进 tmp；`calls` 记 CLI 被 fork 了几次。"""
    tok = tmp_path / "token"
    tok.write_text("opaque")              # 只看在不在，内容不读
    monkeypatch.setattr(sm, "_ONA_MARKER", str(tok))
    monkeypatch.setattr(sm, "_USAGE_CACHE", str(tmp_path / "cache" / "usage.json"))
    monkeypatch.setattr(sm.shutil, "which", lambda name: f"/fake/{name}")
    state = {"calls": [], "kwargs": [], "stdout": _env_doc(), "rc": 0, "raise": None}

    def fake_run(argv, **kw):
        state["calls"].append(argv)
        state["kwargs"].append(kw)
        if state["raise"]:
            raise state["raise"]
        # `rc_seq` 给每次调用各自的退出码（测 context 回退），用完回到 `rc`
        rc = state["rc_seq"].pop(0) if state.get("rc_seq") else state["rc"]
        return subprocess.CompletedProcess(argv, rc, state["stdout"], "[WARN] new version")

    monkeypatch.setattr(sm.subprocess, "run", fake_run)
    state["marker"] = tok
    state["cache_dir"] = tmp_path / "cache"
    return state


def _cache_file(env):
    """缓存目录里那唯一一份（落盘名由 `_USAGE_CACHE` 派生，这里不抄派生规则）。"""
    files = list(env["cache_dir"].glob("*.json"))
    assert len(files) == 1, files
    return files[0]


def test_not_on_ona_returns_none_without_forking(env):
    env["marker"].unlink()
    assert sm.ona_env_lifetime() is None
    assert env["calls"] == []


def test_reads_lockdown_of_the_env_the_cli_reports(env, monkeypatch):
    t0 = CREATED_TS + 15 * 86400
    monkeypatch.setattr(sm.time, "time", lambda: t0)
    out = sm.ona_env_lifetime()
    assert out["env_id"] == ENV_A
    assert out["lockdown_at"] == LOCKDOWN_TS
    assert out["created_at"] == CREATED_TS
    assert out["expires_at"] == EXPIRES_TS
    assert out["seconds_left"] == round(EXPIRES_TS - t0)
    assert out["pct_used"] == 53.6           # 28天里过了15天
    assert env["calls"][0][1:3] == ["environment", "get"]
    assert "-o" in env["calls"][0] and "json" in env["calls"][0]


def test_no_created_at_means_no_pct(env):
    env["stdout"] = json.dumps([{"id": ENV_A, "metadata": {"lockdownAt": LOCKDOWN}}])
    out = sm.ona_env_lifetime()
    assert out["created_at"] is None and out["pct_used"] is None
    assert out["expires_at"] == LOCKDOWN_TS


@pytest.mark.parametrize("days", [10, 28, 35])
def test_expiry_uses_the_earlier_of_policy_and_platform(env, monkeypatch, days):
    lockdown = CREATED_TS + days * 86400
    env["stdout"] = _env_doc(lockdown=datetime.fromtimestamp(lockdown, timezone.utc).isoformat())
    monkeypatch.setattr(sm.time, "time", lambda: CREATED_TS + 5 * 86400)
    out = sm.ona_env_lifetime()
    due = min(EXPIRES_TS, lockdown)
    assert out["lockdown_at"] == lockdown
    assert out["expires_at"] == due
    assert out["seconds_left"] == round(due - (CREATED_TS + 5 * 86400))
    assert out["pct_used"] == round(5 * 86400 / (due - CREATED_TS) * 100, 1)


def test_less_than_two_days_before_platform_lock_is_already_expired(env, monkeypatch):
    monkeypatch.setattr(sm.time, "time", lambda: LOCKDOWN_TS - 86400)
    out = sm.ona_env_lifetime()
    assert out["expires_at"] == EXPIRES_TS
    assert out["lockdown_at"] == LOCKDOWN_TS
    assert out["seconds_left"] == -86400
    assert out["pct_used"] == 103.6


def test_legacy_raw_cache_gets_policy_expiry_without_refetching(env, monkeypatch):
    now = CREATED_TS + 15 * 86400
    monkeypatch.setattr(sm.time, "time", lambda: now)
    sm.ona_env_lifetime()
    path = _cache_file(env)
    legacy = {"v": 2, "ts": now, "data": {
        "env_id": ENV_A, "created_at": CREATED_TS, "lockdown_at": LOCKDOWN_TS,
    }}
    path.write_text(json.dumps(legacy))
    env["calls"].clear()
    out = sm.ona_env_lifetime()
    assert env["calls"] == []
    assert out["expires_at"] == EXPIRES_TS
    assert out["seconds_left"] == 13 * 86400
    assert out["pct_used"] == 53.6
    assert json.loads(path.read_text()) == legacy


def test_missing_lockdown_says_so(env):
    env["stdout"] = _env_doc(lockdown=None)
    assert sm.ona_env_lifetime() == {"error": "no-lockdown"}


def test_no_cli_says_so(env, monkeypatch):
    monkeypatch.setattr(sm.shutil, "which", lambda name: None)
    assert sm.ona_env_lifetime() == {"error": "no-cli"}
    assert env["calls"] == []


@pytest.mark.parametrize("how", ["rc", "garbage", "timeout", "no-id"])
def test_cli_failure_never_raises_and_says_so(env, how):
    if how == "rc":
        env["rc"] = 1
    elif how == "garbage":
        env["stdout"] = "not json"
    elif how == "no-id":
        env["stdout"] = json.dumps([{"metadata": {"lockdownAt": LOCKDOWN}}])
    else:
        env["raise"] = subprocess.TimeoutExpired("ona", 6)
    assert sm.ona_env_lifetime() == {"error": "cli-failed"}


def test_failing_active_context_falls_back_to_the_environment_context(env):
    """当前 context 的 PAT 过期（报错退出），改用 `environment` context 再问一次就取到。

    2026-11-11 实测：`default` context 存的 ONA_USER_PAT 过期后 `environment get` 报
    invalid access token，到期日一直显示「未知」；同一台机器 `--context environment` 能取到。
    """
    env["rc_seq"] = [1, 0]
    out = sm.ona_env_lifetime()
    assert out["env_id"] == ENV_A and out["lockdown_at"] == LOCKDOWN_TS
    assert len(env["calls"]) == 2
    assert "--context" not in env["calls"][0]          # 先按用户的当前 context 问
    i = env["calls"][1].index("--context")
    assert env["calls"][1][i + 1] == "environment"
    assert env["calls"][1][1:3] == ["environment", "get"]
    assert all(0 < kw["timeout"] <= 10 for kw in env["kwargs"])


def test_working_active_context_is_asked_only_once(env):
    sm.ona_env_lifetime()
    assert len(env["calls"]) == 1 and "--context" not in env["calls"][0]


def test_both_contexts_failing_says_cli_failed(env):
    env["rc"] = 1
    assert sm.ona_env_lifetime() == {"error": "cli-failed"}
    assert len(env["calls"]) == 2


def test_timeout_is_not_retried_with_another_context(env):
    """超时不换 context 再问：两次各卡满 6 秒会顶到扩展取数的 15 秒上限。"""
    env["raise"] = subprocess.TimeoutExpired("ona", 6)
    assert sm.ona_env_lifetime() == {"error": "cli-failed"}
    assert len(env["calls"]) == 1


def test_error_reasons_are_the_declared_set(env):
    """扩展侧按成因选文案（`env.why.*`），成因集合在 `ENV_LIFE_ERRORS` 一处声明。"""
    assert set(sm.ENV_LIFE_ERRORS) == {"no-cli", "cli-failed", "no-lockdown"}


def test_hit_is_served_from_cache(env):
    first = sm.ona_env_lifetime()
    second = sm.ona_env_lifetime()
    assert len(env["calls"]) == 1
    assert second["lockdown_at"] == first["lockdown_at"]


def test_cli_is_always_bounded_by_a_process_timeout(env):
    """CLI 卡住会拖住整份 `--json-full`：除了 `ona` 自己的 `--timeout`，进程这一层也要有上限。

    `ona` 的 `--timeout` 管的是它自己的请求；它要是卡在别处（启动、DNS、某个版本的 bug），
    只有 `subprocess.run(timeout=...)` 兜得住。上限要比扩展取数的 15 秒小得多。
    """
    sm.ona_env_lifetime()
    argv, kw = env["calls"][0], env["kwargs"][0]
    assert "--timeout" in argv
    assert isinstance(kw.get("timeout"), (int, float)) and 0 < kw["timeout"] <= 10, kw


def test_seconds_left_and_pct_are_recomputed_on_a_cache_hit(env, monkeypatch):
    """缓存只存平台给的两个时刻，`seconds_left` 与 `pct_used` 每次按当前时间现算。

    把它们也存进缓存的话，命中缓存的那 6 小时里「剩几天」与颜色档会停在落盘那一刻。
    """
    t0 = LOCKDOWN_TS - 10 * 86400
    monkeypatch.setattr(sm.time, "time", lambda: t0)
    first = sm.ona_env_lifetime()
    monkeypatch.setattr(sm.time, "time", lambda: t0 + 3600)
    second = sm.ona_env_lifetime()
    assert len(env["calls"]) == 1                      # 第二拍确实是命中缓存
    assert first["expires_at"] == second["expires_at"] == EXPIRES_TS
    assert first["seconds_left"] == round(EXPIRES_TS - t0)
    assert second["seconds_left"] == first["seconds_left"] - 3600
    assert second["pct_used"] > first["pct_used"]


def test_json_full_carries_env_lifetime(tmp_path):
    """`session_board.py --json-full` 的顶层 `env_lifetime` 就是 `ona_env_lifetime()` 的返回值。

    扩展侧的用例喂的是手写的 board 对象，接不到这一层：这一行被删或改名，到期日静默消失、
    两边测试照样全绿（独立复核的变异验证实测）。所以在子进程里把函数换成哨兵、
    真跑一遍 `main()`，看哨兵有没有出现在输出里。HOME 与 CLAUDE_CONFIG_DIR 一起钉进 tmp，
    同 `test_contract_gate.py` 的 `_board()`。
    """
    home = tmp_path / "home"
    home.mkdir()
    sentinel = {"env_id": "sentinel-env", "created_at": None, "lockdown_at": 1.0, "expires_at": 0.5,
                "seconds_left": 7, "pct_used": None}
    code = ("import sys, session_board as sb\n"
            f"sb.ona_env_lifetime = lambda: {sentinel!r}\n"
            "sys.argv = ['session_board.py', '--json-full', '--window', '1', '--top', '1']\n"
            "sys.exit(sb.main())\n")
    run_env = {**os.environ, "HOME": str(home), "LANG": "en_US.UTF-8",
               "CLAUDE_CONFIG_DIR": str(home / ".claude")}
    r = subprocess.run([sys.executable, "-c", code], cwd=Path(__file__).resolve().parent,
                       capture_output=True, text=True, env=run_env, timeout=90)
    assert r.returncode == 0, r.stderr[-2000:]
    assert json.loads(r.stdout)["env_lifetime"] == sentinel


def test_failure_is_negatively_cached_with_its_reason_then_retried(env):
    env["rc"] = 1
    assert sm.ona_env_lifetime() == {"error": "cli-failed"}
    assert sm.ona_env_lifetime() == {"error": "cli-failed"}   # 负缓存命中，成因跟着走
    assert len(env["calls"]) == 2          # 头一拍问了当前与 environment 两个 context；10 分钟内不再 fork
    # 把负缓存拨老一小时（负缓存只管 10 分钟），下一拍应重试并取到
    path = _cache_file(env)
    blob = json.loads(path.read_text())
    blob["ts"] -= 3600
    path.write_text(json.dumps(blob))
    env["rc"] = 0
    assert sm.ona_env_lifetime()["env_id"] == ENV_A
    assert len(env["calls"]) == 3


def test_positive_cache_outlives_the_negative_ttl(env):
    """正缓存 6 小时、负缓存 10 分钟：TTL 按缓存里装的是哪种来选，别两种都按短的算。"""
    sm.ona_env_lifetime()
    path = _cache_file(env)
    blob = json.loads(path.read_text())
    blob["ts"] -= 3600                      # 一小时前取到的：仍在 6 小时内
    path.write_text(json.dumps(blob))
    sm.ona_env_lifetime()
    assert len(env["calls"]) == 1


@pytest.mark.parametrize("blob", [
    '{"v": 2, "ts": NaN, "data": {"env_id": "%s", "lockdown_at": 1.0}}' % ENV_A,
    '{"v": 2, "ts": %f, "data": {"env_id": "%s", "lockdown_at": "1"}}' % (time.time(), ENV_A),
    '{"v": 2, "ts": %f, "data": {"error": "made-up"}}' % time.time(),
    '{"v": 2, "ts": %f, "data": []}' % time.time(),
    '{"v": 1, "ts": %f, "env_id": "%s", "data": {"lockdown_at": 1.0}}' % (time.time(), ENV_A),
    "{torn",
])
def test_bad_cache_is_a_miss_not_a_crash(env, blob):
    sm.ona_env_lifetime()                  # 先让它落一份，拿到落盘位
    path = _cache_file(env)
    path.write_text(blob)
    env["calls"].clear()
    assert sm.ona_env_lifetime()["lockdown_at"] == LOCKDOWN_TS
    assert len(env["calls"]) == 1
