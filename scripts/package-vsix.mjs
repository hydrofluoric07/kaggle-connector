import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import {
  auditMarketStage,
  legalFiles,
  requireReleaseFiles,
  parseVariant,
  transformKeepAliveMarkdown
} from './variant-utils.mjs';

const argv = process.argv.slice(2);
const variant = parseVariant(argv, 'market');
const keepStage = argv.includes('--keep-stage');
const rootDir = process.cwd();
const stageDir = resolve(rootDir, '.vsix-stage');

const screenshots = ['docs/images/overview.png', 'docs/images/settings.png'];
const docs = ['CHANGELOG.md', 'README.md', 'README.zh-CN.md', 'STANDALONE.md'];
const locales = ['package.nls.json', 'package.nls.zh-cn.json'];
requireReleaseFiles([...legalFiles, ...docs, ...screenshots, ...locales]);

function runBuild() {
  const buildArgs = [resolve(rootDir, 'esbuild.mjs'), '--check-notices'];
  if (variant === 'market') {
    buildArgs.push('--no-keep-alive');
  }
  execFileSync(process.execPath, buildArgs, {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      KC_KEEP_ALIVE: variant === 'market' ? '0' : '1'
    }
  });
}

function copyIntoStage(relPath) {
  const src = resolve(rootDir, relPath);
  const dst = join(stageDir, relPath);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

function buildStageManifest(rawPkg) {
  const manifest = structuredClone(rawPkg);
  delete manifest.scripts;
  delete manifest.devDependencies;
  delete manifest.overrides;
  manifest.files = [
    'dist/**',
    'media/**',
    ...screenshots,
    ...legalFiles,
    ...docs,
    'package.nls.json',
    'package.nls.*.json'
  ];

  if (variant === 'market') {
    const props = manifest.contributes?.configuration?.properties;
    if (props) {
      delete props['kaggleConnector.keepAlive'];
      delete props['kaggleConnector.keepAliveIntervalMinutes'];
    }
  } else {
    manifest.publisher = 'local-dev';
    manifest.name = 'kaggle-connector-personal';
    manifest.displayName = `${rawPkg.displayName || 'Kaggle Connector'} (Personal)`;
  }

  return manifest;
}

function stageNlsFiles() {
  for (const nlsName of locales) {
    const src = resolve(rootDir, nlsName);
    const nls = JSON.parse(readFileSync(src, 'utf8'));
    if (variant === 'market') {
      if (typeof nls['description.market'] === 'string') {
        nls.description = nls['description.market'];
      }
      delete nls['description.market'];
      delete nls['config.keepAlive.description'];
      delete nls['config.keepAliveIntervalMinutes.description'];
    } else {
      delete nls['description.market'];
    }
    writeFileSync(join(stageDir, nlsName), JSON.stringify(nls, null, 2) + '\n', 'utf8');
  }
}

function stageDocs() {
  for (const doc of docs) {
    const src = resolve(rootDir, doc);
    const content = readFileSync(src, 'utf8');
    writeFileSync(join(stageDir, doc), transformKeepAliveMarkdown(content, variant), 'utf8');
  }
}

runBuild();

const rawPkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
const outputName =
  variant === 'market'
    ? `${rawPkg.name}-${rawPkg.version}.vsix`
    : `${rawPkg.name}-${rawPkg.version}-personal.vsix`;
const outputPath = resolve(rootDir, outputName);

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

try {
  const distFiles = [
    'dist/extension.js',
    'dist/mcp-stdio.js',
    'dist/cli.js',
    'dist/webview.js',
    'dist/webview.css'
  ];
  for (const file of distFiles) {
    copyIntoStage(file);
  }

  const mediaFiles = [...screenshots, rawPkg.icon, 'media/icon.svg', 'media/workspace.js', 'media/workspace.css'];
  for (const file of mediaFiles) {
    copyIntoStage(file);
  }

  for (const file of legalFiles) copyIntoStage(file);

  const manifest = buildStageManifest(rawPkg);
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  stageNlsFiles();
  stageDocs();

  if (variant === 'market') {
    auditMarketStage(stageDir);
    console.log('[package-vsix] Market bundle audit passed (0 keep-alive references).');
  }

  const vsceBin = resolve(rootDir, 'node_modules', '@vscode', 'vsce', 'vsce');
  execFileSync(
    process.execPath,
    [vsceBin, 'package', '--no-dependencies', '-o', outputPath],
    {
      cwd: stageDir,
      stdio: 'inherit'
    }
  );
  console.log(`[package-vsix] Packaged (${variant}): ${outputName}`);
} finally {
  if (!keepStage) {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
