import { z } from "zod";
import { eventSubscribersSchema } from "./events.js";

/** Parses the environment against `schema`; one error lists every bad key. */
export function loadConfig<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const lines = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(env)"}: ${i.message}`);
  throw new Error(`invalid environment:\n${lines.join("\n")}`);
}

const urlList = z
  .string()
  .transform((raw) =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  )
  .pipe(z.array(z.url({ protocol: /^https?$/ })).min(1, "list at least one URL"));

/** What every kit service reads: where its port, database, gateway keys and events come from. */
export const wireEnvSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.string().min(1),
    /** The gateway's public keys, comma separated (`/.well-known/pluggie-external-jwks.json`). */
    KERNEL_JWKS_URL: urlList,
    /** The audience the gateway signs for this service: `pluggie-ext:<id>`. */
    EXTERNAL_AUDIENCE: z.string().regex(/^pluggie-ext:[a-z][a-z0-9-]{2,30}$/, "pluggie-ext:<id>"),
    /** Where this service's events go. Nothing is sent while it is empty. */
    EVENT_SUBSCRIBERS: z
      .string()
      .default("[]")
      .transform((raw, ctx) => {
        try {
          return eventSubscribersSchema.parse(JSON.parse(raw));
        } catch {
          ctx.addIssue({ code: "custom", message: "must be a JSON array of { url, types }" });
          return z.NEVER;
        }
      }),
    /** Signs outgoing events and verifies incoming ones. */
    EVENT_SIGNING_SECRET: z.string().min(16).optional(),
  })
  .refine((env) => env.EVENT_SUBSCRIBERS.length === 0 || env.EVENT_SIGNING_SECRET !== undefined, {
    path: ["EVENT_SIGNING_SECRET"],
    message: "required when EVENT_SUBSCRIBERS is not empty",
  });
export type WireEnv = z.infer<typeof wireEnvSchema>;
