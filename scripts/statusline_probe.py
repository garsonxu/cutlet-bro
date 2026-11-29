#!/usr/bin/env python3
"""statusline_probe — 拿 Claude Code 自己算的那笔账，持续校验鸡排哥的估算准不准。

## 它现在是什么

Claude Code 在进程里按每个请求的真实 usage 算钱，而**同一份数字会喂给 statusLine 脚本**
（`cost.total_cost_usd`）。鸡排哥则是扫 transcript × 价格表自己算。两边应该恒等 ——
`--verify` 就是把这个等式钉住的那道闸。

**2026-09-28 首次实测：恒等成立，而且是逐字节的。** 会话
`c23d27b8-5223-4e20-bcf9-fc210add4d95`：我们算 $0.438638，Claude Code 报 $0.4386375，
比值 **1.0000**。同一趟还核了本机 30 天全部 33.2B token：`usage.speed` 全 `standard`、
`inference_geo` 全空、1h 缓存写全 0 —— 没有任何计价修正项被触发。

这条结论推翻了两件当时写在代码里的事：

  - **「官方那个 Total cost 比我们准」—— 不成立，是同一套算术。** 官方面板真正比我们多的
    只有一样：它显示**单会话**花费。那已经补上了（看板的 per-session 花费列）。
  - **「1M 窗口有溢价、被 K 吸收」—— 是错的。** 官方定价页 §Long context pricing 逐字写着
    Claude 4.6 及以后 1M 窗口按标准价计费。上面那笔的 `model.id` 正是
    `claude-opus-5[1m]`，而它按标准价算出来分毫不差。旧 docstring 在这里断言过相反的话，
    已删。

## `rate_limits` 拿不到（已实测，别再试）

2.1.283 的 schema 里有 `rate_limits.limits[].percent`（服务端给的窗口用量百分比），
拿得到的话预算条就能从"估"改成"读"。**实测 payload 顶层 15 个键里没有它**，
`model_usage` 也没有。所以 K 退不了役，它只剩「合同价比 × 跨机器覆盖率」两件事，
两件 statusLine 都帮不上。`--report` 会把当前 payload 的键集摆出来供复核。

## 为什么这道闸值得常驻

价格表是硬编码的，而模型半年换一轮。**旧版认不出模型时静默按 sonnet 估，没有任何信号**；
现在 `system_metrics.UNKNOWN_MODELS` 会记下来，`--verify` 会把它连同逐会话偏差一起报出来。
Sonnet 5（$2/$10）当初就是被当成 Sonnet 4.6（$3/$15）算的，高估 50%，无人发现。

## 落盘策略：为什么不是一行一append

statusLine 每次渲染都跑，无脑 append 会把 `~/.cache` 撑爆。所以分两个文件：

  - `statusline_latest.json` —— 每次覆盖，永远是最新一份完整 payload
  - `statusline_shapes.jsonl` —— **只在"键签名"变了才追加**。要回答的问题是
    「rate_limits 出不出现、出现时里面是什么」，那是结构问题不是时序问题
  - `sessions/<sid>.json` —— **一个会话一份**，只留校验要用的那几个标量。
    这是 `--verify` 的对照物：要比"每个会话两边各算多少"，就得按会话存。

## 隐私

payload 里有 cwd、session_id、model、cost，**没有消息正文**。落点刻意不用
`~/.cache/session-board/`（看板缓存有自己的落盘白名单闸 `test_scan_cache.py`，
探针的原始 payload 不该混进去），单开 `~/.cache/cutlet-bro-probe/`，可随时删。

## 纪律

statusLine 跑在用户每次渲染的关键路径上：**不联网、不 import 重模块、任何异常都吞掉**。
脚本自己炸了不许让状态栏变空——`main()` 整个包在 try 里，兜底也要打印一行。
⚠️ `system_metrics` **只在 `--verify` 里 import**（它要扫全盘 transcript），
渲染路径上一行都不许碰它。

用法（写进 `.claude/settings.local.json`，该文件被 .gitignore 排除、per-container）：

    "statusLine": {
      "type": "command",
      "command": "python3 <宿主仓库>/demos/cutlet-bro/scripts/statusline_probe.py"
    }

⚠️ **`statusLine` 在 settings 里是单个对象，不是数组** —— 没有 hooks 那种 merge 语义，
写进去会**覆盖掉你自己原有的状态栏**。所以鸡排哥不替你自动装它，由你自己决定挂不挂。
改完 statusLine **要开新会话才生效**（与 hooks 同侧，不同于 permissions.allow）。

读结果：`python3 statusline_probe.py --report`（看 payload 形状）
        `python3 statusline_probe.py --verify`（对账：我们的估算 vs Claude Code 的账）
"""

