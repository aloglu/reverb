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

# 4. The CLI works inside the container, and the backup is a complete database.
docker exec "$NAME" reverb backup --keep 1 | grep -q "Backup saved" || fail "reverb backup failed"
docker exec "$NAME" sh -c 'node -e "
  const { DatabaseSync } = require(\"node:sqlite\");
  const dir = require(\"node:fs\").readdirSync(\"/data/backups\")[0];
  const db = new DatabaseSync(\"/data/backups/\" + dir + \"/reverb.db\", { readOnly: true });
  const r = db.prepare(\"PRAGMA integrity_check\").get();
  if (r.integrity_check !== \"ok\") process.exit(1);
"' || fail "backup database is not valid"
echo "ok: reverb backup makes a valid database"

# 5. Anki packages can be read in the image: zstd (new format), zip, and the SQLite reader.
FIXTURES="$(dirname "$0")/../apps/server/src/services/anki/fixtures"
docker cp "$FIXTURES/fsrs-modern.apkg" "$NAME:/tmp/modern.apkg" >/dev/null
docker cp "$FIXTURES/fsrs-legacy.apkg" "$NAME:/tmp/legacy.apkg" >/dev/null
docker exec -u node -w /app/apps/server "$NAME" node --input-type=module -e '
  import fs from "node:fs";
  import { openAnkiPackage, removeWorkDir } from "./dist/services/anki/reader.js";
  import { planImport } from "./dist/services/anki/convert.js";
  for (const name of ["modern", "legacy"]) {
    const dir = fs.mkdtempSync("/tmp/anki-");
    const pkg = await openAnkiPackage(`/tmp/${name}.apkg`, dir);
    const plan = planImport(pkg.collection, { now: Date.now(), existingKeys: new Set() });
    const image = await pkg.readMedia("pic one.png", 5 * 1024 * 1024);
    pkg.close();
    removeWorkDir(dir);
    if (plan.cards.length !== 16 || !image) process.exit(1);
  }
' || fail "the image cannot read Anki packages"
echo "ok: Anki packages (new and old format) can be read"

echo "PASS: $IMAGE"
