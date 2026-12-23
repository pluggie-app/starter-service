import { describe, expect, it } from "vitest";
import { loadConfig, signBody, verifySignature, wireEnvSchema } from "../src/pluggie/index.js";
import { registrationRequest } from "../scripts/register.js";
import { loadServiceConfig } from "../src/config.js";

const base = {
  DATABASE_URL: "postgres://u@h/db",
  KERNEL_JWKS_URL: "http://gw/jwks",
  EXTERNAL_AUDIENCE: "pluggie-ext:bookmarks",
};

describe("signature", () => {
  it("round-trips, supports rotation and refuses stale, wrong and malformed", () => {
    const header = signBody("secret-one-secret-one", "{}", 1000);
    expect(
      verifySignature({ header, body: "{}", secrets: ["secret-one-secret-one"], nowSeconds: 1000 })
        .ok,
    ).toBe(true);
    expect(
      verifySignature({
        header,
        body: "{}",
        secrets: ["new", "secret-one-secret-one"],
        nowSeconds: 1100,
      }).ok,
    ).toBe(true);
    expect(verifySignature({ header, body: "{}", secrets: ["x"], nowSeconds: 1000 })).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifySignature({ header, body: "{ }", secrets: ["secret-one-secret-one"], nowSeconds: 1000 })
        .ok,
    ).toBe(false);
    expect(
      verifySignature({ header, body: "{}", secrets: ["secret-one-secret-one"], nowSeconds: 5000 }),
    ).toEqual({ ok: false, reason: "stale" });
    expect(verifySignature({ header: "junk", body: "{}", secrets: ["a"] })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifySignature({ header: undefined, body: "{}", secrets: ["a"] }).ok).toBe(false);
  });
});

describe("config", () => {
  it("applies defaults and reports every bad key at once", () => {
    expect(loadConfig(wireEnvSchema, base)).toMatchObject({ PORT: 3000, EVENT_SUBSCRIBERS: [] });
    expect(() => loadConfig(wireEnvSchema, {})).toThrow(/DATABASE_URL[\s\S]*KERNEL_JWKS_URL/);
  });

  it("needs a signing secret when there are subscribers, and the right audience", () => {
    const subs = JSON.stringify([{ url: "http://x/events", types: ["a."] }]);
    expect(() => loadConfig(wireEnvSchema, { ...base, EVENT_SUBSCRIBERS: subs })).toThrow(
      /EVENT_SIGNING_SECRET/,
    );
    expect(() => loadServiceConfig({ ...base, EXTERNAL_AUDIENCE: "pluggie-ext:other" })).toThrow(
      /pluggie-ext:bookmarks/,
    );
  });
});

describe("register", () => {
  it("builds the management request", () => {
    const req = registrationRequest({
      PLUGGIE_API_URL: "https://api.example.com/",
      PLUGGIE_MANAGEMENT_TOKEN: "tok",
      PLUGGIE_APP_ID: "app1",
      PLUGGIE_ENVIRONMENT: "dev",
      SERVICE_URL: "https://svc.example.com",
    });
    expect(req.url).toBe(
      "https://api.example.com/api/manage/v1/apps/app1/environments/dev/external-services",
    );
    expect(req.headers.authorization).toBe("Bearer tok");
    expect(JSON.parse(req.body)).toMatchObject({
      id: "bookmarks",
      url: "https://svc.example.com",
      timeoutMs: 15000,
    });
  });

  it("fails fast on missing settings", () => {
    expect(() => registrationRequest({})).toThrow(/PLUGGIE_API_URL/);
  });
});
