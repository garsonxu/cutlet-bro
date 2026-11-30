# Cutlet Bro

Cutlet Bro is a board for people who run several Claude Code sessions at the same time. It shows which sessions are running, which are waiting for you to answer a permission prompt or a question, which have finished since you last looked, and which look stuck. Clicking a session switches to it.

![The Cutlet Bro board](https://github.com/garsonxu/cutlet-bro/raw/main/docs/img/board.png)

## Features

- **Status bar summary**: the status bar shows how many sessions need you and how many are running. Click it to open the full board.
- **Session table**: state, title, memory, CPU, context window usage, estimated cost and last activity for every session. Sessions that need you sort to the top.
- **Groups and archiving**: group, pin and mark sessions done. Inactive sessions fold away.
- **Session graph**: handoffs, sessions started by another session, and takeovers drawn as a graph.
- **Search your own messages**: full-text search over titles, project names and the messages you sent, across all past sessions.
- **Cost estimate**: local token counts multiplied by Anthropic's published API prices, with no network access.

## Requirements

- VS Code 1.90 or later.
- Python 3.10 or later, available as `python3` on `PATH`.
- Claude Code. Cutlet Bro reads the local files that Claude Code writes under `~/.claude/`.

## Getting started

1. Install the extension. If Cutlet Bro's counters do not appear in the status bar, run **Developer: Reload Window** from the Command Palette.
2. Click the counters to open the board.
3. If the extension reports that the permission-detection hooks are missing, run **Cutlet Bro: Fix permission-detection hook**. It adds the `Notification`, `Stop`, `SessionStart` and `SessionEnd` hooks to `~/.claude/settings.json`. Without them, a session that is waiting for permission shows as running.

If you use VS Code with a remote environment (Dev Containers, WSL or Remote - SSH), install the extension in the remote environment, where Claude Code runs.

## Data and privacy

Cutlet Bro reads only local data under `~/.claude/` and the machine's CPU and memory readings. It sends no data anywhere and calls no model, so the board uses no tokens. Inside an Ona (formerly Gitpod) cloud development environment it asks the Ona CLI once for the environment's expiry time; it makes no other external call.

## More information

The [README on GitHub](https://github.com/garsonxu/cutlet-bro#readme) covers macOS setup, configuration and plugins, known limitations and development. Report problems and feature requests as [GitHub issues](https://github.com/garsonxu/cutlet-bro/issues).

---

中文说明见 [README.zh-CN.md](https://github.com/garsonxu/cutlet-bro/blob/main/README.zh-CN.md)。
