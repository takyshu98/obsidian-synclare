const MAX_PATH_LENGTH = 1024;
const MAX_SEGMENT_LENGTH = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を含むパスを拒否するために必要
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_SEGMENT_CHAR_PATTERN = /[\\:*?"<>|]/;

/**
 * Worker/pluginの両方から使うVault相対パスの安全性チェック（セキュリティレビュー
 * 指摘: pathが無検証のままDB保存・ブロードキャスト・ローカルVault書き込みに使われていた）。
 * 絶対パス、`..`によるディレクトリトラバーサル、空セグメント、制御文字、
 * 過度に長いパス/セグメントを拒否する。
 */
export function isSafeVaultPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) return false;
  if (path.startsWith('/') || path.startsWith('\\')) return false;
  if (CONTROL_CHAR_PATTERN.test(path)) return false;

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.length > MAX_SEGMENT_LENGTH) return false;
    if (segment === '.' || segment === '..') return false;
    if (FORBIDDEN_SEGMENT_CHAR_PATTERN.test(segment)) return false;
  }
  return true;
}
