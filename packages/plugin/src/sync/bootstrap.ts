import type { BootstrapConflict } from '@synclare/shared';
import type { TFile } from 'obsidian';
import { type ApiClient, VersionConflictError } from '../api-client.js';
import { sha256Hex } from '../hash.js';
import type SynclarePlugin from '../main.js';
import { runWithConcurrencyLimit } from './concurrency.js';
import { createConflictCopy, logConflictCopy } from './conflict.js';
import { classifyDivergence } from './reconcile.js';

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

/**
 * ローカルの内容をサーバーへアップロードする。expectedVersionIdには、サーバーに
 * 既存のアクティブなファイルがある場合はその現行versionIdを渡す必要がある
 * （nullを渡すと楽観的並行性制御に弾かれて409になる。worker側 db.ts のUPSERT条件参照）。
 */
async function uploadLocalContent(
  plugin: SynclarePlugin,
  api: ApiClient,
  path: string,
  content: ArrayBuffer,
  expectedVersionId: string | null,
): Promise<void> {
  const result = await api.putFile(path, content, expectedVersionId);
  plugin.localIndex.set(path, {
    fileId: result.fileId,
    versionId: result.versionId,
    contentHash: result.contentHash,
  });
}

async function downloadServerVersion(
  plugin: SynclarePlugin,
  api: ApiClient,
  path: string,
): Promise<void> {
  const server = await api.getFile(path);
  await plugin.writeServerContent(path, server.content, {
    fileId: server.fileId,
    versionId: server.versionId,
    contentHash: server.contentHash,
  });
}

async function createConflictCopyAndOverwrite(
  plugin: SynclarePlugin,
  api: ApiClient,
  path: string,
  localContent: ArrayBuffer,
): Promise<void> {
  await createConflictCopy(plugin.app.vault, path, localContent, plugin.settings.deviceName);

  const server = await api.getFile(path);
  // ローカルの変更は直前にconflict-copyへ退避済みのため、ここでの二重チェックは不要。
  await plugin.writeServerContent(
    path,
    server.content,
    { fileId: server.fileId, versionId: server.versionId, contentHash: server.contentHash },
    { allowOverwriteDirty: true },
  );

  plugin.notifyConflict(path);
}

/**
 * サーバー側でhashが不一致だったファイルの解決。3.8節はhash不一致を一律コンフリクト
 * として扱うと読めるが、それでは「アップロードが完了しないままObsidianを終了した」
 * ようなローカルのみの変更まで競合扱いになり、サーバーの古い内容で上書きされてしまう
 * （TAK-20）。localIndexが持つ最終同期時のhashを共通祖先として3者で分類し、
 * 双方が変化している場合だけconflict-copyを作る。
 */
async function reconcileBootstrapConflict(
  plugin: SynclarePlugin,
  api: ApiClient,
  file: TFile,
  server: { contentHash: string; versionId: string },
): Promise<void> {
  // 突き合わせのhash送信からpathLock取得までの間に、WebSocket受信などで同じpathが
  // 書き換わっている可能性があるため、送信時のhashを再利用せずここで読み直す。
  const localContent = await plugin.app.vault.readBinary(file);
  const localHash = await sha256Hex(localContent);
  const existing = plugin.localIndex.get(file.path);
  const divergence = classifyDivergence({
    localHash,
    serverHash: server.contentHash,
    baseHash: existing?.contentHash,
  });

  if (divergence === 'in-sync') {
    // 上記の理由でローカルが既にサーバーと同じ内容になっていた場合。本体を取り直しても
    // 内容は変わらないため、fileIdが分かっていればインデックスの追随だけで済ませる。
    if (existing) {
      plugin.localIndex.set(file.path, {
        fileId: existing.fileId,
        versionId: server.versionId,
        contentHash: server.contentHash,
      });
      return;
    }
    // fileIdが不明な場合だけ、それを得るためにダウンロードする。
  }

  if (divergence === 'in-sync' || divergence === 'server-changed') {
    await downloadServerVersion(plugin, api, file.path);
    return;
  }

  if (divergence === 'local-changed') {
    try {
      await uploadLocalContent(plugin, api, file.path, localContent, server.versionId);
      return;
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
      // 突き合わせ後にサーバー側が動いた場合は、ローカル変更を退避してから取り込む。
    }
  }

  logConflictCopy({
    path: file.path,
    route: 'bootstrap',
    localHash,
    serverHash: server.contentHash,
    baseHash: existing?.contentHash,
  });
  await createConflictCopyAndOverwrite(plugin, api, file.path, localContent);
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
    // サーバーに存在しない（または削除済みの）ファイルなので、バージョン指定なしで新規作成する。
    await plugin.pathLock.run(path, async () => {
      const content = await plugin.app.vault.readBinary(file);
      try {
        await uploadLocalContent(plugin, api, path, content, null);
      } catch (error) {
        if (!(error instanceof VersionConflictError)) throw error;
        // 突き合わせバッチの送信後に、別端末が同じpathを作成した場合。ここで例外を
        // 投げると後続のconflicts・toDownload・lastSyncedAtの保存まで丸ごと
        // スキップされてしまうため、このpathだけ3者突き合わせに回して解決する。
        await reconcileBootstrapConflict(plugin, api, file, {
          contentHash: error.conflict.currentContentHash,
          versionId: error.conflict.currentVersionId,
        });
      }
    });
  });

  await runWithConcurrencyLimit(conflicts, CONCURRENCY, async (conflict) => {
    const file = fileByPath.get(conflict.path);
    if (!file) return;
    await plugin.pathLock.run(conflict.path, () =>
      reconcileBootstrapConflict(plugin, api, file, {
        contentHash: conflict.serverContentHash,
        versionId: conflict.serverVersionId,
      }),
    );
  });

  await runWithConcurrencyLimit(toDownload, CONCURRENCY, async (entry) => {
    await plugin.pathLock.run(entry.path, () => downloadServerVersion(plugin, api, entry.path));
  });

  plugin.lastSyncedAt = serverTime;
  await plugin.savePluginData();
}
