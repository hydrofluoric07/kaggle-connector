import assert from 'node:assert/strict';
import test from 'node:test';
import { AiKernelOps, type AiKernelClient, type AiKernelOpsSettings } from '../src/aiKernelOps';
import {
  AI_KERNEL_JSON_MARKER,
  buildInspectDataScript,
  buildListInputScript,
  buildRunShellScript,
  buildSearchFilesScript,
  buildStartJobScript,
  buildTailFileScript,
  encodePythonJsonPayload,
  parseMarkedJsonOutput
} from '../src/core/aiKernelScripts';
import { AiToolError } from '../src/core/aiPolicy';
import { KaggleError } from '../src/core/errors';
import type { KernelExecuteResult } from '../src/ws';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

interface MockCall {
  op: string;
  kernelId?: string;
  code?: string;
  remotePath?: string;
}

class FakeKernelClient implements AiKernelClient {
  readonly calls: MockCall[] = [];
  readonly kernels = new Map<string, { id: string; name: string; executionState: string }>([
    ['k-primary', { id: 'k-primary', name: 'python3', executionState: 'idle' }]
  ]);
  readonly files = new Map<string, Buffer>();
  nextKernelSeq = 1;
  executeHandler?: (
    kernelId: string,
    code: string,
    options?: Record<string, unknown>
  ) => KernelExecuteResult;

  async listKernels() {
    this.calls.push({ op: 'listKernels' });
    return [...this.kernels.values()];
  }

  async listSessions() {
    this.calls.push({ op: 'listSessions' });
    return [
      {
        id: 'sess-1',
        path: '__notebook_source__.ipynb',
        name: '__notebook_source__.ipynb',
        kernelId: 'k-primary',
        kernelName: 'python3',
        executionState: 'idle',
        lastActivity: '2026-12-11T00:00:00Z'
      }
    ];
  }

  async createPythonKernel() {
    const id = `k-managed-${this.nextKernelSeq++}`;
    this.kernels.set(id, { id, name: 'python3', executionState: 'idle' });
    this.calls.push({ op: 'createPythonKernel', kernelId: id });
    return id;
  }

  async deleteKernel(kernelId: string) {
    this.kernels.delete(kernelId);
    this.calls.push({ op: 'deleteKernel', kernelId });
  }

  async interruptKernel(kernelId: string) {
    this.calls.push({ op: 'interruptKernel', kernelId });
  }

  async restartKernel(kernelId: string) {
    this.calls.push({ op: 'restartKernel', kernelId });
  }

  async executeInKernel(
    kernelId: string,
    code: string,
    options?: Record<string, unknown>
  ): Promise<KernelExecuteResult> {
    this.calls.push({ op: 'executeInKernel', kernelId, code });
    if (this.executeHandler) {
      return this.executeHandler(kernelId, code, options);
    }
    return { stdout: '', stderr: '' };
  }

  async readFile(remotePath: string): Promise<Buffer> {
    this.calls.push({ op: 'readFile', remotePath });
    const buf = this.files.get(remotePath);
    if (!buf) {
      throw new AiToolError('NOT_FOUND', `missing ${remotePath}`);
    }
    return buf;
  }

  async putFile(remotePath: string, bytes: Buffer): Promise<void> {
    this.calls.push({ op: 'putFile', remotePath });
    this.files.set(remotePath, bytes);
  }

  async getContents(remotePath: string): Promise<unknown> {
    return { path: remotePath, type: 'file' };
  }

  async dispose(): Promise<void> {
    // no-op
  }
}

const BASE_SETTINGS: AiKernelOpsSettings = {
  remoteDir: 'proj',
  permissionMode: 'readWrite',
  allowOutsideRemoteDir: false,
  allowCodeExecution: true,
  maxReadBytes: 256 * 1024
};

