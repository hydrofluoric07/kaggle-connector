import type { JupyterClient } from './client';
import { shortError } from './core/errors';
import { t } from './core/i18n';

// Never publish a diagnostic probe to live connection listeners.
export async function checkConnection(
  client: Pick<JupyterClient, 'probeSession' | 'test' | 'dispose'>,
  dir: string, timeout: number
): Promise<{ kind: 'success' | 'warning' | 'error'; message: string }> {
  try {
    const probe = await client.probeSession(timeout);
    if (!probe.alive) throw probe.error;
    if (!dir) return { kind: 'warning', message: t('wv.testConnectedNoDir') };
    const { exists, path, writable } = await client.test(dir);
    if (!exists) return { kind: 'warning', message: t('wv.testConnectedDirMissing', { path }) };
    if (writable === false) return { kind: 'warning', message: t('ext.testConnReadOnly', { path }) };
    return { kind: 'success', message: t('wv.testConnectedSuccess', {
      path, writable: writable ? t('ext.writableSuffix') : ''
    }) };
  } catch (error) {
    return { kind: 'error', message: shortError(error) };
  } finally {
    await client.dispose();
  }
}
