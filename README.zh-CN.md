# Kaggle Connector(非官方)

[English](./README.md) | 简体中文

在 VS Code 里编辑本地项目，使用正在运行的 Kaggle Jupyter 会话执行代码。支持增量上传、远端文件编辑、Notebook 内核选择和 GPU 监控，内置 CLI 和 MCP 服务。

本项目独立开发，与 Kaggle 或 Google 无隶属关系。

## 功能预览

<p align="center">
  <img src="./docs/images/overview.png" width="45%" align="top" alt="连接首页、运行状态和远端文件树">
  <img src="./docs/images/settings.png" width="45%" align="top" alt="设置面板、监控指标和 MCP 权限">
</p>

## 快速连接

1. 在 VS Code 扩展商店中安装 **Kaggle Connector**，打开本地项目文件夹。
2. 在 Kaggle Notebook 中选择 **Run → Kaggle Jupyter Server**，复制 **VS Code Compatible URL**。
3. 打开 Kaggle Connector 侧栏，粘贴地址，将 `REMOTE_DIR` 设为项目目录，例如 `training`，点击 **连接**。此时目标为 `/kaggle/working/training`。

**请妥善保管连接地址。** 该地址可用于访问会话，侧栏会明文显示。截图或共享屏幕前请隐藏它。首次主动连接成功后，可选择是否启用工作目录同步。

## 上传与远端编辑

在资源管理器中右键选择文件或文件夹，点击 **上传到 Kaggle**。默认保留工作区相对路径，跳过判断为未变更的文件。覆盖较新的远端文件前，请核对目标路径。在 Kaggle 工作区中打开远端文件，保存时会写回 Kaggle。会话结束前请下载重要结果。

### 上传排除规则

默认跳过 Git 元数据、Python 缓存、虚拟环境、`node_modules` 和下列敏感路径。敏感路径始终按完整路径检查，忽略大小写。单选、多选和文件夹上传均适用。上传工作区外的普通文件会要求确认。

| 类别 | 文件名及匹配规则 |
| --- | --- |
| 环境及账户配置 | `.env`、`.env.*`（包括 `.env.example`）、`.npmrc`、`.pypirc`、`kaggle.json` |
| 凭据目录 | `.kaggle/`、`.aws/`、`.ssh/`、`.kaggle-connector/` |
| 密钥 | `*.pem`、`*.key`、`id_rsa`、`id_ed25519` |

在工作区根目录创建 UTF-8 编码的 `.kaggleignore`，每行写一条 glob 规则。空行和以 `#` 开头的行会被忽略。

```gitignore
# 排除私有数据、训练检查点和临时目录
data/private/
**/*.ckpt
scratch/
```

规则按路径匹配，无法识别文件内容中的密钥。无法读取或超过 256 KiB 的规则文件会被跳过，请在上传前核对所选文件。

## Notebook 和状态监控

安装 VS Code **Jupyter** 扩展（2025.0.0 或更高版本），在 Notebook 中选择 **Select Kernel → Kaggle Connector**。工作目录同步需按项目授权，可在侧栏设置中关闭并选择移除本项目未改动的启动脚本。启用后会执行 Python，可能在远端 IPython 启动目录写入 `00-kaggle-connector-cwd.py`，并修改内核当前目录、`sys.path` 和 `PYTHONPATH`。

**状态监控默认关闭。** 在侧栏设置中选择 **仅手动刷新** 后点击刷新按钮，或选择自动刷新间隔。采集时可能运行 Python 或创建辅助内核。关闭后，侧栏和状态栏停止采集，MCP 仍可主动查询资源信息。

## CLI 和 AI 助手

外部客户端需要 Node.js 20 或 22 及以上版本。MCP 默认关闭。核对项目、权限及目标目录后再启用，使用 **复制 MCP 配置** 接入客户端。可用 `kaggle_upload(dryRun: true)` 预览上传。资源查询、数据预览和搜索可能运行内置 Python 脚本。AI 自定义代码执行需要单独授权，运行的代码可以访问配置目录以外的文件。详见[独立版指南](./STANDALONE.md)。

## 常见问题

- **连接过期** — 重新启动 Kaggle 会话，替换地址并重新选择内核。
- **凭据保存失败** — 检查 Windows DPAPI、解锁 macOS 钥匙串，或在 Linux 安装 `secret-tool` 并解锁 Secret Service。使用 Remote SSH 或 WSL 时请检查扩展宿主环境。
- **网络异常** — 核对代理设置并测试连接。

请遵守 [Kaggle 服务条款](https://www.kaggle.com/terms)、比赛规则及数据许可。向 AI 助手分享数据前请核对第三方服务政策。

[隐私与数据清理](./PRIVACY.md) · [报告安全问题](./SECURITY.md) · [MIT 许可证](./LICENSE) · [第三方声明](./THIRD_PARTY_NOTICES.txt)
