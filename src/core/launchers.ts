import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  pathExists,
  readBytesRetry,
  readTextRetry,
  writeBytesAtomic,
  writeJsonAtomic,
  type FsRetryOptions
} from './fsOps';
import { canonical, locked } from './projects';
import { compareSemver } from './version';

export const LAUNCHER_NAMES = ['mcp-stdio.js', 'cli.js'] as const;
export type LauncherName = (typeof LAUNCHER_NAMES)[number];

interface LauncherMeta {
  version: string;
  hashes: Partial<Record<LauncherName, string>>;
  updatedAt: number;
}

export interface InstallLaunchersOptions {
  home: string;
  sourceDir: string;
  version: string;
  legacyDir?: string;
  fsOptions?: FsRetryOptions;
}

export interface InstallLaunchersResult {
  binDir: string;
  mcpScriptPath: string;
  cliScriptPath: string;
  updated: boolean;
  skippedDowngrade: boolean;
}

export function getCoreBinDir(home: string): string {
  return path.join(home, 'bin');
}

export function getCoreLauncherPath(home: string, name: LauncherName): string {
  return path.join(getCoreBinDir(home), name);
}

/**
 * Compatibility forwarding shim kept at VS Code's legacy `globalStorageUri/bin/`
 * path so existing external MCP client configs keep working without re-copying.
 */
export function buildForwardingShim(name: LauncherName): string {
  const shebang = name === 'cli.js' ? '#!/usr/bin/env node\n' : '';
  return [
    `${shebang}'use strict';`,
    "const fs = require('node:fs');",
    "const os = require('node:os');",
    "const path = require('node:path');",
    "const home = path.resolve(process.env.KAGGLE_CONNECTOR_HOME || path.join(os.homedir(), '.kaggle-connector'));",
    `const target = path.join(home, 'bin', ${JSON.stringify(name)});`,
    'if (!fs.existsSync(target)) {',
    `  process.stderr.write('[kaggle-connector] Standalone launcher not found: ' + target + '. Reopen VS Code, install the standalone package, or copy the MCP config again.\\n');`,
    '  process.exit(1);',
    '}',
    'require(target);',
    ''
  ].join('\n');
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readMeta(metaPath: string, fsOptions?: FsRetryOptions): Promise<LauncherMeta | undefined> {
  if (!(await pathExists(metaPath))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readTextRetry(metaPath, fsOptions)) as Partial<LauncherMeta>;
    if (typeof parsed.version !== 'string') {
      return undefined;
    }
    return {
      version: parsed.version,
      hashes: parsed.hashes && typeof parsed.hashes === 'object' ? parsed.hashes : {},
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    };
  } catch {
    return undefined;
  }
}

async function fileMatchesHash(
  targetPath: string,
  expectedHash: string,
  fsOptions?: FsRetryOptions
): Promise<boolean> {
  try {
    const existing = await readBytesRetry(targetPath, fsOptions);
    return sha256(existing) === expectedHash;
  } catch {
    return false;
  }
}

/**
 * Install or update `mcp-stdio.js` and `cli.js` inside `<home>/bin/` under a
 * dedicated lock (never creating `workspaces/` or Core `config.json`).
 *
 * Version policy:
 * - Older extension versions never overwrite a newer installed version.
 * - Newer versions, or the same version with changed content hash, update atomically.
 */
export async function installCoreLaunchers(
  options: InstallLaunchersOptions
): Promise<InstallLaunchersResult> {
  const { home, sourceDir, version, legacyDir, fsOptions } = options;
  const binDir = getCoreBinDir(home);
  const metaPath = path.join(binDir, 'meta.json');

  const sources = new Map<LauncherName, { bytes: Buffer; hash: string }>();
  for (const name of LAUNCHER_NAMES) {
    const bytes = await readBytesRetry(path.join(sourceDir, name), fsOptions);
    sources.set(name, { bytes, hash: sha256(bytes) });
  }

  let updated = false;
  let skippedDowngrade = false;

  await locked(
    path.join(home, 'runtime', 'bin-lock'),
    async () => {
      const meta = await readMeta(metaPath, fsOptions);
      const allTargetsExist = (
        await Promise.all(LAUNCHER_NAMES.map((name) => pathExists(path.join(binDir, name))))
      ).every(Boolean);

      if (meta && allTargetsExist && compareSemver(meta.version, version) > 0) {
        skippedDowngrade = true;
      } else {
        const hashes: Partial<Record<LauncherName, string>> = {};
        let metaNeedsWrite = !meta || meta.version !== version;
        for (const name of LAUNCHER_NAMES) {
          const src = sources.get(name)!;
          hashes[name] = src.hash;
          const targetPath = path.join(binDir, name);
          if (!(await fileMatchesHash(targetPath, src.hash, fsOptions))) {
            await writeBytesAtomic(targetPath, src.bytes, {
              ...fsOptions,
              mode: 0o755,
              dirMode: 0o700
            });
            updated = true;
            metaNeedsWrite = true;
          } else if (meta?.hashes?.[name] !== src.hash) {
            metaNeedsWrite = true;
          }
        }
        if (metaNeedsWrite) {
          await writeJsonAtomic(
            metaPath,
            { version, hashes, updatedAt: Date.now() },
            { ...fsOptions, mode: 0o600, dirMode: 0o700 }
          );
        }
      }

      if (legacyDir && canonical(legacyDir) !== canonical(binDir)) {
        for (const name of LAUNCHER_NAMES) {
          const shim = buildForwardingShim(name);
          const shimHash = sha256(shim);
          const legacyPath = path.join(legacyDir, name);
          if (!(await fileMatchesHash(legacyPath, shimHash, fsOptions))) {
            await writeBytesAtomic(legacyPath, shim, {
              ...fsOptions,
              mode: 0o755,
              dirMode: 0o700
            });
          }
        }
      }
    },
    fsOptions
  );

  return {
    binDir,
    mcpScriptPath: getCoreLauncherPath(home, 'mcp-stdio.js'),
    cliScriptPath: getCoreLauncherPath(home, 'cli.js'),
    updated,
    skippedDowngrade
  };
}
