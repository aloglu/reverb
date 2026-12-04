# Deployment & Reverse Proxies

reverb runs as a single Docker container (`ghcr.io/aloglu/reverb:latest`). It stores its SQLite database in `/data/reverb.db` and serves both the PWA and API on port `3000`.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_URL` | Yes (prod) | `http://localhost:3000` | Your exact public HTTPS URL. Used as the single source of truth for Passkey `rpID` and `origin`. |
| `REVERB_SECRET` | Yes | *(none)* | Master secret (at least 32 characters). Generate with `openssl rand -hex 32`. Never written to `/data`. |
| `PORT` | No | `3000` | Internal HTTP port. |
| `DATA_DIR` | No | `/data` | Directory for `reverb.db`. |

> **HTTPS requirement:** Browsers require HTTPS (or `http://localhost`) for WebAuthn Passkeys.

## Docker Compose

```yaml
services:
  reverb:
    image: ghcr.io/aloglu/reverb:latest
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

## Hosting Behind Cloudflare Tunnel (No Open Ports)

1. Attach the `reverb` container to the same Docker network as `cloudflared`. You do not need to publish port `3000` on your host.
2. In Cloudflare Zero Trust, open **Networks → Tunnels** and add a **Public Hostname** (for example, `reverb.example.com`):
   - **Type:** `HTTP`
   - **URL:** `reverb:3000` (or `localhost:3000` if `cloudflared` runs directly on the host)
3. Set `APP_URL=https://reverb.example.com` on the `reverb` container and restart it.

## Other Reverse Proxies (Caddy, Nginx, Traefik, Tailscale Serve)

Proxy HTTPS traffic to `http://reverb:3000` and set `APP_URL` to your exact HTTPS origin. reverb automatically sets `Secure` session cookies when `APP_URL` uses `https://` or when `X-Forwarded-Proto: https` is present.

### Client Addresses and Sign-In Limits

reverb allows 30 sign-in, setup and link requests in 5 minutes from one client address. AI drafts are limited to 30 an hour for each user.

To find the client address, reverb uses these rules:

- A connection from a public address is the client. reverb ignores its `X-Forwarded-For` header.
- A connection from a private address (loopback, `10.x`, `172.16–31.x`, `192.168.x`, or Tailscale `100.64–127.x`) is a proxy. reverb uses the right-most public address in `X-Forwarded-For`.

Cloudflare Tunnel, Caddy and Traefik add `X-Forwarded-For` for you. For Nginx, add this line to the `location` block:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

If your proxy does not add the header, all clients share one limit.

## Backups

Back up the `/data` directory (which contains `reverb.db`). Because `REVERB_SECRET` is kept outside `/data`, a leaked backup of `/data` does not expose stored AI API keys. If you lose `REVERB_SECRET`, your flashcards and study history remain intact; you only need to sign in again and re-enter saved AI keys.
