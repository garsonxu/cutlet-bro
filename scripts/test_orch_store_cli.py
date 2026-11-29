"""编排数据写入的命令行：宿主应用一方插件的Host半边经它记已读、建工作根。

- `init-root`：建 `plans/` 与 `handoffs/`，重跑不出错；不给根时读适配配置 `workRootEnv` 指的变量；根不存在不替它造。
- `read`：按派出时的状态记录认回报，记下的已读看板认得（`attach_reports` 判成 read）；认不出的不写。
- 适配配置读不了时两条都拒绝，退出码3。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import orch_store  # noqa: E402
import session_state as ss  # noqa: E402


def _cli(tmp_path, *argv, env=None, config='{"version": 1}'):
    cfg = tmp_path / "cfg.json"
    cfg.write_text(config, encoding="utf-8")
    e = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(tmp_path / "home"),
         "CLAUDE_CONFIG_DIR": str(tmp_path / "home" / ".claude"), "CUTLET_BRO_CONFIG": str(cfg), **(env or {})}
    p = subprocess.run([sys.executable, "-I", str(HERE / "orch_store.py"), *argv], env=e,
                       capture_output=True, text=True, timeout=60)
    out = json.loads(p.stdout) if p.stdout.strip() else None
    return p.returncode, out, p.stderr


def test_init_root_建好两个目录且重跑无事(tmp_path):
    root = tmp_path / "ctx"
    root.mkdir()
    code, out, _ = _cli(tmp_path, "init-root", str(root))
    assert code == 0 and out == {"ok": True, "root": str(root), "created": ["plans", "handoffs"]}
    assert (root / "plans").is_dir() and (root / "handoffs").is_dir()
    code, out, _ = _cli(tmp_path, "init-root", str(root))
    assert code == 0 and out["created"] == []


def test_init_root_读workRootEnv指的变量(tmp_path):
    root = tmp_path / "ctx"
    root.mkdir()
    code, out, _ = _cli(tmp_path, "init-root", env={"HOG_CONTEXT_DIR": str(root)},
                        config='{"version": 1, "workRootEnv": "HOG_CONTEXT_DIR"}')
    assert code == 0 and out["root"] == str(root) and (root / "plans").is_dir()
    code, out, _ = _cli(tmp_path, "init-root", config='{"version": 1, "workRootEnv": "HOG_CONTEXT_DIR"}')
    assert code == 1 and "HOG_CONTEXT_DIR" in out["error"], "变量没设：说清是哪个变量，不退到别的根"


def test_init_root_不替调用方造根(tmp_path):
    code, out, _ = _cli(tmp_path, "init-root", str(tmp_path / "nope"))
    assert code == 1 and "不存在" in out["error"] and not (tmp_path / "nope").exists()


def _dispatched(tmp_path, sid="kid-1", report_text="回报：x\n状态：完成\n\n## 结论\n好了\n"):
    state = tmp_path / "home" / ".cache" / "claude-auto-handoff"
    report = tmp_path / "ctx" / "handoffs" / "report-x.md"
    report.parent.mkdir(parents=True)
    report.write_text(report_text, encoding="utf-8")
    orch_store.save_state(sid, {"parent": "orch-1", "report": str(report), "kind": "branch"}, state)
    return state, report


def test_read_记下的已读看板认得(tmp_path):
    state, report = _dispatched(tmp_path)
    info = ss.SessionInfo(session_id="kid-1", slug="", custom_title="", custom_title_windowed=True, ai_title="",
                          ai_title_windowed=False, cwd="", git_branch="", last_ts="", mtime=0.0, state=ss.TAKEOVER,
                          project_dir="")
    ss.attach_reports([info], str(state))
    assert info.report_state == "unread"
    code, out, _ = _cli(tmp_path, "read", str(report))
    assert code == 0 and out == {"ok": True, "session": "kid-1"}
    rec = json.loads((state / "reads" / "kid-1.json").read_text(encoding="utf-8"))
    assert rec["report"] == str(report) and rec["sha"] == orch_store.file_sha(report)
    ss.attach_reports([info], str(state))
    assert info.report_state == "read"


def test_read_续跑记录也认(tmp_path):
    state = tmp_path / "home" / ".cache" / "claude-auto-handoff"
    report = tmp_path / "r.md"
    report.write_text("回报：x\n状态：未完成\n", encoding="utf-8")
    state.mkdir(parents=True)
    (state / "kid-2.c1700000000.json").write_text(json.dumps({"parent": "o", "report": str(report), "round": 1}),
                                                  encoding="utf-8")
    assert orch_store.mark_read(report, state) == "kid-2"


def test_read_认不出的不写(tmp_path):
    state, _ = _dispatched(tmp_path)
    other = tmp_path / "other.md"
    other.write_text("x", encoding="utf-8")
    code, out, _ = _cli(tmp_path, "read", str(other))
    assert code == 1 and not out["ok"] and not (state / "reads").exists()


def test_配置读不了就拒绝(tmp_path):
    root = tmp_path / "ctx"
    root.mkdir()
    code, out, err = _cli(tmp_path, "init-root", str(root), config="{坏了")
    assert code == 3 and out is None and "拒绝执行" in err and not (root / "plans").exists()
    code, _, _ = _cli(tmp_path, "read", str(root), config="{坏了")
    assert code == 3


def test_用法不对退出码2(tmp_path):
    assert _cli(tmp_path)[0] == 2
    assert _cli(tmp_path, "read")[0] == 2
    assert _cli(tmp_path, "explode")[0] == 2
