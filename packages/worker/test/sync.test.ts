import { describe, expect, it } from 'vitest';
import { callWorker, createTestVaultAndDevice, deviceHeaders } from './helpers.js';

async function startSession(token: string): Promise<string> {
  const res = await callWorker(
    new Request('https://test.local/sync/bootstrap/start', {
      method: 'POST',
      headers: deviceHeaders(token),
    }),
  );
  const { sessionId } = (await res.json()) as { sessionId: string };
  return sessionId;
}

describe('sync/bootstrap API', () => {
  it('classifies a path missing on the server as localOnly', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-local-only');
    const sessionId = await startSession(token);

    const res = await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: [{ path: 'new-local.md', contentHash: 'deadbeef', size: 5 }],
        }),
      }),
    );
    const body = (await res.json()) as {
      localOnly: string[];
      conflicts: unknown[];
      matched: unknown[];
    };
    expect(body.localOnly).toEqual(['new-local.md']);
    expect(body.conflicts).toEqual([]);
    expect(body.matched).toEqual([]);
  });

  it('classifies matching hash as matched', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-matched');
    const putRes = await callWorker(
      new Request('https://test.local/files/existing.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'server content',
      }),
    );
    const {
      contentHash: serverHash,
      fileId,
      versionId,
    } = (await putRes.json()) as {
      contentHash: string;
      fileId: string;
      versionId: string;
    };

    const sessionId = await startSession(token);
    const res = await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: [{ path: 'existing.md', contentHash: serverHash, size: 14 }],
        }),
      }),
    );
    const body = (await res.json()) as {
      matched: Array<{ path: string; fileId: string; versionId: string }>;
    };
    expect(body.matched).toEqual([
      { path: 'existing.md', fileId, versionId, contentHash: serverHash },
    ]);
  });

  it('classifies a hash mismatch as a conflict', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-conflict');
    const putRes = await callWorker(
      new Request('https://test.local/files/existing.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'server content',
      }),
    );
    const { contentHash: serverHash, versionId } = (await putRes.json()) as {
      contentHash: string;
      versionId: string;
    };

    const sessionId = await startSession(token);
    const res = await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: [{ path: 'existing.md', contentHash: 'a-different-local-hash', size: 3 }],
        }),
      }),
    );
    const body = (await res.json()) as {
      conflicts: Array<{
        path: string;
        localContentHash: string;
        serverContentHash: string;
        serverVersionId: string;
      }>;
    };
    expect(body.conflicts).toEqual([
      {
        path: 'existing.md',
        localContentHash: 'a-different-local-hash',
        serverContentHash: serverHash,
        serverVersionId: versionId,
      },
    ]);
  });

  it('bootstrap/complete lists server-only files as toDownload and clears the session', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-complete');
    await callWorker(
      new Request('https://test.local/files/server-only.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'only on server',
      }),
    );

    const sessionId = await startSession(token);
    // クライアントは何も送らない（空Vault相当）。1件以上必須のスキーマ制約のため
    // 無関係の別ファイルを1件だけ送る。
    await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: [{ path: 'unrelated-local-file.md', contentHash: 'x', size: 1 }],
        }),
      }),
    );

    const completeRes = await callWorker(
      new Request('https://test.local/sync/bootstrap/complete', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId }),
      }),
    );
    const body = (await completeRes.json()) as {
      toDownload: Array<{ path: string }>;
      serverTime: string;
    };
    expect(body.toDownload.map((e) => e.path)).toEqual(['server-only.md']);
    expect(body.serverTime).toBeTruthy();
  });

  it('does not list a soft-deleted file in toDownload', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-deleted');
    await callWorker(
      new Request('https://test.local/files/deleted.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'gone',
      }),
    );
    await callWorker(
      new Request('https://test.local/files/deleted.md', {
        method: 'DELETE',
        headers: deviceHeaders(token),
      }),
    );

    const sessionId = await startSession(token);
    await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: [{ path: 'unrelated.md', contentHash: 'x', size: 1 }],
        }),
      }),
    );
    const completeRes = await callWorker(
      new Request('https://test.local/sync/bootstrap/complete', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId }),
      }),
    );
    const body = (await completeRes.json()) as { toDownload: Array<{ path: string }> };
    expect(body.toDownload.map((e) => e.path)).not.toContain('deleted.md');
  });
});

describe('sync/changes API', () => {
  it('requires a since query parameter', async () => {
    const { token } = await createTestVaultAndDevice('changes-missing-since');
    const res = await callWorker(
      new Request('https://test.local/sync/changes', { headers: deviceHeaders(token) }),
    );
    expect(res.status).toBe(400);
  });

  it('returns files updated after the given timestamp, and serverTime', async () => {
    const { token } = await createTestVaultAndDevice('changes-since');
    await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'a',
      }),
    );

    const farPast = '2000-01-01T00:00:00.000Z';
    const res = await callWorker(
      new Request(`https://test.local/sync/changes?since=${encodeURIComponent(farPast)}`, {
        headers: deviceHeaders(token),
      }),
    );
    const body = (await res.json()) as { files: Array<{ path: string }>; serverTime: string };
    expect(body.files.map((f) => f.path)).toContain('a.md');
    expect(body.serverTime).toBeTruthy();

    const farFuture = '2099-01-01T00:00:00.000Z';
    const emptyRes = await callWorker(
      new Request(`https://test.local/sync/changes?since=${encodeURIComponent(farFuture)}`, {
        headers: deviceHeaders(token),
      }),
    );
    const emptyBody = (await emptyRes.json()) as { files: unknown[] };
    expect(emptyBody.files).toEqual([]);
  });
});
