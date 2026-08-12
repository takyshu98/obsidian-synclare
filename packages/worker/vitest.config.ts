import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrationsPath = path.join(__dirname, 'migrations');
      const migrations = await readD1Migrations(migrationsPath);

      return {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            // テスト用のマイグレーション適用にのみ使う、テスト専用バインディング
            TEST_MIGRATIONS: migrations,
            // 本番はwrangler secret putで設定するが、テストでは固定値を注入する
            ADMIN_SECRET: 'test-admin-secret',
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ['./test/apply-migrations.ts'],
  },
});
