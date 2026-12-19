import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_EXCLUDES,
  isExcluded,
  isSensitivePath,
  isSelectionExcluded,
  KAGGLE_IGNORE_FILENAME,
  loadWorkspaceKaggleIgnore,
  mergeExcludePatterns,
  normalizeExcludePattern,
  parseKaggleIgnore
} from '../src/core/exclude';
import { childRemoteBase, selectionRemoteBase } from '../src/core/paths';
import {
  contentsUrl,
  dirnameRemotePath,
  filesUrl,
  joinRemotePath,
  jupyterConnectionParts,
  jupyterServerId,
  kernelChannelsUrl,
  kernelUrl,
  kernelsUrl,
  kernelspecsUrl,
  normalizeRemotePath,
  normalizeServerUrl,
  sessionsUrl,
  statusUrl
} from '../src/core/url';
import { versionAtLeast } from '../src/core/version';

test('normalizeServerUrl keeps the Kaggle proxy path and token query', () => {
  assert.equal(
    normalizeServerUrl('https://host/k/123/token/proxy/'),
    'https://host/k/123/token/proxy'
  );
  assert.equal(
    normalizeServerUrl('https://host/proxy/?token=abc'),
    'https://host/proxy?token=abc'
  );
  assert.equal(normalizeServerUrl('host/proxy'), 'https://host/proxy');
  assert.equal(
    normalizeServerUrl('http://localhost:8888/lab?token=abc'),
    'http://localhost:8888?token=abc'
  );
  assert.equal(
    normalizeServerUrl('https://jupyter.example.com/user/me/tree'),
    'https://jupyter.example.com/user/me'
  );
  assert.throws(() => normalizeServerUrl('   '), /cannot be empty/i);
});

test('jupyterConnectionParts strips the query and keeps the path', () => {
  assert.deepEqual(jupyterConnectionParts('https://host/k/123/jwt/proxy'), {
    baseUrl: 'https://host/k/123/jwt/proxy',
    token: undefined
  });
  assert.deepEqual(jupyterConnectionParts('https://host/proxy/?token=abc'), {
    baseUrl: 'https://host/proxy',
    token: 'abc'
  });
  assert.deepEqual(jupyterConnectionParts('http://localhost:8888/lab?token=abc'), {
    baseUrl: 'http://localhost:8888',
    token: 'abc'
  });
  assert.deepEqual(jupyterConnectionParts('https://host/proxy?token='), {
    baseUrl: 'https://host/proxy',
    token: undefined
  });
});

test('jupyterServerId derives stable, deterministic IDs that change with URL and token', () => {
  const parts1 = jupyterConnectionParts('https://host/k/123/token/proxy/');
  const parts1Slash = jupyterConnectionParts('https://host/k/123/token/proxy');
  const id1 = jupyterServerId(parts1);
  const id1Slash = jupyterServerId(parts1Slash);
  assert.equal(id1, id1Slash);
  assert.match(id1, /^kaggle-[0-9a-f]{12}$/);
  assert.equal(id1.length, 19);

  // Different baseUrl -> different id
  const parts2 = jupyterConnectionParts('https://host/k/456/token/proxy');
  assert.notEqual(jupyterServerId(parts2), id1);

  // Different token query -> different id
  const partsWithTokenA = jupyterConnectionParts('https://host/proxy?token=tokenA');
  const partsWithTokenB = jupyterConnectionParts('https://host/proxy?token=tokenB');
  assert.notEqual(jupyterServerId(partsWithTokenA), jupyterServerId(partsWithTokenB));
  assert.equal(
    jupyterServerId(partsWithTokenA),
    jupyterServerId(jupyterConnectionParts('https://host/proxy/?token=tokenA'))
  );

  // Empty/absent token distinction
  const partsNoToken = jupyterConnectionParts('https://host/proxy');
  assert.notEqual(jupyterServerId(partsWithTokenA), jupyterServerId(partsNoToken));
});

test('versionAtLeast compares major and minor versions', () => {
  assert.equal(versionAtLeast('2025.9.1', 2025, 0), true);
  assert.equal(versionAtLeast('2025.0.0', 2025, 0), true);
  assert.equal(versionAtLeast('2026.1.0', 2025, 0), true);
  assert.equal(versionAtLeast('2024.11.0', 2025, 0), false);
  assert.equal(versionAtLeast('2025.0.0-insider', 2025, 0), true);
  assert.equal(versionAtLeast('', 2025, 0), false);
});

test('contentsUrl encodes each path segment and preserves the query', () => {
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'news_recommender/src/a b.py'),
    'https://host/k/123/proxy/api/contents/news_recommender/src/a%20b.py'
  );
  assert.equal(
    contentsUrl('https://host/proxy?token=abc', ''),
    'https://host/proxy/api/contents?token=abc'
  );
});

