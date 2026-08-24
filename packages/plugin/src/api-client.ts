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
  type WsTicketResponse,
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

/**
 * 409レスポンスをバージョン競合とそれ以外のエラーに切り分ける。Workerは楽観的並行性
 * 制御に負けた場合以外にも409を返す（PUT: expectedVersionId付きでサーバーに行が無い、
 * PATCH: 宛先pathが既に存在する）。それらは`{error: string}`でありcurrentContentHashを
 * 持たないため、VersionConflictErrorとして扱うと未定義のhashで突き合わせを行ってしまう。
 */
function throwFor409(body: unknown, label: string): never {
  const parsed = body as Partial<VersionConflictResponse> | null;
  if (parsed?.error === 'version_conflict') {
    throw new VersionConflictError(parsed as VersionConflictResponse);
  }
  throw new Error(`${label} failed with 409: ${parsed?.error ?? 'unknown reason'}`);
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

  /**
   * サーバーURLをパースし、末尾スラッシュの有無やhttp/httpsであることを検証する。
   * 設定タブ側の正規化（trim + 末尾スラッシュ1つ除去）だけでは`httpx://...`のような
   * 不正な値や複数の末尾スラッシュを弾けないため、実際に使う箇所でnew URL()により
   * 厳密に検証する。
   */
  private normalizedBaseUrl(): URL {
    let parsed: URL;
    try {
      parsed = new URL(this.serverUrl);
    } catch {
      throw new Error(`invalid server URL: ${this.serverUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`server URL must use http or https: ${this.serverUrl}`);
    }
    return parsed;
  }

  private url(path: string): string {
    const base = this.normalizedBaseUrl();
    const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
    return `${base.origin}${basePath}${path}`;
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
      throwFor409(response.json, `PUT /files/${path}`);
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
    const fileId = getHeader(response.headers, HEADER_FILE_ID);
    const versionId = getHeader(response.headers, HEADER_VERSION_ID);
    const contentHash = getHeader(response.headers, HEADER_CONTENT_HASH);
    // 必須メタデータヘッダが欠落したレスポンスを空文字列で黙って受け入れると、
    // localIndexが空のfileId/versionIdで汚染され、以降の同期判定が壊れる。
    if (!fileId || !versionId || !contentHash) {
      throw new Error(`GET /files/${path} succeeded but response metadata headers are missing`);
    }
    return { content: response.arrayBuffer, fileId, versionId, contentHash };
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
      throwFor409(response.json, `DELETE /files/${path}`);
    }
    if (response.status >= 400) {
      throw new Error(`DELETE /files/${path} failed: ${response.status}`);
    }
    return response.json as DeleteFileResponse;
  }

  async renameFile(
    path: string,
    newPath: string,
    expectedVersionId: string | null,
  ): Promise<RenameFileResponse> {
    const headers = this.authHeaders({
      'Content-Type': 'application/json',
      ...(expectedVersionId ? { [HEADER_EXPECTED_VERSION_ID]: expectedVersionId } : undefined),
    });
    const response = await requestUrl({
      url: this.url(`/files/${encodePath(path)}`),
      method: 'PATCH',
      headers,
      body: JSON.stringify({ newPath }),
      throw: false,
    });
    if (response.status === 409) {
      throwFor409(response.json, `PATCH /files/${path}`);
    }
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

  /**
   * WS接続用の短命ワンタイムチケットを発行する（Authorization: Bearerで認証できる
   * 通常のHTTPリクエスト）。
   */
  async issueWebSocketTicket(): Promise<WsTicketResponse> {
    const response = await requestUrl({
      url: this.url('/ws/ticket'),
      method: 'POST',
      headers: this.authHeaders(),
      throw: false,
    });
    if (response.status >= 400) {
      throw new Error(`POST /ws/ticket failed: ${response.status}`);
    }
    return response.json as WsTicketResponse;
  }

  /**
   * WebSocket接続URL。globalのWebSocketはカスタムヘッダを送れないため認証情報は
   * クエリに含める必要があるが、デバイストークン自体はログ・プロキシ等に残るリスクが
   * あるため載せない。代わりに事前にHTTPで発行した短命・一度きりのチケットを使う。
   */
  async webSocketUrl(): Promise<string> {
    const { ticket } = await this.issueWebSocketTicket();
    const base = this.normalizedBaseUrl();
    const wsProtocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
    return `${wsProtocol}//${base.host}${basePath}/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  /**
   * 設定タブの「接続を確認」ボタン用。サーバーURL・トークンが実際に機能するかを
   * 軽量なエンドポイント（/sync/changes）への疎通で確認する。失敗時は原因を
   * 区別できるメッセージを持つErrorを投げる。
   */
  async testConnection(): Promise<void> {
    let response: Awaited<ReturnType<typeof requestUrl>>;
    try {
      // sinceに現在時刻を渡し、返る差分を0件にする。疎通・認証・D1アクセスの確認には
      // それで十分で、エポックを渡すとVault全件のメタデータを取得することになり、
      // ファイル数に比例して重くなる（TAK-23でD1のバインド変数上限を踏んだ経路）。
      const since = new Date().toISOString();
      response = await requestUrl({
        url: this.url(`/sync/changes?since=${encodeURIComponent(since)}`),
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
