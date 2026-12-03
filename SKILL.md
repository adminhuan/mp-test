---
name: mp-test
description: Test and diagnose WeChat Mini Programs using the mp CLI. Use for simulator actions, project-scoped automation, page sweeps, navigation checks, and runtime evidence. For uploads, use only when explicitly requested.
---

# 微信小程序测试

`mp` 使用微信开发者工具内置的 `wechatide` 接口，提供按项目操作、批量遍历和诊断证据。已通过 `npm link` 安装时直接运行 `mp`，也可用 Skill 目录中的 `scripts/mp`。安装说明和参数速查见 [README.md](README.md)。

## 连接和测试

1. 运行 `mp doctor` 查看工具及接口版本。确保开发者工具已登录并在安全设置中启用服务端口。
2. 运行 `mp start /path/to/project --no-fix-setting`。默认打开精简模拟器窗口，需要编辑器和调试器时加 `--full`。传项目根目录可发现开发产物，也可直接传含 `app.json` 的产物目录。不加 `--no-fix-setting` 时，`start` 可能将开发配置中的 `urlCheck` 设为 `false`，并同步到 uni-app 源码配置。
3. 用 `mp pages /path/to/project` 列出页面。用 `mp run-all /path/to/project` 逐页诊断，再用 `mp navcheck /path/to/source` 检查重复入栈风险。遍历测试直接打开页面，点击跳转、填写表单等业务路径需要另行验证。
4. 用 `mp test <页面> --project <产物目录>` 单独复测有问题的页面。遇到 `CHANNEL` 时用 `mp verify --project <产物目录>` 校验模板和样式，并复测页面以确认运行结果。
5. 测完用 `mp stop --project <产物目录>` 关闭本次打开的窗口。

## 操作与诊断

- 普通页用 `mp navigate <页面>`，底部标签页用 `mp switchtab <页面>`。可用 `mp tap <选择器>`、`mp input <选择器> <文本>` 操作，再用 `mp data` 和 `mp element <选择器>` 验证结果。
- 用 `mp console 5 --json` 和 `mp devnetwork` 看日志，用 `mp inspect <页面>` 保存诊断包。分析点击触发的短提示或请求时，直接用 `mp diagnose-action tap <选择器> --json`，它会先开始采集再点击。
- 多项目并行时，每条运行时命令优先传 `--project`。同一窗口同时只交给一个代理执行有状态操作，避免相互跳页或重启。旧版 WebSocket 通道应独占使用。用 `mp list` 看会话，用 `mp use <项目>` 切换默认目标。
- 透传官方工具时，用 `mp tools <关键词>` 查名称，再用 `mp ide <工具名> --help` 查参数。例如 `mp ide simulator_refresh --project <产物目录>`。开发者工具升级后用 `mp doctor --diff` 检查接口变化。

## 上传开发版本

`mp upload` 会向微信服务器真实上传开发版本，执行时可能没有图形确认框。仅在明确要求上传时执行，显式传入 `--project <产物目录>` 并核对目标、版本、接口域名及最终产物。测试上传逻辑时使用模拟 CLI 和测试配置。

首次上传用 `--online-version` 提供已上线版本号。尚无线上版本时填写 `none`。可用 `mp upload --last --project <产物目录>` 只读查询本地上传记录。上传开发版本后，可在微信公众平台选择是否将它设为体验版。
