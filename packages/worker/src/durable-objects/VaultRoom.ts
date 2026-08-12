import { DurableObject } from 'cloudflare:workers';
import type { FileChangedMessage } from '@synclare/shared';
import type { Env } from '../env.js';

/**
 * Vaultごとに1インスタンス。接続中デバイスとのWebSocketを保持し、
 * ファイル変更を即座にブロードキャストする（SPEC.md 2章・3.11節）。
 * WebSocket Hibernation APIによる接続保持・再接続対応の本実装は M5 で追加する。
 */
export class VaultRoom extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    return new Response('not implemented', { status: 501 });
  }

  /**
   * ファイル変更を接続中デバイス（発生源を除く）へブロードキャストする。
   * M3時点ではWebSocket接続管理が未実装のためno-op。M5でWebSocket送信を実装する。
   */
  async broadcastFileChanged(_message: FileChangedMessage): Promise<void> {
    // TODO(M5): WebSocket Hibernation APIで接続中デバイスへ通知する
  }
}
