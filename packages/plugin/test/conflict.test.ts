import { describe, expect, it } from 'vitest';
import { buildConflictCopyPath } from '../src/sync/conflict.js';

describe('buildConflictCopyPath', () => {
  const date = new Date(2026, 7, 12, 9, 5, 3); // 2026-08-12 09:05:03 (ローカル時刻)

  it('inserts the conflicted-copy suffix before the extension', () => {
    expect(buildConflictCopyPath('notes/hello.md', 'MacBook', date)).toBe(
      'notes/hello (conflicted copy, MacBook, 2026-08-12 090503).md',
    );
  });

  it('handles paths without an extension', () => {
    expect(buildConflictCopyPath('notes/hello', 'MacBook', date)).toBe(
      'notes/hello (conflicted copy, MacBook, 2026-08-12 090503)',
    );
  });

  it('does not treat a dot in a folder name as an extension separator', () => {
    expect(buildConflictCopyPath('my.vault/notes/hello', 'MacBook', date)).toBe(
      'my.vault/notes/hello (conflicted copy, MacBook, 2026-08-12 090503)',
    );
  });

  it('falls back to a placeholder when the device name is blank', () => {
    expect(buildConflictCopyPath('a.md', '  ', date)).toBe(
      'a (conflicted copy, unknown-device, 2026-08-12 090503).md',
    );
  });
});
