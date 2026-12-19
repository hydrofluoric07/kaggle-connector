import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AiToolError } from '../src/core/aiPolicy';
import { KaggleError } from '../src/core/errors';
import {
  classifyAiToolError,
  createKaggleMcpServer,
  createRichToolResult,
  formatToolSuccessResult,
  KAGGLE_MCP_TOOL_SPECS,
  redactSensitiveUrls
} from '../src/core/mcpProtocol';

const SERVER_INFO = { name: 'kaggle-connector', version: '0.6.39' };

test('official McpServer handles initialize, ping, tools/list and Zod-generated schemas', async () => {
  const server = createKaggleMcpServer({
    serverInfo: SERVER_INFO,
    executeTool: async () => ({ ok: true })
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    assert.equal(client.getServerVersion()?.name, 'kaggle-connector');
    assert.ok(client.getInstructions()?.includes('kaggle_status'));

    await client.ping();

    const list = await client.listTools();
    assert.equal(list.tools.length, KAGGLE_MCP_TOOL_SPECS.length);
    assert.equal(list.tools.length, 16);

    const names = list.tools.map((t) => t.name);
    for (const expected of [
      'kaggle_status',
      'kaggle_list_dir',
      'kaggle_stat',
      'kaggle_read_file',
      'kaggle_write_file',
      'kaggle_edit_file',
      'kaggle_fs_op',
      'kaggle_search_files',
      'kaggle_inspect_data',
      'kaggle_upload',
      'kaggle_download',
      'kaggle_notebook',
      'kaggle_run_code',
      'kaggle_run_shell',
      'kaggle_job',
      'kaggle_kernel'
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }

    // Consolidated schemas stay compact (<15KB schema payload, <18KB full tools/list with annotations).
    const schemaOnlyBytes = list.tools.reduce(
      (sum, t) =>
        sum +
        Buffer.byteLength(
          JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }),
          'utf8'
        ),
      0
    );
    const fullListBytes = Buffer.byteLength(JSON.stringify(list.tools), 'utf8');
    assert.ok(schemaOnlyBytes < 15_000, `expected compact tool schemas (<15KB), got ${schemaOnlyBytes}`);
    assert.ok(fullListBytes < 18_000, `expected compact tools/list (<18KB), got ${fullListBytes}`);

    const readTool = list.tools.find((t) => t.name === 'kaggle_read_file');
    assert.ok(readTool);
    assert.equal(readTool.annotations?.readOnlyHint, true);
    assert.deepEqual(readTool.inputSchema.required, ['path']);
  } finally {
    await client.close();
    await server.close();
  }
});

test('official McpServer validates arguments via Zod and returns structured success/errors', async () => {
  const server = createKaggleMcpServer({
    serverInfo: SERVER_INFO,
    executeTool: async (name, args) => {
      if (name === 'kaggle_fs_op' && args.action === 'delete') {
        throw new AiToolError('PERMISSION_DENIED', '禁止删除');
      }
      return { tool: name, args, connected: true };
    }
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 1. Valid call returns structuredContent + JSON text
    const okResult = await client.callTool({
      name: 'kaggle_status',
      arguments: { freshProbe: true }
    });
    assert.equal(okResult.isError, false);
    assert.equal((okResult.structuredContent as Record<string, unknown>).connected, true);

    // 2. Tool error returns structured error with code
    const errResult = await client.callTool({
      name: 'kaggle_fs_op',
      arguments: { action: 'delete', path: 'a.py' }
    });
    assert.equal(errResult.isError, true);
    assert.equal(
      ((errResult.structuredContent as { error: { code: string } }).error).code,
      'PERMISSION_DENIED'
    );

    // 3. Invalid arguments rejected by official Zod schema validation
    const invalidArgs = await client.callTool({
      name: 'kaggle_read_file',
      arguments: { path: 'a.py', startLine: 0 }
    });
    assert.equal(invalidArgs.isError, true);

    // 4. Unknown tool rejected by official McpServer
    const unknownTool = await client.callTool({
      name: 'kaggle_not_a_tool',
      arguments: {}
    });
    assert.equal(unknownTool.isError, true);

    // 5. New kaggle_job wait and kaggle_upload excludeGlobs params pass Zod validation
    const waitCall = await client.callTool({
      name: 'kaggle_job',
      arguments: { action: 'wait', jobId: 'job_123', timeoutSeconds: 60, pollIntervalSeconds: 3 }
    });
    assert.equal(waitCall.isError, false);

    const invalidWait = await client.callTool({
      name: 'kaggle_job',
      arguments: { action: 'wait', jobId: 'job_123', timeoutSeconds: 300 }
    });
    assert.equal(invalidWait.isError, true);

    const uploadWithExcludes = await client.callTool({
      name: 'kaggle_upload',
      arguments: { localPaths: ['ml'], excludeGlobs: ['ml/artifacts/', 'ml/cache/'], dryRun: true }
    });
    assert.equal(uploadWithExcludes.isError, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test('classifyAiToolError maps session errors and redacts Kaggle URL tokens and JWTs', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2Nzg5MCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const rawMessage = `GET https://kkb-production.jupyter-proxy.kaggle.net/k/secret-session-id/shortSecret/proxy/api/status?token=abc123 failed with ${jwt}`;
  const redacted = redactSensitiveUrls(rawMessage);
  assert.doesNotMatch(redacted, /secret-session-id/);
  assert.doesNotMatch(redacted, /abc123|shortSecret/);
  assert.doesNotMatch(redacted, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);

  const mapped = classifyAiToolError(new KaggleError('auth', rawMessage));
  assert.equal(mapped.code, 'SESSION_EXPIRED');
  assert.doesNotMatch(mapped.message, /secret-session-id/);
  assert.doesNotMatch(mapped.message, /abc123/);
});

test('createRichToolResult emits text + native MCP image content blocks with clean structuredContent', () => {
  const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const rich = createRichToolResult({ ok: true, returnedImageCount: 1 }, [
    { data: sampleBase64, mimeType: 'image/png' }
  ]);
  const res = formatToolSuccessResult(rich);
  assert.equal(res.isError, false);
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0].type, 'text');
  assert.deepEqual(res.content[1], {
    type: 'image',
    data: sampleBase64,
    mimeType: 'image/png'
  });
  assert.deepEqual(res.structuredContent, { ok: true, returnedImageCount: 1 });
});
