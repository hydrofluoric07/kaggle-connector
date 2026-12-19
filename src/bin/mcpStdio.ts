import { setLocale } from '../core/i18n';
import { parseOptions } from './args';
import { startMcp } from './stdio';

setLocale('en');

async function main() {
  const args = parseOptions(process.argv.slice(2));
  if (args.positional.length || args.format)
    throw new Error('Usage: node mcp-stdio.js [--workspace <project path>]');
  await startMcp(args.workspace);
}
void main().catch((error) => {
  process.stderr.write(String(error.message) + '\n');
  process.exit(1);
});
