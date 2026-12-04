#!/bin/sh
# Make the Anki test packages with Anki's own Python package (in Docker).
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../apps/server/src/services/anki/fixtures"
mkdir -p "$out"
docker build -q -t reverb-anki-fixtures "$here" >/dev/null
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$here:/work:ro" -v "$out:/out" reverb-anki-fixtures python /work/make_fixtures.py /out
