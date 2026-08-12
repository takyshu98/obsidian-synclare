import type SynclarePlugin from '../main.js';
import { runBootstrap } from './bootstrap.js';

/**
 * 5節step5・3.11節: サーバーのupdated_at基準の軽量な差分スキャン。
 * デスクトップのWebSocket再接続後（取りこぼした変更の確認）に使う。
 * 基準時刻（lastSyncedAt）を持たない場合は3.8節の全件突き合わせにフォールバックする。
 */
export async function runFullScan(plugin: SynclarePlugin): Promise<void> {
  const api = plugin.getApiClient();
  if (!api) return;

  const since = plugin.lastSyncedAt;
  if (!since) {
    await runBootstrap(plugin);
    return;
  }

  const response = await api.syncChanges(since);

  for (const entry of response.files) {
    if (entry.deletedAt) {
      await plugin.deleteLocalFile(entry.path);
      continue;
    }

    const local = plugin.localIndex.get(entry.path);
    if (local?.versionId === entry.versionId) continue; // 既に反映済み
    if (!entry.versionId) continue; // currentVersionIdを持たない不整合な行は無視

    const server = await api.getFile(entry.path);
    await plugin.writeServerContent(entry.path, server.content, {
      fileId: server.fileId,
      versionId: server.versionId,
      contentHash: server.contentHash,
    });
  }

  plugin.lastSyncedAt = response.serverTime;
  await plugin.savePluginData();
}
