// D1レコード型（SPEC.md 4章のデータモデルに対応）

export interface VaultRecord {
  id: string;
  name: string;
  createdAt: string;
}

export interface DeviceRecord {
  id: string;
  vaultId: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

export interface FileRecord {
  id: string;
  vaultId: string;
  path: string;
  currentVersionId: string | null;
  deletedAt: string | null;
  updatedAt: string;
}

export interface FileVersionRecord {
  id: string;
  fileId: string;
  r2Key: string;
  contentHash: string;
  size: number;
  deviceId: string;
  createdAt: string;
}

// HTTPヘッダ名（PUT/GETのファイルAPIで使用）

export const HEADER_EXPECTED_VERSION_ID = 'X-Expected-Version-Id';
export const HEADER_VERSION_ID = 'X-Version-Id';
export const HEADER_CONTENT_HASH = 'X-Content-Hash';
export const HEADER_FILE_ID = 'X-File-Id';

// 管理API（/admin/*, ADMIN_SECRET保護）

export interface CreateVaultRequest {
  name: string;
}

export interface CreateVaultResponse {
  vaultId: string;
  name: string;
  createdAt: string;
}

export interface CreateDeviceRequest {
  vaultId: string;
  name: string;
}

export interface CreateDeviceResponse {
  deviceId: string;
  vaultId: string;
  name: string;
  /** 平文トークン。このレスポンス以降は取得不可。 */
  token: string;
}

export interface RevokeDeviceResponse {
  ok: true;
}

// ファイルAPI（/files/*path）

export interface PutFileResponse {
  fileId: string;
  versionId: string;
  contentHash: string;
  size: number;
}

export interface VersionConflictResponse {
  error: 'version_conflict';
  currentVersionId: string;
  currentContentHash: string;
}

export interface DeleteFileResponse {
  ok: true;
  deletedAt: string;
}

export interface RenameFileRequest {
  newPath: string;
}

export interface RenameFileResponse {
  fileId: string;
  path: string;
  updatedAt: string;
}

// ブートストラップAPI（/sync/bootstrap/*, SPEC.md 3.8節）

export interface BootstrapEntry {
  path: string;
  contentHash: string;
  size: number;
}

export interface BootstrapStartResponse {
  sessionId: string;
}

export interface BootstrapBatchRequest {
  sessionId: string;
  entries: BootstrapEntry[];
}

/**
 * 同一パスでcontent_hashが不一致だったファイル。これ自体はまだ「分岐している可能性が
 * ある」候補にすぎない。conflict-copyを作るかどうかは、最終同期時のhashを持つ
 * クライアント側が3者で突き合わせて決める（SPEC.md 3.3節・3.8節）。そのために
 * サーバー側の現行hash・versionIdも返す。
 */
export interface BootstrapConflict {
  path: string;
  localContentHash: string;
  serverContentHash: string;
  serverVersionId: string;
}

export interface BootstrapMatchedEntry {
  path: string;
  fileId: string;
  versionId: string;
  contentHash: string;
}

export interface BootstrapBatchResponse {
  /** サーバーに存在しない = クライアントがアップロードすべきパス */
  localOnly: string[];
  /** 同一パスでcontent_hashが不一致（クライアント側で3者突き合わせにかける候補） */
  conflicts: BootstrapConflict[];
  /**
   * hashが一致した（=同期済み）ファイル。クライアントはこの情報でローカル
   * インデックス（file_id/version_id）を補完する。ローカルインデックスが
   * 空の状態（新規デバイス・data.json消失後の再突き合わせ等）でも、実際に
   * 何もダウンロードし直すことなくインデックスだけ再構築できるようにするため。
   */
  matched: BootstrapMatchedEntry[];
}

export interface BootstrapCompleteRequest {
  sessionId: string;
}

export interface BootstrapDownloadEntry {
  path: string;
  fileId: string;
  versionId: string;
  contentHash: string;
  size: number;
}

export interface BootstrapCompleteResponse {
  /** どのバッチにも含まれなかった = サーバーのみに存在 = クライアントがダウンロードすべきパス */
  toDownload: BootstrapDownloadEntry[];
  /** 次回以降の差分フルスキャン（/sync/changes?since=）の基準時刻として使えるサーバー時刻 */
  serverTime: string;
}

// 差分フルスキャンAPI（/sync/changes, SPEC.md 5節step5・3.11節）

export interface SyncChangeEntry {
  path: string;
  fileId: string;
  versionId: string | null;
  contentHash: string | null;
  size: number | null;
  deletedAt: string | null;
  updatedAt: string;
}

export interface SyncChangesResponse {
  files: SyncChangeEntry[];
  /** 次回の ?since= に使うサーバー基準時刻（クライアントとのクロックスキュー回避） */
  serverTime: string;
}

// WebSocketチケットAPI（POST /ws/ticket）

export interface WsTicketResponse {
  /** WS接続時に ?ticket= として渡す一度きりのID。 */
  ticket: string;
  /** チケットの有効期限（ISO8601）。 */
  expiresAt: string;
}

// Durable Object WebSocketメッセージ（VaultRoomからのブロードキャスト）

export interface FileChangedMessage {
  type: 'file_changed';
  fileId: string;
  path: string;
  versionId: string;
  deviceId: string;
  deletedAt: string | null;
}

export type ServerWebSocketMessage = FileChangedMessage;
