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

async function issueTicket(token: string): Promise<string> {
  const res = await callWorker(
    new Request('https://test.local/ws/ticket', {
      method: 'POST',
      headers: deviceHeaders(token),
    }),
  );
  const { ticket } = (await res.json()) as { ticket: string };
  return ticket;
}

describe('POST /ws/ticket', () => {
  it('requires authentication', async () => {
    const res = await callWorker(new Request('https://test.local/ws/ticket', { method: 'POST' }));
    expect(res.status).toBe(401);
  });

  it('issues a ticket for an authenticated device', async () => {
    const { token } = await createTestVaultAndDevice('ws-ticket-issue');
    const res = await callWorker(
      new Request('https://test.local/ws/ticket', {
        method: 'POST',
        headers: deviceHeaders(token),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ticket: string; expiresAt: string };
    expect(body.ticket).toBeTruthy();
    expect(body.expiresAt).toBeTruthy();
  });
});

describe('WebSocket /ws', () => {
  it('rejects a connection with no ticket', async () => {
    const res = await callWorker(
      new Request('https://test.local/ws', { headers: { Upgrade: 'websocket' } }),
    );
    expect(res.status).toBe(401);
  });

  it('rejects a connection with an invalid ticket', async () => {
    const res = await callWorker(
      new Request('https://test.local/ws?ticket=invalid-ticket', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(res.status).toBe(401);
  });

  it('does not consume the ticket on a non-upgrade request, so it can still be used to connect', async () => {
    const { token } = await createTestVaultAndDevice('ws-ticket-non-upgrade');
    const ticket = await issueTicket(token);

    const notUpgrade = await callWorker(new Request(`https://test.local/ws?ticket=${ticket}`));
    expect(notUpgrade.status).toBe(426);

    const upgrade = await callWorker(
      new Request(`https://test.local/ws?ticket=${ticket}`, { headers: { Upgrade: 'websocket' } }),
    );
    expect(upgrade.status).toBe(101);
    upgrade.webSocket?.accept();
    upgrade.webSocket?.close();
  });

  it('rejects reusing the same ticket twice', async () => {
    const { token } = await createTestVaultAndDevice('ws-ticket-reuse');
    const ticket = await issueTicket(token);

    const first = await callWorker(
      new Request(`https://test.local/ws?ticket=${ticket}`, { headers: { Upgrade: 'websocket' } }),
    );
    expect(first.status).toBe(101);
    first.webSocket?.accept();
    first.webSocket?.close();

    const second = await callWorker(
      new Request(`https://test.local/ws?ticket=${ticket}`, { headers: { Upgrade: 'websocket' } }),
    );
    expect(second.status).toBe(401);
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

    const ticketA = await issueTicket(tokenA);
    const ticketB = await issueTicket(tokenB);

    const resA = await callWorker(
      new Request(`https://test.local/ws?ticket=${ticketA}`, { headers: { Upgrade: 'websocket' } }),
    );
    const resB = await callWorker(
      new Request(`https://test.local/ws?ticket=${ticketB}`, { headers: { Upgrade: 'websocket' } }),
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
