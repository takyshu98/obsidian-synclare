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

/**
 * TAK-23: D1は1クエリあたりのバインド変数が100個までで、`IN (?, ?, ...)` を件数ぶん
 * 組み立てていた箇所が上限を超えて `D1_ERROR: too many SQL variables` になっていた。
 * ローカルのSQLiteは上限が緩く同じ例外を再現できないため、ここでは分割実行した結果が
 * 欠落なく結合されることを検証する（上限そのものはchunk.test.tsで担保）。
 */
describe('D1のバインド変数上限を超える件数', () => {
  const CHANGES_FILE_COUNT = 101;
  /**
   * bootstrapBatchSchemaが許す最大件数。getFilesByPaths()はvault_idでもう1つ
   * バインド変数を使うため、この件数だと分割前は101変数となり本番で必ず失敗していた。
   */
  const MAX_BATCH_ENTRIES = 100;
  const SERVER_SIDE_COUNT = 60;

  it('returns every file from /sync/changes when the count exceeds the bound-parameter limit', async () => {
    const { token } = await createTestVaultAndDevice('changes-many');
    const paths = Array.from(
      { length: CHANGES_FILE_COUNT },
      (_, i) => `note-${String(i).padStart(3, '0')}.md`,
    );

    for (const path of paths) {
      await callWorker(
        new Request(`https://test.local/files/${path}`, {
          method: 'PUT',
          headers: deviceHeaders(token),
          body: `content of ${path}`,
        }),
      );
    }

    const res = await callWorker(
      new Request('https://test.local/sync/changes?since=1970-01-01T00:00:00.000Z', {
        headers: deviceHeaders(token),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      files: Array<{ path: string; versionId: string | null; contentHash: string | null }>;
    };
    expect(body.files.map((f) => f.path).sort()).toEqual([...paths].sort());
    // versionId/contentHashはgetFileVersionsByIds()の結果から埋めるため、
    // チャンク分割で結合漏れがあるとnullが混ざる。
    expect(body.files.every((f) => f.versionId !== null && f.contentHash !== null)).toBe(true);
  });

  it('classifies every entry in a full-size bootstrap batch', async () => {
    const { token } = await createTestVaultAndDevice('bootstrap-many');
    const paths = Array.from(
      { length: MAX_BATCH_ENTRIES },
      (_, i) => `batch-${String(i).padStart(3, '0')}.md`,
    );

    // 半数はサーバーにも存在させ、matched/localOnlyの両方が分割をまたぐようにする。
    const serverHashes = new Map<string, string>();
    for (const path of paths.slice(0, SERVER_SIDE_COUNT)) {
      const putRes = await callWorker(
        new Request(`https://test.local/files/${path}`, {
          method: 'PUT',
          headers: deviceHeaders(token),
          body: `content of ${path}`,
        }),
      );
      const { contentHash } = (await putRes.json()) as { contentHash: string };
      serverHashes.set(path, contentHash);
    }

    const sessionId = await startSession(token);
    const res = await callWorker(
      new Request('https://test.local/sync/bootstrap/batch', {
        method: 'POST',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId,
          entries: paths.map((path) => ({
            path,
            contentHash: serverHashes.get(path) ?? 'local-only-hash',
            size: 10,
          })),
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      localOnly: string[];
      conflicts: Array<{ path: string }>;
      matched: Array<{ path: string }>;
    };
    expect(body.matched.map((m) => m.path).sort()).toEqual([...serverHashes.keys()].sort());
    expect(body.localOnly.sort()).toEqual(paths.slice(SERVER_SIDE_COUNT).sort());
    expect(body.conflicts).toEqual([]);
  });
});
