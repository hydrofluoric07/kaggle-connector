import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

export const legalFiles = ['LICENSE', 'PRIVACY.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.txt'];

export function requireReleaseFiles(files) {
  for (const file of files) {
    if (!existsSync(file) || !readFileSync(file, 'utf8').trim()) {
      throw new Error('Missing or empty release file: ' + file);
    }
  }
}

export function parseVariant(argv = process.argv.slice(2), defaultVariant = 'market') {
  const idx = argv.indexOf('--variant');
  const raw = idx >= 0 ? argv[idx + 1] : undefined;
  if (raw === undefined) {
    if (argv.includes('--personal')) return 'personal';
    if (argv.includes('--market')) return 'market';
    return defaultVariant;
  }
  if (raw !== 'market' && raw !== 'personal') {
    throw new Error(`Invalid --variant value "${raw}". Expected "market" or "personal".`);
  }
  return raw;
}

/**
 * Transform markdown containing keep-alive markers:
 * - Block removal:
 *   <!-- keepalive:start -->
 *   ...personal-only lines...
 *   <!-- keepalive:end -->
 * - Inline alternative:
 *   <!-- keepalive:alt:MARKET_TEXT -->PERSONAL_TEXT<!-- /keepalive:alt -->
 */
export function transformKeepAliveMarkdown(content, variant) {
  let out = content;
  if (variant === 'market') {
    out = out.replace(
      /[ \t]*<!--\s*keepalive:start\s*-->[\s\S]*?<!--\s*keepalive:end\s*-->[ \t]*\r?\n?/g,
      ''
    );
    out = out.replace(
      /<!--\s*keepalive:alt:([\s\S]*?)\s*-->[\s\S]*?<!--\s*\/keepalive:alt\s*-->/g,
      '$1'
    );
  } else {
    out = out.replace(/[ \t]*<!--\s*keepalive:(?:start|end)\s*-->[ \t]*\r?\n?/g, '');
    out = out.replace(
      /<!--\s*keepalive:alt:[\s\S]*?\s*-->([\s\S]*?)<!--\s*\/keepalive:alt\s*-->/g,
      '$1'
    );
  }
  return out;
}

const AUDITABLE_EXTS = new Set(['.js', '.cjs', '.mjs', '.css', '.json', '.md', '.txt']);
const FORBIDDEN_PATTERN = /keepAlive|keep_alive|keepalive|claimPing|保活/i;

function sanitizeAllowedNetworkTerms(line) {
  return line
    .replace(/\bsetKeepAlive\b/g, '')
    .replace(/headers\["Proxy-Connection"\]\s*=\s*this\.keepAlive\s*\?\s*"Keep-Alive"\s*:\s*"close"/g, '')
    .replace(/headers\["Proxy-Connection"\]\s*=\s*"Keep-Alive"/g, '')
    .replace(/Proxy-Connection:\s*Keep-Alive/gi, '');
}

function collectFiles(rootDir, currentDir = rootDir, acc = []) {
  for (const entry of readdirSync(currentDir)) {
    const full = join(currentDir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(rootDir, full, acc);
    } else if (AUDITABLE_EXTS.has(extname(entry).toLowerCase())) {
      acc.push(full);
    }
  }
  return acc;
}

const privacyChecks = [
  ['local path', /(?:[a-z]:[\\/]+(?:users|develop|projects|workspace|repos|documents and settings)[\\/]+|\/(?:Users|home)\/[\w.-]+\/)/i],
  ['session URL', /\/k\/[\w-]+\/[\w.%-]{8,}\/proxy|[?&]token=[\w.%-]{12,}/i],
  ['credential', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|github_pat_[\w]{22,}|gh[pousr]_[\w]{30,}|AKIA[A-Z0-9]{16}/]
];

export function auditText(file, text, market = true) {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    for (const [kind, pattern] of privacyChecks) {
      if (pattern.test(line)) throw new Error(file + ':' + (index + 1) + ' (' + kind + ')');
    }
    if (market && FORBIDDEN_PATTERN.test(sanitizeAllowedNetworkTerms(line))) {
      throw new Error('Market bundle audit failed: ' + file + ':' + (index + 1) + ' (keep-alive)');
    }
  }
}

export function auditMarketStage(stageDir) {
  for (const file of collectFiles(stageDir)) {
    auditText(relative(stageDir, file), readFileSync(file, 'utf8'));
  }
}
