# Kaggle Connector · CLI 与 MCP

需要 Node.js 20 或 22 及以上版本。VS Code 扩展和独立版共享项目配置。外部 AI 客户端可在 VS Code 关闭后独立运行 MCP。

## 已安装 VS Code 扩展

无需另装独立版。在侧栏确认项目和远端目录，启用 MCP，点击 **复制 MCP 配置**，将配置添加到 AI 客户端。需要使用 CLI 时，运行 **查看 MCP 状态** 获取脚本路径。

## 独立安装

在安装包所在目录运行以下命令，将示例文件名替换为实际包名。

```sh
npm install -g ./kaggle-connector-x.y.z.tgz
```

在 Kaggle Notebook 中选择 **Run → Kaggle Jupyter Server**，复制 **VS Code Compatible URL**。在本地项目根目录运行以下命令。

```sh
kaggle-connector init
kaggle-connector status
kaggle-connector mcp-config
```

1. 在 `init` 的隐藏输入提示中粘贴 URL，设置远端目录并选择 MCP 权限。**URL 是访问凭据，请勿发给 AI 或写入项目文件。**
2. 用 `status` 核对项目、连接和权限。
3. 将 `mcp-config` 的输出添加到 AI 客户端。可用 `--format` 指定 `mcpServers`（默认）、`vscode`、`claudeCli` 或 `codexToml`。

## 连接与权限

MCP 默认关闭。启用后，文件工具默认可读写项目目录内的文件，不能删除。资源查询、数据预览和搜索可能运行内置 Python 脚本。另行授权执行 Python 或 Shell 后，代码可能访问项目目录外的文件。上传前可用 `kaggle_upload(dryRun: true)` 预览。

| 命令 | 用途 |
| --- | --- |
| `kaggle-connector connect` | 更新过期 URL，或按回车复用已保存的地址 |
| `kaggle-connector config` | <!-- keepalive:alt:修改远端目录和 MCP 权限 -->修改远端目录、MCP 权限和保活设置<!-- /keepalive:alt --> |
| `kaggle-connector disconnect` | 暂停连接，保留地址，远端 Notebook 继续运行 |
| `kaggle-connector disconnect clear` | 清除 Core 地址及绑定。旧版凭据须在 VS Code 中清除 |

多项目可用 `--workspace "<项目目录>"` 指定目标。多个项目可共享同一会话，分别管理权限。共享内核时工作目录变更会影响其他项目。切换会话或远端目录后，请重新确认 MCP 权限并重启对应的 MCP 服务。
