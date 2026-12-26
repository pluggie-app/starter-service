# Pluggie custom service kit

A small, runnable TypeScript service that plugs into Pluggie as an **external service**. The
gateway forwards signed requests to it; it answers with typed operations that show up as REST
routes, MCP tools and an OpenAPI document. The sample is `bookmarks`: save, list and remove
bookmarks, one set per environment.

Stack: Hono, zod, jose, pg. No private Pluggie packages.

## What you get

- `src/pluggie/`: the wire module. Verifies the gateway's signed context (EdDSA JWT in
  `x-pluggie-context`, audience `EXTERNAL_AUDIENCE`, keys from `KERNEL_JWKS_URL`), defines
  operations, serves the contract at `GET /.well-known/pluggie-service` (no context needed),
  runs migrations, and handles the outbox (events out) and inbox (events in, deduped).
- `src/bookmarks/`: the sample service. Every row and every query carries `environment_id`.
- `openapi.json`: generated from the operations; a test fails when it is stale.
- `Dockerfile`, `docker-compose.yml`, `docker-compose.dev.yml`, `.env.example`.
- `scripts/register.ts`: registers the running service with a Pluggie.

## Run locally

Needs Node 22+ and a Postgres.

```bash
cp .env.example .env        # set DATABASE_URL, KERNEL_JWKS_URL, EXTERNAL_AUDIENCE
npm ci
npm run dev                 # tsx watch, http://localhost:3000
npm test                    # DATABASE_URL set: also runs the Postgres tests
```

`KERNEL_JWKS_URL` is the gateway's public key set for external services
(`<api>/.well-known/pluggie-external-jwks.json`). The service retries it with backoff at boot and
exits if nothing answers.

## Run in a container

```bash
docker compose up --build                                                   # service + Postgres
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build  # hot reload
```

The image is multi-stage, runs as the non-root `node` user and has a `/healthz` check.
`/readyz` answers 503 until the database is reachable.

## Register

Set `PLUGGIE_API_URL`, `PLUGGIE_MANAGEMENT_TOKEN`, `PLUGGIE_APP_ID`, `PLUGGIE_ENVIRONMENT` and
`SERVICE_URL` (where the gateway reaches this service), then:

```bash
npm run register
```

It calls the management operation `services.external.register`, `POST
<PLUGGIE_API_URL>/api/manage/v1/apps/{appId}/environments/{env}/external-services`, with `id`,
`url`, `name`, `description` and `timeoutMs`. A local Pluggie needs
`EXTERNAL_SERVICES_ALLOW_PRIVATE=1` to accept a non-https `SERVICE_URL`.

The gateway signs its context for the audience `pluggie-ext:<id>` (here `pluggie-ext:bookmarks`)
with its Ed25519 key. For the service to verify it, set `KERNEL_JWKS_URL` to
`<api>/.well-known/pluggie-external-jwks.json` and `EXTERNAL_AUDIENCE=pluggie-ext:bookmarks`; the
Pluggie side must run its gateway processes with one shared `KERNEL_CONTEXT_PRIVATE_KEY`, or that
route answers 503 `E_UNCONFIGURED`. A context for the first-party audience (`pluggie-kernel`) is
refused.

## Call it through the gateway

Once registered, every operation is under `/api/v1/_svc/bookmarks/...` on the Pluggie API, with
a token that holds the action:

```bash
curl -X POST "$PLUGGIE_API_URL/api/v1/_svc/bookmarks/bookmarks" \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"url":"https://example.com","title":"Example"}'
curl "$PLUGGIE_API_URL/api/v1/_svc/bookmarks/bookmarks" -H "authorization: Bearer $TOKEN"
```

Actions: `bookmarks:Create`, `bookmarks:Read`, `bookmarks:Remove`. The service never sees your
token: the gateway checks it and forwards a 60 second signed context instead. Without a valid
context the service answers 401 `E_UNAUTHENTICATED`; without the action, 403 `E_FORBIDDEN`.
Errors always look like `{ "error": "...", "code": "E_..." }`.

## Write your own operation

```ts
const create = defineOperation({
  name: "bookmarks.create",
  summary: "Save a bookmark",
  effect: "change", // read | change | destructive
  action: "bookmarks:Create", // <service>:<Action>, must be in ctx.actions
  http: { method: "POST", path: "/bookmarks" },
  input: z.object({ url: z.url(), title: z.string().min(1) }),
  output: bookmarkSchema,
  handler: (input, ctx) => store.create(ctx.environmentId, input), // always scope by ctx.environmentId
});
```

Add it to `createRegistry(...)` in `src/bookmarks/operations.ts`, then `npm run openapi:update`.
Schema changes go in `src/bookmarks/schema.ts` as a new, higher migration version; never edit a
shipped one. To rename the service, change `SERVICE`, `SCHEMA` and `EXTERNAL_AUDIENCE`.

## Events

A write publishes with `publishEvent(tx, ...)` inside its own transaction, so the event exists
only if the write committed. A relay delivers the outbox to every `EVENT_SUBSCRIBERS` url as
JSON with `X-Pluggie-Signature: t=<unix>,v1=<hex>`, an HMAC-SHA256 of `<t>.<raw body>` keyed by
`EVENT_SIGNING_SECRET`. Delivery is at least once. `POST /events` is the receiving side: it
verifies the signature, records the event id in the inbox and runs your handler in one
transaction, so a redelivery is skipped.

## Vendored vs not

`src/pluggie/` is a copy of Pluggie's service wire contract. Keep it as is and update it by
copying a newer version; it is checked against the platform's own implementation in Pluggie's
CI. Everything else (`src/bookmarks`, `scripts`, Docker files) is yours to change.

## Checks

```bash
npm run check   # npm ci, tests, build (set DATABASE_URL for the Postgres tests)
```

## License

MIT
