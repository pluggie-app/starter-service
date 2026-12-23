import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { bookmarksRegistry } from "../src/bookmarks/operations.js";
import type { Bookmark, BookmarkStore } from "../src/bookmarks/store.js";
import { createContextVerifier, createLogger, startKeys } from "../src/pluggie/index.js";
import { AUDIENCE, ENV_A, ENV_B, call, createSigner } from "./support.js";

function fakeStore(): BookmarkStore & { rows: (Bookmark & { env: string })[] } {
  const rows: (Bookmark & { env: string })[] = [];
  return {
    rows,
    async create(env, input) {
      const row = {
        id: crypto.randomUUID(),
        url: input.url,
        title: input.title,
        createdBy: input.createdBy,
        createdAt: new Date().toISOString(),
        env,
      };
      rows.push(row);
      return row;
    },
    async list(env, limit) {
      return rows.filter((r) => r.env === env).slice(0, limit);
    },
    async remove(env, id) {
      const i = rows.findIndex((r) => r.env === env && r.id === id);
      if (i >= 0) rows.splice(i, 1);
      return i >= 0;
    },
  };
}

async function setup() {
  const signer = await createSigner();
  const keys = await startKeys({
    urls: ["http://gw/jwks"],
    fetch: (async () => Response.json(signer.jwks)) as typeof fetch,
  });
  const store = fakeStore();
  const app = buildApp({
    verifier: createContextVerifier({ audience: AUDIENCE, keys }),
    store,
    log: createLogger("test", () => undefined),
    ready: { database: async () => true, broken: async () => false },
  });
  return { app, signer, store };
}

describe("bookmarks", () => {
  it("scopes every operation to the caller's environment", async () => {
    const { app, signer } = await setup();
    const a = await signer.sign({ environmentId: ENV_A });
    const b = await signer.sign({ environmentId: ENV_B });
    const created = await call(app, "/bookmarks", a, {
      method: "POST",
      body: JSON.stringify({ url: "https://example.com", title: "Ex" }),
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };

    const listB = (await (await call(app, "/bookmarks", b)).json()) as { bookmarks: unknown[] };
    expect(listB.bookmarks).toEqual([]);
    const listA = (await (await call(app, "/bookmarks", a)).json()) as { bookmarks: unknown[] };
    expect(listA.bookmarks).toHaveLength(1);

    expect((await call(app, `/bookmarks/${id}`, b, { method: "DELETE" })).status).toBe(404);
    expect((await call(app, `/bookmarks/${id}`, a, { method: "DELETE" })).status).toBe(200);
  });

  it("requires the action for each operation", async () => {
    const { app, signer } = await setup();
    const readOnly = await signer.sign({ actions: ["bookmarks:Read"] });
    expect((await call(app, "/bookmarks", readOnly)).status).toBe(200);
    expect(
      (
        await call(app, "/bookmarks", readOnly, {
          method: "POST",
          body: JSON.stringify({ url: "https://e.com", title: "t" }),
        })
      ).status,
    ).toBe(403);
  });

  it("rejects bad input and a bad limit", async () => {
    const { app, signer } = await setup();
    const t = await signer.sign({});
    expect(
      (
        await call(app, "/bookmarks", t, {
          method: "POST",
          body: JSON.stringify({ url: "nope", title: "t" }),
        })
      ).status,
    ).toBe(400);
    expect((await call(app, "/bookmarks?limit=0", t)).status).toBe(400);
  });

  it("answers health, readiness, unknown routes with the error envelope", async () => {
    const { app } = await setup();
    expect((await call(app, "/healthz")).status).toBe(200);
    const ready = await call(app, "/readyz");
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ ready: false });
    const missing = await call(app, "/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found", code: "E_NOT_FOUND" });
  });

  it("names three operations with the documented actions", () => {
    const ops = bookmarksRegistry(fakeStore()).operations.map((o) => [o.name, o.action]);
    expect(ops).toEqual([
      ["bookmarks.create", "bookmarks:Create"],
      ["bookmarks.list", "bookmarks:Read"],
      ["bookmarks.remove", "bookmarks:Remove"],
    ]);
  });
});
