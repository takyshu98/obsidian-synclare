import type { TFile, Vault } from 'obsidian';

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** ファイル名として使えない文字（スラッシュ含む）を除去し、pathが意図せず変化するのを防ぐ。 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を含むデバイス名を弾くために必要
const UNSAFE_FILENAME_CHAR_PATTERN = /[\\/:*?"<>|\x00-\x1f]/g;

function sanitizeFilenameComponent(value: string): string {
  return value.replace(UNSAFE_FILENAME_CHAR_PATTERN, '_');
}

function splitExtension(path: string): { base: string; ext: string } {
  const lastDot = path.lastIndexOf('.');
  const lastSlash = path.lastIndexOf('/');
  const hasExt = lastDot > lastSlash;
  return hasExt
    ? { base: path.slice(0, lastDot), ext: path.slice(lastDot) }
    : { base: path, ext: '' };
}

/**
 * SPEC.md 3.3節: `ファイル名 (conflicted copy, デバイス名, 日時).md` 形式のパスを生成する。
 * Obsidian APIに依存しない純粋関数（ユニットテスト対象）。
 * suffixを指定すると、同一path・同一秒内で複数回衝突した場合の一意化に使う（createConflictCopy参照）。
 */
export function buildConflictCopyPath(
  originalPath: string,
  deviceName: string,
  date: Date,
  suffix?: number,
): string {
  const { base, ext } = splitExtension(originalPath);
  const safeDeviceName = sanitizeFilenameComponent(deviceName.trim() || 'unknown-device');
  const suffixPart = suffix ? ` ${suffix}` : '';
  return `${base} (conflicted copy, ${safeDeviceName}, ${formatTimestamp(date)}${suffixPart})${ext}`;
}

/** conflict-copyを作った経路。ログから発生元を切り分けるために使う。 */
export type ConflictRoute = 'bootstrap' | 'server-write' | 'upload-409';

/**
 * conflict-copyを作る直前に判断根拠を残す。「本体とほぼ同じ内容のconflict-copyが
 * できる」といった誤検知を実機で切り分けるには、3者のhashが揃っている必要がある
 * （TAK-20）。
 */
export function logConflictCopy(params: {
  path: string;
  route: ConflictRoute;
  localHash: string;
  serverHash: string;
  baseHash: string | undefined;
}): void {
  console.warn('[synclare] creating conflict copy', params);
}

/**
 * ローカルの変更内容をconflict-copyファイルとしてVaultに書き出す。
 * 同一path・同一秒内で複数回コンフリクトが起きると生成pathが衝突しうるため、
 * 既存ファイルが無くなるまで一意化サフィックスを増やしながら空きpathを探す。
 */
export async function createConflictCopy(
  vault: Vault,
  originalPath: string,
  content: ArrayBuffer,
  deviceName: string,
): Promise<TFile> {
  const date = new Date();
  let path = buildConflictCopyPath(originalPath, deviceName, date);
  let suffix = 2;
  while (vault.getAbstractFileByPath(path)) {
    path = buildConflictCopyPath(originalPath, deviceName, date, suffix);
    suffix += 1;
  }
  return vault.createBinary(path, content);
}
