import { HEADER_EXPECTED_VERSION_ID, HEADER_VERSION_ID } from '@synclare/shared';
import { describe, expect, it } from 'vitest';
import { callWorker, createTestVaultAndDevice, deviceHeaders } from './helpers.js';

describe('files API', () => {
  it('PUT creates a new file and GET returns its content', async () => {
    const { token } = await createTestVaultAndDevice('put-get');

    const putRes = await callWorker(
      new Request('https://test.local/files/notes/hello.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: '# Hello World',
      }),
    );
    expect(putRes.status).toBe(201);
    const putBody = (await putRes.json()) as { fileId: string; versionId: string };

    const getRes = await callWorker(
      new Request('https://test.local/files/notes/hello.md', {
        headers: deviceHeaders(token),
      }),
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('# Hello World');
    expect(getRes.headers.get(HEADER_VERSION_ID)).toBe(putBody.versionId);
  });

  it('GET on a non-existent file returns 404', async () => {
    const { token } = await createTestVaultAndDevice('get-404');
    const res = await callWorker(
      new Request('https://test.local/files/missing.md', { headers: deviceHeaders(token) }),
    );
    expect(res.status).toBe(404);
  });

  it('PUT without X-Expected-Version-Id on an existing file returns 409', async () => {
    const { token } = await createTestVaultAndDevice('conflict');
    await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'v1',
      }),
    );

    const res = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'v2 without expected version',
      }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; currentVersionId: string };
    expect(body.error).toBe('version_conflict');
    expect(body.currentVersionId).toBeTruthy();
  });

  it('PUT with the correct X-Expected-Version-Id succeeds and creates a new version', async () => {
    const { token } = await createTestVaultAndDevice('versioned-put');
    const first = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'v1',
      }),
    );
    const { versionId: v1 } = (await first.json()) as { versionId: string };

    const second = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token, { [HEADER_EXPECTED_VERSION_ID]: v1 }),
        body: 'v2',
      }),
    );
    expect(second.status).toBe(201);
    const { versionId: v2 } = (await second.json()) as { versionId: string };
    expect(v2).not.toBe(v1);

    const getRes = await callWorker(
      new Request('https://test.local/files/a.md', { headers: deviceHeaders(token) }),
    );
    expect(await getRes.text()).toBe('v2');
  });

  it('DELETE soft-deletes a file; subsequent GET returns 404', async () => {
    const { token } = await createTestVaultAndDevice('delete');
    await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'content',
      }),
    );

    const deleteRes = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'DELETE',
        headers: deviceHeaders(token),
      }),
    );
    expect(deleteRes.status).toBe(200);
    const body = (await deleteRes.json()) as { ok: boolean; deletedAt: string };
    expect(body.ok).toBe(true);
    expect(body.deletedAt).toBeTruthy();

    const getRes = await callWorker(
      new Request('https://test.local/files/a.md', { headers: deviceHeaders(token) }),
    );
    expect(getRes.status).toBe(404);
  });

  it('PATCH renames a file, preserving the same fileId', async () => {
    const { token } = await createTestVaultAndDevice('rename');
    const putRes = await callWorker(
      new Request('https://test.local/files/old.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'content',
      }),
    );
    const { fileId } = (await putRes.json()) as { fileId: string };

    const renameRes = await callWorker(
      new Request('https://test.local/files/old.md', {
        method: 'PATCH',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ newPath: 'new.md' }),
      }),
    );
    expect(renameRes.status).toBe(200);
    const renameBody = (await renameRes.json()) as { fileId: string; path: string };
    expect(renameBody.fileId).toBe(fileId);
    expect(renameBody.path).toBe('new.md');

    const oldGet = await callWorker(
      new Request('https://test.local/files/old.md', { headers: deviceHeaders(token) }),
    );
    expect(oldGet.status).toBe(404);

    const newGet = await callWorker(
      new Request('https://test.local/files/new.md', { headers: deviceHeaders(token) }),
    );
    expect(newGet.status).toBe(200);
    expect(await newGet.text()).toBe('content');
  });

  it('PATCH rename fails with 409 when the destination path already exists', async () => {
    const { token } = await createTestVaultAndDevice('rename-conflict');
    await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'a',
      }),
    );
    await callWorker(
      new Request('https://test.local/files/b.md', {
        method: 'PUT',
        headers: deviceHeaders(token),
        body: 'b',
      }),
    );

    const res = await callWorker(
      new Request('https://test.local/files/a.md', {
        method: 'PATCH',
        headers: deviceHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ newPath: 'b.md' }),
      }),
    );
    expect(res.status).toBe(409);
  });

  it('keeps only the most recent 20 versions per file (3.4節)', async () => {
    const { token } = await createTestVaultAndDevice('gc');
    let expectedVersionId: string | null = null;

    for (let i = 0; i < 25; i++) {
      const headers = expectedVersionId
        ? deviceHeaders(token, { [HEADER_EXPECTED_VERSION_ID]: expectedVersionId })
        : deviceHeaders(token);
      const res = await callWorker(
        new Request('https://test.local/files/gc.md', { method: 'PUT', headers, body: `v${i}` }),
      );
      const body = (await res.json()) as { versionId: string; fileId: string };
      expectedVersionId = body.versionId;
    }

    const finalRes = await callWorker(
      new Request('https://test.local/files/gc.md', { headers: deviceHeaders(token) }),
    );
    const fileId = finalRes.headers.get('X-File-Id');
    expect(fileId).toBeTruthy();

    const { env } = await import('cloudflare:workers');
    const { results } = await env.DB.prepare(
      'SELECT COUNT(*) as cnt FROM file_versions WHERE file_id = ?',
    )
      .bind(fileId)
      .all<{ cnt: number }>();
    expect(results[0]?.cnt).toBe(20);
  });
});
