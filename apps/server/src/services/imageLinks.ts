import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { detectImageFormat, MAX_MEDIA_BYTES } from '../routes/media.js';
import { NoAddress, pinned, PrivateAddress, publicAddresses } from './publicAddress.js';

const ONE_IMAGE_MS = 10_000;
/** Below the 30 seconds that a restore waits for requests, and below the limits of assistants and proxies. */
const ALL_IMAGES_MS = 25_000;
const AT_ONCE = 4;
/** The images of one call are in memory together. */
const ALL_IMAGES_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/** Why an image could not be used. The assistant reads it and can try another link. */
export class ImageLinkError extends Error {}

/** The normal form of an image link, or null if reverb does not open links like this. */
export function imageLink(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  url.hash = '';
  return url.href;
}

export interface ImageAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Buffer>;
  close: () => void;
}
export type OpenImage = (url: URL, signal: AbortSignal) => Promise<ImageAnswer>;

const openImage: OpenImage = async (url, signal) => {
  const addresses = await publicAddresses(url.hostname, signal);
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: false,
        signal,
        lookup: pinned(addresses),
        headers: {
          // Some sites, such as Wikimedia, refuse a request that does not say what it is.
          'User-Agent': 'reverb flashcards',
          Accept: 'image/png, image/jpeg, image/webp, image/gif',
          'Accept-Encoding': 'identity',
        },
      },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, close: () => res.destroy() }),
    );
    req.on('error', reject);
  });
};

function refused(status: number): string {
  if (status === 404 || status === 410) return `There is nothing at this address (${status}).`;
  if (status === 401 || status === 403) return `The site refused the download (${status}).`;
  if (status === 429) return 'The site limits downloads (429). Try again later or use another site.';
  return `The site did not give the image (${status}).`;
}

async function download(link: string, open: OpenImage, signal: AbortSignal, take: (bytes: number) => void): Promise<Buffer> {
  let url = link;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const answer = await open(new URL(url), signal);
    try {
      const { status, headers } = answer;
      if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
        // Each new address gets the same checks as the first one.
        const next = URL.canParse(headers.location, url) ? imageLink(new URL(headers.location, url).href) : null;
        if (!next) throw new ImageLinkError('The link leads to an address that reverb does not open.');
        url = next;
        continue;
      }
      if (status !== 200) throw new ImageLinkError(refused(status));
      const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (type === 'text/html')
        throw new ImageLinkError('This is a web page, not an image. Use the address of the image file itself.');
      if (type === 'image/svg+xml') throw new ImageLinkError('reverb does not take SVG images. Use a PNG version.');
      const large = () => new ImageLinkError('The image is larger than 5 MB. Use a smaller version.');
      if (Number(headers['content-length']) > MAX_MEDIA_BYTES) throw large();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of answer.body) {
        signal.throwIfAborted();
        size += chunk.length;
        if (size > MAX_MEDIA_BYTES) throw large();
        take(chunk.length);
        chunks.push(chunk);
      }
      const image = Buffer.concat(chunks);
      if (!detectImageFormat(image)) throw new ImageLinkError('This is not a PNG, JPEG, GIF or WebP image.');
      return image;
    } finally {
      answer.close();
    }
  }
  throw new ImageLinkError('The link goes from address to address and never reaches an image.');
}

/** The image at each link, or the reason why there is none. */
export type LoadedImages = Map<string, Buffer | string>;

/**
 * Download images for an assistant. Never call this inside a database
 * transaction: every other request would wait for the slowest site.
 */
export async function loadImages(links: string[], signal?: AbortSignal, open: OpenImage = openImage): Promise<LoadedImages> {
  const loaded: LoadedImages = new Map();
  const waiting = [...new Set(links)];
  const all = AbortSignal.any([AbortSignal.timeout(ALL_IMAGES_MS), ...(signal ? [signal] : [])]);
  let total = 0;
  const take = (bytes: number) => {
    total += bytes;
    if (total > ALL_IMAGES_BYTES) throw new ImageLinkError('The images are too large together. Send fewer in one call.');
  };
  const worker = async () => {
    for (let link = waiting.shift(); link !== undefined; link = waiting.shift()) {
      const limit = AbortSignal.any([all, AbortSignal.timeout(ONE_IMAGE_MS)]);
      try {
        limit.throwIfAborted();
        loaded.set(link, await download(link, open, limit, take));
      } catch (error) {
        loaded.set(
          link,
          error instanceof ImageLinkError
            ? error.message
            : limit.aborted
              ? 'The download took too long. Try again or use another link.'
              : error instanceof NoAddress
                ? 'This site was not found.'
                : error instanceof PrivateAddress
                  ? 'This address is not on the public internet.'
                  : 'The download failed.',
        );
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  signal?.throwIfAborted();
  return loaded;
}