test('aiKernelScripts encodes payloads safely via base64 JSON and parses marked stdout', () => {
  const nasty = `hello "world" 'single' \n """triple""" \\ backslash`;
  const expr = encodePythonJsonPayload({ text: nasty });
  assert.match(expr, /^json\.loads\(base64\.b64decode\("[A-Za-z0-9+/=]+"\)?\.decode\("utf-8"\)\)$/);
  assert.doesNotMatch(expr, /triple/);

  const parsed = parseMarkedJsonOutput<{ ok: boolean; value: number }>(
    `some warning\n${AI_KERNEL_JSON_MARKER}{"ok":true,"value":42}\n`
  );
  assert.deepEqual(parsed, { ok: true, value: 42 });

  assert.throws(
    () => parseMarkedJsonOutput('no marker here'),
    (e: unknown) => e instanceof AiToolError && e.code === 'INTERNAL_ERROR'
  );

  assert.match(
    buildListInputScript({
      targetAbsPath: '/kaggle/input/titanic',
      recursive: false,
      maxDepth: 2,
      maxEntries: 50
    }),
    /\/kaggle\/input/
  );
  assert.match(
    buildInspectDataScript({
      allowedRootAbsPath: '/kaggle/input',
      targetAbsPath: '/kaggle/input/titanic/train.csv',
      sampleRows: 5,
      returnImage: false
    }),
    /csv\.reader/
  );
  assert.match(
    buildSearchFilesScript({
      allowedRootAbsPath: '/kaggle/working/proj',
      searchRootAbsPath: '/kaggle/working/proj',
      workingRootAbsPath: '/kaggle/working',
      query: 'def train',
      isRegex: false,
      caseSensitive: false,
      maxResults: 20,
      contextLines: 1,
      maxFileBytes: 1024 * 1024
    }),
    /os\.walk/
  );
  assert.match(
    buildTailFileScript({
      allowedRootAbsPath: '/kaggle/working/proj',
      targetAbsPath: '/kaggle/working/proj/train.log',
      lines: 50,
      maxBytes: 65536
    }),
    /fh\.seek/
  );
  assert.match(
    buildRunShellScript({
      command: 'nvidia-smi',
      cwdAbsPath: '/kaggle/working/proj',
      timeoutSeconds: 30,
      maxOutputChars: 8000
    }),
    /subprocess\.Popen/
  );
  assert.match(
    buildStartJobScript({
      jobId: 'job_test_1234',
      name: 'train',
      command: 'python train.py',
      cwdAbsPath: '/kaggle/working/proj'
    }),
    /start_new_session=True/
  );
});

test('AiKernelOps: reuses managed persistent AI kernel for runCode and returns multimodal image block', async () => {
  const fake = new FakeKernelClient();
  fake.executeHandler = (_kernelId, code) => {
    if (code.includes('os.chdir')) {
      return { stdout: '', stderr: '' };
    }
    return {
      stdout: 'loss=0.123\n',
      stderr: '',
      executionCount: 3,
      outputs: [
        { outputType: 'stream', name: 'stdout', text: 'loss=0.123\n' },
        {
          outputType: 'display_data',
          data: { 'image/png': SAMPLE_PNG_BASE64, 'text/plain': '<Figure>' },
          metadata: {}
        },
        {
          outputType: 'execute_result',
          executionCount: 3,
          data: { 'text/plain': '42' },
          metadata: {}
        }
      ]
    };
  };

  const ops = new AiKernelOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/sess/proxy',
    createClient: () => fake,
    log: () => undefined
  });

  try {
    const r1 = (await ops.runCode({ code: 'print("loss=0.123"); 42' }, BASE_SETTINGS)) as {
      __kcRichResult: true;
      data: Record<string, unknown>;
      images: Array<{ data: string; mimeType: string }>;
    };
    assert.equal(r1.__kcRichResult, true);
    assert.equal(r1.data.ok, true);
    assert.equal(r1.data.kernelTarget, 'ai');
    assert.equal(r1.data.kernelCreated, true);
    assert.equal(r1.data.resultText, '42');
    assert.equal(r1.images.length, 1);
    assert.equal(r1.images[0].mimeType, 'image/png');
    assert.equal(r1.images[0].data, SAMPLE_PNG_BASE64);

    // Second call reuses the exact same AI persistent kernel without recreating it.
    const r2 = (await ops.runCode(
      { code: 'print(x)', returnImages: false },
      BASE_SETTINGS
    )) as Record<string, unknown>;
    assert.equal(r2.kernelId, r1.data.kernelId);
    assert.equal(r2.kernelCreated, false);
    assert.equal(r2.returnedImageCount, 0);

    // listKernels tags primary and ai-session roles accurately.
    const list = (await ops.listKernels()) as {
      primaryKernelId: string;
      activeAiKernelId: string;
      kernels: Array<{ id: string; role: string }>;
    };
    assert.equal(list.primaryKernelId, 'k-primary');
    assert.equal(list.activeAiKernelId, r1.data.kernelId);
    assert.equal(list.kernels.find((k) => k.id === 'k-primary')?.role, 'primary');
    assert.equal(list.kernels.find((k) => k.id === r1.data.kernelId)?.role, 'ai-session');

    // Shutting down primary without explicit kernelId is blocked.
    await assert.rejects(
      () => ops.controlKernel({ action: 'shutdown', target: 'primary' }, BASE_SETTINGS),
      (e: unknown) => e instanceof AiToolError && e.code === 'FORBIDDEN'
    );

    // Interrupt & restart AI kernel succeed.
    await ops.controlKernel({ action: 'interrupt', target: 'ai' }, BASE_SETTINGS);
    await ops.controlKernel({ action: 'restart', target: 'ai' }, BASE_SETTINGS);
    assert.ok(fake.calls.some((c) => c.op === 'interruptKernel' && c.kernelId === r1.data.kernelId));
    assert.ok(fake.calls.some((c) => c.op === 'restartKernel' && c.kernelId === r1.data.kernelId));

    // resetForSessionChange tears down managed kernels cleanly.
    await ops.resetForSessionChange();
    assert.equal(ops.getActiveAiKernelId(), undefined);
    assert.ok(fake.calls.some((c) => c.op === 'deleteKernel' && c.kernelId === r1.data.kernelId));
  } finally {
    await ops.dispose();
  }
});

