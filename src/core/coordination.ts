import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import type { AiRemoteMutationEvent } from '../aiRemoteOps';
import {
  getFsErrorCode,
  pathExists,
  readDirRetry,
  readTextRetry,
  removeRetry,
  renameRetry,
  statBigIntRetry,
  writeJsonAtomic
} from './fsOps';
import { t } from './i18n';
import { live, locked, type Project, type Projects } from './projects';

const mutationEventSchema = z.object({
  invalidate: z.array(z.string()).optional(),
  parents: z.array(z.string()).optional(),
  fullRefresh: z.boolean().optional(),
  changedPaths: z.array(z.string()).optional(),
  deletedPaths: z.array(z.string()).optional(),
  createdPaths: z.array(z.string()).optional(),
  workingDirTouched: z.boolean().optional()
});

export const ORPHAN_CHANGE_MAX_AGE_MS = 10 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;

// Runtime records contain paths and change notifications only. They never route requests.
export class Coordination {
  readonly dir: string;
  readonly quarantineDir: string;
  private readonly owner = process.pid + '-' + randomUUID();
  private readonly editor: string;
  private publishChain: Promise<void> = Promise.resolve();
  private lastPruneAt = 0;

  constructor(
    readonly store: Projects,
    readonly project: Project
  ) {
    this.dir = project.session
      ? path.join(store.home, 'runtime', 'sessions', project.session)
      : path.join(store.home, 'runtime', project.id, project.target);
    this.quarantineDir = path.join(this.dir, 'quarantine');
    this.editor = path.join(this.dir, this.owner + '.editor');
  }

  declare claimPing: () => Promise<boolean>;

  static {
    if (process.env.KC_KEEP_ALIVE !== '0') {
      Coordination.prototype.claimPing = async function (this: Coordination): Promise<boolean> {
        return locked(
          path.join(this.dir, 'ping-lock'),
          async () => {
            const p = await this.store.read(this.project.id);
            if (p.target !== this.project.target || p.paused || !p.settings.keepAlive) return false;
            const file = path.join(this.dir, 'ping.json');
            const now = Date.now();
            if (await pathExists(file)) {
              try {
                const last = Number(await readTextRetry(file, this.store.fsOptions));
                if (
                  Number.isFinite(last) &&
                  now - last < p.settings.keepAliveIntervalMinutes * 60000
                ) {
                  return false;
                }
              } catch (error) {
                if (getFsErrorCode(error) !== 'ENOENT') throw error;
              }
            }
            await writeJsonAtomic(file, now, this.store.fsOptions);
            return true;
          },
          this.store.fsOptions
        );
      };
    }
  }

  private async editors(): Promise<string[]> {
    if (!(await pathExists(this.dir))) return [];
    const names = await readDirRetry(this.dir, this.store.fsOptions);
    return names.filter((name) => name.endsWith('.editor') && live(Number(name.split('-')[0])));
  }

  /** Serialize editor-state writes so newer dirty-path lists never lose to older ones. */
  publish(paths: string[]): Promise<void> {
    const snapshot = [...new Set(paths)];
    const task = this.publishChain
      .catch(() => undefined)
      .then(() => writeJsonAtomic(this.editor, snapshot, this.store.fsOptions));
    this.publishChain = task.catch(() => undefined);
    return task;
  }

  async conflict(remote: string): Promise<string | undefined> {
    let editors: string[];
    try {
      editors = await this.editors();
    } catch (error) {
      if (getFsErrorCode(error) === 'ENOENT') return undefined;
      return t('coord.cannotCheckEditor');
    }
    for (const name of editors) {
      try {
        const raw = await readTextRetry(path.join(this.dir, name), this.store.fsOptions);
        const dirty: unknown = JSON.parse(raw);
        if (!Array.isArray(dirty)) {
          return t('coord.cannotCheckEditor');
        }
        if (dirty.some((p) => typeof p === 'string' && (p === remote || p.startsWith(remote + '/')))) {
          return t('coord.editorDirtyConflict');
        }
      } catch (e) {
        if (getFsErrorCode(e) !== 'ENOENT') {
          return t('coord.cannotCheckEditor');
        }
      }
    }
    return undefined;
  }

  matchesNotificationFile(name: string): boolean {
    return name.startsWith(this.owner + '.editor-') && name.endsWith('.change');
  }

