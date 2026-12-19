import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GLOBAL_SERVER_URL_SECRET_KEY,
  LEGACY_SERVER_URL_SECRET_KEY,
  normalizeWorkspaceUri,
  resolveScopedRemoteDir,
  resolveWorkspaceScope,
  WORKSPACE_SERVER_URL_SECRET_PREFIX
} from '../src/core/workspaceScope';

test('normalizeWorkspaceUri normalizes Windows file paths case-insensitively and strips trailing slashes', () => {
  const a = normalizeWorkspaceUri(
    { scheme: 'file', fsPath: 'C:\\Develop\\Projects\\Demo\\', raw: 'file:///c%3A/Develop/Projects/Demo/' },
    'win32'
  );
  const b = normalizeWorkspaceUri(
    { scheme: 'file', fsPath: 'c:/develop/projects/demo', raw: 'file:///c%3A/develop/projects/demo' },
    'win32'
  );
  assert.equal(a, 'file:c:\\develop\\projects\\demo');
  assert.equal(a, b);

  assert.equal(
    normalizeWorkspaceUri({ scheme: 'file', fsPath: 'C:\\', raw: 'file:///c%3A/' }, 'win32'),
    'file:c:\\'
  );
});

test('normalizeWorkspaceUri preserves POSIX case and strips trailing slashes except root', () => {
  const a = normalizeWorkspaceUri(
    { scheme: 'file', fsPath: '/home/user/ProjA/', raw: 'file:///home/user/ProjA/' },
    'linux'
  );
  const b = normalizeWorkspaceUri(
    { scheme: 'file', fsPath: '/home/user/proja', raw: 'file:///home/user/proja' },
    'linux'
  );
  assert.equal(a, 'file:/home/user/ProjA');
  assert.notEqual(a, b);

  assert.equal(
    normalizeWorkspaceUri({ scheme: 'file', fsPath: '/', raw: 'file:///' }, 'linux'),
    'file:/'
  );
});

test('normalizeWorkspaceUri preserves authority for non-file remote URIs', () => {
  const hostA = normalizeWorkspaceUri(
    { scheme: 'vscode-remote', raw: 'vscode-remote://ssh-remote+hostA/workspace/app/' },
    'win32'
  );
  const hostB = normalizeWorkspaceUri(
    { scheme: 'vscode-remote', raw: 'vscode-remote://ssh-remote+hostB/workspace/app' },
    'win32'
  );
  const hostANoSlash = normalizeWorkspaceUri(
    { scheme: 'vscode-remote', raw: 'vscode-remote://ssh-remote+hostA/workspace/app' },
    'win32'
  );
  assert.equal(hostA, hostANoSlash);
  assert.notEqual(hostA, hostB);
});

test('resolveWorkspaceScope isolates different single-folder workspaces with deterministic keys', () => {
  const scopeA1 = resolveWorkspaceScope({
    platform: 'win32',
    workspaceFolders: [{ scheme: 'file', fsPath: 'C:\\Work\\ProjA\\', raw: 'file:///c%3A/Work/ProjA/' }]
  });
  const scopeA2 = resolveWorkspaceScope({
    platform: 'win32',
    workspaceFolders: [{ scheme: 'file', fsPath: 'c:/work/proja', raw: 'file:///c%3A/work/proja' }]
  });
  const scopeB = resolveWorkspaceScope({
    platform: 'win32',
    workspaceFolders: [{ scheme: 'file', fsPath: 'C:\\Work\\ProjB', raw: 'file:///c%3A/Work/ProjB' }]
  });

  assert.equal(scopeA1.kind, 'workspace');
  assert.ok(scopeA1.secretKey.startsWith(WORKSPACE_SERVER_URL_SECRET_PREFIX));
  assert.equal(scopeA1.hash.length, 16);
  assert.equal(scopeA1.secretKey, scopeA2.secretKey);
  assert.notEqual(scopeA1.secretKey, scopeB.secretKey);
  assert.notEqual(scopeA1.secretKey, LEGACY_SERVER_URL_SECRET_KEY);
  assert.notEqual(scopeA1.secretKey, GLOBAL_SERVER_URL_SECRET_KEY);
  assert.equal(scopeA1.label, 'ProjA');
});

