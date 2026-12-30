import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';

/** The site has no address, or the name server did not answer. */
export class NoAddress extends Error {}
/** The address is on this server or its network. An outsider must never make reverb open it. */
export class PrivateAddress extends Error {}

/** The addresses of a site, or an error if one of them is not on the public internet. */
export async function publicAddresses(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
  const addresses = await Promise.race([
    // A URL has an IPv6 address in brackets.
    lookup(hostname.replace(/^\[|\]$/g, ''), { all: true }),
    new Promise<never>((_, reject) => {
      const stop = () => reject(new NoAddress());
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }),
  ]).catch(() => {
    throw new NoAddress();
  });
  if (!addresses.length) throw new NoAddress();
  if (addresses.some((a) => ipaddr.process(a.address).range() !== 'unicast')) throw new PrivateAddress();
  return addresses;
}

/** Connect only to these addresses. A second lookup could give another, private one. */
export function pinned(addresses: LookupAddress[]): LookupFunction {
  return (_host, opts, cb) => (opts.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family));
}
