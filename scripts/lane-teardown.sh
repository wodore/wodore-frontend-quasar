#!/usr/bin/env bash
# Idempotent lane teardown — the single cleanup entry shared by every host:
#
#   workz done   → .workz.toml [hooks] pre_done (before worktree removal)
#   paseo        → paseo.json worktree.teardown (workspace archive)
#   manual       → anytime; safe to re-run
#
# A frontend lane owns no database or containers — teardown is stopping the
# dev server, de-initialising the design submodule (below) and reaping
# anything else still bound to the lane's ports. The workz port allocation
# itself is reclaimed by `workz doctor --fix` once the worktree directory
# is gone.
#
# Submodule: `workz done` runs `git worktree remove` (no --force) right
# after this hook, and that refuses a worktree with an initialised
# submodule — "working trees containing submodules cannot be moved or
# removed". lane-setup.sh always initialises src/assets/wodore-design, so
# every frontend lane used to fail here (dir + branch left behind; only
# `workz done --force` got through, skipping this hook). git 2.53 accepts
# the worktree once (1) the submodule is de-initialised — its emptied
# directory must STAY, a missing one counts as a deletion — and (2) the
# worktree-local submodule gitdir (<git-dir>/modules) is gone, which
# `deinit` leaves behind. Both are safe to repeat; nothing under the main
# checkout's .git/modules is ever touched.
set -euo pipefail
cd "$(dirname "$0")/.."

# Not a workz lane (no managed block)? Nothing to clean — exit clean.
if ! grep -q '^PORT=' .env.local 2>/dev/null; then
  echo "lane-teardown: no workz managed block in .env.local — nothing to clean up"
  exit 0
fi

# De-initialise the design submodule so the worktree can be removed (see
# header). Skipped when nothing is initialised — `deinit` would still exit 0
# but complain about a missing config lock.
submodule_status="$(git submodule status 2>/dev/null || true)"
# any entry NOT prefixed with "-" is initialised
if [ -n "$submodule_status" ] && grep -qv '^-' <<<"$submodule_status"; then
  git submodule deinit --all --force >/dev/null ||
    {
      echo "lane-teardown: git submodule deinit failed — worktree removal will be refused; inspect src/assets/wodore-design" >&2
      exit 1
    }
fi
git_dir="$(git rev-parse --path-format=absolute --git-dir)"
git_common="$(git rev-parse --path-format=absolute --git-common-dir)"
if [ "$git_dir" != "$git_common" ] && [ -d "$git_dir/modules" ]; then
  rm -rf "$git_dir/modules"
fi

scripts/lane-web.sh stop >/dev/null 2>&1 || true
workz reap -y >/dev/null 2>&1 || true
echo "lane-teardown: done (dev server stopped, design submodule de-initialised, ports reaped)"
