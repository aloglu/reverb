#!/bin/sh
# The "reverb" command in the container. `docker exec` runs as root, so drop
# to the node user: files that the command makes must stay writable by reverb.
if [ "$(id -u)" = "0" ]; then
  exec su-exec node node /app/apps/server/dist/cli.js "$@"
fi
exec node /app/apps/server/dist/cli.js "$@"
