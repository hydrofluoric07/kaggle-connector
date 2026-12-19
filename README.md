# Kaggle Connector (Unofficial)

English | [简体中文](./README.zh-CN.md)

Edit your local project in VS Code and run code in an active Kaggle Jupyter session. You can upload only changed files, edit remote files, select a notebook kernel, and monitor GPU usage. The extension includes a CLI and an MCP server.

Kaggle Connector is an independent project with no affiliation with Kaggle or Google.

## Preview

<p align="center">
  <img src="./docs/images/overview.png" width="45%" align="top" alt="Connection, runtime metrics and remote files">
  <img src="./docs/images/settings.png" width="45%" align="top" alt="Settings, monitoring options and MCP permissions">
</p>

## Quick start

1. Install **Kaggle Connector** from the VS Code Marketplace and open your local project folder.
2. In your Kaggle notebook, choose **Run → Kaggle Jupyter Server** and copy the **VS Code Compatible URL**.
3. Open the Kaggle Connector sidebar. Paste the URL, set `REMOTE_DIR` to a project folder such as `training`, and click **Connect**. This targets `/kaggle/working/training`.

**Keep the URL private.** It grants access to your session and appears in plain text in the sidebar. Hide it before taking screenshots or sharing your screen. After your first successful connection, choose whether to sync the working directory.

## Upload and edit remote files

Right-click files or folders in Explorer and select **Upload to Kaggle**. By default, uploads preserve workspace-relative paths and skip files that appear unchanged. Check the destination before overwriting a newer remote file. When you open a remote file in **Kaggle Workspace**, saving it writes your changes back to Kaggle. Download important results before the session ends.

### Upload exclusions

By default, uploads skip Git metadata, Python caches, virtual environments, `node_modules`, and the sensitive paths listed below. Sensitive paths are always checked against the full path, ignoring case, for individual files and folders. Uploading other files outside the workspace requires confirmation.

| Group | Names and patterns |
| --- | --- |
| Environment and accounts | `.env`, `.env.*` (including `.env.example`), `.npmrc`, `.pypirc`, `kaggle.json` |
| Credential directories | `.kaggle/`, `.aws/`, `.ssh/`, `.kaggle-connector/` |
| Keys | `*.pem`, `*.key`, `id_rsa`, `id_ed25519` |

Add a UTF-8 `.kaggleignore` at the workspace root for project-specific exclusions. Use one glob per line. Blank lines and lines starting with `#` are ignored.

```gitignore
# Exclude private data, training checkpoints, and temporary directories
data/private/
**/*.ckpt
scratch/
```

Rules match paths and cannot detect secrets in file contents. The extension skips unreadable ignore files and those larger than 256 KiB. Review the selected files before uploading.

## Notebooks and status monitoring

Install the VS Code **Jupyter** extension (2025.0.0 or later) and choose **Select Kernel → Kaggle Connector** in a notebook. Working directory sync requires project consent and runs Python. In sidebar settings you can disable it and optionally remove this project’s unmodified startup script. It may write `00-kaggle-connector-cwd.py` to the remote IPython startup directory and change the kernel’s working directory, `sys.path`, and `PYTHONPATH`.

**Status monitoring is off by default.** In the sidebar settings, choose **Manual only** and click the refresh button, or select an automatic refresh interval. Collecting metrics may run Python or create a helper kernel. Turning monitoring off stops collection for the sidebar and status bar. MCP clients can still request metrics on demand.

## CLI and AI assistants

External clients need Node.js 20 or 22+. MCP access is off by default. Check the project, permissions, and target directory before enabling it. Use **Copy MCP Config** to set up your client. Preview uploads with `kaggle_upload(dryRun: true)`. Metrics, previews, and search may run built-in Python scripts. Running custom code requires separate permission. That code can access files outside the configured directory. See the [standalone guide (in Chinese)](./STANDALONE.md).

## Troubleshooting

- **Connection expired** — Start a new Kaggle session, replace the URL and reselect the kernel.
- **Cannot save credentials** — Check Windows DPAPI, unlock macOS Keychain, or install `secret-tool` and unlock Secret Service on Linux. With Remote SSH or WSL, check the extension host.
- **Network errors** — Check your proxy and use **Test Kaggle Connection**.

Follow [Kaggle’s Terms of Use](https://www.kaggle.com/terms), competition rules, and data licenses. Review the provider’s policies before sharing data with an AI assistant.

[Privacy and removal](./PRIVACY.md) · [Report a security issue](./SECURITY.md) · [MIT license](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.txt)
