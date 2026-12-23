import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-pluggie-signature";
export const DEFAULT_TOLERANCE_SECONDS = 300;

const digest = (secret: string, t: number, body: string): Buffer =>
  createHmac("sha256", secret).update(`${t}.${body}`).digest();

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, the header Pluggie Webhooks sends too. */
export function signBody(secret: string, body: string, nowSeconds?: number): string {
  const t = nowSeconds ?? Math.floor(Date.now() / 1000);
  return `t=${t},v1=${digest(secret, t, body).toString("hex")}`;
}

export type VerifyResult =
  { ok: true; t: number } | { ok: false; reason: "malformed" | "stale" | "mismatch" };

function parseHeader(header: string): { t: number; signatures: Buffer[] } | undefined {
  let t: number | undefined;
  const signatures: Buffer[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d{1,12}$/.test(value)) t = Number(value);
    else if (key === "v1" && /^[0-9a-f]{64}$/.test(value))
      signatures.push(Buffer.from(value, "hex"));
  }
  return t === undefined || signatures.length === 0 ? undefined : { t, signatures };
}

/** Checks the header over the raw body against any of `secrets` (rotation), within the tolerance. */
export function verifySignature(opts: {
  header: string | null | undefined;
  body: string;
  secrets: readonly string[];
  nowSeconds?: number;
  toleranceSeconds?: number;
}): VerifyResult {
  if (opts.secrets.length === 0) throw new Error("verifySignature needs at least one secret");
  const parsed = opts.header ? parseHeader(opts.header) : undefined;
  if (!parsed) return { ok: false, reason: "malformed" };
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.t) > (opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) {
    return { ok: false, reason: "stale" };
  }
  for (const secret of opts.secrets) {
    const expected = digest(secret, parsed.t, opts.body);
    if (parsed.signatures.some((s) => timingSafeEqual(s, expected)))
      return { ok: true, t: parsed.t };
  }
  return { ok: false, reason: "mismatch" };
}
