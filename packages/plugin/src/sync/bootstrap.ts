import type { BootstrapConflict, BootstrapDownloadEntry } from '@synclare/shared';
import type { TFile } from 'obsidian';
import { type ApiClient, VersionConflictError } from '../api-client.js';
import { sha256Hex } from '../hash.js';
import type SynclarePlugin from '../main.js';
import { runWithConcurrencyLimit } from './concurrency.js';
import { createConflictCopy } from './conflict.js';

const BATCH_SIZE = 100;
const CONCURRENCY = 4;

/**
 * ローカルインデックスに存在するがVault上から消えているpathをサーバーへの削除として
 * 伝播する。3.9節（モバイル: パスが消えたファイルは削除）と3.2節（デスクトップ:
 * アプリを閉じている間の外部削除を取りこぼさない）の両方をこの一箇所で満たす。
 * bootstrap突き合わせより前に行うことで、削除済みファイルがtoDownloadに
 * 再出現するのを防ぐ。
 */
async function propagateLocalDeletions(
  plugin: SynclarePlugin,
  api: ApiClient,
  currentPaths: Set<string>,
): Promise<void> {
  const knownPaths = plugin.localIndex.paths();
  for (const path of knownPaths) {
    if (currentPaths.has(path)) continue;
    await plugin.pathLock.run(path, async () => {
      const entry = plugin.localIndex.get(path);
      if (!entry) return;
      try {
        await api.deleteFile(path, entry.versionId);
      } catch (error) {
        if (!(error instanceof VersionConflictError)) throw error;
        // サーバー側で既に別の変更が入っていた場合は削除を諦め、突き合わせ結果に委ねる
      }
      plugin.localIndex.delete(path);
    });
  }
  await plugin.savePluginData();
}

async function uploadLocalOnly(plugin: SynclarePlugin, api: ApiClient, file: TFile): Promise<void> {
  const content = await plugin.app.vault.readBinary(file);
  const result = await api.putFile(file.path, content, null);
  plugin.localIndex.set(file.path, {
    fileId: result.fileId,
    versionId: result.versionId,
    contentHash: result.contentHash,
  });
}

async function resolveBootstrapConflict(
  plugin: SynclarePlugin,
  api: ApiClient,
  file: TFile,
): Promise<void> {
  const localContent = await plugin.app.vault.readBinary(file);
  await createConflictCopy(plugin.app.vault, file.path, localContent, plugin.settings.deviceName);

  const server = await api.getFile(file.path);
  // ローカルの変更は直前にconflict-copyへ退避済みのため、ここでの二重チェックは不要。
  await plugin.writeServerContent(
    file.path,
    server.content,
    { fileId: server.fileId, versionId: server.versionId, contentHash: server.contentHash },
    { allowOverwriteDirty: true },
  );

  plugin.notifyConflict(file.path);
}

async function downloadServerOnly(
  plugin: SynclarePlugin,
  api: ApiClient,
  entry: BootstrapDownloadEntry,
): Promise<void> {
  const server = await api.getFile(entry.path);
  await plugin.writeServerContent(entry.path, server.content, {
    fileId: server.fileId,
    versionId: server.versionId,
    contentHash: server.contentHash,
  });
}

/**
 * 3.8節のブートストラップ突き合わせフロー。アプリ起動時（3.2節）に、ローカル
 * インデックスの状態に関わらず常に実行する。Obsidianを閉じている間の外部編集
 * （例: Claude Codeなどによる直接のファイル操作）を取りこぼさないよう、
 * 実際のファイル内容のhashをサーバーへ送って突き合わせる。
 */
export async function runBootstrap(plugin: SynclarePlugin): Promise<void> {
  const api = plugin.getApiClient();
  if (!api) return;

  const files = plugin.app.vault.getFiles();
  const currentPaths = new Set(files.map((file) => file.path));
  await propagateLocalDeletions(plugin, api, currentPaths);

  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const hashes = new Map<string, string>();
  for (const file of files) {
    hashes.set(file.path, await sha256Hex(await plugin.app.vault.readBinary(file)));
  }

  const { sessionId } = await api.bootstrapStart();

  const localOnly: string[] = [];
  const conflicts: BootstrapConflict[] = [];

  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    const response = await api.bootstrapBatch({
      sessionId,
      entries: batch.map((file) => {
        const contentHash = hashes.get(file.path);
        if (!contentHash) throw new Error(`missing content hash for ${file.path}`);
        return { path: file.path, contentHash, size: file.stat.size };
      }),
    });
    localOnly.push(...response.localOnly);
    conflicts.push(...response.conflicts);
    for (const entry of response.matched) {
      plugin.localIndex.set(entry.path, {
        fileId: entry.fileId,
        versionId: entry.versionId,
        contentHash: entry.contentHash,
      });
    }
  }
  await plugin.savePluginData();

  const { toDownload, serverTime } = await api.bootstrapComplete({ sessionId });

  await runWithConcurrencyLimit(localOnly, CONCURRENCY, async (path) => {
    const file = fileByPath.get(path);
    if (!file) return;
    await plugin.pathLock.run(path, () => uploadLocalOnly(plugin, api, file));
  });

  await runWithConcurrencyLimit(conflicts, CONCURRENCY, async (conflict) => {
    const file = fileByPath.get(conflict.path);
    if (!file) return;
    await plugin.pathLock.run(conflict.path, () => resolveBootstrapConflict(plugin, api, file));
  });

  await runWithConcurrencyLimit(toDownload, CONCURRENCY, async (entry) => {
    await plugin.pathLock.run(entry.path, () => downloadServerOnly(plugin, api, entry));
  });

  plugin.lastSyncedAt = serverTime;
  await plugin.savePluginData();
}
