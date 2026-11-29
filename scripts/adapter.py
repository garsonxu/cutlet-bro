"""适配配置与插件：看板核心不认得任何宿主，宿主专有的东西经这份配置与它列的插件接进来。

配置文件 `cutlet-bro.config.json`，找法（先命中先用）：
  1. 命令行 `--config <路径>`（`set_path()`，`session_board.py` 在建参数表之前先解析它）；
  2. 环境变量 `CUTLET_BRO_CONFIG`；
  3. 与本文件同目录的 `cutlet-bro.config.json`（宿主仓库源码版与宿主仓库打的vsix副本都在这里，扩展读同一份）；
  4. 都没有：用默认值（`DEFAULTS`），这是上游的正常形态，不算错。

字段（v1，格式说明的SSOT是 `docs/CONTRACT.md`「适配配置」一节）：
  `version`、`plugins`（同目录下要加载的模块名）、`workRootEnv`（编排数据根读哪个环境变量）、
  `claim`（`{script, args}`，扩展用）、`remoteProbeGlobs`（扩展用）、`selfUpdate`（`{dir}`，`self_update.py` 用）、
  `pipelinePrompts`（首句前缀的列表，认流水线会话用，见 `session_state.is_pipeline`）。

读不了（JSON坏、`version` 不认、列的插件导入失败）时 `config_error()` 给出原因：只读的命令照常出数、在
`meta.config_error` 里报出；写编排数据或认领的命令拒绝执行（`require_ok()`）。「没有配置」与「配置写错」分得开：
前者 `config_error()` 为空串。

插件是同目录下的模块，可以提供（都可选）：
  `BILLING`：账单来源（接口见 `system_metrics.usage_snapshot` 的注释与 CONTRACT.md）；
  `register_cli(ap)` 与 `handle_cli(args, ctx)`：追加命令行参数并处理，`handle_cli` 返回退出码或 None（没认领）；
  `line_hook(line, members, ctx)` 与 `digest_hook(digest, ctx)`：`orch_digest()` 的两个钩子。
核心只按配置列的名字导入，不认得任何具体插件名。
"""
from __future__ import annotations

import importlib
import json
import os
import sys

CONFIG_NAME = "cutlet-bro.config.json"
CONFIG_ENV = "CUTLET_BRO_CONFIG"
CONFIG_VERSION = 1
DEFAULTS = {
    "version": CONFIG_VERSION,
    "plugins": [],
    "workRootEnv": "CUTLET_BRO_WORK_ROOT",
    "claim": None,
    "remoteProbeGlobs": [],
    "selfUpdate": None,
    "pipelinePrompts": [],
}
_HERE = os.path.dirname(os.path.abspath(__file__))

_path_override: "str | None" = None
_state: dict = {}


def set_path(path: "str | None") -> None:
    """`--config` 给的路径；换了路径就重新读。"""
    global _path_override
    if path != _path_override:
        _path_override = path
        reset()


def reset() -> None:
    _state.clear()


def config_path() -> "str | None":
    """这次读哪一份；同目录那份不存在时返回 None（用默认值）。显式给的路径不存在照样返回，读时报错。"""
    if _path_override:
        return os.path.abspath(os.path.expanduser(_path_override))
    env = os.environ.get(CONFIG_ENV, "")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    p = os.path.join(_HERE, CONFIG_NAME)
    return p if os.path.isfile(p) else None


def _check(doc) -> "tuple[dict, str]":
    if not isinstance(doc, dict):
        return dict(DEFAULTS), "顶层要是对象"
    if doc.get("version") != CONFIG_VERSION or isinstance(doc.get("version"), bool):    # True == 1，别让它混过去
        return dict(DEFAULTS), f"version 不认：{doc.get('version')!r}（只认 {CONFIG_VERSION}）"
    cfg = dict(DEFAULTS)
    plugins = doc.get("plugins", [])
    if not (isinstance(plugins, list) and all(isinstance(x, str) and x.isidentifier() for x in plugins)):
        return dict(DEFAULTS), "plugins 要是模块名的列表"
    cfg["plugins"] = list(plugins)
    env = doc.get("workRootEnv", DEFAULTS["workRootEnv"])
    if not (isinstance(env, str) and env):
        return dict(DEFAULTS), "workRootEnv 要是非空字符串"
    cfg["workRootEnv"] = env
    claim = doc.get("claim")
    if claim is not None and not (isinstance(claim, dict) and isinstance(claim.get("script"), str)
                                  and claim["script"] and isinstance(claim.get("args", []), list)):
        return dict(DEFAULTS), "claim 要是 {script, args}"
    cfg["claim"] = claim
    globs = doc.get("remoteProbeGlobs", [])
    if not (isinstance(globs, list) and all(isinstance(x, str) for x in globs)):
        return dict(DEFAULTS), "remoteProbeGlobs 要是字符串列表"
    cfg["remoteProbeGlobs"] = list(globs)
    su = doc.get("selfUpdate")
    if su is not None:
        d = su.get("dir") if isinstance(su, dict) else None
        if not (isinstance(d, str) and d and not os.path.isabs(d) and ".." not in d.split("/")):
            return dict(DEFAULTS), "selfUpdate 要是 {dir}，dir 是仓库根下的相对路径"
        su = {"dir": d.strip("/")}
    cfg["selfUpdate"] = su
    pp = doc.get("pipelinePrompts", [])
    if not (isinstance(pp, list) and all(isinstance(x, str) and x.strip() for x in pp)):
        return dict(DEFAULTS), "pipelinePrompts 要是非空字符串的列表"
    cfg["pipelinePrompts"] = list(pp)
    return cfg, ""


def _load() -> dict:
    if _state:
        return _state
    path = config_path()
    cfg, err = dict(DEFAULTS), ""
    if path:
        try:
            with open(path, encoding="utf-8") as fh:
                cfg, err = _check(json.load(fh))
        except OSError as e:
            err = f"读不了：{e.strerror or e}"
        except ValueError as e:
            err = f"JSON坏了：{e}"
    mods = []
    if not err:
        if _HERE not in sys.path:
            sys.path.insert(0, _HERE)
        for name in cfg["plugins"]:
            try:
                mods.append(importlib.import_module(name))
            except Exception as e:      # 插件自己的毛病（语法错、缺依赖）也算配置读不了
                err = f"插件 {name} 导入失败：{type(e).__name__}: {e}"
                mods = []
                cfg = dict(DEFAULTS)
                break
    _state.update(cfg=cfg, error=f"{path}：{err}" if err else "", path=path or "", plugins=mods)
    return _state


def config() -> dict:
    return _load()["cfg"]


def config_error() -> str:
    """空串 = 没有配置或配置正常；非空 = 配置读不了的原因（带路径）。"""
    return _load()["error"]


def plugins() -> list:
    return _load()["plugins"]


def billing():
    """第一个提供 `BILLING` 的插件给的账单来源；没有就是 None（按官方价目表估算、不设预算）。"""
    for m in plugins():
        b = getattr(m, "BILLING", None)
        if b is not None:
            return b
    return None


def hooks(name: str) -> list:
    return [f for f in (getattr(m, name, None) for m in plugins()) if callable(f)]


def work_root_env() -> str:
    return config()["workRootEnv"]


def require_ok(what: str) -> bool:
    """写编排数据或认领之前调：配置读不了就在 stderr 说清楚、返回 False，调用方以非0退出。
    配置坏了不能退回默认值接着写：默认的工作根环境变量不一样，认领会悄悄写进本机根。"""
    err = config_error()
    if err:
        print(f"{what}：适配配置读不了，拒绝执行（{err}）", file=sys.stderr)
        return False
    return True
