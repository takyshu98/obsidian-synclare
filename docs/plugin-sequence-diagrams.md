# プラグイン実装の読み解き方（シーケンス図）

`packages/plugin/src/`の各モジュールが、どういう順番で・誰から呼ばれているかを追うためのシーケンス図。[docs/sequence-diagrams.md](./sequence-diagrams.md)がWorker側（HTTPエンドポイント視点）なのに対し、こちらはプラグイン内部のクラス・関数間の呼び出しに焦点を当てる。

## 1. プラグイン起動シーケンス（`main.ts` onload）

まず最初に読むべき、全体の配線図。`onload()`が何をどの順番でセットアップするかを示す。

```mermaid
sequenceDiagram
    participant Obsidian
    participant Main as SynclarePlugin (main.ts)
    participant Settings as SynclareSettingTab
    participant Upload as UploadManager
    participant WS as WebSocketClient
    participant Boot as sync/bootstrap.ts

    Obsidian->>Main: onload()
    Main->>Main: loadPluginData()<br/>data.json → settings/localIndex/lastSyncedAt
    Main->>Settings: addSettingTab(new SynclareSettingTab(app, this))
    Main->>Main: workspace.onLayoutReady(callback) を予約

    Main->>Upload: new UploadManager(this)
    Main->>Upload: register()
    Note over Upload: app.vault.on('create'|'modify'|'delete'|'rename')を購読

    Main->>WS: new WebSocketClient(this)
    alt Platform.isDesktopApp
        Main->>WS: start()
    else モバイル
        Main->>WS: start()
        Main->>Main: registerDomEvent(document, 'visibilitychange', callback)
    end

    Note over Obsidian,Main: レイアウト初期化完了後に非同期で発火
    Obsidian-->>Main: onLayoutReadyコールバック実行
    Main->>Main: runBootstrap()（bootstrapRunningで多重実行ガード）
    Main->>Boot: runBootstrap(this)
```

## 2. ローカル編集 → アップロード（`UploadManager`）

ユーザーがノートを保存した瞬間の処理。正常系と409コンフリクトの分岐を1枚にまとめている。

```mermaid
sequenceDiagram
    actor User
    participant Vault as app.vault
    participant Upload as UploadManager
    participant Main as SynclarePlugin
    participant Idx as LocalIndex
    participant Api as ApiClient
    participant Conflict as conflict.ts

    User->>Vault: ノートを編集して保存
    Vault->>Upload: 'modify'イベント (file)
    Upload->>Main: isSelfWrite(file.path)
    Main-->>Upload: false（ユーザー起点の変更）
    Upload->>Upload: upload(file)
    Upload->>Vault: readBinary(file)
    Upload->>Idx: get(file.path)（既知のversionIdを取得）
    Upload->>Api: putFile(path, content, versionId)
    Api->>Api: requestUrl PUT /files/*path

    alt 201 成功
        Api-->>Upload: {fileId, versionId, contentHash}
        Upload->>Idx: set(path, {...})
        Upload->>Main: savePluginData()
    else 409 version_conflict
        Api--)Upload: throw VersionConflictError
        Upload->>Upload: resolveConflict(api, file, content)
        Upload->>Conflict: createConflictCopy(vault, path, content, deviceName)
        Upload->>Api: getFile(path)（サーバーの最新版を取得）
        Api-->>Upload: {content, fileId, versionId, contentHash}
        Upload->>Main: writeServerContent(path, content, {...})
        Upload->>Main: notifyConflict(path)
    end
```

`delete`/`rename`イベントも同じ`isSelfWrite`ガード付きの入口を通り、それぞれ`UploadManager.delete()`/`rename()`が対応するAPI（`deleteFile`/`renameFile`）を呼ぶ（図は省略、`upload()`と対称的な作り）。

## 3. 自己エコー防止の仕組み（`pendingSelfWrites`）

サーバー起点でVaultに書き込むと、その書き込み自体がまた`app.vault`のイベントを発火させる。これを再アップロードループさせないための、全モジュール共通の仕組み。

