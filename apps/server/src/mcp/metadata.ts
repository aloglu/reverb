import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';

export const loopback = ['localhost', '127.0.0.1', '[::1]'];
export const redirect = z
  .string()
  .max(2048)
  .refine((raw) => {
    if (!URL.canParse(raw) || /[\s\\#]/.test(raw) || !/^https?:\/\/[^/@?#]+(?:[/?]|$)/.test(raw)) return false;
    const u = new URL(raw);
    return u.protocol === 'https:' || (u.protocol === 'http:' && loopback.includes(u.hostname));
  });

const methods = z.array(z.string().min(1)).min(1);
const document = z
  .object({
    client_id: z.string(),
    client_name: z.string().trim().min(1).max(100),
    redirect_uris: z.array(redirect).min(1),
    token_endpoint_auth_method: z.string().min(1).optional(),
    token_endpoint_auth_methods_supported: methods.optional(),
    grant_types: methods.default(['authorization_code']),
    response_types: methods.default(['code']),
    client_secret: z.never().optional(),
    client_secret_expires_at: z.never().optional(),
    jwks: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }).optional(),
    jwks_uri: z.url({ protocol: /^https$/ }).optional(),
  })
  .refine((d) => {
    // OAuth Client ID Metadata Document draft 03, sections 5 and 6.
    const single = d.token_endpoint_auth_method;
    const supported = d.token_endpoint_auth_methods_supported ?? [single ?? 'none'];
    return (
      (!single || supported.includes(single)) &&
      supported.includes('none') &&
      !supported.some((m) => m.startsWith('client_secret_')) &&
      !(d.jwks && d.jwks_uri) &&
      !d.jwks?.keys.some((k) => ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some((field) => field in k)) &&
      d.grant_types.includes('authorization_code') &&
      d.response_types.includes('code')
    );
  });
export type Client = z.infer<typeof document>;

export function acceptsRedirect(client: Client, uri: string) {
  if (client.redirect_uris.includes(uri)) return true;
  // RFC 8252 allows a native app to bind a free loopback port.
  const u = new URL(uri);
  if (u.protocol !== 'http:' || !loopback.includes(u.hostname) || !u.port) return false;
  return client.redirect_uris.includes(
    uri.replace(/^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+(?=[/?]|$)/, 'http://$1'),
  );
}

export type MetadataLoader = (url: URL) => Promise<{ body: unknown; maxAge: number }>;
export class Unavailable extends Error {}
export class IdentityMismatch extends Error {}

// Pin DNS results to this TLS request. Do not follow redirects or send credentials.
const fetchMetadata: MetadataLoader = async (url) => {
  const signal = AbortSignal.timeout(4500);
  const addresses = await Promise.race([
    lookup(url.hostname, { all: true }),
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Unavailable()), { once: true }),
    ),
  ]).catch(() => {
    throw new Unavailable();
  });
  if (!addresses.length || addresses.some((a) => ipaddr.process(a.address).range() !== 'unicast')) throw new Error();
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: false,
        headers: { Accept: 'application/json' },
        signal,
        lookup: (_host, opts, cb) =>
          opts.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const type = res.headers['content-type']?.split(';')[0].trim();
        if (status !== 200 || !type || !/^application\/(?:[\w.+-]+\+)?json$/i.test(type)) {
          res.destroy();
          reject(status >= 500 || status === 429 ? new Unavailable() : new Error());
          return;
        }
        const cc = res.headers['cache-control'] ?? '';
        const ttl = Number(cc.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] ?? 60) - Number(res.headers.age ?? 0);
        const maxAge = /no-store|no-cache/i.test(cc) ? 0 : ttl;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 32768) {
            reject(new Error());
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => reject(new Unavailable()));
        res.on('end', () => {
          try {
            resolve({
              body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
              maxAge,
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', () => reject(new Unavailable()));
  });
};

export function clientResolver(load: MetadataLoader = fetchMetadata) {
  const cache = new Map<string, { client: Client; until: number }>();
  return async (id: string) => {
    const url = new URL(id);
    if (
      url.href !== id ||
      !/^https:\/\/[^/@?#]+\//.test(id) ||
      /[\\\s?#]/.test(id) ||
      isIP(url.hostname.replace(/[\[\]]/g, '')) ||
      url.port ||
      url.pathname === '/' ||
      /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(id)
    )
      throw new Error();
    const entry = cache.get(id);
    if (entry && entry.until > Date.now()) return entry.client;
    const { body, maxAge } = await load(url);
    if (body && typeof body === 'object' && 'client_id' in body && body.client_id !== id) throw new IdentityMismatch();
    const client = document.parse(body);
    if (maxAge > 0) {
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(id, { client, until: Date.now() + 1000 * Math.min(maxAge, 300) });
    }
    return client;
  };
}
