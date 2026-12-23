import { inboxStatements, outboxStatements, type Migration } from "../pluggie/index.js";

/** The Postgres schema this service owns; its tables never leave it. */
export const SCHEMA = "bookmarks";

/** Append-only: never edit or remove a shipped step, add a higher version instead. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "bookmarks, outbox, inbox",
    statements: [
      `CREATE TABLE bookmarks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        environment_id uuid NOT NULL,
        url text NOT NULL,
        title text NOT NULL,
        created_by text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX bookmarks_environment_created ON bookmarks (environment_id, created_at DESC, id)`,
      ...outboxStatements(SCHEMA),
      ...inboxStatements(SCHEMA),
    ],
  },
];
