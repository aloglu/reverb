import type { IncomingMessage } from 'node:http';
import type { Context } from 'hono';

/**
 * A backup, a restore or a large AI draft can work for minutes and send nothing
 * meanwhile. The 2-minute idle limit of the server (index.ts) must not close
 * the connection under it. It comes back when the answer is sent. (Do not use
 * it while an upload comes in: an upload that stopped must still close.)
 */
export async function noIdleLimit<T>(c: Context, work: () => Promise<T>): Promise<T> {
  const socket = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket;
  if (!socket) return work();
  const limit = socket.timeout ?? 0;
  socket.setTimeout(0);
  try {
    return await work();
  } finally {
    socket.setTimeout(limit);
  }
}
