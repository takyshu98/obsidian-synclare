# TAK-20 誤検知による競合ファイル生成の修正（3-way突き合わせの導入）

## Context

TAK-20: 「PC版のプラグインで長時間放置してから復帰した際に競合ファイルが作成される」。

ユーザーからの再現状況:

- 別端末で**新規ファイルを作成**した
- 反映のためPC側のObsidianを**再起動**した
- **既存の別ファイル**が競合コピーとして複製された
- 競合コピーの中身は**本体とほぼ同じ内容**だった

「本体とほぼ同じ内容」＝ 実際には分岐していないのに競合と判定された、つまり**誤検知**である。

### 原因

現在の実装は、コンフリクト判定をすべて「ローカル内容のhash ≠ サーバー内容のhash」という**2値比較**だけで行っており、「どちら側が変わったのか」を区別していない。判定箇所は3つある。

1. `packages/worker/src/routes/sync.ts:64` — bootstrapのバッチ突き合わせ。`version.contentHash !== entry.contentHash` なら無条件で `conflicts` に入れる。
2. `packages/plugin/src/main.ts:187-195` — `writeServerContent()` のdirty判定。`localIndex` の記録と実ファイルのhashが違えば無条件で競合コピー。
3. `packages/plugin/src/sync/upload.ts:64-68` — PUT時の409（`VersionConflictError`）を無条件で競合コピー。409レスポンスに含まれる `currentContentHash` を使っていない。

このため、**ローカル側だけが変わった（サーバーは前回同期から動いていない）**という「ただアップロードすればよいだけ」の状態が競合として扱われる。しかも `resolveBootstrapConflict()`（`packages/plugin/src/sync/bootstrap.ts:52-70`）は、競合コピーを作った上で**サーバーの古い内容でローカルを上書きする**ため、ローカルの新しい編集が競合コピー側へ追い出される。

今回の症状に至る経路:

1. PC側で編集した内容がサーバーに上がりきらないまま乖離が残る（Obsidian終了直前の編集でアップロードが完了しなかった、オフライン中の編集で `upload()` が失敗し `console.error` で握り潰された、Obsidianを閉じている間に外部ツールがVaultを編集した、など）。この時点では `localIndex.contentHash ≠ 実ファイルのhash` かつ `localIndex.contentHash == サーバーのhash` という状態になっている。
2. PCのObsidian再起動 → `onLayoutReady` → `runBootstrap()` が全ファイルのhashをサーバーへ送る。
3. 乖離していた既存ファイルがサーバー側で `conflicts` に分類される。
4. `resolveBootstrapConflict()` が競合コピーを作り、サーバーの古い内容で本体を上書きする。

`localIndex` は「前回同期が成立した時点の内容hash」＝**共通祖先**として使える情報を既に持っているのに、どの判定でも使われていない。これを使えば上記1のケースは「ローカルのみ変更 → アップロード」と正しく分類できる。

### 対応方針

`localIndex.contentHash` を共通祖先とした**3-way突き合わせ**を導入し、真に分岐している場合だけ競合コピーを作る。判定ロジックはObsidian APIに依存しない純粋関数として切り出し、ユニットテスト対象にする（CLAUDE.mdのテスト方針）。

サーバー側APIの変更は不要。`BootstrapConflict` は既に `localContentHash` / `serverContentHash` / `serverVersionId` を返しており（`packages/shared/src/types.ts`）、`VersionConflictResponse` も `currentVersionId` / `currentContentHash` を持つ。分類はすべてクライアント側で完結できる。

## 実装

### 1. 判定ロジックの切り出し（新規）

`packages/plugin/src/sync/reconcile.ts`

```ts
export type Divergence = 'in-sync' | 'local-changed' | 'server-changed' | 'conflict';

export function classifyDivergence(params: {
  localHash: string;
  serverHash: string;
  /** localIndexに記録された最終同期時のhash（共通祖先）。未同期・記録なしはundefined。 */
  baseHash: string | undefined;
}): Divergence;
```

- `localHash === serverHash` → `in-sync`（内容が同一。競合ではない）
- `baseHash === serverHash` → `local-changed`（ローカルだけが進んだ。アップロードすればよい）
- `baseHash === localHash` → `server-changed`（サーバーだけが進んだ。ダウンロードすればよい）
- それ以外（`baseHash` が両方と異なる、または `undefined`）→ `conflict`

`baseHash` が無い場合を `conflict` に倒すのは安全側の判断。初回接続や `data.json` 喪失時に共通祖先が分からない状態でどちらかを捨てないため、SPEC.md 3.8節の従来挙動を維持する。

