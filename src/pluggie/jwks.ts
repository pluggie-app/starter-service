import { importJWK } from "jose";
import { z } from "zod";
import { errorMessage, WireError } from "./errors.js";
import type { Logger } from "./log.js";

type PublicKey = Awaited<ReturnType<typeof importJWK>>;

export const DEFAULT_COOLDOWN_MS = 10_000;
export const DEFAULT_START_ATTEMPTS = 30;

const jwksSchema = z.object({
  keys: z
    .array(
      z.object({
        kty: z.literal("OKP"),
        crv: z.literal("Ed25519"),
        x: z.string().min(1),
        kid: z.string().min(1),
      }),
    )
    .min(1),
});

export interface JwksKeysOptions {
  urls: readonly string[];
  fetch?: typeof fetch;
  clock?: () => number;
  cooldownMs?: number;
  timeoutMs?: number;
}

/** The gateway's public keys: fetched from its JWKS, refetched when a token names an unknown kid. */
export class JwksKeys {
  private keys = new Map<string, PublicKey>();
  private fetchedAt: number | undefined;
  private inflight: Promise<void> | undefined;
  private lastError = "";

  constructor(private readonly opts: JwksKeysOptions) {}

  get size(): number {
    return this.keys.size;
  }

  get error(): string {
    return this.lastError;
  }

  /** Replaces the cached keys with what the gateway publishes now; keeps them if none answers. */
  refresh(): Promise<void> {
    this.inflight ??= this.load().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchOne(url: string): Promise<z.infer<typeof jwksSchema>> {
    const res = await (this.opts.fetch ?? fetch)(url, {
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5_000),
    });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const parsed = jwksSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error(`${url} did not answer a JWKS`);
    return parsed.data;
  }

  private async load(): Promise<void> {
    const results = await Promise.allSettled(this.opts.urls.map((u) => this.fetchOne(u)));
    const next = new Map<string, PublicKey>();
    const errors: string[] = [];
    for (const r of results) {
      if (r.status === "rejected") {
        errors.push(errorMessage(r.reason));
        continue;
      }
      for (const jwk of r.value.keys) next.set(jwk.kid, await importJWK(jwk, "EdDSA"));
    }
    this.fetchedAt = (this.opts.clock ?? Date.now)();
    this.lastError = errors.join("; ");
    if (next.size > 0) this.keys = next;
  }

  /** An unknown kid refetches at most once per cooldown, so bad tokens cannot flood the gateway. */
  async get(kid: string): Promise<PublicKey | undefined> {
    const known = this.keys.get(kid);
    if (known) return known;
    const cooldown = this.opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    if (
      this.fetchedAt !== undefined &&
      (this.opts.clock ?? Date.now)() - this.fetchedAt < cooldown
    ) {
      return undefined;
    }
    await this.refresh();
    return this.keys.get(kid);
  }
}

const backoffMs = (attempt: number): number => Math.min(5_000, Math.round(500 * 1.5 ** attempt));

/**
 * The gateway's keys, ready: fetched with backoff before it returns. A service never starts
 * blind: no answer after `attempts` throws.
 */
export async function startKeys(
  opts: JwksKeysOptions & {
    attempts?: number;
    sleep?: (ms: number) => Promise<void>;
    log?: Pick<Logger, "warn">;
  },
): Promise<JwksKeys> {
  const keys = new JwksKeys(opts);
  const attempts = opts.attempts ?? DEFAULT_START_ATTEMPTS;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; attempt < attempts; attempt++) {
    await keys.refresh();
    if (keys.size > 0) return keys;
    opts.log?.warn("gateway keys not available yet", { attempt: attempt + 1, error: keys.error });
    if (attempt < attempts - 1) await sleep(backoffMs(attempt));
  }
  throw new WireError(
    "E_UNCONFIGURED",
    `no gateway answered KERNEL_JWKS_URL (${opts.urls.join(", ")}) after ${attempts} tries: ${keys.error}`,
    503,
  );
}
