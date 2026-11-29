# 鸡排哥Cutlet Bro

[English](README.en.md)

同时开着好几个Claude Code会话时，鸡排哥在VS Code里给你一块看板：哪个会话在跑、哪个在等你授权或回答、哪个跑完了你还没看、哪个卡住了，一眼看清，点一下跳过去。像一个人守着一排油锅，哪块炸好了先翻哪块。

![看板](docs/img/board.png)

## 能做什么

- **状态栏一行汇总**：等你处理的、在跑的各有几个，点开是完整看板。
- **会话表**：每个会话的状态、标题、内存、CPU、上下文占用、花费估算、最近活动；该你动手的排在前面，点行跳到对应会话。
- **分组与归档**：把会话归进分组、标为结束、置顶；长时间不动的自动折叠，一次性的无头会话默认收起。
- **会话图**：交接、派出的子会话、接手关系画成一张图，看一条线从哪来、走到哪。
- **全文检索你说过的话**：在全部历史会话里搜标题、项目和你发过的消息。
- **花费估算**：按本机transcript里的token数与官方价目表估算，不联网、不设预算；需要接真实账单时可以写一个账单插件（见下方「适配配置」）。
- **终端版**：不用VS Code也能看，`python3 scripts/session_board.py --watch`。

![会话图](docs/img/graph.png)

## 怎么装

需要VS Code 1.90以上、Python 3.10以上（`python3` 在PATH里），以及在用的Claude Code（扩展读它写在 `~/.claude/` 下的本地文件）。

1. 从本仓库的Releases下载 `cutlet-bro-<版本>.vsix`。
2. 安装：

   ```bash
   code --install-extension cutlet-bro-<版本>.vsix
   ```

3. 在VS Code里执行 `Developer: Reload Window`，右下角状态栏出现鸡排哥的计数，点开就是看板。

在远程容器、WSL里用时，装到远程那一侧（VS Code会提示装在哪）。

## 在Mac本机使用

1. **Python**：需要3.10以上。macOS自带的 `/usr/bin/python3` 是3.9，用 `brew install python` 装新版，在终端里确认 `python3 --version` 报3.10以上。扩展激活时会检查版本，低于3.10时，同一个Python版本只提示一次。
2. **`code` 命令**：命令行安装扩展要用它。在VS Code命令面板执行 `Shell Command: Install 'code' command in PATH` 把它放进PATH；没放时可直接用 `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`。
3. **安装扩展**：从Releases下载vsix，执行 `code --install-extension cutlet-bro-<版本>.vsix`（也可在扩展视图的「…」菜单选「从VSIX安装」），再执行 `Developer: Reload Window`。扩展装进 `~/.vscode/extensions`，不需要窗口或IPC socket。
4. **读数口径**：macOS没有 `/proc`。顶栏CPU用 `ps -o time=` 两次采样的差，内存读 `ps` 的RSS；Claude Code的会话注册表（`~/.claude/sessions/<pid>.json`）也经 `ps` 校验进程。`ps` 跑不了时整份注册表被跳过，删除保护退回按transcript新鲜度判断。

## 数据与隐私

鸡排哥只读本机文件：`~/.claude/projects/` 下的transcript、`~/.claude/sessions/` 下的会话记录，以及本机的CPU、内存读数。它不上传数据，也不调用任何模型，看板本身不消耗token；唯一的外部调用是在Ona（原Gitpod）云开发环境里经平台CLI读一次环境到期时间。它写的文件只有自己的分组、置顶、标记与缓存，放在 `~/.config/session-board/` 和 `~/.cache/session-board/`。

识别「等你授权」这一状态要在Claude Code里挂一个通知hook。扩展发现没挂时会提示，执行命令 `Cutlet Bro: Fix permission-detection hook` 会把它写进 `~/.claude/settings.json`；不挂也能用，只是这一种状态认不出来。

## 适配配置

不做任何配置就能用。要接进自己的工作流时，在 `scripts/` 旁边放一份 `cutlet-bro.config.json`（或用环境变量 `CUTLET_BRO_CONFIG` 指过去），可以：

- `plugins`：加载同目录下的Python模块作插件，例如真实账单来源、额外的命令行参数；
- `workRootEnv`：交接与回报文件所在的根目录从哪个环境变量读（默认 `CUTLET_BRO_WORK_ROOT`）；
- `claim`、`remoteProbeGlobs`：认领命令与远端安装位，给扩展用。

配置读不了时，只读的命令照常出数并报出原因，会写数据的命令拒绝执行。字段与插件接口写在 `scripts/adapter.py` 的文件头。

## 已知限制

- 鸡排哥依赖Claude Code没有公开文档的本地文件格式（transcript JSONL、会话记录）。Claude Code升级改了格式时，看板可能有一部分出不了数，请开issue。
- 界面文字以中文为主，英文跟随VS Code的显示语言，也可以在设置 `cutletBro.locale` 里指定。
- 这是早期预览版，版本号仍是0.x，设置项和命令行参数可能调整。

## 开发

```bash
# Python 内核与终端版
cd scripts && python3 -m pytest -q

# VS Code 扩展
cd vscode-extension
npm ci
npm test            # 编译并跑全部单元测试
npm run package     # 打出 .vsix
```

在VS Code里打开 `vscode-extension/` 按F5可以直接起调试窗口。看板的状态机与指标采集都在Python侧（`scripts/session_state.py`、`scripts/system_metrics.py`），扩展调用 `session_board.py --json-full` 取数，TypeScript只负责渲染。

## 反馈

用着有问题、想要什么功能，请在本仓库开issue。觉得有用的话点个star，我们靠它判断要不要继续投入。

## 许可

MIT，见 [LICENSE](LICENSE)。随扩展分发的VS Code Codicons图标字体按CC BY 4.0授权，见 [vscode-extension/NOTICE.md](vscode-extension/NOTICE.md)。
