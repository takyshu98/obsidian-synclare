import {
  type BootstrapBatchRequest,
  type BootstrapBatchResponse,
  type BootstrapCompleteRequest,
  type BootstrapCompleteResponse,
  type BootstrapStartResponse,
  type DeleteFileResponse,
  HEADER_CONTENT_HASH,
  HEADER_EXPECTED_VERSION_ID,
  HEADER_FILE_ID,
  HEADER_VERSION_ID,
  type PutFileResponse,
  type RenameFileResponse,
  type SyncChangesResponse,
  type VersionConflictResponse,
} from '@synclare/shared';
import { requestUrl } from 'obsidian';

export class VersionConflictError extends Error {
  constructor(public readonly conflict: VersionConflictResponse) {
    super(`version conflict: server has ${conflict.currentVersionId}`);
    this.name = 'VersionConflictError';
  }
}

export interface DownloadedFile {
  content: ArrayBuffer;
  fileId: string;
  versionId: string;
  contentHash: string;
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

/** Worker APIの薄いラッパー。requestUrlはデスクトップ/モバイル共通で使えるObsidian APIで、CORS制約を受けない（6章）。 */
export class ApiClient {
  constructor(
    private readonly serverUrl: string,
    private readonly token: string,
  ) {}

  private url(path: string): string {
    return `${this.serverUrl}${path}`;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  async putFile(
    path: string,
    content: ArrayBuffer,
    expectedVersionId: string | null,
  ): Promise<PutFileResponse> {
    const headers = this.authHeaders(
      expectedVersionId ? { [HEADER_EXPECTED_VERSION_ID]: expectedVersionId } : undefined,
    );
    const response = await requestUrl({
      url: this.url(`/files/${encodePath(path)}`),
      method: 'PUT',
      headers,
      body: content,
      throw: false,
    });
    if (response.status === 409) {
      throw new VersionConflictError(response.json as VersionConflictResponse);
    }
    if (response.status >= 400) {
      throw new Error(`PUT /files/${path} failed: ${response.status}`);
    }
    return response.json as PutFileResponse;
  }

  async getFile(path: string): Promise<DownloadedFile> {
    const response = await requestUrl({
      url: this.url(`/files/${encodePath(path)}`),
      method: 'GET',
      headers: this.authHeaders(),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`GET /files/${path} failed: ${response.status}`);
    }
    return {
      content: response.arrayBuffer,
      fileId: getHeader(response.headers, HEADER_FILE_ID) ?? '',
      versionId: getHeader(response.headers, HEADER_VERSION_ID) ?? '',
      contentHash: getHeader(response.headers, HEADER_CONTENT_HASH) ?? '',
    };
  }

  async deleteFile(path: string, expectedVersionId: string | null): Promise<DeleteFileResponse> {
    const headers = this.authHeaders(
      expectedVersionId ? { [HEADER_EXPECTED_VERSION_ID]: expectedVersionId } : undefined,
    );
    const response = await requestUrl({
      url: this.url(`/files/${encodePath(path)}`),
      method: 'DELETE',
      headers,
      throw: false,
    });
    if (response.status === 409) {
      throw new VersionConflictError(response.json as VersionConflictResponse);
    }
    if (response.status >= 400) {
      throw new Error(`DELETE /files/${path} failed: ${response.status}`);
    }
    return response.json as DeleteFileResponse;
  }

  async renameFile(path: string, newPath: string): Promise<RenameFileResponse> {
    const response = await requestUrl({
      url: this.url(`/files/${encodePath(path)}`),
      method: 'PATCH',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ newPath }),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`PATCH /files/${path} failed: ${response.status}`);
    }
    return response.json as RenameFileResponse;
  }

  async bootstrapStart(): Promise<BootstrapStartResponse> {
    const response = await requestUrl({
      url: this.url('/sync/bootstrap/start'),
      method: 'POST',
      headers: this.authHeaders(),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`POST /sync/bootstrap/start failed: ${response.status}`);
    }
    return response.json as BootstrapStartResponse;
  }

  async bootstrapBatch(request: BootstrapBatchRequest): Promise<BootstrapBatchResponse> {
    const response = await requestUrl({
      url: this.url('/sync/bootstrap/batch'),
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(request),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`POST /sync/bootstrap/batch failed: ${response.status}`);
    }
    return response.json as BootstrapBatchResponse;
  }

  async bootstrapComplete(request: BootstrapCompleteRequest): Promise<BootstrapCompleteResponse> {
    const response = await requestUrl({
      url: this.url('/sync/bootstrap/complete'),
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(request),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`POST /sync/bootstrap/complete failed: ${response.status}`);
    }
    return response.json as BootstrapCompleteResponse;
  }

  async syncChanges(since: string): Promise<SyncChangesResponse> {
    const response = await requestUrl({
      url: this.url(`/sync/changes?since=${encodeURIComponent(since)}`),
      method: 'GET',
      headers: this.authHeaders(),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`GET /sync/changes failed: ${response.status}`);
    }
    return response.json as SyncChangesResponse;
  }

  /** WebSocket接続URL。globalのWebSocketはカスタムヘッダを送れないためトークンはクエリに含める。 */
  webSocketUrl(): string {
    const wsBase = this.serverUrl.replace(/^http/, 'ws');
    return `${wsBase}/ws?token=${encodeURIComponent(this.token)}`;
  }

  /**
   * 設定タブの「接続を確認」ボタン用。サーバーURL・トークンが実際に機能するかを
   * 軽量なエンドポイント（/sync/changes）への疎通で確認する。失敗時は原因を
   * 区別できるメッセージを持つErrorを投げる。
   */
  async testConnection(): Promise<void> {
    let response: Awaited<ReturnType<typeof requestUrl>>;
    try {
      response = await requestUrl({
        url: this.url('/sync/changes?since=1970-01-01T00:00:00.000Z'),
        method: 'GET',
        headers: this.authHeaders(),
        throw: false,
      });
    } catch {
      throw new Error('サーバーに接続できませんでした。サーバーURLを確認してください。');
    }
    if (response.status === 401) {
      throw new Error(
        '認証に失敗しました。デバイストークンが正しいか、失効していないか確認してください。',
      );
    }
    if (response.status >= 400) {
      throw new Error(`予期しないエラーが発生しました（HTTP ${response.status}）`);
    }
  }
}
