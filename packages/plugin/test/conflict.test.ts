import type { TFile, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { buildConflictCopyPath, createConflictCopy } from '../src/sync/conflict.js';

/** getAbstractFileByPath/createBinaryだけを持つ最小限のVaultフェイク。 */
function fakeVault(existingPaths: string[]): Vault {
  const existing = new Set(existingPaths);
  return {
    getAbstractFileByPath: (path: string) => (existing.has(path) ? ({} as TFile) : null),
    createBinary: vi.fn(async (path: string) => {
      existing.add(path);
      return { path } as TFile;
    }),
  } as unknown as Vault;
}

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

  it('sanitizes filesystem-unsafe characters in the device name', () => {
    expect(buildConflictCopyPath('a.md', 'evil/../device', date)).toBe(
      'a (conflicted copy, evil_.._device, 2026-08-12 090503).md',
    );
    expect(buildConflictCopyPath('a.md', 'a:b*c?d"e<f>g|h', date)).toBe(
      'a (conflicted copy, a_b_c_d_e_f_g_h, 2026-08-12 090503).md',
    );
  });

  it('appends a numeric suffix when a suffix is given', () => {
    expect(buildConflictCopyPath('notes/hello.md', 'MacBook', date, 2)).toBe(
      'notes/hello (conflicted copy, MacBook, 2026-08-12 090503 2).md',
    );
  });
});

describe('createConflictCopy', () => {
  it('picks a unique path when the generated name already exists (same-second collision)', async () => {
    const fixedNow = new Date(2026, 7, 12, 9, 5, 3);
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const firstCollision = buildConflictCopyPath('a.md', 'MacBook', fixedNow);
      const secondCollision = buildConflictCopyPath('a.md', 'MacBook', fixedNow, 2);
      const vault = fakeVault([firstCollision]);

      const created = await createConflictCopy(vault, 'a.md', new ArrayBuffer(0), 'MacBook');

      expect(created.path).toBe(secondCollision);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the plain generated path when there is no collision', async () => {
    const vault = fakeVault([]);
    const created = await createConflictCopy(vault, 'a.md', new ArrayBuffer(0), 'MacBook');
    expect(created.path).not.toContain(' 2)');
  });
});
