#!/usr/bin/env bash
# Generates SQL migrations from each service's Drizzle schema into drizzle/<service>/.
# Run after changing a schema.ts, then commit the new SQL files.
set -euo pipefail
cd "$(dirname "$0")/.."
for svc in registration payments exam scanning scoring lookup notifications; do
  if [ -f "src/services/$svc/schema.ts" ]; then
    npx drizzle-kit generate --dialect=postgresql --schema="src/services/$svc/schema.ts" --out="drizzle/$svc" --name="${1:-change}"
  fi
done
