/**
 * D1の1クエリあたりのバインド変数上限。
 * https://developers.cloudflare.com/d1/platform/limits/
 *
 * `IN (?, ?, ...)` のようにプレースホルダを動的に組み立てるクエリでこの上限を超えると、
 * 実行時に `D1_ERROR: too many SQL variables` で失敗する。ローカルのテストでは
 * 件数が少なく気づけないため、対象件数が可変のクエリは必ずchunk()で分割すること（TAK-23）。
 */
export const D1_MAX_BOUND_PARAMS = 100;

/**
 * itemsをsize個ずつのチャンクに分割する。D1のバインド変数上限を超えないよう
 * IN句を分割実行するために使う。Workers APIに依存しない純粋関数（ユニットテスト対象）。
 */
export function chunk<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`chunk size must be a positive integer, got ${size}`);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
