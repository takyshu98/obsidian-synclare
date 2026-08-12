import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env.js';

/**
 * Vaultごとに1インスタンス。接続中デバイスとのWebSocketを保持し、
 * ファイル変更を即座にブロードキャストする（SPEC.md 2章・3.11節）。
 * 実装は M5 で追加する。
 */
export class VaultRoom extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    return new Response('not implemented', { status: 501 });
  }
}
