import {
  type BootstrapBatchResponse,
  type BootstrapCompleteResponse,
  type BootstrapConflict,
  type BootstrapDownloadEntry,
  type BootstrapMatchedEntry,
  type BootstrapStartResponse,
  type SyncChangeEntry,
  type SyncChangesResponse,
  bootstrapBatchSchema,
  bootstrapCompleteSchema,
} from '@synclare/shared';
import { authenticateDevice } from '../auth.js';
import {
  clearBootstrapSession,
  getCurrentD1Timestamp,
  getFileVersionsByIds,
  getFilesByPaths,
  listChangesSince,
  listServerOnlyFiles,
  recordBootstrapSeenPaths,
} from '../db.js';
import { json, jsonError } from '../http.js';
import type { RouteHandler } from '../router.js';

export const bootstrapStartHandler: RouteHandler = async (request, env) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const response: BootstrapStartResponse = { sessionId: crypto.randomUUID() };
  return json(response);
};

export const bootstrapBatchHandler: RouteHandler = async (request, env) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const parsed = bootstrapBatchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);
  const { sessionId, entries } = parsed.data;

  const paths = entries.map((entry) => entry.path);
  const existingFiles = await getFilesByPaths(env.DB, device.vaultId, paths);
  const fileByPath = new Map(existingFiles.map((file) => [file.path, file]));

  const versionIds = existingFiles
    .map((file) => file.currentVersionId)
    .filter((id): id is string => id !== null);
  const versions = await getFileVersionsByIds(env.DB, versionIds);
  const versionById = new Map(versions.map((version) => [version.id, version]));

  const localOnly: string[] = [];
  const conflicts: BootstrapConflict[] = [];
  const matched: BootstrapMatchedEntry[] = [];

  for (const entry of entries) {
    const file = fileByPath.get(entry.path);
    // サーバーに存在しない、またはソフトデリート済み = クライアント側からのアップロードで作成/復活させる
    if (!file || file.deletedAt || !file.currentVersionId) {
      localOnly.push(entry.path);
      continue;
    }
    const version = versionById.get(file.currentVersionId);
    // hash不一致はここでは「分岐している可能性がある」候補までしか判定しない。
    // どちら側が変化したのか（=conflict-copyを作るべきか）は、最終同期時のhashを
    // 持つクライアント側が3者で突き合わせて決める（SPEC.md 3.3節・3.8節）。
    if (version && version.contentHash !== entry.contentHash) {
      conflicts.push({
        path: entry.path,
        localContentHash: entry.contentHash,
        serverContentHash: version.contentHash,
        serverVersionId: file.currentVersionId,
      });
    } else if (version) {
      // hash一致 = 同期済み。クライアントがローカルインデックスを補完できるよう返す。
      matched.push({
        path: entry.path,
        fileId: file.id,
        versionId: version.id,
        contentHash: version.contentHash,
      });
    }
  }

  await recordBootstrapSeenPaths(env.DB, { sessionId, vaultId: device.vaultId, paths });

  const response: BootstrapBatchResponse = { localOnly, conflicts, matched };
  return json(response);
};

export const bootstrapCompleteHandler: RouteHandler = async (request, env) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const parsed = bootstrapCompleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);
  const { sessionId } = parsed.data;

  const serverOnlyFiles = await listServerOnlyFiles(env.DB, device.vaultId, sessionId);
  const versionIds = serverOnlyFiles
    .map((file) => file.currentVersionId)
    .filter((id): id is string => id !== null);
  const versions = await getFileVersionsByIds(env.DB, versionIds);
  const versionById = new Map(versions.map((version) => [version.id, version]));

  const toDownload: BootstrapDownloadEntry[] = [];
  for (const file of serverOnlyFiles) {
    const version = file.currentVersionId ? versionById.get(file.currentVersionId) : undefined;
    if (!version) continue;
    toDownload.push({
      path: file.path,
      fileId: file.id,
      versionId: version.id,
      contentHash: version.contentHash,
      size: version.size,
    });
  }

  await clearBootstrapSession(env.DB, sessionId);

  // syncChangesHandlerと同じ理由（クロックスキュー回避）で、次回の/sync/changes?since=の
  // 基準時刻はWorkerランタイムの時計ではなくD1自身の時計から取得する。
  const serverTime = await getCurrentD1Timestamp(env.DB);
  const response: BootstrapCompleteResponse = { toDownload, serverTime };
  return json(response);
};

export const syncChangesHandler: RouteHandler = async (request, env) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const url = new URL(request.url);
  const since = url.searchParams.get('since');
  if (!since) return jsonError('since query parameter required', 400);

  // クエリ実行前に基準時刻を確定させる。この時刻をupdated_atの上限にもレスポンスの
  // serverTimeにも使うことで、クエリ実行中〜レスポンス返却までの間に発生した更新が
  // 「今回にも次回のsinceにも含まれず取りこぼされる」事態を防ぐ（5節step5・3.11節）。
  // updated_atはD1側のstrftime('now')で生成されるため、highWaterも同じD1の時計から
  // 取得する（Workerランタイムの時計と混在させると、クロックスキューにより
  // 同じ取りこぼしが再発しうる）。
  const highWater = await getCurrentD1Timestamp(env.DB);
  const files = await listChangesSince(env.DB, device.vaultId, since, highWater);
  const versionIds = files
    .map((file) => file.currentVersionId)
    .filter((id): id is string => id !== null);
  const versions = await getFileVersionsByIds(env.DB, versionIds);
  const versionById = new Map(versions.map((version) => [version.id, version]));

  const changeEntries: SyncChangeEntry[] = files.map((file) => {
    const version = file.currentVersionId ? versionById.get(file.currentVersionId) : undefined;
    return {
      path: file.path,
      fileId: file.id,
      versionId: version?.id ?? null,
      contentHash: version?.contentHash ?? null,
      size: version?.size ?? null,
      deletedAt: file.deletedAt,
      updatedAt: file.updatedAt,
    };
  });

  const response: SyncChangesResponse = {
    files: changeEntries,
    serverTime: highWater,
  };
  return json(response);
};
