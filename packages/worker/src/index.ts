import type { Env } from './env.js';
import { Router } from './router.js';
import { createDeviceHandler, createVaultHandler, revokeDeviceHandler } from './routes/admin.js';
import {
  deleteFileHandler,
  getFileHandler,
  putFileHandler,
  renameFileHandler,
} from './routes/files.js';

export { VaultRoom } from './durable-objects/VaultRoom.js';

const router = new Router()
  .post('/admin/vaults', createVaultHandler)
  .post('/admin/devices', createDeviceHandler)
  .post('/admin/devices/:id/revoke', revokeDeviceHandler)
  .put('/files/*path', putFileHandler)
  .get('/files/*path', getFileHandler)
  .delete('/files/*path', deleteFileHandler)
  .patch('/files/*path', renameFileHandler);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },
};
