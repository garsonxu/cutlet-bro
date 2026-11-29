"""上下文列（ctx）的口径守卫：同官方 VS Code 扩展的「N tokens in context」（0.10.0）。

官方面板上下文数的口径（2.1.286实测，按 transcript 字段描述）：
  · 每条主线程 assistant（没有 parent_tool_use_id）的 usage 四项相加
    `input + cache_creation + cache_read + output`，**直接覆盖、不累加**；
  · `system/compact_boundary` 归零，之后第一条 assistant 再覆盖。
0.9.x 及以前少了 output，压缩后也不归零（本机 50 个 transcript 有压缩边界）。

压缩边界那一行既没有 `"role"` 也没有 `Title`，扫描器的粗筛会在解析前把它跳过 —— 所以这里
用的是从真实 transcript 抄下来的形状，不是自己编一行带 role 的（那样粗筛的漏洞测不出来）。
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import session_state as ss  # noqa: E402

SID = "22222222-3333-4444-5555-666666666666"


def _line(**kw) -> str:
    return json.dumps(kw, ensure_ascii=False) + "\n"


def _user(text: str) -> str:
    return _line(type="user", sessionId=SID, timestamp="2026-10-01T10:00:00.000Z",
                 message={"role": "user", "content": text})


def _assistant(inp, cc, cr, out, **kw) -> str:
    return _line(type="assistant", sessionId=SID, timestamp="2026-10-01T10:00:05.000Z",
                 message={"role": "assistant", "model": "claude-opus-5-5",
                          "content": [{"type": "text", "text": "ok"}],
                          "usage": {"input_tokens": inp, "cache_creation_input_tokens": cc,
                                    "cache_read_input_tokens": cr, "output_tokens": out}},
                 **kw)


# 2026-09-07 一个真实 transcript 里的压缩边界行（compactMetadata 删到只剩两个键，其余原样）
_COMPACT = ('{"parentUuid":null,"logicalParentUuid":"de55d409-c9c4-4989-ae30-1b376a980c31",'
            '"isSidechain":false,"type":"system","subtype":"compact_boundary",'
            '"content":"Conversation compacted","isMeta":false,'
            '"timestamp":"2026-09-07T17:09:34.022Z","uuid":"731011c1-a851-44a1-86d1-53547c02eae9",'
            '"level":"info","compactMetadata":{"trigger":"manual","preTokens":598030},'
            '"userType":"external","entrypoint":"claude-vscode","cwd":"/workspaces/demo-repo",'
            f'"sessionId":"{SID}","version":"2.1.263","gitBranch":"main","slug":"virtual-strolling-cookie"}}\n')


def _ctx(tmp_path, *lines) -> int:
    p = tmp_path / f"{SID}.jsonl"
    p.write_text("".join(lines), encoding="utf-8")
    return ss.scan_session(str(p)).ctx_tokens


def test_四项相加_含output(tmp_path):
    assert _ctx(tmp_path, _user("hi"), _assistant(10, 200, 3000, 40)) == 10 + 200 + 3000 + 40


def test_取最后一条_不累加(tmp_path):
    assert _ctx(tmp_path, _user("a"), _assistant(1, 1, 1000, 1),
                _user("b"), _assistant(2, 2, 2000, 2)) == 2006


def test_子代理行与合成消息不算(tmp_path):
    side = _assistant(9, 9, 900000, 9, isSidechain=True)
    synth = _line(type="assistant", sessionId=SID,
                  message={"role": "assistant", "model": "<synthetic>", "content": [],
                           "usage": {"input_tokens": 7, "output_tokens": 7}})
    assert _ctx(tmp_path, _user("a"), _assistant(1, 2, 3, 4), side, synth) == 10


def test_压缩边界归零_用真实形状的那一行(tmp_path):
    assert '"role"' not in _COMPACT and "Title" not in _COMPACT, \
        "样本得是真实形状：没有 role、没有 Title —— 这正是粗筛会漏掉它的原因"
    assert _ctx(tmp_path, _user("a"), _assistant(5, 5, 590000, 5), _COMPACT) == 0


def test_压缩之后的assistant再覆盖(tmp_path):
    assert _ctx(tmp_path, _user("a"), _assistant(5, 5, 590000, 5), _COMPACT,
                _user("b"), _assistant(3, 30000, 0, 7)) == 30010


def test_正文里提到compact_boundary不算压缩(tmp_path):
    """这次改动的会话里就在聊 compact_boundary —— 字面出现在用户消息里不能把上下文清零。"""
    talk = _user('粗筛要加 "compact_boundary" 这一条')
    assert _ctx(tmp_path, _user("a"), _assistant(1, 1, 100, 1), talk) == 103


def test_扫描缓存换了版本号():
    """口径变了、键没变：老缓存条目读得出来却是旧数，不换文件名的话没再动过的会话会一直显示旧值。"""
    assert os.path.basename(ss.scan_cache_file()).endswith("-v16.json")   # v16增加native_rename，旧条目须重扫，否则面板改名认不出、照旧被守名盖回。