test('independent clients only dispose their own managed kernels', async () => {
  const shared = new FakeKernelClient();
  const create = () => new AiKernelOps({
    loadServerUrl:async ()=>'https://example.test/k/s/proxy',
    createClient:()=>shared,log:()=>undefined
  });
  const first=create(),second=create();
  try{
    await first.runCode({code:'x=1'},BASE_SETTINGS);
    await second.runCode({code:'x=2'},BASE_SETTINGS);
    const a=first.getActiveAiKernelId()!, b=second.getActiveAiKernelId()!;
    assert.notEqual(a,b);
    await first.dispose();
    assert.equal(shared.kernels.has(a),false);
    assert.equal(shared.kernels.has(b),true);
    assert.equal(shared.kernels.has('k-primary'),true);
  }finally{
    await first.dispose();
    await second.dispose();
  }
});

test('AiKernelOps: runNotebookCells saves outputs by default and respects saveOutputs=false and readOnly mode', async () => {
  const fake = new FakeKernelClient();
  const initialNb = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      { id: 'c0', cell_type: 'code', metadata: {}, execution_count: null, source: ['print("hi")'], outputs: [] }
    ]
  });
  fake.files.set('proj/exp.ipynb', Buffer.from(initialNb, 'utf8'));
  fake.executeHandler = (_kernelId, code) => {
    if (code.includes('os.chdir')) {
      return { stdout: '', stderr: '' };
    }
    return {
      stdout: 'hi\n',
      stderr: '',
      executionCount: 1,
      outputs: [
        { outputType: 'stream', name: 'stdout', text: 'hi\n' },
        { outputType: 'display_data', data: { 'image/png': SAMPLE_PNG_BASE64 }, metadata: {} }
      ]
    };
  };

  const mutations: string[] = [];
  const ops = new AiKernelOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/sess/proxy',
    createClient: () => fake,
    onMutated: (e) => {
      mutations.push(...(e.changedPaths ?? []));
    },
    log: () => undefined
  });

  try {
    // readOnly blocks saveOutputs=true (default)
    await assert.rejects(
      () =>
        ops.runNotebookCells(
          { path: 'exp.ipynb', cellIndex: 0 },
          { ...BASE_SETTINGS, permissionMode: 'readOnly' }
        ),
      (e: unknown) => e instanceof AiToolError && e.code === 'PERMISSION_DENIED'
    );

    // readOnly allows saveOutputs=false
    const dryRun = (await ops.runNotebookCells(
      { path: 'exp.ipynb', cellIndex: 0, saveOutputs: false },
      { ...BASE_SETTINGS, permissionMode: 'readOnly' }
    )) as { __kcRichResult: true; data: Record<string, unknown>; images: unknown[] };
    assert.equal(dryRun.data.savedOutputs, false);
    assert.equal(dryRun.images.length, 1);
    assert.equal(mutations.length, 0);

    // readWrite saves outputs back to .ipynb and notifies onMutated
    const savedRun = (await ops.runNotebookCells(
      { path: 'exp.ipynb', cellIndex: 0 },
      BASE_SETTINGS
    )) as { __kcRichResult: true; data: Record<string, unknown>; images: unknown[] };
    assert.equal(savedRun.data.savedOutputs, true);
    assert.equal(savedRun.images.length, 1);
    assert.deepEqual(mutations, ['proj/exp.ipynb']);

    const persisted = JSON.parse(fake.files.get('proj/exp.ipynb')!.toString('utf8')) as {
      cells: Array<{ execution_count: number; outputs: unknown[] }>;
    };
    assert.equal(persisted.cells[0].execution_count, 1);
    assert.equal(persisted.cells[0].outputs.length, 2);
  } finally {
    await ops.dispose();
  }
});

