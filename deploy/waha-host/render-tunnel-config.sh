#!/bin/sh
# Writes the tunnel configuration from the template. Holds no secret.
# Usage: render-tunnel-config.sh <tunnel-id> <main-hostname> <bot-hostname> > config.yml
set -eu
[ "$#" -eq 3 ] || { echo "usage: $0 <tunnel-id> <main-hostname> <bot-hostname>" >&2; exit 64; }
for v in "$@"; do
  case "$v" in *[!A-Za-z0-9.-]*|'') echo "invalid value: $v" >&2; exit 64 ;; esac
done
sed -e "s/__TUNNEL_ID__/$1/g" -e "s/__MAIN_HOSTNAME__/$2/g" -e "s/__BOT_HOSTNAME__/$3/g" \
  "$(dirname "$0")/tunnel.config.template.yml"
