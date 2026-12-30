# Deployment & Reverse Proxies

reverb runs as a single Docker container (`ghcr.io/aloglu/reverb:latest`). It stores its SQLite database in `/data/reverb.db` and serves both the PWA and API on port `3000`.

## Quick Start

1. Save [docker-compose.yml](../docker-compose.yml) in a folder on your Docker host. Run the following commands from that folder.
2. Generate a 64-character secret and keep a copy in a password manager.

   ```bash
   openssl rand -hex 32
   ```

3. In `docker-compose.yml`, set `REVERB_SECRET` to the generated value and `APP_URL` to the HTTPS address you will use for reverb. For local testing on the same machine, use `http://localhost:3000`.
4. Start the container and find the setup code in the server log.

   ```bash
   docker compose up -d
   docker logs reverb
   ```

5. For HTTPS access, point a [Cloudflare Tunnel](#hosting-behind-cloudflare-tunnel-no-open-ports) or [reverse proxy](#other-reverse-proxies-caddy-nginx-traefik-tailscale-serve) at reverb. Open `APP_URL` in your browser, enter the setup code and register the first admin passkey.
6. In **Settings → Data**, check that automatic backups are on. Keep a [copy on another machine](#copies-on-another-machine-off-site).
7. [Connect your AI agent](mcp.md#connect-an-assistant) to create your first batch of drafts. A hosted agent must be able to reach your server.

## Image Versions

| Tag | What it is |
| --- | --- |
| `latest` | The newest release. |
| `0.2.0`, `0.2` | One release, or the newest release of that series. |

Pushing to `main` runs the tests. Only a version tag publishes a Docker image.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_URL` | Yes (prod) | `http://localhost:3000` | Your exact public HTTPS URL. Used as the single source of truth for Passkey `rpID` and `origin`. |
| `REVERB_SECRET` | Yes | *(none)* | Master secret (at least 32 characters). Generate with `openssl rand -hex 32`. Never written to `/data`. |
| `PORT` | No | `3000` | Internal HTTP port. |
| `DATA_DIR` | No | `/data` | Directory for `reverb.db` and images. |
| `TZ` | No | `UTC` | Time zone, for example `Europe/Berlin`. Automatic backups run after 3 AM in this time zone. |
| `BACKUP_DIR` | No | `<DATA_DIR>/backups` | Directory for backup files. Point it at a second volume to keep backups on another disk. See [Backups](#backups). |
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

The optional [MCP server](mcp.md#client-and-server-details) shares the web port. Route the discovery, authorization and MCP paths through your proxy. A hosted assistant must be able to reach them. No additional inbound port is required.

### Client Addresses and Sign-In Limits

reverb allows 30 sign-in, setup and link requests in 5 minutes from one client address.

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

A backup file that you upload to restore can be much larger, because it holds all images. reverb has no fixed size limit for it, but the server needs free disk space for about three times the backup's size. An upload can take as long as it needs, but if no data arrives for 2 minutes, reverb ends it. Cloudflare refuses uploads larger than 100 MB (free plan). If your backup is larger, open reverb on its local address to restore, or use the [manual restore steps](#restore-by-hand). For Nginx, set `client_max_body_size` higher than your backup size.

## Notifications

Open **Settings → Notifications** on each device where you want alerts. On iPhone, add reverb to the Home Screen and open it there first. On Android, install it from Chrome. Signing out stops future notifications for that session.

- Daily Reminder checks Today at the selected local time. If no cards are due, it skips the reminder.
- Drafts Ready opens the batch. Approval Requests opens the request when the assistant cannot show it in chat.
- On supported devices, the app icon shows the due count. It updates when you use reverb or receive a notification. Android manages notification dots.

Use HTTPS for `APP_URL`. The server uses `REVERB_SECRET` to sign push requests and encrypt stored subscriptions. No extra service or key setup is needed. If you restrict outbound traffic, allow HTTPS to the push services your devices use. These include `web.push.apple.com` for Apple devices and `fcm.googleapis.com` for Chrome. Push messages omit card text and stack names. Backups exclude subscriptions.

## Images from the Web

When an assistant sends image links and the member allows it, the server downloads each image once and keeps its own copy. It opens only public `https` addresses, never an address on your own network. If you restrict outbound traffic, allow HTTPS to the sites that you want images from, or assistants get a reason for each image that could not be downloaded.

## Text to Speech

Members can turn on **Text to Speech** in **Settings → Text to Speech**. Without a server key, each device reads cards aloud with its own built-in English voice.

An administrator can add an OpenRouter API key and choose a speech model in **Settings → Text to Speech** to provide AI voices for everyone on the server. Each person picks their own voice in **Settings → Text to Speech**:

- **What is sent:** When a member plays a card, reverb sends only the visible plain text of that side (with Markdown removed and Cloze blanks omitted on the front) to `openrouter.ai`. The newest 300 recordings stay on the member's device until they sign out. The server does not store audio.
- **Spending limits:** Set a monthly or total spending limit on the key in OpenRouter before saving it in reverb.
- **Security:** reverb encrypts the key with a subkey derived from `REVERB_SECRET`. Only the admin can see its last four characters. Backups exclude the key, and a restore keeps the server’s current key. If you restrict outbound traffic, allow HTTPS to `openrouter.ai`.

## Backups

A reverb backup is one zip file, for example `reverb-backup-20261205-031500-auto.zip`. The end of the name shows the kind: `-auto` (automatic), nothing (made by hand) or `-before-restore`. It holds:

- `reverb.db`: all members, stacks, cards, study history and presets.
- `media/`: the images that the cards use.
- `manifest.json`: the reverb version, the date and the counts.

Backups keep each member’s MCP permission settings. They exclude sign-in sessions, open invite and recovery links, MCP connections, access tokens, pending approvals and active study sessions. After a restore, MCP is off. Check permissions before reconnecting assistants, especially if you restored an older backup.

reverb makes a backup while it runs. It copies the database as it is at one moment, and SQLite checks the copy before reverb keeps it. Before a restore, reverb checks each file in the backup against the size and checksum that the zip file records. Do not copy `reverb.db` by hand while reverb runs: the copy can be incomplete.

### In the App

The admin finds backups in **Settings → Data**:

- **Auto Backups:** Daily (the default), Weekly or Off. reverb makes the backup at 3 AM in the server's time zone (`TZ`, UTC by default). If the server was off at that time, reverb makes it soon after it starts, and the next one again at 3 AM.
- **Keep:** how many backups stay (3, 7, 14 or 30): automatic backups and the backups you download together. reverb removes older ones. The newest automatic backup always stays. The backups that reverb makes before a restore do not count: the 3 newest of those always stay.
- **Saved Backups:** opens the list of saved backups and their kind (Automatic, Made by hand or Before a restore). Each one has a **Download** key.
- **Export:** makes a backup now, and your browser downloads it.
- **Restore:** see [Restore a Backup](#restore-a-backup).

### Keep Backups on Another Disk

By default, backups go to `./data/backups` on the same disk as the data. A backup on the same disk does not protect you from a disk failure. To use a second disk or a NAS, mount it as a second volume and set `BACKUP_DIR`:

```yaml
    environment:
      BACKUP_DIR: /backups
    volumes:
      - ./data:/data
      - /mnt/nas/reverb-backups:/backups
```

### With a Command

```sh
docker exec reverb reverb backup
```

This line has two parts:

- `docker exec reverb` runs a command inside the container named `reverb` (the `container_name` in `docker-compose.yml`).
- `reverb backup` is the command. It makes the same zip file as the app, in `BACKUP_DIR`.

Options:

- `reverb backup /path/in/container`: save the backup to another folder in the container.
- `--keep 7`: after the backup, remove older backups so only the 7 newest stay. The rules are the same as for Keep in the app. The backup folders that older reverb versions made also count, so `--keep` removes them over time.

The automatic backups in the app make a command and a crontab line unnecessary. Use the command for scripts, or before an update.

### Copies on Another Machine (Off-Site)

A fire or a theft can take the server and its disks together. For safety, keep one more copy in another place: a cloud storage service or a machine in another building. This is the "3-2-1" rule: 3 copies, on 2 types of storage, 1 of them off-site.

reverb does not send backups to other places itself. Use [restic](https://restic.net), a standard backup tool. restic encrypts the copies, so the storage service cannot read them. Run these steps on the host (the machine that runs Docker), not in the container.

1. Install restic from your package manager, for example `apt install restic`.
2. Write a long password in a file, for example `/root/.restic-password`. Keep this password in a password manager too. Without it, nobody can open the copies.
3. Make a repository (the place for the copies) one time. Examples:
   - Another machine over SSH: `restic -r sftp:user@other-host:/srv/reverb-restic init`
   - Backblaze B2, S3 and others: see the [restic documentation](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html).
4. Copy the backups folder each night. Add this line to the host's crontab (`crontab -e`). It runs at 4 AM, after reverb's own backup:

   ```sh
   0 4 * * * restic -r sftp:user@other-host:/srv/reverb-restic --password-file /root/.restic-password backup /path/to/data/backups && restic -r sftp:user@other-host:/srv/reverb-restic --password-file /root/.restic-password forget --keep-daily 7 --keep-weekly 8 --prune
   ```

   Use the host path of your backups folder: `./data/backups` next to `docker-compose.yml`, or your `BACKUP_DIR` volume.
5. Test a restore one time: `restic -r ... restore latest --target /tmp/test-restore`. Then upload one of the restored zip files in reverb on a test server, or open it with any zip tool.

### Keep REVERB_SECRET Safe

`REVERB_SECRET` is not in a backup. Keep it in a password manager.

### Restore a Backup

In **Settings → Data**, select **Choose Backup…** and pick a backup zip file. reverb checks the file and shows what is in it: the date, the members, the stacks, the cards, the answers and the images. Nothing changes yet.

Select **Restore This Backup** to continue. Then reverb:

1. waits for current requests to finish. Meanwhile, and until the restore ends, members see "reverb is restoring a backup". This usually takes a few seconds.
2. saves a backup of the current data, named `…-before-restore.zip`. With it you can undo the restore. Keep does not remove it.
3. replaces all data on the server with the data in the backup.
4. signs out everyone. Each member signs in again with their passkey.

Restoring a backup turns off **MCP Server** and keeps the member restrictions from the backup. If you turn it back on in **Settings → Connections**, check **MCP Access** for each member in **Settings → Members → Open → Edit**. [Read-only links](read-only-links.md) are off too. Each member switches on their own.

reverb can restore a backup from the same or an older reverb version. To restore a backup from a newer version, update reverb first.

If the restore fails, reverb puts the old data back. If even that fails, or if the server stops in the middle of the restore (for example, a power failure), the old data stays in a folder named `restore-old-…` in the data folder, and `RESTORE-FAILED.txt` is next to it. reverb then does not start until you follow the steps in that file. So it never starts with an empty or half-restored database.

### Restore by Hand

Use these steps if the app does not start, or if the backup is too large to upload.

1. Stop reverb: `docker compose stop reverb`
2. Move the current data out of the way: `mv data data-old`
3. Unzip the backup as the new data folder: `unzip data-old/backups/reverb-backup-20261205-031500-auto.zip -d data`
4. Start reverb: `docker compose start reverb`

Use the same `REVERB_SECRET` as before. When everything works, you can delete `data-old`.

## Upgrades and rollback

Before upgrading, create and check a backup. Stop writes and save a consistent copy of the full data volume. Keep the matching image and secret separately. Start the new image with a disposable copy first. Check sign-in, a draft with an image, a study schedule and the review count. Refresh old tabs after upgrade.

Allow space for backups, the volume copy, recoverable cards, drafts and images. Backup files include Trash, original expiry dates, draft content and recent activity with undo data. Keep these files private. Removing items permanently does not edit existing backups. Exporting an active stack excludes Trash.

For a rollback, stop the new container. Preserve the failed volume. Start the previous image with its matching pre-upgrade volume and secret. Do not start an old image on a newer database. Changes after the snapshot will be missing. Check sign-in, cards, drafts, media and review counts before reopening access.
