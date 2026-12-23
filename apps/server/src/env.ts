import path from 'node:path';
import { deriveSetupCode, deriveSubkeys, type DerivedKeys } from './services/crypto.js';

export interface ServerConfig {
  port: number;
  appUrl: URL;
  rpId: string;
  origin: string;
  isHttps: boolean;
  dataDir: string;
  dbPath: string;
  /** Where backups are saved (BACKUP_DIR, default <DATA_DIR>/backups). */
  backupDir: string;
  keys: DerivedKeys;
  /** First-run setup asks for this code (see deriveSetupCode). */
  setupCode: string;
  /** Reverse proxies in front of reverb (TRUST_PROXY_HOPS, default 1; 0 = no proxy). Used to find client addresses. */
  trustProxyHops: number;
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

  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');
  const dbPath = path.join(dataDir, 'reverb.db');
  // Backups can live on another disk (a second volume): BACKUP_DIR. By default, inside the data folder.
  const backupDir = path.resolve(env.BACKUP_DIR?.trim() || path.join(dataDir, 'backups'));
  const keys = deriveSubkeys(rawSecret);

  return {
    port,
    appUrl,
    rpId: appUrl.hostname,
    origin: appUrl.origin,
    isHttps: appUrl.protocol === 'https:',
    dataDir,
    dbPath,
    backupDir,
    keys,
    setupCode: deriveSetupCode(rawSecret),
    trustProxyHops,
  };
}
