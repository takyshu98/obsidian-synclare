import { type App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type SynclarePlugin from './main.js';

export interface SynclareSettings {
  serverUrl: string;
  token: string;
  deviceName: string;
}

export const DEFAULT_SETTINGS: SynclareSettings = {
  serverUrl: '',
  token: '',
  deviceName: '',
};

export class SynclareSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: SynclarePlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Synclare').setHeading();

    new Setting(containerEl)
      .setName('サーバーURL')
      .setDesc('Cloudflare WorkerのベースURL（例: https://obsidian-synclare.example.workers.dev）')
      .addText((text) =>
        text
          .setPlaceholder('https://...')
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (value) => {
            this.plugin.settings.serverUrl = value.trim().replace(/\/$/, '');
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('デバイストークン')
      .setDesc(
        '管理APIで発行したこのデバイス専用のトークン。data.jsonに平文保存されるため、' +
          '漏洩時の影響を抑えるべくデバイス・Vault単位でスコープされたトークンを使うこと（3.12節）。',
      )
      .addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('sk_...')
          .setValue(this.plugin.settings.token)
          .onChange(async (value) => {
            this.plugin.settings.token = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('デバイス名')
      .setDesc('このデバイスを識別する表示名。conflict-copyファイル名にも使用される（3.3節）。')
      .addText((text) =>
        text
          .setPlaceholder('例: MacBook Pro')
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('接続確認')
      .setDesc(
        '入力したサーバーURL・デバイストークンで実際にWorkerへ接続できるか確認します。' +
          '入力内容は変更するたびに自動保存されているので、このボタンは疎通確認専用です。',
      )
      .addButton((button) =>
        button.setButtonText('接続を確認').onClick(async () => {
          button.setDisabled(true).setButtonText('確認中...');
          try {
            await this.testConnection();
          } finally {
            button.setDisabled(false).setButtonText('接続を確認');
          }
        }),
      );
  }

  private async testConnection(): Promise<void> {
    if (!this.plugin.settings.serverUrl || !this.plugin.settings.token) {
      new Notice('サーバーURLとデバイストークンを入力してください。');
      return;
    }
    const api = this.plugin.getApiClient();
    if (!api) return;

    try {
      await api.testConnection();
      new Notice('✅ 接続を確認できました。');
    } catch (error) {
      const message = error instanceof Error ? error.message : '接続確認に失敗しました。';
      new Notice(`❌ ${message}`);
    }
  }
}