test('resolveWorkspaceScope prefers saved workspaceFile so adding folders keeps the same key', () => {
  const workspaceFile = {
    scheme: 'file',
    fsPath: 'C:\\Work\\ml.code-workspace',
    raw: 'file:///c%3A/Work/ml.code-workspace'
  };
  const before = resolveWorkspaceScope({
    platform: 'win32',
    workspaceFile,
    workspaceFolders: [{ scheme: 'file', fsPath: 'C:\\Work\\ProjA', raw: 'file:///c%3A/Work/ProjA' }]
  });
  const after = resolveWorkspaceScope({
    platform: 'win32',
    workspaceFile,
    workspaceFolders: [
      { scheme: 'file', fsPath: 'C:\\Work\\ProjA', raw: 'file:///c%3A/Work/ProjA' },
      { scheme: 'file', fsPath: 'C:\\Work\\ProjB', raw: 'file:///c%3A/Work/ProjB' }
    ]
  });

  assert.equal(before.kind, 'workspace');
  assert.equal(before.secretKey, after.secretKey);
  assert.equal(before.label, 'ml.code-workspace');
});

test('resolveWorkspaceScope derives order-independent key for untitled multi-root workspaces', () => {
  const folderA = { scheme: 'file', fsPath: '/work/a', raw: 'file:///work/a' };
  const folderB = { scheme: 'file', fsPath: '/work/b', raw: 'file:///work/b' };

  const scopeAB = resolveWorkspaceScope({
    platform: 'linux',
    workspaceFile: { scheme: 'untitled', raw: 'untitled:1734000001' },
    workspaceFolders: [folderA, folderB]
  });
  const scopeBA = resolveWorkspaceScope({
    platform: 'linux',
    workspaceFile: { scheme: 'untitled', raw: 'untitled:1734999999' },
    workspaceFolders: [folderB, folderA]
  });
  const scopeOnlyA = resolveWorkspaceScope({
    platform: 'linux',
    workspaceFolders: [folderA]
  });

  assert.equal(scopeAB.kind, 'workspace');
  assert.equal(scopeAB.secretKey, scopeBA.secretKey);
  assert.notEqual(scopeAB.secretKey, scopeOnlyA.secretKey);
  assert.equal(scopeAB.label, 'a (+1)');
});

test('resolveWorkspaceScope returns global scope distinct from legacy key when no workspace is open', () => {
  const scope = resolveWorkspaceScope({ platform: 'win32' });
  assert.equal(scope.kind, 'global');
  assert.equal(scope.hash, 'global');
  assert.equal(scope.secretKey, GLOBAL_SERVER_URL_SECRET_KEY);
  assert.notEqual(scope.secretKey, LEGACY_SERVER_URL_SECRET_KEY);
});

test('resolveScopedRemoteDir isolates workspace settings from global settings', () => {
  // Workspace open: uses workspaceValue, never falls back to globalValue.
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: true,
      workspaceValue: 'proj_a',
      globalValue: 'global_dir'
    }),
    'proj_a'
  );
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: true,
      workspaceValue: undefined,
      workspaceFolderValue: 'folder_a',
      globalValue: 'global_dir'
    }),
    'folder_a'
  );
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: true,
      workspaceValue: undefined,
      workspaceFolderValue: undefined,
      globalValue: 'global_dir'
    }),
    ''
  );
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: true,
      workspaceValue: '',
      workspaceFolderValue: 'folder_a',
      globalValue: 'global_dir'
    }),
    ''
  );

  // No workspace open: uses globalValue.
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: false,
      workspaceValue: 'ignored',
      globalValue: 'global_dir'
    }),
    'global_dir'
  );
  assert.equal(
    resolveScopedRemoteDir({
      hasWorkspace: false,
      globalValue: undefined
    }),
    ''
  );
});
