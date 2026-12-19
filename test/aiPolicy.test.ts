import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  AiToolError,
  applySearchReplaceEdits,
  assertCodeExecutionAllowed,
  assertDeletableRemotePath,
  assertToolAllowed,
  clampExecutionTimeoutSeconds,
  detectBinaryBuffer,
  formatMcpClientConfig,
  isCodeExecutionTool,
  isToolAllowed,
  resolveKaggleInputPath,
  resolveScopedLocalPath,
  resolveScopedRemotePath,
  sliceTextContent,
  stripNotebookOutputs,
  validateJobId
} from '../src/core/aiPolicy';

test('permission matrix enforces readOnly, readWrite and full modes', () => {
  assert.equal(isToolAllowed('kaggle_status', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_list_dir', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_read_file', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_download', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_search_files', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_inspect_data', 'readOnly'), true);
  assert.equal(isToolAllowed('kaggle_write_file', 'readOnly'), false);
  assert.equal(isToolAllowed('kaggle_upload', 'readOnly'), false);
  assert.equal(isToolAllowed('kaggle_upload', 'readOnly', { dryRun: true }), true);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readOnly', { action: 'mkdir' }), false);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readOnly', { action: 'delete' }), false);

  assert.equal(isToolAllowed('kaggle_write_file', 'readWrite'), true);
  assert.equal(isToolAllowed('kaggle_edit_file', 'readWrite'), true);
  assert.equal(isToolAllowed('kaggle_upload', 'readWrite'), true);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readWrite', { action: 'mkdir' }), true);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readWrite', { action: 'move' }), true);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readWrite', { action: 'move', overwrite: true }), false);
  assert.equal(isToolAllowed('kaggle_fs_op', 'readWrite', { action: 'delete' }), false);

  assert.equal(isToolAllowed('kaggle_fs_op', 'full', { action: 'delete' }), true);

  assert.throws(
    () => assertToolAllowed('kaggle_fs_op', 'readWrite', { action: 'delete' }),
    (error: unknown) => error instanceof AiToolError && error.code === 'PERMISSION_DENIED'
  );

  // Action-aware notebook permissions
  assert.equal(isToolAllowed('kaggle_notebook', 'readOnly', { action: 'get' }), true);
  assert.equal(isToolAllowed('kaggle_notebook', 'readOnly', { action: 'edit' }), false);
  assert.equal(isToolAllowed('kaggle_notebook', 'readWrite', { action: 'edit' }), true);
  assert.equal(isToolAllowed('kaggle_notebook', 'readOnly', { action: 'run', saveOutputs: false }), true);
  assert.equal(isToolAllowed('kaggle_notebook', 'readOnly', { action: 'run', saveOutputs: true }), false);

  // Code execution & kernel/job control require independent allowCodeExecution toggle.
  assert.equal(isCodeExecutionTool('kaggle_run_code'), true);
  assert.equal(isCodeExecutionTool('kaggle_run_shell'), true);
  assert.equal(isCodeExecutionTool('kaggle_job', { action: 'start' }), true);
  assert.equal(isCodeExecutionTool('kaggle_job', { action: 'stop' }), true);
  assert.equal(isCodeExecutionTool('kaggle_job', { action: 'list' }), false);
  assert.equal(isCodeExecutionTool('kaggle_job', { action: 'logs' }), false);
  assert.equal(isCodeExecutionTool('kaggle_job', { action: 'wait' }), false);
  assert.equal(isCodeExecutionTool('kaggle_kernel', { action: 'list' }), false);
  assert.equal(isCodeExecutionTool('kaggle_kernel', { action: 'restart' }), true);
  assert.equal(isCodeExecutionTool('kaggle_notebook', { action: 'run' }), true);
  assert.equal(isCodeExecutionTool('kaggle_notebook', { action: 'get' }), false);
  assert.equal(isCodeExecutionTool('kaggle_list_dir', { pathRoot: 'kaggleInput' }), false);

  assert.throws(
    () => assertCodeExecutionAllowed('kaggle_run_code', false),
    (error: unknown) => error instanceof AiToolError && error.code === 'PERMISSION_DENIED'
  );
  assert.throws(
    () => assertCodeExecutionAllowed('kaggle_kernel', false, { action: 'restart' }),
    (error: unknown) => error instanceof AiToolError && error.code === 'PERMISSION_DENIED'
  );
  assert.doesNotThrow(() => assertCodeExecutionAllowed('kaggle_run_code', true));
  assert.doesNotThrow(() => assertCodeExecutionAllowed('kaggle_kernel', false, { action: 'list' }));
  assert.doesNotThrow(() => assertCodeExecutionAllowed('kaggle_job', false, { action: 'logs' }));
  assert.doesNotThrow(() => assertCodeExecutionAllowed('kaggle_job', false, { action: 'wait' }));
});