  /**
   * Best-effort cleanup of stale `.editor` files left by dead PIDs and orphan
   * `.change` files whose target `.editor` is gone/dead and older than `maxAgeMs`.
   */
  async pruneStale(
    maxAgeMs = ORPHAN_CHANGE_MAX_AGE_MS,
    knownNames?: string[]
  ): Promise<number> {
    let names: string[];
    if (knownNames) {
      names = knownNames;
    } else {
      try {
        names = await readDirRetry(this.dir, this.store.fsOptions);
      } catch (error) {
        if (getFsErrorCode(error) === 'ENOENT') return 0;
        return 0;
      }
    }

    const ownEditorName = this.owner + '.editor';
    const liveEditors = new Set<string>();
    let removed = 0;

    for (const name of names) {
      if (!name.endsWith('.editor')) continue;
      const pid = Number(name.split('-')[0]);
      if (name === ownEditorName || live(pid)) {
        liveEditors.add(name);
      } else {
        try {
          await removeRetry(path.join(this.dir, name), this.store.fsOptions);
          removed += 1;
        } catch {
          // Best-effort cleanup.
        }
      }
    }

    const now = Date.now();
    for (const name of names) {
      if (!name.endsWith('.change')) continue;
      const idx = name.indexOf('.editor-');
      if (idx === -1) continue;
      const targetEditor = name.slice(0, idx + '.editor'.length);
      if (liveEditors.has(targetEditor)) continue;
      const file = path.join(this.dir, name);
      try {
        if (maxAgeMs > 0) {
          const st = await statBigIntRetry(file, this.store.fsOptions);
          const ageMs = now - Number(st.mtimeNs / 1_000_000n);
          if (ageMs < maxAgeMs) continue;
        }
        await removeRetry(file, this.store.fsOptions);
        removed += 1;
      } catch {
        // Best-effort cleanup.
      }
    }

    return removed;
  }

  private async maybePruneStale(knownNames?: string[]): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    await this.pruneStale(ORPHAN_CHANGE_MAX_AGE_MS, knownNames).catch(() => undefined);
  }

  async notify(event: AiRemoteMutationEvent): Promise<void> {
    const editors = await this.editors();
    for (const editor of editors) {
      await writeJsonAtomic(
        path.join(this.dir, editor + '-' + randomUUID() + '.change'),
        event,
        this.store.fsOptions
      );
    }
    await this.maybePruneStale();
  }

  /**
   * Process incoming `.change` notifications independently:
   * - Malformed JSON or schema mismatches are quarantined without blocking valid items.
   * - Valid notifications whose `onChange` handler throws stay on disk for retry.
   */
  async receive(
    onChange: (event: AiRemoteMutationEvent) => void | Promise<void>,
    options: {
      onCorrupt?: (fileName: string, reason: string) => void;
      onHandlerError?: (fileName: string, error: unknown) => void;
    } = {}
  ): Promise<void> {
    if (!(await pathExists(this.dir))) return;
    const names = (await readDirRetry(this.dir, this.store.fsOptions)).sort();
    for (const name of names) {
      if (!this.matchesNotificationFile(name)) continue;
      const file = path.join(this.dir, name);
      let raw: string;
      try {
        raw = await readTextRetry(file, this.store.fsOptions);
      } catch (error) {
        if (getFsErrorCode(error) === 'ENOENT') continue;
        throw error;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        await this.quarantine(file, name);
        options.onCorrupt?.(name, t('coord.corruptJson'));
        continue;
      }

      const validated = mutationEventSchema.safeParse(parsedJson);
      if (!validated.success) {
        await this.quarantine(file, name);
        options.onCorrupt?.(name, t('coord.corruptSchema'));
        continue;
      }

      try {
        await onChange(validated.data);
      } catch (error) {
        // Keep valid notification for a later retry rather than silently dropping it.
        options.onHandlerError?.(name, error);
        continue;
      }

      await removeRetry(file, this.store.fsOptions).catch(() => undefined);
    }
    await this.maybePruneStale(names);
  }

  private async quarantine(file: string, name: string): Promise<void> {
    try {
      await fsp.mkdir(this.quarantineDir, { recursive: true, mode: 0o700 });
      await renameRetry(file, path.join(this.quarantineDir, name), this.store.fsOptions);
    } catch (error) {
      if (getFsErrorCode(error) === 'ENOENT') return;
      throw error;
    }
  }

  async dispose(): Promise<void> {
    await this.publishChain.catch(() => undefined);
    await removeRetry(this.editor, this.store.fsOptions).catch(() => undefined);
  }
}
