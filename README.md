# reverb

**reverb** is a self-hosted, open-source flashcard and spaced repetition (SRS) web app (PWA). It runs in one Docker container and serves both the web app and API from one HTTP port.

## Key Features

- **Spaced repetition (FSRS):** Schedules each card right before you forget it. Includes Free Practice mode for extra drills without changing your schedule. Daily limits and study options presets work as in Anki.
- **Basic and Cloze cards:** Create front/back cards or fill-in-the-blank cards using `{{word}}` syntax. Study with Flip or Typed recall.
- **Passkey-only accounts:** No passwords and no email server. First-run setup creates the admin, who invites members with one-time links.
- **Optional AI drafting:** Draft cards from notes or topics using OpenRouter, OpenAI, Anthropic, or Google Gemini. Every draft lands in a staging queue before saving.
- **Learning stats & portability:** Track retention, streak, 7-day forecast, and 4-week activity. Import Anki packages with their schedules and history. Export and import stacks as JSON or CSV.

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
4. Open your HTTPS `APP_URL` in a browser right away to register the first admin Passkey. *(The first person to open an empty instance becomes the admin—complete setup immediately before sharing your URL publicly.)*
5. Back up your data with `docker exec reverb reverb backup`. See [Backups](docs/deployment.md#backups).

## Documentation

- [Deployment & Cloudflare Tunnel](docs/deployment.md) — Docker Compose, environment variables, Cloudflare Tunnel, reverse proxies, and backups.
- [Passkeys & Admin Controls](docs/auth-and-admin.md) — First-run setup, multi-device Passkeys, member invites, and admin recovery CLI.
- [Optional AI Generation](docs/ai-generation.md) — Providers, AES-256-GCM key encryption, shared keys vs. BYOK, and monthly spend caps.
- [Import from Anki](docs/anki-import.md) — What an Anki package brings over, what changes, and upload size limits.
- [Local Development](docs/development.md) — Workspace layout, build commands, and running tests.

## License

Released under the [MIT License](https://github.com/aloglu/reverb/blob/main/LICENSE).
