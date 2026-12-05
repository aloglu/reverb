#!/bin/sh
# Container start. Docker makes a missing host folder (./data) as root, but
# reverb runs as the "node" user. As root, give the data and backup folders to node, then
# run reverb as node. If the container already runs as another user
# (compose "user:"), start reverb as that user and change nothing.
set -e

if [ "$(id -u)" = "0" ]; then
  # The data folder, and the backup folder when BACKUP_DIR names another volume.
  for dir in "${DATA_DIR:-/data}" ${BACKUP_DIR:+"$BACKUP_DIR"}; do
    mkdir -p "$dir"
    if ! find "$dir" ! -user node -exec chown node:node {} + 2>/dev/null; then
      echo "warning: could not give $dir to the node user (uid 1000). If reverb cannot write there, run: chown -R 1000:1000 <that folder>" >&2
    fi
  done
  exec su-exec node "$@"
fi

exec "$@"
