/**
 * pathの親フォルダのパスを返す。ルート直下のファイル（スラッシュを含まないpath）の
 * 場合はnull（作成すべき親フォルダがない）。Obsidian APIに依存しない純粋関数
 * （ユニットテスト対象）。
 */
export function parentFolderPath(path: string): string | null {
  const lastSlash = path.lastIndexOf('/');
  return lastSlash === -1 ? null : path.slice(0, lastSlash);
}
