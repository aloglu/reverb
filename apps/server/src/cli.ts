#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { loadConfig, type ServerConfig } from './env.js';
import { openDatabase, type ReverbDb } from './db/client.js';
import { users } from './db/schema.js';
import { mintAuthToken } from './auth/tokens.js';
import { createBackup } from './services/backup.js';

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

const USAGE = `Usage:
  reverb recover-admin                 Print a one-time sign-in link for the admin.
  reverb setup-code                    Print the code that first-run setup asks for.
  reverb backup [folder] [--keep N]    Make a backup file (database and images, no AI keys).
                                       Default folder: BACKUP_DIR, or <DATA_DIR>/backups.
                                       --keep N removes older backups so N stay.`;

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'recover-admin') return recoverAdmin();
  if (cmd === 'setup-code') return console.log(loadConfig().setupCode);
  if (cmd === 'backup') return backup(args);
  console.log(USAGE);
  process.exit(cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 1);
}

async function recoverAdmin() {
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

async function backup(args: string[]) {
  let folder: string | undefined;
  let keep: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keep') {
      keep = Number(args[++i]);
      if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep needs a whole number of 1 or more.');
    } else if (!folder) {
      folder = args[i];
    } else {
      throw new Error(USAGE);
    }
  }
  const config = loadConfig();
  if (!fs.existsSync(config.dbPath)) throw new Error(`No database at ${config.dbPath}. Check DATA_DIR.`);
  const handle = openDatabase(config.dbPath);
  try {
    const result = await createBackup(handle, config.dataDir, folder ?? config.backupDir, { keep });
    const c = result.counts;
    console.log(`Backup saved: ${result.file} (${result.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(result.bytes / 1024))} KB` : `${(result.bytes / 1024 / 1024).toFixed(1)} MB`})`);
    console.log(`  ${c.members} members, ${c.stacks} stacks, ${c.cards} cards, ${c.answers} answers, ${c.images} images`);
    if (result.missingMedia > 0) console.log(`  warning: ${result.missingMedia} images were missing from the media folder`);
    if (result.removedOld.length > 0) console.log(`  removed older backups: ${result.removedOld.join(', ')}`);
    console.log('AI keys are not in backups. After a restore on a new server, enter them again.');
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
