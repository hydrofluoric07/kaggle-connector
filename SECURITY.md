# Security policy

Security fixes target the latest public release. Recheck older versions against the latest release when it is safe to do so.

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/hydrofluoric07/kaggle-connector/security/advisories/new) if available. If the form is unavailable, open an [issue](https://github.com/hydrofluoric07/kaggle-connector/issues/new) asking only for a private contact. Keep technical details private until a fix or disclosure plan is agreed.

Privately include the affected version, OS, VS Code or Node.js version, impact and minimal reproduction using mock data. Never send live Jupyter URLs, cookies, API keys, proxy passwords, private datasets or unredacted logs and screenshots.

## Protect your session

- Use a trusted HTTPS endpoint. Hide the sidebar before sharing your screen. If the URL leaks, end the session in Kaggle, clear the saved URL and replace any exposed keys.
- Review uploads and ignore rules. Keep the Connector data directory outside your workspace. Avoid opening your home directory as an MCP workspace.
- Grant only necessary MCP permissions. Python and shell commands can access anything available to the remote process, including files outside the file tools’ directory limits.
- See [privacy and removal](./PRIVACY.md) for storage and cleanup.

## 安全政策

安全修复面向最新公开版本。若问题发生在旧版本，请在安全的前提下使用最新版复核。

优先通过 [GitHub 私密漏洞报告](https://github.com/hydrofluoric07/kaggle-connector/security/advisories/new) 联系维护者。如入口未开放，请在 [Issue](https://github.com/hydrofluoric07/kaggle-connector/issues/new) 中仅询问私密联系方式。商定修复或披露安排前请勿公开技术细节。

私下报告时请提供受影响版本、操作系统、VS Code 或 Node.js 版本、影响范围及使用模拟数据的最小复现步骤。请勿发送有效的 Jupyter URL、Cookie、密钥、代理密码、私有数据集或未脱敏的日志与截图。

- 使用可信的 HTTPS 服务，共享屏幕前隐藏侧栏。若连接地址泄露，请在 Kaggle 结束会话、清除已保存的地址并更换泄露的密钥。
- 上传前检查文件和排除规则。将配置目录放在工作区外，避免将整个用户主目录作为 MCP 工作区。
- 仅授予必要的 MCP 权限。Python 或 Shell 命令可以访问远端进程有权读取的内容，包括文件工具限定目录以外的文件。
- 存储位置和清理步骤见[隐私与数据清理](./PRIVACY.md)。
