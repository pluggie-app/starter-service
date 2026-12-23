export type HttpStatus = 400 | 401 | 402 | 403 | 404 | 409 | 422 | 500 | 502 | 503;

/**
 * An error a caller can branch on: `code` is a stable E_* string, the message is for people,
 * `status` is the HTTP status the REST surface answers with.
 */
export class WireError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: HttpStatus = 500,
    readonly details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WireError";
  }
}

/** Input that failed its schema; `issues` are zod's, passed through to the caller. */
export class ValidationError extends WireError {
  constructor(
    message: string,
    readonly issues: readonly unknown[] = [],
  ) {
    super("E_VALIDATION", message, 400);
    this.name = "ValidationError";
  }
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
