import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { t } from './i18n';

export interface CredentialVault {
  seal(id: string, url: string): Promise<string>;
  open(id: string, ciphertext: string): Promise<string>;
}

// Remove the migration source first so a failed clear can be retried safely.
export async function clearProjectCredentials(
  scope: { hash: string; secretKey: string },
  revision: string,
  current: () => { id: string; revision: string; sealed?: string },
  removeLegacy: (key: string) => PromiseLike<void>,
  clearCore: () => Promise<unknown>
): Promise<void> {
  function checkedProject() {
    const project = current();
    if (project.id !== scope.hash || project.revision !== revision) {
      throw new Error(t('store.configChangedRetry'));
    }
    return project;
  }
  checkedProject();
  await removeLegacy(scope.secretKey);
  if (checkedProject().sealed) await clearCore();
}

// Neither URLs nor encryption keys are passed in argv, environment variables or errors.
function pipe(file: string, args: string[], input = '', env = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 30000
    });
    let out = '';
    const fail = () =>
      reject(new Error(t('cred.unavailable')));
    child.stdout.setEncoding('utf8').on('data', (s) => {
      out += s;
    });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(out.trim());
      else if (signal === 'SIGTERM' || child.killed) reject(new Error(t('cred.timeout')));
      else fail();
    });
    child.stdin.end(input);
  });
}

async function dpapi(id: string, input: string, encrypt: boolean): Promise<string> {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const exe = path.join(
    root,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const command = [
    "$ErrorActionPreference='Stop'",
    // Avoid PowerShell module discovery in a minimal MCP stdio environment.
    '[void][Reflection.Assembly]::Load("System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a")',
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope=[Text.Encoding]::ASCII.GetBytes("' + Buffer.from(id).toString('hex') + '")',
    '$result=[Security.Cryptography.ProtectedData]::' +
      (encrypt ? 'Protect' : 'Unprotect') +
      '($data,$scope,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Write([Convert]::ToBase64String($result))'
  ].join(';');
  const result = await pipe(
    exe,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    input,
    { ...process.env, windir: process.env.windir || root, TMP: process.env.TMP || process.env.TEMP }
  );
  if (!result) throw new Error(t('cred.winFailed'));
  return result;
}

// One random wrapping key per local installation on macOS and Linux.
async function keyFor(id: string, create: boolean): Promise<Buffer> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error(t('cred.invalidId'));
  const service = 'kaggle-connector';
  const mac = process.platform === 'darwin';
  const read = () =>
    mac
      ? pipe('/usr/bin/security', ['find-generic-password', '-a', id, '-s', service, '-w'])
      : pipe('/usr/bin/secret-tool', ['lookup', 'application', service, 'id', id]);
  if (create) {
    const secret = randomBytes(32).toString('hex');
    if (mac) {
      await pipe(
        '/usr/bin/security',
        ['-i'],
        'add-generic-password -a ' + id + ' -s ' + service + ' -w ' + secret + '\n'
      );
    } else {
      await pipe(
        '/usr/bin/secret-tool',
        ['store', '--label=Kaggle Connector', 'application', service, 'id', id],
        secret
      );
    }
  }
  const saved = await read();
  if (!/^[a-f0-9]{64}$/.test(saved)) throw new Error(t('cred.readFailed'));
  return Buffer.from(saved, 'hex');
}

function splitKeyScope(id: string): [string, string] {
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) {
    throw new Error(t('cred.invalidScope'));
  }
  return [id.slice(0, slash), id.slice(slash + 1)];
}

export const systemVault: CredentialVault = {
  async seal(id, url) {
    if (process.platform === 'win32') {
      return 'dpapi:' + (await dpapi(id, Buffer.from(url).toString('base64'), true));
    }
    const [keyId, scope] = splitKeyScope(id);
    const key = await keyFor(keyId, false);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scope));
    const data = Buffer.concat([cipher.update(url, 'utf8'), cipher.final()]);
    return 'aes:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  },
  async open(id, value) {
    if (process.platform === 'win32' && value.startsWith('dpapi:')) {
      return Buffer.from(await dpapi(id, value.slice(6), false), 'base64').toString('utf8');
    }
    if (!value.startsWith('aes:')) throw new Error(t('cred.unsupportedFormat'));
    const [keyId, scope] = splitKeyScope(id);
    const data = Buffer.from(value.slice(4), 'base64');
    const cipher = createDecipheriv(
      'aes-256-gcm',
      await keyFor(keyId, false),
      data.subarray(0, 12)
    );
    cipher.setAAD(Buffer.from(scope));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
  }
};

export async function provisionKey(id: string): Promise<void> {
  if (process.platform !== 'win32') await keyFor(id, true);
}
