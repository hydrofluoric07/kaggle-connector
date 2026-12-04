import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: true,
  minify: false,
  logLevel: 'info'
};

const extensionContext = await esbuild.context({
  ...shared,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  external: ['vscode']
});

const mcpStdioContext = await esbuild.context({
  ...shared,
  entryPoints: ['src/bin/mcpStdio.ts'],
  outfile: 'dist/mcp-stdio.js'
});

if (watch) {
  await Promise.all([extensionContext.watch(), mcpStdioContext.watch()]);
  console.log('esbuild watching...');
} else {
  await Promise.all([extensionContext.rebuild(), mcpStdioContext.rebuild()]);
  await Promise.all([extensionContext.dispose(), mcpStdioContext.dispose()]);
}
