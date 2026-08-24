import type { DeviceRecord, FileRecord, FileVersionRecord, VaultRecord } from '@synclare/shared';
import { D1_MAX_BOUND_PARAMS, chunk } from './chunk.js';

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

/**
 * WebSocket接続用の短命ワンタイムチケットを発行する（セキュリティレビュー指摘対応:
 * デバイストークン自体をURLクエリに載せない）。ついでに同一デバイスの期限切れ
 * チケットを掃除し、使われないチケットが溜まり続けないようにする。
 */
export async function createWsTicket(
  db: D1Database,
  params: { id: string; deviceId: string; expiresAt: string },
): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM ws_tickets WHERE device_id = ? AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
      )
      .bind(params.deviceId),
    db
      .prepare('INSERT INTO ws_tickets (id, device_id, expires_at) VALUES (?, ?, ?)')
      .bind(params.id, params.deviceId, params.expiresAt),
  ]);
}

/**
 * チケットを検証・消費し、紐づくdeviceIdを返す。存在しない・期限切れ・使用済みの
 * 場合はnull。「検証→消費済みにする」を単一のUPDATE...RETURNINGでアトミックに行うため、
 * 同じチケットが二重に使われることもない。
 */
export async function consumeWsTicket(db: D1Database, ticketId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `UPDATE ws_tickets
       SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       RETURNING device_id`,
    )
    .bind(ticketId)
    .first<{ device_id: string }>();
  return row ? row.device_id : null;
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
 * PUT /files/*path 用のアトミック操作。「files行のUPSERT（バージョン一致チェック付き）」と
 * 「file_versions行の追加」を1回のdb.batch()（=1トランザクション）にまとめる。
 *
 * 2番目の文はINSERT...SELECTになっており、files.current_version_idが「これから追加する
 * versionId」と一致する行からfile_idを引く形になっている。1番目のUPSERTがWHERE句の不一致で
 * 不成立だった場合、current_version_idはこの新しいversionIdにならないため、2番目の文は
 * 自動的に0行挿入となる。これにより、
 *   - files.current_version_idが新しいバージョンを指しているのにfile_versions行がまだ
 *     存在しない中間状態が、db.batch()の外（GET・フルスキャン等）から観測されることも、
 *   - 競合（不成立）時に孤立したfile_versions行が残ることも
 * 両方防ぐ。files.path のUNIQUE制約(vault_id, path)を使ったUPSERTなので、新規作成と
 * リバイブ（ソフトデリートからの復活）も同じ経路で処理する（3.3節・3.4節・4章）。
 *
 * ソフトデリート済みの行はcurrent_version_idがクリアされないまま残る（softDeleteFileIfVersionMatches
 * 参照）。そのため、expectedVersionIdを持たない（=クライアントがローカルインデックスを持たない）
 * リバイブについては、current_version_idの値に関わらずdeleted_atが立っていれば許可する。
 */
export async function putFileVersionIfVersionMatches(
  db: D1Database,
  params: {
    fileId: string;
    vaultId: string;
    path: string;
    versionId: string;
    expectedVersionId: string | null;
    r2Key: string;
    contentHash: string;
    size: number;
    deviceId: string;
  },
): Promise<FileVersionRecord | null> {
  const upsertFile = db
    .prepare(
      `INSERT INTO files (id, vault_id, path, current_version_id, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(vault_id, path) DO UPDATE SET
         current_version_id = excluded.current_version_id,
         deleted_at = NULL,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE (? IS NULL AND files.deleted_at IS NOT NULL) OR files.current_version_id IS ?`,
    )
    .bind(
      params.fileId,
      params.vaultId,
      params.path,
      params.versionId,
      params.expectedVersionId,
      params.expectedVersionId,
    );

  const insertVersionIfApplied = db
    .prepare(
      `INSERT INTO file_versions (id, file_id, r2_key, content_hash, size, device_id)
       SELECT ?, id, ?, ?, ?, ?
       FROM files
       WHERE vault_id = ? AND path = ? AND current_version_id = ?
       RETURNING *`,
    )
    .bind(
      params.versionId,
      params.r2Key,
      params.contentHash,
      params.size,
      params.deviceId,
      params.vaultId,
      params.path,
      params.versionId,
    );

  const batchResults = await db.batch<Record<string, unknown>>([
    upsertFile,
    insertVersionIfApplied,
  ]);
  const versionRow = batchResults[1]?.results[0];
  return versionRow ? rowToFileVersion(versionRow) : null;
}

