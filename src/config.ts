import { loadConfig, wireEnvSchema, type WireEnv } from "./pluggie/index.js";
import { SERVICE } from "./bookmarks/operations.js";

/** The environment, parsed once. The audience must name this service: a mismatch is a typo. */
export function loadServiceConfig(env: Record<string, string | undefined> = process.env): WireEnv {
  const config = loadConfig(wireEnvSchema, env);
  if (config.EXTERNAL_AUDIENCE !== `pluggie-ext:${SERVICE}`) {
    throw new Error(
      `EXTERNAL_AUDIENCE must be pluggie-ext:${SERVICE}, got ${config.EXTERNAL_AUDIENCE}`,
    );
  }
  return config;
}
