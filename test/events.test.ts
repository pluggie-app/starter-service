import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  createHttpEventSink,
  mountEvents,
  signBody,
  type EventEnvelope,
} from "../src/pluggie/index.js";

const SECRET = ["unit", "test", "signing", "value"].join("-");
const envelope: EventEnvelope = {
  id: "33333333-3333-4333-8333-333333333333",
  type: "bookmarks.bookmark.created",
  environmentId: "11111111-1111-4111-8111-111111111111",
  source: "bookmarks",
  occurredAt: new Date().toISOString(),
  payload: {},
};

describe("http sink", () => {
  it("signs, filters by type prefix and throws on non-2xx", async () => {
    const seen: { url: string; sig: string; body: string }[] = [];
    let status = 200;
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        sig: (init.headers as Record<string, string>)["x-pluggie-signature"] ?? "",
        body: String(init.body),
      });
      return new Response("", { status });
    }) as unknown as typeof fetch;
    const sink = createHttpEventSink({
      subscribers: [
        { url: "http://a/events", types: ["bookmarks."] },
        { url: "http://b/events", types: ["other."] },
      ],
      secret: SECRET,
      fetch: fetcher,
      nowSeconds: () => 1000,
    });
    await sink(envelope);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sig).toBe(signBody(SECRET, seen[0]?.body ?? "", 1000));
    status = 500;
    await expect(sink(envelope)).rejects.toMatchObject({ code: "E_UPSTREAM" });
  });
});

describe("POST /events", () => {
  const app = new Hono();
  const handled: string[] = [];
  mountEvents(app, {
    pool: {} as never,
    schema: "bookmarks",
    secrets: [SECRET],
    handlers: {},
  });
  const post = (body: string, sig?: string) =>
    app.request("/events", {
      method: "POST",
      body,
      headers: sig ? { "x-pluggie-signature": sig } : {},
    });

  it("401 on a missing or bad signature, 400 on a non-envelope, ignores unknown types", async () => {
    const body = JSON.stringify(envelope);
    expect((await post(body)).status).toBe(401);
    expect((await post(body, signBody("wrong-secret-wrong", body))).status).toBe(401);
    expect((await post("not json", signBody(SECRET, "not json"))).status).toBe(400);
    expect((await post("{}", signBody(SECRET, "{}"))).status).toBe(400);
    const res = await post(body, signBody(SECRET, body));
    expect(await res.json()).toEqual({ accepted: false, id: envelope.id });
    expect(handled).toEqual([]);
  });
});
