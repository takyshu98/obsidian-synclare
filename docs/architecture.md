# アーキテクチャ構成図

`SPEC.md`の設計判断と、`packages/worker/src/*`・`packages/plugin/src/*`の実装に基づく構成図。
時系列の呼び出しフローは [sequence-diagrams.md](./sequence-diagrams.md)（Workerエンドポイント）と
[plugin-sequence-diagrams.md](./plugin-sequence-diagrams.md)（プラグイン内部）を参照。

## 1. 全体構成

Workersを唯一の入口とし、ファイル本体はR2、メタデータはD1、接続中デバイスへの通知はDurable Objectが担う。
R2への直PUT（presigned URL）は行わず、書き込みは必ずWorkerを経由させることで認証と整合性チェックを一箇所に集約している（SPEC.md 3.6節）。

```mermaid
flowchart LR
    subgraph DevA["デバイスA（編集した側）"]
        PA["Obsidianプラグイン"]
    end
    subgraph DevB["デバイスB（受け取る側）"]
        PB["Obsidianプラグイン"]
    end

    subgraph CF["Cloudflare"]
        W["Workers<br/>認証 / ファイルCRUD<br/>ブートストラップ突合 / 世代GC"]
        DO["Durable Object: VaultRoom<br/>Vaultごとに1インスタンス<br/>WebSocket Hibernation"]
        R2[("R2: synclare-files<br/>本体・過去バージョン<br/>key = vaultId/fileId/versionId")]
        D1[("D1: synclare-db<br/>vaults / devices / files<br/>file_versions / ws_tickets")]
    end

    PA -->|"① PUT /files/*path"| W
    W -->|"② 本体を put"| R2
    W -->|"③ メタデータ更新（batch）"| D1
    W -->|"④ broadcastFileChanged()"| DO
    DO -.->|"⑤ file_changed<br/>（確立済みWS上を流れる）"| PB
    PB -->|"⑥ GET /files/*path"| W
    PB -.->|"WS確立時のみ（4章）"| W
```

通知（⑤）が運ぶのは「変わった」という事実（`path` / `fileId` / `versionId` / `deletedAt`）だけで、
本体は受信側が改めてWorkerから取りに行く（⑥）。図は片方向のみを描いているが、両デバイスとも同じ経路を対称に使う。

> **⑤の線について**: これは独立した通信経路ではなく、**確立済みのWebSocket上を流れるメッセージ**を表す。
> 接続そのものはWorkerがチケットを検証してDOへ転送し、DOが返した101レスポンスをWorkerが返すことで張られる（4章、`routes/ws.ts`）。
> 張られたあとは`acceptWebSocket()`によりDOが接続を終端するため、
> `broadcastFileChanged()`の`ws.send()`ごとにWorkerのハンドラが呼ばれることはない。
> Hibernation APIを使っているため、DOがメモリから退避されても接続自体は維持される。

| コンポーネント | 責務 | 選定理由 |
|---|---|---|
| Workers | デバイス認証、ファイルCRUD、初回突合API、世代GC | 全リクエストの唯一の入口 |
| Durable Objects | Vaultごとに1インスタンス。接続中デバイスへの変更通知 | 同一Vaultの全接続を1箇所で握れる。Hibernation APIでアイドル時のコストを抑制 |
| R2 | ファイル本体と過去バージョンのBlob | エグレス無料。モバイルでの受信コストを気にせず全文取得できる |
| D1 | Vault / Device / File / FileVersion のメタデータ | 差分判定・楽観ロック・GCがSQLで書ける。`batch()`でトランザクションが取れる |

## 2. 書き込み経路と楽観的並行性制御

クライアントは自分が最後に見たバージョンを`X-Expected-Version-Id`で申告し、Workerは
「現在の`current_version_id`が申告値と一致するときだけ更新する」条件付き書き込みを行う。
「読んでから書く」と両者の間に隙間ができるため、比較・`files`更新・`file_versions`追加を
D1の`batch()`で1トランザクションにまとめている（`worker/src/db.ts`の`putFileVersionIfVersionMatches`）。

```mermaid
flowchart LR
    REQ["PUT /files/note.md<br/>X-Expected-Version-Id: v1<br/>body: ファイル全体"]
    PUT["R2に本体をput<br/>key = …/fileId/v2"]
    CAS{"D1 batch（原子的）<br/>current_version_id == v1 ?"}
    OK["201 Created<br/>files.current_version_id = v2<br/>file_versions に v2 を追加"]
    NG["409 version_conflict<br/>孤立したR2オブジェクトを削除<br/>現在の versionId / hash を返す"]
    CC["クライアントが conflict-copy を作成し<br/>サーバー内容で上書き（3.3節）"]

    REQ --> PUT --> CAS
    CAS -->|一致| OK
    CAS -->|"不一致（他デバイスが先に更新）"| NG --> CC
```

