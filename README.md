# obsidian-synclare

Cloudflareを用いた、Obsidian Syncと同等の同期機能を個人利用向けに実装したもの。仕様の詳細は [SPEC.md](./SPEC.md) を参照。

## 構成

pnpm workspacesによるモノレポ。

| パッケージ | 役割 |
|---|---|
| `packages/shared` | Worker/プラグイン共通の型定義・zodスキーマ |
| `packages/worker` | Cloudflare Worker + Durable Object（認証・ファイルCRUD・同期API） |
| `packages/plugin` | Obsidianプラグイン（デスクトップ/モバイル共通コード） |

実装の進め方・マイルストーンは [plans/expressive-roaming-graham.md](./plans/expressive-roaming-graham.md) を参照。
全体の構成図・データモデル・設計上の割り切りは [docs/architecture.md](./docs/architecture.md)、
Workerエンドポイントの呼び出しフロー（シーケンス図）は [docs/sequence-diagrams.md](./docs/sequence-diagrams.md)、
プラグイン内部の呼び出しフロー（シーケンス図）は [docs/plugin-sequence-diagrams.md](./docs/plugin-sequence-diagrams.md) を参照。

## 前提

- Node.js 20以上、pnpm
- Cloudflareアカウント（Workers / D1 / R2 / Durable Objectsが利用可能なプラン。無料枠の範囲で運用可能な想定はSPEC.md 8章を参照）
- `wrangler` はdevDependencyとして導入済み（`pnpm --filter @synclare/worker exec wrangler ...` または `packages/worker` 内で `pnpm exec wrangler ...`）

## セットアップ

### 1. 依存関係のインストール

```sh
pnpm install
```

### 2. Cloudflareリソースの作成

```sh
cd packages/worker
pnpm exec wrangler login

# D1データベース作成。出力されたdatabase_idをwrangler.tomlのdatabase_idに設定する
pnpm exec wrangler d1 create synclare-db

# R2バケット作成（wrangler.tomlのbucket_nameと一致させる）
pnpm exec wrangler r2 bucket create synclare-files
```

`wrangler.toml` の `database_id = "REPLACE_WITH_D1_DATABASE_ID"` を、上記コマンドの出力に置き換える。

### 3. マイグレーション適用

```sh
# ローカル開発用
pnpm run db:migrate:local

# 本番（Cloudflare上のD1）
pnpm run db:migrate:remote
```

### 4. 管理APIのシークレット設定

`/admin/*` エンドポイント（Vault/Device作成）を保護するシークレット。

```sh
# 本番
pnpm exec wrangler secret put ADMIN_SECRET

# ローカル開発（wrangler dev用）
cp .dev.vars.example .dev.vars
# .dev.vars を編集して実際の値を設定する
```

### 5. デプロイ

```sh
pnpm run deploy
```

## Vault・デバイスの登録

複数ユーザー向けの管理UIはなく、`/admin/*` エンドポイントを直接叩いて発行する（個人利用のためのシンプルな運用、実装計画参照）。

```sh
# Vault作成
curl -X POST https://<your-worker>.workers.dev/admin/vaults \
  -H "Authorization: Bearer $ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name":"MyVault"}'
# => {"vaultId":"...","name":"MyVault","createdAt":"..."}

# デバイス登録（トークンはこのレスポンスでのみ平文取得可能）
curl -X POST https://<your-worker>.workers.dev/admin/devices \
  -H "Authorization: Bearer $ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"vaultId":"<vaultId>","name":"MacBook Pro"}'
# => {"deviceId":"...","vaultId":"...","name":"MacBook Pro","token":"sk_..."}

# 不要になったデバイスの失効
curl -X POST https://<your-worker>.workers.dev/admin/devices/<deviceId>/revoke \
  -H "Authorization: Bearer $ADMIN_SECRET"
```

発行された`token`を、次節のプラグイン設定タブに貼り付ける。

## Obsidianプラグインのインストール（開発ビルド）

```sh
cd packages/plugin
pnpm run build   # main.js を生成
```

生成された `manifest.json` / `main.js` / `styles.css` を、対象VaultのVault内フォルダにコピーする。

```sh
mkdir -p "<vault>/.obsidian/plugins/obsidian-synclare"
cp manifest.json main.js styles.css "<vault>/.obsidian/plugins/obsidian-synclare/"
```

Obsidianを再読み込みし、設定 → コミュニティプラグイン からSynclareを有効化。プラグインの設定タブでサーバーURL・デバイストークン・デバイス名を入力する。

> トークンは `data.json` に平文で保存される（3.12節の既知の制約）。漏洩時の影響を抑えるため、トークンは必ずデバイス・Vault単位でスコープされたものを使うこと。

## 開発コマンド

リポジトリルートから:

```sh
pnpm -r typecheck   # 全パッケージのtsc --noEmit
pnpm -r test        # 全パッケージのvitest
pnpm -r lint         # biome check
pnpm exec biome check --write .   # 整形込みで自動修正
```

Worker単体のローカル起動:

```sh
cd packages/worker
pnpm run dev   # wrangler dev（.dev.varsのADMIN_SECRETを使用）
```

## 既知の制約・残課題

SPEC.md 7章に挙げた通り、以下は運用しながら詰める想定:

- 初回同期時のバッチサイズ・並列数（現状: 100件/4並列）の実測チューニング
- conflict-copy通知（Notice API）が大量発生する場合の集約表示への改善
- 複数Vault運用時のプラグイン側UI（現状は1プラグインインスタンス=1Vault想定）

また、Obsidianの実機・実アプリでの動作確認は本リポジトリの開発環境では実施できていない。プラグイン側のObsidian API依存部分（`main.ts`, `sync/upload.ts`, `sync/websocket-client.ts` 等のイベント購読・vault操作）は、テスト用Vaultへの実配置・手動確認を推奨する。
