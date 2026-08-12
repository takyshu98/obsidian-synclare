import { Platform, Plugin, TFile } from 'obsidian';
import { ApiClient } from './api-client.js';
import { LocalIndex, type LocalIndexData, type LocalIndexEntry } from './local-index.js';
import { DEFAULT_SETTINGS, SynclareSettingTab, type SynclareSettings } from './settings.js';
import { UploadManager } from './sync/upload.js';

interface PluginData {
  settings: SynclareSettings;
  localIndex: LocalIndexData;
}

export default class SynclarePlugin extends Plugin {
  settings: SynclareSettings = DEFAULT_SETTINGS;
  localIndex: LocalIndex = new LocalIndex();

  /** writeServerContentによる書き込みで発火するvaultイベントを無視するための印（自己エコー防止、5節step4）。 */
  private readonly pendingSelfWrites = new Set<string>();

  private uploadManager: UploadManager | null = null;

  async onload(): Promise<void> {
    await this.loadPluginData();
    this.addSettingTab(new SynclareSettingTab(this.app, this));

    // SPEC.md 3.2節: モバイルはバックグラウンド制約が厳しく、イベント駆動の
    // ライブ同期は行わずアプリ起動時のフルスキャンに統一する（M9）。
    if (Platform.isDesktopApp) {
      this.uploadManager = new UploadManager(this);
      this.uploadManager.register();
    }
  }

  onunload(): void {
    // WebSocket切断処理は M8 で追加する
  }

  async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PluginData> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...raw?.settings };
    this.localIndex = new LocalIndex(raw?.localIndex ?? {});
  }

  async savePluginData(): Promise<void> {
    const data: PluginData = { settings: this.settings, localIndex: this.localIndex.toJSON() };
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

  /** conflict-copy作成時のトースト通知。実装は M10 で追加する。 */
  notifyConflict(_path: string): void {
    // TODO(M10): Notice APIでトースト表示する
  }
}
