import { describe, expect, it } from 'vitest';
import { D1_MAX_BOUND_PARAMS, chunk } from '../src/chunk.js';

describe('chunk', () => {
  it('splits items into chunks of the given size', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('returns a single chunk when items fit within the size', () => {
    expect(chunk([1, 2, 3], 10)).toEqual([[1, 2, 3]]);
  });

  it('returns an empty array for empty input', () => {
    expect(chunk([], 10)).toEqual([]);
  });

  it('splits exactly at the boundary without producing an empty trailing chunk', () => {
    expect(chunk([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('keeps every chunk within D1のバインド変数上限', () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    for (const batch of chunk(items, D1_MAX_BOUND_PARAMS)) {
      expect(batch.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMS);
    }
    expect(chunk(items, D1_MAX_BOUND_PARAMS).flat()).toEqual(items);
  });

  it('rejects a non-positive size', () => {
    expect(() => chunk([1, 2], 0)).toThrow();
    expect(() => chunk([1, 2], -1)).toThrow();
    expect(() => chunk([1, 2], 1.5)).toThrow();
  });
});