test('resolveKaggleInputPath, validateJobId and clampExecutionTimeoutSeconds enforce strict bounds', () => {
  assert.deepEqual(resolveKaggleInputPath(''), {
    relativePath: '',
    absolutePath: '/kaggle/input'
  });
  assert.deepEqual(resolveKaggleInputPath('/kaggle/input/titanic/train.csv'), {
    relativePath: 'titanic/train.csv',
    absolutePath: '/kaggle/input/titanic/train.csv'
  });
  assert.deepEqual(resolveKaggleInputPath('titanic/train.csv'), {
    relativePath: 'titanic/train.csv',
    absolutePath: '/kaggle/input/titanic/train.csv'
  });
  assert.throws(
    () => resolveKaggleInputPath('/etc/passwd'),
    (err: unknown) => err instanceof AiToolError && err.code === 'OUT_OF_SCOPE'
  );
  assert.throws(
    () => resolveKaggleInputPath('../working/secret.py'),
    (err: unknown) => err instanceof AiToolError && err.code === 'OUT_OF_SCOPE'
  );

  assert.equal(validateJobId('job_abc123'), 'job_abc123');
  assert.throws(
    () => validateJobId('../evil'),
    (err: unknown) => err instanceof AiToolError && err.code === 'INVALID_ARGS'
  );

  assert.equal(clampExecutionTimeoutSeconds(undefined), 60);
  assert.equal(clampExecutionTimeoutSeconds(0), 1);
  assert.equal(clampExecutionTimeoutSeconds(999), 150);
});

test('resolveScopedRemotePath resolves relative and prefixed paths and enforces scope', () => {
  assert.equal(
    resolveScopedRemotePath('', { remoteDir: 'proj', allowOutsideRemoteDir: false }),
    'proj'
  );
  assert.equal(
    resolveScopedRemotePath('src/train.py', { remoteDir: 'proj', allowOutsideRemoteDir: false }),
    'proj/src/train.py'
  );
  // Already prefixed with remoteDir should not double-prefix.
  assert.equal(
    resolveScopedRemotePath('proj/src/train.py', { remoteDir: 'proj', allowOutsideRemoteDir: false }),
    'proj/src/train.py'
  );
  // Path traversal is always rejected.
  assert.throws(
    () =>
      resolveScopedRemotePath('../other/secret.py', {
        remoteDir: 'proj',
        allowOutsideRemoteDir: true
      }),
    (error: unknown) => error instanceof AiToolError && error.code === 'INVALID_ARGS'
  );
  // jupyterRoot is blocked when allowOutsideRemoteDir is false.
  assert.throws(
    () =>
      resolveScopedRemotePath('other/file.py', {
        remoteDir: 'proj',
        allowOutsideRemoteDir: false,
        pathRoot: 'jupyterRoot'
      }),
    (error: unknown) => error instanceof AiToolError && error.code === 'OUT_OF_SCOPE'
  );
  // jupyterRoot is allowed when allowOutsideRemoteDir is true.
  assert.equal(
    resolveScopedRemotePath('other/file.py', {
      remoteDir: 'proj',
      allowOutsideRemoteDir: true,
      pathRoot: 'jupyterRoot'
    }),
    'other/file.py'
  );
});

test('assertDeletableRemotePath protects Jupyter root and REMOTE_DIR root', () => {
  assert.throws(
    () => assertDeletableRemotePath('', 'proj'),
    (error: unknown) => error instanceof AiToolError && error.code === 'OUT_OF_SCOPE'
  );
  assert.throws(
    () => assertDeletableRemotePath('proj', 'proj'),
    (error: unknown) => error instanceof AiToolError && error.code === 'OUT_OF_SCOPE'
  );
  assert.doesNotThrow(() => assertDeletableRemotePath('proj/sub/a.py', 'proj'));
});

