import { describe, expect, it } from 'vitest';
import { PathLock } from '../src/sync/path-lock.js';

function later<T>(value: T, ms: number): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

describe('PathLock', () => {
  it('runs operations on the same path one at a time, in call order', async () => {
    const lock = new PathLock();
    const order: number[] = [];

    const a = lock.run('a.md', async () => {
      await later(undefined, 10);
      order.push(1);
    });
    const b = lock.run('a.md', async () => {
      order.push(2);
    });

    await Promise.all([a, b]);
    expect(order).toEqual([1, 2]);
  });

  it('does not block operations on different paths', async () => {
    const lock = new PathLock();
    const order: string[] = [];

    const slow = lock.run('slow.md', async () => {
      await later(undefined, 10);
      order.push('slow');
    });
    const fast = lock.run('fast.md', async () => {
      order.push('fast');
    });

    await Promise.all([slow, fast]);
    expect(order).toEqual(['fast', 'slow']);
  });

  it('keeps queuing later operations even if an earlier one throws', async () => {
    const lock = new PathLock();
    const order: string[] = [];

    const failing = lock.run('a.md', async () => {
      order.push('first');
      throw new Error('boom');
    });
    const after = lock.run('a.md', async () => {
      order.push('second');
    });

    await expect(failing).rejects.toThrow('boom');
    await after;
    expect(order).toEqual(['first', 'second']);
  });

  it('returns the resolved value of the wrapped function', async () => {
    const lock = new PathLock();
    const result = await lock.run('a.md', async () => 42);
    expect(result).toBe(42);
  });
});
