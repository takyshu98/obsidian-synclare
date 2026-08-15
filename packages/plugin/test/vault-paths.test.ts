import { describe, expect, it } from 'vitest';
import { parentFolderPath } from '../src/sync/vault-paths.js';

describe('parentFolderPath', () => {
  it('returns the parent folder for a nested path', () => {
    expect(parentFolderPath('folder/note.md')).toBe('folder');
    expect(parentFolderPath('a/b/c/note.md')).toBe('a/b/c');
  });

  it('returns null for a root-level path', () => {
    expect(parentFolderPath('note.md')).toBeNull();
  });
});
