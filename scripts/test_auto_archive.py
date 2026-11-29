"""自动归档「无头」组里的测试会话。

这是全项目唯一不经人确认就动盘的写操作，所以这里钉的多是「不该碰的没碰」：
接力痕迹五个字段、多轮、超过 1 MB、扩展传来的排除、撤回过的、活着的、不到 N 天的；
以及撤回能走通：台账逐条落盘（进程中途被掐也查得到）、按精确落点移回、撤回过的永不再收。
"""

import json
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import session_board as sb  # noqa: E402
import session_state as ss  # noqa: E402

DAY = 86400
PROBE = "p" * 8 + "-1111-2222-3333-444444444444"
FRESH = "f" * 8 + "-1111-2222-3333-444444444444"
HUMAN = "h" * 8 + "-1111-2222-3333-444444444444"
RELAY = "r" * 8 + "-1111-2222-3333-444444444444"
PARENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


@pytest.fixture
def env(tmp_path, monkeypatch):
    """PROJECTS_DIR 与 TRASH_DIR 一起指（conftest 故意不兜这对），台账目录另指。"""
    root = tmp_path / "projects"
    (root / "-tmp-probe").mkdir(parents=True)
    monkeypatch.setattr(ss, "PROJECTS_DIR", str(root))
    monkeypatch.setattr(ss, "TRASH_DIR", str(root / ".trash"))
    monkeypatch.setattr(ss, "PROJECTS_GLOB", str(root / "*" / "*.jsonl"))
    monkeypatch.setattr(sb, "AUTO_ARCHIVE_DIR", str(tmp_path / "cfg"))
    monkeypatch.setattr(sb, "proc_map", lambda: {})
    return root


def _write(root: Path, sid: str, text: str, origin: str, age_days: float,
           entrypoint: str = "claude-vscode", proj: str = "-tmp-probe") -> Path:
    # 活动时间取最后一条消息的 timestamp（不是文件 mtime），两样都按 age_days 写
    t = time.time() - age_days * DAY
    iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
    recs = [{"type": "user", "timestamp": iso, "entrypoint": entrypoint,
             "turnOrigin": origin, "message": {"role": "user", "content": text}},
            {"type": "assistant", "timestamp": iso, "entrypoint": entrypoint,
             "message": {"role": "assistant", "content": [{"type": "text", "text": "好"}]}}]
    path = root / proj / f"{sid}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in recs), encoding="utf-8")
    os.utime(path, (t, t))
    return path


def _ledger() -> list:
    path = os.path.join(sb.AUTO_ARCHIVE_DIR, "auto-archive.log.jsonl")
    with open(path, encoding="utf-8") as fh:
        return [json.loads(x) for x in fh]


def _corpus(root: Path) -> None:
    _write(root, PROBE, "不要调用任何工具。只回答一行", "sdk", 10)
    _write(root, FRESH, "不要调用任何工具。只回答一行", "sdk", 2)
    _write(root, HUMAN, "帮我看下这个PR", "human", 30)
    # sdk-cli 起的接力棒：赋组照样进无头（只有 claude -p 那支排除「上一棒会话」），自动归档不碰
    _write(root, RELAY, f"（自动交接，上一棒会话 {PARENT}。）", "sdk", 30, entrypoint="sdk-cli")


# —— 判据：不碰的理由 ——

def _row(**kw):
    base = dict(session_id=PROBE, project_dir="-tmp-probe", virtual_group=ss.VG_HEADLESS,
                handoff_parent_hint="", handoff_ref="", handoff_writes=[], chain_parent="",
                chain_id="", prompt_count=1, scanned_size=300_000, pid=0,
                mtime=time.time() - 10 * DAY)
    return SimpleNamespace(**{**base, **kw})


def _skip(**kw) -> str:
    return sb.auto_archive_skip(_row(**kw), time.time(), 7, {"x" * 36}, {"y" * 36})


def test_满足条件的探针可以归档():
    assert _skip() == ""
    assert _skip(prompt_count=0) == "", "斜杠命令开场的探针 prompt_count 是 0"


@pytest.mark.parametrize("field,value", [
    ("handoff_parent_hint", PARENT), ("handoff_ref", "handoff-x.md"),
    ("handoff_writes", [["handoff-x.md", 1.0]]), ("chain_parent", PARENT), ("chain_id", PARENT)])
def test_有任何接力痕迹都不碰(field, value):
    assert _skip(**{field: value}) == "handoff"


@pytest.mark.parametrize("kw,why", [
    ({"virtual_group": ""}, "not-headless"),
    ({"prompt_count": 2}, "multi-prompt"),
    ({"scanned_size": sb.AUTO_ARCHIVE_MAX_BYTES + 1}, "large"),
    ({"session_id": "x" * 36}, "excluded"),
    ({"session_id": "y" * 36}, "restored-before"),
    ({"pid": 1234}, "live"),
    ({"mtime": time.time() - 6 * DAY}, "recent"),
])
def test_其余不碰的理由(kw, why):
    assert _skip(**kw) == why


# —— 一次运行 ——

def test_只移走超过N天的探针_台账与批次对得上(env):
    _corpus(env)
    r = sb.archive_headless(7)
    assert r["ran"] and [t["session_id"] for t in r["trashed"]] == [PROBE]
    reasons = {x["session_id"]: x["reason"] for x in r["skipped"]}
    assert reasons == {FRESH: "recent", RELAY: "handoff"}, "人开的会话不在无头组，不该出现在 skipped 里"
    assert not (env / "-tmp-probe" / f"{PROBE}.jsonl").exists()
    assert (env / ".trash" / "-tmp-probe" / f"{PROBE}.jsonl").exists()
    assert [x["phase"] for x in _ledger()] == ["intent", "done"]
    assert r["recent_batches"] == [{"batch": r["batch"], "ts": pytest.approx(time.time(), abs=60),
                                    "days": 7, "count": 1}]


