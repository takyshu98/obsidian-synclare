import {
  type DeleteFileResponse,
  HEADER_CONTENT_HASH,
  HEADER_EXPECTED_VERSION_ID,
  HEADER_FILE_ID,
  HEADER_VERSION_ID,
  type PutFileResponse,
  type RenameFileResponse,
  type VersionConflictResponse,
  isSafeVaultPath,
  renameFileSchema,
} from '@synclare/shared';
import { authenticateDevice } from '../auth.js';
import { broadcastFileChanged } from '../broadcast.js';
import {
  getFileByPath,
  getFileVersionById,
  putFileVersionIfVersionMatches,
  renameFileIfVersionMatches,
  softDeleteFileIfVersionMatches,
} from '../db.js';
import { garbageCollectOldVersions } from '../gc.js';
import { sha256Hex } from '../hash.js';
import { json, jsonError } from '../http.js';
import { buildR2Key, deleteFileObject, getFileObject, putFileObject } from '../r2.js';
import type { RouteHandler } from '../router.js';

function conflictResponse(currentVersionId: string, currentContentHash: string): Response {
  const body: VersionConflictResponse = {
    error: 'version_conflict',
    currentVersionId,
    currentContentHash,
  };
  return json(body, { status: 409 });
}

export const putFileHandler: RouteHandler = async (request, env, _ctx, params) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const path = params.path;
  if (!path || !isSafeVaultPath(path)) return jsonError('invalid path', 400);

  const expectedVersionId = request.headers.get(HEADER_EXPECTED_VERSION_ID);

  // 新規作成の場合に使うfileIdの候補。既存ファイルへの更新であれば下のUPSERTが
  // 既存のidをそのまま保持するため、ここでの値が実際に使われるとは限らない。
  // ここでの読み取りはあくまで早期のクライアント誤用エラー検出用であり、実際の
  // 楽観的並行性制御は書き込み時のUPSERT（下記）がアトミックに行う。
  const existing = await getFileByPath(env.DB, device.vaultId, path);
  if (expectedVersionId && !existing?.currentVersionId) {
    return jsonError(
      'file not found on server; omit X-Expected-Version-Id to create a new file',
      409,
    );
  }

  const body = await request.arrayBuffer();
  const contentHash = await sha256Hex(body);
  const fileId = existing?.id ?? crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const r2Key = buildR2Key(device.vaultId, fileId, versionId);

  await putFileObject(env.FILES_BUCKET, r2Key, body);

  // 楽観的並行性制御: 「現在のversionIdと比較→files行の更新→file_versions行の追加」を
  // 単一のトランザクション（db.batch）でアトミックに行う。これにより、files.current_version_id
  // が新しいバージョンを指しているのにfile_versions行がまだ存在しない中間状態が外部の
  // GET/フルスキャン等から観測される事態を防ぐ（3.3節・4章）。
  const version = await putFileVersionIfVersionMatches(env.DB, {
    fileId,
    vaultId: device.vaultId,
    path,
    versionId,
    expectedVersionId,
    r2Key,
    contentHash,
    size: body.byteLength,
    deviceId: device.id,
  });

  if (!version) {
    // 楽観的並行性制御に負けた場合、直前にR2へ書き込んだ本体はfile_versions行から
    // 参照されず、gc.tsのGCも辿れないため孤立オブジェクトとして残ってしまう。
    // ここで即座に削除する。
    await deleteFileObject(env.FILES_BUCKET, r2Key);
    const current = await getFileByPath(env.DB, device.vaultId, path);
    const currentVersion = current?.currentVersionId
      ? await getFileVersionById(env.DB, current.currentVersionId)
      : null;
    return conflictResponse(current?.currentVersionId ?? '', currentVersion?.contentHash ?? '');
  }

  await garbageCollectOldVersions(env, version.fileId);

  await broadcastFileChanged(env, device.vaultId, {
    type: 'file_changed',
    fileId: version.fileId,
    path,
    versionId: version.id,
    deviceId: device.id,
    deletedAt: null,
  });

  const response: PutFileResponse = {
    fileId: version.fileId,
    versionId: version.id,
    contentHash: version.contentHash,
    size: version.size,
  };
  return json(response, { status: 201 });
};

