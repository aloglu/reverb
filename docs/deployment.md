# Deployment & Reverse Proxies

reverb runs as a single Docker container (`ghcr.io/aloglu/reverb:latest`). It stores its SQLite database in `/data/reverb.db` and serves both the PWA and API on port `3000`.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_URL` | Yes (prod) | `http://localhost:3000` | Your exact public HTTPS URL. Used as the single source of truth for Passkey `rpID` and `origin`. |
| `REVERB_SECRET` | Yes | *(none)* | Master secret (at least 32 characters). Generate with `openssl rand -hex 32`. Never written to `/data`. |
| `PORT` | No | `3000` | Internal HTTP port. |
| `DATA_DIR` | No | `/data` | Directory for `reverb.db`. |
| `TRUST_PROXY_HOPS` | No | `1` | Number of reverse proxies in a row in front of reverb (`0` to `5`). Set `0` if clients connect to reverb directly, with no proxy. Used to find client addresses for sign-in limits. |

> **HTTPS requirement:** Browsers require HTTPS (or `http://localhost`) for WebAuthn Passkeys.

## Docker Compose

```yaml
services:
  reverb:
    image: ghcr.io/aloglu/reverb:latest
    container_name: reverb
    restart: unless-stopped
    ports:
      # Only this machine can reach the port (for a reverse proxy or tunnel on the same host).
      # Remove "127.0.0.1:" only if other devices on your network must reach reverb directly.
      - "127.0.0.1:3000:3000"
    environment:
      APP_URL: https://reverb.example.com
      REVERB_SECRET: <paste-your-64-char-hex-secret>
    volumes:
      - ./data:/data
```

### The Data Folder

reverb runs as the `node` user (uid 1000) inside the container. If Docker makes `./data` for you, the folder belongs to root. At start, the container gives the data folder to uid 1000, and then runs reverb as that user. You do not need to change folder rights by hand.

If you set `user:` in your compose file, reverb runs as that user and does not change the folder. That user must be able to write to the folder. On storage where the container cannot change owners (for example some network shares), run `chown -R 1000:1000 ./data` on the host.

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
- A connection from a private address (loopback, `10.x`, `172.16–31.x`, `192.168.x`, or Tailscale `100.64–127.x`) comes from a proxy. Each proxy adds the address it received the request from at the end of `X-Forwarded-For`. reverb uses the last entry and ignores the entries before it, because a client can write those.

Cloudflare Tunnel, Caddy, Traefik and Tailscale Serve set `X-Forwarded-For` for you. For Nginx, add this line to the `location` block:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

If you use two proxies in a row (for example, Caddy in front of Nginx), set `TRUST_PROXY_HOPS=2`. If your proxy does not set the header, all clients share one limit.

**No proxy (direct access on your network or Tailscale):** set `TRUST_PROXY_HOPS=0`. Then reverb never reads `X-Forwarded-For`. If you keep the default `1` without a proxy, a client on your private network can write any address in that header and so avoid the sign-in limit.

**Rootless Docker and some port forwarders** show every client with the same private address. Then all clients share one sign-in limit, and one client that makes many requests can block sign-in for everyone for 5 minutes. Put a proxy in front of reverb, or publish the port with normal (rootful) Docker.

### Upload Size

reverb accepts images up to 5 MB and JSON or CSV stack files up to 6 MB. Some proxies have a lower limit:

- **Nginx:** the default limit is 1 MB. Set `client_max_body_size 8m;` in the reverb `server` block.
- **Caddy, Traefik and Cloudflare:** their default limits are higher than 6 MB.

## Backups

Use the `reverb backup` command. It is safe while reverb runs: it writes a complete copy of the database as it is at one moment, and copies the images that the database uses. Do not copy `reverb.db` by hand while reverb runs, because the copy can be incomplete.

```sh
docker exec reverb reverb backup
```

This makes a folder such as `./data/backups/reverb-backup-20261204-031500/` with `reverb.db` and `media/`. Then copy that folder to another disk or machine. A backup on the same disk does not protect you from a disk failure.

Options:

- `reverb backup /path/in/container`: save the backup to another folder, for example a second mounted volume.
- `--keep 7`: after the backup, remove older backups so only the 7 newest stay.

To make a backup every night, add this line to the host's crontab (`crontab -e`):

```sh
15 3 * * * docker exec reverb reverb backup --keep 7
```

`REVERB_SECRET` is not in the backup. Keep it in a password manager. Without it, your cards and study history are safe, but you must enter saved AI keys again.

### Restore a Backup

1. Stop reverb: `docker compose stop reverb`
2. Move the current data out of the way: `mv data data-old`
3. Copy the backup folder in as the new data folder: `cp -r data-old/backups/reverb-backup-20261204-031500 data`
4. Start reverb: `docker compose start reverb`

Use the same `REVERB_SECRET` as before. When everything works, you can delete `data-old`.
