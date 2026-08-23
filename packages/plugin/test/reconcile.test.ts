import { describe, expect, it } from 'vitest';
import { classifyDivergence } from '../src/sync/reconcile.js';

const LOCAL = 'hash-local';
const SERVER = 'hash-server';
const BASE = 'hash-base';

describe('classifyDivergence', () => {
  it('returns in-sync when local and server contents match', () => {
    expect(classifyDivergence({ localHash: LOCAL, serverHash: LOCAL, baseHash: BASE })).toBe(
      'in-sync',
    );
  });

  it('returns in-sync even when there is no recorded common ancestor', () => {
    expect(classifyDivergence({ localHash: LOCAL, serverHash: LOCAL, baseHash: undefined })).toBe(
      'in-sync',
    );
  });

  it('returns local-changed when only the local side moved from the common ancestor', () => {
    // アップロードが完了しないままObsidianを終了した場合など（TAK-20の再現ケース）。
    expect(classifyDivergence({ localHash: LOCAL, serverHash: BASE, baseHash: BASE })).toBe(
      'local-changed',
    );
  });

  it('returns server-changed when only the server side moved from the common ancestor', () => {
    expect(classifyDivergence({ localHash: BASE, serverHash: SERVER, baseHash: BASE })).toBe(
      'server-changed',
    );
  });

  it('returns conflict when both sides moved from the common ancestor', () => {
    expect(classifyDivergence({ localHash: LOCAL, serverHash: SERVER, baseHash: BASE })).toBe(
      'conflict',
    );
  });

  it('returns conflict when contents differ and the common ancestor is unknown', () => {
    // 初回接続やdata.json喪失後の再突き合わせ。どちらの内容も捨てないよう安全側に倒す。
    expect(classifyDivergence({ localHash: LOCAL, serverHash: SERVER, baseHash: undefined })).toBe(
      'conflict',
    );
  });
});
