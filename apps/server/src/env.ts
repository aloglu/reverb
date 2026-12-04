import path from 'node:path';
import { deriveSubkeys, type DerivedKeys } from './services/crypto.js';

export interface ServerConfig {
  port: number;
  appUrl: URL;
  rpId: string;
  origin: string;
  isHttps: boolean;
  dataDir: string;
  dbPath: string;
  keys: DerivedKeys;
  /** Reverse proxies in front of reverb (TRUST_PROXY_HOPS, default 1; 0 = no proxy). Used to find client addresses. */
  trustProxyHops: number;
  /** Largest Anki package to import, in bytes (IMPORT_MAX_MB, default 1024). */
  importMaxBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawSecret = env.REVERB_SECRET?.trim();
  if (!rawSecret || rawSecret.length < 32) {
    throw new Error(
      [
        'Missing or too-short REVERB_SECRET environment variable (minimum 32 characters).',
        'Generate one with:',
        '  openssl rand -hex 32',
        'Then pass it via REVERB_SECRET in your environment or docker-compose.yml.',
      ].join('\n'),
    );
  }

  const rawAppUrl = env.APP_URL?.trim() || 'http://localhost:3000';
  let appUrl: URL;
  try {
    appUrl = new URL(rawAppUrl);
  } catch {
    throw new Error(`Invalid APP_URL value: "${rawAppUrl}". Expected a full URL like https://reverb.example.com`);
  }

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: "${env.PORT}".`);
  }

  const trustProxyHops = Number(env.TRUST_PROXY_HOPS?.trim() || 1);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5) {
    throw new Error(`Invalid TRUST_PROXY_HOPS value: "${env.TRUST_PROXY_HOPS}". Use a whole number from 0 to 5.`);
  }

  const importMaxMb = Number(env.IMPORT_MAX_MB?.trim() || 1024);
  if (!Number.isInteger(importMaxMb) || importMaxMb < 1 || importMaxMb > 20480) {
    throw new Error(`Invalid IMPORT_MAX_MB value: "${env.IMPORT_MAX_MB}". Use a whole number of megabytes from 1 to 20480.`);
  }

  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');
  const dbPath = path.join(dataDir, 'reverb.db');
  const keys = deriveSubkeys(rawSecret);

  return {
    port,
    appUrl,
    rpId: appUrl.hostname,
    origin: appUrl.origin,
    isHttps: appUrl.protocol === 'https:',
    dataDir,
    dbPath,
    keys,
    trustProxyHops,
    importMaxBytes: importMaxMb * 1024 * 1024,
  };
}
