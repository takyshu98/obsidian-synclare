import type { TFile, Vault } from 'obsidian';

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * SPEC.md 3.3節: `ファイル名 (conflicted copy, デバイス名, 日時).md` 形式のパスを生成する。
 * Obsidian APIに依存しない純粋関数（ユニットテスト対象）。
 */
export function buildConflictCopyPath(
  originalPath: string,
  deviceName: string,
  date: Date,
): string {
  const lastDot = originalPath.lastIndexOf('.');
  const lastSlash = originalPath.lastIndexOf('/');
  const hasExt = lastDot > lastSlash;
  const base = hasExt ? originalPath.slice(0, lastDot) : originalPath;
  const ext = hasExt ? originalPath.slice(lastDot) : '';
  const safeDeviceName = deviceName.trim() || 'unknown-device';
  return `${base} (conflicted copy, ${safeDeviceName}, ${formatTimestamp(date)})${ext}`;
}

/** ローカルの変更内容をconflict-copyファイルとしてVaultに書き出す。 */
export async function createConflictCopy(
  vault: Vault,
  originalPath: string,
  content: ArrayBuffer,
  deviceName: string,
): Promise<TFile> {
  const path = buildConflictCopyPath(originalPath, deviceName, new Date());
  return vault.createBinary(path, content);
}
