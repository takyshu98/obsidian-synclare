import { Notice, Platform, Plugin, TFile } from 'obsidian';
import { ApiClient } from './api-client.js';
import { LocalIndex, type LocalIndexData, type LocalIndexEntry } from './local-index.js';
import { DEFAULT_SETTINGS, SynclareSettingTab, type SynclareSettings } from './settings.js';
import { runBootstrap } from './sync/bootstrap.js';
import { runFullScan } from './sync/full-scan.js';
import { UploadManager } from './sync/upload.js';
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
   * サーバー側の内容をローカルVaultへ反映する（WebSocket受信・フルスキャン・
   * コンフリクト解決からの復元など、サーバー起点の書き込みで共通して使う）。
   */
  async writeServerContent(
    path: string,
    content: ArrayBuffer,
    meta: LocalIndexEntry,
  ): Promise<void> {
    this.pendingSelfWrites.add(path);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, content);
    } else {
      await this.app.vault.createBinary(path, content);
    }
    this.localIndex.set(path, meta);
    await this.savePluginData();
  }

  /** サーバー側の削除をローカルVaultへ反映する（WebSocket受信・フルスキャン共通）。 */
  async deleteLocalFile(path: string): Promise<void> {
    this.pendingSelfWrites.add(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.vault.delete(file);
    }
    this.localIndex.delete(path);
    await this.savePluginData();
  }

  /** サーバー側のリネームをローカルVaultへ反映する（WebSocket受信時の他デバイスrename、M8）。 */
  async renameLocalFile(oldPath: string, newPath: string): Promise<void> {
    this.pendingSelfWrites.add(oldPath);
    const file = this.app.vault.getAbstractFileByPath(oldPath);
    if (file instanceof TFile) {
      await this.app.vault.rename(file, newPath);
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