test('contentsUrl escapes Jupyter reserved checkpoints and trust route segments', () => {
  assert.equal(
    contentsUrl('https://host/proxy?token=abc', 'checkpoints'),
    'https://host/proxy/api/contents/%63heckpoints?token=abc'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%63heckpoints'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/epoch_10'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%63heckpoints/epoch_10'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/best-model'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%63heckpoints/best-model'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/checkpoints'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%63heckpoints/%63heckpoints'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/trust'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%63heckpoints/%74rust'
  );
  assert.equal(
    contentsUrl('https://host/proxy?token=abc', 'trust'),
    'https://host/proxy/api/contents/%74rust?token=abc'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/trust'),
    'https://host/k/123/proxy/api/contents/runs/exp1/%74rust'
  );
  // Non-conflicting paths under checkpoints stay unchanged.
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/fold_0.pt'),
    'https://host/k/123/proxy/api/contents/runs/exp1/checkpoints/fold_0.pt'
  );
  assert.equal(
    contentsUrl('https://host/k/123/proxy', 'runs/exp1/checkpoints/sub/weights.pt'),
    'https://host/k/123/proxy/api/contents/runs/exp1/checkpoints/sub/weights.pt'
  );
});

test('statusUrl appends /api/status and preserves the token query', () => {
  assert.equal(
    statusUrl('https://host/k/123/token/proxy'),
    'https://host/k/123/token/proxy/api/status'
  );
  assert.equal(
    statusUrl('https://host/proxy?token=abc'),
    'https://host/proxy/api/status?token=abc'
  );
});

test('kernelsUrl appends /api/kernels and preserves the token query', () => {
  assert.equal(
    kernelsUrl('https://host/k/123/token/proxy'),
    'https://host/k/123/token/proxy/api/kernels'
  );
  assert.equal(
    kernelsUrl('https://host/proxy?token=abc'),
    'https://host/proxy/api/kernels?token=abc'
  );
  assert.equal(
    kernelspecsUrl('https://host/proxy?token=abc'),
    'https://host/proxy/api/kernelspecs?token=abc'
  );
  assert.equal(
    kernelUrl('https://host/proxy?token=abc', 'k/1'),
    'https://host/proxy/api/kernels/k%2F1?token=abc'
  );
  assert.equal(
    kernelChannelsUrl('https://host/proxy?token=abc', 'k/1'),
    'https://host/proxy/api/kernels/k%2F1/channels?token=abc'
  );
  assert.equal(
    sessionsUrl('https://host/k/123/token/proxy'),
    'https://host/k/123/token/proxy/api/sessions'
  );
  assert.equal(
    sessionsUrl('https://host/proxy?token=abc'),
    'https://host/proxy/api/sessions?token=abc'
  );
});

test('filesUrl appends /files and preserves the token query', () => {
  assert.equal(
    filesUrl(
      'https://host/k/123/token/proxy',
      'news_recommender/models/itemcf_recall.py'
    ),
    'https://host/k/123/token/proxy/files/news_recommender/models/itemcf_recall.py'
  );
  assert.equal(
    filesUrl('https://host/proxy?token=abc', 'a b.py'),
    'https://host/proxy/files/a%20b.py?token=abc'
  );
});

test('normalizeRemotePath rejects traversal and normalizes separators', () => {
  assert.equal(normalizeRemotePath('/a//b/./c/'), 'a/b/c');
  assert.equal(normalizeRemotePath('a\\b\\c'), 'a/b/c');
  assert.equal(normalizeRemotePath(''), '');
  assert.throws(() => normalizeRemotePath('a/../b'), /cannot contain "\.\."/i);
});

test('joinRemotePath and dirnameRemotePath', () => {
  assert.equal(joinRemotePath('news_recommender', ''), 'news_recommender');
  assert.equal(joinRemotePath('news_recommender', 'src', 'a.py'), 'news_recommender/src/a.py');
  assert.equal(dirnameRemotePath('news_recommender/src/a.py'), 'news_recommender/src');
  assert.equal(dirnameRemotePath('a.py'), '');
});

test('selectionRemoteBase honors workspaceRelative and basename modes', () => {
  const workspace = path.resolve('workspace');
  const file = path.join(workspace, 'src', 'model', 'train.py');
  const folder = path.join(workspace, 'src', 'model');

  assert.equal(
    selectionRemoteBase({
      localPath: file,
      isDirectory: false,
      workspaceRoot: workspace,
      mode: 'workspaceRelative'
    }),
    'src/model/train.py'
  );
  assert.equal(
    selectionRemoteBase({
      localPath: file,
      isDirectory: false,
      workspaceRoot: workspace,
      mode: 'basename'
    }),
    'train.py'
  );
  assert.equal(
    selectionRemoteBase({
      localPath: workspace,
      isDirectory: true,
      workspaceRoot: workspace,
      mode: 'workspaceRelative'
    }),
    ''
  );
  assert.equal(
    selectionRemoteBase({
      localPath: folder,
      isDirectory: true,
      workspaceRoot: workspace,
      mode: 'basename'
    }),
    'model'
  );
  assert.equal(childRemoteBase('src/model', folder, file), 'src/model/train.py');
});

