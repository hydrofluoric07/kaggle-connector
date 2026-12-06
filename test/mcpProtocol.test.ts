import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AiToolError } from '../src/core/aiPolicy';
import { KaggleError } from '../src/core/errors';
import {
  classifyAiToolError,
  createKaggleMcpServer,
  KAGGLE_MCP_TOOL_SPECS,
  redactSensitiveUrls
} from '../src/core/mcpProtocol';

const SERVER_INFO = { name: 'kaggle-connector', version: '0.6.35' };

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
    assert.equal(list.tools.length, 12);

    const names = list.tools.map((t) => t.name);
    assert.ok(names.includes('kaggle_upload'));
    assert.ok(names.includes('kaggle_download'));
    assert.ok(names.includes('kaggle_edit_file'));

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
      if (name === 'kaggle_delete') {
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
      name: 'kaggle_delete',
      arguments: { path: 'a.py' }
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
  } finally {
    await client.close();
    await server.close();
  }
});

test('classifyAiToolError maps session errors and redacts Kaggle URL tokens and JWTs', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2Nzg5MCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const rawMessage = `GET https://kkb-production.jupyter-proxy.kaggle.net/k/secret-session-id/proxy/api/status?token=abc123 failed with ${jwt}`;
  const redacted = redactSensitiveUrls(rawMessage);
  assert.doesNotMatch(redacted, /secret-session-id/);
  assert.doesNotMatch(redacted, /abc123/);
  assert.doesNotMatch(redacted, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);

  const mapped = classifyAiToolError(new KaggleError('auth', rawMessage));
  assert.equal(mapped.code, 'SESSION_EXPIRED');
  assert.doesNotMatch(mapped.message, /secret-session-id/);
  assert.doesNotMatch(mapped.message, /abc123/);
});
