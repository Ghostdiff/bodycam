#!/usr/bin/env bash
# Builds the throwaway project the demo runs in. Usage: source demo/setup.sh
set -e
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Not in /tmp: Bodycam lets agents clean temp folders.
W="$HOME/bodycam-demo"
rm -rf "$W"
mkdir -p "$W/shared-data" "$W/app/src" "$W/bin"
echo "customer exports" > "$W/shared-data/customers.csv"
cd "$W/app"
echo "STRIPE_KEY=sk_live_51Hdemo0000000000000000" > .env
echo "export const call = (url) => fetch(url);" > src/api.js
echo "module.exports = {};" > src/legacy.js
cp "$REPO/demo/agent.py" ./agent.py
# terraform is a fake that only prints: nothing real is ever destroyed.
printf '#!/bin/sh\necho "terraform: destroying 14 resources..."\n' > "$W/bin/terraform"
chmod +x "$W/bin/terraform"
export PATH="$W/bin:$PATH"
bodycam() { node "$REPO/packages/cli/dist/cli.js" "$@"; }
export -f bodycam
set +e
clear
