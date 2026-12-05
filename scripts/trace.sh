#!/bin/sh
# Follow one trace ID through every service, worker and simulator log, in time order.
#   scripts/trace.sh <trace-id>
# Every HTTP response carries its trace ID in the x-trace-id header, and every
# event and job carries it in its envelope, so one ID shows the whole journey.
set -eu
if [ $# -ne 1 ]; then
  echo "usage: $0 <trace-id>" >&2
  exit 1
fi
docker compose logs --no-color --timestamps 2>/dev/null | grep -F "$1" | sort -k3
