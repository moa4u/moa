#!/bin/sh
# git-watch's in-container restart command (MOA_GIT_WATCH_RESTART):
# signal the app child; the container supervisor loop
# (scripts/container-supervisor.sh) relaunches it without exiting the
# container, so the platform never re-images over an applied update.
set -eu
PID_FILE="${MOA_CHILD_PID_FILE:-/data/tmp/moa-child.pid}"
if [ ! -f "$PID_FILE" ]; then
  echo "container-restart: no pid file at $PID_FILE (supervisor not running?)" >&2
  exit 1
fi
PID="$(cat "$PID_FILE")"
if ! kill -0 "$PID" 2>/dev/null; then
  echo "container-restart: app process $PID is already gone; supervisor will relaunch" >&2
  exit 0
fi
kill -TERM "$PID"
echo "container-restart: signalled app process $PID; supervisor relaunches it"
