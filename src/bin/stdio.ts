import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { version } from '../../package.json';
import { AiToolError } from '../core/aiPolicy';
import { setLocale } from '../core/i18n';
import { createKaggleMcpServer } from '../core/mcpProtocol';
import { ProjectRuntime } from '../core/runtime';
import { Projects } from '../core/projects';

export async function startMcp(workspace?: string) {
  setLocale('en');
  const store = new Projects();
  let runtime: ProjectRuntime | undefined;
  let failure = '';
  try {
    const project = await store.resolve(workspace);
    await store.ensureIndexEntry(project.id).catch(() => undefined);
    runtime = new ProjectRuntime(store, project);
  } catch (e) {
    failure = e instanceof Error ? e.message : 'Unable to resolve project.';
  }
  const server = createKaggleMcpServer({
    serverInfo: { name: 'kaggle-connector', version },
    executeTool: async (name, args, signal) => {
      if (!runtime) {
        throw new AiToolError('NOT_CONNECTED', failure + ' Confirm the project and restart MCP.');
      }
      return runtime.execute(name, args, signal);
    }
  });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await runtime?.dispose().catch(() => undefined);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await server.connect(new StdioServerTransport());
}
