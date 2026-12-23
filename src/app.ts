import type { Hono } from "hono";
import { SERVICE, bookmarksRegistry } from "./bookmarks/operations.js";
import type { BookmarkStore } from "./bookmarks/store.js";
import { SCHEMA } from "./bookmarks/schema.js";
import {
  createServiceApp,
  mountEvents,
  type ContextVerifier,
  type EventHandler,
  type Logger,
  type Pool,
  type ReadyCheck,
} from "./pluggie/index.js";

export interface AppDeps {
  verifier: ContextVerifier;
  store: BookmarkStore;
  log: Logger;
  ready?: Record<string, ReadyCheck>;
  /** Present when the service accepts events: the signing secrets and the pool the inbox lives in. */
  events?: { pool: Pool; secrets: string[]; handlers: Record<string, EventHandler> };
}

/** Wires the operations, health and the events endpoint onto one app. */
export function buildApp(deps: AppDeps): Hono {
  const app = createServiceApp({
    service: SERVICE,
    log: deps.log,
    ...(deps.ready ? { checks: deps.ready } : {}),
  });
  bookmarksRegistry(deps.store).mountRest(app, { verifier: deps.verifier });
  if (deps.events) mountEvents(app, { schema: SCHEMA, ...deps.events });
  return app;
}