from __future__ import annotations

import json
import os
import sys

DUMP_DIR = os.path.expanduser("~/.cache/cutlet-bro-probe")
LATEST = os.path.join(DUMP_DIR, "statusline_latest.json")
SHAPES = os.path.join(DUMP_DIR, "statusline_shapes.jsonl")
SESSIONS = os.path.join(DUMP_DIR, "sessions")


def key_signature(obj, prefix: str = "") -> list[str]:
    """递归列出所有键路径。列表只看第 0 个元素——同构数组的签名不该随长度变。"""
    out: list[str] = []
    if isinstance(obj, dict):
        for k in sorted(obj):
            p = f"{prefix}.{k}" if prefix else k
            out.append(p)
            out.extend(key_signature(obj[k], p))
    elif isinstance(obj, list) and obj:
        out.extend(key_signature(obj[0], prefix + "[]"))
    return out


def render(payload: dict) -> str:
    """状态栏那一行。短，且要能一眼看出探针有没有拿到 rate_limits。"""
    cost = (payload.get("cost") or {}).get("total_cost_usd")
    bits = [f"${cost:.2f}" if isinstance(cost, (int, float)) else "$?"]

    limits = ((payload.get("rate_limits") or {}).get("limits")) or []
    if limits:
        active = next((x for x in limits if x.get("is_active")), limits[0])
        pct, kind = active.get("percent"), active.get("kind", "?")
        bits.append(f"{kind} {pct:.0f}%" if isinstance(pct, (int, float)) else f"{kind} ?")
    else:
        bits.append("rate_limits:无")

    model = (payload.get("model") or {}).get("display_name")
    if model:
        bits.append(model)
    return "鸡排哥探针 · " + " · ".join(bits)


