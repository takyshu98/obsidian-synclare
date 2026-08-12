# obsidian-synclare 実装計画

## Context

SPEC.md（確定仕様）に基づき、ゼロからCloudflare上の同期バックエンドとObsidianプラグインを実装する。現状リポジトリにはSPEC.mdのみが存在し、コードは一切ない完全な新規開発。

SPEC.md 7節に「実装時に詰める」と明記されている事項（APIの詳細設計など）は本計画で具体化する。特に以下はSPEC.mdに明記がないため、本計画で設計判断を行う（実装時に変更可）:

- **ライブ同期中の同時編集コンフリクト検知方法**: SPEC.md 3.3節はコンフリクト解決の「結果」（conflict-copy作成）は定めているが、「検知」方法は3.8節（ブートストラップ時のhash突き合わせ）しか明記していない。オンライン状態で2台が同時にPUTした場合の検知には**楽観的並行性制御**（PUT時に`expected_version_id`を送り、サーバー側の現在バージョンと不一致なら409を返す）を採用する。
- **Vault/Deviceのプロビジョニング方法**: ユーザー確認により、`ADMIN_SECRET`で保護した管理用Workerエンドポイント（`/admin/*`）を新設する。
- **プラグイン側のローカルメタデータ保持**: Obsidianプラグインは`data.json`しか永続化手段がないため、設定（サーバーURL・トークン）とローカルファイルインデックス（`file_id`/`path`/`version_id`/`content_hash`のマップ、リネーム追跡・自己エコー防止・差分スキャンに必須）を同一JSON内に保持する。
- **モノレポ構成**: pnpm workspaces（ユーザー確認済み）。

## リポジトリ構成

```
obsidian-synclare/
  pnpm-workspace.yaml
  package.json
  tsconfig.base.json
  packages/
    shared/          # Worker/プラグイン共通の型・zodスキーマ（API入出力、DBレコード型）
      src/types.ts
      src/schemas.ts
    worker/           # Cloudflare Worker + Durable Object
      wrangler.toml
      migrations/     # D1スキーマ migration (*.sql)
      src/
        index.ts             # fetch handler / ルーター
        auth.ts               # トークンhash生成・検証ミドルウェア
        routes/
          admin.ts            # POST /admin/vaults, /admin/devices, revoke
          files.ts            # GET/PUT/DELETE/PATCH /files/*path
          sync.ts             # POST /sync/bootstrap, GET /sync/changes
        durable-objects/
          VaultRoom.ts        # WebSocket Hibernation, ブロードキャスト
        db.ts                 # D1クエリヘルパー
        r2.ts                 # R2キー生成・GC
      test/                   # vitest + @cloudflare/vitest-pool-workers
    plugin/           # Obsidianプラグイン（デスクトップ/モバイル共通コード）
      manifest.json
      esbuild.config.mjs
      src/
        main.ts               # Pluginエントリ、起動時フルスキャン起動
        settings.ts           # 設定タブ（サーバーURL・トークン入力）
        local-index.ts        # data.json内のfile_idマップ管理（純粋関数中心）
        api-client.ts         # requestUrl経由のWorker API呼び出し
        sync/
          bootstrap.ts        # 3.8節フロー（バッチ突き合わせ・並列DL/UL）
          full-scan.ts        # 5節step5（updated_at差分スキャン）
          upload.ts           # ローカル変更検知→アップロード
          websocket-client.ts # DO接続・exponential backoff再接続
          conflict.ts         # conflict-copyファイル名生成・作成
      test/                   # vitest（Obsidian非依存の純粋ロジックのみ）
```

## マイルストーン

### M0. モノレポ基盤
pnpm workspaces初期化、`packages/{shared,worker,plugin}`の雛形、共通tsconfig/lint設定。`packages/shared`にAPIリクエスト/レスポンス型とzodスキーマを定義し、worker/pluginの両方から参照する。

### M1. D1スキーマ
SPEC.md 4章のテーブル（vaults, devices, files, file_versions）をmigration SQLとして作成。`files(vault_id, path)`のユニーク制約、`files(vault_id, updated_at)`（差分スキャン用）、`file_versions(file_id, created_at)`（世代GC用）にインデックスを張る。`wrangler d1 migrations apply`で適用。

### M2. 認証・管理API
- トークンはランダム生成し、平文はレスポンス一度きり、DBには`token_hash`（SHA-256）のみ保存。
- `POST /admin/vaults`, `POST /admin/devices`, `POST /admin/devices/:id/revoke` を`ADMIN_SECRET`環境変数のBearer認証で保護。
- デバイス認証ミドルウェア: `Authorization: Bearer <token>`を検証し、`revoked_at IS NULL`を確認、`last_seen_at`を更新。

