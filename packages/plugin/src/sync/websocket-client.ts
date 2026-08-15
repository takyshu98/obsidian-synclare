import type { FileChangedMessage } from '@synclare/shared';
import type SynclarePlugin from '../main.js';

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;

/**
 * Durable Object (VaultRoom) とのWebSocket接続を維持し、他デバイスからの
 * file_changed通知をローカルVaultへ反映する（5節step3-4）。
 * 切断時はexponential backoff（1秒→30秒上限）で再接続し、再接続成功時は
 * 必ず差分フルスキャンを実行する（3.11節）。
 *
 * デスクトップはアプリ起動中ずっと接続を維持する。モバイルはバックグラウンド中の
 * 接続維持が許可されないため（3.2節）、main.tsからフォアグラウンド中のみ
 * start/stopを呼び分けて使う（visibilitychange連動）。
 */
export class WebSocketClient {
  private ws: WebSocket | null = null;
  /** connect()内、チケット発行（非同期HTTP）中でまだthis.wsをセットできていない期間の二重接続防止用。 */
  private connecting = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private hasConnectedBefore = false;

  constructor(private readonly plugin: SynclarePlugin) {}

  start(): void {
    this.stopped = false;
    if (this.reconnectTimer !== null) {
      // 再接続待ち中のstart()呼び出し（例: フォアグラウンド復帰）は待たずに即座に接続を試みる
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
    }
    if (this.ws !== null || this.connecting) return; // 既に接続済み/接続試行中なら二重接続しない
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private async connect(): Promise<void> {
    const api = this.plugin.getApiClient();
    if (!api) return;

    this.connecting = true;
    let wsUrl: string;
    try {
      wsUrl = await api.webSocketUrl();
    } catch (error) {
      this.connecting = false;
      console.error('[synclare] failed to obtain websocket ticket', error);
      if (!this.stopped) this.scheduleReconnect();
      return;
    }
    this.connecting = false;
    // チケット発行を待っている間にstop()が呼ばれていた場合、接続を確立しない。
    if (this.stopped) return;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      if (this.hasConnectedBefore) {
        // 3.11節: 再接続成功後は取りこぼした変更がないか必ずフルスキャンする
        void this.plugin.runFullScan();
      }
      this.hasConnectedBefore = true;
    });

    ws.addEventListener('message', (event) => {
      void this.handleMessage(event.data).catch((error) => {
        console.error('[synclare] failed to apply remote change', error);
      });
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return; // 既に新しい接続に置き換わっている
      this.ws = null;
      if (!this.stopped) this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  private scheduleReconnect(): void {
    const delayMs = Math.min(INITIAL_BACKOFF_MS * 2 ** this.reconnectAttempt, MAX_BACKOFF_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async handleMessage(data: unknown): Promise<void> {
    if (typeof data !== 'string') return;
    let message: FileChangedMessage;
    try {
      message = JSON.parse(data) as FileChangedMessage;
    } catch {
      return;
    }
    if (message.type !== 'file_changed') return;
    await this.applyRemoteChange(message);
  }

  private async applyRemoteChange(message: FileChangedMessage): Promise<void> {
    if (message.deletedAt) {
      await this.plugin.pathLock.run(message.path, () => this.plugin.deleteLocalFile(message.path));
      return;
    }

    // 同一fileIdが別パスに存在する場合は他デバイスでのrenameとみなし、
    // 再ダウンロードではなくローカルでのrenameとして反映する（3.9節はローカル起点のみ
    // 規定するが、受信側でも同じ考え方を適用し重複ファイル作成を避ける）。
    const existingPath = this.plugin.localIndex.findPathByFileId(message.fileId);
    if (existingPath && existingPath !== message.path) {
      await this.plugin.pathLock.run(existingPath, () =>
        this.plugin.renameLocalFile(existingPath, message.path),
      );
    }

    // pathごとに直列化することで、同一pathへの複数のWS通知・フルスキャン・
    // ブートストラップが並行に書き込んで新しい内容を古い内容で上書きする競合を防ぐ。
    await this.plugin.pathLock.run(message.path, async () => {
      const current = this.plugin.localIndex.get(message.path);
      if (current?.versionId === message.versionId) return; // 内容も反映済み

      const api = this.plugin.getApiClient();
      if (!api) return;
      const server = await api.getFile(message.path);

      // ロック取得中〜getFile()完了までの間に、このpathが既に別経路で最新化
      // されている可能性があるため、書き込み直前に再チェックする。
      const latest = this.plugin.localIndex.get(message.path);
      if (latest?.versionId === server.versionId) return;

      await this.plugin.writeServerContent(message.path, server.content, {
        fileId: server.fileId,
        versionId: server.versionId,
        contentHash: server.contentHash,
      });
    });
  }
}
