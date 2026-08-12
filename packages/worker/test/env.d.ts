import type { readD1Migrations } from '@cloudflare/vitest-pool-workers';
import type { Env as WorkerEnv } from '../src/env.js';

type D1Migration = Awaited<ReturnType<typeof readD1Migrations>>[number];

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
