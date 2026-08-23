import { isSafeVaultPath } from '@synclare/shared';
import { Notice, Platform, Plugin, TFile, TFolder } from 'obsidian';
import { ApiClient } from './api-client.js';
import { sha256Hex } from './hash.js';
import { LocalIndex, type LocalIndexData, type LocalIndexEntry } from './local-index.js';
import { DEFAULT_SETTINGS, SynclareSettingTab, type SynclareSettings } from './settings.js';
import { runBootstrap } from './sync/bootstrap.js';
import { createConflictCopy, logConflictCopy } from './sync/conflict.js';
import { runFullScan } from './sync/full-scan.js';
import { PathLock } from './sync/path-lock.js';
import { classifyDivergence } from './sync/reconcile.js';
import { UploadManager } from './sync/upload.js';
import { parentFolderPath } from './sync/vault-paths.js';
import { WebSocketClient } from './sync/websocket-client.js';

interface PluginData {
  settings: SynclareSettings;
  localIndex: LocalIndexData;
  lastSyncedAt: string | null;
}

export default class SynclarePlugin extends Plugin {
  settings: SynclareSettings = DEFAULT_SETTINGS;
  localIndex: LocalIndex = new LocalIndex();
  /** /sync/changes の基準時刻（3.11節の軽量差分スキャン用）。3.8節の全件突き合わせ完了時にも更新する。 */
  lastSyncedAt: string | null = null;

  /** writeServerContentによる書き込みで発火するvaultイベントを無視するための印（自己エコー防止、5節step4）。 */
  private readonly pendingSelfWrites = new Set<string>();

  /**
   * pathごとの同期操作を直列化するロック。WebSocket受信・アップロード・フルスキャン・
   * ブートストラップが同一pathに同時に書き込むことによる競合を防ぐ。
   */
  readonly pathLock = new PathLock();

  private uploadManager: UploadManager | null = null;
  private webSocketClient: WebSocketClient | null = null;
  private bootstrapRunning = false;

