import type { Context, Hono } from "hono";
import { z } from "zod";
import { CONTEXT_HEADER, type ContextVerifier, type TenantContext } from "./context.js";
import { ValidationError, WireError } from "./errors.js";
import { openApiOf, type OpenApiInfo } from "./openapi.js";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * One operation, defined once and served as REST, an MCP tool descriptor and an OpenAPI entry.
 * The input is a zod object built from query, JSON body and path params, so query values
 * arrive as strings: use z.coerce for numbers and booleans.
 */
export interface OperationDef<I extends z.ZodObject, O extends z.ZodType> {
  name: string;
  summary: string;
  /** `runtime` is what customers' apps call; `management` is for the project's operators. */
  surface?: "runtime" | "management";
  effect: "read" | "change" | "destructive";
  http: { method: HttpMethod; path: string };
  input: I;
  output: O;
  /** The `<service>:<Action>` the context's `actions` must hold, matched exactly (else 403). */
  action?: string;
  /** A plan feature the context's `features` must hold (else 402 E_PLAN_REQUIRED). */
  requires?: string;
  /** A narrowed token is refused before the input is read unless this is true. */
  forNarrowedTokens?: boolean;
  handler(input: z.infer<I>, ctx: TenantContext): Promise<z.infer<O>>;
}
export type Operation = OperationDef<z.ZodObject, z.ZodType>;

const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const ACTION = /^[a-z][a-z0-9-]*:[A-Z][A-Za-z0-9]*$/;
const KEY = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

export function defineOperation<I extends z.ZodObject, O extends z.ZodType>(
  def: OperationDef<I, O>,
): OperationDef<I, O> {
  if (!NAME.test(def.name)) {
    throw new Error(`operation name ${JSON.stringify(def.name)} must look like "service.verb"`);
  }
  if (def.action !== undefined && !ACTION.test(def.action)) {
    throw new Error(
      `${def.name}: action ${JSON.stringify(def.action)} must look like "service:Action"`,
    );
  }
  if (def.requires !== undefined && !KEY.test(def.requires)) {
    throw new Error(`${def.name}: requires ${JSON.stringify(def.requires)} must be a dotted key`);
  }
  return def;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

export interface McpTool extends McpToolDescriptor {
  call(args: unknown, ctx: TenantContext): Promise<unknown>;
}

/** What the gateway reads at `GET /.well-known/pluggie-service`. */
export interface ServiceContract {
  service: string;
  operations: {
    name: string;
    summary: string;
    surface: "runtime" | "management";
    effect: "read" | "change" | "destructive";
    method: HttpMethod;
    path: string;
    action?: string;
    requires?: string;
    forNarrowedTokens?: boolean;
    tool: string;
    inputSchema: Record<string, unknown>;
  }[];
}

/** Where the contract is served. It needs no context: it names operations, never data. */
export const CONTRACT_PATH = "/.well-known/pluggie-service";
export const MCP_TOOLS_PATH = "/mcp-tools";

/** An operation's MCP tool name: `bookmarks.create` becomes `bookmarks_create`. */
export const toolName = (operation: string): string => operation.replaceAll(".", "_");

const jsonBody = z.record(z.string(), z.unknown());

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    return jsonBody.parse(JSON.parse(text));
  } catch {
    throw new ValidationError("request body must be a JSON object");
  }
}

/**
 * The cheap refusals the gateway also makes, repeated so the service cannot be reached around
 * them. They run before the input is read: a refused caller learns nothing about the input.
 */
export function admit(op: Operation, ctx: TenantContext): void {
  if (ctx.narrowed && !op.forNarrowedTokens) {
    throw new WireError("E_TOKEN_NARROWED", `${op.name} is not open to a narrowed token`, 403);
  }
  if (op.action !== undefined && !ctx.actions.includes(op.action)) {
    throw new WireError("E_FORBIDDEN", `${op.name} needs ${op.action}`, 403, {
      action: op.action,
    });
  }
  if (op.requires !== undefined && !(ctx.features ?? []).includes(op.requires)) {
    throw new WireError(
      "E_PLAN_REQUIRED",
      `${op.name} needs the plan feature ${op.requires}`,
      402,
      { feature: op.requires },
    );
  }
}

