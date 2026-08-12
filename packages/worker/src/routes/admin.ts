import {
  type CreateDeviceResponse,
  type CreateVaultResponse,
  type RevokeDeviceResponse,
  createDeviceSchema,
  createVaultSchema,
} from '@synclare/shared';
import { generateToken, hashToken, verifyAdminSecret } from '../auth.js';
import { createDevice, createVault, getVault, revokeDevice } from '../db.js';
import type { Env } from '../env.js';
import { json, jsonError } from '../http.js';
import type { RouteHandler } from '../router.js';

function requireAdmin(request: Request, env: Env): Response | null {
  if (!verifyAdminSecret(request, env)) {
    return jsonError('unauthorized', 401);
  }
  return null;
}

export const createVaultHandler: RouteHandler = async (request, env) => {
  const unauthorized = requireAdmin(request, env);
  if (unauthorized) return unauthorized;

  const parsed = createVaultSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);

  const vault = await createVault(env.DB, { id: crypto.randomUUID(), name: parsed.data.name });
  const response: CreateVaultResponse = {
    vaultId: vault.id,
    name: vault.name,
    createdAt: vault.createdAt,
  };
  return json(response, { status: 201 });
};

export const createDeviceHandler: RouteHandler = async (request, env) => {
  const unauthorized = requireAdmin(request, env);
  if (unauthorized) return unauthorized;

  const parsed = createDeviceSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError('invalid request body', 400);

  const vault = await getVault(env.DB, parsed.data.vaultId);
  if (!vault) return jsonError('vault not found', 404);

  const token = generateToken();
  const tokenHash = await hashToken(token);
  const device = await createDevice(env.DB, {
    id: crypto.randomUUID(),
    vaultId: parsed.data.vaultId,
    name: parsed.data.name,
    tokenHash,
  });

  const response: CreateDeviceResponse = {
    deviceId: device.id,
    vaultId: device.vaultId,
    name: device.name,
    token,
  };
  return json(response, { status: 201 });
};

export const revokeDeviceHandler: RouteHandler = async (request, env, _ctx, params) => {
  const unauthorized = requireAdmin(request, env);
  if (unauthorized) return unauthorized;

  const deviceId = params.id;
  if (!deviceId) return jsonError('device id required', 400);

  const revoked = await revokeDevice(env.DB, deviceId);
  if (!revoked) return jsonError('device not found or already revoked', 404);

  const response: RevokeDeviceResponse = { ok: true };
  return json(response);
};
