/**
 * SPEC.md 3.8節: pathの配列を指定並列数までのワーカーで処理する。
 * Obsidian APIに依存しない純粋なユーティリティ（ユニットテスト対象）。
 */
export async function runWithConcurrencyLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      if (current === undefined) continue;
      await worker(current);
    }
  });
  await Promise.all(runners);
}
