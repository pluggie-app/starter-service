import { Hono } from "hono";
import { errorMessage } from "./errors.js";
import type { Logger } from "./log.js";

/** A readiness check: false or a throw means not ready. */
export type ReadyCheck = () => Promise<boolean>;

/**
 * The base every kit service starts from: `/healthz`, `/readyz` (503 when a check is false or
 * throws) and the `{ error, code }` envelope for unknown routes and crashes (logged, never swallowed).
 */
export function createServiceApp(opts: {
  service: string;
  log: Logger;
  checks?: Record<string, ReadyCheck>;
}): Hono {
  const app = new Hono();
  app.get("/healthz", (c) => c.json({ status: "ok", service: opts.service }));
  app.get("/readyz", async (c) => {
    const entries = await Promise.all(
      Object.entries(opts.checks ?? {}).map(async ([name, check]) => {
        const ready = await check().catch((err: unknown) => {
          opts.log.warn("readiness check failed", { check: name, error: errorMessage(err) });
          return false;
        });
        return [name, { ready }] as const;
      }),
    );
    const ok = entries.every(([, check]) => check.ready);
    return c.json(
      { status: ok ? "ready" : "unavailable", ready: ok, checks: Object.fromEntries(entries) },
      ok ? 200 : 503,
    );
  });
  app.notFound((c) => c.json({ error: "not found", code: "E_NOT_FOUND" }, 404));
  app.onError((err, c) => {
    opts.log.error("request failed", { err, method: c.req.method, path: c.req.path });
    return c.json({ error: "internal error", code: "E_INTERNAL" }, 500);
  });
  return app;
}
