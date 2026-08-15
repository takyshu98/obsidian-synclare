import { z } from 'zod';
import { isSafeVaultPath } from './path.js';

export const createVaultSchema = z.object({
  name: z.string().min(1).max(200),
});

export const createDeviceSchema = z.object({
  vaultId: z.string().min(1),
  name: z.string().min(1).max(200),
});

export const renameFileSchema = z.object({
  newPath: z.string().min(1).max(1024).refine(isSafeVaultPath, 'invalid path'),
});

export const bootstrapEntrySchema = z.object({
  path: z.string().min(1).max(1024).refine(isSafeVaultPath, 'invalid path'),
  contentHash: z.string().min(1),
  size: z.number().int().nonnegative(),
});

/** SPEC.md 3.8節: バッチは100件ずつを想定 */
export const bootstrapBatchSchema = z.object({
  sessionId: z.string().min(1),
  entries: z.array(bootstrapEntrySchema).min(1).max(100),
});

export const bootstrapCompleteSchema = z.object({
  sessionId: z.string().min(1),
});
