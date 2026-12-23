import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { z } from "zod";
import {
  ValidationError,
  WireError,
  admit,
  createContextVerifier,
  createRegistry,
  defineOperation,
  startKeys,
  JwksKeys,
  type TenantContext,
} from "../src/pluggie/index.js";
import { AUDIENCE, call, createSigner } from "./support.js";

const echo = defineOperation({
  name: "demo.echo",
  summary: "Echo",
  effect: "read",
  action: "demo:Read",
  http: { method: "POST", path: "/echo" },
  input: z.object({ text: z.string().min(1) }),
  output: z.object({ text: z.string() }),
  handler: async (input, ctx) =>
    ({ text: `${ctx.environmentId}:${input.text}`, secret: 1 }) as { text: string },
});

const jwksFetch = (signer: { jwks: unknown }, counter = { n: 0 }): typeof fetch =>
  (async () => {
    counter.n++;
    return Response.json(signer.jwks);
  }) as typeof fetch;

describe("context verification", () => {
  it("accepts a valid context and refuses audience, expiry, tamper, iss and unknown key", async () => {
    const signer = await createSigner();
    const keys = await startKeys({ urls: ["http://gw/jwks"], fetch: jwksFetch(signer) });
    const verifier = createContextVerifier({ audience: AUDIENCE, keys });
    const ok = await verifier.verify(await signer.sign({}));
    expect(ok.caller.id).toBe("u1");

    await expect(
      verifier.verify(await signer.sign({}, { audience: "pluggie-ext:other" })),
    ).rejects.toMatchObject({ code: "E_UNAUTHENTICATED", status: 401 });
    await expect(
      verifier.verify(await signer.sign({}, { expiresIn: "-10s" })),
    ).rejects.toMatchObject({ code: "E_UNAUTHENTICATED" });
    await expect(verifier.verify(await signer.sign({}, { iss: "svc" }))).rejects.toMatchObject({
      code: "E_UNAUTHENTICATED",
    });
    const token = await signer.sign({});
    const [h, p, s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p ?? "", "base64url").toString()),
        ctx: { environmentId: "x" },
      }),
    ).toString("base64url");
    await expect(verifier.verify(`${h}.${forged}.${s}`)).rejects.toMatchObject({
      code: "E_UNAUTHENTICATED",
    });
    const other = await createSigner();
    await expect(verifier.verify(await other.sign({}))).rejects.toMatchObject({
      code: "E_UNAUTHENTICATED",
    });
  });
});

describe("jwks", () => {
  it("refetches an unknown kid at most once per cooldown", async () => {
    const signer = await createSigner();
    const other = await createSigner();
    const counter = { n: 0 };
    let now = 0;
    const keys = await startKeys({
      urls: ["http://gw/jwks"],
      fetch: jwksFetch(signer, counter),
      clock: () => now,
    });
    expect(counter.n).toBe(1);
    expect(await keys.get(other.kid)).toBeUndefined();
    expect(counter.n).toBe(1);
    now = 10_001;
    await keys.get(other.kid);
    expect(counter.n).toBe(2);
    await keys.get(other.kid);
    expect(counter.n).toBe(2);
  });

  it("retries with backoff and then fails fast", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const down = (async () => {
      calls++;
      throw new Error("down");
    }) as typeof fetch;
    await expect(
      startKeys({
        urls: ["http://gw/jwks"],
        fetch: down,
        attempts: 3,
        sleep: async (ms) => void sleeps.push(ms),
      }),
    ).rejects.toMatchObject({ code: "E_UNCONFIGURED" });
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0] ?? 0);
  });

  it("recovers when the gateway answers late and keeps keys when a refresh fails", async () => {
    const signer = await createSigner();
    let up = false;
    const flaky = (async () =>
      up ? Response.json(signer.jwks) : new Response("no", { status: 503 })) as typeof fetch;
    const keys = new JwksKeys({ urls: ["http://gw/jwks"], fetch: flaky });
    await keys.refresh();
    expect(keys.size).toBe(0);
    up = true;
    await keys.refresh();
    expect(keys.size).toBe(1);
    up = false;
    await keys.refresh();
    expect(keys.size).toBe(1);
  });
});

describe("registry", () => {
  const setup = async () => {
    const signer = await createSigner();
    const keys = await startKeys({ urls: ["http://gw/jwks"], fetch: jwksFetch(signer) });
    const app = new Hono();
    createRegistry("demo", [echo]).mountRest(app, {
      verifier: createContextVerifier({ audience: AUDIENCE, keys }),
    });
    return { app, signer };
  };

  it("401 without a context, 403 without the action, 400 on bad input", async () => {
    const { app, signer } = await setup();
    const body = JSON.stringify({ text: "hi" });
    expect((await call(app, "/echo", undefined, { method: "POST", body })).status).toBe(401);
    const denied = await call(app, "/echo", await signer.sign({ actions: [] }), {
      method: "POST",
      body,
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "E_FORBIDDEN" });
    const bad = await call(app, "/echo", await signer.sign({ actions: ["demo:Read"] }), {
      method: "POST",
      body: JSON.stringify({ text: "" }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "E_VALIDATION" });
  });

  it("runs the handler and strips output fields the contract does not name", async () => {
    const { app, signer } = await setup();
    const res = await call(app, "/echo", await signer.sign({ actions: ["demo:Read"] }), {
      method: "POST",
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "11111111-1111-4111-8111-111111111111:hi" });
  });

  it("serves the contract and MCP tools without a context", async () => {
    const { app } = await setup();
    const contract = (await (await call(app, "/.well-known/pluggie-service")).json()) as {
      service: string;
      operations: { tool: string }[];
    };
    expect(contract.service).toBe("demo");
    expect(contract.operations[0]?.tool).toBe("demo_echo");
    const tools = (await (await call(app, "/mcp-tools")).json()) as { tools: { name: string }[] };
    expect(tools.tools[0]?.name).toBe("demo_echo");
  });

  it("refuses misnamed or duplicate operations and bad actions", () => {
    expect(() => createRegistry("other", [echo])).toThrow(/does not belong/);
    expect(() => createRegistry("demo", [echo, echo])).toThrow(/duplicate/);
    expect(() => defineOperation({ ...echo, name: "Bad Name" })).toThrow();
    expect(() => createRegistry("demo", [defineOperation({ ...echo, action: "x:Read" })])).toThrow(
      /action/,
    );
  });

  it("admit checks the action list", () => {
    const ctx = { actions: ["demo:Read"] } as TenantContext;
    expect(() => admit(echo, ctx)).not.toThrow();
    expect(() => admit(echo, { ...ctx, actions: [] })).toThrow(WireError);
    expect(new ValidationError("x", []).code).toBe("E_VALIDATION");
  });
});
