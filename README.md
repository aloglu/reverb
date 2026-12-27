# reverb

**reverb** is a self-hosted, open-source flashcard and spaced repetition (SRS) web app (PWA). It runs in one Docker container and serves both the web app and API from one HTTP port.

## Key Features

- **Spaced repetition (FSRS):** Schedules each card right before you forget it. Includes Free Practice mode for extra drills without changing your schedule. Daily limits per stack, shared through study options presets.
- **Basic and Cloze cards:** Create front/back cards or fill-in-the-blank cards using `{{word}}` syntax. Study with Flip or Typed recall.
- **Passkey-only accounts:** No passwords and no email server. First-run setup creates the admin, who invites members with one-time links.
- **Card creation** — Choose New Stack on Today. Open a stack with Edit, then choose Add Card. Manual entry works with MCP off.
- **Drafts and Trash** — Review incoming cards in Drafts. Restore deleted cards, stacks and batches from Trash in Settings.
- **Optional MCP server** — Connect an assistant to send drafts, study or manage cards. Permissions apply across your stacks and assistants. MCP is off by default.
- **Learning stats & portability:** Track retention, streak, 7-day forecast, and 4-week activity. Export and import stacks as JSON or CSV.

## Quick Start

1. Generate a 64-character secret:
   ```bash
   openssl rand -hex 32
   ```
2. Update `APP_URL` and `REVERB_SECRET` in [`docker-compose.yml`](docker-compose.yml).
3. Start the container:
   ```bash
   docker compose up -d
   ```
4. Open your HTTPS `APP_URL` in a browser and register the first admin Passkey. Setup asks for a code, so only you can become the admin. The code is in the server log:
   ```bash
   docker logs reverb
   ```
5. In **Settings → Data**, check that automatic backups are on, and plan a copy on another machine. See [Backups](docs/deployment.md#backups).

## Documentation

- [Deployment & Cloudflare Tunnel](docs/deployment.md) — Docker Compose, environment variables, Cloudflare Tunnel, reverse proxies, and backups.
- [Passkeys & Admin Controls](docs/auth-and-admin.md) — First-run setup, multi-device Passkeys, member invites, and admin recovery CLI.
- [Drafts, Trash and connected assistants](docs/mcp.md) — Batch review, recovery, MCP setup, permissions and examples.
- [Moving from AI Assist](docs/ai-generation.md) — Access your existing drafts and connect an assistant.
- [Local Development](docs/development.md) — Workspace layout, build commands, and running tests.

## License

Released under the [MIT License](https://github.com/aloglu/reverb/blob/main/LICENSE).
