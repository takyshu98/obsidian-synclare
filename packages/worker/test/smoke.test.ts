import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { callWorker } from './helpers.js';

describe('smoke', () => {
  it('D1 migrations applied', async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).all<{ name: string }>();
    const names = results.map((r) => r.name);
    expect(names).toContain('vaults');
    expect(names).toContain('devices');
    expect(names).toContain('files');
    expect(names).toContain('file_versions');
  });

  it('worker responds to unknown route with 404', async () => {
    const res = await callWorker(new Request('https://test.local/unknown'));
    expect(res.status).toBe(404);
  });

  it('returns a structured 400 for a malformed percent-encoded path', async () => {
    const res = await callWorker(new Request('https://test.local/files/%'));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });
});
