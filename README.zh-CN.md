# 鸡排哥Cutlet Bro

[English](README.md)

鸡排哥是一个VS Code扩展，给同时开着好几个Claude Code会话的人用。它把所有会话放在一块看板上，标出哪个在跑、哪个在等你回答权限请求或问题、哪个跑完了你还没看、哪个卡住了，点一下就切到那个会话。名字来自守着一排油锅的炸鸡排师傅：哪块炸好了先翻哪块。

![鸡排哥看板](docs/img/board.png)

## 功能

- **状态栏汇总**：状态栏显示等你处理的会话和在跑的会话各有几个，点开是完整看板。
- **会话表**：每行列出会话的状态、标题、内存、CPU、上下文窗口占用、花费估算和最近活动。等你处理的排在前面，点一行即切到该会话。
- **分组与归档**：可以把会话归进分组、标为结束、置顶。长时间不动的会话自动折叠，无头会话（经Agent SDK或 `claude -p` 启动）默认收起。
- **会话图**：交接、由别的会话启动的会话和接手关系画成一张图，可以从一条工作线的第一个会话追到最后一个。
- **检索你发过的消息**：在全部历史会话里全文检索标题、项目名和你发过的消息。
- **花费估算**：用本机transcript里的token数乘以Anthropic公布的API价格，不联网，不设预算。要显示真实账单，可以写一个账单插件（见[适配配置](#适配配置)）。
- **终端版看板**：不用VS Code时运行 `python3 scripts/session_board.py --watch`。

![会话图](docs/img/graph.png)

## 环境要求

- VS Code 1.90或更新。
- Python 3.10或更新，且 `python3` 在 `PATH` 里。
- Claude Code。扩展读取Claude Code写在 `~/.claude/` 下的本地文件。

## 安装

1. 从[Releases](https://github.com/garsonxu/cutlet-bro/releases)页下载 `cutlet-bro-<版本>.vsix`。
2. 在终端里安装：

   ```bash
   code --install-extension cutlet-bro-<版本>.vsix
   ```

   也可以在VS Code的扩展视图里点**视图和更多操作**（`...`），选**从VSIX安装...**。

3. 在命令面板执行 **Developer: Reload Window**。状态栏出现鸡排哥的计数，点开就是看板。

在远程环境（开发容器、WSL或Remote - SSH）里使用VS Code时，把扩展装在远程环境里，也就是Claude Code运行的那一侧。

## 在macOS上使用

1. **Python**：鸡排哥需要Python 3.10或更新。macOS自带的 `/usr/bin/python3` 是3.9，用 `brew install python` 装新版，再在终端里确认 `python3 --version` 报3.10或更新。扩展激活时检查版本，低于3.10时，同一个Python版本只提示一次。
2. **`code` 命令**：命令行安装扩展要用它。在命令面板执行 **Shell Command: Install 'code' command in PATH**。没有放进PATH时，直接调用 `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`。
3. **安装扩展**：从Releases下载vsix，执行 `code --install-extension cutlet-bro-<版本>.vsix`（也可在扩展视图选**从VSIX安装...**），再执行 **Developer: Reload Window**。`code --install-extension` 不需要开着VS Code窗口，扩展装进 `~/.vscode/extensions`。
4. **CPU与内存的读法**：macOS没有 `/proc`。顶栏CPU取两次 `ps -o time=` 采样的差，内存取 `ps` 报告的常驻内存（RSS）。鸡排哥还用 `ps` 核对Claude Code会话注册表（`~/.claude/sessions/<pid>.json`）里登记的进程是否还在。`ps` 跑不了时，鸡排哥不用整份注册表，改按transcript最近一次改动的时间判断会话是否还活着。

## 数据与隐私

鸡排哥只读本机数据：`~/.claude/projects/` 下的transcript、`~/.claude/sessions/` 下的会话记录，以及本机的CPU与内存读数。它不向任何地方发送数据，也不调用模型，看板本身不消耗token。唯一的外部调用只发生在Ona（原Gitpod）云开发环境里：经Ona CLI读一次环境的到期时间。它写的文件只有自己的分组、置顶、标记与缓存，放在 `~/.config/session-board/` 和 `~/.cache/session-board/`。

识别「等你授权」这一状态要用到四个Claude Code hook：`Notification`、`Stop`、`SessionStart` 和 `SessionEnd`。扩展发现没挂时会提示，执行命令 **Cutlet Bro: Fix permission-detection hook** 会把它们写进 `~/.claude/settings.json`。不挂hook时看板其余部分照常工作，只是在等授权的会话会显示成在跑。

## 适配配置

鸡排哥不做任何配置就能用。要接进自己的工作流，就建一份 `cutlet-bro.config.json`。鸡排哥按这个顺序找它：命令行参数 `--config <路径>`、环境变量 `CUTLET_BRO_CONFIG`、`scripts/` 目录（`adapter.py` 所在的目录）。可配的字段：

- `plugins`：加载同目录下的Python模块作插件，例如真实账单来源、额外的命令行参数。
- `workRootEnv`：交接与回报文件的根目录从哪个环境变量读（默认 `CUTLET_BRO_WORK_ROOT`）。
- `claim`、`remoteProbeGlobs`：认领命令与远端安装位置，给扩展用。

配置文件读不了时，只读的命令照常出数并报出原因，会写数据的命令拒绝执行。字段与插件接口写在 `scripts/adapter.py` 的文件头。

## 已知限制

- 鸡排哥依赖Claude Code没有公开文档的本地文件格式（transcript JSONL文件与会话记录）。Claude Code升级改了格式时，看板可能有一部分出不了数，遇到时请开issue。
- 界面文字先用中文写成。英文跟随VS Code的显示语言，也可以用设置 `cutletBro.locale` 指定。
- 这是早期预览版（版本号0.x），设置项和命令行参数可能调整。

## 开发

```bash
# Python 内核与终端版看板
cd scripts && python3 -m pytest -q

# VS Code 扩展
cd vscode-extension
npm ci
npm test            # 编译并跑全部单元测试
npm run package     # 打出 .vsix
```

在VS Code里打开 `vscode-extension/` 按F5，会起一个扩展开发宿主（Extension Development Host）窗口。状态机与指标采集在Python侧（`scripts/session_state.py`、`scripts/system_metrics.py`），扩展调用 `session_board.py --json-full` 取数，TypeScript只负责渲染。

## 反馈

问题与功能需求请在GitHub开issue。star能帮我们判断要在这个项目上再投入多少时间。

## 许可

MIT，见 [LICENSE](LICENSE)。随扩展分发的VS Code Codicons图标字体按CC BY 4.0授权，见 [vscode-extension/NOTICE.md](vscode-extension/NOTICE.md)。
