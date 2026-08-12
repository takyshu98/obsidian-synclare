import type { FileChangedMessage } from '@synclare/shared';
import { describe, expect, it } from 'vitest';
import { adminHeaders, callWorker, createTestVaultAndDevice, deviceHeaders } from './helpers.js';

function waitForMessage(ws: WebSocket): Promise<FileChangedMessage> {
  return new Promise((resolve) => {
    ws.addEventListener(
      'message',
      (event) => {
        resolve(JSON.parse(event.data as string) as FileChangedMessage);
      },
      { once: true },
    );
  });
}

describe('WebSocket /ws', () => {
  it('rejects a connection with an invalid token', async () => {
    const res = await callWorker(
      new Request('https://test.local/ws?token=invalid-token', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(res.status).toBe(401);
  });

  it('broadcasts file_changed to other connected devices but not the originating device', async () => {
    const { vaultId, token: tokenA } = await createTestVaultAndDevice('ws-a');
    const deviceBRes = await callWorker(
      new Request('https://test.local/admin/devices', {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vaultId, name: 'device-ws-b' }),
      }),
    );
    const { token: tokenB } = (await deviceBRes.json()) as { token: string };

    const resA = await callWorker(
      new Request(`https://test.local/ws?token=${tokenA}`, { headers: { Upgrade: 'websocket' } }),
    );
    const resB = await callWorker(
      new Request(`https://test.local/ws?token=${tokenB}`, { headers: { Upgrade: 'websocket' } }),
    );
    expect(resA.status).toBe(101);
    expect(resB.status).toBe(101);

    const wsA = resA.webSocket;
    const wsB = resB.webSocket;
    if (!wsA || !wsB) throw new Error('expected webSocket on both responses');
    wsA.accept();
    wsB.accept();

    const aReceivedNothing = Promise.race([
      waitForMessage(wsA).then(() => 'message'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
    ]);
    const bMessage = waitForMessage(wsB);

    const putRes = await callWorker(
      new Request('https://test.local/files/ws-test.md', {
        method: 'PUT',
        headers: deviceHeaders(tokenA),
        body: 'hello from A',
      }),
    );
    const { fileId, versionId } = (await putRes.json()) as { fileId: string; versionId: string };

    const message = await bMessage;
    expect(message).toEqual({
      type: 'file_changed',
      fileId,
      path: 'ws-test.md',
      versionId,
      deviceId: expect.any(String),
      deletedAt: null,
    });

    expect(await aReceivedNothing).toBe('timeout');

    wsA.close();
    wsB.close();
  });
});
