import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair, calculateJwkThumbprint } from "jose";
import pg from "pg";
import type { Hono } from "hono";
import type { TenantContext } from "../src/pluggie/index.js";

export const AUDIENCE = "pluggie-ext:bookmarks";
export const ENV_A = "11111111-1111-4111-8111-111111111111";
export const ENV_B = "22222222-2222-4222-8222-222222222222";

export interface TestSigner {
  kid: string;
  jwks: { keys: Record<string, unknown>[] };
  sign(
    ctx: Partial<TenantContext>,
    opts?: { audience?: string; expiresIn?: string; iss?: string },
  ): Promise<string>;
}

export async function createSigner(): Promise<TestSigner> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  return {
    kid,
    jwks: { keys: [{ ...jwk, kid }] },
    async sign(ctx, opts = {}) {
      const full: TenantContext = {
        environmentId: ENV_A,
        caller: { kind: "user", id: "u1" },
        requestId: randomUUID(),
        actions: ["bookmarks:Create", "bookmarks:Read", "bookmarks:Remove"],
        ...ctx,
      };
      const jwt = new SignJWT({ ctx: full })
        .setProtectedHeader({ alg: "EdDSA", kid })
        .setAudience(opts.audience ?? AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(opts.expiresIn ?? "60s");
      if (opts.iss) jwt.setIssuer(opts.iss);
      return jwt.sign(privateKey);
    },
  };
}

export const call = (app: Hono, path: string, token?: string, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: {
      ...(token ? { "x-pluggie-context": token } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });

/** A throwaway database on DATABASE_URL's server, dropped afterwards, so "empty" is truly empty. */
export async function withDatabase<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL is not set");
  const name = `kit_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const admin = new pg.Pool({ connectionString: base, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  try {
    return await fn(url.toString());
  } finally {
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
}