test('default excludes cover common generated folders', () => {
  assert.equal(isExcluded('.git/config', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('node_modules/react/index.js', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('src/__pycache__/module.pyc', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('src/.ipynb_checkpoints/test-checkpoint.ipynb', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('data/raw.csv', DEFAULT_EXCLUDES), false);
  assert.equal(isExcluded('node_modules', DEFAULT_EXCLUDES, true), true);
});

test('normalizeExcludePattern, parseKaggleIgnore, mergeExcludePatterns and loadWorkspaceKaggleIgnore', async () => {
  assert.equal(normalizeExcludePattern('ml/artifacts/'), 'ml/artifacts/**');
  assert.equal(normalizeExcludePattern('/ml/artifacts/'), 'ml/artifacts/**');
  assert.equal(normalizeExcludePattern('cache/'), '**/cache/**');
  assert.equal(normalizeExcludePattern('/cache/'), 'cache/**');
  assert.equal(normalizeExcludePattern('ml\\cache\\'), 'ml/cache/**');
  assert.equal(normalizeExcludePattern('   '), undefined);

  const parsed = parseKaggleIgnore([
    '# comment line',
    '',
    'ml/artifacts/',
    'cache/',
    '/local_tmp/',
    '*.ckpt'
  ].join('\n'));
  assert.deepEqual(parsed, ['ml/artifacts/**', '**/cache/**', 'local_tmp/**', '*.ckpt']);

  // Directory pruning and anchored vs unanchored rules
  assert.equal(isExcluded('ml/artifacts', parsed, true), true);
  assert.equal(isExcluded('ml/artifacts/run1/a.pt', parsed, false), true);
  assert.equal(isExcluded('other/ml/artifacts', parsed, true), false);
  assert.equal(isExcluded('cache', parsed, true), true);
  assert.equal(isExcluded('ml/cache', parsed, true), true);
  assert.equal(isExcluded('local_tmp', parsed, true), true);
  assert.equal(isExcluded('ml/local_tmp', parsed, true), false);
  assert.equal(isExcluded('ml/weights.ckpt', parsed, false), true);
  assert.equal(isExcluded('ml/train.py', parsed, false), false);

  // Deduplication in mergeExcludePatterns
  assert.deepEqual(
    mergeExcludePatterns(['ml/artifacts/', '*.pt'], ['ml/artifacts/**', 'cache/']),
    ['ml/artifacts/**', '*.pt', '**/cache/**']
  );

  // loadWorkspaceKaggleIgnore reads existing file and returns [] when absent
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-ignore-'));
  try {
    assert.deepEqual(await loadWorkspaceKaggleIgnore(tmpDir), []);
    await fs.writeFile(
      path.join(tmpDir, KAGGLE_IGNORE_FILENAME),
      '# ignore artifacts\nml/artifacts/\n*.log\n',
      'utf8'
    );
    assert.deepEqual(await loadWorkspaceKaggleIgnore(tmpDir), ['ml/artifacts/**', '*.log']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('upload exclusions cover explicit and nested sensitive paths on both separators', async () => {
  const manifest = JSON.parse(await fs.readFile('package.json', 'utf8'));
  assert.deepEqual(manifest.contributes.configuration.properties['kaggleConnector.exclude'].default, DEFAULT_EXCLUDES);
  for (const name of [
    '.env', '.env.example', '.env.local', '.kaggle/account', 'kaggle.json', '.aws/credentials',
    '.ssh/config', '.npmrc', '.pypirc', 'server.pem', 'token.key', 'id_rsa', 'id_ed25519',
    '.kaggle-connector/config.json'
  ]) {
    for (const file of [name, '模型/' + name, ('模型/' + name).replaceAll('/', '\\')]) {
      assert.ok(isSelectionExcluded(file, DEFAULT_EXCLUDES, false), file);
    }
  }
  assert.ok(isSelectionExcluded('.ssh', DEFAULT_EXCLUDES, true));
  assert.ok(isSelectionExcluded('data/private/file.txt', ['private'], false));
  assert.equal(isSelectionExcluded('模型/env.example', DEFAULT_EXCLUDES, false), false);
});

test('sensitive paths retain ancestors even outside the workspace', () => {
  for (const file of ['C:\\项目\\.AWS\\credentials', '/tmp/.SSH/config', '/x/.env.EXAMPLE', '/a/a.KEY', '/b/.KAGGLE/sub/a']) {
    assert.equal(isSensitivePath(file), true);
  }
  assert.equal(isSensitivePath('/tmp/.aws-example/config'), false);
});
