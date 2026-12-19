import { randomUUID } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface StatStamp {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
}

export function toStatStamp(st: BigIntStats): StatStamp {
  return {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
    ino: st.ino
  };
}

export function sameStatStamp(a: StatStamp | undefined, b: StatStamp): boolean {
  return (
    a !== undefined &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

export const DEFAULT_FS_RETRY_DELAYS_MS = [20, 50, 100, 200, 400] as const;

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface FsRetryOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export function getFsErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function isRetryableFsError(error: unknown): boolean {
  const code = getFsErrorCode(error);
  return code !== undefined && RETRYABLE_FS_CODES.has(code);
}

/**
 * Run an async filesystem operation with bounded backoff retries on transient
 * Windows sharing/locking errors (`EPERM`, `EBUSY`, `EACCES`). Non-retryable
 * errors fail immediately; exhausted retries rethrow the last error.
 */
export async function withFsRetry<T>(
  action: () => Promise<T>,
  options: FsRetryOptions = {}
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_FS_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  let attempt = 0;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= delays.length) {
        throw error;
      }
      const waitMs = delays[attempt];
      attempt += 1;
      await sleep(waitMs);
    }
  }
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextRetry(filePath: string, options?: FsRetryOptions): Promise<string> {
  return withFsRetry(() => fs.readFile(filePath, 'utf8'), options);
}

export async function readBytesRetry(filePath: string, options?: FsRetryOptions): Promise<Buffer> {
  return withFsRetry(() => fs.readFile(filePath), options);
}

export async function readDirRetry(dirPath: string, options?: FsRetryOptions): Promise<string[]> {
  return withFsRetry(() => fs.readdir(dirPath), options);
}

export async function statBigIntRetry(
  filePath: string,
  options?: FsRetryOptions
): Promise<BigIntStats> {
  return withFsRetry(() => fs.stat(filePath, { bigint: true }), options);
}

export async function renameRetry(
  from: string,
  to: string,
  options?: FsRetryOptions
): Promise<void> {
  await withFsRetry(() => fs.rename(from, to), options);
}

export async function removeRetry(targetPath: string, options?: FsRetryOptions): Promise<void> {
  await withFsRetry(() => fs.rm(targetPath, { force: true }), options);
}

export interface AtomicWriteOptions extends FsRetryOptions {
  mode?: number;
  dirMode?: number;
}

/**
 * Atomically replace `filePath` via a sibling exclusive temporary file and
 * retryable rename. Preserves any existing file if writing or renaming fails.
 */
export async function writeBytesAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: options.dirMode ?? 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await withFsRetry(
      () =>
        fs.writeFile(tmp, data, {
          encoding: typeof data === 'string' ? 'utf8' : undefined,
          mode: options.mode ?? 0o600,
          flag: 'wx'
        }),
      options
    );
    await renameRetry(tmp, filePath, options);
  } finally {
    await removeRetry(tmp, options).catch(() => undefined);
  }
}

export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options: AtomicWriteOptions = {}
): Promise<void> {
  await writeBytesAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, options);
}
