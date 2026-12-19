import * as fs from 'node:fs/promises';
import * as path from 'node:path';
// The raw entry lets esbuild identify transitive dependencies for license notices.
import { minimatch } from 'minimatch/raw';
import { toPosixPath } from './paths';

export const KAGGLE_IGNORE_FILENAME = '.kaggleignore';
const MAX_KAGGLE_IGNORE_BYTES = 256 * 1024;

const LEGACY_EXCLUDES = [
  '**/.git/**',
  '**/.ipynb_checkpoints/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/venv/**',
  '**/node_modules/**',
  '**/*.pyc'
];

const SENSITIVE_EXCLUDES = [
  '**/.env',
  '**/.env.*',
  '**/.kaggle/**',
  '**/kaggle.json',
  '**/.aws/**',
  '**/.ssh/**',
  '**/.npmrc',
  '**/.pypirc',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa',
  '**/id_ed25519',
  '**/.kaggle-connector/**'
];

// Always check the original path, even when the upload destination uses only a basename.
export function isSensitivePath(localPath: string): boolean {
  const parts = toPosixPath(localPath).toLowerCase().split('/').filter(Boolean);
  const leaf = parts.at(-1) ?? '';
  return SENSITIVE_EXCLUDES.some(rule => {
    const name = rule.slice(3);
    if (name.endsWith('/**')) return parts.includes(name.slice(0, -3));
    if (name.startsWith('*')) return leaf.endsWith(name.slice(1));
    if (name.endsWith('*')) return leaf.startsWith(name.slice(0, -1));
    return name === leaf;
  });
}

export const DEFAULT_EXCLUDES = [...LEGACY_EXCLUDES, ...SENSITIVE_EXCLUDES];

// Preserve additions to the legacy defaults and leave replacement lists alone.
export function upgradeLegacyExcludes(patterns: string[]): string[] {
  if (!LEGACY_EXCLUDES.every((p) => patterns.includes(p))) return patterns;
  return [...new Set([...patterns, ...SENSITIVE_EXCLUDES])];
}

// Explicit selections must pass the same parent checks as a recursive walk.
export function isSelectionExcluded(
  relativePath: string,
  patterns: readonly string[],
  directory: boolean
): boolean {
  const parts = toPosixPath(relativePath).split('/');
  for (let i = 1; i < parts.length; i++) {
    if (isExcluded(parts.slice(0, i).join('/'), patterns, true)) return true;
  }
  return isExcluded(relativePath, patterns, directory);
}

/**
 * Normalize an exclude pattern into a minimatch glob:
 * - backslashes become forward slashes;
 * - leading `/` anchors the pattern to the workspace root;
 * - trailing `/` indicates a directory: `ml/artifacts/` -> `ml/artifacts/**`,
 *   `/cache/` -> `cache/**`, unanchored `cache/` -> `**\/cache/**`.
 */
export function normalizeExcludePattern(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed) {
    return undefined;
  }
  const anchored = trimmed.startsWith('/');
  const withoutLeading = trimmed.replace(/^\/+/, '');
  if (!withoutLeading) {
    return undefined;
  }
  if (withoutLeading.endsWith('/')) {
    const dir = withoutLeading.replace(/\/+$/, '');
    if (!dir) {
      return undefined;
    }
    return anchored || dir.includes('/') ? `${dir}/**` : `**/${dir}/**`;
  }
  return withoutLeading;
}

/**
 * Parse a workspace-root `.kaggleignore` file: one glob per line, ignoring
 * blank lines and `#` comments.
 */
export function parseKaggleIgnore(content: string): string[] {
  const patterns: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const normalized = normalizeExcludePattern(line);
    if (normalized) {
      patterns.push(normalized);
    }
  }
  return patterns;
}

export function mergeExcludePatterns(
  ...lists: ReadonlyArray<readonly string[] | undefined>
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of lists) {
    if (!list) {
      continue;
    }
    for (const raw of list) {
      const normalized = normalizeExcludePattern(raw);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    }
  }
  return result;
}

/**
 * Load ignore patterns from `<workspaceRoot>/.kaggleignore` if present.
 * Missing, unreadable, non-file, or oversized (>256 KB) files return `[]`.
 */
export async function loadWorkspaceKaggleIgnore(workspaceRoot: string): Promise<string[]> {
  if (!workspaceRoot) {
    return [];
  }
  const ignorePath = path.join(workspaceRoot, KAGGLE_IGNORE_FILENAME);
  try {
    const stat = await fs.lstat(ignorePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_KAGGLE_IGNORE_BYTES) {
      return [];
    }
    const content = await fs.readFile(ignorePath, 'utf8');
    return parseKaggleIgnore(content);
  } catch {
    return [];
  }
}

/**
 * Match a workspace-relative (or selection-relative) path against glob
 * patterns. Directory patterns like `**\/node_modules/**` also match the
 * directory itself so recursion can stop early.
 */
export function isExcluded(
  relativePath: string,
  patterns: readonly string[],
  isDirectory = false
): boolean {
  const relative = toPosixPath(relativePath).replace(/^\/+/, '');
  if (!relative || patterns.length === 0) {
    return false;
  }

  for (const rawPattern of patterns) {
    const pattern = normalizeExcludePattern(rawPattern);
    if (!pattern) {
      continue;
    }
    if (matches(relative, pattern)) {
      return true;
    }
    if (isDirectory && matches(`${relative}/__kaggle_connector_probe__`, pattern)) {
      return true;
    }
  }
  return false;
}

function matches(value: string, pattern: string): boolean {
  return minimatch(value, pattern, {
    dot: true,
    matchBase: true,
    nocase: process.platform === 'win32'
  });
}
