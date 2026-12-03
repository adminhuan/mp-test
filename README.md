# mp-test

`mp` 是微信小程序的命令行测试和诊断工具，可独立使用，也可作为 Claude Code 或 Codex 的 Skill。

它基于微信开发者工具内置的官方 `wechatide` Skill，沿用官方服务端口、项目窗口和模拟器能力，补充了按项目并发操作、默认精简窗口、页面遍历和重复导航检查、上传前的 `.env` 与产物检查，以及结构化日志和常见敏感字段脱敏。包内的 `mp-test` 命令也可直接连接旧版 WebSocket 自动化通道。

## 和官方 wechatide skill 的关系

`mp` 不替代官方 skill，而是建在它上面：自动化、窗口和模拟器都走官方接口，`mp` 补上测试和发版环节缺的东西。两者可以同时装，按场景选用。

| 能力 | 官方 wechatide skill (0.3.16) | mp-test |
| --- | --- | --- |
| 打开项目窗口 | ✅ 支持 `liteMode` / `fullMode`，需每次指定 | ✅ 默认精简窗口；`mp window lite\|full` 自动「关闭 → 重开」切换 |
| 多项目同时测试 | ✅ 每次调用带 `--project` | ✅ 按项目保存会话，`mp list` / `mp use` 切换，不传 `--project` 用默认项目 |
| 页面点击、输入、读 data、截图 | ✅ `automation_*` 系列工具 | ✅ 封装成短命令（`tap` / `input` / `data` / `screenshot`…），输出格式固定，便于脚本判断 |
| 全站逐页遍历 | — | ✅ `mp run-all`：逐页打开，收集报错，生成报告；通道超时单独标 `CHANNEL` |
| 重复跳转 / 页面栈堆叠检查 | — | ✅ `mp navcheck`：源码扫描 + 运行时页面栈 |
| 一次操作的请求与提示取证 | 需自己组合 console / network 工具 | ✅ `mp diagnose-action`：点一下，收齐请求、响应和界面提示 |
| tabBar 页误用 `navigateTo` | 返回原始错误 | ✅ 直接提示改用 `mp switchtab` |
| 日志脱敏 | — | ✅ token、密码、openid、手机号等自动打码 |
| 上传开发版本 | ✅ `upload`，经 MCP 调用会弹客户端授权框 | ✅ `mp upload` 走开发者 CLI，不弹框 |
| 上传前检查 | — | ✅ 拦截产物和 `.env` 里的 `127.0.0.1` / 内网地址、游客 AppID；检查版本号必须大于线上版本 |
| 版本号管理 | — | ✅ 按 AppID 记录上传历史，`--bump patch` 自动递增，拒绝日期式版本号 |
| 官方接口变化检测 | — | ✅ `mp doctor --diff` 对照接口快照，报告新增、移除和参数变化 |
| 新建 / 导入项目、编译、预览二维码 | ✅ | 通过 `mp ide <工具名>` 直接调用官方工具 |
| 云开发（云函数、云数据库） | ✅ | 通过 `mp ide <工具名>` 直接调用官方工具 |
| 开发者工具下载安装 | ✅ | — |
| 批量元素文本 | 只返回数量和第一个元素文本 | 同官方；需要全部文本时用 `--legacy` 旧通道 |

一句话：**写代码、建项目、云开发用官方的；测页面、查跳转、发版本用 mp。**

## 环境要求

- macOS 是当前默认支持的环境。`mp` 默认识别 `/Applications/wechatwebdevtools.app`，旧通道和部分诊断流程使用 `lsof` 和 `pgrep`。
- 微信开发者工具 **2.02.2611301 RC 或更新版本**，内置 **`wechatide-skill` 0.3.16**。更高版本升级后可用 `mp doctor --diff` 检查接口兼容情况。[官方下载](https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html)
- Node.js **22 或更新版本**，以及 npm。
- 运行模拟器命令前登录开发者工具，在「设置 → 安全设置」启用服务端口，确保终端能运行官方 `wechatide` 命令。自定义安装路径可用 `MP_WECHATIDE_BIN`、`MP_WECHATIDE_SKILL_DIR` 和 `MP_DEVTOOLS_CLI` 指定。
- 项目需要准备可运行的小程序产物。原生项目可直接传入小程序目录，uni-app 可传项目根目录或实际的 `mp-weixin` 产物路径。

## 安装

### 作为 Skill

将包含 `SKILL.md`、`scripts/`、`references/` 和两个 npm 清单的完整目录放到 `~/.claude/skills/mp-test` 或 `~/.codex/skills/mp-test`。进入该目录后执行：

```bash
npm ci
./scripts/mp --help
```

### 作为命令行工具

在本项目目录运行：

```bash
npm install
npm link
mp --help
```

## 常用命令

以下路径均为占位示例。涉及运行时的命令可以用 `--project` 定向到已登记的项目。

