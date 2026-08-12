import { DurableObject } from 'cloudflare:workers';
import type { FileChangedMessage } from '@synclare/shared';
import type { Env } from '../env.js';

interface SocketAttachment {
  deviceId: string;
}

/**
 * Vaultごとに1インスタンス。接続中デバイスとのWebSocketを保持し、
 * ファイル変更を即座にブロードキャストする（SPEC.md 2章・3.11節）。
 * アイドル時のコストを抑えるためWebSocket Hibernation APIを使用する。
 */
export class VaultRoom extends DurableObject<Env> {
  /**
   * routes/ws.tsから転送されるWebSocketアップグレードリクエストを受け付ける。
   * デバイス認証はWorker側（routes/ws.ts）で完了済みで、結果は X-Device-Id ヘッダで渡される。
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket upgrade', { status: 426 });
    }
    const deviceId = request.headers.get('X-Device-Id');
    if (!deviceId) {
      return new Response('missing device id', { status: 400 });
    }

    const { 0: client, 1: server } = new WebSocketPair();

    // Hibernation API: 接続をタグ付きで受理し、アイドル時にDOをスリープさせても
    // 接続状態を維持する。deviceIdはブロードキャスト時の発生源除外に使う。
    this.ctx.acceptWebSocket(server, [deviceId]);
    const attachment: SocketAttachment = { deviceId };
    server.serializeAttachment(attachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // サーバー→クライアントの一方向pushのみを想定しており、クライアントからの
    // メッセージ受信は現時点では扱わない。
  }

  async webSocketClose(
    _ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    // compatibility_date >= 2026-04-07 では web_socket_auto_reply_to_close によりランタイムが
    // close handshakeを自動完了するため、ここでws.close()を呼ぶ必要はない。
    // なお、クライアントが理由なくcloseした場合codeが1005（予約コード）になり得るため、
    // 明示的にws.close(code, reason)を呼び直すとInvalidAccessErrorになる点に注意。
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    ws.close(1011, 'websocket error');
  }

  /**
   * ファイル変更を接続中デバイス（発生源を除く）へブロードキャストする（5節step3）。
   * クライアント側（3.11節）はexponential backoffで再接続後、必ずフルスキャン（/sync/changes）を
   * 実行するため、送信失敗（切断済みソケット等）はここでは無視してよい。
   */
  async broadcastFileChanged(message: FileChangedMessage): Promise<void> {
    const payload = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.deviceId === message.deviceId) continue;
      try {
        ws.send(payload);
      } catch {
        // 切断済みソケットへの送信失敗は無視する（webSocketCloseで別途処理される）。
      }
    }
  }
}