def test_一天只真跑一次_节流时也带最近批次(env):
    _corpus(env)
    first = sb.archive_headless(7)
    again = sb.archive_headless(7)
    assert again["ran"] is False and again["reason"] == "throttled"
    assert [b["batch"] for b in again["recent_batches"]] == [first["batch"]], "扩展靠它补弹没弹出去的通知"


def test_关闭与拿不到锁都不动盘(env):
    _corpus(env)
    assert sb.archive_headless(0) == {"ran": False, "reason": "disabled"}
    import fcntl
    os.makedirs(sb.AUTO_ARCHIVE_DIR, exist_ok=True)
    with open(os.path.join(sb.AUTO_ARCHIVE_DIR, "auto-archive.lock"), "a") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        assert sb.archive_headless(7)["reason"] == "locked"
    assert (env / "-tmp-probe" / f"{PROBE}.jsonl").exists()


def test_扩展传来的排除名单生效(env):
    _corpus(env)
    r = sb.archive_headless(7, exclude=[PROBE])
    assert r["trashed"] == [] and {"session_id": PROBE, "reason": "excluded"} in r["skipped"]


def test_中途被掐_已移走的都在台账里(env, monkeypatch):
    _corpus(env)
    second = "q" * 8 + "-1111-2222-3333-444444444444"
    _write(env, second, "只回答一行", "sdk", 10)
    real, calls = sb.trash_session, []

    def flaky(sid, proj):
        calls.append(sid)
        if len(calls) == 2:
            raise KeyboardInterrupt("模拟被 SIGTERM 掐掉")
        return real(sid, proj)
    monkeypatch.setattr(sb, "trash_session", flaky)
    with pytest.raises(KeyboardInterrupt):
        sb.archive_headless(7)
    phases = [(x["session_id"], x["phase"]) for x in _ledger()]
    assert phases == [(calls[0], "intent"), (calls[0], "done"), (calls[1], "intent")]
    state = os.path.join(sb.AUTO_ARCHIVE_DIR, "auto-archive.json")
    assert not os.path.exists(state), "没跑完不写 last_run_ts，下一次照样会跑"


# —— 撤回 ——

def _force_next_run():
    path = os.path.join(sb.AUTO_ARCHIVE_DIR, "auto-archive.json")
    with open(path, encoding="utf-8") as fh:
        st = json.load(fh)
    st["last_run_ts"] = 0
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(st, fh)


def test_撤回后回到原处_以后不再自动归档(env):
    _corpus(env)
    batch = sb.archive_headless(7)["batch"]
    r = sb.restore_batch(batch)
    assert r["restored"] == [PROBE] and (env / "-tmp-probe" / f"{PROBE}.jsonl").exists()
    _force_next_run()
    again = sb.archive_headless(7)
    assert again["trashed"] == [] and {"session_id": PROBE, "reason": "restored-before"} in again["skipped"]


def test_撤回按台账里的精确落点_带序号后缀的也找得到(env):
    old = env / ".trash" / "-tmp-probe" / f"{PROBE}.jsonl"
    old.parent.mkdir(parents=True)
    old.write_text("更早那次手动归档的同名文件\n", encoding="utf-8")
    _corpus(env)
    r = sb.archive_headless(7)
    assert _ledger()[-1]["dst"].endswith(".jsonl.1")
    sb.restore_batch(r["batch"])
    assert "好" in (env / "-tmp-probe" / f"{PROBE}.jsonl").read_text(encoding="utf-8")
    assert old.read_text(encoding="utf-8").startswith("更早"), "不许拿错文件"


def test_原处已有同名就跳过_但同样豁免(env):
    _corpus(env)
    batch = sb.archive_headless(7)["batch"]
    _write(env, PROBE, "会话被重建了", "sdk", 10)
    r = sb.restore_batch(batch)
    assert r["restored"] == [] and r["skipped"] == [{"session_id": PROBE, "reason": "exists"}]
    _force_next_run()
    assert sb.archive_headless(7)["trashed"] == []


def test_只有意向行时按回收站目录兜找(env):
    _corpus(env)
    dst = ss.trash_session(PROBE, "-tmp-probe")
    os.makedirs(sb.AUTO_ARCHIVE_DIR, exist_ok=True)
    with open(os.path.join(sb.AUTO_ARCHIVE_DIR, "auto-archive.log.jsonl"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"batch": "b1", "ts": time.time(), "session_id": PROBE,
                             "project_dir": "-tmp-probe", "phase": "intent"}) + "\n")
    assert dst and sb.restore_batch("b1")["restored"] == [PROBE]


def test_找不到批次报错(env):
    assert "error" in sb.restore_batch("nope")


@pytest.mark.parametrize("argv", [["--archive-headless=7"], ["--restore-batch=b1"]])
def test_只读模式下两个写操作都拒绝(env, monkeypatch, capsys, argv):
    _corpus(env)
    monkeypatch.setenv("CUTLET_READ_ONLY", "1")
    # main() 开头会把这个全局改成 2 秒（一次性进程周期写缓存），不还原就漏给后面的用例
    monkeypatch.setattr(ss, "SCAN_CACHE_FLUSH_EVERY_S", ss.SCAN_CACHE_FLUSH_EVERY_S)
    monkeypatch.setattr(sys, "argv", ["session_board.py", *argv])
    assert sb.main() == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and "read-only" in out["error"]
    assert (env / "-tmp-probe" / f"{PROBE}.jsonl").exists()
    assert not os.path.exists(sb.AUTO_ARCHIVE_DIR)
