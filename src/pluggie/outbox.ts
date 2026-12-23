import { randomUUID } from "node:crypto";
import { z } from "zod";
import { inTransaction, queryRows, quoteIdent, type Pool, type Queryable } from "./sql.js";

/** What travels between services: one JSON document, delivered at least once. */
export const eventEnvelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  environmentId: z.uuid(),
  source: z.string().min(1),
  occurredAt: z.iso.datetime(),
  payload: z.unknown(),
});
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

const outboxTable = (schema: string): string => `${quoteIdent(schema)}."event_outbox"`;

/** DDL for a service's outbox; append these to the service's first migration. */
export function outboxStatements(schema: string): string[] {
  const table = outboxTable(schema);
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
      id uuid PRIMARY KEY,
      seq bigint GENERATED ALWAYS AS IDENTITY,
      environment_id uuid NOT NULL,
      type text NOT NULL,
      envelope jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz
    )`,
    `CREATE INDEX IF NOT EXISTS "event_outbox_unpublished" ON ${table} (seq) WHERE published_at IS NULL`,
  ];
}

export interface EventInput {
  type: string;
  environmentId: string;
  source: string;
  payload: unknown;
}

/**
 * Writes an event into the outbox on the caller's open transaction, so it commits or rolls
 * back with the write it describes. Returns the envelope as stored.
 */
export async function publishEvent(
  client: Queryable,
  schema: string,
  event: EventInput,
): Promise<EventEnvelope> {
  const envelope = eventEnvelopeSchema.parse({
    id: randomUUID(),
    ...event,
    occurredAt: new Date().toISOString(),
  });
  await client.query(
    `INSERT INTO ${outboxTable(schema)} (id, environment_id, type, envelope) VALUES ($1, $2, $3, $4)`,
    [envelope.id, envelope.environmentId, envelope.type, JSON.stringify(envelope)],
  );
  return envelope;
}

const pendingRow = z.object({ id: z.string(), envelope: eventEnvelopeSchema });

/**
 * One relay pass: locks up to `batch` unpublished events (SKIP LOCKED, so relays on several
 * instances split the work), hands them to `sink` in order, then marks them published. A sink
 * failure rolls the pass back and rethrows: delivery is at-least-once. Returns the count.
 */
export async function relayOutbox(opts: {
  pool: Pool;
  schema: string;
  sink: (envelope: EventEnvelope) => Promise<void>;
  batch?: number;
}): Promise<number> {
  const table = outboxTable(opts.schema);
  const batch = z
    .int()
    .min(1)
    .max(10_000)
    .parse(opts.batch ?? 100);
  return inTransaction(opts.pool, async (client) => {
    const rows = await queryRows(
      client,
      pendingRow,
      `SELECT id, envelope FROM ${table} WHERE published_at IS NULL
       ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batch],
    );
    for (const row of rows) await opts.sink(row.envelope);
    if (rows.length > 0) {
      await client.query(`UPDATE ${table} SET published_at = now() WHERE id = ANY($1::uuid[])`, [
        rows.map((r) => r.id),
      ]);
    }
    return rows.length;
  });
}
