# Cutlet Bro

[简体中文](README.zh-CN.md)

Cutlet Bro is a VS Code extension for people who run several Claude Code sessions at the same time. It puts every session on one board and shows which ones are running, which are waiting for you to answer a permission prompt or a question, which have finished since you last looked, and which look stuck. Clicking a session switches to it. The name comes from a street cook who tends a whole row of cutlets in hot oil and turns whichever one is ready first.

![The Cutlet Bro board](docs/img/board.png)

## Features

- **Status bar summary**: the status bar shows how many sessions need you and how many are running. Click it to open the full board.
- **Session table**: each row shows the session's state, title, memory, CPU, context window usage, estimated cost and last activity. Sessions that need you sort to the top. Click a row to switch to that session.
- **Groups and archiving**: you can put sessions into groups, mark them done and pin them. Sessions that have been inactive for a long time fold away, and headless sessions (started through the Agent SDK or with `claude -p`) are collapsed by default.
- **Session graph**: handoffs, sessions started by another session, and takeovers are drawn as a graph, so you can follow a line of work from its first session to its last.
- **Search your own messages**: full-text search over session titles, project names and the messages you sent, across all past sessions.
- **Cost estimate**: Cutlet Bro multiplies the token counts in local transcripts by Anthropic's published API prices. It needs no network access and sets no budget. To show real billing data instead, write a billing plugin (see [Configuration](#configuration)).
- **Terminal board**: without VS Code, run `python3 scripts/session_board.py --watch`.

![The session graph](docs/img/graph.png)

## Requirements

- VS Code 1.90 or later.
- Python 3.10 or later, available as `python3` on `PATH`.
- Claude Code. The extension reads the local files that Claude Code writes under `~/.claude/`.

## Install

1. Download `cutlet-bro-<version>.vsix` from the [Releases](https://github.com/garsonxu/cutlet-bro/releases) page.
2. Install it from a terminal:

   ```bash
   code --install-extension cutlet-bro-<version>.vsix
   ```

   You can also open the Extensions view in VS Code, click **Views and More Actions** (`...`) and choose **Install from VSIX...**.

3. Run **Developer: Reload Window** from the Command Palette. Cutlet Bro's counters appear in the status bar. Click them to open the board.

If you use VS Code with a remote environment (Dev Containers, WSL or Remote - SSH), install the extension in the remote environment, where Claude Code runs.

## Using it on macOS

1. **Python**: Cutlet Bro needs Python 3.10 or later. The `/usr/bin/python3` that ships with macOS is 3.9. Install a newer one with `brew install python`, then check that `python3 --version` in a terminal reports 3.10 or later. The extension checks the version when it activates and, for a version below 3.10, shows a warning once per Python version.
2. **The `code` command**: installing from the command line needs it. Run **Shell Command: Install 'code' command in PATH** from the Command Palette. Without it, call `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code` directly.
3. **Install the extension**: download the vsix from Releases, run `code --install-extension cutlet-bro-<version>.vsix` (or use **Install from VSIX...** in the Extensions view), then run **Developer: Reload Window**. The `code --install-extension` command works without an open VS Code window and installs the extension into `~/.vscode/extensions`.
4. **How CPU and memory are measured**: macOS has no `/proc`. The CPU figure in the top bar is the difference between two `ps -o time=` samples, and memory is the resident set size reported by `ps`. Cutlet Bro also uses `ps` to check that the processes listed in Claude Code's session registry (`~/.claude/sessions/<pid>.json`) are still alive. If `ps` cannot run, Cutlet Bro ignores the whole registry and decides whether a session is still alive from how recently its transcript changed.

## Data and privacy

Cutlet Bro reads only local data: transcripts under `~/.claude/projects/`, session records under `~/.claude/sessions/`, and the machine's CPU and memory readings. It sends no data anywhere and calls no model, so the board uses no tokens. It makes one external call, and only inside an Ona (formerly Gitpod) cloud development environment: it asks the Ona CLI once for the environment's expiry time. The only files it writes are its own groups, pins, marks and caches, under `~/.config/session-board/` and `~/.cache/session-board/`.

To detect the "waiting for your permission" state, Cutlet Bro needs four Claude Code hooks: `Notification`, `Stop`, `SessionStart` and `SessionEnd`. The extension tells you when they are missing, and the command **Cutlet Bro: Fix permission-detection hook** adds them to `~/.claude/settings.json`. Without the hooks the rest of the board still works, but a session that is waiting for permission shows as running.

## Configuration

Cutlet Bro works without configuration. To connect it to your own workflow, create a `cutlet-bro.config.json`. Cutlet Bro looks for it in this order: the `--config <path>` command-line option, the `CUTLET_BRO_CONFIG` environment variable, then `scripts/` (the directory that contains `adapter.py`). The file accepts these fields:

- `plugins`: Python modules in the same directory to load as plugins, for example a source of real billing data or extra command-line options.
- `workRootEnv`: the environment variable that holds the root directory of handoff and report files (default `CUTLET_BRO_WORK_ROOT`).
- `claim` and `remoteProbeGlobs`: a claim command and remote install locations, used by the extension.

If the file cannot be read, read-only commands still produce data and report the reason, and commands that write data refuse to run. The fields and the plugin interface are documented at the top of `scripts/adapter.py`.

## Known limitations

- Cutlet Bro depends on local file formats that Claude Code does not document (transcript JSONL files and session records). If a Claude Code update changes them, parts of the board may stop showing data. Please open an issue when that happens.
- The UI was written in Chinese first. English text follows the VS Code display language, and the `cutletBro.locale` setting overrides it.
- This is an early preview (version 0.x). Settings and command-line options may change.

## Development

```bash
# Python core and terminal board
cd scripts && python3 -m pytest -q

# VS Code extension
cd vscode-extension
npm ci
npm test            # compile and run all unit tests
npm run package     # build the .vsix
```

Open `vscode-extension/` in VS Code and press F5 to start an Extension Development Host window. The state machine and metric collection are in Python (`scripts/session_state.py`, `scripts/system_metrics.py`). The extension calls `session_board.py --json-full` for data, and the TypeScript code only renders it.

## Feedback

Please report problems and feature requests as GitHub issues. Stars help us decide how much more time to put into the project.

## License

MIT, see [LICENSE](LICENSE). The VS Code Codicons icon font bundled with the extension is licensed under CC BY 4.0, see [vscode-extension/NOTICE.md](vscode-extension/NOTICE.md).
