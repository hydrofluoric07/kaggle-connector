export function parseOptions(argv: string[]) {
  let workspace: string | undefined;
  let format: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      positional.push('--help');
      continue;
    }
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const key = arg.split('=')[0];
    const value = arg.includes('=') ? arg.slice(key.length + 1) : argv[++i];
    if (!value?.trim() || value.startsWith('--'))
      throw new Error('Missing option value. Check --workspace and --format.');
    if (key === '--workspace' && workspace === undefined) workspace = value;
    else if (key === '--format' && format === undefined) format = value;
    else throw new Error('Unknown or duplicate option. See --help.');
  }
  return { workspace, format, positional };
}
