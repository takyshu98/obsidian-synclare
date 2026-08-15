import type { DeviceRecord } from '@synclare/shared';
import { findDeviceByTokenHash, touchDeviceLastSeen } from './db.js';
import type { Env } from './env.js';
import { sha256Hex } from './hash.js';

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** デバイストークンを生成する。平文はこの呼び出し元でのみ扱い、DBにはhashのみ保存する。 */
export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `sk_${base64UrlEncode(bytes)}`;
}

export async function hashToken(token: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(token));
}

/** タイミング攻撃を避けるための定数時間文字列比較。 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim();
}

/** /admin/* エンドポイント用。ADMIN_SECRETとのBearerトークン一致を確認する。 */
export function verifyAdminSecret(request: Request, env: Env): boolean {
  const provided = extractBearerToken(request);
  if (!provided) return false;
  return timingSafeEqual(provided, env.ADMIN_SECRET);
}

/**
 * デバイストークン文字列を検証し、有効な場合はDeviceRecordを返す。
 * 失効済み・存在しないトークンの場合はnull。副作用としてlast_seen_atを更新する。
 */
export async function authenticateTokenValue(
  token: string,
  env: Env,
): Promise<DeviceRecord | null> {
  const tokenHash = await hashToken(token);
  const device = await findDeviceByTokenHash(env.DB, tokenHash);
  if (!device || device.revokedAt) return null;
  await touchDeviceLastSeen(env.DB, device.id);
  return device;
}

/**
 * Authorization: Bearer ヘッダからデバイストークンを検証する（通常のHTTP API用）。
 * WebSocket接続自体はグローバルWebSocket APIがカスタムヘッダを送れないため、
 * デバイストークンを直接使わず短命チケット（POST /ws/ticket、この関数で認証）
 * 経由にしている（routes/ws.ts参照）。
 */
export async function authenticateDevice(request: Request, env: Env): Promise<DeviceRecord | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  return authenticateTokenValue(token, env);
}
