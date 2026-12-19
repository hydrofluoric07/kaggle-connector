# Repository Guidelines

## Project Structure

Kaggle Connector has three entry points. The VS Code extension starts in `src/extension.ts`, the CLI in `src/bin/cli.ts`, and the stdio MCP server in `src/bin/mcpStdio.ts`. Keep shared behavior in `src/core/` so standalone commands can run without VS Code.

Edit webview scripts and styles in `media/`. Update English and Simplified Chinese strings together in `src/i18n/` or, for extension manifest text, in `package.nls.json` and `package.nls.zh-cn.json`. The build generates `dist/`. Make changes in the source files.

## Build and Local Development

- Use Node.js 22 or newer for development and packaging. The bundled extension targets the VS Code host. Standalone clients use Node.js 20 or 22+.
- `npm ci` installs dependencies from the lockfile. After dependency changes run `npm run notices` and review the generated license text. Packaging rejects stale notices.
- Use `npm version <version> --no-git-tag-version` for releases. Keep test fixtures independent of release numbers.
- `npm run build` bundles the extension, CLI, and MCP server with esbuild.
- `npm run watch` rebuilds on changes. Press F5 in VS Code to run **Run Extension**, which builds first and opens an Extension Development Host.
- `npm run build:market` builds with keep-alive disabled. Check this variant when changing keep-alive features or their UI.
- `npm run typecheck` checks source and tests without emitting JavaScript.

## Coding Style and Naming

Use strict TypeScript, two-space indentation, single quotes, and semicolons. Use camelCase for module filenames, functions, and variables, PascalCase for types and classes, and UPPER_SNAKE_CASE for constants such as `DEFAULT_EXCLUDES`. TypeScript rejects unused locals and parameters. No separate lint or formatting script is configured.

## Testing

Run `npm test` for the full suite. Tests use `node:test` and `node:assert/strict` through `tsx`. Run one file with `node --import tsx --test test/paths.test.ts`.

Name new files `test/<module>.test.ts` and **add each file to the explicit test list in `package.json`**. Cover changed behavior and relevant failure cases. No numeric coverage threshold is configured.

## Commits and Pull Requests

Recent commits use `feat:` followed by a concise Chinese summary, for example `feat: 扩展并精简 MCP 工具集`. Keep each commit focused on one change.

In pull requests, describe the user-visible effect, identify affected entry points, link related issues, and report typecheck and test results. Include screenshots for webview changes. Redact Kaggle server URLs and tokens from logs and screenshots.
