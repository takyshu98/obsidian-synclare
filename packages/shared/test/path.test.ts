import { describe, expect, it } from 'vitest';
import { isSafeVaultPath } from '../src/path.js';

describe('isSafeVaultPath', () => {
  it('accepts ordinary vault-relative paths', () => {
    expect(isSafeVaultPath('notes/hello.md')).toBe(true);
    expect(isSafeVaultPath('a.md')).toBe(true);
    expect(isSafeVaultPath('日本語/ノート.md')).toBe(true);
  });

  it('rejects empty paths', () => {
    expect(isSafeVaultPath('')).toBe(false);
  });

  it('rejects absolute paths', () => {
    expect(isSafeVaultPath('/etc/passwd')).toBe(false);
    expect(isSafeVaultPath('\\windows\\system32')).toBe(false);
  });

  it('rejects directory traversal', () => {
    expect(isSafeVaultPath('../secret.md')).toBe(false);
    expect(isSafeVaultPath('notes/../../secret.md')).toBe(false);
    expect(isSafeVaultPath('.')).toBe(false);
    expect(isSafeVaultPath('..')).toBe(false);
  });

  it('rejects empty path segments', () => {
    expect(isSafeVaultPath('notes//hello.md')).toBe(false);
    expect(isSafeVaultPath('notes/')).toBe(false);
  });

  it('rejects control characters', () => {
    expect(isSafeVaultPath('notes/hel\x00lo.md')).toBe(false);
    expect(isSafeVaultPath('notes/hello.md\n')).toBe(false);
  });

  it('rejects forbidden characters within a segment', () => {
    expect(isSafeVaultPath('notes/hel:lo.md')).toBe(false);
    expect(isSafeVaultPath('notes/hel*lo.md')).toBe(false);
    expect(isSafeVaultPath('notes\\hello.md')).toBe(false);
  });

  it('rejects overly long paths and segments', () => {
    expect(isSafeVaultPath(`${'a'.repeat(1025)}.md`)).toBe(false);
    expect(isSafeVaultPath(`notes/${'a'.repeat(256)}.md`)).toBe(false);
  });
});
