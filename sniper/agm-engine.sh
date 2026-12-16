#!/usr/bin/env bash
# agm-engine.sh — AGM sniper engine wrapper.
# Loops all chains sequentially (one agm-sniper.cjs invocation per pass,
# --chain all), sleeping 60s between passes. Single-instance via flock.
# Respects the kill-switch file: creating it stops the engine at the next
# check (the sniper also checks it before every chain/round/tx).
#
# Start:  nohup sniper/agm-engine.sh >/dev/null 2>&1 &
# Stop:   touch ~/workspace/goals/burner-wallet/hidden_files/agm-sniper-KILL
#         (then remove that file before the next start)
# Log:    ~/workspace/goals/burner-wallet/hidden_files/agm-engine.log
# Env:    AGM_ROUNDS (rounds per chain per pass, default 20)
#         AGM_SLEEP  (seconds between passes, default 60)
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HIDDEN="$HOME/workspace/goals/burner-wallet/hidden_files"
KILL_FILE="$HIDDEN/agm-sniper-KILL"
LOG_FILE="$HIDDEN/agm-engine.log"
LOCK_FILE="$HIDDEN/agm-engine.lock"
ROUNDS="${AGM_ROUNDS:-20}"
SLEEP_SECS="${AGM_SLEEP:-60}"

mkdir -p "$HIDDEN"

# Single instance: hold an flock for the life of this process.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) agm-engine already running (flock held), exiting" >>"$LOG_FILE"
  exit 0
fi

SLEEP_PID=""
cleanup() {
  [ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null
  echo "$(date -u +%FT%TZ) agm-engine stopped (signal)" >>"$LOG_FILE"
  exit 0
}
trap cleanup INT TERM

echo "$(date -u +%FT%TZ) agm-engine start pid=$$ rounds=$ROUNDS sleep=$SLEEP_SECS" >>"$LOG_FILE"

while true; do
  if [ -e "$KILL_FILE" ]; then
    echo "$(date -u +%FT%TZ) agm-engine kill-switch present, exiting" >>"$LOG_FILE"
    exit 0
  fi

  echo "$(date -u +%FT%TZ) agm-engine pass start" >>"$LOG_FILE"
  node "$SCRIPT_DIR/agm-sniper.cjs" --chain all --rounds "$ROUNDS" >>"$LOG_FILE" 2>&1
  echo "$(date -u +%FT%TZ) agm-engine pass done exit=$?" >>"$LOG_FILE"

  if [ -e "$KILL_FILE" ]; then
    echo "$(date -u +%FT%TZ) agm-engine kill-switch present, exiting" >>"$LOG_FILE"
    exit 0
  fi

  # Interruptible sleep so SIGTERM/kill-switch stops are prompt.
  sleep "$SLEEP_SECS" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null
  SLEEP_PID=""
done
