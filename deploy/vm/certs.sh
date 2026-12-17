#!/usr/bin/env bash
# Obtain or renew the edge certificate via lego v5 (DNS-01 against the zone's
# DNS API — Vercel today; swap the --dns provider if the DNS host ever
# changes) into the compose certs volume, then make Caddy load it.
# Idempotent: `lego run` obtains the first time and renews after, and only
# when the certificate is due (a third of its lifetime left, or earlier if
# the CA's ARI says so) — so the daily timer is a no-op most days.
# Run ON THE VM as root. Wired to a daily systemd timer by provision.sh.
#
# lego v5 takes every flag AFTER the subcommand and has no `renew`/`list`;
# the v4 spelling (`lego --accept-tos … renew`) exits 1 on the pinned image.
# By hand: LEGO_NO_RANDOM_SLEEP=true skips lego's pre-renewal jitter,
# LEGO_RENEW_FORCE=true renews regardless of expiry.
set -euo pipefail
export HOME="${HOME:-/root}"

cd /opt/brain/deploy/compose
DOMAIN="$(grep '^CONSOLE_DOMAIN=' .env | cut -d= -f2-)"
EMAIL="$(grep '^CONSOLE_ACME_EMAIL=' .env | cut -d= -f2-)"
TOKEN="$(grep '^VERCEL_API_TOKEN=' .env | cut -d= -f2-)"
TEAM="$(grep '^VERCEL_TEAM_ID=' .env | cut -d= -f2- || true)"
[ -n "$DOMAIN" ] && [ -n "$EMAIL" ] && [ -n "$TOKEN" ] || {
  echo "certs.sh: CONSOLE_DOMAIN, CONSOLE_ACME_EMAIL, VERCEL_API_TOKEN required in .env" >&2
  exit 2
}

LEGO="goacme/lego@sha256:7cddf252ccf0ec00b71cbd4dcd548fdbc780006b05ae630e5fa4a981353c5728"
VOLUME="brain_certs"
docker volume create "$VOLUME" >/dev/null
CRT="$(docker volume inspect -f '{{.Mountpoint}}' "$VOLUME")/certificates/$DOMAIN.crt"

fingerprint() { [ -f "$CRT" ] && sha256sum "$CRT" | cut -d' ' -f1 || echo none; }
before="$(fingerprint)"

docker run --rm -v "$VOLUME":/certs \
  -e VERCEL_API_TOKEN="$TOKEN" -e VERCEL_TEAM_ID="$TEAM" \
  -e LEGO_NO_RANDOM_SLEEP -e LEGO_RENEW_FORCE \
  "$LEGO" run --accept-tos --path /certs --email "$EMAIL" --dns vercel -d "$DOMAIN"

after="$(fingerprint)"
if [ "$after" = "$before" ]; then
  echo "CERTS-OK $DOMAIN (not due)"
  exit 0
fi

# Caddy holds the certificate in memory, and a plain `caddy reload` is a
# no-op when the Caddyfile is unchanged — --force makes it re-read the files
# (graceful, no dropped connections). Restart is the fallback.
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --force 2>/dev/null ||
  docker compose restart caddy >/dev/null 2>&1 || true
echo "CERTS-OK $DOMAIN (renewed, expires $(openssl x509 -in "$CRT" -noout -enddate | cut -d= -f2))"
