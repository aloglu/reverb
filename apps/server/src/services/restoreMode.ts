import type { MiddlewareHandler } from 'hono';

/**
 * Restore mode: while a restore replaces the data, the server answers every
 * other API request with 503. Before the restore starts, the requests that
 * run already finish, so no request reads one database and writes the other,
 * and no answer that a member saves gets lost between the safety backup and
 * the swap.
 */

const RESTORE_PATH = /^\/api\/backups\/restore\//;
const DRAIN_LIMIT_MS = 30_000;

let restoring = false;
let running = 0;
let onIdle: (() => void) | null = null;

export class RestoreBusyError extends Error {}

export function isRestoring(): boolean {
  return restoring;
}

/** Count the API requests that run; refuse new ones in restore mode. */
export const restoreGate: MiddlewareHandler = async (c, next) => {
  // The restore request itself, and the health check (it only reads), pass.
  if (RESTORE_PATH.test(c.req.path) || c.req.path === '/api/health') return next();
  if (restoring) {
    c.header('Retry-After', '10');
    return c.json({ error: 'reverb is restoring a backup. Try again in a moment.' }, 503);
  }
  // AI requests wait for the provider, often longer than the 30 s limit, and
  // only add one usage row at the end. A restore does not wait for them.
  if (c.req.path.startsWith('/api/ai/')) return next();
  running++;
  try {
    await next();
  } finally {
    running--;
    if (running === 0) onIdle?.();
  }
};

/**
 * Run `fn` in restore mode: new requests get 503, and `fn` starts when the
 * requests that run now have finished. If they do not finish in 30 seconds,
 * restore mode ends and RestoreBusyError is thrown; nothing changed.
 */
export async function inRestoreMode<T>(fn: () => Promise<T>, drainLimitMs = DRAIN_LIMIT_MS): Promise<T> {
  restoring = true;
  try {
    if (running > 0) {
      const drained = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), drainLimitMs);
        onIdle = () => {
          clearTimeout(t);
          resolve(true);
        };
      });
      onIdle = null;
      if (!drained) throw new RestoreBusyError('Some requests did not finish. Try the restore again in a moment.');
    }
    return await fn();
  } finally {
    onIdle = null;
    restoring = false;
  }
}
