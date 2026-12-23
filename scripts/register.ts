import { pathToFileURL } from "node:url";
import { z } from "zod";
import { loadConfig } from "../src/pluggie/config.js";

/** `POST` route of the `services.external.register` operation, under `<PLUGGIE_API_URL>/api/manage/v1`. */
export const REGISTER_PATH = "/apps/{appId}/environments/{env}/external-services";

const registerEnvSchema = z.object({
  PLUGGIE_API_URL: z.url(),
  PLUGGIE_MANAGEMENT_TOKEN: z.string().min(1),
  PLUGGIE_APP_ID: z.string().min(1),
  PLUGGIE_ENVIRONMENT: z.string().min(1),
  /** This service's origin as the gateway reaches it. */
  SERVICE_URL: z.url(),
  SERVICE_ID: z
    .string()
    .regex(/^[a-z][a-z0-9-]{2,30}$/)
    .default("bookmarks"),
  SERVICE_NAME: z.string().min(1).default("Bookmarks"),
  SERVICE_DESCRIPTION: z.string().default("A sample service: save, list and remove bookmarks."),
  SERVICE_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(15_000),
});

export interface RegistrationRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The HTTP request that registers the service; pure, so a test can check it. */
export function registrationRequest(
  env: Record<string, string | undefined> = process.env,
): RegistrationRequest {
  const c = loadConfig(registerEnvSchema, env);
  const path = REGISTER_PATH.replace("{appId}", encodeURIComponent(c.PLUGGIE_APP_ID)).replace(
    "{env}",
    encodeURIComponent(c.PLUGGIE_ENVIRONMENT),
  );
  return {
    url: `${c.PLUGGIE_API_URL.replace(/\/+$/, "")}/api/manage/v1${path}`,
    headers: {
      authorization: `Bearer ${c.PLUGGIE_MANAGEMENT_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: c.SERVICE_ID,
      url: c.SERVICE_URL,
      name: c.SERVICE_NAME,
      description: c.SERVICE_DESCRIPTION,
      timeoutMs: c.SERVICE_TIMEOUT_MS,
    }),
  };
}

async function main(): Promise<void> {
  const req = registrationRequest();
  const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
  const text = await res.text();
  if (!res.ok) throw new Error(`registration refused (${res.status}): ${text}`);
  process.stdout.write(`registered: ${text}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
