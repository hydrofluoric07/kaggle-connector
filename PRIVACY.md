# Privacy and data removal

## What the extension handles

Kaggle Connector uses the Jupyter URL you provide to communicate with that server over HTTP(S) and WebSockets, through your configured proxy when applicable. Use HTTPS. The URL grants access to the session and appears in plain text in the sidebar.

- Connection checks and directory listings can happen automatically. Uploads and remote saves send paths and file contents. Downloads return files to the extension host.
- With project consent, working directory sync can execute Python and install `00-kaggle-connector-cwd.py` in the remote IPython startup directory. Monitoring can run Python, create a helper kernel and read CPU, RAM, GPU, disk and session data.
- MCP is disabled by default. Metrics, search and data previews may use built-in Python even with custom execution disabled. An authorized external client can request metrics even when sidebar monitoring is off. Depending on permissions it can read files and outputs, transfer data or execute code. The client and its AI provider may retain information under their own policies. Closing VS Code does not stop external clients.
- This version has no developer-operated telemetry or crash reporting. VS Code, Kaggle, proxies, Jupyter and AI clients have separate policies. Local diagnostic logs may contain paths, server names and error details.

## Storage and removal

The extension, CLI and MCP share project settings, workspace paths, session metadata, runtime files and launcher scripts under `~/.kaggle-connector/` or `KAGGLE_CONNECTOR_HOME` on the extension host. Remote workspaces can store this data on another machine. Saved session URLs and synced proxy credentials use Windows DPAPI or encryption keys protected by macOS Keychain or Linux Secret Service. Separate VS Code settings, legacy credentials and proxy environment variables may remain.

1. Disable MCP, remove the client configuration and stop external processes. Use **Clear Jupyter URL** or `kaggle-connector disconnect clear` in each project. The VS Code command also deletes the project’s legacy SecretStorage entry. The CLI clears only the Core binding. Disconnect alone retains the URL.
2. To remove all shared local data, close the tools, uninstall the extension and any standalone installation, then remove only the verified Connector data directory. This affects every project using that directory. Remove matching `kaggle-connector` entries from your keyring and review saved VS Code settings, legacy storage and logs separately.
3. Uninstalling does not erase uploaded files, remote startup scripts or third-party records. Review those separately and end the Kaggle session when finished.

For privacy questions, use the [private contact guidance](./SECURITY.md). Do not include credentials.

## 隐私与数据清理

扩展通过 HTTP(S) 和 WebSocket 访问你提供的 Jupyter 服务器，可能经过配置的代理。请使用 HTTPS。连接地址可直接访问会话，侧栏会明文显示。

- 连接检查和目录读取可能自动发生。上传和远端保存会发送路径及文件内容，下载会将文件写入扩展宿主。
- 按项目授权后，工作目录同步可能运行 Python 并在远端 IPython 启动目录写入 `00-kaggle-connector-cwd.py`。监控可能运行 Python、创建辅助内核并读取 CPU、内存、GPU、磁盘和会话信息。
- MCP 默认关闭。资源查询、搜索和预览可能使用内置 Python 脚本。授权后的外部客户端仍可在侧栏监控关闭时主动查询资源，并按权限读取文件和输出、传输数据或执行代码。客户端及 AI 服务商可能按各自政策保留数据。关闭 VS Code 后外部客户端仍可运行。
- 本版本没有向开发者发送使用统计或崩溃报告的机制。VS Code、Kaggle、代理、Jupyter 和 AI 客户端各有数据处理政策。本地日志可能含路径、主机名和错误详情。

扩展、CLI 和 MCP 在扩展宿主的 `~/.kaggle-connector/` 或 `KAGGLE_CONNECTOR_HOME` 下共享项目设置、路径、会话元数据、运行文件和启动脚本。远程工作区的数据可能位于另一台机器。保存的会话地址及同步的代理凭据由 Windows DPAPI 或 macOS 钥匙串、Linux Secret Service 保护的密钥加密。

1. 关闭 MCP，移除客户端配置并停止外部进程。逐项目执行 **清除 Jupyter URL** 或 `kaggle-connector disconnect clear`。VS Code 命令也会删除当前项目的旧版 SecretStorage 凭据，CLI 只能清除 Core 中的绑定。仅断开连接会保留地址。
2. 如需清除全部共享数据，请关闭工具并卸载扩展和独立安装包，核对后仅删除 Connector 数据目录。这会影响共用该目录的所有项目。另行检查系统密钥环中的 `kaggle-connector` 条目、VS Code 旧凭据和设置、代理环境变量及日志。
3. 卸载不会删除远端文件、启动脚本或第三方记录。请单独检查这些数据，使用结束后关闭 Kaggle 会话。

如有隐私问题，请参照[私密联系指引](./SECURITY.md)，不要提供凭据。
