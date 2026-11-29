# Cutlet Bro

[中文](README.md)

When you run several Claude Code sessions at once, Cutlet Bro gives you a dashboard inside VS Code: which session is running, which is waiting for your permission or answer, which has finished and you have not looked at yet, which looks stuck. One glance, one click to jump there. Think of a cook tending a whole row of cutlets: flip whichever one is ready.

![Dashboard](docs/img/board.png)

## What it does

- **Status bar summary**: how many sessions need you and how many are running; click for the full board.
- **Session table**: state, title, memory, CPU, context usage, estimated cost and last activity for every session. Sessions that need you sort first; click a row to jump to that session.
- **Groups and archiving**: put sessions into groups, mark them done, pin them. Inactive ones fold away and one-shot headless sessions are collapsed by default.
- **Session graph**: handoffs, spawned sub-sessions and takeovers drawn as a graph, so you can follow a line of work from start to finish.
- **Search what you said**: full-text search over titles, projects and your own messages across all past sessions.
- **Cost estimate**: computed from the token counts in local transcripts and the public price list. No network, no budget by default; to use real billing data, write a billing plugin (see "Adapter config" below).
- **Terminal version**: no VS Code needed, `python3 scripts/session_board.py --watch`.

![Session graph](docs/img/graph.png)

## Install

Requires VS Code 1.90+, Python 3.10+ (`python3` on PATH), and Claude Code (the extension reads the local files it writes under `~/.claude/`).

1. Download `cutlet-bro-<version>.vsix` from this repository's Releases.
2. Install it:

   ```bash
   code --install-extension cutlet-bro-<version>.vsix
   ```

3. Run `Developer: Reload Window` in VS Code. Cutlet Bro's counters appear in the status bar; click them to open the board.

In a remote container or WSL, install it on the remote side (VS Code will ask where).

## Using it on a Mac

1. **Python**: 3.10 or newer is required. The Python supplied by macOS at `/usr/bin/python3` is 3.9; `brew install python` installs a newer one, and `python3 --version` in a terminal should report 3.10 or higher. The extension checks the version when it activates; for versions below 3.10 it shows a warning once per Python version.
2. **The `code` command**: installing from the command line needs it. Run `Shell Command: Install 'code' command in PATH` from the VS Code command palette to put it on PATH; if you have not, use `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code` directly.
3. **Install the extension**: download the vsix from Releases and run `code --install-extension cutlet-bro-<version>.vsix` (or use "Install from VSIX..." in the Extensions view's "..." menu), then run `Developer: Reload Window`. The extension installs into `~/.vscode/extensions` and needs no window or IPC socket.
4. **How readings are taken**: macOS has no `/proc`. The top-bar CPU is the difference of two `ps -o time=` samples and memory is the RSS from `ps`; Claude Code's session registry (`~/.claude/sessions/<pid>.json`) is also validated through `ps`. When `ps` cannot run, the whole registry is skipped and the delete guard falls back to transcript freshness.

## Data and privacy

Cutlet Bro only reads local files: transcripts under `~/.claude/projects/`, session records under `~/.claude/sessions/`, and the machine's CPU and memory readings. It uploads nothing and calls no model, so the board itself uses no tokens. The one external call: inside an Ona (formerly Gitpod) cloud environment it asks the platform CLI once for the environment's expiry time. The only files it writes are its own groups, pins, marks and caches, under `~/.config/session-board/` and `~/.cache/session-board/`.

Detecting the "waiting for your permission" state needs a notification hook in Claude Code. The extension tells you when it is missing; the command `Cutlet Bro: Fix permission-detection hook` adds it to `~/.claude/settings.json`. Without it everything else still works; only that one state goes undetected.

## Adapter config

No configuration is needed. To wire Cutlet Bro into your own workflow, put a `cutlet-bro.config.json` next to `scripts/` (or point the `CUTLET_BRO_CONFIG` environment variable at one). It can set:

- `plugins`: Python modules in the same directory to load as plugins, for example a real billing source or extra command-line flags;
- `workRootEnv`: which environment variable holds the root directory of handoff and report files (default `CUTLET_BRO_WORK_ROOT`);
- `claim`, `remoteProbeGlobs`: a claim command and remote install locations, used by the extension.

If the config cannot be read, read-only commands still produce data and report why; commands that write data refuse to run. Fields and the plugin interface are documented at the top of `scripts/adapter.py`.

## Known limitations

- Cutlet Bro depends on Claude Code's undocumented local file formats (transcript JSONL, session records). If a Claude Code update changes them, parts of the board may go blank; please open an issue.
- Most UI text is written in Chinese first. English follows VS Code's display language, or set `cutletBro.locale`.
- This is an early preview (0.x). Settings and command-line flags may change.

## Development

```bash
# Python core and terminal version
cd scripts && python3 -m pytest -q

# VS Code extension
cd vscode-extension
npm ci
npm test            # compile and run all unit tests
npm run package     # build the .vsix
```

Open `vscode-extension/` in VS Code and press F5 to start a debug window. The state machine and metric collection live in Python (`scripts/session_state.py`, `scripts/system_metrics.py`); the extension calls `session_board.py --json-full` and TypeScript only renders.

## Feedback

Problems or feature requests: please open an issue. If you find it useful, a star helps us decide whether to keep investing.

## License

MIT, see [LICENSE](LICENSE). The VS Code Codicons icon font shipped with the extension is licensed under CC BY 4.0, see [vscode-extension/NOTICE.md](vscode-extension/NOTICE.md).
