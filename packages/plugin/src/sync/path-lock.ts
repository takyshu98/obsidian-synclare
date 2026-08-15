/**
 * pathごとに非同期処理を直列化する簡易ロック。WebSocket受信・アップロード・
 * フルスキャン・ブートストラップが同一pathへ同時に書き込むことで発生する競合
 * （新しい内容が古い内容に上書きされる等）を防ぐ。Obsidian APIに依存しない
 * 純粋なクラス（ユニットテスト対象）。
 */
export class PathLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const previousTail = this.tails.get(path) ?? Promise.resolve();
    const result = previousTail.then(fn, fn);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(path, settled);
    void settled.then(() => {
      if (this.tails.get(path) === settled) {
        this.tails.delete(path);
      }
    });
    return result;
  }
}
