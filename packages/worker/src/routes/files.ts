import {
  type DeleteFileResponse,
  HEADER_CONTENT_HASH,
  HEADER_EXPECTED_VERSION_ID,
  HEADER_FILE_ID,
  HEADER_VERSION_ID,
  type PutFileResponse,
  type RenameFileResponse,
  type VersionConflictResponse,
  renameFileSchema,
} from '@synclare/shared';
import { authenticateDevice } from '../auth.js';
import { broadcastFileChanged } from '../broadcast.js';
import {
  getFileByPath,
  getFileVersionById,
  insertFileVersionAndUpdateFile,
  renameFile,
  softDeleteFile,
} from '../db.js';
import { garbageCollectOldVersions } from '../gc.js';
import { sha256Hex } from '../hash.js';
import { json, jsonError } from '../http.js';
import { buildR2Key, getFileObject, putFileObject } from '../r2.js';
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
  if (!path) return jsonError('path required', 400);

  const existing = await getFileByPath(env.DB, device.vaultId, path);
  const expectedVersionId = request.headers.get(HEADER_EXPECTED_VERSION_ID);

  // 楽観的並行性制御: クライアントが最後に把握していたversionIdとサーバーの
  // 現在値が一致しない場合は409を返し、クライアント側でconflict-copyを作らせる（3.3節）。
  if (existing?.currentVersionId) {
    if (expectedVersionId !== existing.currentVersionId) {
      const currentVersion = await getFileVersionById(env.DB, existing.currentVersionId);
      return conflictResponse(existing.currentVersionId, currentVersion?.contentHash ?? '');
    }
  } else if (expectedVersionId) {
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

  const { file, version } = await insertFileVersionAndUpdateFile(env.DB, {
    fileId,
    vaultId: device.vaultId,
    path,
    versionId,
    r2Key,
    contentHash,
    size: body.byteLength,
    deviceId: device.id,
  });

  await garbageCollectOldVersions(env, fileId);

  await broadcastFileChanged(env, device.vaultId, {
    type: 'file_changed',
    fileId: file.id,
    path: file.path,
    versionId: version.id,
    deviceId: device.id,
    deletedAt: null,
  });

  const response: PutFileResponse = {
    fileId: file.id,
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
  if (!path) return jsonError('path required', 400);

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
  if (!path) return jsonError('path required', 400);

  const existing = await getFileByPath(env.DB, device.vaultId, path);
  if (!existing || existing.deletedAt) return jsonError('file not found', 404);

  const expectedVersionId = request.headers.get(HEADER_EXPECTED_VERSION_ID);
  if (expectedVersionId && expectedVersionId !== existing.currentVersionId) {
    const currentVersion = existing.currentVersionId
      ? await getFileVersionById(env.DB, existing.currentVersionId)
      : null;
    return conflictResponse(existing.currentVersionId ?? '', currentVersion?.contentHash ?? '');
  }

  const updated = await softDeleteFile(env.DB, existing.id);
  if (!updated) return jsonError('file not found', 404);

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
  if (!path) return jsonError('path required', 400);

  const parsed = renameFileSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);

  const existing = await getFileByPath(env.DB, device.vaultId, path);
  if (!existing || existing.deletedAt) return jsonError('file not found', 404);

  const destination = await getFileByPath(env.DB, device.vaultId, parsed.data.newPath);
  if (destination && !destination.deletedAt) {
    return jsonError('destination path already exists', 409);
  }

  const updated = await renameFile(env.DB, existing.id, parsed.data.newPath);
  if (!updated) return jsonError('file not found', 404);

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
