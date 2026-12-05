# CLAUDE.md

このリポジトリで作業する際のガイド。プロジェクトの内容は [README.md](./README.md) と [SPEC.md](./SPEC.md) を参照。

## タスク管理（Linear）

このリポジトリのタスクは Linear の **`obsidian-synclare` プロジェクト**（チーム: `Takyshu98`、Issue接頭辞: `TAK-`）で管理する。
https://linear.app/takyshu98/project/obsidian-synclare-0c5607afa27f

### 着手前

- 作業を始める前に、対応するIssueが存在するか Linear で確認する（`list_issues` でプロジェクト `obsidian-synclare` を検索）。
- 該当するIssueがなければ、着手前に作成する。ユーザーからの依頼が単発の小さな修正であっても、コミットを伴う変更は原則Issueに紐づける。
- 着手したIssueは `In Progress` に更新する。

### Issueの書き方

- タイトル・本文とも日本語。技術用語・識別子（ファイルパス、関数名、コマンド）は原文のまま。
- 本文には「やること」または「検討事項」をチェックリストで書き、判断が必要なものは「完了条件」を明記する。
- 根拠となる仕様・コードは `SPEC.md 3.8節` `packages/plugin/src/sync/bootstrap.ts` のように具体的に指す。
- ラベルはパッケージ単位で付ける: `worker` / `plugin` / `shared` / `docs` / `infra`（複数可）。

### ブランチとコミット

- ブランチ名は `tak-<番号>-<短い英語スラッグ>`（例: `tak-13-github-actions-ci`）。Issue IDを含めることで Linear が自動的に紐づける。
- コミットメッセージは既存の慣習に従い `<type>: <日本語の要約>` 形式（`feat:` / `fix:` / `docs:` / `test:` / `chore:`）。
- Issueに紐づく作業のコミットは、本文末尾に `TAK-<番号>` を記載する。
- `main` へ直接コミットしない。ブランチを切ってPRを作る。

### 完了時

- 実装が完了しチェックリストを満たしたら、Issueを `Done` に更新する。
- 「検討した結果、対応不要」と判断した場合は、その根拠をIssueにコメントしてから `Canceled` にする。
- 作業中に見つかった別の不具合・改善点は、そのIssueで対応せず新規Issueとして切り出す。

## 開発コマンド

リポジトリルートから:

```sh
pnpm -r typecheck   # 全パッケージの tsc --noEmit
pnpm -r test        # 全パッケージの vitest
pnpm -r lint        # biome check
pnpm exec biome check --write .   # 整形込みで自動修正
```

Worker単体のローカル起動:

```sh
cd packages/worker
pnpm run dev        # wrangler dev（.dev.vars の ADMIN_SECRET を使用）
```

変更を加えたら、コミット前に `typecheck` / `test` / `lint` の3つを通すこと。

## 実装上の注意

- **`packages/plugin` では Node.js API を使わない。** Obsidianのモバイル版で動作しなくなる。HTTPは `requestUrl`（またはfetch）、WebSocketはグローバルの `WebSocket` のみを使う。
- **Worker/プラグイン間でやり取りする型は `packages/shared` に置く。** 片側だけに型を定義して二重管理しない。
- **プラグインのテストは Obsidian API に依存しない純粋ロジックのみ。** `main.ts` のイベント購読など Obsidian API に依存する部分は実機での手動確認（TAK-11 / TAK-12）でカバーする。
- D1スキーマの変更は `packages/worker/migrations/` にマイグレーションを追加する形で行う。既存のマイグレーションファイルは編集しない。
