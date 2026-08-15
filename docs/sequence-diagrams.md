# Workerエンドポイントの呼び出しフロー

`packages/worker/src/routes/*.ts`・`VaultRoom.ts`・`packages/plugin/src/sync/*.ts`の実装に基づく、代表的な4つの呼び出しフローをMermaidシーケンス図でまとめる。

## 1. プロビジョニング（Vault・デバイス登録）

管理者（自分）がADMIN_SECRETを使って直接叩く、唯一「人間が手動で呼ぶ」フロー。

```mermaid
sequenceDiagram
    actor Admin as 管理者(自分)
    participant Worker
    participant D1

    Admin->>Worker: POST /admin/vaults<br/>Authorization: Bearer ADMIN_SECRET
    Worker->>Worker: verifyAdminSecret()
    Worker->>D1: INSERT INTO vaults
    D1-->>Worker: vaultId
    Worker-->>Admin: 201 {vaultId, name, createdAt}

    Admin->>Worker: POST /admin/devices<br/>{vaultId, name}
    Worker->>Worker: verifyAdminSecret()
    Worker->>D1: SELECT vaults / INSERT INTO devices<br/>(token_hashのみ保存)
    D1-->>Worker: deviceId
    Worker-->>Admin: 201 {deviceId, token}<br/>※平文tokenはこの応答のみ
```

## 2. 通常のライブ同期（PUT → WebSocketブロードキャスト）

DeviceBは事前に`GET /ws?token=...`でWebSocket接続済みという前提。

```mermaid
sequenceDiagram
    participant A as DeviceA（編集した端末）
    participant Worker
    participant D1
    participant R2
    participant DO as VaultRoom (Durable Object)
    participant B as DeviceB（WS接続中）

    A->>A: app.vault.on('modify') 発火
    A->>Worker: PUT /files/note.md<br/>Bearer tokenA, X-Expected-Version-Id: v1
    Worker->>Worker: authenticateDevice(tokenA)
    Worker->>D1: SELECT files（バージョン競合チェック）
    D1-->>Worker: currentVersionId = v1（一致）
    Worker->>R2: PUT vaultId/fileId/v2（本文）
    Worker->>D1: INSERT file_versions / UPDATE files
    Worker->>DO: broadcastFileChanged({path, versionId:v2, deviceId:A})
    Worker-->>A: 201 {fileId, versionId:v2, contentHash}
    DO->>B: WebSocket push: file_changed
    B->>B: localIndexのversionIdと不一致→未反映と判断
    B->>Worker: GET /files/note.md<br/>Bearer tokenB
    Worker->>D1: SELECT files / file_versions
    Worker->>R2: GET vaultId/fileId/v2
    R2-->>Worker: 本文
    Worker-->>B: 200 本文 + X-Version-Id: v2
    B->>B: writeServerContent()でローカルVaultへ書き込み
```

`broadcastFileChanged`は発生源（DeviceA）を除外して送るため、AにはWS通知は届かない（自己エコー防止）。

## 3. 起動時ブートストラップ（3.8節の全件突き合わせ）

プラグイン起動・フォアグラウンド復帰のたびに走るフロー。

```mermaid
sequenceDiagram
    participant P as プラグイン（起動時）
    participant Worker
    participant D1

    P->>Worker: POST /sync/bootstrap/start
    Worker-->>P: {sessionId}

    loop ローカル全ファイルを100件ずつ
        P->>P: 各ファイルのcontentHashを計算
        P->>Worker: POST /sync/bootstrap/batch<br/>{sessionId, entries:[...]}
        Worker->>D1: pathで一括検索 + bootstrap_seen_pathsへ記録
        Worker-->>P: {localOnly, conflicts, matched}
        P->>P: matchedはlocalIndexへ即反映（再DL不要）
    end

    P->>Worker: POST /sync/bootstrap/complete<br/>{sessionId}
    Worker->>D1: SELECT files WHERE path NOT IN (seen_paths)
    Worker->>D1: DELETE FROM bootstrap_seen_paths
    Worker-->>P: {toDownload, serverTime}

    par 4並列で処理
        P->>Worker: localOnly分をPUT /files/*
    and
        P->>Worker: conflicts分はconflict-copy作成後GET /files/*で上書き
    and
        P->>Worker: toDownload分をGET /files/*
    end
```

## 4. コンフリクト発生時（409）

```mermaid
sequenceDiagram
    participant A as DeviceA
    participant Worker
    participant D1

    A->>Worker: PUT /files/note.md<br/>X-Expected-Version-Id: v1（古い）
    Worker->>D1: SELECT files WHERE path=...
    D1-->>Worker: currentVersionId = v2（他デバイスが先に更新済み）
    Worker-->>A: 409 {error:"version_conflict", currentVersionId:v2, currentContentHash}
    A->>A: createConflictCopy()<br/>自分の変更を"(conflicted copy, ...)"として保存
    A->>Worker: GET /files/note.md
    Worker-->>A: 200 本文(v2)
    A->>A: writeServerContent()で元パスをv2に上書き
    A->>A: notifyConflict() → Notice表示
```

## 補足

2〜4のいずれも認証は`authenticateDevice()`（Bearerトークン→D1の`token_hash`照合）を経由しており、1のみ`verifyAdminSecret()`（`ADMIN_SECRET`との定数時間比較）という別経路になっている。この2系統の認証がすべてのエンドポイントの入り口。