本体を先にR2へ置く構造上、比較に負けた経路では**どの`file_versions`行からも参照されない孤立オブジェクト**が残る。
GCはメタデータを辿って削除するためこれを回収できず、409を返す前にその場で削除している（`routes/files.ts`）。

## 3. 3つの同期トリガ

Vaultは「ただのフォルダとMarkdownファイル」であり、Obsidianが起動していない間にも外部ツールが中身を書き換えうる。
加えてiOSはバックグラウンドでのWebSocket維持もファイル監視もほぼ許さない（SPEC.md 3.2節）。
そのため常時接続に加えて「起動したら必ず突き合わせる」経路が必要になる。

```mermaid
flowchart TD
    S(["アプリ起動 / フォアグラウンド復帰"]) --> B
    B["① runBootstrap()<br/>全ファイルのSHA-256を100件ずつ送って突合<br/>→ 上り / 下り / 競合 に分類"]
    B --> WS["② WebSocket接続中<br/>file_changed を受信 → 該当1ファイルだけGET"]
    WS -->|切断| BO["③ exponential backoff<br/>1→2→4…最大30秒"]
    BO -->|再接続成功| FS["④ runFullScan()<br/>GET /sync/changes?since=lastSyncedAt<br/>updated_at基準の差分だけ取得"]
    FS --> WS
```

突き合わせの粒度がトリガごとに違う点が要である。

| トリガ | 発火タイミング | 突き合わせの根拠 | 用途 |
|---|---|---|---|
| ① `runBootstrap()` | 起動時・モバイルのフォアグラウンド復帰時 | **実ファイルの内容ハッシュ** | プラグインが動いていない間の外部編集も検出できる（重いぶん起動時に限定） |
| ② WebSocket | 接続中つねに | サーバーからのpush通知 | ほぼ即時反映 |
| ④ `runFullScan()` | WebSocket再接続直後 | サーバーの`files.updated_at` | 切断中に取りこぼした通知の回収（軽量） |

> **クロックスキューの穴**: `since`の基準時刻をWorkerランタイムの時計で作ると、D1の`strftime('now')`が刻む`updated_at`とずれ、
> 「今回の結果にも次回の`since`にも入らない」変更が生まれる。基準時刻は必ずD1自身から取得し（`getCurrentD1Timestamp`）、
> それをクエリの上限とレスポンスの`serverTime`の両方に使う（`routes/sync.ts`）。

## 4. WebSocket接続の認証

通常のAPIは`Authorization: Bearer`で認証できるが、モバイルでも使えるグローバルの`WebSocket`はカスタムヘッダを送れず、
認証情報をクエリ文字列に載せるしかない。デバイストークンをそのままURLに置けばプロキシやアクセスログに残り続けるため、
認証済みHTTPリクエストで**60秒だけ有効な使い捨てチケット**を先に発行し、URLにはそれを載せる。

```mermaid
flowchart LR
    P["プラグイン<br/>requestUrl() ＋ グローバルWebSocket"]
    W["Workers<br/>/ws/ticket・/ws<br/>Upgradeヘッダを確認してから消費"]
    T[("D1: ws_tickets<br/>expires_at / used_at")]
    DO["VaultRoom（DO）<br/>acceptWebSocket() → 101"]

    P -->|"① POST /ws/ticket（Bearer）"| W
    W <-->|"発行 / 消費"| T
    W -->|"② ticket（TTL 60秒・1回限り）"| P
    P -->|"③ wss /ws?ticket=…"| W
    W -->|"④ X-Device-Id 付きで転送"| DO
```

- アップグレード要求でないリクエストではチケットを消費しない。先に消費すると直後の本来のハンドシェイクが401で落ちるため（`routes/ws.ts`）。
- デバイス認証はWorker側で完結させ、DOへは検証済みの`X-Device-Id`だけを渡す。
  DOはこのIDをソケットのタグに持たせ、ブロードキャスト時に**変更の発生源だけを除外**する（自分の書き込みが自分に返らない）。

## 5. データモデル

