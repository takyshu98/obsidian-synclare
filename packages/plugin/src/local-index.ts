export interface LocalIndexEntry {
  fileId: string;
  versionId: string;
  contentHash: string;
}

export type LocalIndexData = Record<string, LocalIndexEntry>;

/**
 * vault相対パス -> {file_id, version_id, content_hash} のローカル管理台帳。
 * Obsidianプラグインの永続化手段はdata.jsonのみのため、settingsと同じJSONに
 * 格納する（main.tsのPluginData参照）。リネーム追跡・自己エコー防止・
 * 差分フルスキャンの基準として使う。Obsidian APIに依存しない純粋なクラスにして
 * ユニットテスト可能にしている。
 */
export class LocalIndex {
  private data: LocalIndexData;

  constructor(initial: LocalIndexData = {}) {
    this.data = { ...initial };
  }

  get(path: string): LocalIndexEntry | undefined {
    return this.data[path];
  }

  set(path: string, entry: LocalIndexEntry): void {
    this.data[path] = entry;
  }

  delete(path: string): void {
    delete this.data[path];
  }

  /** 3.9節: デスクトップのrenameイベントで同一file_idのままpathを更新する。 */
  rename(oldPath: string, newPath: string): void {
    const entry = this.data[oldPath];
    if (!entry) return;
    delete this.data[oldPath];
    this.data[newPath] = entry;
  }

  has(path: string): boolean {
    return path in this.data;
  }

  /** fileIdからpathを逆引きする。WebSocket受信時のリネーム検出に使う（M8）。 */
  findPathByFileId(fileId: string): string | undefined {
    for (const [path, entry] of Object.entries(this.data)) {
      if (entry.fileId === fileId) return path;
    }
    return undefined;
  }

  paths(): string[] {
    return Object.keys(this.data);
  }

  entries(): Array<[string, LocalIndexEntry]> {
    return Object.entries(this.data);
  }

  isEmpty(): boolean {
    return Object.keys(this.data).length === 0;
  }

  toJSON(): LocalIndexData {
    return { ...this.data };
  }
}
