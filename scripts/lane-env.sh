#!/usr/bin/env bash
# Lane env profiles — point THIS lane (workz/Paseo worktree) at a backend
# without touching the committed .env or the workz-managed block.
#
#   scripts/lane-env.sh staging             # live staging backend (env/staging.env)
#   scripts/lane-env.sh local               # shared local dev backend :8000 + local auth
#   scripts/lane-env.sh show [--name]       # the profile block + effective values
#   scripts/lane-env.sh clear               # back to the bare committed .env
#   scripts/lane-env.sh set <name> <note>   # KEY=value lines on stdin → block
#                                           # (scripts/lane-pair.sh writes "paired")
#
# The profile lives in .env.local as a SECOND marked block,
#
#   # >>> wd profile: staging >>>
#   # <note>
#   WODORE_API_HOST=https://hub.stg.wodore.com
#   …
#   # <<< wd profile <<<
#
# outside the workz block — workz rewrites ITS block on every sync, nothing
# inside it survives. quasar.config.ts loads .env.local with dotenv
# `override: true`, so the block wins over the exported process env and the
# committed .env alike. One block per lane: a profile replaces the previous
# one and sets every key it owns (empty values included — WODORE_PUBLIC_API_URL
# resets when leaving staging), so switching staging → local → paired never
# leaves a stale value behind and re-running is idempotent. quasar/vite read
# the file at dev-server start: restart after switching
# (scripts/lane-web.sh stop && scripts/lane-web.sh start).
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_LOCAL=".env.local"
STAGING_ENV="env/staging.env"
END_MARK="# <<< wd profile <<<"
# Every key a profile may own — `show` resolves exactly these.
KEYS=(
  WODORE_API_HOST WODORE_PUBLIC_API_URL WODORE_TILE_SERVER_URL
  WODORE_IMAGOR_URL WODORE_IMAGOR_KEY WODORE_IMAGOR_REPLACE_API_HOST_MEDIA
  WODORE_OICD_ISSUER_URL WODORE_OICD_CLIENT_ID WODORE_OICD_RESOURCE_ID
)

usage() {
  echo "usage: $0 staging|local|show [--name]|clear" >&2
  echo "       $0 set <name> <note>   (KEY=value lines on stdin — used by scripts/lane-pair.sh)" >&2
  exit 2
}
die() {
  echo "lane-env: $*" >&2
  exit 1
}

require_lane() {
  [ -f "$ENV_LOCAL" ] || die "no .env.local — not a lane (workz writes it per lane; the main checkout needs none)"
  grep -q '^# >>> workz managed' "$ENV_LOCAL" || die "no workz managed block in .env.local — not a lane"
}

# The workz block of a file — compared before/after a rewrite to prove it
# was never touched.
workz_block() {
  awk '/^# >>> workz managed/{p=1} p{print} /^# <<< workz managed <<</{p=0}' "$1"
}

profile_name() {
  [ -f "$ENV_LOCAL" ] || return 0
  sed -n 's/^# >>> wd profile: \(.*\) >>>$/\1/p' "$ENV_LOCAL"
}

# The profile name, or "none" (echo always yields a line for sed to work on).
current_name() {
  echo "$(profile_name)" | sed 's/^$/none/'
}

# A start marker without its end marker would make the rewrite swallow the
# rest of the file (the workz block included) — refuse instead.
check_block_intact() {
  local starts ends
  starts="$(grep -c '^# >>> wd profile: ' "$ENV_LOCAL" || true)"
  ends="$(grep -c "^$END_MARK\$" "$ENV_LOCAL" || true)"
  [ "$starts" = "$ends" ] || die "profile block in .env.local is broken ($starts start vs $ends end markers) — fix it by hand"
}

# Install the rewritten file unless the workz block changed.
commit_rewrite() {
  local before="$1" tmp="$2"
  if [ "$before" != "$(workz_block "$tmp")" ]; then
    rm -f "$tmp"
    die "refusing to write: the workz block would change — .env.local left untouched"
  fi
  chmod --reference="$ENV_LOCAL" "$tmp"
  mv "$tmp" "$ENV_LOCAL"
}

