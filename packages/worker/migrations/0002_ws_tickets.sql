-- WebSocket接続用の短命ワンタイムチケット（セキュリティレビュー指摘対応）。
-- グローバルWebSocket APIはカスタムヘッダを送れずクエリパラメータで認証情報を渡す必要が
-- あるが、デバイストークン自体をそこに載せるとログ・プロキシ等に残るリスクがある。
-- 代わりに、認証済みHTTPリクエスト（POST /ws/ticket）で発行した60秒だけ有効な一度きりの
-- チケットIDをクエリに載せる。

CREATE TABLE ws_tickets (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_ws_tickets_device_id ON ws_tickets(device_id);