```mermaid
sequenceDiagram
    participant Src as 呼び出し元<br/>(WebSocketClient / bootstrap.ts / full-scan.ts)
    participant Main as SynclarePlugin
    participant Vault as app.vault
    participant Upload as UploadManager

    Src->>Main: writeServerContent(path, content, meta)
    Main->>Main: pendingSelfWrites.add(path)
    Main->>Vault: modifyBinary(file, content)<br/>／createBinary(path, content)
    Vault-->>Upload: 'modify'（または'create'）イベント発火
    Upload->>Main: isSelfWrite(path)
    Main->>Main: pendingSelfWritesにpathがある<br/>→削除してtrueを返す（印は使い捨て）
    Main-->>Upload: true
    Upload->>Upload: 即return（再アップロードしない）
    Main->>Main: localIndex.set(path, meta)
    Main->>Main: savePluginData()
```

`deleteLocalFile`/`renameLocalFile`も同じパターン（先に`pendingSelfWrites`へ印を付けてからVault操作）。

## 4. WebSocket受信メッセージの分岐処理（`WebSocketClient.applyRemoteChange`）

他デバイスからの`file_changed`通知を受け取った後の判定ロジック。削除・リネーム・ダウンロードの3パターンに分岐する。

```mermaid
sequenceDiagram
    participant DO as VaultRoom (Durable Object)
    participant WS as WebSocketClient
    participant Idx as LocalIndex
    participant Main as SynclarePlugin
    participant Api as ApiClient

    DO--)WS: WebSocketフレーム: file_changed
    WS->>WS: handleMessage(data) → JSON.parse
    WS->>WS: applyRemoteChange(message)

    alt message.deletedAt がある
        WS->>Main: deleteLocalFile(message.path)
    else
        WS->>Idx: findPathByFileId(message.fileId)
        opt 同一fileIdが別パスに存在（＝他デバイスでのrename）
            WS->>Main: renameLocalFile(existingPath, message.path)
        end
        WS->>Idx: get(message.path)
        alt versionIdが既に一致
            WS->>WS: 何もしない（反映済み、renameのみで完了）
        else 未反映（新規 or rename後に内容も変わっている）
            WS->>Api: getFile(message.path)
            Api-->>WS: {content, fileId, versionId, contentHash}
            WS->>Main: writeServerContent(message.path, content, {...})
        end
    end
```

## 5. 起動時ブートストラップの内部呼び出し（`sync/bootstrap.ts`）

`main.ts`の`runBootstrap()`から実際に処理を委譲される先。1つの関数で「ローカル削除の伝播」「hash突き合わせ」「4並列での反映」まで一気通貫に行う。

```mermaid
sequenceDiagram
    participant Main as SynclarePlugin
    participant Boot as sync/bootstrap.ts
    participant Vault as app.vault
    participant Api as ApiClient
    participant Idx as LocalIndex
    participant Conc as concurrency.ts
    participant Conflict as conflict.ts

    Main->>Boot: runBootstrap(plugin)
    Boot->>Vault: getFiles()（現在のVault内全ファイル）
    Boot->>Idx: paths()（既知だが今は無いpathを検出）
    loop 消えたpathごと
        Boot->>Api: deleteFile(path, versionId)
        Boot->>Idx: delete(path)
    end
    Boot->>Main: savePluginData()

    Boot->>Vault: 全ファイルをreadBinary → sha256Hex
    Boot->>Api: bootstrapStart()
    Api-->>Boot: {sessionId}

    loop 100件ずつバッチ
        Boot->>Api: bootstrapBatch({sessionId, entries})
        Api-->>Boot: {localOnly, conflicts, matched}
        Boot->>Idx: matchedを直接set()（再DL不要）
    end
    Boot->>Main: savePluginData()

    Boot->>Api: bootstrapComplete({sessionId})
    Api-->>Boot: {toDownload, serverTime}

    Boot->>Conc: runWithConcurrencyLimit(localOnly, 4, uploadLocalOnly)
    Boot->>Conc: runWithConcurrencyLimit(conflicts, 4, resolveBootstrapConflict)
    Note over Conflict: resolveBootstrapConflict内でcreateConflictCopy→<br/>getFile→writeServerContent→notifyConflictを実行<br/>（図2の409分岐と同じパターン）
    Boot->>Conc: runWithConcurrencyLimit(toDownload, 4, downloadServerOnly)

    Boot->>Main: plugin.lastSyncedAt = serverTime
    Boot->>Main: savePluginData()
```

## 読み解きの起点

コードを初めて読むときは 1→2→3→4→5 の順に読むと、`main.ts`が薄いオーケストレーション層で、実際のロジックが`sync/*.ts`の各モジュールに分かれている構造が掴みやすい。特に3（自己エコー防止）は2・4・5すべてから間接的に使われる共通基盤なので、先に理解しておくと残りが読みやすくなる。
