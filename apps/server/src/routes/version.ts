import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { ReverbDb } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

const REPO_SLUG = 'aloglu/reverb';
const RELEASES_URL = `https://github.com/${REPO_SLUG}/releases`;
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;

function readAppVersion(): string {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '../../../../package.json'),
    path.resolve(__dirname, '../../package.json'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    } catch {
      // Try next candidate
    }
  }
  return '0.0.0';
}

export function isNewerVersion(latest: string, current: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false;
}

export const CURRENT_VERSION = readAppVersion();

export function createVersionRoutes(
  db: ReverbDb,
  config: ServerConfig,
  fetchImpl: typeof fetch = fetch,
) {
  const app = new Hono();

  app.get('/', (c) => {
    return c.json({ currentVersion: CURRENT_VERSION, repoUrl: `https://github.com/${REPO_SLUG}` });
  });

  app.get('/check', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    try {
      const res = await fetchImpl(LATEST_RELEASE_API, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `reverb/${CURRENT_VERSION}`,
        },
        signal: AbortSignal.timeout(6000),
      });

      // No release yet: there is nothing to compare with, so do not say "up to date".
      if (res.status === 404) {
        return c.json({
          currentVersion: CURRENT_VERSION,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: RELEASES_URL,
        });
      }

      if (!res.ok) {
        return c.json({ error: 'Could not reach GitHub right now. Try again later.' }, 502);
      }

      const data = (await res.json()) as { tag_name?: string; html_url?: string };
      const latestRaw = (data.tag_name ?? CURRENT_VERSION).replace(/^v/i, '');
      const updateAvailable = isNewerVersion(latestRaw, CURRENT_VERSION);

      return c.json({
        currentVersion: CURRENT_VERSION,
        latestVersion: latestRaw,
        updateAvailable,
        releaseUrl: data.html_url || RELEASES_URL,
      });
    } catch {
      return c.json({ error: 'Could not reach GitHub right now. Try again later.' }, 502);
    }
  });

  return app;
}
