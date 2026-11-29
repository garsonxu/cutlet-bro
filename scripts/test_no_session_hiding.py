"""看板不许把会话藏起来 —— 「关 tab 忽略名单」那套删掉之后的防复发闸。

## 它守的是什么

2026-06-19 到 2026-09-15，定稿那一步会按「被忽略 + 进程已死」**整行丢弃**会话。
判据是「进程没了」，而 `INTERRUPTED`（红灯、`_STATE_ORDER` 排第 0）的判据是
「进程没了 + 活干一半」—— **同一个事实，一边说红灯排最顶，一边说删掉**，
而删除跑在后面所以赢。实测：hook 接通两天吞掉 5 个会话，其中 2 个是 INTERRUPTED。

删了之后光靠注释挡不住 —— 注释说服不了下一个人，也说服不了下一个 agent。
这条把「定稿不许让会话消失」变成机器判据。

## 为什么断言的是【条数守恒】而不是「那个过滤函数的名字不许出现」

按名字查是**弱判据**：换个名字、或内联进 `finalize_snapshot`，
就绕过去了，而症状一模一样 —— 用户的会话还是消失。条数守恒管的是**行为**，
叫什么都躲不掉。

⚠️ 「弱化」不算隐藏：⏸（静音）与 ✓（已结束）都只改分段与催促强度，**行还在**。
所以这条只锁「进出条数相等」，不管排序、不管分档。
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def _mk(sid, pid):
    """够 finalize_snapshot 用的最小 SessionInfo。"""
    from session_state import SessionInfo
    s = SessionInfo(
        session_id=sid, slug="", custom_title="", custom_title_windowed=False,
        ai_title="", ai_title_windowed=False, cwd="/w/repo", git_branch="main",
        last_ts="", mtime=0.0, state="INTERRUPTED", project_dir="-w-repo",
    )
    s.pid = pid
    return s


def test_finalize_never_drops_a_session():
    """定稿进去几条、出来就得几条。**这是本闸的全部**。

    特意让进程全死（`pid=0`）+ 状态 INTERRUPTED —— 那正是旧忽略名单会吞掉的组合，
    也正是最该被看见的那一类。
    """
    from eeg import finalize_snapshot
    sessions = [_mk(f"sid-{i}", 0) for i in range(5)]
    out = finalize_snapshot(sessions, "state")
    assert len(out) == 5, (
        f"定稿把 {5 - len(out)} 条会话弄没了 —— 看板又开始藏会话了。"
        f"要弱化用 ⏸ / ✓（只改分段，不删行），别删。"
        f"完整判例见 session_state.py 上方那块墓碑（搜「已删除，别加回来」）。")
    assert {s.session_id for s in out} == {f"sid-{i}" for i in range(5)}


def test_the_ignore_list_api_stays_gone():
    """那几个入口不许悄悄回来。

    **这条是弱判据，只作补充**（换个名字就绕过去了，真正管用的是上面那条条数守恒）。
    留着它的理由是报错信息更直白：名字回来的那一刻就点名，而不是等到条数对不上
    再让人反查是谁吃了会话。
    """
    import session_state as ss
    for name in ("ignore_session", "unignore_session", "is_ignored", "IGNORE_PATH"):
        assert not hasattr(ss, name), (
            f"`session_state.{name}` 回来了 —— 「关 tab 忽略名单」那套是有意删掉的，"
            f"不是遗漏。理由见同文件上方墓碑。")


def test_hook_does_not_touch_any_ignore_list():
    """hook 的 SessionEnd / SessionStart 分支只做 /clear 延续，不碰任何名单。"""
    src = open(os.path.join(HERE, "session_toast_hook.py"), encoding="utf-8").read()
    for name in ("ignore_session(", "unignore_session("):
        assert name not in src, f"session_toast_hook.py 又调 {name} 了"