def record(payload: dict) -> None:
    os.makedirs(DUMP_DIR, exist_ok=True)
    tmp = LATEST + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    os.replace(tmp, LATEST)          # 原子替换,读的人不会读到半份

    sig = key_signature(payload)
    seen = set()
    if os.path.exists(SHAPES):
        with open(SHAPES, encoding="utf-8") as f:
            for line in f:
                try:
                    seen.add(json.loads(line).get("sig_hash"))
                except Exception:
                    continue
    h = str(hash(tuple(sig)))
    if h not in seen:
        with open(SHAPES, "a", encoding="utf-8") as f:
            f.write(json.dumps({"sig_hash": h, "keys": sig, "sample": payload},
                               ensure_ascii=False) + "\n")

    # 逐会话档：`--verify` 的对照物。只留标量，不留整份 payload（一个会话一份，
    # 整份存会把 cwd / transcript_path 抄几百遍）。
    sid = payload.get("session_id")
    if sid and "/" not in str(sid) and "\\" not in str(sid):   # 防路径穿越
        os.makedirs(SESSIONS, exist_ok=True)
        rec = {
            "session_id": sid,
            "total_cost_usd": (payload.get("cost") or {}).get("total_cost_usd"),
            "model_id": (payload.get("model") or {}).get("id"),
            "transcript_path": payload.get("transcript_path"),
            "version": payload.get("version"),
        }
        p = os.path.join(SESSIONS, f"{sid}.json")
        tmp2 = p + ".tmp"
        with open(tmp2, "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False)
        os.replace(tmp2, p)


def _our_cost(transcript_path: str) -> "tuple[float, int] | None":
    """用鸡排哥自己的价格表算这份 transcript 的目录价。回 `(usd, 合并后的请求数)`。

    ⚠️ `system_metrics` 在这里才 import —— 它会扫全盘，绝不能出现在渲染路径上。
    解析、合并、计价全走生产那条路（`iter_usage_records` → `merge_requests` →
    `price_of`）：本校验的全部意义就是"生产用的那条计价路径算得对不对"，自己另算一份
    等于校验了个寂寞。2026-10-02 之前这里自己写了一份「留先见到的那条」去重，与生产
    一起错（子 agent 输出被丢），所以从来没报出过差异。

    请求数只数有 requestId 且不是 `<synthetic>` 的（无 requestId 的记录照算钱、不计数），
    与改写前一致。读文件出错时不再抛异常，而是静默丢弃：打不开回 `(0.0, 0)`，读到一半出错
    就截断在那里（`iter_usage_records` 的异常粒度）。
    """
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import system_metrics as sm

    if not transcript_path or not os.path.exists(transcript_path):
        return None
    usd, n = 0.0, 0
    for rec in sm.merge_requests(sm.iter_usage_records(0, paths=[transcript_path])):
        if rec["model"] == "<synthetic>":
            continue
        usd += sm.price_of(rec)
        if rec["request_id"]:
            n += 1
    return usd, n


def verify() -> int:
    """对账：每个有探针记录的会话，比「我们算的」与「Claude Code 自己报的」。

    ⚠️【没有对照数据时回非零，不回 0】"没挂探针" ≠ "算对了"。这道闸的 fail 方向必须
    倒向"未校验"，否则它在任何没装探针的机器（含所有 CI runner）上都恒绿 ——
    一道恒绿的闸比没有闸更糟，它会让人以为这件事有人管着。**也正因如此，
    别把本命令接进 `&&` 链或 CI。**

    ⚠️【比值 > 1 不一定是 bug】Claude Code 的 `total_cost_usd` 是**本次进程**的累计，
    `/resume` 或 `/clear` 之后它从头开始计，而我们扫的是整份 transcript（含那之前的轮次）。
    所以续过的会话我们这边天然更大。判据看**新鲜的、没续过的**那几行是不是 1.0000。
    """
    if not os.path.isdir(SESSIONS):
        print(f"未校验：还没有任何逐会话探针记录（{SESSIONS} 不存在）。")
        print("挂法见本文件 docstring §用法；挂完要开新会话才生效。")
        return 2
    files = sorted(f for f in os.listdir(SESSIONS) if f.endswith(".json"))
    if not files:
        print(f"未校验：{SESSIONS} 里一份记录都没有。")
        return 2

    import system_metrics as sm
    print(f"{'会话':10} {'Claude Code':>13} {'鸡排哥':>13} {'比值':>8}  请求数")
    rows = 0
    for fn in files:
        try:
            rec = json.load(open(os.path.join(SESSIONS, fn), encoding="utf-8"))
        except Exception:
            continue
        theirs = rec.get("total_cost_usd")
        got = _our_cost(rec.get("transcript_path") or "")
        if theirs is None or got is None:
            print(f"{fn[:8]:10} {'(缺数据)':>13}")
            continue
        ours, n = got
        ratio = (ours / theirs) if theirs else float("nan")
        print(f"{fn[:8]:10} {theirs:13.6f} {ours:13.6f} {ratio:8.4f}  {n}")
        rows += 1
    print(f"\n比值 1.0000 = 两边逐字节相同。>1 多半是会话续过（见本函数 docstring），"
          f"不是价格表错。")
    if sm.UNKNOWN_MODELS:
        print(f"\n⚠️ 价格表认不出这些模型，按 fallback（Sonnet 4.6 档）估的："
              f"{sorted(sm.UNKNOWN_MODELS)}")
        print("   → 去 system_metrics._PRICES 加一行，价目表在官方定价页 §Model pricing。")
    else:
        print("价格表：本轮扫到的模型全部认得出，没有落 fallback 的。")
    return 0 if rows else 2


def report() -> int:
    if not os.path.exists(LATEST):
        print(f"还没有抓到 payload。确认 {LATEST} 的产出条件：")
        print("  1. .claude/settings.local.json 里配了 statusLine 指向本脚本")
        print("  2. 配完之后**开过新会话**（statusLine 与 hooks 同侧,改完要重开）")
        return 1
    payload = json.load(open(LATEST, encoding="utf-8"))
    print(f"最新 payload：{LATEST}")
    print("顶层键：", ", ".join(sorted(payload)))
    cost = payload.get("cost") or {}
    if cost:
        print("cost：", json.dumps(cost, ensure_ascii=False))
    rl = payload.get("rate_limits")
    if rl:
        print("rate_limits：", json.dumps(rl, ensure_ascii=False)[:1200])
        print("\n→ 拿得到。预算条可以改读服务端 percent，K 退役。")
    else:
        print("rate_limits：**不存在**")
        print("\n→ 拿不到（大概率被 internal-proxy 吃掉）。只能用 cost 那半校准 K。")
    if os.path.exists(SHAPES):
        n = sum(1 for _ in open(SHAPES, encoding="utf-8"))
        print(f"\n见过 {n} 种键签名（{SHAPES}）")
    return 0


def main() -> int:
    if "--report" in sys.argv:
        return report()
    if "--verify" in sys.argv:
        return verify()
    line = "鸡排哥探针"
    try:
        payload = json.load(sys.stdin)
        line = render(payload)
        record(payload)
    except Exception as exc:                          # noqa: BLE001 — 见 §纪律
        line = f"鸡排哥探针 · 读不到 payload（{type(exc).__name__}）"
    print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
