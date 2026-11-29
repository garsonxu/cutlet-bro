"""/loop 在等下一次定时（0.11.22）：扫描采原料、`pick_wake` 现算、`_reclassify_with_proc` 回填。

数据形状取自 2026-10-19 本机真实 transcript（见 session_state.py 的 TIMER_TOOLS 注释）：
结构化结果在 tool_result 那一行顶层的 `toolUseResult` 里，不在正文里。
"""
import datetime as _dt
import json
import time

import eeg
import session_state as st

_SID = "77777777-0000-0000-0000-000000000001"


def _iso(t: float) -> str:
    return _dt.datetime.fromtimestamp(t, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _use(tid: str, name: str, inp: dict, t: float) -> dict:
    return {"type": "assistant", "timestamp": _iso(t), "sessionId": _SID,
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": tid, "name": name, "input": inp}]}}


def _res(tid: str, result, t: float, *, is_error: bool = False) -> dict:
    return {"type": "user", "timestamp": _iso(t), "sessionId": _SID, "toolUseResult": result,
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": tid, "is_error": is_error, "content": "ok"}]}}


def _say(text: str, t: float) -> dict:
    return {"type": "assistant", "timestamp": _iso(t), "sessionId": _SID,
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}}


def _human(text: str, t: float) -> dict:
    return {"type": "user", "timestamp": _iso(t), "sessionId": _SID,
            "message": {"role": "user", "content": text}}


def _scan(tmp_path, *records):
    d = tmp_path / "-w-repo"
    d.mkdir(exist_ok=True)
    p = d / f"{_SID}.jsonl"
    p.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
    s = st.scan_session(str(p))
    assert s is not None
    return s


def _wakeup(tid: str, at: float, fire: float):
    return [_use(tid, "ScheduleWakeup", {"delaySeconds": int(fire - at), "prompt": "看一眼CI"}, at),
            _res(tid, {"scheduledFor": int(fire * 1000), "clampedDelaySeconds": int(fire - at),
                       "wasClamped": False}, at + 0.05)]


# ── 扫描：只存事实 ──

def test_wakeup被采成一条定时(tmp_path):
    now = time.time()
    s = _scan(tmp_path, _human("开始", now - 30), *_wakeup("w1", now - 20, now + 600), _say("等着", now - 19))
    assert s.state == st.TAKEOVER
    assert len(s.timers) == 1 and s.timers[0]["kind"] == "wakeup"
    assert abs(s.timers[0]["next"] - (now + 600)) < 1 and abs(s.timers[0]["set"] - (now - 20)) < 1


def test_新的wakeup覆盖旧的(tmp_path):
    # 固定在半秒后不足1毫秒处，覆盖scheduledFor截断为整数毫秒的边界。
    now = 1_794_802_526.5004
    s = _scan(tmp_path, *_wakeup("w1", now - 60, now + 300), *_wakeup("w2", now - 30, now + 900),
              _say("改了时间", now - 29))
    assert [t["next"] for t in s.timers] == [1_794_803_426.5]


def test_stop清掉wakeup(tmp_path):
    now = time.time()
    s = _scan(tmp_path, *_wakeup("w1", now - 60, now + 300),
              _use("w2", "ScheduleWakeup", {"stop": True}, now - 30),
              _res("w2", {"scheduledFor": 0, "clampedDelaySeconds": 0, "wasClamped": False,
                          "stopped": True, "cancelledWakeups": 1}, now - 29),
              _say("停了", now - 28))
    assert s.timers == []


def test_出错的结果不算(tmp_path):
    now = time.time()
    s = _scan(tmp_path, _use("w1", "ScheduleWakeup", {"delaySeconds": 60}, now - 30),
              _res("w1", {"scheduledFor": int((now + 60) * 1000)}, now - 29, is_error=True),
              _say("失败了", now - 28))
    assert s.timers == []


def test_你说话不清空定时(tmp_path):
    now = time.time()
    s = _scan(tmp_path, *_wakeup("w1", now - 60, now + 600), _say("等着", now - 59),
              _human("顺便问一句", now - 30), _say("答了", now - 20))
    assert len(s.timers) == 1


def test_cron一次性与循环与删除(tmp_path):
    now = time.time()
    s = _scan(tmp_path,
              _use("c1", "CronCreate", {"cron": "17 12 18 10 *", "recurring": False, "prompt": "提醒"}, now - 50),
              _res("c1", {"id": "302d1302", "humanSchedule": "17 12 18 10 *", "recurring": False,
                          "durable": False, "nextFireAt": int((now + 1200) * 1000)}, now - 49),
              _use("c2", "CronCreate", {"cron": "*/7 * * * *", "prompt": "巡检"}, now - 40),
              _res("c2", {"id": "07ad0c54", "humanSchedule": "Every 7 minutes", "recurring": True,
                          "durable": False}, now - 39),
              _use("c3", "CronCreate", {"cron": "0 9 * * *", "prompt": "早报"}, now - 30),
              _res("c3", {"id": "aaaa0001", "humanSchedule": "Every day at 9am", "recurring": True}, now - 29),
              _use("d1", "CronDelete", {"id": "aaaa0001"}, now - 20),
              _res("d1", {"id": "aaaa0001"}, now - 19),
              _say("设好了", now - 18))
    by_id = {t["id"]: t for t in s.timers}
    assert set(by_id) == {"302d1302", "07ad0c54"}
    assert by_id["302d1302"]["recurring"] is False and abs(by_id["302d1302"]["next"] - (now + 1200)) < 1
    assert by_id["07ad0c54"]["recurring"] is True and by_id["07ad0c54"]["next"] == 0.0
    assert by_id["07ad0c54"]["every"] == "Every 7 minutes"


def test_定时原料不出境(tmp_path):
    now = time.time()
    s = _scan(tmp_path, *_wakeup("w1", now - 20, now + 600), _say("等着", now - 19))
    d = s.as_dict()
    assert "timers" not in d and "proc_started" not in d
    assert "wake_next_ts" in d and "wake_every" in d


# ── pick_wake：按 now 与进程启动时刻现算 ──

def test_pick_wake各种情况():
    now = 10_000_000.0
    proc = now - 3600
    w = lambda nxt, at=now - 60: {"kind": "wakeup", "next": nxt, "set": at}
    assert st.pick_wake([w(now + 300)], proc, now) == (now + 300, "")
    # 到点后宽限内仍算（注册表变 busy 之前的空档），超过宽限不算
    assert st.pick_wake([w(now - st.WAKE_GRACE_SEC + 5)], proc, now)[0] > 0
    assert st.pick_wake([w(now - st.WAKE_GRACE_SEC - 5)], proc, now) == (0.0, "")
    # 进程比闹钟晚启动 = 上一个进程的闹钟，已经没了
    assert st.pick_wake([w(now + 300, at=proc - 10)], proc, now) == (0.0, "")
    # 进程启动时刻不知道：一律不认（fail 方向是显示回「接管」）
    assert st.pick_wake([w(now + 300)], 0.0, now) == (0.0, "")
    # 多条取最早的
    assert st.pick_wake([w(now + 900), w(now + 300)], proc, now)[0] == now + 300
    # 循环任务没给下次时刻：7 天内给 humanSchedule，过了 7 天不给
    cron = lambda at: {"kind": "cron", "id": "x", "next": 0.0, "set": at, "recurring": True,
                       "every": "Every 7 minutes"}
    assert st.pick_wake([cron(now - 60)], now - 7200, now) == (0.0, "Every 7 minutes")
    old = now - st.CRON_TTL_SEC - 10
    assert st.pick_wake([cron(old)], old - 10, now) == (0.0, "")
    # 有时刻的优先于只有 humanSchedule 的
    assert st.pick_wake([cron(now - 60), w(now + 300)], proc, now) == (now + 300, "")


# ── _reclassify_with_proc 回填（跑真的改判，不是重演比较式）──

def _sess(sid, *, state, timers, pid=4242, proc_started=None, awaiting=False):
    s = st.SessionInfo(
        session_id=sid, slug=sid, custom_title="", custom_title_windowed=False,
        ai_title="", ai_title_windowed=False, cwd="/w/repo", git_branch="main",
        last_ts="", mtime=time.time() - 30, state=state, project_dir="-w-repo",
    )
    s.pid = pid
    s.timers = timers
    s.awaiting_user = awaiting
    s.proc_started = time.time() - 3600 if proc_started is None else proc_started
    return s


def _w(delta):
    now = time.time()
    return [{"kind": "wakeup", "next": now + delta, "set": now - 60}]


def test_改判只填标记不改状态():
    s = _sess("a", state=st.TAKEOVER, timers=_w(600))
    eeg._reclassify_with_proc([s])
    assert s.state == st.TAKEOVER and s.wake_next_ts > time.time()
    assert s.bucket == st.bucket_of(st.TAKEOVER, False)


def test_提问框开着不认定时():
    s = _sess("b", state=st.TAKEOVER, timers=_w(600), awaiting=True)
    eeg._reclassify_with_proc([s])
    assert s.wake_next_ts == 0.0


def test_进程没了不认定时():
    s = _sess("c", state=st.TAKEOVER, timers=_w(600), pid=0)
    eeg._reclassify_with_proc([s])
    assert s.wake_next_ts == 0.0


def test_在跑的不填定时():
    s = _sess("d", state=st.RUN, timers=_w(600))
    eeg._reclassify_with_proc([s])
    assert s.wake_next_ts == 0.0


def test_进程启动时刻为0不认定时():
    s = _sess("e", state=st.TAKEOVER, timers=_w(600), proc_started=0.0)
    eeg._reclassify_with_proc([s])
    assert s.wake_next_ts == 0.0
