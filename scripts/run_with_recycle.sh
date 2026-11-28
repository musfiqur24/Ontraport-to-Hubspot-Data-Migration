#!/bin/sh

# Run a long-lived process and recycle it after a fixed uptime. Docker Compose's
# `restart: unless-stopped` starts a fresh container after this wrapper exits.
# SIGTERM is forwarded first so migration workers can release their leases and
# finish their current database operation safely.

set -u

RECYCLE_AFTER_SECONDS="${PROCESS_RECYCLE_SECONDS:-18000}"
RECYCLE_GRACE_SECONDS="${PROCESS_RECYCLE_GRACE_SECONDS:-120}"

case "$RECYCLE_AFTER_SECONDS" in
  ''|*[!0-9]*)
    echo "PROCESS_RECYCLE_SECONDS must be a positive integer" >&2
    exit 64
    ;;
esac

case "$RECYCLE_GRACE_SECONDS" in
  ''|*[!0-9]*)
    echo "PROCESS_RECYCLE_GRACE_SECONDS must be a positive integer" >&2
    exit 64
    ;;
esac

if [ "$RECYCLE_AFTER_SECONDS" -le 0 ] || [ "$RECYCLE_GRACE_SECONDS" -le 0 ]; then
  echo "Recycle and grace periods must be greater than zero" >&2
  exit 64
fi

if [ "$#" -eq 0 ]; then
  echo "Usage: run_with_recycle.sh command [arguments...]" >&2
  exit 64
fi

child_pid=''
timer_pid=''

stop_child() {
  if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill -TERM "$child_pid" 2>/dev/null || true
  fi
}

handle_container_stop() {
  echo "Container stop requested; forwarding SIGTERM to process $child_pid"
  stop_child
}

trap handle_container_stop TERM INT

"$@" &
child_pid=$!
echo "Started process $child_pid; scheduled recycle in ${RECYCLE_AFTER_SECONDS}s"

(
  sleep "$RECYCLE_AFTER_SECONDS"
  echo "Recycle time reached; requesting graceful shutdown of process $child_pid"
  kill -TERM "$child_pid" 2>/dev/null || exit 0
  sleep "$RECYCLE_GRACE_SECONDS"
  if kill -0 "$child_pid" 2>/dev/null; then
    echo "Grace period expired; force-stopping process $child_pid" >&2
    kill -KILL "$child_pid" 2>/dev/null || true
  fi
) &
timer_pid=$!

child_status=0
while :; do
  wait "$child_pid"
  child_status=$?
  if ! kill -0 "$child_pid" 2>/dev/null; then
    break
  fi
done

kill "$timer_pid" 2>/dev/null || true
wait "$timer_pid" 2>/dev/null || true

echo "Process $child_pid exited with status $child_status; container will restart if its restart policy allows it"
exit "$child_status"