/**
 * 楽観的並行性制御つきのソフトデリート。expectedVersionIdがnullの場合は
 * バージョンチェックをスキップする（deleteFileHandlerの既存挙動を維持）。
 */
export async function softDeleteFileIfVersionMatches(
  db: D1Database,
  fileId: string,
  expectedVersionId: string | null,
): Promise<FileRecord | null> {
  const row = await db
    .prepare(
      `UPDATE files
       SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND deleted_at IS NULL AND (? IS NULL OR current_version_id IS ?)
       RETURNING *`,
    )
    .bind(fileId, expectedVersionId, expectedVersionId)
    .first<Record<string, unknown>>();
  return row ? rowToFile(row) : null;
}

/**
 * 楽観的並行性制御つきのリネーム。expectedVersionIdがnullの場合はバージョン
 * チェックをスキップする。宛先pathが並行に埋まった場合はUNIQUE(vault_id, path)
 * 制約違反として例外を投げる（呼び出し側でハンドリングする）。
 */
export async function renameFileIfVersionMatches(
  db: D1Database,
  params: { fileId: string; newPath: string; expectedVersionId: string | null },
): Promise<FileRecord | null> {
  const row = await db
    .prepare(
      `UPDATE files
       SET path = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND deleted_at IS NULL AND (? IS NULL OR current_version_id IS ?)
       RETURNING *`,
    )
    .bind(params.newPath, params.fileId, params.expectedVersionId, params.expectedVersionId)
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
  const records: FileRecord[] = [];
  // vault_idがバインド変数を1つ消費するため、1クエリあたりのpathは上限-1件まで。
  for (const batch of chunk(paths, D1_MAX_BOUND_PARAMS - 1)) {
    const placeholders = batch.map(() => '?').join(',');
    const { results } = await db
      .prepare(`SELECT * FROM files WHERE vault_id = ? AND path IN (${placeholders})`)
      .bind(vaultId, ...batch)
      .all<Record<string, unknown>>();
    records.push(...results.map(rowToFile));
  }
  return records;
}

export async function getFileVersionsByIds(
  db: D1Database,
  versionIds: string[],
): Promise<FileVersionRecord[]> {
  if (versionIds.length === 0) return [];
  const records: FileVersionRecord[] = [];
  for (const batch of chunk(versionIds, D1_MAX_BOUND_PARAMS)) {
    const placeholders = batch.map(() => '?').join(',');
    const { results } = await db
      .prepare(`SELECT * FROM file_versions WHERE id IN (${placeholders})`)
      .bind(...batch)
      .all<Record<string, unknown>>();
    records.push(...results.map(rowToFileVersion));
  }
  return records;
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

/**
 * D1（SQLite）自身の現在時刻を取得する。files.updated_atは常にD1側のstrftime('now')で
 * 生成されるため、差分フルスキャンの高水位カーソルにもWorkerランタイムの時計
 * （Date.now()）ではなくこちらを使う必要がある。時計のソースが揃っていないと、
 * 両者のわずかなズレによって「D1上ではhighWater以前のupdated_atになったが、
 * 実際にはhighWater取得後にコミットされた変更」が今回・次回のどちらのスキャンにも
 * 含まれず永久に取りこぼされる可能性がある（5節step5・3.11節）。
 */
export async function getCurrentD1Timestamp(db: D1Database): Promise<string> {
  const row = await db
    .prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now")
    .first<{ now: string }>();
  if (!row) throw new Error('failed to read D1 clock');
  return row.now;
}

/**
 * 5節step5・3.11節: updated_at基準の差分フルスキャン（ソフトデリートも含む）。
 * untilは呼び出し側がクエリ実行前に確定させた高水位時刻。updated_at <= untilで
 * 上限を揃えることで、クエリ実行中〜レスポンス生成までの間に発生した更新が
 * 次回のsinceに含まれず取りこぼされる（updated_at <= 次回since になってしまう）事態を防ぐ。
 */
export async function listChangesSince(
  db: D1Database,
  vaultId: string,
  since: string,
  until: string,
): Promise<FileRecord[]> {
  const { results } = await db
    .prepare(
      'SELECT * FROM files WHERE vault_id = ? AND updated_at > ? AND updated_at <= ? ORDER BY updated_at ASC',
    )
    .bind(vaultId, since, until)
    .all<Record<string, unknown>>();
  return results.map(rowToFile);
}