### 2. bootstrapのコンフリクト処理

`packages/plugin/src/sync/bootstrap.ts` の `resolveBootstrapConflict()` を、分類してから処理を振り分ける形に変更する（`runBootstrap()` 内の `conflicts` ループ、現状の `bootstrap.ts:140-144`）。

- `local-changed` → `api.putFile(path, content, conflict.serverVersionId)` でアップロードし `localIndex` を更新。
  **`expectedVersionId` に `conflict.serverVersionId` を渡すこと。** 既存の `uploadLocalOnly()` は `null` 固定であり、`putFileVersionIfVersionMatches()`（`packages/worker/src/db.ts:216-233`）のUPSERT条件上、既存のアクティブなファイルに対して `null` を渡すと409になる。ここは `uploadLocalOnly()` を再利用せず、`expectedVersionId` を受け取れる形に一般化する。
  さらに409が返った場合（突き合わせ後にサーバーが動いた）は、真の競合として下記 `conflict` の処理にフォールバックする。
- `server-changed` → 既存の `downloadServerOnly()` と同じ処理でサーバー内容を反映（`writeServerContent()` 側の判定も3-wayになるため二重に守られる）。
- `in-sync` → 何もせず `localIndex` を `conflict.serverVersionId` / `serverContentHash` で更新するだけ。`fileId` が `localIndex` に無い場合だけ、それを得るためにダウンロードする。
- `conflict` → 現状の `resolveBootstrapConflict()`（競合コピー作成 → サーバー内容で上書き → `notifyConflict()`）。

`localIndex` の `baseHash` はロック取得後に `plugin.localIndex.get(path)` から読む。ローカル内容のhashは `runBootstrap()` が既に計算済みの `hashes` Mapを渡して再計算を避ける。

### 3. `writeServerContent()` のdirty判定

`packages/plugin/src/main.ts:175-205`。引数 `meta.contentHash` がサーバー内容のhashなので、そのまま3-way判定に使える。

- `in-sync` → 競合コピー不要。**書き込み自体もスキップ**し `localIndex` の更新のみ行う（同一内容の書き戻しで余計なvault modifyイベントを発火させない）。
- `server-changed` → 競合コピー不要。そのまま上書き（現状と同じ）。
- `local-changed` → 競合コピー不要。サーバー側は共通祖先のままで新しい情報を持たず、一方ローカルには未アップロードの変更があるため、**書き込みを行わず** `localIndex` の追随のみ行う（上書きするとローカルの編集が失われる）。
- `conflict` → 競合コピーを作ってから上書き（現状と同じ）。

`options.allowOverwriteDirty` の扱いは現状通り（呼び出し元が競合コピー作成済みの場合はチェックごとスキップ）。

### 4. PUT 409時の処理

`packages/plugin/src/sync/upload.ts` の `upload()` / `resolveConflict()`。409の `conflict.currentContentHash` と、`upload()` が既に読んでいる `existing?.contentHash`（＝ base）で分類する。

- `in-sync` → サーバーと内容が同一。競合コピー不要、`localIndex` を `currentVersionId` / `currentContentHash` で更新して終了。
- `server-changed` → ローカルは前回同期から変わっていない（内容変化のないmodifyイベント等）。競合コピー不要、サーバー内容をダウンロードして反映。
- `local-changed` → 内容としてはローカルだけが進んでいるがversionIdがずれている。`expectedVersionId` を `conflict.currentVersionId` に差し替えて**1回だけ**再PUTする。再度409になった場合もサーバー内容は共通祖先のままなので、競合コピーを作らず次回起動時の突き合わせに委ねる（無限リトライも巻き戻しも避ける）。
- `conflict` → 現状の `resolveConflict()`。

### 5. 診断ログ

競合コピーを作る直前に、判断根拠を1行で出す（再発時に原因を切り分けられるようにする）。

```ts
console.warn('[synclare] conflict copy', { path, route: 'bootstrap' | 'ws-write' | 'upload-409',
  localHash, serverHash, baseHash });
```

加えて、`upload.ts` の `onCreateOrModify()` などで握り潰しているアップロード失敗（`upload failed`）は、乖離の起点になるためログ文言に「次回起動時に競合として扱われる可能性」を含める。恒久的なリトライ機構は本Issueの範囲外（下記「別Issueに切り出す」）。

## 変更するファイル

