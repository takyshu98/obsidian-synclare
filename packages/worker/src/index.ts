import type { Env } from './env.js';
import { Router } from './router.js';
import { createDeviceHandler, createVaultHandler, revokeDeviceHandler } from './routes/admin.js';
import {
  deleteFileHandler,
  getFileHandler,
  putFileHandler,
  renameFileHandler,
} from './routes/files.js';
import {
  bootstrapBatchHandler,
  bootstrapCompleteHandler,
  bootstrapStartHandler,
  syncChangesHandler,
} from './routes/sync.js';
import { websocketHandler } from './routes/ws.js';

export { VaultRoom } from './durable-objects/VaultRoom.js';

const router = new Router()
  .get('/', () => new Response('obsidian-synclare worker', { status: 200 }))
  .post('/admin/vaults', createVaultHandler)
  .post('/admin/devices', createDeviceHandler)
  .post('/admin/devices/:id/revoke', revokeDeviceHandler)
  .put('/files/*path', putFileHandler)
  .get('/files/*path', getFileHandler)
  .delete('/files/*path', deleteFileHandler)
  .patch('/files/*path', renameFileHandler)
  .post('/sync/bootstrap/start', bootstrapStartHandler)
  .post('/sync/bootstrap/batch', bootstrapBatchHandler)
  .post('/sync/bootstrap/complete', bootstrapCompleteHandler)
  .get('/sync/changes', syncChangesHandler)
  .get('/ws', websocketHandler);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env, ctx);
  },
};