  async onload(): Promise<void> {
    await this.loadPluginData();
    this.addSettingTab(new SynclareSettingTab(this.app, this));

    // SPEC.md 3.2節: デスクトップ・モバイル共通で、起動時に3.8節スタイルの
    // 全件突き合わせを実行する（Obsidianを閉じている間の外部編集を取りこぼさないため）。
    // vault/workspaceの初期化が終わってから実行するためonLayoutReadyを使う。
    this.app.workspace.onLayoutReady(() => {
      void this.runBootstrap().catch((error) => {
        console.error('[synclare] startup bootstrap failed', error);
      });
    });

    // app.vaultのイベント購読自体はプラットフォーム非依存で安全（アプリがサスペンド中は
    // そもそもJSが実行されずイベントも発火しないため、モバイルで登録しっぱなしにしても
    // バックグラウンド動作の制約には抵触しない）。
    this.uploadManager = new UploadManager(this);
    this.uploadManager.register();

    this.webSocketClient = new WebSocketClient(this);

    if (Platform.isDesktopApp) {
      // デスクトップはウィンドウが最小化・非フォーカスでも接続を維持し続ける。
      this.webSocketClient.start();
    } else {
      // SPEC.md 3.2節が禁じているのは「バックグラウンドでの」接続維持であり、
      // フォアグラウンド中はモバイルでもWebSocketによるライブ同期を行って構わない。
      // WebViewのvisibilitychangeでフォアグラウンド/バックグラウンドの遷移を検知し、
      // 復帰時は接続開始＋3.8節スタイルの全件突き合わせ（アプリ起動時の代替、上記参照）、
      // 離脱時は接続を切ってバッテリー・無駄な再接続試行を避ける。
      this.webSocketClient.start();
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void this.runBootstrap().catch((error) => {
            console.error('[synclare] resume bootstrap failed', error);
          });
          this.webSocketClient?.start();
        } else {
          this.webSocketClient?.stop();
        }
      });
    }
  }

  onunload(): void {
    this.webSocketClient?.stop();
  }

  async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PluginData> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...raw?.settings };
    this.localIndex = new LocalIndex(raw?.localIndex ?? {});
    this.lastSyncedAt = raw?.lastSyncedAt ?? null;
  }

  async savePluginData(): Promise<void> {
    const data: PluginData = {
      settings: this.settings,
      localIndex: this.localIndex.toJSON(),
      lastSyncedAt: this.lastSyncedAt,
    };
    await this.saveData(data);
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
  }

  /** サーバーURL・トークンが未設定の場合はnull（設定タブでの入力を促す）。 */
  getApiClient(): ApiClient | null {
    if (!this.settings.serverUrl || !this.settings.token) return null;
    return new ApiClient(this.settings.serverUrl, this.settings.token);
  }

  /**
   * pathが直前のwriteServerContent呼び出しによる書き込みであれば真を返し、印を消費する。
   * upload.ts等のvaultイベントハンドラは、これが真の場合そのイベントを無視して
   * サーバーへの再アップロードを防ぐ。
   */
  isSelfWrite(path: string): boolean {
    if (this.pendingSelfWrites.has(path)) {
      this.pendingSelfWrites.delete(path);
      return true;
    }
    return false;
  }

  /**
   * pendingSelfWritesへの印付けと、対応するvault操作を対にして実行する。
   * 操作が例外を投げた場合は対応するvaultイベントが発火しないため、印を残さず
   * ここで消費する（残ったままだと後続の本物のユーザー操作を誤って無視してしまう）。
   */
  private async runSelfWrite(path: string, operation: () => Promise<unknown>): Promise<void> {
    this.pendingSelfWrites.add(path);
    try {
      await operation();
    } catch (error) {
      this.pendingSelfWrites.delete(path);
      throw error;
    }
  }

  /**
   * pathの親フォルダが存在しなければ再帰的に作成する。空のVaultへnotes/sub/file.md
   * のようなネストしたサーバー側ファイルを初めてダウンロードする際に必要
   * （createBinary/renameは親フォルダの存在を前提とするため）。
   */
  private async ensureParentFolderExists(path: string): Promise<void> {
    const parent = parentFolderPath(path);
    if (!parent) return;

    const existing = this.app.vault.getAbstractFileByPath(parent);
    if (existing instanceof TFolder) return;
    if (existing) return; // 同名の非フォルダが既に存在する異常系はcreateBinary側のエラーに委ねる

    await this.ensureParentFolderExists(parent);
    try {
      await this.app.vault.createFolder(parent);
    } catch (error) {
      // 並行するダウンロード（bootstrap.tsのCONCURRENCY等）が同じフォルダを
      // 既に作成済みの場合は無視する。
      if (!(this.app.vault.getAbstractFileByPath(parent) instanceof TFolder)) throw error;
    }
  }

  /**
   * サーバー側の内容をローカルVaultへ反映する（WebSocket受信・フルスキャン・
   * コンフリクト解決からの復元など、サーバー起点の書き込みで共通して使う）。
   *
   * ローカルに同名ファイルが存在する場合は、ローカル内容・サーバー内容・localIndexに
   * 記録された最終同期時の内容（共通祖先）の3者を突き合わせ（reconcile.ts）、双方が
   * 変化している場合だけconflict-copyへ退避してからサーバー内容を反映する。
   * options.allowOverwriteDirtyは、呼び出し元が既にconflict-copyを作成済みで
   * このチェックが不要な場合（upload.ts/bootstrap.tsのコンフリクト解決）に使う。
   */
  async writeServerContent(
    path: string,
    content: ArrayBuffer,
    meta: LocalIndexEntry,
    options: { allowOverwriteDirty?: boolean } = {},
  ): Promise<void> {
    if (!isSafeVaultPath(path)) {
      console.error('[synclare] refusing to write unsafe path', path);
      return;
    }

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile && !options.allowOverwriteDirty) {
      const localContent = await this.app.vault.readBinary(existing);
      const localHash = await sha256Hex(localContent);
      const baseHash = this.localIndex.get(path)?.contentHash;
      const divergence = classifyDivergence({
        localHash,
        serverHash: meta.contentHash,
        baseHash,
      });

      if (divergence === 'in-sync' || divergence === 'local-changed') {
        // in-sync: 内容は既にサーバーと同一。書き戻しても中身は変わらず、無駄なvault
        // modifyイベント（=再アップロード）を誘発するだけ。
        // local-changed: サーバーの内容は共通祖先のままで（versionIdだけが進んでいる）
        // 新しい情報を持たない。一方ローカルには未アップロードの変更があるため、
        // 上書きするとそれを失う。
        // どちらも書き込みは行わず、次回のアップロードが最新のexpectedVersionIdを
        // 使えるようローカルインデックスだけ追随させる。
        this.localIndex.set(path, meta);
        await this.savePluginData();
        return;
      }

      // server-changedはローカルに未同期の変更が無いため、そのまま上書きしてよい。
      if (divergence === 'conflict') {
        logConflictCopy({
          path,
          route: 'server-write',
          localHash,
          serverHash: meta.contentHash,
          baseHash,
        });
        await createConflictCopy(this.app.vault, path, localContent, this.settings.deviceName);
        this.notifyConflict(path);
      }
    }

    if (existing instanceof TFile) {
      await this.runSelfWrite(path, () => this.app.vault.modifyBinary(existing, content));
    } else {
      await this.ensureParentFolderExists(path);
      await this.runSelfWrite(path, () => this.app.vault.createBinary(path, content));
    }
    this.localIndex.set(path, meta);
    await this.savePluginData();
  }

  /** サーバー側の削除をローカルVaultへ反映する（WebSocket受信・フルスキャン共通）。 */
  async deleteLocalFile(path: string): Promise<void> {
    if (!isSafeVaultPath(path)) {
      console.error('[synclare] refusing to delete unsafe path', path);
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      // ファイルが既に存在しない場合はvault.delete()を呼ばない=deleteイベントも
      // 発火しないため、その場合はpendingSelfWritesに印を付けない。
      await this.runSelfWrite(path, () => this.app.vault.delete(file));
    }
    this.localIndex.delete(path);
    await this.savePluginData();
  }

  /** サーバー側のリネームをローカルVaultへ反映する（WebSocket受信時の他デバイスrename、M8）。 */
  async renameLocalFile(oldPath: string, newPath: string): Promise<void> {
    if (!isSafeVaultPath(oldPath) || !isSafeVaultPath(newPath)) {
      console.error('[synclare] refusing to rename unsafe path', oldPath, newPath);
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(oldPath);
    if (file instanceof TFile) {
      // ファイルが既に存在しない場合はvault.rename()を呼ばない=renameイベントも
      // 発火しないため、その場合はpendingSelfWritesに印を付けない。
      await this.ensureParentFolderExists(newPath);
      await this.runSelfWrite(oldPath, () => this.app.vault.rename(file, newPath));
    }
    this.localIndex.rename(oldPath, newPath);
    await this.savePluginData();
  }

  /**
   * conflict-copy作成時のトースト通知（3.10節）。conflict-copyが作成される都度その場で表示する。
   * 初回同期時など大量発生時に通知が連発しうる件は、実運用で問題になった場合に
   * 集約表示へ改善する将来課題として据え置く（3.10節・7節）。
   */
  notifyConflict(path: string): void {
    new Notice(`Synclare: "${path}" で変更が競合したため、conflicted copyを作成しました。`);
  }

  /**
   * 3.8節: hashベースの全件突き合わせ（起動時、デスクトップ・モバイル共通）。
   * onLayoutReadyとvisibilitychangeがほぼ同時に発火するケース等で多重実行しないようガードする。
   */
  async runBootstrap(): Promise<void> {
    if (this.bootstrapRunning) return;
    this.bootstrapRunning = true;
    try {
      await runBootstrap(this);
    } finally {
      this.bootstrapRunning = false;
    }
  }

  /** 5節step5・3.11節: サーバーupdated_at基準の軽量差分スキャン（デスクトップのWS再接続後）。 */
  async runFullScan(): Promise<void> {
    await runFullScan(this);
  }
}
