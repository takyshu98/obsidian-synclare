import { describe, expect, it } from 'vitest';
import { runWithConcurrencyLimit } from '../src/sync/concurrency.js';

describe('runWithConcurrencyLimit', () => {
  it('processes every item exactly once', async () => {
    const items = Array.from({ length: 23 }, (_, i) => i);
    const seen: number[] = [];
    await runWithConcurrencyLimit(items, 4, async (item) => {
      seen.push(item);
    });
    expect(seen.slice().sort((a, b) => a - b)).toEqual(items);
  });

  it('never runs more than the given concurrency limit at once', async () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    let active = 0;
    let maxActive = 0;
    await runWithConcurrencyLimit(items, 3, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    expect(maxActive).toBeLessThanOrEqual(3);
  });

  it('handles an empty list', async () => {
    let called = false;
    await runWithConcurrencyLimit([], 4, async () => {
      called = true;
    });
    expect(called).toBe(false);
  });

  it('handles a limit larger than the item count', async () => {
    const items = [1, 2, 3];
    const seen: number[] = [];
    await runWithConcurrencyLimit(items, 10, async (item) => {
      seen.push(item);
    });
    expect(seen.slice().sort((a, b) => a - b)).toEqual(items);
  });
});
