import { deleteFileVersionRow, listFileVersionsDesc } from './db.js';
import type { Env } from './env.js';
import { deleteFileObject } from './r2.js';

/** SPEC.md 3.4節: ファイルごとに直近20世代を保持し、超過分は古い世代からGCする。 */
const MAX_VERSIONS = 20;

export async function garbageCollectOldVersions(env: Env, fileId: string): Promise<void> {
  const versions = await listFileVersionsDesc(env.DB, fileId);
  const stale = versions.slice(MAX_VERSIONS);
  for (const version of stale) {
    await deleteFileObject(env.FILES_BUCKET, version.r2Key);
    await deleteFileVersionRow(env.DB, version.id);
  }
}
