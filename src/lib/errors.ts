/**
 * One error shape for the whole API:
 *   { error: { code, message, details? } }
 *
 * Anything not thrown as an AppError becomes a 500 with a generic message —
 * internal detail goes to the log, never to the client.
 */
export class AppError extends Error {
  /** Fastify reads statusCode if anything ever bypasses our error handler. */
  public readonly statusCode: number;

  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = status;
  }
}

export const badRequest = (m: string, d?: unknown) => new AppError(400, 'bad_request', m, d);
export const unauthorized = (m = 'Authentication required') => new AppError(401, 'unauthorized', m);
export const forbidden = (m = 'Not permitted') => new AppError(403, 'forbidden', m);
export const notFound = (m = 'Not found') => new AppError(404, 'not_found', m);
export const conflict = (m: string) => new AppError(409, 'conflict', m);
export const tooMany = (m = 'Too many requests') => new AppError(429, 'rate_limited', m);
