import type { DeviceRecord, FileRecord, FileVersionRecord, VaultRecord } from '@synclare/shared';

function rowToVault(row: Record<string, unknown>): VaultRecord {
  return {
    id: row.id as string,
    name: row.name as string,
    createdAt: row.created_at as string,
  };
}

function rowToDevice(row: Record<string, unknown>): DeviceRecord {
  return {
    id: row.id as string,
    vaultId: row.vault_id as string,
    name: row.name as string,
    tokenHash: row.token_hash as string,
    createdAt: row.created_at as string,
    lastSeenAt: (row.last_seen_at as string | null) ?? null,
    revokedAt: (row.revoked_at as string | null) ?? null,
  };
}

export function rowToFile(row: Record<string, unknown>): FileRecord {
  return {
    id: row.id as string,
    vaultId: row.vault_id as string,
    path: row.path as string,
    currentVersionId: (row.current_version_id as string | null) ?? null,
    deletedAt: (row.deleted_at as string | null) ?? null,
    updatedAt: row.updated_at as string,
  };
}

export function rowToFileVersion(row: Record<string, unknown>): FileVersionRecord {
  return {
    id: row.id as string,
    fileId: row.file_id as string,
    r2Key: row.r2_key as string,
    contentHash: row.content_hash as string,
    size: row.size as number,
    deviceId: row.device_id as string,
    createdAt: row.created_at as string,
  };
}

export async function createVault(
  db: D1Database,
  params: { id: string; name: string },
): Promise<VaultRecord> {
  const row = await db
    .prepare('INSERT INTO vaults (id, name) VALUES (?, ?) RETURNING *')
    .bind(params.id, params.name)
    .first<Record<string, unknown>>();
  if (!row) throw new Error('failed to create vault');
  return rowToVault(row);
}

export async function getVault(db: D1Database, vaultId: string): Promise<VaultRecord | null> {
  const row = await db
    .prepare('SELECT * FROM vaults WHERE id = ?')
    .bind(vaultId)
    .first<Record<string, unknown>>();
  return row ? rowToVault(row) : null;
}

export async function createDevice(
  db: D1Database,
  params: { id: string; vaultId: string; name: string; tokenHash: string },
): Promise<DeviceRecord> {
  const row = await db
    .prepare('INSERT INTO devices (id, vault_id, name, token_hash) VALUES (?, ?, ?, ?) RETURNING *')
    .bind(params.id, params.vaultId, params.name, params.tokenHash)
    .first<Record<string, unknown>>();
  if (!row) throw new Error('failed to create device');
  return rowToDevice(row);
}

export async function getDevice(db: D1Database, deviceId: string): Promise<DeviceRecord | null> {
  const row = await db
    .prepare('SELECT * FROM devices WHERE id = ?')
    .bind(deviceId)
    .first<Record<string, unknown>>();
  return row ? rowToDevice(row) : null;
}

export async function findDeviceByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<DeviceRecord | null> {
  const row = await db
    .prepare('SELECT * FROM devices WHERE token_hash = ?')
    .bind(tokenHash)
    .first<Record<string, unknown>>();
  return row ? rowToDevice(row) : null;
}

