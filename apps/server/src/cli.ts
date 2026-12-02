#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { loadConfig, type ServerConfig } from './env.js';
import { openDatabase, type ReverbDb } from './db/client.js';
import { users } from './db/schema.js';
import { mintAuthToken } from './auth/tokens.js';

export async function mintAdminRecoveryLink(db: ReverbDb, config: ServerConfig) {
  const admins = await db.select().from(users).where(eq(users.role, 'admin')).limit(1);
  if (admins.length === 0) {
    throw new Error('No admin user exists yet. Open the web app to complete first-run setup.');
  }

  return mintAuthToken(db, config, {
    type: 'recovery',
    targetUserId: admins[0].id,
    createdByUserId: null,
  });
}

async function main() {
  const cmd = process.argv[2];
  if (cmd !== 'recover-admin') {
    console.log('Usage: reverb recover-admin');
    process.exit(1);
  }

  const config = loadConfig();
  const handle = openDatabase(config.dbPath);
  try {
    const minted = await mintAdminRecoveryLink(handle.db, config);
    console.log('One-time admin recovery link (valid for 1 hour):');
    console.log(minted.url);
  } finally {
    handle.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
