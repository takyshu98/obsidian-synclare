# Workerエンドポイントの呼び出しフロー

`packages/worker/src/routes/*.ts`・`VaultRoom.ts`・`packages/plugin/src/sync/*.ts`の実装に基づく、代表的な呼び出しフローをMermaidシーケンス図でまとめる。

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

## 2. WebSocket接続の確立

`main.ts`の`WebSocketClient.start()`（プラグイン起動時・モバイルのフォアグラウンド復帰時）で開始される。グローバルWebSocket APIはカスタムヘッダを送れないため、認証トークンはクエリパラメータで渡す（`routes/ws.ts`のコメント参照）。

```mermaid
sequenceDiagram
    participant B as DeviceB（プラグイン）
    participant Worker as Worker (routes/ws.ts)
    participant DO as VaultRoom (Durable Object)

    Note over B: WebSocketClient.start()
    B->>Worker: GET /ws?token=tokenB<br/>Upgrade: websocket
    Worker->>Worker: authenticateTokenValue(tokenB)
    alt トークン不正
        Worker-->>B: 401 unauthorized
    else Upgradeヘッダなし
        Worker-->>B: 426 expected websocket upgrade
    else トークン正当 かつ Upgrade: websocket
        Worker->>Worker: env.VAULT_ROOM.idFromName(vaultId)でスタブ取得
        Worker->>DO: fetch(request)<br/>X-Device-Id ヘッダを付与して転送
        DO->>DO: new WebSocketPair()
        DO->>DO: ctx.acceptWebSocket(server, [deviceId])<br/>（Hibernation API）
        DO->>DO: server.serializeAttachment({deviceId})<br/>（ブロードキャスト時の発生源除外用）
        DO-->>Worker: 101 Switching Protocols<br/>(Response.webSocket = client)
        Worker-->>B: 101 Switching Protocols
        Note over B,DO: WebSocket確立。以降は双方向のフレームのみ<br/>（HTTPリクエスト/レスポンスのやり取りではない）
    end
```

## 3. 接続中のライブ同期（PUT → WebSocketブロードキャスト）

DeviceBは前段（2.）で接続済みという前提。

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
    DO->>DO: ctx.getWebSockets()を走査し<br/>attachment.deviceId===A のソケットは除外
    DO--)B: WebSocketフレーム送信: file_changed
    Worker-->>A: 201 {fileId, versionId:v2, contentHash}
    B->>B: localIndexのversionIdと不一致→未反映と判断
    B->>Worker: GET /files/note.md<br/>Bearer tokenB
    Worker->>D1: SELECT files / file_versions
    Worker->>R2: GET vaultId/fileId/v2
    R2-->>Worker: 本文
    Worker-->>B: 200 本文 + X-Version-Id: v2
    B->>B: writeServerContent()でローカルVaultへ書き込み
```

`broadcastFileChanged`は発生源（DeviceA）を除外して送るため、AにはWSフレームは届かない（自己エコー防止）。DeviceA自身のPUTへのレスポンス（201）とDeviceBへのWSブロードキャストは並行して行われる。

## 4. WebSocket切断・再接続（exponential backoff）

`sync/websocket-client.ts`の実装。ネットワーク切断・Durable Objectのeviction等でいつでも起こり得る。

```mermaid
sequenceDiagram
    participant B as DeviceB
    participant Worker as Worker (routes/ws.ts)
    participant DO as VaultRoom

    Note over B,DO: 何らかの理由で接続が切れる
    DO--xB: close event
    B->>B: ws.addEventListener('close')<br/>→ scheduleReconnect()
    Note over B: 1秒後にリトライ（INITIAL_BACKOFF_MS）
    B->>Worker: GET /ws?token=tokenB（再接続試行1）
    Worker--xB: 失敗（ネットワーク未回復等）
    B->>B: scheduleReconnect()<br/>次は2秒後（バックオフ倍加、上限30秒）
    Note over B: 2秒後にリトライ
    B->>Worker: GET /ws?token=tokenB（再接続試行2）
    Worker->>DO: fetch(...)（2.と同じ確立フロー）
    DO-->>B: 101 Switching Protocols
    B->>B: open イベント: reconnectAttempt を 0 にリセット
    B->>B: hasConnectedBefore=true なので<br/>plugin.runFullScan() を実行（3.11節）
    B->>Worker: GET /sync/changes?since=lastSyncedAt
    Worker->>D1: SELECT files WHERE vault_id=? AND updated_at > ?
    Worker-->>B: {files:[...], serverTime}
    B->>B: 差分があった各ファイルをGET /files/*で取得し反映
```

「再接続後は必ずフルスキャンする」のは、切断中に届いたはずのブロードキャストを取りこぼしている可能性があるため（3.11節）。

## 5. 起動時ブートストラップ（3.8節の全件突き合わせ）

プラグイン起動・モバイルのフォアグラウンド復帰のたびに走るフロー（WebSocket接続とは独立に、`main.ts`の`onLayoutReady`/`visibilitychange`から呼ばれる）。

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

## 6. コンフリクト発生時（409）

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

- 1のみ`verifyAdminSecret()`（`ADMIN_SECRET`との定数時間比較）で認証し、2〜6はすべて`authenticateDevice()`/`authenticateTokenValue()`（Bearerトークン→D1の`token_hash`照合）を経由する。この2系統の認証がすべてのエンドポイントの入り口。
- WebSocket（2〜4）はデスクトップは常時、モバイルはフォアグラウンド中のみ有効（`main.ts`参照）。バックグラウンド遷移時はDeviceB側から能動的に切断し、再接続はしない。
