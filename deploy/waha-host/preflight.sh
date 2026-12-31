#!/bin/sh
# Read-only checks on the target host, before and after start. Changes nothing, prints no file content.
# Usage: sudo RUNNER_USERS="user1 user2" sh preflight.sh [before|after]
phase=${1:-before}
config=${WAHA_CONFIG_DIR:-/etc/waha-host}
fail=0
ok() { echo "OK    $1"; }
ko() { echo "FAIL  $1"; fail=1; }
check() { label=$1; shift; if "$@" >/dev/null 2>&1; then ok "$label"; else ko "$label"; fi; }

check "docker engine" docker info
check "docker compose" docker compose version
check "available memory >= 2500 MB" sh -c '[ "$(free -m | awk "/^Mem:/{print \$7}")" -ge 2500 ]'
check "free disk >= 10 GB" sh -c '[ "$(df --output=avail -BG / | tail -1 | tr -dc 0-9)" -ge 10 ]'
check "firewall active" sh -c 'ufw status | grep -q "Status: active"'
echo "      allowed inbound rules:"; ufw status 2>/dev/null | grep ALLOW | sed 's/^/        /'
for u in ${RUNNER_USERS:?set RUNNER_USERS to the CI runner accounts}; do
  check "runner account $u exists" id "$u"
  if id -nG "$u" 2>/dev/null | grep -qwE 'docker|sudo|adm'; then ko "$u is in docker, sudo or adm"; else ok "$u has no docker/sudo/adm group"; fi
  if sudo -n -l -U "$u" 2>/dev/null | grep -q NOPASSWD; then ko "$u has a sudo rule"; else ok "$u has no sudo rule"; fi
done
for s in auditd crowdsec vector; do check "service $s active" systemctl is-active "$s"; done
check "Falco active" sh -c 'systemctl is-active falco-modern-bpf || systemctl is-active falco'
for f in waha.env waha-bot.env tunnel/credentials.json tunnel/config.yml; do
  if [ ! -f "$config/$f" ]; then ko "missing $config/$f"; continue; fi
  case "$(stat -c %a "$config/$f")" in 400|440|600|640) ok "$f mode" ;; *) ko "$f is too widely readable" ;; esac
done
# Names only: a missing credential makes WAHA generate one and print it in its logs.
for f in waha.env waha-bot.env; do
  for v in WAHA_API_KEY WAHA_DASHBOARD_USERNAME WAHA_DASHBOARD_PASSWORD WHATSAPP_SWAGGER_USERNAME WHATSAPP_SWAGGER_PASSWORD; do
    check "$f sets $v" grep -q "^$v=." "$config/$f"
  done
done

if [ "$phase" = before ]; then
  for p in 3000 3001; do
    if ss -ltnH "sport = :$p" | grep -q .; then ko "port $p already in use"; else ok "port $p free"; fi
  done
else
  for p in 3000 3001; do
    if ss -ltnH "sport = :$p" | awk '{print $4}' | grep -q . && ! ss -ltnH "sport = :$p" | awk '{print $4}' | grep -qv '^127\.0\.0\.1:'
    then ok "port $p on loopback only"; else ko "port $p not listening on loopback only"; fi
  done
  for c in waha-host-waha-1 waha-host-waha-bot-1 waha-host-tunnel-1; do
    check "$c healthy" sh -c "docker inspect -f '{{.State.Health.Status}}' $c | grep -qx healthy"
  done
fi
exit "$fail"
