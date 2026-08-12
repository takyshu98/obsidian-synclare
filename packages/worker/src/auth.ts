import type { DeviceRecord } from '@synclare/shared';
import { findDeviceByTokenHash, touchDeviceLastSeen } from './db.js';
import type { Env } from './env.js';

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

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
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return toHex(digest);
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
 * デバイス用Bearerトークンを検証し、有効な場合はDeviceRecordを返す。
 * 失効済み・存在しないトークンの場合はnull。副作用としてlast_seen_atを更新する。
 */
export async function authenticateDevice(request: Request, env: Env): Promise<DeviceRecord | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const device = await findDeviceByTokenHash(env.DB, tokenHash);
  if (!device || device.revokedAt) return null;
  await touchDeviceLastSeen(env.DB, device.id);
  return device;
}