| 命令 | 用途 |
| --- | --- |
| `mp doctor` 或 `mp status` | 查看官方工具兼容状态，或检查当前项目及连接 |
| `mp start <项目> --no-fix-setting` | 打开精简窗口并登记会话，加 `--full` 打开完整窗口 |
| `mp pages <项目>` | 列出页面路径 |
| `mp test <页面>` | 打开页面并采集日志和截图 |
| `mp run-all <项目>` | 按页面清单逐页诊断，保存日志和诊断报告 |
| `mp navcheck <源码目录>` | 扫描重复跳转风险，有可用会话时也查询运行时页面栈 |
| `mp navigate <页面>` 或 `mp switchtab <页面>` | 跳转到普通页面或底部标签页 |
| `mp tap <选择器>` 或 `mp input <选择器> <文本>` | 模拟点击或输入 |
| `mp inspect <页面>` | 保存页面数据、控制台和诊断包 |
| `mp diagnose-action tap <选择器> --json` | 采集一次操作触发的请求、响应和界面提示 |
| `mp console 5 --json` 或 `mp devnetwork` | 查看结构化控制台输出或模拟器网络记录 |
| `mp verify --project <产物目录>` | 批量校验 WXML 和 WXSS |
| `mp screenshot <文件名>` | 保存模拟器截图 |
| `mp tools <关键词>` 或 `mp ide <工具名> --help` | 查询官方工具名称和参数 |
| `mp upload --last --project <产物目录>` | 只读查看目标小程序的本地上传记录 |
| `mp stop --project <项目>` | 关闭指定项目窗口 |

`mp start` 会寻找开发产物，常见路径是 `dist/dev/mp-weixin`。默认可能将开发配置中的 `urlCheck` 设为 `false`，并将该设置同步到 uni-app 的源配置。传 `--no-fix-setting` 可跳过这项修改。

## 多项目用法

同一个开发者工具可打开多个项目。多项目测试时，通过 `--project` 在每条命令里指定目标：

```bash
mp start /path/to/project-a --no-fix-setting
mp start /path/to/project-b --no-fix-setting
mp run-all /path/to/project-a --project /path/to/project-a
mp inspect /pages/index/index --project /path/to/project-b
mp list
mp stop --project /path/to/project-a
mp stop --project /path/to/project-b
```

`mp use <项目>` 可切换默认会话。同一个窗口在同一时间只由一个代理执行导航、点击或重启等操作。旧版 WebSocket 模式应独占使用。

## 版本策略

`mp` 跟随官方开发者工具的接口变化。每次升级开发者工具后，先运行 `mp doctor --diff`，检查官方工具名称和参数的新增、移除或变化。优先与本地快照比较，并单独报告与随附基线的兼容状态。没有快照时直接对照随附基线。使用 `mp doctor --diff --save` 可保存当前接口指纹。发现移除或参数变化时，应复核调用方并运行测试。随包基线只记录已审查的接口契约，运行时兼容性需要在实际开发者工具环境验证。

## 已知限制

- `run-all` 逐页直接打开页面，主要检查运行错误。点击跳转、表单、登录和支付等业务流程需要单独测试。`navcheck` 的源码扫描是启发式检查，发现风险后应通过实际跳转核实。
- `run-all` 报 `CHANNEL` 表示自动化通道未能完成该页验证。可先用 `mp verify` 校验编译，再用 `mp test` 单独复测运行结果。
- 官方 0.3.16 的批量元素查询只能取得元素数量和第一个元素的文本。需要所有匹配元素文本时，可先关闭该项目窗口，再使用 `mp start <项目> --legacy`。坐标点击和长按需要官方通道。
- 日志和诊断包采用规则脱敏。截图、工具输出、页面数据和业务自定义字段仍可能包含敏感信息，分享前应检查。
- 默认输出目录为 `/tmp/mp-screenshots` 和 `/tmp/mp-inspect`，可用 `MP_SCREENSHOT_DIR` 和 `MP_ARTIFACT_DIR` 覆盖。会话和上传记录默认保存在用户主目录，可用 `MP_STATE_DIR` 隔离。

## 上传开发版本

**`mp upload` 和等价的 `mp ide upload` 会真实上传到微信服务器，开发者 CLI 可能不会弹出图形确认框。** 测试发版逻辑时请使用模拟 CLI，或用 `--last` 只读查看记录。

正式上传时显式指定 `--project <产物目录>`，用 `--version <主.次.修订>` 或 `--bump patch|minor|major` 指定版本。首次上传用 `--online-version <线上版本>` 提供线上版本号。新小程序填 `none`。发布检查会扫描产物中可识别的本机和内网地址、检查 AppID 和启动页，并尝试检查仓库内相关的 `.env`。检查范围有限，上传前仍需人工核对最终产物的 HTTPS 接口地址及小程序后台的合法域名。上传开发版本后，按需在微信公众平台将其设为体验版。

mp-test 由社区维护。微信开发者工具、相关账号权限及发布流程由微信平台提供。

## 测试

在源码目录运行：

```bash
npm test
node --test tests/
```

自动化套件使用临时项目、模拟 CLI 和随包契约基线，无需安装或启动微信开发者工具。

## English

mp-test is a CLI and agent skill for testing WeChat Mini Programs through the official WeChat DevTools interfaces. It adds project-scoped automation, lightweight simulator windows, page sweeps, navigation checks, redacted diagnostics, and upload preflight checks. `mp upload` performs a real upload to WeChat.

## MIT

本项目按 [MIT](LICENSE) 协议分发。
