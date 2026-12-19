import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  auditMarketStage,
  legalFiles,
  requireReleaseFiles,
  parseVariant,
  transformKeepAliveMarkdown
} from './variant-utils.mjs';

const argv = process.argv.slice(2);
const variant = parseVariant(argv, 'market');
const rootDir = process.cwd();

requireReleaseFiles([...legalFiles, 'STANDALONE.md']);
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

const { name, version, license } = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
const dir = resolve(rootDir, '.package');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

for (const file of ['dist/cli.js', 'dist/mcp-stdio.js', ...legalFiles]) {
  copyFileSync(resolve(rootDir, file), resolve(dir, file.split('/').pop()));
}

const standaloneReadme = readFileSync(resolve(rootDir, 'STANDALONE.md'), 'utf8');
writeFileSync(
  resolve(dir, 'README.md'),
  transformKeepAliveMarkdown(standaloneReadme, variant),
  'utf8'
);

writeFileSync(
  resolve(dir, 'package.json'),
  JSON.stringify(
    {
      name,
      version,
      license,
      description: 'Standalone Kaggle Connector CLI and MCP Server',
      engines: { node: '>=20' },
      bin: { 'kaggle-connector': 'cli.js' },
      files: ['cli.js', 'mcp-stdio.js', ...legalFiles, 'README.md']
    },
    null,
    2
  ) + '\n'
);

if (variant === 'market') {
  auditMarketStage(dir);
  console.log('[pack] Market standalone audit passed (0 keep-alive references).');
}

const npmExec = process.env.npm_execpath;
if (npmExec) {
  execFileSync(
    process.execPath,
    [npmExec, 'pack', '--ignore-scripts', '--pack-destination', dir],
    { cwd: dir, stdio: 'inherit' }
  );
} else {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['pack', '--ignore-scripts', '--pack-destination', dir], {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
}

const packedTgz = resolve(dir, `${name}-${version}.tgz`);
const outputName =
  variant === 'personal' ? `${name}-${version}-personal.tgz` : `${name}-${version}.tgz`;
const targetTgz = resolve(rootDir, outputName);
rmSync(targetTgz, { force: true });
renameSync(packedTgz, targetTgz);
console.log(`[pack] Packaged (${variant}): ${outputName}`);
