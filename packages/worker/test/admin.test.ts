import { describe, expect, it } from 'vitest';
import { adminHeaders, callWorker } from './helpers.js';

describe('admin API', () => {
  it('rejects vault creation without ADMIN_SECRET', async () => {
    const res = await callWorker(
      new Request('https://test.local/admin/vaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'MyVault' }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it('rejects vault creation with a wrong secret', async () => {
    const res = await callWorker(
      new Request('https://test.local/admin/vaults', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'MyVault' }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it('creates a vault', async () => {
    const res = await callWorker(
      new Request('https://test.local/admin/vaults', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: 'MyVault' }),
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { vaultId: string; name: string };
    expect(body.name).toBe('MyVault');
    expect(body.vaultId).toBeTruthy();
  });

  it('creates a device and issues a plaintext token', async () => {
    const vaultRes = await callWorker(
      new Request('https://test.local/admin/vaults', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: 'DeviceTestVault' }),
      }),
    );
    const { vaultId } = (await vaultRes.json()) as { vaultId: string };

    const deviceRes = await callWorker(
      new Request('https://test.local/admin/devices', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vaultId, name: 'MacBook' }),
      }),
    );
    expect(deviceRes.status).toBe(201);
    const body = (await deviceRes.json()) as { deviceId: string; vaultId: string; token: string };
    expect(body.vaultId).toBe(vaultId);
    expect(body.token).toMatch(/^sk_/);
  });

  it('rejects device creation for an unknown vault', async () => {
    const res = await callWorker(
      new Request('https://test.local/admin/devices', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vaultId: 'does-not-exist', name: 'Ghost' }),
      }),
    );
    expect(res.status).toBe(404);
  });

  it('revokes a device, and a revoked token can no longer authenticate', async () => {
    const vaultRes = await callWorker(
      new Request('https://test.local/admin/vaults', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: 'RevokeTestVault' }),
      }),
    );
    const { vaultId } = (await vaultRes.json()) as { vaultId: string };
    const deviceRes = await callWorker(
      new Request('https://test.local/admin/devices', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vaultId, name: 'ToRevoke' }),
      }),
    );
    const { deviceId, token } = (await deviceRes.json()) as { deviceId: string; token: string };

    const revokeRes = await callWorker(
      new Request(`https://test.local/admin/devices/${deviceId}/revoke`, {
        method: 'POST',
        headers: adminHeaders(),
      }),
    );
    expect(revokeRes.status).toBe(200);

    const secondRevoke = await callWorker(
      new Request(`https://test.local/admin/devices/${deviceId}/revoke`, {
        method: 'POST',
        headers: adminHeaders(),
      }),
    );
    expect(secondRevoke.status).toBe(404);

    const putAfterRevoke = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
        body: 'hello',
      }),
    );
    expect(putAfterRevoke.status).toBe(401);
  });
});
