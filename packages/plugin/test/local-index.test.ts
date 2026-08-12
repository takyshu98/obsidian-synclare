import { describe, expect, it } from 'vitest';
import { LocalIndex } from '../src/local-index.js';

describe('LocalIndex', () => {
  it('starts empty', () => {
    const index = new LocalIndex();
    expect(index.isEmpty()).toBe(true);
    expect(index.get('a.md')).toBeUndefined();
  });

  it('set/get roundtrips an entry', () => {
    const index = new LocalIndex();
    index.set('notes/a.md', { fileId: 'f1', versionId: 'v1', contentHash: 'h1' });
    expect(index.get('notes/a.md')).toEqual({ fileId: 'f1', versionId: 'v1', contentHash: 'h1' });
    expect(index.isEmpty()).toBe(false);
  });

  it('delete removes an entry', () => {
    const index = new LocalIndex({ 'a.md': { fileId: 'f1', versionId: 'v1', contentHash: 'h1' } });
    index.delete('a.md');
    expect(index.get('a.md')).toBeUndefined();
    expect(index.isEmpty()).toBe(true);
  });

  it('rename moves the entry to the new path and keeps fileId', () => {
    const index = new LocalIndex({
      'old.md': { fileId: 'f1', versionId: 'v1', contentHash: 'h1' },
    });
    index.rename('old.md', 'new.md');
    expect(index.get('old.md')).toBeUndefined();
    expect(index.get('new.md')).toEqual({ fileId: 'f1', versionId: 'v1', contentHash: 'h1' });
  });

  it('rename is a no-op when the old path is unknown', () => {
    const index = new LocalIndex();
    index.rename('missing.md', 'new.md');
    expect(index.isEmpty()).toBe(true);
  });

  it('findPathByFileId locates the path for a known fileId', () => {
    const index = new LocalIndex({
      'notes/a.md': { fileId: 'f1', versionId: 'v1', contentHash: 'h1' },
      'notes/b.md': { fileId: 'f2', versionId: 'v2', contentHash: 'h2' },
    });
    expect(index.findPathByFileId('f2')).toBe('notes/b.md');
    expect(index.findPathByFileId('unknown')).toBeUndefined();
  });

  it('toJSON returns an independent snapshot', () => {
    const index = new LocalIndex();
    index.set('a.md', { fileId: 'f1', versionId: 'v1', contentHash: 'h1' });
    const snapshot = index.toJSON();
    index.set('b.md', { fileId: 'f2', versionId: 'v2', contentHash: 'h2' });
    expect(Object.keys(snapshot)).toEqual(['a.md']);
  });
});