### M3. ファイルCRUD API（Worker + R2 + D1）
- `PUT /files/*path`: body（生バイト）をR2キー`vault_id/file_id/version_id`へ書き込み、`file_versions`行追加、`files.current_version_id`/`updated_at`更新。ヘッダ`X-Expected-Version-Id`が現在値と不一致なら**409**（クライアント側でconflict-copy作成の起点）。20世代超過分はR2オブジェクトごとGC。
- `GET /files/*path`: R2から現行バージョンを取得しストリーム返却（`X-Version-Id`ヘッダ付与）。
- `DELETE /files/*path`: `deleted_at`を立てるソフトデリート（最終バージョンはR2に残す）。
- `PATCH /files/*path` `{newPath}`: デスクトップの`rename`イベント専用。同一`file_id`のまま`path`更新。
- 書き込み系エンドポイント成功後、対象VaultのDurable Objectへブロードキャストを依頼する。

### M4. 差分・ブートストラップAPI
- `POST /sync/bootstrap`: クライアントが`(path, content_hash, size)`をバッチ（100件ずつ、3.8節）送信。サーバー側はサーバーのみ/ローカルのみ/コンフリクト（hash不一致）に分類して返却。
- `GET /sync/changes?since=<updated_at>`: 5節step5・3.11節の差分フルスキャン用。オフライン復帰・再接続後・アプリ起動時に使用。

### M5. Durable Object（VaultRoom）
`idFromName(vault_id)`で1 Vault=1インスタンス。WebSocket Hibernation APIで接続を保持しアイドルコストを抑制。M3の書き込みAPIから内部fetch/RPCで呼び出され、接続中デバイス（発生源を除く）へ`{type: 'file_changed', file_id, path, version_id, device_id}`をブロードキャスト。

### M6. プラグイン基盤
`manifest.json`、esbuildビルド設定、設定タブ（サーバーURL・トークンの平文保存は3.12節の既知の制約として許容）、`api-client.ts`（`requestUrl`/`fetch`/グローバル`WebSocket`のみ使用、Node API不使用を徹底）。

### M7. ローカル変更検知・アップロード（デスクトップ）
`app.vault.on('create'|'modify'|'delete'|'rename')`を購読。`local-index.ts`で`file_id`/`version_id`/`content_hash`を追跡し、`rename`イベントは`PATCH`で`file_id`を維持したまま履歴継続。アップロード時は直前に把握している`version_id`を`X-Expected-Version-Id`として送信。

### M8. WebSocketライブ同期（デスクトップのみ）
DOへ接続し通知受信時は該当ファイルをGETしローカルVaultへ書き込み。書き込み元の`version_id`をローカルインデックスと突き合わせ、自己発生の変更でないことを確認して無限ループを防止（5節step4）。切断時はexponential backoff（1秒→30秒上限）で再接続し、再接続成功時は必ずM4のフルスキャンを実行（3.11節）。

### M9. ブートストラップ・フルスキャンフロー（デスクトップ+モバイル共通）
- プラグイン起動時: ローカルインデックスが空なら3.8節の全件バッチ突き合わせ、既存インデックスがあればM4の差分スキャン（`since=最終同期時刻`）。
- ダウンロード/アップロードは4並列のキューで実行。
- hash不一致のコンフリクトは`ファイル名 (conflicted copy, デバイス名, 日時).md`を生成して両者を保持（3.3/3.9節、自動マージなし）。
- モバイルはリネーム検出を行わず、消えたパス=削除・新パス=新規作成として扱う（3.9節）。

### M10. コンフリクト通知
conflict-copy作成の都度、Obsidian `Notice` APIでトースト表示（3.10節、集約表示は将来課題として据え置き）。

### M11. テスト
- Worker: `vitest` + `@cloudflare/vitest-pool-workers`でルートハンドラ・D1マイグレーション・DO挙動を検証。
- プラグイン: Obsidian APIに依存しない純粋ロジック（`local-index.ts`, `conflict.ts`, 差分分類ロジック）を`vitest`でユニットテスト。Obsidian APIに依存するグルーコード（`main.ts`のイベント購読等）はテストVaultへの手動ロードで確認。

### M12. デプロイ設定
`wrangler.toml`にD1バインディング、R2バケット、DOバインディング（migrations block必須）、`ADMIN_SECRET`をsecretsとして設定。READMEに「管理APIでVault/Device作成→トークンをプラグイン設定へ貼り付け」という初回セットアップ手順を記載。

## 検証方法

- 各Worker APIエンドポイントはvitest統合テストで疎通確認（D1/R2/DOはMiniflareのローカルエミュレーションを使用）。
- プラグインは`wrangler dev`でローカルWorkerを起動した状態で、テスト用Obsidian Vaultに読み込み、2台のデバイス（トークン違い）を模して以下を手動確認:
  - 新規作成→即時ブロードキャスト反映
  - 片方をオフラインにして編集→再接続時のフルスキャンで反映
  - 同一ファイルを両方で編集→conflict-copy生成とNotice通知
  - リネーム（デスクトップ）→履歴継続の確認
  - 初回ブートストラップ（空Vault↔既存Vault）の全件同期
