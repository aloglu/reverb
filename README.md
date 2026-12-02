# reverb

**reverb** is a self-hosted, open-source flashcard and spaced repetition (SRS) web app (PWA) with optional AI-assisted card drafting.

- **Single Docker container:** Serves both the PWA and REST API from one internal HTTP port (`3000`), backed by SQLite (WAL mode) in `/data`.
- **FSRS scheduling + Free Practice:** Powered by `ts-fsrs`. Supports Basic cards, `{{word}}` Cloze blanks, flip-and-rate recall, typed recall with character diff, and offline review retry on flaky mobile signal.
- **Passkey-only multi-user auth:** No passwords and no SMTP server. First-run setup creates the admin, who invites members with one-time links.
- **100% optional AI drafting:** Supports OpenRouter, OpenAI, Anthropic, and Google Gemini. Keys are encrypted at rest with AES-256-GCM, and generated cards always land in a staging queue before saving.
- **Data portability:** Export and import any stack as JSON or CSV.

---

## Quick Start (Docker Compose)

1. Generate a 64-character hex secret:
   ```bash
   openssl rand -hex 32
   ```

2. Edit `docker-compose.yml` with your public HTTPS URL (`APP_URL`) and the generated `REVERB_SECRET`:
   ```yaml
   services:
     reverb:
       image: ghcr.io/YOUR_GITHUB_USER/reverb:latest
       container_name: reverb
       restart: unless-stopped
       ports:
         - "3000:3000"
       environment:
         APP_URL: https://reverb.example.com
         REVERB_SECRET: <paste-your-64-char-hex-secret>
       volumes:
         - ./data:/data
   ```

3. Start the container:
   ```bash
   docker compose up -d
   ```

4. Open your `APP_URL` over HTTPS to complete **First-Run Setup** and register your admin Passkey.

> **Important:** WebAuthn Passkeys require HTTPS (or `http://localhost` for local testing). `REVERB_SECRET` is never written to `/data`, so backing up `/data` does not expose your decryption key.

---

## Hosting Behind Cloudflare Tunnel (No Open Ports)

1. Run `reverb` on the same Docker network as `cloudflared` (you do not need to publish port `3000` to the host).
2. In Cloudflare Zero Trust → **Networks → Tunnels**, add a **Public Hostname** (for example, `reverb.example.com`) pointing to:
   - **Type:** `HTTP`
   - **URL:** `reverb:3000` (or `localhost:3000` if `cloudflared` runs on the host)
3. Set `APP_URL=https://reverb.example.com` on the `reverb` container and restart it.

Reverse proxies such as **Caddy**, **Nginx**, **Traefik**, and **Tailscale Serve** work the same way: proxy HTTPS traffic to `http://reverb:3000` and set `APP_URL` to your exact HTTPS origin.

---

## Multi-User Onboarding & Recovery

- **Invite a member:** Open **Settings → Server Admin → Invite** to generate a one-time onboarding link (valid for 24 hours).
- **Add another device:** Open **Settings → Account & Passkeys → + Add Device** on any signed-in device.
- **Recover a locked-out member:** Open **Settings → Server Admin** and click **Recovery** next to their name to mint a 1-hour one-time link.
- **Recover a locked-out admin:** Run the built-in CLI inside the container:
  ```bash
  docker exec reverb reverb recover-admin
  ```

---

## Optional AI Card Drafting

reverb works completely without AI. When AI is set to **Disabled**, all AI controls stay hidden.

- **Server Shared Key:** Admins can configure one encrypted server key (OpenRouter, OpenAI, Anthropic, or Google Gemini) in **Settings → Server Admin** and toggle shared-key access per member with monthly USD and token caps.
- **Bring Your Own Key (BYOK):** Any user can add their own encrypted API key in **Settings → AI Generation**.

---

## Local Development

Requires Node.js 24+ (uses built-in `node:sqlite` with zero native C++ addons).

```bash
npm install
export REVERB_SECRET=$(openssl rand -hex 32)
export APP_URL=http://localhost:3000

# Build all workspaces and run tests
npm run build
npm test

# Run the single-port server (serves API + built PWA on http://localhost:3000)
npm run start --workspace=@reverb/server
```
