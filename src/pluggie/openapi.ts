import { z } from "zod";
import type { Operation } from "./registry.js";

export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
  /** Where the service is reached through the gateway, e.g. https://api.pluggie.app/api/v1/_svc/bookmarks. */
  serverUrl?: string;
}

/** The `{ error, code }` envelope every refusal uses. */
const ERROR = {
  type: "object",
  description: "A refusal; `code` is the stable E_* code a client branches on",
  required: ["error", "code"],
  properties: {
    error: { type: "string" },
    code: { type: "string" },
    issues: { type: "array", items: {}, description: "zod issues, for E_VALIDATION" },
    details: { type: "object", description: "Facts about the refusal" },
  },
};

const objectSchema = z.object({
  properties: z.record(z.string(), z.unknown()).prefault({}),
  required: z.array(z.string()).default([]),
});

function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _drop, ...json } = z.toJSONSchema(schema, { io, unrepresentable: "any" });
  return json;
}

/** Hono's `/items/:id` as OpenAPI's `/items/{id}`, with the parameter names. */
function openApiPath(path: string): { path: string; params: string[] } {
  const params = [...path.matchAll(/:(\w+)/g)].flatMap((m) => (m[1] ? [m[1]] : []));
  return { path: path.replace(/:(\w+)/g, "{$1}"), params };
}

const refusal = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

function refusals(op: Operation): Record<string, unknown> {
  const gated = !op.forNarrowedTokens || op.action !== undefined;
  return {
    "400": refusal("E_VALIDATION: the input does not fit the schema"),
    "401": refusal("E_UNAUTHENTICATED: the call did not come through the gateway"),
    ...(op.requires !== undefined
      ? { "402": refusal("E_PLAN_REQUIRED: the plan refuses it") }
      : {}),
    ...(gated ? { "403": refusal("E_FORBIDDEN or E_TOKEN_NARROWED: the token may not") } : {}),
    default: refusal("Any other refusal"),
  };
}

function operationOf(op: Operation): Record<string, unknown> {
  const { properties, required } = objectSchema.parse(jsonSchema(op.input, "input"));
  const { params } = openApiPath(op.http.path);
  const rest = Object.keys(properties).filter((name) => !params.includes(name));
  const inQuery = op.http.method === "GET" || op.http.method === "DELETE";
  const parameters = [
    ...params.map((name) => ({
      name,
      in: "path",
      required: true,
      schema: properties[name] ?? { type: "string" },
    })),
    ...(inQuery
      ? rest.map((name) => ({
          name,
          in: "query",
          required: required.includes(name),
          schema: properties[name],
        }))
      : []),
  ];
  const body = {
    type: "object",
    properties: Object.fromEntries(rest.map((name) => [name, properties[name]])),
    required: required.filter((name) => rest.includes(name)),
  };
  return {
    operationId: op.name,
    summary: op.summary,
    tags: [op.name.split(".")[0]],
    "x-pluggie-effect": op.effect,
    "x-pluggie-surface": op.surface ?? "runtime",
    "x-mcp-tool": op.name.replaceAll(".", "_"),
    ...(op.action !== undefined ? { "x-pluggie-action": op.action } : {}),
    ...(op.requires !== undefined ? { "x-pluggie-requires": op.requires } : {}),
    ...(op.forNarrowedTokens ? { "x-pluggie-for-narrowed-tokens": true } : {}),
    parameters,
    ...(inQuery || rest.length === 0
      ? {}
      : { requestBody: { required: true, content: { "application/json": { schema: body } } } }),
    responses: {
      "200": {
        description: "The answer",
        content: { "application/json": { schema: jsonSchema(op.output, "output") } },
      },
      ...refusals(op),
    },
  };
}

export function openApiOf(
  service: string,
  operations: readonly Operation[],
  info: OpenApiInfo,
): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of operations) {
    const item = (paths[openApiPath(op.http.path).path] ??= {});
    item[op.http.method.toLowerCase()] = operationOf(op);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: info.title,
      version: info.version,
      ...(info.description !== undefined ? { description: info.description } : {}),
    },
    ...(info.serverUrl !== undefined ? { servers: [{ url: info.serverUrl }] } : {}),
    tags: [{ name: service }],
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description: "A Pluggie token; the gateway checks it once and calls the service",
        },
      },
      schemas: { Error: ERROR },
    },
  };
}

/** The document as the text a service commits: stable key order, two-space indent, newline. */
export function openApiText(doc: Record<string, unknown>): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