export const getFileHandler: RouteHandler = async (request, env, _ctx, params) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const path = params.path;
  if (!path || !isSafeVaultPath(path)) return jsonError('invalid path', 400);

  const file = await getFileByPath(env.DB, device.vaultId, path);
  if (!file || file.deletedAt || !file.currentVersionId) {
    return jsonError('file not found', 404);
  }

  const version = await getFileVersionById(env.DB, file.currentVersionId);
  if (!version) return jsonError('file not found', 404);

  const object = await getFileObject(env.FILES_BUCKET, version.r2Key);
  if (!object) return jsonError('file body missing', 404);

  return new Response(object.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(version.size),
      [HEADER_FILE_ID]: file.id,
      [HEADER_VERSION_ID]: version.id,
      [HEADER_CONTENT_HASH]: version.contentHash,
    },
  });
};

export const deleteFileHandler: RouteHandler = async (request, env, _ctx, params) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const path = params.path;
  if (!path || !isSafeVaultPath(path)) return jsonError('invalid path', 400);

  const existing = await getFileByPath(env.DB, device.vaultId, path);
  if (!existing || existing.deletedAt) return jsonError('file not found', 404);

  const expectedVersionId = request.headers.get(HEADER_EXPECTED_VERSION_ID);

  // 「現在のversionIdと比較→ソフトデリート」を単一のSQL文でアトミックに行う。
  // expectedVersionIdが省略された場合はバージョンチェックなしで削除する（既存挙動を維持）。
  const updated = await softDeleteFileIfVersionMatches(env.DB, existing.id, expectedVersionId);
  if (!updated) {
    const current = await getFileByPath(env.DB, device.vaultId, path);
    const currentVersion = current?.currentVersionId
      ? await getFileVersionById(env.DB, current.currentVersionId)
      : null;
    return conflictResponse(current?.currentVersionId ?? '', currentVersion?.contentHash ?? '');
  }

  await broadcastFileChanged(env, device.vaultId, {
    type: 'file_changed',
    fileId: updated.id,
    path: updated.path,
    versionId: updated.currentVersionId ?? '',
    deviceId: device.id,
    deletedAt: updated.deletedAt,
  });

  const response: DeleteFileResponse = { ok: true, deletedAt: updated.deletedAt ?? '' };
  return json(response);
};

export const renameFileHandler: RouteHandler = async (request, env, _ctx, params) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const path = params.path;
  if (!path || !isSafeVaultPath(path)) return jsonError('invalid path', 400);

  const parsed = renameFileSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);

  const existing = await getFileByPath(env.DB, device.vaultId, path);
  if (!existing || existing.deletedAt) return jsonError('file not found', 404);

  const destination = await getFileByPath(env.DB, device.vaultId, parsed.data.newPath);
  if (destination && !destination.deletedAt) {
    return jsonError('destination path already exists', 409);
  }

  const expectedVersionId = request.headers.get(HEADER_EXPECTED_VERSION_ID);

  let updated: Awaited<ReturnType<typeof renameFileIfVersionMatches>>;
  try {
    // 「現在のversionIdと比較→pathの更新」を単一のSQL文でアトミックに行う。
    updated = await renameFileIfVersionMatches(env.DB, {
      fileId: existing.id,
      newPath: parsed.data.newPath,
      expectedVersionId,
    });
  } catch (error) {
    // 事前チェック後・更新前に別デバイスが同じ宛先へrenameしていた場合、
    // UNIQUE(vault_id, path)制約違反として検出される。それ以外の予期しないDBエラー
    // （一時的なD1障害等）まで409に丸め込むと実際の障害が隠れてしまうため、
    // UNIQUE制約違反であることを確認できた場合のみ409にし、それ以外は再スローして
    // 上位（index.tsのトップレベルエラーハンドリング）で500として扱わせる。
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
      return jsonError('destination path already exists', 409);
    }
    throw error;
  }

  if (!updated) {
    const current = await getFileByPath(env.DB, device.vaultId, path);
    const currentVersion = current?.currentVersionId
      ? await getFileVersionById(env.DB, current.currentVersionId)
      : null;
    return conflictResponse(current?.currentVersionId ?? '', currentVersion?.contentHash ?? '');
  }

  await broadcastFileChanged(env, device.vaultId, {
    type: 'file_changed',
    fileId: updated.id,
    path: updated.path,
    versionId: updated.currentVersionId ?? '',
    deviceId: device.id,
    deletedAt: null,
  });

  const response: RenameFileResponse = {
    fileId: updated.id,
    path: updated.path,
    updatedAt: updated.updatedAt,
  };
  return json(response);
};
