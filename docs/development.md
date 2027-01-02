# Local Development

reverb uses unified TypeScript with npm workspaces and Node's built-in `node:sqlite` (zero native C++ addons).

## Requirements

- **Node.js 24+** (includes `node:sqlite`)
- **npm 10+**

## Workspace Layout

- `packages/shared` — Shared Zod schemas, TypeScript types, `{{word}}` Cloze parser, and typed-recall character diff.
- `apps/server` — Hono API server, Drizzle ORM + SQLite (WAL), Passkey auth, FSRS scheduler, draft review, MCP, and CLI (`cli.ts`).
- `apps/web` — React, Vite, Tailwind CSS v4, theme tokens (`src/styles/theme.css`, and `glow.css` for the Glow themes), offline review retry queue, and PWA shell.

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

### Browser Tests

The browser tests in `apps/web/e2e/` drive the real app in Chromium, at a phone size and a desktop size. They start the built server with an empty data folder and sign in with a virtual passkey, so they need no setup and do not touch your data.

A test runs at both sizes, unless it has the tag `@once`: then it runs at the phone size only. Use the tag when the layout, the motion, or the keyboard makes no difference to what the test checks. Test what must keep working, not a design choice such as a colour, a font size, or a width.

```bash
npx playwright install chromium   # once
npm run build                     # the tests use the built app
npm run test:e2e
```

To run two parts of the suite side by side, give each its own port and output folder: `E2E_PORT=3132 npx playwright test --shard=1/2 --output=/tmp/e2e-1`.

If a test fails, `apps/web/test-results/` has a trace of it. Open it with `npx playwright show-trace <path>/trace.zip`.

## Running Locally

```bash
export REVERB_SECRET=$(openssl rand -hex 32)
export APP_URL=http://localhost:3000

npm run build
npm run start --workspace=@reverb/server
```

Open `http://localhost:3000` in your browser. Passkeys work on `http://localhost` without TLS. First-run setup asks for the setup code, which the server prints when it starts.

## Releases

Each push to `main` runs the tests and checks the Docker image, but publishes nothing. Only a release tag publishes an image, and it moves `latest` to it:

1. Set the new version in `package.json`, for example `0.2.0`, and commit it.
2. Tag that commit with a signed tag and push the tag: `git tag -s v0.2.0 -m "v0.2.0" && git push origin v0.2.0`. The build stops if the tag and `package.json` differ.
3. Make a GitHub release from the tag. **Check for Updates** in Settings compares the running version with the newest GitHub release.

## Drafts, Trash and MCP tests

Build first. Use a disposable data folder for manual testing. The [operating guide](mcp.md) includes setup, client examples and protocol limits. For a local client use the same origin as the browser and append `/mcp`.

```sh
node --test apps/server/dist/mcp/http.test.js
(cd apps/web && npx playwright test e2e/library.spec.ts e2e/create.spec.ts)
```

The protocol tests use temporary SQLite databases, synthetic accounts and local HTTP requests. They cover client metadata, consent, token rotation, shared permissions, account isolation, tool calls, MCP 2026-07-28 and rejection of older versions, approvals, retries and undo. The browser tests run the built app and supply a local client metadata document in place of the external HTTPS response. With the TypeScript client SDK 2.6.0, use `versionNegotiation: { mode: 'auto' }` to enable modern discovery. No paid assistant account or key is required. Test a real client separately before claiming compatibility.

Keep MCP disabled in fixtures until each test enables it. To check a reverse proxy, verify that unauthenticated discovery identifies the public resource address and a request to the enabled MCP endpoint returns 401 with the metadata challenge. Check that the consent callback returns to the exact registered address.