test('resolveScopedLocalPath blocks paths outside workspace and symlink escapes', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-local-scope-'));
  const workspace = path.join(tmpBase, 'workspace');
  const outside = path.join(tmpBase, 'outside');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(workspace, 'ok.py'), 'print(1)\n');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'nope');
  const symlinkPath = path.join(workspace, 'escape-link');
  await fs.symlink(outside, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    const ok = await resolveScopedLocalPath('ok.py', [workspace], (p) => fs.realpath(p));
    assert.equal(ok.resolvedPath, path.join(workspace, 'ok.py'));

    await assert.rejects(
      () => resolveScopedLocalPath(path.join(outside, 'secret.txt'), [workspace], (p) => fs.realpath(p)),
      (error: unknown) => error instanceof AiToolError && error.code === 'OUT_OF_SCOPE'
    );

    await assert.rejects(
      () => resolveScopedLocalPath('escape-link/secret.txt', [workspace], (p) => fs.realpath(p)),
      (error: unknown) => error instanceof AiToolError && error.code === 'OUT_OF_SCOPE'
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('sliceTextContent paginates by line range and truncates cleanly on UTF-8 byte boundary', () => {
  const text = ['第一行', '第二行', '第三行', '第四行'].join('\n');
  const page = sliceTextContent(text, { startLine: 2, endLine: 3, maxBytes: 1024 });
  assert.equal(page.content, '第二行\n第三行');
  assert.equal(page.startLine, 2);
  assert.equal(page.endLine, 3);
  assert.equal(page.totalLines, 4);
  assert.equal(page.truncated, true);
  assert.equal(page.truncatedBy, 'lines');

  const small = sliceTextContent(text, { startLine: 1, maxBytes: 12 });
  assert.equal(small.truncated, true);
  assert.equal(small.truncatedBy, 'maxBytes');
  assert.equal(small.content, '第一行');
});

test('detectBinaryBuffer flags known binary extensions and NUL bytes', () => {
  assert.equal(detectBinaryBuffer(Buffer.from('hello'), 'model.pt'), true);
  assert.equal(detectBinaryBuffer(Buffer.from([0x61, 0x00, 0x62]), 'unknown.dat'), true);
  assert.equal(detectBinaryBuffer(Buffer.from('print("你好")\n', 'utf8'), 'train.py'), false);
});

test('stripNotebookOutputs removes base64 images and huge streams while preserving code', () => {
  const nb = {
    cells: [
      {
        cell_type: 'code',
        source: ['import torch\n', 'print(torch.__version__)'],
        outputs: [
          {
            output_type: 'display_data',
            data: {
              'image/png': 'A'.repeat(5000),
              'text/plain': '<Figure size 640x480>'
            }
          },
          {
            output_type: 'stream',
            name: 'stdout',
            text: 'x'.repeat(3000)
          }
        ]
      }
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5
  };

  const result = stripNotebookOutputs(JSON.stringify(nb));
  assert.equal(result.stripped, true);
  assert.equal(result.strippedOutputsCount, 2);
  assert.match(result.text, /import torch/);
  assert.match(result.text, /omitted image\/png/);
  assert.match(result.text, /truncated 1000 chars/);
  assert.doesNotMatch(result.text, /A{200}/);
});

test('applySearchReplaceEdits verifies exact match counts and supports batch & replaceAll', () => {
  const source = 'lr = 1e-3\nepochs = 10\nprint(lr)\n';
  const single = applySearchReplaceEdits(source, [{ oldText: 'lr = 1e-3', newText: 'lr = 5e-4' }]);
  assert.equal(single.content, 'lr = 5e-4\nepochs = 10\nprint(lr)\n');
  assert.equal(single.totalReplacements, 1);

  const all = applySearchReplaceEdits(source, [
    { oldText: 'lr', newText: 'learning_rate', replaceAll: true }
  ]);
  assert.equal(all.content, 'learning_rate = 1e-3\nepochs = 10\nprint(learning_rate)\n');
  assert.equal(all.totalReplacements, 2);

  // Ambiguous match without replaceAll or expectedMatches fails safely.
  assert.throws(
    () => applySearchReplaceEdits(source, [{ oldText: 'lr', newText: 'learning_rate' }]),
    (error: unknown) => error instanceof AiToolError && error.code === 'CONFLICT'
  );

  // Missing match fails safely.
  assert.throws(
    () => applySearchReplaceEdits(source, [{ oldText: 'missing_token', newText: 'x' }]),
    (error: unknown) => error instanceof AiToolError && error.code === 'CONFLICT'
  );
});

test('formatMcpClientConfig generates valid configs for all four client formats', () => {
  const scriptPath = '/Users/dev/globalStorage/bin/mcp-stdio.js';

  const generic = JSON.parse(formatMcpClientConfig('mcpServers', { scriptPath }));
  assert.deepEqual(generic.mcpServers['kaggle-connector'], {
    command: 'node',
    args: [scriptPath]
  });

  const vscodeCfg = JSON.parse(formatMcpClientConfig('vscode', { scriptPath }));
  assert.deepEqual(vscodeCfg.servers['kaggle-connector'], {
    type: 'stdio',
    command: 'node',
    args: [scriptPath]
  });

  const claudeCli = formatMcpClientConfig('claudeCli', {
    scriptPath: '/Users/my user/bin/mcp-stdio.js'
  });
  assert.equal(
    claudeCli,
    'claude mcp add kaggle-connector -- node "/Users/my user/bin/mcp-stdio.js"'
  );

  const codex = formatMcpClientConfig('codexToml', { scriptPath });
  assert.match(codex, /\[mcp_servers\.kaggle-connector\]/);
  assert.match(codex, /command = "node"/);
  assert.match(codex, /mcp-stdio\.js/);
});
