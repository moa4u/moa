#!/bin/sh
# In-container supervisor for git-watch auto-update mode
# (MOA_GIT_WATCH=1, see scripts/docker-entrypoint.sh + docs/DEPLOY.md).
#
# The app runs from a git clone on the persistent volume
# (MOA_REPO_ROOT, default /data/app-repo) instead of the image tree, so:
#   - boot converges the clone to origin/<branch> (git reset --hard is
#     safe here: this tree is generated code, never user state -- the
#     user state lives in MOHO_DATA_DIR outside it);
#   - the git-watch loop verifies every new upstream commit in a
#     throwaway worktree and applies it by ff-merge + app restart;
#   - an applied update survives platform container restarts (the clone
#     and its .git live on the volume; the image tree is ignored).
#
# Process model: this script is PID 1's child-handoff. The app runs as
# a child (pid recorded in MOA_CHILD_PID_FILE, which
# scripts/container-restart.sh signals); a crash or applied update
# relaunches the child without exiting the container.
set -eu

APP_ROOT="${MOHO_ROOT:?MOHO_ROOT must point at the cloned repo in git-watch mode}"
REPO_ROOT="${MOA_REPO_ROOT:-/data/app-repo}"
PID_FILE="${MOA_CHILD_PID_FILE:-/data/tmp/moa-child.pid}"
BRANCH="${MOA_GIT_WATCH_BRANCH:-main}"
UPSTREAM="${MOA_UPSTREAM:?MOA_UPSTREAM=<repo url> is required for MOA_GIT_WATCH=1}"
: "${MOA_GIT_WATCH_RESTART:=[\"/usr/local/bin/moa-container-restart.sh\"]}"
export MOA_GIT_WATCH_RESTART
: "${MOA_GIT_WATCH_HEALTH_URL:=http://127.0.0.1:${MOHO_ADMIN_PORT:-3210}/health}"
export MOA_GIT_WATCH_HEALTH_URL

LOG() { echo "[git-watch-supervisor] $*"; }

cd "$REPO_ROOT"

# Boot convergence: the clone tracks origin/<branch>; untracked build
# artifacts (node_modules, dist, webui) survive the reset.
git fetch --no-tags origin "$BRANCH"
git reset --hard FETCH_HEAD >/dev/null
SHA="$(git rev-parse HEAD)"
LOG "repo at $SHA (upstream $UPSTREAM, branch $BRANCH)"

# Build only when the checked-out sha changed since the last build.
if [ "$(cat .built-sha 2>/dev/null || echo)" != "$SHA" ] || [ ! -f dist/app.js ]; then
  LOG "dependencies + build for $SHA (first boot or new commit)"
  npm ci --no-audit --no-fund
  npm run build
  printf '%s' "$SHA" > .built-sha
  LOG "build done for $SHA"
fi

APP_PID=""
GW_PID=""
shutdown() {
  LOG "shutting down"
  [ -n "$GW_PID" ] && kill "$GW_PID" 2>/dev/null || true
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

start_app() {
  node app.js &
  APP_PID=$!
  printf '%s' "$APP_PID" > "$PID_FILE"
  LOG "app started (pid $APP_PID)"
}
start_app

# The loop restarts both children forever; a crashing app retries with a
# short backoff (the container healthcheck plus the platform's restart
# policy remain the outer bounds for a permanently broken boot).
while :; do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    wait "$APP_PID" 2>/dev/null || true
    LOG "app exited; relaunching in 2s"
    sleep 2
    start_app
  fi
  if [ -z "$GW_PID" ] || ! kill -0 "$GW_PID" 2>/dev/null; then
    [ -n "$GW_PID" ] && wait "$GW_PID" 2>/dev/null || true
    LOG "starting git-watch loop (apply on, restart via container-restart.sh)"
    node dist/git-watch-cli.js --root "$REPO_ROOT" --branch "$BRANCH" --apply --restart-command="$MOA_GIT_WATCH_RESTART" &
    GW_PID=$!
  fi
  sleep 2
done
