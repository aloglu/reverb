import net from 'node:net';
import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';

function normalize(ip: string): string {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  return trimmed.startsWith('::ffff:') && net.isIPv4(trimmed.slice(7)) ? trimmed.slice(7) : trimmed;
}

/**
 * True for loopback, private-network, link-local and carrier-grade NAT
 * (Tailscale) addresses: the addresses a reverse proxy or tunnel on the same
 * host or network connects from.
 */
export function isPrivateAddress(ip: string): boolean {
  const a = normalize(ip);
  if (net.isIPv4(a)) {
    const [p, q] = a.split('.').map(Number);
    return (
      p === 10 ||
      p === 127 ||
      (p === 172 && q >= 16 && q <= 31) ||
      (p === 192 && q === 168) ||
      (p === 169 && q === 254) ||
      (p === 100 && q >= 64 && q <= 127)
    );
  }
  if (net.isIPv6(a)) {
    const lower = a.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return false;
}

/**
 * The client's address, for rate limits.
 * - A client that connects directly from a public address: use that address.
 *   Its X-Forwarded-For header is ignored, so it cannot pretend to be someone else.
 * - A connection from a private address is a proxy or tunnel. Each proxy adds
 *   the address it received the request from at the right end of
 *   X-Forwarded-For, so with `proxyHops` proxies in a row, the client is the
 *   entry `proxyHops` places from the right. Entries further left come from
 *   the client and are ignored.
 * - proxyHops 0: no proxy. X-Forwarded-For is never used, so clients on a
 *   private network (LAN, Tailscale) cannot set their own address.
 */
export function clientIp(c: Context, proxyHops = 1): string {
  let socket = '';
  try {
    socket = normalize(getConnInfo(c).remote.address ?? '');
  } catch {
    socket = ''; // In-process test requests have no socket.
  }
  if (proxyHops === 0) return socket || 'unknown';
  if (socket && !isPrivateAddress(socket)) return socket;

  const forwarded = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map(normalize)
    .filter((ip) => ip !== '');
  if (forwarded.length === 0) return socket || 'unknown';
  const entry = forwarded[Math.max(0, forwarded.length - proxyHops)];
  return net.isIP(entry) !== 0 ? entry : socket || 'unknown';
}
