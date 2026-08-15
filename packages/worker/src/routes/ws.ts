import type { WsTicketResponse } from '@synclare/shared';
import { authenticateDevice } from '../auth.js';
import { consumeWsTicket, createWsTicket, getDevice, touchDeviceLastSeen } from '../db.js';
import { json, jsonError } from '../http.js';
import type { RouteHandler } from '../router.js';

const WS_TICKET_TTL_MS = 60_000;

/**
 * WS接続用の短命ワンタイムチケットを発行する（通常のHTTP APIなのでAuthorization
 * ヘッダで認証できる）。プラグイン側はこれを事前に呼び、返ってきたticketをWS接続の
 * クエリパラメータに使う（デバイストークン自体をクエリに載せない）。
 */
export const wsTicketHandler: RouteHandler = async (request, env) => {
  const device = await authenticateDevice(request, env);
  if (!device) return jsonError('unauthorized', 401);

  const ticketId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + WS_TICKET_TTL_MS).toISOString();
  await createWsTicket(env.DB, { id: ticketId, deviceId: device.id, expiresAt });

  const response: WsTicketResponse = { ticket: ticketId, expiresAt };
  return json(response);
};

/**
 * WebSocket接続エンドポイント。グローバルWebSocket API（デスクトップ専用、3.2節）は
 * カスタムヘッダを送れないため、認証情報はクエリパラメータで受け取る。デバイス
 * トークン自体ではなく、/ws/ticket で事前発行した短命・一度きりのチケットを使う
 * ことで、ログ・プロキシ等への露出時のリスクを抑える。
 * 認証後、対象VaultのDurable Objectへアップグレードリクエストを転送する。
 */
export const websocketHandler: RouteHandler = async (request, env) => {
  // アップグレードでないリクエスト（誤操作・チケット付きURLへの単純なアクセス等）で
  // 一度きりのチケットを消費してしまうと、直後の本来のWebSocketハンドシェイクが
  // 401で失敗してしまう。そのため、チケットを消費する前にアップグレード要求か確認する。
  if (request.headers.get('Upgrade') !== 'websocket') {
    return jsonError('expected websocket upgrade', 426);
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get('ticket');
  if (!ticket) return jsonError('ticket query parameter required', 401);

  const deviceId = await consumeWsTicket(env.DB, ticket);
  if (!deviceId) return jsonError('unauthorized', 401);

  const device = await getDevice(env.DB, deviceId);
  if (!device || device.revokedAt) return jsonError('unauthorized', 401);
  await touchDeviceLastSeen(env.DB, device.id);

  const id = env.VAULT_ROOM.idFromName(device.vaultId);
  const stub = env.VAULT_ROOM.get(id);

  const headers = new Headers(request.headers);
  headers.set('X-Device-Id', device.id);
  const forwardedRequest = new Request(request, { headers });

  return stub.fetch(forwardedRequest);
};