export async function touchDeviceLastSeen(db: D1Database, deviceId: string): Promise<void> {
  await db
    .prepare("UPDATE devices SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
    .bind(deviceId)
    .run();
}

export async function revokeDevice(db: D1Database, deviceId: string): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND revoked_at IS NULL",
    )
    .bind(deviceId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function getFileByPath(
  db: D1Database,
  vaultId: string,
  path: string,
): Promise<FileRecord | null> {
  const row = await db
    .prepare('SELECT * FROM files WHERE vault_id = ? AND path = ?')
    .bind(vaultId, path)
    .first<Record<string, unknown>>();
  return row ? rowToFile(row) : null;
}

export async function getFileById(db: D1Database, fileId: string): Promise<FileRecord | null> {
  const row = await db
    .prepare('SELECT * FROM files WHERE id = ?')
    .bind(fileId)
    .first<Record<string, unknown>>();
  return row ? rowToFile(row) : null;
}

export async function getFileVersionById(
  db: D1Database,
  versionId: string,
): Promise<FileVersionRecord | null> {
  const row = await db
    .prepare('SELECT * FROM file_versions WHERE id = ?')
    .bind(versionId)
    .first<Record<string, unknown>>();
  return row ? rowToFileVersion(row) : null;
}

/**
 * 新しいfile_versions行を追加し、files行を作成/更新する（同一fileIdであれば新規/既存いずれも可）。
 * files.path のUNIQUE制約(vault_id, path)を使ったUPSERTで、新規作成とリバイブ（ソフトデリートからの復活）
 * を同じ経路で処理する。
 */
export async function insertFileVersionAndUpdateFile(
  db: D1Database,
  params: {
    fileId: string;
    vaultId: string;
    path: string;
    versionId: string;
    r2Key: string;
    contentHash: string;
    size: number;
    deviceId: string;
  },
): Promise<{ file: FileRecord; version: FileVersionRecord }> {
  const insertVersion = db
    .prepare(
      'INSERT INTO file_versions (id, file_id, r2_key, content_hash, size, device_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
    )
    .bind(
      params.versionId,
      params.fileId,
      params.r2Key,
      params.contentHash,
      params.size,
      params.deviceId,
    );

  const upsertFile = db
    .prepare(
      `INSERT INTO files (id, vault_id, path, current_version_id, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(vault_id, path) DO UPDATE SET
         current_version_id = excluded.current_version_id,
         deleted_at = NULL,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       RETURNING *`,
    )
    .bind(params.fileId, params.vaultId, params.path, params.versionId);

  // files行を先に作成/更新してから file_versions を挿入する。
  // file_versions.file_id は files(id) を参照するFK制約があるため、
  // 参照先が先に存在している必要がある（files.current_version_idにはFK制約を付けていないため逆順は不可）。
  const batchResults = await db.batch<Record<string, unknown>>([upsertFile, insertVersion]);
  const fileRow = batchResults[0]?.results[0];
  const versionRow = batchResults[1]?.results[0];
  if (!versionRow || !fileRow) throw new Error('failed to write file version');
  return { file: rowToFile(fileRow), version: rowToFileVersion(versionRow) };
}

export async function softDeleteFile(db: D1Database, fileId: string): Promise<FileRecord | null> {
  const row = await db
    .prepare(
      "UPDATE files SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? RETURNING *",
    )
    .bind(fileId)
    .first<Record<string, unknown>>();
  return row ? rowToFile(row) : null;
}

export async function renameFile(
  db: D1Database,
  fileId: string,
  newPath: string,
): Promise<FileRecord | null> {
  const row = await db
    .prepare(
      "UPDATE files SET path = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? RETURNING *",
    )
    .bind(newPath, fileId)
    .first<Record<string, unknown>>();
  return row ? rowToFile(row) : null;
}

/** 3.4節: 直近20世代を保持し、超過分をGCするための一覧（新しい順）。 */
export async function listFileVersionsDesc(
  db: D1Database,
  fileId: string,
): Promise<FileVersionRecord[]> {
  const { results } = await db
    .prepare('SELECT * FROM file_versions WHERE file_id = ? ORDER BY created_at DESC, id DESC')
    .bind(fileId)
    .all<Record<string, unknown>>();
  return results.map(rowToFileVersion);
}

export async function deleteFileVersionRow(db: D1Database, versionId: string): Promise<void> {
  await db.prepare('DELETE FROM file_versions WHERE id = ?').bind(versionId).run();
}

export async function getFilesByPaths(
  db: D1Database,
  vaultId: string,
  paths: string[],
): Promise<FileRecord[]> {
  if (paths.length === 0) return [];
  const placeholders = paths.map(() => '?').join(',');
  const { results } = await db
    .prepare(`SELECT * FROM files WHERE vault_id = ? AND path IN (${placeholders})`)
    .bind(vaultId, ...paths)
    .all<Record<string, unknown>>();
  return results.map(rowToFile);
}

export async function getFileVersionsByIds(
  db: D1Database,
  versionIds: string[],
): Promise<FileVersionRecord[]> {
  if (versionIds.length === 0) return [];
  const placeholders = versionIds.map(() => '?').join(',');
  const { results } = await db
    .prepare(`SELECT * FROM file_versions WHERE id IN (${placeholders})`)
    .bind(...versionIds)
    .all<Record<string, unknown>>();
  return results.map(rowToFileVersion);
}

/** 3.8節ブートストラップフロー: バッチで送られてきたpathを「見た」ものとして記録する。 */
export async function recordBootstrapSeenPaths(
  db: D1Database,
  params: { sessionId: string; vaultId: string; paths: string[] },
): Promise<void> {
  if (params.paths.length === 0) return;
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO bootstrap_seen_paths (session_id, path, vault_id) VALUES (?, ?, ?)',
  );
  await db.batch(params.paths.map((path) => stmt.bind(params.sessionId, path, params.vaultId)));
}

/** セッション中どのバッチにも登場しなかった=サーバーのみに存在するファイル一覧。 */
export async function listServerOnlyFiles(
  db: D1Database,
  vaultId: string,
  sessionId: string,
): Promise<FileRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM files
       WHERE vault_id = ? AND deleted_at IS NULL
         AND path NOT IN (SELECT path FROM bootstrap_seen_paths WHERE session_id = ?)`,
    )
    .bind(vaultId, sessionId)
    .all<Record<string, unknown>>();
  return results.map(rowToFile);
}

export async function clearBootstrapSession(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare('DELETE FROM bootstrap_seen_paths WHERE session_id = ?').bind(sessionId).run();
}

/** 5節step5・3.11節: updated_at基準の差分フルスキャン（ソフトデリートも含む）。 */
export async function listChangesSince(
  db: D1Database,
  vaultId: string,
  since: string,
): Promise<FileRecord[]> {
  const { results } = await db
    .prepare('SELECT * FROM files WHERE vault_id = ? AND updated_at > ? ORDER BY updated_at ASC')
    .bind(vaultId, since)
    .all<Record<string, unknown>>();
  return results.map(rowToFile);
}
