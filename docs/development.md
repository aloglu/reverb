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

### Anki Test Packages

The Anki import tests use packages and expected values that Anki itself made. They are in `apps/server/src/services/anki/fixtures/`. To make them again (for example, for a new Anki version), install Docker and run:

```bash
scripts/anki-fixtures/make.sh
```

The script installs the Anki version named in `scripts/anki-fixtures/Dockerfile` in a container. Then it writes new packages and expected values. Run `npm test` after it.

### Browser Tests

The browser tests in `apps/web/e2e/` drive the real app in Chromium, at a phone size and a desktop size. They start the built server with an empty data folder and sign in with a virtual passkey, so they need no setup and do not touch your data.

```bash
npx playwright install chromium   # once
npm run build                     # the tests use the built app
npm run test:e2e
```

If a test fails, `apps/web/test-results/` has a trace of it. Open it with `npx playwright show-trace <path>/trace.zip`.

## Running Locally

```bash
export REVERB_SECRET=$(openssl rand -hex 32)
export APP_URL=http://localhost:3000

npm run build
npm run start --workspace=@reverb/server
```

Open `http://localhost:3000` in your browser. Passkeys work on `http://localhost` without TLS.