# Replace (or append) the profile block; body = KEY=value lines on stdin.
set_block() {
  local name="$1" note="$2" before body tmp
  require_lane
  check_block_intact
  body="$(mktemp)"
  tmp="$(mktemp)"
  # comments and blank lines are dropped — the block carries our own note
  grep -v -e '^[ \t]*#' -e '^[ \t]*$' >"$body" || true
  if [ ! -s "$body" ]; then
    rm -f "$body" "$tmp"
    die "empty profile body — nothing to apply"
  fi
  before="$(workz_block "$ENV_LOCAL")"
  awk -v start="# >>> wd profile: $name >>>" -v note="# $note" -v end="$END_MARK" -v body="$body" '
    /^# >>> wd profile: / { skip = 1; next }
    skip && $0 == end { skip = 0; next }
    skip { next }
    /^[ \t]*$/ { pending++; next }
    { while (pending-- > 0) print ""; pending = 0; print; n++ }
    END {
      if (n) print ""
      print start
      print note
      while ((getline line < body) > 0) print line
      print end
    }' "$ENV_LOCAL" >"$tmp"
  rm -f "$body"
  commit_rewrite "$before" "$tmp"
}

clear_block() {
  local before tmp
  require_lane
  check_block_intact
  before="$(workz_block "$ENV_LOCAL")"
  tmp="$(mktemp)"
  # Blank lines are held back and re-emitted before the next real line, so
  # the separator printed above the block does not survive as a trailing one.
  awk -v end="$END_MARK" '
    /^# >>> wd profile: / { skip = 1; next }
    skip && $0 == end { skip = 0; next }
    skip { next }
    /^[ \t]*$/ { pending++; next }
    { while (pending-- > 0) print ""; pending = 0; print }' "$ENV_LOCAL" >"$tmp"
  commit_rewrite "$before" "$tmp"
}

# Value of KEY as the dev server will read it. quasar.config.ts loads .env
# with dotenv `override: false` but .env.local with `override: true`, so a
# line in .env.local (where the profile block lives) beats even an exported
# variable; process env beats the base .env:
#   .env.local > process env > .env
effective() {
  local key="$1" value
  if [ -f "$ENV_LOCAL" ] && grep -q "^${key}=" "$ENV_LOCAL"; then
    value="$(grep "^${key}=" "$ENV_LOCAL" | tail -n 1 | cut -d= -f2-)"
    printf '%s  (.env.local)' "$value"
    return 0
  fi
  if [ -n "${!key+x}" ]; then
    printf '%s  (process env)' "${!key}"
    return 0
  fi
  if [ -f .env ] && grep -q "^${key}=" .env; then
    printf '%s  (.env)' "$(grep "^${key}=" .env | tail -n 1 | cut -d= -f2-)"
    return 0
  fi
  printf '(unset)'
}

show() {
  local name key
  if [ "${1:-}" = "--name" ]; then
    current_name
    return 0
  fi
  name="$(profile_name)"
  echo "profile: $([ -n "$name" ] && echo "$name" || echo "none — the lane runs on the committed .env (local backend)")"
  if [ -n "$name" ]; then
    awk '/^# >>> wd profile: /{p=1} p{print} /^# <<< wd profile <<</{p=0}' "$ENV_LOCAL" | grep -v '^#'
  fi
  echo "effective (.env.local > process env > .env — quasar.config.ts order):"
  for key in "${KEYS[@]}"; do
    printf '  %-36s %s\n' "$key" "$(effective "$key")"
  done
}

COMMAND="${1:-}"
case "$COMMAND" in
staging)
  [ -f "$STAGING_ENV" ] || die "missing $STAGING_ENV"
  set_block staging "live staging backend — public values of https://stg.wodore.com/env.js; switch: scripts/lane-env.sh staging|local|clear" <"$STAGING_ENV"
  ;;
local)
  set_block local "shared local dev backend :8000 + local auth; switch: scripts/lane-env.sh staging|local|clear" <<'EOF'
WODORE_API_HOST=http://127.0.0.1:8000
WODORE_PUBLIC_API_URL=
WODORE_TILE_SERVER_URL=http://localhost:8075
WODORE_IMAGOR_URL=http://127.0.0.1:8079
WODORE_IMAGOR_KEY=my_key
WODORE_IMAGOR_REPLACE_API_HOST_MEDIA=disabled
WODORE_OICD_ISSUER_URL=http://localhost:8000/oauth/local
WODORE_OICD_CLIENT_ID=wodore-local-dev
WODORE_OICD_RESOURCE_ID=wodore-local-dev
EOF
  ;;
set)
  [ $# -ge 3 ] || usage
  set_block "$2" "$3"
  ;;
show)
  show "${2:-}"
  ;;
clear)
  clear_block
  ;;
*)
  usage
  ;;
esac

case "$COMMAND" in
staging | local | set | clear)
  echo "lane-env: profile '$(current_name)' written to .env.local (workz block untouched)"
  echo "lane-env: restart the dev server to apply — scripts/lane-web.sh stop && scripts/lane-web.sh start"
  ;;
esac
