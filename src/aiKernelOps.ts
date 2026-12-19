import { randomBytes } from 'node:crypto';
import type { KernelSummary } from './client';
import {
  buildInspectDataScript,
  buildJobLogsScript,
  buildListInputScript,
  buildRunShellScript,
  buildSearchFilesScript,
  buildStartJobScript,
  buildStopJobScript,
  buildTailFileScript,
  encodePythonJsonPayload,
  parseMarkedJsonOutput
} from './core/aiKernelScripts';
import {
  applyCellExecutionResult,
  clampMaxImages,
  extractImagesFromRichOutputs,
  joinJupyterText,
  parseNotebookJson,
  serializeNotebookJson,
  stripAnsiCodes,
  type ExtractedNotebookImage,
  type OmittedNotebookImage
} from './core/aiNotebook';
import {
  AiToolError,
  clampAiMaxReadBytes,
  clampExecutionTimeoutSeconds,
  resolveKaggleInputPath,
  resolveScopedRemotePath,
  validateJobId,
  type AiPermissionMode
} from './core/aiPolicy';
import { KaggleError, isConnectionError, isSessionError, shortError } from './core/errors';
import {
  selectPrimaryNotebookSession,
  type JupyterSessionSummary
} from './core/jupyterSessions';
import {
  createRichToolResult,
  type AiToolImageAttachment
} from './core/mcpProtocol';
import { normalizeRemotePath } from './core/url';
import type { KernelExecuteResult } from './ws';

const KAGGLE_WORKING_ROOT = '/kaggle/working';
const DEFAULT_EXEC_KERNEL_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_UTILITY_KERNEL_IDLE_MS = 2 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_CHARS = 32_000;
const DEFAULT_SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface AiKernelClient {
  listKernels(signal?: AbortSignal): Promise<KernelSummary[]>;
  listSessions(deadlineMs?: number, signal?: AbortSignal): Promise<JupyterSessionSummary[]>;
  createPythonKernel(signal?: AbortSignal): Promise<string>;
  deleteKernel(kernelId: string): Promise<void>;
  interruptKernel(kernelId: string, signal?: AbortSignal): Promise<void>;
  restartKernel(kernelId: string, signal?: AbortSignal): Promise<void>;
  executeInKernel(
    kernelId: string,
    code: string,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      waitForReady?: boolean;
      silent?: boolean;
      storeHistory?: boolean;
      captureRichOutputs?: boolean;
    }
  ): Promise<KernelExecuteResult>;
  readFile(remotePath: string, signal?: AbortSignal): Promise<Buffer>;
  putFile(remotePath: string, bytes: Buffer, signal?: AbortSignal): Promise<void>;
  getContents(remotePath: string, signal?: AbortSignal): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface AiKernelOpsSettings {
  remoteDir: string;
  permissionMode: AiPermissionMode;
  allowOutsideRemoteDir: boolean;
  allowCodeExecution: boolean;
  maxReadBytes: number;
}

export interface AiKernelOpsDeps {
  loadServerUrl: () => Promise<string>;
  createClient: (serverUrl: string) => AiKernelClient;
  isManuallyDisconnected?: () => boolean;
  checkRemoteEditorConflict?: (
    remotePath: string
  ) => string | undefined | Promise<string | undefined>;
  onMutated?: (event: {
    invalidate?: readonly string[];
    parents?: readonly string[];
    changedPaths?: readonly string[];
  }) => void;
  onConnectionError?: (error: unknown) => void;
  log: (message: string) => void;
  executionKernelIdleMs?: number;
  utilityKernelIdleMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type KernelTarget = 'ai' | 'primary' | 'kernel';

interface ScriptResponseBase {
  ok: boolean;
  code?: string;
  message?: string;
}

/**
 * Pure Node.js kernel & execution coordinator for AI / MCP tools.
 *
 * Maintains two independent managed kernels:
 * - `executionKernelId`: persistent Python session for `kaggle_run_code` and
 *   `kaggle_notebook_run_cell` (preserves user variables across calls, auto-cd
 *   into REMOTE_DIR, does not block the user's primary Kaggle notebook).
 * - `utilityKernelId`: lightweight helper kernel for fixed extension-authored
 *   read-only scripts (`/kaggle/input`, search, tail, shell, background jobs),
 *   so utility queries stay fast even when the execution kernel is busy.
 */
export class AiKernelOps {
  private lastServerUrl = '';
  private executionKernelId?: string;
  private utilityKernelId?: string;
  private execIdleTimer?: ReturnType<typeof setTimeout>;
  private utilityIdleTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly deps: AiKernelOpsDeps) {}

  getActiveAiKernelId(): string | undefined {
    return this.executionKernelId;
  }

