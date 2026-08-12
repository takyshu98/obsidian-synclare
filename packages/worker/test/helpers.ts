import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import worker from '../src/index.js';

export async function callWorker(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export function adminHeaders(extra?: Record<string, string>): Record<string, string> {
  return { Authorization: `Bearer ${env.ADMIN_SECRET}`, ...extra };
}

export function deviceHeaders(
  token: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

export interface TestVaultDevice {
  vaultId: string;
  deviceId: string;
  token: string;
}

/** テストごとに一意なVault+Deviceを作成する（テスト間の状態衝突を避けるため）。 */
export async function createTestVaultAndDevice(label: string): Promise<TestVaultDevice> {
  const uniqueLabel = `${label}-${crypto.randomUUID()}`;

  const vaultRes = await callWorker(
    new Request('https://test.local/admin/vaults', {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name: `vault-${uniqueLabel}` }),
    }),
  );
  const { vaultId } = (await vaultRes.json()) as { vaultId: string };

  const deviceRes = await callWorker(
    new Request('https://test.local/admin/devices', {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ vaultId, name: `device-${uniqueLabel}` }),
    }),
  );
  const { deviceId, token } = (await deviceRes.json()) as { deviceId: string; token: string };

  return { vaultId, deviceId, token };
}
