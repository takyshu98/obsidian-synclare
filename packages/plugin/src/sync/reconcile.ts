/**
 * ローカル内容・サーバー内容・最終同期時の内容（共通祖先）の3者を突き合わせた分類結果。
 *
 * - `in-sync`: 内容が既に同一。同期・conflict-copyのいずれも不要。
 * - `local-changed`: ローカルのみが共通祖先から変化した。アップロードすればよい。
 * - `server-changed`: サーバーのみが共通祖先から変化した。ダウンロードすればよい。
 * - `conflict`: 双方が変化した、または共通祖先が不明。SPEC.md 3.3節のconflict-copyを作る。
 */
export type Divergence = 'in-sync' | 'local-changed' | 'server-changed' | 'conflict';

export interface DivergenceInput {
  /** ローカルVault上の実ファイル内容のhash。 */
  localHash: string;
  /** サーバーの現行バージョンの内容hash。 */
  serverHash: string;
  /**
   * localIndexに記録された「最後に同期が成立した時点の内容hash」＝共通祖先。
   * 未同期・ローカルインデックス喪失などで記録が無い場合はundefined。
   */
  baseHash: string | undefined;
}

/**
 * SPEC.md 3.3節・3.8節: hashが不一致でも直ちにコンフリクトとはせず、共通祖先と
 * 突き合わせて「どちら側が変化したのか」を判定する。
 *
 * hash不一致だけでコンフリクトと判定すると、アップロードが完了しないまま
 * Obsidianを終了した場合など「ローカルだけが進んでいる」状態が競合扱いされ、
 * サーバーの古い内容で上書きされてしまう（TAK-20）。
 *
 * 共通祖先が不明な場合は、どちら側の内容も捨てないよう安全側に倒して`conflict`とする
 * （初回接続・data.json喪失後の再突き合わせなど）。
 *
 * Obsidian APIに依存しない純粋関数（ユニットテスト対象）。
 */
export function classifyDivergence({
  localHash,
  serverHash,
  baseHash,
}: DivergenceInput): Divergence {
  if (localHash === serverHash) return 'in-sync';
  if (baseHash === undefined) return 'conflict';
  if (baseHash === serverHash) return 'local-changed';
  if (baseHash === localHash) return 'server-changed';
  return 'conflict';
}
