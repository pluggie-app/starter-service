import type { Hono } from "hono";
import { z } from "zod";
import { WireError, ValidationError, errorMessage } from "./errors.js";
import type { Logger } from "./log.js";
import { eventEnvelopeSchema, relayOutbox, type EventEnvelope } from "./outbox.js";
import { SIGNATURE_HEADER, signBody, verifySignature } from "./signature.js";
import { quoteIdent, type Pool, type PooledClient, type Queryable } from "./sql.js";

export const eventSubscribersSchema = z.array(
  z.object({
    url: z.url({ protocol: /^https?$/ }),
    /** Prefixes such as `"bookmarks.bookmark."`; an event goes to a subscriber when one matches. */
    types: z.array(z.string().min(1)).min(1),
  }),
);
export type EventSubscribers = z.infer<typeof eventSubscribersSchema>;

/** A relay sink over HTTP: POSTs the envelope as JSON, signed with `secret`, to each subscriber. */
export function createHttpEventSink(opts: {
  subscribers: EventSubscribers;
  secret: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  nowSeconds?: () => number;
}): (envelope: EventEnvelope) => Promise<void> {
  return async (envelope) => {
    const body = JSON.stringify(envelope);
    for (const sub of opts.subscribers) {
      if (!sub.types.some((prefix) => envelope.type.startsWith(prefix))) continue;
      const res = await (opts.fetch ?? fetch)(sub.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SIGNATURE_HEADER]: signBody(opts.secret, body, opts.nowSeconds?.()),
        },
        body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
      });
      if (!res.ok) {
        throw new WireError("E_UPSTREAM", `${sub.url} answered ${res.status}`, 502);
      }
    }
  };
}

/** Relays the outbox on a timer until stopped. A failed pass is logged and retried next tick. */
export function startRelay(opts: {
  pool: Pool;
  schema: string;
  sink: (envelope: EventEnvelope) => Promise<void>;
  log: Pick<Logger, "error">;
  intervalMs?: number;
}): { stop(): Promise<void> } {
  const interval = opts.intervalMs ?? 2_000;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = relayOutbox(opts)
        .then(() => undefined)
        .catch((err: unknown) => opts.log.error("event relay failed; retrying", { err }))
        .then(schedule);
    }, interval);
    timer.unref();
  };
  schedule();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      return running;
    },
  };
}

const inboxTable = (schema: string): string => `${quoteIdent(schema)}."_inbox"`;

/** DDL for a consumer's inbox (event ids it has handled); add it to a migration step. */
export function inboxStatements(schema: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${inboxTable(schema)} (
      event_id uuid PRIMARY KEY,
      environment_id uuid NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now()
    )`,
  ];
}

/** Runs inside the transaction that records the event id: write through `db`. */
export type EventHandler = (envelope: EventEnvelope, db: Queryable) => Promise<void>;

/**
 * Records the event id and runs the handler in one transaction, so a failure rolls both back
 * and the redelivery runs it again. A concurrent duplicate waits on the id, then skips.
 * Returns false for a duplicate.
 */
export async function handleOnce(
  pool: Pool,
  schema: string,
  envelope: EventEnvelope,
  handler: EventHandler,
): Promise<boolean> {
  const client: PooledClient = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO ${inboxTable(schema)} (event_id, environment_id) VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [envelope.id, envelope.environmentId],
    );
    if (rows.length === 0) {
      await client.query("COMMIT");
      return false;
    }
    await handler(envelope, client);
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => (broken = true));
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Serves `POST /events` (or `path`): a signed JSON envelope. 200 `{ accepted: true, id }` when the
 * handler ran or the inbox already had the id; 200 `{ accepted: false, id }` for a type with no
 * handler; 401 for a bad signature; 400 for a body that is not an envelope. Non-2xx makes the
 * sender retry.
 */
export function mountEvents(
  app: Hono,
  opts: {
    pool: Pool;
    schema: string;
    secrets: readonly string[];
    handlers: Readonly<Record<string, EventHandler>>;
    path?: string;
    nowSeconds?: () => number;
  },
): void {
  app.post(opts.path ?? "/events", async (c) => {
    try {
      const body = await c.req.text();
      const verdict = verifySignature({
        header: c.req.header(SIGNATURE_HEADER),
        body,
        secrets: opts.secrets,
        ...(opts.nowSeconds ? { nowSeconds: opts.nowSeconds() } : {}),
      });
      if (!verdict.ok) {
        throw new WireError(
          "E_UNAUTHENTICATED",
          `bad ${SIGNATURE_HEADER} (${verdict.reason})`,
          401,
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch (cause) {
        throw new ValidationError(`body is not JSON: ${errorMessage(cause)}`);
      }
      const parsed = eventEnvelopeSchema.safeParse(json);
      if (!parsed.success) throw new ValidationError("not an event envelope", parsed.error.issues);
      const envelope = parsed.data;
      const handler = opts.handlers[envelope.type];
      if (!handler) return c.json({ accepted: false, id: envelope.id });
      await handleOnce(opts.pool, opts.schema, envelope, handler);
      return c.json({ accepted: true, id: envelope.id });
    } catch (err) {
      if (!(err instanceof WireError)) throw err;
      const issues = err instanceof ValidationError ? { issues: err.issues } : {};
      return c.json({ error: err.message, code: err.code, ...issues }, err.status);
    }
  });
}
