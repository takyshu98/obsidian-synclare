import type { VaultRoom } from './durable-objects/VaultRoom.js';

export interface Env {
  DB: D1Database;
  FILES_BUCKET: R2Bucket;
  VAULT_ROOM: DurableObjectNamespace<VaultRoom>;
  /** /admin/* エンドポイント保護用。`wrangler secret put ADMIN_SECRET` で設定する。 */
  ADMIN_SECRET: string;
}
