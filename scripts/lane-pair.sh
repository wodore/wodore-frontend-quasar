#!/usr/bin/env bash
# Pair THIS frontend lane with a backend lane on the same machine.
#
#   scripts/lane-pair.sh <backend-port> [--martin-port N] [--frontend-port N] [--gen-api] [--force]
#
#   backend-port     PORT in the backend lane's .env.local (workz block, 3400+)
#   --martin-port    tile server: the backend lane's PORT_END — only if
#                    `scripts/lane-martin.sh start` was run there — else the
#                    shared tile-router (default 8075)
#   --frontend-port  this lane's dev-server port, for the printed backend-side
#                    steps (default: PORT from this lane's .env.local)
#   --gen-api        also regenerate src/clients from the lane's OpenAPI schema
#   --force          write the profile although nothing listens on backend-port
#
# Writes the `wd profile: paired` block into .env.local through
# scripts/lane-env.sh (outside the workz block, replacing any other
# profile): API host, local OIDC issuer/client/resource, tiles, imagor.
# imagor is shared only (backend main checkout, :8079). The backend side is
# two steps, printed with the real ports — run them in the backend lane, then
# restart this lane's dev server.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_LOCAL=".env.local"
IMAGOR_URL="http://127.0.0.1:8079" # shared imagor (backend main checkout)
IMAGOR_KEY="my_key"
DEFAULT_MARTIN_PORT=8075 # shared tile-router

usage() {
  echo "usage: $0 <backend-port> [--martin-port N] [--frontend-port N] [--gen-api] [--force]" >&2
  exit 2
}
die() {
  echo "lane-pair: $*" >&2
  exit 1
}
valid_port() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
# ss sees every listener (also other users' — a backend lane or a docker
# proxy); lsof -i only own sockets, so it is the fallback.
listening() {
  if command -v ss >/dev/null 2>&1; then
    [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]
  else
    lsof -t -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  fi
}

BE_PORT=""
MARTIN_PORT="$DEFAULT_MARTIN_PORT"
FE_PORT=""
GEN_API=false
FORCE=false

while [ $# -gt 0 ]; do
  case "$1" in
  --martin-port | --frontend-port)
    [ $# -ge 2 ] || usage
    case "$1" in
    --martin-port) MARTIN_PORT="$2" ;;
    --frontend-port) FE_PORT="$2" ;;
    esac
    shift 2
    ;;
  --gen-api)
    GEN_API=true
    shift
    ;;
  --force)
    FORCE=true
    shift
    ;;
  -*)
    usage
    ;;
  *)
    [ -z "$BE_PORT" ] || usage
    BE_PORT="$1"
    shift
    ;;
  esac
done
[ -n "$BE_PORT" ] || usage
valid_port "$BE_PORT" || die "backend port must be 1-65535, got '$BE_PORT'"
valid_port "$MARTIN_PORT" || die "--martin-port must be 1-65535, got '$MARTIN_PORT'"

if [ -z "$FE_PORT" ]; then
  if [ ! -f "$ENV_LOCAL" ] || ! grep -q '^# >>> workz managed' "$ENV_LOCAL"; then
    die "not a lane (no workz block in .env.local) — run from a worktree, or pass --frontend-port"
  fi
  FE_PORT="$(sed -n 's/^PORT=//p' "$ENV_LOCAL")"
  [ -n "$FE_PORT" ] || die "no PORT in the workz block of .env.local"
fi
valid_port "$FE_PORT" || die "--frontend-port must be 1-65535, got '$FE_PORT'"

# A profile pointing at a dead port is a silent black screen — insist on a
# listener unless told otherwise.
if ! listening "$BE_PORT"; then
  if [ "$FORCE" = true ]; then
    echo "lane-pair: nothing listens on :$BE_PORT — writing the profile anyway (--force)" >&2
  else
    die "nothing listens on :$BE_PORT — start the backend lane's dev server first (its scripts/lane-run.sh), or pass --force"
  fi
fi
if [ "$GEN_API" = true ] && ! listening "$BE_PORT"; then
  die "--gen-api needs the backend up on :$BE_PORT (nothing listens)"
fi
if [ "$FORCE" != true ] && ! listening "$MARTIN_PORT"; then
  echo "lane-pair: note — nothing listens on :$MARTIN_PORT (martin/tiles); map tiles 404 until the tile server is up" >&2
fi

scripts/lane-env.sh set paired "backend lane :$BE_PORT, martin :$MARTIN_PORT — scripts/lane-pair.sh $BE_PORT --martin-port $MARTIN_PORT (switch: scripts/lane-env.sh staging|local|clear)" <<EOF
WODORE_API_HOST=http://127.0.0.1:$BE_PORT
WODORE_PUBLIC_API_URL=
WODORE_TILE_SERVER_URL=http://localhost:$MARTIN_PORT
WODORE_IMAGOR_URL=$IMAGOR_URL
WODORE_IMAGOR_KEY=$IMAGOR_KEY
WODORE_IMAGOR_REPLACE_API_HOST_MEDIA=disabled
WODORE_OICD_ISSUER_URL=http://localhost:$BE_PORT/oauth/local
WODORE_OICD_CLIENT_ID=wodore-local-dev
WODORE_OICD_RESOURCE_ID=wodore-local-dev
EOF

cat <<EOF

Backend side — in the backend lane (the checkout whose .env.local has PORT=$BE_PORT),
both OUTSIDE the workz block of its .env.local:

  1. FRONTEND_DOMAIN=http://localhost:$FE_PORT

  2. LOCAL_AUTH_REDIRECT_URIS=http://localhost:$FE_PORT/auth/signin-callback \\
       scripts/lane-run.sh .venv/bin/python manage.py local_auth_users
     (redirect URIs are stored per lane DB — rerun after a DB re-clone)

Then restart this lane's dev server and log in at http://localhost:$FE_PORT.
The local dev backend's CORS accepts localhost:* and dev-vm:* — a Tailscale visit
(http://dev-vm:$FE_PORT) loads, but its callback must be registered like step 2.
EOF

if [ "$GEN_API" = true ]; then
  echo
  echo "lane-pair: regenerating src/clients from http://127.0.0.1:$BE_PORT/v1/openapi.json"
  node scripts/gen-api.mjs --base "http://127.0.0.1:$BE_PORT"
  echo "lane-pair: src/clients/wodore_v1.d.ts + apiVersion.ts now follow the LANE's schema —"
  echo "lane-pair: 'git checkout -- src/clients' before committing if this lane is not about the API contract"
fi