async function run(op: Operation, raw: unknown, ctx: TenantContext): Promise<unknown> {
  const parsed = op.input.safeParse(raw);
  if (!parsed.success) throw new ValidationError("invalid input", parsed.error.issues);
  // Parsing the output also strips fields the contract does not name, so nothing leaks.
  return op.output.parse(await op.handler(parsed.data, ctx));
}

export interface Registry {
  operations: readonly Operation[];
  /** Serves each operation over HTTP to callers that carry the gateway's signed context. */
  mountRest(app: Hono, opts: { verifier: ContextVerifier; now?: () => Date }): void;
  mcpTools(): McpTool[];
  contract(): ServiceContract;
  /** The OpenAPI 3.1 document of these operations. */
  openapi(info: OpenApiInfo): Record<string, unknown>;
}

/** A service's operations. Names must start with the service and be unique, as must routes. */
export function createRegistry(service: string, operations: Operation[]): Registry {
  const names = new Set<string>();
  const routes = new Set<string>();
  for (const op of operations) {
    if (!op.name.startsWith(`${service}.`)) {
      throw new Error(`operation ${op.name} does not belong to service ${service}`);
    }
    const route = `${op.http.method} ${op.http.path}`;
    if (names.has(op.name)) throw new Error(`duplicate operation name ${op.name}`);
    if (routes.has(route)) throw new Error(`duplicate operation route ${route}`);
    if (op.action !== undefined && !op.action.startsWith(`${service}:`)) {
      throw new Error(`${op.name}: action ${op.action} does not belong to service ${service}`);
    }
    names.add(op.name);
    routes.add(route);
  }

  const descriptor = (op: Operation): McpToolDescriptor => ({
    name: toolName(op.name),
    description: op.summary,
    inputSchema: z.toJSONSchema(op.input),
    annotations: {
      readOnlyHint: op.effect === "read",
      destructiveHint: op.effect === "destructive",
    },
  });

  const contract = (): ServiceContract => ({
    service,
    operations: operations.map((op) => ({
      name: op.name,
      summary: op.summary,
      surface: op.surface ?? "runtime",
      effect: op.effect,
      method: op.http.method,
      path: op.http.path,
      ...(op.action !== undefined ? { action: op.action } : {}),
      ...(op.requires !== undefined ? { requires: op.requires } : {}),
      ...(op.forNarrowedTokens ? { forNarrowedTokens: true } : {}),
      tool: toolName(op.name),
      inputSchema: z.toJSONSchema(op.input),
    })),
  });

  return {
    operations,
    mountRest(app, { verifier, now = () => new Date() }) {
      app.get(CONTRACT_PATH, (c) => c.json(contract()));
      app.get(MCP_TOOLS_PATH, (c) => c.json({ tools: operations.map(descriptor) }));
      for (const op of operations) {
        app.on(op.http.method, op.http.path, async (c) => {
          try {
            const token = c.req.header(CONTEXT_HEADER);
            if (!token) throw new WireError("E_UNAUTHENTICATED", `missing ${CONTEXT_HEADER}`, 401);
            const ctx = await verifier.verify(token, now());
            admit(op, ctx);
            const fromRequest =
              op.http.method === "GET" || op.http.method === "DELETE"
                ? c.req.query()
                : await readBody(c);
            return c.json(await run(op, { ...fromRequest, ...c.req.param() }, ctx));
          } catch (err) {
            if (!(err instanceof WireError)) throw err;
            const issues = err instanceof ValidationError ? { issues: err.issues } : {};
            const details = err.details ? { details: err.details } : {};
            return c.json(
              { error: err.message, code: err.code, ...issues, ...details },
              err.status,
            );
          }
        });
      }
    },
    mcpTools: () =>
      operations.map((op) => ({
        ...descriptor(op),
        call: async (args, ctx) => {
          admit(op, ctx);
          return run(op, args, ctx);
        },
      })),
    contract,
    openapi: (info) => openApiOf(service, operations, info),
  };
}
