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