  /**
   * Shut down managed kernels when disconnecting, changing URLs, or disabling AI.
   */
  async resetForSessionChange(): Promise<void> {
    this.clearTimers();
    const execId = this.executionKernelId;
    const utilId = this.utilityKernelId;
    const prevUrl = this.lastServerUrl;
    this.executionKernelId = undefined;
    this.utilityKernelId = undefined;
    this.lastServerUrl = '';

    if (!prevUrl || (!execId && !utilId)) {
      return;
    }

    const client = this.deps.createClient(prevUrl);
    try {
      await Promise.all([
        execId ? client.deleteKernel(execId).catch(() => undefined) : Promise.resolve(),
        utilId ? client.deleteKernel(utilId).catch(() => undefined) : Promise.resolve()
      ]);
    } finally {
      await client.dispose().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.resetForSessionChange();
  }

  async listInput(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const inputPath = optionalString(args.path, 'path');
    const recursive = optionalBoolean(args.recursive, 'recursive') ?? false;
    const maxDepth = clampInt(optionalNumber(args.maxDepth, 'maxDepth'), 2, 1, 5);
    const maxEntries = clampInt(optionalNumber(args.maxEntries, 'maxEntries'), 200, 1, 1000);
    const scoped = resolveKaggleInputPath(inputPath);

    return this.withClient(async (client) => {
      const script = buildListInputScript({
        targetAbsPath: scoped.absolutePath,
        recursive,
        maxDepth,
        maxEntries
      });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        30_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(`[MCP] list_input path="${scoped.relativePath || '/'}"`);
      return res;
    });
  }

  async inspectData(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const rawPath = requiredString(args.path, 'path');
    const rootRaw = optionalString(args.root, 'root') ?? 'kaggleInput';
    if (rootRaw !== 'kaggleInput' && rootRaw !== 'remoteDir' && rootRaw !== 'jupyterRoot') {
      throw new AiToolError('INVALID_ARGS', `Invalid root parameter "${rootRaw}".`);
    }
    const sampleRows = clampInt(optionalNumber(args.sampleRows, 'sampleRows'), 5, 1, 20);
    const delimiter = optionalString(args.delimiter, 'delimiter');
    const returnImage = optionalBoolean(args.returnImage, 'returnImage') ?? false;

    let allowedRootAbsPath: string;
    let targetAbsPath: string;
    if (rootRaw === 'kaggleInput') {
      const scoped = resolveKaggleInputPath(rawPath);
      allowedRootAbsPath = '/kaggle/input';
      targetAbsPath = scoped.absolutePath;
    } else {
      const resolvedRel = resolveScopedRemotePath(rawPath, {
        remoteDir: settings.remoteDir,
        allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
        allowEmptyAsRemoteDir: false,
        pathRoot: rootRaw
      });
      const scopeRootRel = settings.allowOutsideRemoteDir ? '' : normalizeRemotePath(settings.remoteDir);
      allowedRootAbsPath = toWorkingAbsPath(scopeRootRel);
      targetAbsPath = toWorkingAbsPath(resolvedRel);
    }

    return this.withClient(async (client) => {
      const script = buildInspectDataScript({
        allowedRootAbsPath,
        targetAbsPath,
        sampleRows,
        delimiter,
        returnImage
      });
      const res = await this.runUtilityJson<
        ScriptResponseBase &
          Record<string, unknown> & {
            previewImage?: { mimeType?: string; data?: string };
          }
      >(client, script, 45_000, signal);
      this.assertScriptOk(res);
      this.deps.log(`[MCP] inspect_data root=${rootRaw} target="${targetAbsPath}"`);

      if (res.previewImage && typeof res.previewImage.data === 'string') {
        const mime =
          res.previewImage.mimeType === 'image/png' ||
          res.previewImage.mimeType === 'image/webp'
            ? res.previewImage.mimeType
            : 'image/jpeg';
        const image: AiToolImageAttachment = {
          mimeType: mime,
          data: res.previewImage.data
        };
        const rest = { ...res };
        delete rest.previewImage;
        rest.previewImageReturned = true;
        return createRichToolResult(rest, [image]);
      }

      return res;
    });
  }

  async searchFiles(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = optionalString(args.path, 'path');
    const namePattern = optionalString(args.namePattern, 'namePattern');
    const query = optionalString(args.query, 'query');
    const isRegex = optionalBoolean(args.isRegex, 'isRegex') ?? false;
    const caseSensitive = optionalBoolean(args.caseSensitive, 'caseSensitive') ?? false;
    const includeGlobs = optionalStringArray(args.includeGlobs, 'includeGlobs');
    const excludeGlobs = optionalStringArray(args.excludeGlobs, 'excludeGlobs');
    const maxResults = clampInt(optionalNumber(args.maxResults, 'maxResults'), 50, 1, 200);
    const contextLines = clampInt(optionalNumber(args.contextLines, 'contextLines'), 0, 0, 3);

    const resolvedRel = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });
    const scopeRootRel = settings.allowOutsideRemoteDir
      ? ''
      : normalizeRemotePath(settings.remoteDir);

