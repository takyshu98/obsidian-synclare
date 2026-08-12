-- SPEC.md 4章のデータモデル（vaults / devices / files / file_versions）

CREATE TABLE vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX idx_devices_vault_id ON devices(vault_id);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id),
  path TEXT NOT NULL,
  -- file_versions.id への論理参照。files <-> file_versions が相互参照するため
  -- SQLiteのFK制約は付与せず、アプリケーション層（worker/src/db.ts）で整合性を担保する。
  current_version_id TEXT,
  deleted_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX idx_files_vault_path ON files(vault_id, path);
-- 5節step5・3.11節の差分フルスキャン（updated_at基準クエリ）用
CREATE INDEX idx_files_vault_updated_at ON files(vault_id, updated_at);

CREATE TABLE file_versions (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id),
  r2_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3.4節: 直近20世代保持・超過分GC の一覧取得用
CREATE INDEX idx_file_versions_file_id_created_at ON file_versions(file_id, created_at);

-- 3.8節ブートストラップフロー: バッチで送られてきたpathを記録する一時テーブル。
-- /sync/bootstrap/complete 時点で一度も記録されなかったサーバー側ファイル
-- （= セッション中どのバッチにも登場しなかったpath）を「サーバーのみに存在」と判定するために使う。
-- 各セッション完了時に該当session_id分を削除する運用とする。
CREATE TABLE bootstrap_seen_paths (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  vault_id TEXT NOT NULL REFERENCES vaults(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (session_id, path)
);

CREATE INDEX idx_bootstrap_seen_created_at ON bootstrap_seen_paths(created_at);
