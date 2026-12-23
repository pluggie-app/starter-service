import { z } from "zod";
import {
  inTransaction,
  publishEvent,
  queryRows,
  quoteIdent,
  type Pool,
  type Queryable,
} from "../pluggie/index.js";
import { SCHEMA } from "./schema.js";

export const BOOKMARK_CREATED = "bookmarks.bookmark.created";

export const bookmarkSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  title: z.string(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
});
export type Bookmark = z.infer<typeof bookmarkSchema>;

/** Every method takes the environment: no query in this service runs without one. */
export interface BookmarkStore {
  create(
    environmentId: string,
    input: { url: string; title: string; createdBy: string },
  ): Promise<Bookmark>;
  list(environmentId: string, limit: number): Promise<Bookmark[]>;
  remove(environmentId: string, id: string): Promise<boolean>;
}

const TABLE = `${quoteIdent(SCHEMA)}."bookmarks"`;

const rowSchema = z
  .object({
    id: z.uuid(),
    url: z.string(),
    title: z.string(),
    created_by: z.string(),
    created_at: z.date(),
  })
  .transform((r): Bookmark => ({
    id: r.id,
    url: r.url,
    title: r.title,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
  }));

const COLUMNS = "id, url, title, created_by, created_at";

export function createPgBookmarkStore(pool: Pool): BookmarkStore {
  return {
    create: (environmentId, input) =>
      // The event is written on the same connection, so it commits or rolls back with the row.
      inTransaction(pool, async (db: Queryable) => {
        const [row] = await queryRows(
          db,
          rowSchema,
          `INSERT INTO ${TABLE} (environment_id, url, title, created_by)
           VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
          [environmentId, input.url, input.title, input.createdBy],
        );
        if (!row) throw new Error("INSERT returned no row");
        await publishEvent(db, SCHEMA, {
          type: BOOKMARK_CREATED,
          environmentId,
          source: SCHEMA,
          payload: { bookmarkId: row.id, url: row.url },
        });
        return row;
      }),
    list: (environmentId, limit) =>
      queryRows(
        pool,
        rowSchema,
        `SELECT ${COLUMNS} FROM ${TABLE} WHERE environment_id = $1
         ORDER BY created_at DESC, id LIMIT $2`,
        [environmentId, limit],
      ),
    async remove(environmentId, id) {
      const { rows } = await pool.query(
        `DELETE FROM ${TABLE} WHERE environment_id = $1 AND id = $2 RETURNING id`,
        [environmentId, id],
      );
      return rows.length > 0;
    },
  };
}
