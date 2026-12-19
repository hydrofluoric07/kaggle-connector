import * as esbuild from 'esbuild';
import { watch as watchFs } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { verifyNotices } from './scripts/notices.mjs';

const regenerateNotices = process.argv.includes('--write-notices');
const checkNotices = regenerateNotices || process.argv.includes('--check-notices');
const watch = process.argv.includes('--watch');
const enableKeepAlive =
  !process.argv.includes('--no-keep-alive') && process.env.KC_KEEP_ALIVE !== '0';

async function writeAtomic(targetPath, contents) {
  await mkdir(dirname(targetPath), { recursive: true });
  const temp = targetPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, contents);
    await rename(temp, targetPath);
  } finally {
    await rm(temp, { force: true });
  }
}

function stripKeepAliveCss(css) {
  return css
    .replace(/\/\*\s*kc:keepalive:start\s*\*\/[\s\S]*?\/\*\s*kc:keepalive:end\s*\*\//g, '')
    .replace(/\n{3,}/g, '\n\n');
}

async function buildWebviewCss() {
  const srcPath = resolve('media/webview.css');
  const outPath = resolve('dist/webview.css');
  const raw = await readFile(srcPath, 'utf8');
  const processed = enableKeepAlive ? raw : stripKeepAliveCss(raw);
  await writeAtomic(outPath, processed);
}

const atomicPlugin = {
  name: 'atomic-output',
  setup(build) {
    build.onEnd(async (result) => {
      if (regenerateNotices || result.errors.length) return;
      for (const file of result.outputFiles) {
        await writeAtomic(file.path, file.contents);
      }
    });
  }
};

const sharedNode = {
  // Atomic replacement tolerates readers that memory-map a previous Windows bundle.
  write: false,
  plugins: [atomicPlugin],
  bundle: true,
  metafile: checkNotices,
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  define: {
    'process.env.KC_KEEP_ALIVE': JSON.stringify(enableKeepAlive ? '1' : '0')
  },
  treeShaking: true,
  minifySyntax: true,
  sourcemap: watch || enableKeepAlive,
  minify: false,
  logLevel: 'info'
};

const extensionContext = await esbuild.context({
  ...sharedNode,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  external: ['vscode']
});

const mcpStdioContext = await esbuild.context({
  ...sharedNode,
  entryPoints: ['src/bin/mcpStdio.ts'],
  outfile: 'dist/mcp-stdio.js'
});

const cliContext = await esbuild.context({
  ...sharedNode,
  entryPoints: ['src/bin/cli.ts'],
  outfile: 'dist/cli.js',
  banner: { js: '#!/usr/bin/env node' }
});

const webviewJsContext = await esbuild.context({
  write: false,
  plugins: [atomicPlugin],
  bundle: true,
  metafile: checkNotices,
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  entryPoints: ['media/webview.js'],
  outfile: 'dist/webview.js',
  define: {
    __KC_KEEP_ALIVE__: enableKeepAlive ? 'true' : 'false'
  },
  treeShaking: true,
  minifySyntax: true,
  sourcemap: false,
  minify: false,
  logLevel: 'info'
});

async function cleanStaleSourceMaps() {
  if (watch || enableKeepAlive) return;
  for (const mapFile of ['dist/extension.js.map', 'dist/mcp-stdio.js.map', 'dist/cli.js.map']) {
    await rm(resolve(mapFile), { force: true });
  }
}

const builds = [extensionContext, mcpStdioContext, cliContext, webviewJsContext];
if (watch) {
  await buildWebviewCss();
  let cssTimer;
  watchFs(resolve('media/webview.css'), () => {
    clearTimeout(cssTimer);
    cssTimer = setTimeout(() => {
      void buildWebviewCss().catch((error) => {
        console.error('[esbuild] failed to rebuild dist/webview.css:', error);
      });
    }, 50);
  });
  await Promise.all(builds.map((b) => b.watch()));
  console.log(`esbuild watching (keepAlive=${enableKeepAlive})...`);
} else {
  try {
    const results = await Promise.all(builds.map((b) => b.rebuild()));
    if (checkNotices) verifyNotices(results, regenerateNotices);
    if (!regenerateNotices) await Promise.all([buildWebviewCss(), cleanStaleSourceMaps()]);
  } finally {
    await Promise.all(builds.map((b) => b.dispose()));
  }
}