    return this.withClient(async (client) => {
      const script = buildSearchFilesScript({
        allowedRootAbsPath: toWorkingAbsPath(scopeRootRel),
        searchRootAbsPath: toWorkingAbsPath(resolvedRel),
        workingRootAbsPath: KAGGLE_WORKING_ROOT,
        namePattern,
        query,
        isRegex,
        caseSensitive,
        includeGlobs,
        excludeGlobs,
        maxResults,
        contextLines,
        maxFileBytes: DEFAULT_SEARCH_MAX_FILE_BYTES
      });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        45_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(
        `[MCP] search_files path="${resolvedRel || '/'}" matches=${String(res.matchCount ?? 0)}`
      );
      return {
        ...res,
        searchPath: resolvedRel
      };
    });
  }

  async tailFile(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const rawPath = requiredString(args.path, 'path');
    const lines = clampInt(optionalNumber(args.lines, 'lines'), 100, 1, 500);
    const maxCap = clampAiMaxReadBytes(settings.maxReadBytes);
    const requestedMaxBytes = optionalNumber(args.maxBytes, 'maxBytes');
    const maxBytes =
      requestedMaxBytes !== undefined
        ? Math.min(maxCap, Math.max(1024, Math.floor(requestedMaxBytes)))
        : maxCap;

    const resolvedRel = resolveScopedRemotePath(rawPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });
    const scopeRootRel = settings.allowOutsideRemoteDir
      ? ''
      : normalizeRemotePath(settings.remoteDir);

    return this.withClient(async (client) => {
      const script = buildTailFileScript({
        allowedRootAbsPath: toWorkingAbsPath(scopeRootRel),
        targetAbsPath: toWorkingAbsPath(resolvedRel),
        lines,
        maxBytes
      });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        30_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(`[MCP] tail_file path="${resolvedRel}" lines=${String(res.returnedLines ?? 0)}`);
      return {
        path: resolvedRel,
        ...res
      };
    });
  }

  async runCode(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const code = requiredString(args.code, 'code');
    const target = optionalKernelTarget(args.target, args.kernelId);
    const explicitKernelId = optionalString(args.kernelId, 'kernelId');
    const timeoutSeconds = clampExecutionTimeoutSeconds(
      optionalNumber(args.timeoutSeconds, 'timeoutSeconds')
    );
    const returnImages = optionalBoolean(args.returnImages, 'returnImages') ?? true;
    const maxImages = clampMaxImages(optionalNumber(args.maxImages, 'maxImages'));
    const maxOutputChars = clampInt(
      optionalNumber(args.maxOutputChars, 'maxOutputChars'),
      DEFAULT_MAX_OUTPUT_CHARS,
      1000,
      200_000
    );

    return this.withClient(async (client) => {
      const resolved = await this.resolveTargetKernel(
        client,
        target,
        explicitKernelId,
        settings.remoteDir,
        signal
      );
      const startedAt = Date.now();
      const execResult = await client.executeInKernel(resolved.kernelId, code, {
        timeoutMs: timeoutSeconds * 1000,
        signal,
        waitForReady: resolved.created,
        silent: false,
        storeHistory: true,
        captureRichOutputs: true
      });
      const durationMs = Date.now() - startedAt;

      if (resolved.target === 'ai') {
        this.touchExecutionKernelIdleTimer();
      }

      const formatted = formatRichExecutionPayload(execResult, {
        maxOutputChars,
        returnImages,
        maxImages
      });
      this.deps.log(
        `[MCP] run_code target=${resolved.target} kernel=${resolved.kernelId} ok=${formatted.ok} durationMs=${durationMs}`
      );

      const payload: Record<string, unknown> = {
        ok: formatted.ok,
        kernelId: resolved.kernelId,
        kernelTarget: resolved.target,
        kernelCreated: resolved.created,
        executionCount: execResult.executionCount ?? null,
        stdout: formatted.stdout,
        stderr: formatted.stderr,
        resultText: formatted.resultText,
        error: formatted.error,
        outputTruncated: formatted.truncated,
        imageCount: formatted.totalImageCount,
        returnedImageCount: formatted.images.length,
        omittedImages: formatted.omittedImages.length > 0 ? formatted.omittedImages : undefined,
        durationMs
      };

      return formatted.images.length > 0
        ? createRichToolResult(
            payload,
            formatted.images.map((img) => ({ data: img.data, mimeType: img.mimeType }))
          )
        : payload;
    });
  }

  async runShell(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const command = requiredString(args.command, 'command');
    const pathRoot = optionalPathRoot(args.pathRoot);
    const cwdInput = optionalString(args.cwd, 'cwd');
    const timeoutSeconds = clampExecutionTimeoutSeconds(
      optionalNumber(args.timeoutSeconds, 'timeoutSeconds')
    );
    const maxOutputChars = clampInt(
      optionalNumber(args.maxOutputChars, 'maxOutputChars'),
      DEFAULT_MAX_OUTPUT_CHARS,
      1000,
      200_000
    );
    const env = optionalStringRecord(args.env, 'env');

    const resolvedCwdRel = resolveScopedRemotePath(cwdInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });

    return this.withClient(async (client) => {
      const script = buildRunShellScript({
        command,
        cwdAbsPath: toWorkingAbsPath(resolvedCwdRel),
        timeoutSeconds,
        maxOutputChars,
        env
      });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        (timeoutSeconds + 10) * 1000,
        signal
      );
      // Non-zero exit codes and command timeouts legitimately return `ok: false`
      // with full exitCode/stdout/stderr; only throw on wrapper-level script errors.
      if (!res || typeof res !== 'object' || typeof res.code === 'string') {
        this.assertScriptOk(res);
      }
      this.deps.log(
        `[MCP] run_shell cwd="${resolvedCwdRel || '/'}" exitCode=${String(res.exitCode ?? '')} timedOut=${String(res.timedOut ?? false)}`
      );
      return res;
    });
  }

  async startJob(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const command = requiredString(args.command, 'command');
    const name = optionalString(args.name, 'name') ?? command.slice(0, 60);
    const pathRoot = optionalPathRoot(args.pathRoot);
    const cwdInput = optionalString(args.cwd, 'cwd');
    const logPathInput = optionalString(args.logPath, 'logPath');
    const env = optionalStringRecord(args.env, 'env');

    const resolvedCwdRel = resolveScopedRemotePath(cwdInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });

    let logFileAbsPath: string | undefined;
    if (logPathInput) {
      const resolvedLogRel = resolveScopedRemotePath(logPathInput, {
        remoteDir: settings.remoteDir,
        allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
        allowEmptyAsRemoteDir: false,
        pathRoot
      });
      logFileAbsPath = toWorkingAbsPath(resolvedLogRel);
    }

    const jobId = `job_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

    return this.withClient(async (client) => {
      const script = buildStartJobScript({
        jobId,
        name,
        command,
        cwdAbsPath: toWorkingAbsPath(resolvedCwdRel),
        logFileAbsPath,
        env
      });
      const res = await this.runUtilityJson<ScriptResponseBase & { job?: Record<string, unknown> }>(
        client,
        script,
        30_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(`[MCP] start_job id=${jobId} cwd="${resolvedCwdRel || '/'}"`);
      return res;
    });
  }

  async jobLogs(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const rawJobId = optionalString(args.jobId, 'jobId');
    const jobId = rawJobId ? validateJobId(rawJobId) : undefined;
    const tailLines = clampInt(optionalNumber(args.tailLines, 'tailLines'), 100, 1, 500);
    const maxCap = clampAiMaxReadBytes(settings.maxReadBytes);
    const requestedMaxBytes = optionalNumber(args.maxBytes, 'maxBytes');
    const maxBytes =
      requestedMaxBytes !== undefined
        ? Math.min(maxCap, Math.max(1024, Math.floor(requestedMaxBytes)))
        : maxCap;

    return this.withClient(async (client) => {
      const script = buildJobLogsScript({
        jobId,
        tailLines,
        maxBytes
      });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        30_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(`[MCP] job_logs jobId=${jobId ?? '<list>'}`);
      return res;
    });
  }

  async waitJob(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const jobId = validateJobId(requiredString(args.jobId, 'jobId'));
    const timeoutSeconds = clampExecutionTimeoutSeconds(
      optionalNumber(args.timeoutSeconds, 'timeoutSeconds')
    );
    const pollIntervalMs =
      clampInt(optionalNumber(args.pollIntervalSeconds, 'pollIntervalSeconds'), 3, 1, 30) * 1000;
    const tailLines = clampInt(optionalNumber(args.tailLines, 'tailLines'), 100, 1, 500);
    const maxCap = clampAiMaxReadBytes(settings.maxReadBytes);
    const requestedMaxBytes = optionalNumber(args.maxBytes, 'maxBytes');
    const maxBytes =
      requestedMaxBytes !== undefined
        ? Math.min(maxCap, Math.max(1024, Math.floor(requestedMaxBytes)))
        : maxCap;
    const sleep = this.deps.sleep ?? sleepAbortable;

    return this.withClient(async (client) => {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutSeconds * 1000;
      let polls = 0;

      const fetchSnapshot = async (includeLogs: boolean) => {
        if (signal?.aborted) {
          throw new KaggleError('cancelled', 'Waiting for background job was cancelled.');
        }
        const script = buildJobLogsScript({
          jobId,
          tailLines,
          maxBytes,
          includeLogs
        });
        const res = await this.runUtilityJson<
          ScriptResponseBase & { job?: Record<string, unknown> } & Record<string, unknown>
        >(client, script, 30_000, signal);
        this.assertScriptOk(res);
        return res;
      };

      while (true) {
        const statusRes = await fetchSnapshot(false);
        polls += 1;
        const job = statusRes.job;
        const stillRunning = isJobRunning(job);

        if (!stillRunning) {
          // If the process just exited before runner.py finished atomic meta.json update,
          // pause briefly so the final snapshot captures exitCode and endedAt.
          if (job?.exitCode === undefined && job?.status === 'exited') {
            await sleep(150, signal);
          }
          const finalRes = await fetchSnapshot(true);
          const finalRunning = isJobRunning(finalRes.job);
          const waitedMs = Date.now() - startedAt;
          this.deps.log(
            `[MCP] job_wait jobId=${jobId} completed=${!finalRunning} polls=${polls} waitedMs=${waitedMs}`
          );
          return {
            ...finalRes,
            completed: !finalRunning,
            timedOut: finalRunning,
            waitedMs,
            polls
          };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          const finalRes = await fetchSnapshot(true);
          const finalRunning = isJobRunning(finalRes.job);
          const waitedMs = Date.now() - startedAt;
          this.deps.log(
            `[MCP] job_wait jobId=${jobId} timedOut=${finalRunning} polls=${polls} waitedMs=${waitedMs}`
          );
          return {
            ...finalRes,
            completed: !finalRunning,
            timedOut: finalRunning,
            waitedMs,
            polls
          };
        }

        await sleep(Math.min(pollIntervalMs, remainingMs), signal);
      }
    });
  }

  async stopJob(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const jobId = validateJobId(requiredString(args.jobId, 'jobId'));
    const force = optionalBoolean(args.force, 'force') ?? false;

    return this.withClient(async (client) => {
      const script = buildStopJobScript({ jobId, force });
      const res = await this.runUtilityJson<ScriptResponseBase & Record<string, unknown>>(
        client,
        script,
        30_000,
        signal
      );
      this.assertScriptOk(res);
      this.deps.log(`[MCP] stop_job jobId=${jobId} force=${force}`);
      return res;
    });
  }

  async listKernels(signal?: AbortSignal): Promise<unknown> {
    return this.withClient(async (client) => {
      const [kernels, sessions] = await Promise.all([
        client.listKernels(signal),
        client.listSessions(10_000, signal).catch(() => [] as JupyterSessionSummary[])
      ]);
      const primary = selectPrimaryNotebookSession(sessions);
      const sessionByKernelId = new Map<string, JupyterSessionSummary>();
      for (const s of sessions) {
        sessionByKernelId.set(s.kernelId, s);
      }

      const items = kernels.map((kernel) => {
        const session = sessionByKernelId.get(kernel.id);
        let role: 'primary' | 'ai-session' | 'ai-utility' | 'other' = 'other';
        if (primary && kernel.id === primary.kernelId) {
          role = 'primary';
        } else if (kernel.id === this.executionKernelId) {
          role = 'ai-session';
        } else if (kernel.id === this.utilityKernelId) {
          role = 'ai-utility';
        }
        return {
          id: kernel.id,
          name: kernel.name,
          executionState: kernel.executionState,
          role,
          sessionPath: session?.path,
          sessionName: session?.name,
          lastActivity: session?.lastActivity
        };
      });

      this.deps.log(`[MCP] list_kernels count=${items.length}`);
      return {
        total: items.length,
        activeAiKernelId: this.executionKernelId,
        primaryKernelId: primary?.kernelId,
        kernels: items
      };
    });
  }

  async controlKernel(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const action = requiredString(args.action, 'action');
    if (action !== 'interrupt' && action !== 'restart' && action !== 'shutdown') {
      throw new AiToolError('INVALID_ARGS', `Unsupported kernel action "${action}".`);
    }
    const target = optionalKernelTarget(args.target, args.kernelId);
    const explicitKernelId = optionalString(args.kernelId, 'kernelId');

    return this.withClient(async (client) => {
      let kernelId: string;
      let resolvedTarget: KernelTarget = target;

      if (explicitKernelId) {
        kernelId = explicitKernelId;
        resolvedTarget = 'kernel';
      } else if (target === 'primary') {
        if (action === 'shutdown') {
          throw new AiToolError(
            'FORBIDDEN',
            'Shutting down the primary Kaggle notebook kernel requires an explicit kernelId.',
            { hint: 'Call kaggle_kernel(action="list") first to confirm the primary kernel ID, then pass kernelId explicitly.' }
          );
        }
        const sessions = await client.listSessions(10_000, signal);
        const primary = selectPrimaryNotebookSession(sessions);
        if (!primary) {
          throw new AiToolError('NOT_FOUND', 'No running primary Kaggle notebook kernel found.');
        }
        kernelId = primary.kernelId;
      } else {
        if (!this.executionKernelId) {
          if (action === 'shutdown') {
            return {
              ok: true,
              action,
              target: 'ai',
              message: 'No persistent AI session kernel is currently running.'
            };
          }
          throw new AiToolError('NOT_FOUND', 'No persistent AI session kernel has been started yet.', {
            hint: 'Run kaggle_run_code first, or list other available kernels with kaggle_kernel(action="list").'
          });
        }
        kernelId = this.executionKernelId;
      }

      if (action === 'interrupt') {
        await client.interruptKernel(kernelId, signal);
      } else if (action === 'restart') {
        await client.restartKernel(kernelId, signal);
        if (settings.remoteDir) {
          await this.syncKernelCwdBestEffort(client, kernelId, settings.remoteDir, signal);
        }
      } else {
        await client.deleteKernel(kernelId);
        if (kernelId === this.executionKernelId) {
          this.executionKernelId = undefined;
          if (this.execIdleTimer) {
            clearTimeout(this.execIdleTimer);
            this.execIdleTimer = undefined;
          }
        }
        if (kernelId === this.utilityKernelId) {
          this.utilityKernelId = undefined;
          if (this.utilityIdleTimer) {
            clearTimeout(this.utilityIdleTimer);
            this.utilityIdleTimer = undefined;
          }
        }
      }

      this.deps.log(`[MCP] control_kernel action=${action} target=${resolvedTarget} kernel=${kernelId}`);
      return {
        ok: true,
        action,
        target: resolvedTarget,
        kernelId
      };
    });
  }

  async runNotebookCells(
    args: Record<string, unknown>,
    settings: AiKernelOpsSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const rawPath = requiredString(args.path, 'path');
    const resolvedPath = resolveScopedRemotePath(rawPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });
    const saveOutputs = optionalBoolean(args.saveOutputs, 'saveOutputs') ?? true;
    const returnImages = optionalBoolean(args.returnImages, 'returnImages') ?? true;
    const maxImages = clampMaxImages(optionalNumber(args.maxImages, 'maxImages'));
    const stopOnError = optionalBoolean(args.stopOnError, 'stopOnError') ?? true;
    const timeoutSeconds = clampExecutionTimeoutSeconds(
      optionalNumber(args.timeoutSeconds, 'timeoutSeconds')
    );
    const target = optionalKernelTarget(args.target, args.kernelId);
    const explicitKernelId = optionalString(args.kernelId, 'kernelId');

    if (saveOutputs && settings.permissionMode === 'readOnly') {
      throw new AiToolError(
        'PERMISSION_DENIED',
        'Current MCP permission mode is "readOnly"; cannot write cell outputs back to .ipynb.',
        {
          hint: 'Pass saveOutputs: false to execute without saving, or set permissions to readWrite via kaggle-connector config or the sidebar.'
        }
      );
    }

    if (saveOutputs) {
      const conflict = await this.deps.checkRemoteEditorConflict?.(resolvedPath);
      if (conflict) {
        throw new AiToolError('CONFLICT', conflict, {
          hint: 'Save the open remote editor in VS Code first, or pass saveOutputs: false.',
          details: { path: resolvedPath }
        });
      }
    }

    const cellIndexArg = optionalNumber(args.cellIndex, 'cellIndex');
    const cellIndicesArg = optionalNumberArray(args.cellIndices, 'cellIndices');
    const cellIdArg = optionalString(args.cellId, 'cellId');

    return this.withClient(async (client) => {
      const bytes = await client.readFile(resolvedPath, signal);
      let doc = parseNotebookJson(bytes.toString('utf8'));

      const indices: number[] = [];
      if (cellIdArg) {
        const found = doc.cells.findIndex((c) => c.id === cellIdArg);
        if (found < 0) {
          throw new AiToolError('NOT_FOUND', `cellId="${cellIdArg}" not found in notebook.`);
        }
        indices.push(found);
      } else if (cellIndicesArg && cellIndicesArg.length > 0) {
        for (const idx of cellIndicesArg) {
          const n = Math.floor(idx);
          if (n < 0 || n >= doc.cells.length) {
            throw new AiToolError(
              'INVALID_ARGS',
              `Index ${n} in cellIndices is out of range (total ${doc.cells.length} cells).`
            );
          }
          indices.push(n);
        }
      } else if (cellIndexArg !== undefined) {
        const n = Math.floor(cellIndexArg);
        if (n < 0 || n >= doc.cells.length) {
          throw new AiToolError(
            'INVALID_ARGS',
            `cellIndex (${n}) is out of range (total ${doc.cells.length} cells).`
          );
        }
        indices.push(n);
      } else {
        throw new AiToolError(
          'INVALID_ARGS',
          'Provide one of cellIndex, cellIndices, or cellId to specify cells to run.'
        );
      }

      const resolvedKernel = await this.resolveTargetKernel(
        client,
        target,
        explicitKernelId,
        settings.remoteDir,
        signal
      );

      const cellResults: Array<Record<string, unknown>> = [];
      const collectedImages: ExtractedNotebookImage[] = [];
      const omittedImages: OmittedNotebookImage[] = [];
      let totalImageBytes = 0;
      let anyError = false;
      let ranCount = 0;

      for (const idx of indices) {
        const cell = doc.cells[idx];
        if (cell.cell_type !== 'code') {
          cellResults.push({
            index: idx,
            id: cell.id,
            cellType: cell.cell_type,
            skipped: true,
            reason: 'Skipped non-code cell'
          });
          continue;
        }

        const source = joinJupyterText(cell.source);
        const t0 = Date.now();
        const execResult = await client.executeInKernel(resolvedKernel.kernelId, source, {
          timeoutMs: timeoutSeconds * 1000,
          signal,
          waitForReady: resolvedKernel.created && ranCount === 0,
          silent: false,
          storeHistory: true,
          captureRichOutputs: true
        });
        const durationMs = Date.now() - t0;
        ranCount += 1;

        if (saveOutputs) {
          doc = applyCellExecutionResult(doc, idx, execResult);
        }

        const formatted = formatRichExecutionPayload(execResult, {
          maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
          returnImages,
          maxImages,
          cellIndex: idx,
          existingImageCount: collectedImages.length,
          existingImageBytes: totalImageBytes
        });
        collectedImages.push(...formatted.images);
        omittedImages.push(...formatted.omittedImages);
        totalImageBytes = formatted.totalImageBytes;

        cellResults.push({
          index: idx,
          id: cell.id,
          ok: formatted.ok,
          executionCount: execResult.executionCount ?? null,
          stdout: formatted.stdout,
          stderr: formatted.stderr,
          resultText: formatted.resultText,
          error: formatted.error,
          imageCount: formatted.totalImageCount,
          durationMs
        });

        if (!formatted.ok) {
          anyError = true;
          if (stopOnError) {
            break;
          }
        }
      }

      if (resolvedKernel.target === 'ai') {
        this.touchExecutionKernelIdleTimer();
      }

      let saved = false;
      if (saveOutputs && ranCount > 0) {
        const serialized = serializeNotebookJson(doc);
        await client.putFile(resolvedPath, Buffer.from(serialized, 'utf8'), signal);
        saved = true;
        this.deps.onMutated?.({
          invalidate: [resolvedPath],
          changedPaths: [resolvedPath]
        });
      }

      this.deps.log(
        `[MCP] notebook_run_cell path="${resolvedPath}" ran=${ranCount} saved=${saved} images=${collectedImages.length}`
      );

      const payload: Record<string, unknown> = {
        ok: !anyError,
        path: resolvedPath,
        kernelId: resolvedKernel.kernelId,
        kernelTarget: resolvedKernel.target,
        executedCount: ranCount,
        savedOutputs: saved,
        returnedImageCount: collectedImages.length,
        omittedImages: omittedImages.length > 0 ? omittedImages : undefined,
        results: cellResults
      };

      return collectedImages.length > 0
        ? createRichToolResult(
            payload,
            collectedImages.map((img) => ({ data: img.data, mimeType: img.mimeType }))
          )
        : payload;
    });
  }

  private async resolveTargetKernel(
    client: AiKernelClient,
    target: KernelTarget,
    explicitKernelId: string | undefined,
    remoteDir: string,
    signal?: AbortSignal
  ): Promise<{ kernelId: string; target: KernelTarget; created: boolean }> {
    if (explicitKernelId) {
      const kernels = await client.listKernels(signal);
      if (!kernels.some((k) => k.id === explicitKernelId)) {
        throw new AiToolError('NOT_FOUND', `Kernel not found: kernelId="${explicitKernelId}".`, {
          hint: 'Call kaggle_kernel(action="list") to inspect active kernels.'
        });
      }
      return { kernelId: explicitKernelId, target: 'kernel', created: false };
    }

    if (target === 'primary') {
      const sessions = await client.listSessions(10_000, signal);
      const primary = selectPrimaryNotebookSession(sessions);
      if (!primary) {
        throw new AiToolError('NOT_FOUND', 'No running primary Kaggle notebook kernel found.', {
          hint: 'Use the default target="ai" to run in the managed AI kernel, or open the notebook in Kaggle first.'
        });
      }
      return { kernelId: primary.kernelId, target: 'primary', created: false };
    }

    // Default: managed persistent AI execution kernel.
    if (this.executionKernelId) {
      const kernels = await client.listKernels(signal).catch(() => [] as KernelSummary[]);
      if (kernels.some((k) => k.id === this.executionKernelId)) {
        return { kernelId: this.executionKernelId, target: 'ai', created: false };
      }
      this.executionKernelId = undefined;
    }

    const newId = await client.createPythonKernel(signal);
    this.executionKernelId = newId;
    this.touchExecutionKernelIdleTimer();
    if (remoteDir) {
      await this.syncKernelCwdBestEffort(client, newId, remoteDir, signal, true);
    }
    this.deps.log(`[MCP] Created persistent AI execution kernel: ${newId}`);
    return { kernelId: newId, target: 'ai', created: true };
  }

  private async ensureUtilityKernel(
    client: AiKernelClient,
    signal?: AbortSignal
  ): Promise<{ kernelId: string; created: boolean }> {
    if (this.utilityKernelId) {
      return { kernelId: this.utilityKernelId, created: false };
    }
    const newId = await client.createPythonKernel(signal);
    this.utilityKernelId = newId;
    this.touchUtilityKernelIdleTimer();
    return { kernelId: newId, created: true };
  }

  private async runUtilityJson<T>(
    client: AiKernelClient,
    code: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<T> {
    let attempt = await this.ensureUtilityKernel(client, signal);
    try {
      const exec = await client.executeInKernel(attempt.kernelId, code, {
        timeoutMs,
        signal,
        waitForReady: attempt.created,
        silent: true,
        storeHistory: false,
        captureRichOutputs: false
      });
      this.touchUtilityKernelIdleTimer();
      if (exec.errorName) {
        throw new AiToolError(
          'INTERNAL_ERROR',
          `Remote utility script failed: ${exec.errorName}: ${exec.errorValue ?? ''}`
        );
      }
      return parseMarkedJsonOutput<T>(exec.stdout);
    } catch (error) {
      if (
        attempt.created ||
        error instanceof AiToolError ||
        isSessionError(error) ||
        (error instanceof KaggleError && error.kind === 'cancelled')
      ) {
        throw error;
      }
      // Cached utility kernel may have been shut down remotely; recreate once.
      this.utilityKernelId = undefined;
      attempt = await this.ensureUtilityKernel(client, signal);
      const retryExec = await client.executeInKernel(attempt.kernelId, code, {
        timeoutMs,
        signal,
        waitForReady: true,
        silent: true,
        storeHistory: false,
        captureRichOutputs: false
      });
      this.touchUtilityKernelIdleTimer();
      if (retryExec.errorName) {
        throw new AiToolError(
          'INTERNAL_ERROR',
          `Remote utility script failed: ${retryExec.errorName}: ${retryExec.errorValue ?? ''}`
        );
      }
      return parseMarkedJsonOutput<T>(retryExec.stdout);
    }
  }

  private async syncKernelCwdBestEffort(
    client: AiKernelClient,
    kernelId: string,
    remoteDir: string,
    signal?: AbortSignal,
    waitForReady = false
  ): Promise<void> {
    const normalized = normalizeRemotePath(remoteDir);
    if (!normalized) {
      return;
    }
    const targetDir = toWorkingAbsPath(normalized);
    const payload = encodePythonJsonPayload({ targetDir });
    const code = [
      'import base64, json, os, sys',
      `__kc_d = ${payload}["targetDir"]`,
      'if os.path.isdir(__kc_d):',
      '    os.chdir(__kc_d)',
      '    if __kc_d not in sys.path:',
      '        sys.path.insert(0, __kc_d)'
    ].join('\n');
    try {
      await client.executeInKernel(kernelId, code, {
        timeoutMs: 15_000,
        signal,
        waitForReady,
        silent: true,
        storeHistory: false
      });
    } catch (error) {
      this.deps.log(`[MCP] Skipped syncing kernel cwd: ${shortError(error)}`);
    }
  }

  private assertScriptOk(res: ScriptResponseBase): void {
    if (res && res.ok) {
      return;
    }
    const code = res?.code;
    const message = res?.message || 'Remote script execution failed';
    if (
      code === 'NOT_FOUND' ||
      code === 'OUT_OF_SCOPE' ||
      code === 'INVALID_ARGS' ||
      code === 'BINARY_FILE' ||
      code === 'FORBIDDEN'
    ) {
      throw new AiToolError(code, message);
    }
    throw new AiToolError('INTERNAL_ERROR', message);
  }

  private touchExecutionKernelIdleTimer(): void {
    if (this.execIdleTimer) {
      clearTimeout(this.execIdleTimer);
    }
    if (this.disposed || !this.executionKernelId) {
      return;
    }
    const delayMs = this.deps.executionKernelIdleMs ?? DEFAULT_EXEC_KERNEL_IDLE_MS;
    this.execIdleTimer = setTimeout(() => {
      this.execIdleTimer = undefined;
      void this.reapKernel('execution');
    }, delayMs);
    this.execIdleTimer.unref?.();
  }

  private touchUtilityKernelIdleTimer(): void {
    if (this.utilityIdleTimer) {
      clearTimeout(this.utilityIdleTimer);
    }
    if (this.disposed || !this.utilityKernelId) {
      return;
    }
    const delayMs = this.deps.utilityKernelIdleMs ?? DEFAULT_UTILITY_KERNEL_IDLE_MS;
    this.utilityIdleTimer = setTimeout(() => {
      this.utilityIdleTimer = undefined;
      void this.reapKernel('utility');
    }, delayMs);
    this.utilityIdleTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.execIdleTimer) {
      clearTimeout(this.execIdleTimer);
      this.execIdleTimer = undefined;
    }
    if (this.utilityIdleTimer) {
      clearTimeout(this.utilityIdleTimer);
      this.utilityIdleTimer = undefined;
    }
  }

  private async reapKernel(kind: 'execution' | 'utility'): Promise<void> {
    const id = kind === 'execution' ? this.executionKernelId : this.utilityKernelId;
    const url = this.lastServerUrl;
    if (!id || !url) {
      return;
    }
    if (kind === 'execution') {
      this.executionKernelId = undefined;
    } else {
      this.utilityKernelId = undefined;
    }
    const client = this.deps.createClient(url);
    try {
      await client.deleteKernel(id);
      this.deps.log(`[MCP] Reaped idle remote kernel (${kind}): ${id}`);
    } catch {
      // Ignore cleanup failures.
    } finally {
      await client.dispose().catch(() => undefined);
    }
  }

  private async withClient<T>(action: (client: AiKernelClient) => Promise<T>): Promise<T> {
    if (this.deps.isManuallyDisconnected?.()) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle connection is manually disconnected.', {
        hint: 'Run kaggle-connector connect or reconnect from the sidebar.'
      });
    }
    const url = (await this.deps.loadServerUrl()) ?? '';
    if (!url) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle Jupyter URL is not configured.', {
        hint: 'Run kaggle-connector connect or enter the Jupyter URL in the sidebar.'
      });
    }

    if (this.lastServerUrl && this.lastServerUrl !== url) {
      this.clearTimers();
      this.executionKernelId = undefined;
      this.utilityKernelId = undefined;
    }
    this.lastServerUrl = url;

    const client = this.deps.createClient(url);
    try {
      return await action(client);
    } catch (error) {
      if (isConnectionError(error)) {
        this.deps.onConnectionError?.(error);
      }
      throw error;
    } finally {
      await client.dispose().catch(() => undefined);
    }
  }
}

function toWorkingAbsPath(relativePath: string): string {
  const normalized = normalizeRemotePath(relativePath);
  return normalized ? `${KAGGLE_WORKING_ROOT}/${normalized}` : KAGGLE_WORKING_ROOT;
}

function isJobRunning(job: Record<string, unknown> | undefined): boolean {
  return job?.status === 'running' && job?.alive !== false;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new KaggleError('cancelled', 'Waiting for background job was cancelled.'));
  }
  const duration = Math.max(0, Math.floor(ms));
  if (duration === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new KaggleError('cancelled', 'Waiting for background job was cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatRichExecutionPayload(
  execResult: KernelExecuteResult,
  options: {
    maxOutputChars: number;
    returnImages: boolean;
    maxImages: number;
    cellIndex?: number;
    existingImageCount?: number;
    existingImageBytes?: number;
  }
): {
  ok: boolean;
  stdout: string;
  stderr: string;
  resultText?: string;
  error?: { name: string; value: string; traceback: string[] };
  truncated: boolean;
  totalImageCount: number;
  images: ExtractedNotebookImage[];
  omittedImages: OmittedNotebookImage[];
  totalImageBytes: number;
} {
  let truncated = false;
  const clip = (raw: string): string => {
    const clean = stripAnsiCodes(raw);
    if (clean.length <= options.maxOutputChars) {
      return clean;
    }
    truncated = true;
    return `${clean.slice(0, options.maxOutputChars)}\n...[truncated ${clean.length - options.maxOutputChars} chars]`;
  };

  const stdout = clip(execResult.stdout ?? '');
  const stderr = clip(execResult.stderr ?? '');

  const resultTexts: string[] = [];
  for (const out of execResult.outputs ?? []) {
    if (out.outputType === 'execute_result' && out.data && out.data['text/plain'] !== undefined) {
      resultTexts.push(clip(joinJupyterText(out.data['text/plain'])));
    }
  }
  const resultText = resultTexts.length > 0 ? resultTexts.join('\n') : undefined;

  const error = execResult.errorName
    ? {
        name: execResult.errorName,
        value: stripAnsiCodes(execResult.errorValue ?? ''),
        traceback: (execResult.traceback ?? []).map((line) => stripAnsiCodes(line))
      }
    : undefined;

  let images: ExtractedNotebookImage[] = [];
  let omittedImages: OmittedNotebookImage[] = [];
  let totalImageBytes = options.existingImageBytes ?? 0;
  let totalImageCount = 0;

  for (const out of execResult.outputs ?? []) {
    if (
      (out.outputType === 'display_data' || out.outputType === 'execute_result') &&
      out.data &&
      (out.data['image/png'] || out.data['image/jpeg'] || out.data['image/webp'])
    ) {
      totalImageCount += 1;
    }
  }

  if (options.returnImages && execResult.outputs && execResult.outputs.length > 0) {
    const extracted = extractImagesFromRichOutputs(execResult.outputs, {
      maxImages: options.maxImages,
      cellIndex: options.cellIndex,
      existingCount: options.existingImageCount ?? 0,
      existingBytes: options.existingImageBytes ?? 0
    });
    images = extracted.images;
    omittedImages = extracted.omittedImages;
    totalImageBytes = extracted.totalBytes;
  }

  return {
    ok: !error,
    stdout,
    stderr,
    resultText,
    error,
    truncated,
    totalImageCount,
    images,
    omittedImages,
    totalImageBytes
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AiToolError('INVALID_ARGS', `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `${field} must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AiToolError('INVALID_ARGS', `${field} must be a boolean.`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AiToolError('INVALID_ARGS', `${field} must be a finite number.`);
  }
  return value;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new AiToolError('INVALID_ARGS', `${field} must be an array of strings.`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function optionalNumberArray(value: unknown, field: string): number[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new AiToolError('INVALID_ARGS', `${field} must be an array of numbers.`);
  }
  return value as number[];
}

function optionalStringRecord(
  value: unknown,
  field: string
): Record<string, string> | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AiToolError('INVALID_ARGS', `${field} must be a string key-value object.`);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    result[k] = String(v);
  }
  return result;
}

function optionalPathRoot(value: unknown): 'remoteDir' | 'jupyterRoot' | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === 'remoteDir' || value === 'jupyterRoot') {
    return value;
  }
  throw new AiToolError('INVALID_ARGS', `Invalid pathRoot "${String(value)}".`);
}

function optionalKernelTarget(target: unknown, kernelId: unknown): KernelTarget {
  if (typeof kernelId === 'string' && kernelId.trim()) {
    return 'kernel';
  }
  if (target === undefined || target === null || target === 'ai') {
    return 'ai';
  }
  if (target === 'primary' || target === 'kernel') {
    return target;
  }
  throw new AiToolError('INVALID_ARGS', `Invalid target parameter "${String(target)}".`);
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}
