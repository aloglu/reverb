#!/bin/sh
# Start a reverb Docker image and check that it really works.
# Usage: scripts/smoke-test-image.sh <image>   (for example reverb:ci)
set -eu

IMAGE="${1:?Usage: scripts/smoke-test-image.sh <image>}"
NAME="reverb-smoke-$$"
PORT="${SMOKE_PORT:-3999}"

# A host folder that does not exist yet, so Docker makes it as root, as it
# does for "./data" in a new docker compose setup.
HOST_DIR="$(mktemp -d)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run --rm --user 0 --entrypoint rm -v "$HOST_DIR:/x" "$IMAGE" -rf /x/data >/dev/null 2>&1 || true
  rmdir "$HOST_DIR" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1"
  echo "--- container log ---"
  docker logs "$NAME" 2>&1 | tail -30
  exit 1
}

docker run -d --name "$NAME" -p "127.0.0.1:$PORT:3000" -v "$HOST_DIR/data:/data" \
  -e REVERB_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  -e APP_URL="http://localhost:$PORT" \
  "$IMAGE" >/dev/null

# 1. The container becomes healthy (its own HEALTHCHECK).
i=0
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME"; }
[ "$(health)" = "none" ] && fail "image has no HEALTHCHECK"
until [ "$(health)" = "healthy" ]; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && fail "container did not become healthy in 60 s"
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = "true" ] || fail "container stopped"
  sleep 1
done
echo "ok: container is healthy with a data folder made by Docker"

# 2. The app page loads, with its security policy.
headers=$(curl -fsS -D - -o /tmp/reverb-smoke-index.html "http://127.0.0.1:$PORT/") || fail "app page did not load"
grep -q '<div id="root">' /tmp/reverb-smoke-index.html || fail "app page has no root element"
echo "$headers" | grep -qi "^content-security-policy: default-src 'self'" || fail "app page has no CSP header"
echo "ok: app page loads with a CSP"

# 3. The API answers.
curl -fsS "http://127.0.0.1:$PORT/api/auth/status" | grep -q '"initialized":false' || fail "API did not answer"
echo "ok: API answers"

# A new server prints its setup code, and the CLI prints the same one.
code=$(docker exec "$NAME" reverb setup-code) || fail "reverb setup-code failed"
docker logs "$NAME" 2>&1 | grep -q "$code" || fail "the setup code is not in the log"
echo "ok: the setup code is in the log"

# 4. The CLI works inside the container, and the backup is one zip file with a sound database.
docker exec "$NAME" reverb backup --keep 1 | grep -q "Backup saved" || fail "reverb backup failed"
docker exec -w /app "$NAME" sh -c 'node -e "
  (async () => {
    const fs = require(\"node:fs\");
    const yauzl = require(\"yauzl\");
    const { DatabaseSync } = require(\"node:sqlite\");
    const name = fs.readdirSync(\"/data/backups\").find((n) => n.endsWith(\".zip\"));
    const zip = await yauzl.openPromise(\"/data/backups/\" + name, { lazyEntries: true });
    const names = [];
    for await (const entry of zip.eachEntry()) {
      names.push(entry.fileName);
      if (entry.fileName !== \"reverb.db\") continue;
      const stream = await zip.openReadStreamPromise(entry);
      await new Promise((ok, bad) => stream.pipe(fs.createWriteStream(\"/tmp/check.db\")).on(\"finish\", ok).on(\"error\", bad));
    }
    if (!names.includes(\"manifest.json\")) process.exit(1);
    const db = new DatabaseSync(\"/tmp/check.db\", { readOnly: true });
    if (db.prepare(\"PRAGMA integrity_check\").get().integrity_check !== \"ok\") process.exit(1);
  })().catch(() => process.exit(1));
"' || fail "backup file is not valid"
echo "ok: reverb backup makes a valid backup file"


echo "PASS: $IMAGE"
