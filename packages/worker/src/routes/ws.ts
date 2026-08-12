import { authenticateTokenValue } from '../auth.js';
import { jsonError } from '../http.js';
import type { RouteHandler } from '../router.js';

/**
 * WebSocket接続エンドポイント。グローバルWebSocket API（デスクトップ専用、3.2節）は
 * カスタムヘッダを送れないため、認証トークンはクエリパラメータで受け取る。
 * 認証後、対象VaultのDurable Objectへアップグレードリクエストを転送する。
 */
export const websocketHandler: RouteHandler = async (request, env) => {
  const url = new URL(request.url);
  const token = url.searchParams.get('token');
  if (!token) return jsonError('token query parameter required', 401);

  const device = await authenticateTokenValue(token, env);
  if (!device) return jsonError('unauthorized', 401);

  if (request.headers.get('Upgrade') !== 'websocket') {
    return jsonError('expected websocket upgrade', 426);
  }

  const id = env.VAULT_ROOM.idFromName(device.vaultId);
  const stub = env.VAULT_ROOM.get(id);

  const headers = new Headers(request.headers);
  headers.set('X-Device-Id', device.id);
  const forwardedRequest = new Request(request, { headers });

  return stub.fetch(forwardedRequest);
};
