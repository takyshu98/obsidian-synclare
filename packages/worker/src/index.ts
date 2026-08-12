import type { Env } from './env.js';
import { Router } from './router.js';
import { createDeviceHandler, createVaultHandler, revokeDeviceHandler } from './routes/admin.js';

export { VaultRoom } from './durable-objects/VaultRoom.js';

const router = new Router()
  .post('/admin/vaults', createVaultHandler)
  .post('/admin/devices', createDeviceHandler)
  .post('/admin/devices/:id/revoke', revokeDeviceHandler);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },
};
