import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, SCHEMA } from "../src/bookmarks/schema.js";
import { createPgBookmarkStore } from "../src/bookmarks/store.js";
import {
  handleOnce,
  inTransaction,
  migrateSchema,
  publishEvent,
  relayOutbox,
  schemaVersion,
  type EventEnvelope,
} from "../src/pluggie/index.js";
import { ENV_A, ENV_B, withDatabase } from "./support.js";

const db = (fn: (pool: pg.Pool) => Promise<void>) => async () =>
  withDatabase(async (url) => {
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    try {
      await migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS });
      await fn(pool);
    } finally {
      await pool.end();
    }
  });

const count = async (pool: pg.Pool, table: string): Promise<number> => {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.${table}`);
  return (rows[0] as { n: number }).n;
};

describe.skipIf(!process.env.DATABASE_URL)("postgres", () => {
  it("migrates an empty database and re-runs idempotently", async () => {
    await withDatabase(async (url) => {
      const pool = new pg.Pool({ connectionString: url });
      try {
        expect(await schemaVersion(pool, SCHEMA)).toBe(0);
        expect(await migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS })).toMatchObject(
          { from: 0, to: 1, applied: [1] },
        );
        expect(await migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS })).toMatchObject(
          { from: 1, to: 1, applied: [] },
        );
        expect(await schemaVersion(pool, SCHEMA)).toBe(1);
        const concurrent = await Promise.all(
          [1, 2, 3].map(() => migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS })),
        );
        expect(concurrent.every((r) => r.applied.length === 0)).toBe(true);
      } finally {
        await pool.end();
      }
    });
  });

  it("refuses a schema that holds foreign tables", async () => {
    await withDatabase(async (url) => {
      const pool = new pg.Pool({ connectionString: url });
      try {
        await pool.query("CREATE SCHEMA bookmarks; CREATE TABLE bookmarks.foreign_t (a int)");
        await expect(
          migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS }),
        ).rejects.toMatchObject({ code: "E_DATABASE_SCHEMA_TAKEN" });
      } finally {
        await pool.end();
      }
    });
  });

  it(
    "creates, lists and removes per environment, and publishes the event",
    db(async (pool) => {
      const store = createPgBookmarkStore(pool);
      const made = await store.create(ENV_A, {
        url: "https://a.example",
        title: "A",
        createdBy: "user:u1",
      });
      await store.create(ENV_B, { url: "https://b.example", title: "B", createdBy: "user:u2" });
      expect((await store.list(ENV_A, 10)).map((b) => b.id)).toEqual([made.id]);
      expect(await store.remove(ENV_B, made.id)).toBe(false);
      expect(await store.remove(ENV_A, made.id)).toBe(true);
      expect(await store.list(ENV_A, 10)).toEqual([]);

      const sent: EventEnvelope[] = [];
      expect(
        await relayOutbox({ pool, schema: SCHEMA, sink: async (e) => void sent.push(e) }),
      ).toBe(2);
      expect(sent.map((e) => e.type)).toEqual([
        "bookmarks.bookmark.created",
        "bookmarks.bookmark.created",
      ]);
      expect(sent[0]?.environmentId).toBe(ENV_A);
      expect(await relayOutbox({ pool, schema: SCHEMA, sink: async () => undefined })).toBe(0);
    }),
  );

  it(
    "a rolled-back write publishes no event, and a failing sink keeps events pending",
    db(async (pool) => {
      await expect(
        inTransaction(pool, async (client) => {
          await client.query(
            `INSERT INTO ${SCHEMA}.bookmarks (environment_id, url, title, created_by) VALUES ($1, 'u', 't', 'c')`,
            [ENV_A],
          );
          await publishEvent(client, SCHEMA, {
            type: "bookmarks.bookmark.created",
            environmentId: ENV_A,
            source: SCHEMA,
            payload: {},
          });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await count(pool, "bookmarks")).toBe(0);
      expect(await count(pool, "event_outbox")).toBe(0);

      await createPgBookmarkStore(pool).create(ENV_A, {
        url: "https://a.example",
        title: "A",
        createdBy: "c",
      });
      await expect(
        relayOutbox({
          pool,
          schema: SCHEMA,
          sink: async () => {
            throw new Error("down");
          },
        }),
      ).rejects.toThrow("down");
      expect(await relayOutbox({ pool, schema: SCHEMA, sink: async () => undefined })).toBe(1);
    }),
  );

  it(
    "the inbox dedupes by event id and rolls back with a failing handler",
    db(async (pool) => {
      const envelope: EventEnvelope = {
        id: randomUUID(),
        type: "x.y",
        environmentId: ENV_A,
        source: "s",
        occurredAt: new Date().toISOString(),
        payload: {},
      };
      let runs = 0;
      const handler = async () => void runs++;
      expect(await handleOnce(pool, SCHEMA, envelope, handler)).toBe(true);
      expect(await handleOnce(pool, SCHEMA, envelope, handler)).toBe(false);
      expect(runs).toBe(1);

      const failing: EventEnvelope = { ...envelope, id: randomUUID() };
      await expect(
        handleOnce(pool, SCHEMA, failing, async () => {
          throw new Error("nope");
        }),
      ).rejects.toThrow("nope");
      expect(await handleOnce(pool, SCHEMA, failing, handler)).toBe(true);
      expect(runs).toBe(2);
    }),
  );
});
