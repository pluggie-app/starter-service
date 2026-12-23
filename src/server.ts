import { serve } from "@hono/node-server";
import pg from "pg";
import { buildApp } from "./app.js";
import { loadServiceConfig } from "./config.js";
import { MIGRATIONS, SCHEMA } from "./bookmarks/schema.js";
import { createPgBookmarkStore } from "./bookmarks/store.js";
import {
  createContextVerifier,
  createHttpEventSink,
  createLogger,
  migrateSchema,
  startKeys,
  startRelay,
} from "./pluggie/index.js";

const log = createLogger("bookmarks");
const config = loadServiceConfig();

// Fail fast: no gateway keys, no start.
const keys = await startKeys({ urls: config.KERNEL_JWKS_URL, log });
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
await migrateSchema(pool, { schema: SCHEMA, migrations: MIGRATIONS });

const secret = config.EVENT_SIGNING_SECRET;
const relay =
  secret !== undefined && config.EVENT_SUBSCRIBERS.length > 0
    ? startRelay({
        pool,
        schema: SCHEMA,
        log,
        sink: createHttpEventSink({ subscribers: config.EVENT_SUBSCRIBERS, secret }),
      })
    : undefined;

const app = buildApp({
  verifier: createContextVerifier({ audience: config.EXTERNAL_AUDIENCE, keys }),
  store: createPgBookmarkStore(pool),
  log,
  ready: { database: () => pool.query("SELECT 1").then(() => true) },
  ...(secret !== undefined ? { events: { pool, secrets: [secret], handlers: {} } } : {}),
});

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) =>
  log.info("listening", { port: info.port }),
);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  server.close(() => {
    void (async () => {
      await relay?.stop();
      await pool.end();
      process.exit(0);
    })();
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
