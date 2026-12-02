# Local Development

reverb uses unified TypeScript with npm workspaces and Node's built-in `node:sqlite` (zero native C++ addons).

## Requirements

- **Node.js 24+** (includes `node:sqlite`)
- **npm 10+**

## Workspace Layout

- `packages/shared` — Shared Zod schemas, TypeScript types, `{{word}}` Cloze parser, and typed-recall character diff.
- `apps/server` — Hono API server, Drizzle ORM + SQLite (WAL), Passkey auth, FSRS scheduler, AI drafting, and CLI (`cli.ts`).
- `apps/web` — React, Vite, Tailwind CSS v4, Warm Paper / Crisp Studio theme tokens, offline review retry queue, and PWA shell.

## Commands

```bash
# Install dependencies
npm install

# Build all workspaces (shared -> web -> server)
npm run build

# Run unit and integration tests
npm test

# Typecheck all workspaces
npm run typecheck
```

## Running Locally

```bash
export REVERB_SECRET=$(openssl rand -hex 32)
export APP_URL=http://localhost:3000

npm run build
npm run start --workspace=@reverb/server
```

Open `http://localhost:3000` in your browser. Passkeys work on `http://localhost` without TLS.
