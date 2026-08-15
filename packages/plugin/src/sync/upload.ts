import { type TAbstractFile, TFile } from 'obsidian';
import { type ApiClient, VersionConflictError } from '../api-client.js';
import type SynclarePlugin from '../main.js';
import { createConflictCopy } from './conflict.js';

/**
 * app.vaultのcreate/modify/delete/renameイベントを購読し、ローカル変更を
 * Worker APIへアップロードする（SPEC.md 5節step1-2、3.9節）。デスクトップ・
 * モバイル問わずアプリがフォアグラウンドでJSが実行されている間は動作する
 * （サスペンド中はそもそもイベントが発火しないため、常時登録して問題ない）。
 */
export class UploadManager {
  constructor(private readonly plugin: SynclarePlugin) {}

  register(): void {
    const { vault } = this.plugin.app;
    this.plugin.registerEvent(vault.on('create', (file) => this.onCreateOrModify(file)));
    this.plugin.registerEvent(vault.on('modify', (file) => this.onCreateOrModify(file)));
    this.plugin.registerEvent(vault.on('delete', (file) => this.onDelete(file)));
    this.plugin.registerEvent(vault.on('rename', (file, oldPath) => this.onRename(file, oldPath)));
  }

  private onCreateOrModify(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    if (this.plugin.isSelfWrite(file.path)) return;
    void this.upload(file).catch((error) => {
      console.error('[synclare] upload failed', file.path, error);
    });
  }

  private onDelete(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    if (this.plugin.isSelfWrite(file.path)) return;
    void this.delete(file.path).catch((error) => {
      console.error('[synclare] delete failed', file.path, error);
    });
  }

  private onRename(file: TAbstractFile, oldPath: string): void {
    if (!(file instanceof TFile)) return;
    if (this.plugin.isSelfWrite(oldPath)) return;
    void this.rename(file, oldPath).catch((error) => {
      console.error('[synclare] rename failed', oldPath, error);
    });
  }

  async upload(file: TFile): Promise<void> {
    const api = this.plugin.getApiClient();
    if (!api) return;

    await this.plugin.pathLock.run(file.path, async () => {
      const content = await this.plugin.app.vault.readBinary(file);
      const existing = this.plugin.localIndex.get(file.path);

      try {
        const result = await api.putFile(file.path, content, existing?.versionId ?? null);
        this.plugin.localIndex.set(file.path, {
          fileId: result.fileId,
          versionId: result.versionId,
          contentHash: result.contentHash,
        });
        await this.plugin.savePluginData();
      } catch (error) {
        if (error instanceof VersionConflictError) {
          await this.resolveConflict(api, file, content);
          return;
        }
        throw error;
      }
    });
  }

  async delete(path: string): Promise<void> {
    const api = this.plugin.getApiClient();
    if (!api) return;
    await this.plugin.pathLock.run(path, async () => {
      const existing = this.plugin.localIndex.get(path);
      if (!existing) return; // サーバー未同期のファイルは何もしない

      try {
        await api.deleteFile(path, existing.versionId);
        this.plugin.localIndex.delete(path);
        await this.plugin.savePluginData();
      } catch (error) {
        if (error instanceof VersionConflictError) {
          // サーバー側で先に変更が入っていた場合、削除は行わず次回フルスキャンでの
          // 整合に委ねる（3.3節はファイル削除とのコンフリクトのルールを定めていないため簡易対応）。
          return;
        }
        throw error;
      }
    });
  }

  async rename(file: TFile, oldPath: string): Promise<void> {
    const api = this.plugin.getApiClient();
    if (!api) return;
    await this.plugin.pathLock.run(oldPath, async () => {
      const existing = this.plugin.localIndex.get(oldPath);
      if (!existing) {
        // サーバーに未登録のファイル -> 通常のアップロードとして扱う
        await this.upload(file);
        return;
      }

      try {
        await api.renameFile(oldPath, file.path, existing.versionId);
      } catch (error) {
        if (error instanceof VersionConflictError) {
          // サーバー側で先に変更が入っていた場合、リネームは行わず次回フルスキャンでの
          // 整合に委ねる（deleteと同様の簡易対応）。
          return;
        }
        throw error;
      }

      await this.plugin.pathLock.run(file.path, async () => {
        this.plugin.localIndex.rename(oldPath, file.path);
        await this.plugin.savePluginData();
      });
    });
  }

  private async resolveConflict(
    api: ApiClient,
    file: TFile,
    localContent: ArrayBuffer,
  ): Promise<void> {
    await createConflictCopy(
      this.plugin.app.vault,
      file.path,
      localContent,
      this.plugin.settings.deviceName,
    );

    const server = await api.getFile(file.path);
    // ローカルの変更は直前にconflict-copyへ退避済みのため、ここでの二重チェックは不要。
    await this.plugin.writeServerContent(
      file.path,
      server.content,
      { fileId: server.fileId, versionId: server.versionId, contentHash: server.contentHash },
      { allowOverwriteDirty: true },
    );

    this.plugin.notifyConflict(file.path);
  }
}
