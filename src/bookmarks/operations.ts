import { z } from "zod";
import {
  WireError,
  createRegistry,
  defineOperation,
  type OpenApiInfo,
  type Registry,
} from "../pluggie/index.js";
import { bookmarkSchema, type BookmarkStore } from "./store.js";

export const SERVICE = "bookmarks";

export const OPENAPI_INFO: OpenApiInfo = {
  title: "Bookmarks",
  version: "1.0.0",
  description: "A sample Pluggie service: save, list and remove bookmarks per environment.",
  serverUrl: "/api/v1/_svc/bookmarks",
};

export function bookmarksRegistry(store: BookmarkStore): Registry {
  const create = defineOperation({
    name: "bookmarks.create",
    summary: "Save a bookmark",
    effect: "change",
    action: "bookmarks:Create",
    http: { method: "POST", path: "/bookmarks" },
    input: z.object({ url: z.url(), title: z.string().min(1).max(200) }),
    output: bookmarkSchema,
    handler: (input, ctx) =>
      store.create(ctx.environmentId, {
        ...input,
        createdBy: `${ctx.caller.kind}:${ctx.caller.id}`,
      }),
  });

  const list = defineOperation({
    name: "bookmarks.list",
    summary: "List the environment's bookmarks, newest first",
    effect: "read",
    action: "bookmarks:Read",
    http: { method: "GET", path: "/bookmarks" },
    input: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
    output: z.object({ bookmarks: z.array(bookmarkSchema) }),
    handler: async (input, ctx) => ({
      bookmarks: await store.list(ctx.environmentId, input.limit),
    }),
  });

  const remove = defineOperation({
    name: "bookmarks.remove",
    summary: "Remove a bookmark",
    effect: "destructive",
    action: "bookmarks:Remove",
    http: { method: "DELETE", path: "/bookmarks/:id" },
    input: z.object({ id: z.uuid() }),
    output: z.object({ removed: z.literal(true) }),
    handler: async (input, ctx) => {
      if (!(await store.remove(ctx.environmentId, input.id))) {
        throw new WireError("E_NOT_FOUND", "no such bookmark", 404);
      }
      return { removed: true as const };
    },
  });

  return createRegistry(SERVICE, [create, list, remove]);
}