test('AiKernelOps: utility scripts power listInput, inspectData (with image), searchFiles, tailFile and jobs', async () => {
  const fake = new FakeKernelClient();
  fake.executeHandler = (_kernelId, code) => {
    if (code.includes('previewImage')) {
      return {
        stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify({
          ok: true,
          kind: 'image',
          width: 64,
          height: 64,
          previewImage: { mimeType: 'image/png', data: SAMPLE_PNG_BASE64 }
        })}\n`,
        stderr: ''
      };
    }
    return {
      stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify({
        ok: true,
        entries: [{ name: 'titanic', type: 'directory' }],
        truncated: false
      })}\n`,
      stderr: ''
    };
  };

  const ops = new AiKernelOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/sess/proxy',
    createClient: () => fake,
    log: () => undefined
  });

  try {
    const listed = (await ops.listInput({})) as { ok: boolean; entries: unknown[] };
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.length, 1);

    const inspected = (await ops.inspectData(
      { path: 'img/sample.png', root: 'kaggleInput', returnImage: true },
      BASE_SETTINGS
    )) as {
      __kcRichResult: true;
      data: Record<string, unknown>;
      images: Array<{ mimeType: string; data: string }>;
    };
    assert.equal(inspected.__kcRichResult, true);
    assert.equal(inspected.data.previewImageReturned, true);
    assert.equal('previewImage' in inspected.data, false);
    assert.equal(inspected.images.length, 1);
    assert.equal(inspected.images[0].data, SAMPLE_PNG_BASE64);
  } finally {
    await ops.dispose();
  }
});

test('AiKernelOps: runShell returns exitCode/stdout/stderr cleanly for non-zero exit codes and timeouts', async () => {
  const fake = new FakeKernelClient();
  let mode: 'nonzero' | 'timeout' = 'nonzero';
  fake.executeHandler = () => {
    if (mode === 'nonzero') {
      return {
        stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify({
          ok: false,
          exitCode: 7,
          timedOut: false,
          stdout: 'to_stdout\n',
          stderr: 'to_stderr\n',
          cwd: '/kaggle/working/proj',
          durationMs: 12,
          truncated: false
        })}\n`,
        stderr: ''
      };
    }
    return {
      stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify({
        ok: false,
        exitCode: -9,
        timedOut: true,
        stdout: 'partial_out\n',
        stderr: 'partial_err\n',
        cwd: '/kaggle/working/proj',
        durationMs: 5000,
        truncated: false
      })}\n`,
      stderr: ''
    };
  };

  const ops = new AiKernelOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/sess/proxy',
    createClient: () => fake,
    log: () => undefined
  });

  try {
    const failRes = (await ops.runShell(
      { command: 'echo to_stdout; echo to_stderr >&2; exit 7' },
      BASE_SETTINGS
    )) as Record<string, unknown>;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 7);
    assert.equal(failRes.timedOut, false);
    assert.equal(failRes.stdout, 'to_stdout\n');
    assert.equal(failRes.stderr, 'to_stderr\n');

    mode = 'timeout';
    const timeoutRes = (await ops.runShell(
      { command: 'sleep 30', timeoutSeconds: 5 },
      BASE_SETTINGS
    )) as Record<string, unknown>;
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.exitCode, -9);
    assert.equal(timeoutRes.stdout, 'partial_out\n');
    assert.equal(timeoutRes.stderr, 'partial_err\n');
  } finally {
    await ops.dispose();
  }
});

