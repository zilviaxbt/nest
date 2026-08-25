#!/usr/bin/env bash
# Droplet-side activation script, invoked by the GitHub Actions deploy
# workflows: deploy-nest-droplet.sh <staging|prod> <tarball>.
# Install once as ~/deploy-nest-droplet.sh (chmod +x). Owned by Jolric —
# adjust paths/PM2 names to taste; the workflow only depends on the
# two-argument contract.
#
# Layout it maintains (per env):
#   /var/lib/nest/<env>/releases/<timestamp>/   unpacked standalone bundle
#   /var/lib/nest/<env>/current                 symlink to the live release
#   /var/lib/nest/<env>/shared/.env.local       runtime env (from env.*.example)
#   /var/lib/nest/<env>/data/                   JSON stores (NEST_DATA_DIR)
# PM2 apps: nest-staging on :3001, nest-prod on :3000 — nginx maps hostnames.
set -euo pipefail

ENV_NAME="${1:?usage: deploy-nest-droplet.sh <staging|prod> <tarball>}"
TARBALL="${2:?usage: deploy-nest-droplet.sh <staging|prod> <tarball>}"

case "$ENV_NAME" in
  staging) PORT=3001 ;;
  prod)    PORT=3000 ;;
  *) echo "unknown env: $ENV_NAME" >&2; exit 1 ;;
esac

BASE="/var/lib/nest/$ENV_NAME"
RELEASE="$BASE/releases/$(date -u +%Y%m%d-%H%M%S)"
APP="nest-$ENV_NAME"

test -f "$BASE/shared/.env.local" || {
  echo "missing $BASE/shared/.env.local — create it from deploy/droplet/env.$ENV_NAME.example" >&2
  exit 1
}

mkdir -p "$RELEASE" "$BASE/data"
tar -C "$RELEASE" -xzf "$TARBALL"
rm -f "$TARBALL"

# Next loads .env.local from the server's cwd; the symlink keeps one canonical
# copy across releases.
ln -sf "$BASE/shared/.env.local" "$RELEASE/.env.local"
ln -sfn "$RELEASE" "$BASE/current"

if pm2 describe "$APP" >/dev/null 2>&1; then
  PORT=$PORT HOSTNAME=127.0.0.1 pm2 restart "$APP" --update-env
else
  PORT=$PORT HOSTNAME=127.0.0.1 pm2 start "$BASE/current/server.js" --name "$APP"
fi
pm2 save

# Keep the last five releases for instant rollback (pm2 restart after
# re-pointing `current`).
ls -1dt "$BASE"/releases/* | tail -n +6 | xargs -r rm -rf

# Verify SERVED OUTPUT, not process state.
sleep 2
curl -sf -o /dev/null "http://127.0.0.1:$PORT/" || {
  echo "post-deploy check FAILED: nothing serving on :$PORT" >&2
  exit 1
}
echo "DEPLOY_${ENV_NAME^^}_OK $(basename "$RELEASE")"
