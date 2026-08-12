import type { FileChangedMessage } from '@synclare/shared';
import type { Env } from './env.js';

export async function broadcastFileChanged(
  env: Env,
  vaultId: string,
  message: FileChangedMessage,
): Promise<void> {
  const id = env.VAULT_ROOM.idFromName(vaultId);
  const stub = env.VAULT_ROOM.get(id);
  await stub.broadcastFileChanged(message);
}