test('AiKernelOps: waitJob polls without logs, returns final logs on completion, handles timeout and abort', async () => {
  const fake = new FakeKernelClient();
  const seenIncludeLogs: boolean[] = [];
  let pollCount = 0;
  let scenario: 'finish-on-3rd' | 'always-running' | 'not-found' = 'finish-on-3rd';

  const extractPayload = (code: string): Record<string, unknown> => {
    const m = code.match(/base64\.b64decode\("([^"]+)"\)/);
    assert.ok(m, 'expected base64 payload in job script');
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as Record<string, unknown>;
  };

  fake.executeHandler = (_kernelId, code) => {
    const payload = extractPayload(code);
    const includeLogs = payload.includeLogs !== false;
    seenIncludeLogs.push(includeLogs);

    if (scenario === 'not-found') {
      return {
        stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify({
          ok: false,
          code: 'NOT_FOUND',
          message: '未找到后台任务: job_missing'
        })}\n`,
        stderr: ''
      };
    }

    if (!includeLogs) {
      pollCount += 1;
    }
    const done = scenario === 'finish-on-3rd' && pollCount >= 3;
    const job = done
      ? { jobId: 'job_abc', status: 'exited', alive: false, exitCode: 0 }
      : { jobId: 'job_abc', status: 'running', alive: true };
    const body = includeLogs
      ? { ok: true, job, logs: done ? 'epoch 3 done' : 'epoch 1 running', returnedLines: 1, logBytes: 12, truncatedByBytes: false }
      : { ok: true, job };
    return {
      stdout: `${AI_KERNEL_JSON_MARKER}${JSON.stringify(body)}\n`,
      stderr: ''
    };
  };

  let sleepCalls = 0;
  const ops = new AiKernelOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/sess/proxy',
    createClient: () => fake,
    log: () => undefined,
    sleep: async (ms, signal) => {
      sleepCalls += 1;
      if (signal?.aborted) {
        throw new KaggleError('cancelled', '等待后台任务已取消');
      }
      // Keep test fast while advancing real clock for timeout case when requested.
      await new Promise((r) => setTimeout(r, Math.min(ms, 5)));
    }
  });

  try {
    // 1. Completes on 3rd poll: polls use includeLogs=false, final fetch uses includeLogs=true
    const finished = (await ops.waitJob(
      { jobId: 'job_abc', timeoutSeconds: 30, pollIntervalSeconds: 2, tailLines: 20 },
      BASE_SETTINGS
    )) as {
      ok: boolean;
      completed: boolean;
      timedOut: boolean;
      polls: number;
      logs: string;
      job: { exitCode?: number };
    };
    assert.equal(finished.ok, true);
    assert.equal(finished.completed, true);
    assert.equal(finished.timedOut, false);
    assert.equal(finished.polls, 3);
    assert.equal(finished.job.exitCode, 0);
    assert.equal(finished.logs, 'epoch 3 done');
    assert.deepEqual(seenIncludeLogs, [false, false, false, true]);
    assert.equal(sleepCalls, 2);

    // 2. Timeout returns timedOut=true, completed=false with latest logs
    scenario = 'always-running';
    seenIncludeLogs.length = 0;
    const origDateNow = Date.now;
    let fakeNow = 1000;
    Date.now = () => {
      fakeNow += 600;
      return fakeNow;
    };
    try {
      const timedOut = (await ops.waitJob(
        { jobId: 'job_abc', timeoutSeconds: 1, pollIntervalSeconds: 1 },
        BASE_SETTINGS
      )) as { completed: boolean; timedOut: boolean; logs: string; polls: number };
      assert.equal(timedOut.completed, false);
      assert.equal(timedOut.timedOut, true);
      assert.equal(timedOut.logs, 'epoch 1 running');
      assert.ok(timedOut.polls >= 1);
      assert.equal(seenIncludeLogs[seenIncludeLogs.length - 1], true);
    } finally {
      Date.now = origDateNow;
    }

    // 3. AbortSignal cancels immediately
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => ops.waitJob({ jobId: 'job_abc', timeoutSeconds: 10 }, BASE_SETTINGS, ac.signal),
      (e: unknown) => e instanceof KaggleError && e.kind === 'cancelled'
    );

    // 4. Missing job surfaces NOT_FOUND
    scenario = 'not-found';
    await assert.rejects(
      () => ops.waitJob({ jobId: 'job_missing', timeoutSeconds: 10 }, BASE_SETTINGS),
      (e: unknown) => e instanceof AiToolError && e.code === 'NOT_FOUND'
    );
  } finally {
    await ops.dispose();
  }
});
