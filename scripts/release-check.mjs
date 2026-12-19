import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { auditText, legalFiles } from './variant-utils.mjs';

// Git Bash puts GNU tar first on PATH. Windows bsdtar also reads ZIP-based VSIX files.
const tar = process.platform === 'win32'
  ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const base = pkg.name + '-' + pkg.version;
const repo = 'https://github.com/hydrofluoric07/kaggle-connector';
const docs = ['README.zh-CN.md', 'STANDALONE.md', ...legalFiles];
const images = ['docs/images/overview.png', 'docs/images/settings.png'];
const links = [
  ...docs.map(file => repo + '/blob/HEAD/' + file),
  ...images.map(file => repo + '/raw/HEAD/' + file)
];

function check(ok, file, reason) {
  if (!ok) throw new Error(file + ': ' + reason);
}

// Read individual members without extracting untrusted paths onto disk.
function inspect(file, personal) {
  const zip = file.endsWith('.vsix');
  const prefix = zip ? 'extension/' : 'package/';
  const unzip = zip && process.platform === 'linux';
  const run = (args) => execFileSync(unzip ? 'unzip' : tar, args,
    { maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const names = run([unzip ? '-Z1' : '-tf', file]).toString().trim().split(/\r?\n/);
  const entries = new Map();
  for (const name of names) {
    if (name.endsWith('/') || name === '[Content_Types].xml') continue;
    check(!entries.has(name), file, 'duplicate entry');
    const data = run([unzip ? '-p' : '-xOf', file, name]);
    entries.set(name, data);
    if (!name.endsWith('.png')) auditText(name, data.toString(), !personal);
  }
  function get(path) {
    const data = entries.get(prefix + path);
    check(data?.length, path, 'missing or empty');
    return data;
  }
  const manifest = JSON.parse(get('package.json'));
  const id = personal && zip ? 'local-dev.kaggle-connector-personal' : 'hydrofluoric07.kaggle-connector';
  check(manifest.version === pkg.version, file, 'incorrect version');
  check(zip ? manifest.publisher + '.' + manifest.name === id : manifest.name === pkg.name, file, 'incorrect identity');
  for (const path of legalFiles) {
    const data = get(zip && path === 'LICENSE' ? 'LICENSE.txt' : path);
    check(data.equals(readFileSync(path)), path, 'stale notice or policy');
  }
  for (const script of ['cli.js', 'mcp-stdio.js']) get((zip ? 'dist/' : '') + script);
  if (!zip) {
    get('README.md');
    return;
  }
  const xml = entries.get('extension.vsixmanifest')?.toString();
  check(xml?.includes('Version="' + pkg.version + '"') && xml.includes('<Icon>extension/media/icon.png</Icon>'), file, 'invalid VSIX manifest');
  check(manifest.icon === 'media/icon.png' && manifest.contributes.viewsContainers.activitybar[0].icon === 'media/icon.svg', file, 'icon references');
  const png = get(manifest.icon);
  check(png.toString('ascii',1,4) === 'PNG' && png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256, file, 'PNG dimensions');
  check(/viewBox="0 0 24 24"/.test(get('media/icon.svg')), file, 'SVG dimensions');
  for (const path of ['dist/extension.js', 'dist/webview.js', 'dist/webview.css', 'package.nls.json',
    'package.nls.zh-cn.json', 'README.zh-CN.md', 'STANDALONE.md', 'changelog.md']) get(path);
  for (const path of images) check(get(path).equals(readFileSync(path)), path, 'screenshot mismatch');
  const page = get('readme.md').toString();
  for (const link of links) check(page.includes(link), 'readme.md', 'missing link ' + link.split('/').pop());
}

if (process.argv.includes('--links')) {
  for (const link of links) {
    const res = await fetch(link, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    console.log(res.status, link);
    if (!res.ok) process.exitCode = 1;
  }
} else {
  for (const personal of [false, true]) {
    const stem = base + (personal ? '-personal' : '');
    if (personal && !existsSync(stem + '.vsix') && !existsSync(stem + '.tgz')) continue;
    for (const suffix of ['.vsix', '.tgz']) {
      inspect(stem + suffix, personal);
      console.log('Verified', stem + suffix);
    }
  }
}