履歴の実体は`file_versions`、現在位置を指すポインタが`files.current_version_id`。
リネームは`file_id`を変えずに`path`だけ書き換えるため、名前を変えても履歴が途切れない（SPEC.md 3.9節）。
削除も物理削除せず`deleted_at`を立てるだけで、最終バージョンの本体はR2に残る（3.4節）。

```mermaid
erDiagram
    vaults ||--o{ devices : "vault_id"
    vaults ||--o{ files : "vault_id"
    files ||--o{ file_versions : "file_id"
    devices ||--o{ file_versions : "device_id"

    vaults {
        TEXT id PK
        TEXT name
        TEXT created_at
    }
    devices {
        TEXT id PK
        TEXT vault_id FK
        TEXT name
        TEXT token_hash "SHA-256。平文は発行時のみ"
        TEXT last_seen_at
        TEXT revoked_at "個別失効"
    }
    files {
        TEXT id PK
        TEXT vault_id FK
        TEXT path "renameで更新"
        TEXT current_version_id "FK制約なし（相互参照）"
        TEXT deleted_at "ソフトデリート"
        TEXT updated_at "差分スキャンの基準"
    }
    file_versions {
        TEXT id PK
        TEXT file_id FK
        TEXT r2_key "vaultId/fileId/versionId"
        TEXT content_hash
        INTEGER size
        TEXT device_id FK
        TEXT created_at
    }
```

- `files.current_version_id` → `file_versions.id` は論理参照のみ。両テーブルが相互参照するためSQLiteのFK制約は張らず、
  アプリケーション層（`worker/src/db.ts`）で整合性を担保する。
- アップロード時に「`file_versions`行の追加」と「`files.current_version_id`の更新」を同一トランザクションに入れているのは、
  **ポインタが指す先の行がまだ存在しない中間状態**をGETやフルスキャンから観測させないためでもある。
- 1ファイルにつき直近20世代まで保持し、超過分はD1の行とR2のオブジェクトを合わせて削除する（`gc.ts`）。
- 補助テーブル: `ws_tickets`（WS用ワンタイムチケット）、`bootstrap_seen_paths`（突合セッションの一時作業表）。

## 6. 競合の扱い

自動マージは行わない。競合を検出したらローカル側の内容を
`ノート (conflicted copy, デバイス名, 日時).md` として退避したうえでサーバー内容を反映し、マージはユーザーに委ねる（3.3節）。

競合が生まれる経路は2つある。

1. `PUT` / `DELETE` / `PATCH` が409を返したとき（2章の分岐）
2. 起動時の全件突合で、同じ`path`の内容ハッシュがローカルとサーバーで食い違ったとき（3.8節）

後者でローカル優先の自動上書きをしないのは、前者と挙動を揃えるため。

クライアント側ではこれを支えるために2つの仕掛けを置いている。

- **PathLock** (`plugin/src/sync/path-lock.ts`) — path単位で非同期処理を直列化する。
  WebSocket受信・アップロード・フルスキャン・初回突合が同じファイルへ同時に書き込み、新しい内容が古い内容に上書きされる事故を防ぐ。
- **自己エコーの抑制** (`main.ts`の`pendingSelfWrites`) — サーバー内容をローカルへ書き戻すと`vault.on('modify')`が発火する。
  そのまま拾えば再アップロードの無限ループになるため、書き込み直前に対象pathへ印を付け、イベントハンドラ側で1回だけ無視する。

## 7. 設計上の割り切り

| 論点 | 採用した方針 | 手放したもの |
|---|---|---|
| 暗号化 | TLS＋Cloudflare側の保存時暗号化のみ。E2Eは行わない | 鍵配布・パス名の暗号化・サーバー側での差分判定不可という複雑さを回避 |
| 同期粒度 | 差分ではなくファイル全体を毎回送受信 | 帯域。Markdown中心なら問題にならない規模と判断 |
| 競合解決 | 自動マージなし。conflict-copyを作って手動マージ | 「勝手に壊れない」ことと引き換えにユーザーの手間が残る |
| リネーム検知 | `rename`イベントが取れる場面のみ追跡。フルスキャンでは削除＋新規扱い | ハッシュからの推定検出。同一内容ファイルが複数あると曖昧になるため見送り |
| 添付ファイル | バイナリもテキストと同じ経路でWorker経由PUT | presigned URLによるR2直PUT（負荷がボトルネックになった時点の拡張余地） |
| トークン保管 | Obsidianの制約上`data.json`に平文保存 | 回避不能。代わりにデバイス・Vault単位にスコープし個別失効可能にした |