| ファイル | 変更内容 |
|---|---|
| `packages/plugin/src/sync/reconcile.ts` | 新規。`classifyDivergence()` |
| `packages/plugin/src/sync/bootstrap.ts` | conflicts処理を分類ベースに変更、`expectedVersionId` を渡せるアップロードへ一般化 |
| `packages/plugin/src/main.ts` | `writeServerContent()` のdirty判定を3-way化、`in-sync` は書き込みスキップ |
| `packages/plugin/src/sync/upload.ts` | 409処理を分類ベースに変更、再PUTのフォールバック |
| `packages/plugin/src/api-client.ts` | 409を`version_conflict`かどうかで切り分け（`throwFor409()`）。Workerは楽観的並行性制御以外でも409を返すため |
| `packages/plugin/test/reconcile.test.ts` | 新規。`classifyDivergence()` の全分岐 |
| `SPEC.md` | 3.3節・3.8節に3-way判定を明記 |

Worker側（`packages/worker`）と `packages/shared` の変更は不要。`packages/worker/src/routes/sync.ts` の `conflicts` は「hashが違う候補」を返すだけの意味に変わるため、コメントのみ実態に合わせて更新する。

### SPEC.mdの更新

3.8節の手順2-3は現在「両方に存在するが `content_hash` が不一致 → コンフリクト」と書かれており、今回の変更はこの記述を変える。以下を明記する。

- サーバーとローカルでhashが不一致の場合、プラグインが保持する最終同期時のhash（共通祖先）と突き合わせ、**片側のみが変更されている場合は通常のアップロード/ダウンロードとして処理**する。
- 双方が共通祖先から変更されている場合、および共通祖先が不明な場合（初回接続・ローカルインデックス喪失）のみconflict-copyを作成する。

3.3節にも、conflict-copyを作るのは「双方が変更されている場合」である旨を1文追記する。

## 検証

1. `pnpm -r typecheck && pnpm -r test && pnpm -r lint`（コミット前に3つとも通す）
2. 新規ユニットテストで `classifyDivergence()` の4分岐を確認
3. 実機での手動確認（TAK-11の一部として実施）:
   - **今回の再現ケース**: PCでノートを編集 → 即座にObsidianを終了（アップロードを完了させない）→ 別端末で新規ファイルを作成 → PCのObsidianを起動。**既存ファイルに競合コピーが作られず、PC側の編集がサーバーへアップロードされる**ことを確認する。
   - **回帰確認（真の競合は従来どおり）**: PCをオフラインにして同じファイルをPC・別端末の両方で別内容に編集 → PCをオンラインにして再起動。conflict-copyが作られ、`Notice` が表示されることを確認する。
   - **回帰確認（通常の双方向同期）**: 片側のみの編集がconflict-copyなしで反映されること。
4. 開発者コンソールに `[synclare] conflict copy` が出た場合は、その `localHash` / `serverHash` / `baseHash` から分類が妥当かを確認する。

## 別Issueに切り出す

本Issueの症状（再起動時のbootstrapによる誤検知）とは別に、調査中に見つかった以下はTAK-20では扱わず、新規Issueとして起票する。

- **WebSocketのkeepaliveがない**: クライアント側にping送信がなく、Durable Object側にも `setWebSocketAutoResponse()` の設定がない（`packages/worker/src/durable-objects/VaultRoom.ts`）。長時間アイドルで接続がhalf-openのまま死ぬと、`close` イベントが飛ばないためプラグインは再接続もフルスキャンもせず、他端末の変更を取りこぼす。これはIssueタイトルの「長時間放置」に直結する可能性がある。
- **デスクトップに復帰トリガーがない**: `packages/plugin/src/main.ts:61-81` はデスクトップで `visibilitychange` / `online` / `focus` のいずれも購読しておらず、スリープ復帰やネットワーク復帰の契機で再同期が走らない。
- **アップロード失敗のリトライがない**: `packages/plugin/src/sync/upload.ts:26-28` などで失敗を `console.error` するだけで、保留キューも再試行もない。これが今回の乖離の主要な起点になり得る。

## Linear運用（CLAUDE.md準拠）

- TAK-20は本文が空なので、着手時に上記の原因・やること・完了条件をチェックリストとして記入する。
- ラベルに `plugin` を追加する（現在は `Bug` のみ）。
- ステータスを `In Progress` に更新する。
- ブランチ: `tak-20-three-way-conflict-detection`
- コミットメッセージ末尾に `TAK-20` を記載する。`main` へ直接コミットせずPRを作る。
