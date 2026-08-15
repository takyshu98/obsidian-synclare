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
import { websocketHandler, wsTicketHandler } from './routes/ws.js';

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
  .post('/ws/ticket', wsTicketHandler)
  .get('/ws', websocketHandler);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await router.handle(request, env, ctx);
    } catch (error) {
      // 各ハンドラ内の想定外エラー（DB/ストレージ障害等）が構造化されていない
      // ランタイムエラーとしてクライアントに漏れないよう、ここで一括して捕捉する。
      console.error('[synclare] unhandled error', error);
      return new Response(JSON.stringify({ error: 'internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
  },
};
