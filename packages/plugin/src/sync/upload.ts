import type { VersionConflictResponse } from '@synclare/shared';
import { type TAbstractFile, TFile } from 'obsidian';
import { type ApiClient, VersionConflictError } from '../api-client.js';
import { sha256Hex } from '../hash.js';
import type SynclarePlugin from '../main.js';
import { createConflictCopy, logConflictCopy } from './conflict.js';
import { classifyDivergence } from './reconcile.js';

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
    // 失敗したアップロードは再試行されない。ローカルだけが進んだ状態が残るが、
    // 次回起動時のbootstrapが共通祖先との突き合わせでアップロードとして拾い直す
    // （reconcile.ts）。恒久的なリトライ機構は別Issueで扱う。
    void this.upload(file).catch((error) => {
      console.error('[synclare] upload failed (will retry on next startup sync)', file.path, error);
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
          await this.resolveConflict(api, file, content, error.conflict, existing?.contentHash);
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

  /**
   * PUTが409（サーバー側のバージョンが進んでいる）で弾かれた場合の解決。
   * バージョンがずれている＝コンフリクトとは限らないため、ローカル内容・サーバー内容・
   * 最終同期時の内容（共通祖先）の3者で分類してから処理を振り分ける（reconcile.ts）。
   * 双方が変化している場合だけconflict-copyを作る（TAK-20）。
   */
  private async resolveConflict(
    api: ApiClient,
    file: TFile,
    localContent: ArrayBuffer,
    conflict: VersionConflictResponse,
    baseHash: string | undefined,
    options: { allowRetry?: boolean } = { allowRetry: true },
  ): Promise<void> {
    const localHash = await sha256Hex(localContent);
    const divergence = classifyDivergence({
      localHash,
      serverHash: conflict.currentContentHash,
      baseHash,
    });

    if (divergence === 'in-sync') {
      // 内容はサーバーと同一で、versionIdだけがずれている。ローカルインデックスを
      // サーバーの現行バージョンに追随させるだけでよい。
      const server = await api.getFile(file.path);
      this.plugin.localIndex.set(file.path, {
        fileId: server.fileId,
        versionId: server.versionId,
        contentHash: server.contentHash,
      });
      await this.plugin.savePluginData();
      return;
    }

    if (divergence === 'server-changed') {
      // ローカルは最終同期時から変化しておらず（内容を変えないmodifyイベント等で
      // アップロードが走ったケース）、サーバー側だけが進んでいる。単なるダウンロード。
      const server = await api.getFile(file.path);
      await this.plugin.writeServerContent(file.path, server.content, {
        fileId: server.fileId,
        versionId: server.versionId,
        contentHash: server.contentHash,
      });
      return;
    }

    if (divergence === 'local-changed') {
      if (options.allowRetry) {
        // 内容としてはローカルだけが進んでいるが、サーバーのversionIdが（同一内容の
        // 再PUT等で）進んでいる。expectedVersionIdを現行に差し替えて一度だけ再試行する。
        try {
          const result = await api.putFile(file.path, localContent, conflict.currentVersionId);
          this.plugin.localIndex.set(file.path, {
            fileId: result.fileId,
            versionId: result.versionId,
            contentHash: result.contentHash,
          });
          await this.plugin.savePluginData();
          return;
        } catch (error) {
          if (!(error instanceof VersionConflictError)) throw error;
          // 再試行中にもサーバーが動いた場合は、新しい状態で再分類する（無限リトライは避ける）。
          await this.resolveConflict(api, file, localContent, error.conflict, baseHash, {
            allowRetry: false,
          });
          return;
        }
      }

      // 再試行しても勝てなかったが、サーバーの内容は依然として共通祖先のままで
      // 新しい情報を持たない。ローカルの編集を巻き戻してまでconflict-copyを作る
      // 理由がないため、ここでは諦めて次回起動時の突き合わせ（bootstrap）に委ねる。
      console.warn(
        '[synclare] upload lost the version race repeatedly; deferring to next startup sync',
        file.path,
      );
      return;
    }

    logConflictCopy({
      path: file.path,
      route: 'upload-409',
      localHash,
      serverHash: conflict.currentContentHash,
      baseHash,
    });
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
