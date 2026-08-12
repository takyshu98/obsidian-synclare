import { Plugin } from 'obsidian';
import { ApiClient } from './api-client.js';
import { DEFAULT_SETTINGS, SynclareSettingTab, type SynclareSettings } from './settings.js';

export default class SynclarePlugin extends Plugin {
  settings: SynclareSettings = DEFAULT_SETTINGS;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new SynclareSettingTab(this.app, this));
    // 変更検知・同期ロジックの登録は M7 以降で追加する
  }

  onunload(): void {
    // WebSocket切断処理は M8 で追加する
  }

  async loadSettings(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** サーバーURL・トークンが未設定の場合はnull（設定タブでの入力を促す）。 */
  getApiClient(): ApiClient | null {
    if (!this.settings.serverUrl || !this.settings.token) return null;
    return new ApiClient(this.settings.serverUrl, this.settings.token);
  }
}
