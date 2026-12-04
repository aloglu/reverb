#!/bin/sh
# Container start. Docker makes a missing host folder (./data) as root, but
# reverb runs as the "node" user. As root, give the data folder to node, then
# run reverb as node. If the container already runs as another user
# (compose "user:"), start reverb as that user and change nothing.
set -e

if [ "$(id -u)" = "0" ]; then
  data="${DATA_DIR:-/data}"
  mkdir -p "$data"
  if ! find "$data" ! -user node -exec chown node:node {} + 2>/dev/null; then
    echo "warning: could not give $data to the node user (uid 1000). If reverb cannot write there, run: chown -R 1000:1000 <your data folder>" >&2
  fi
  exec su-exec node "$@"
fi

exec "$@"
