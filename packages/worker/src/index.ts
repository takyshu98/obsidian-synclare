import type { Env } from './env.js';

export { VaultRoom } from './durable-objects/VaultRoom.js';

export default {
  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response('obsidian-synclare worker', { status: 200 });
  },
};
