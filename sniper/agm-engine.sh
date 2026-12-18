#!/usr/bin/env bash
# agm-engine.sh — AGM sniper engine wrapper, PARALLEL mode (2026-12-17,
# agnarez: "No Sequential sniping - do it all together at once").
# One loop per chain, all 7 chains trading simultaneously, each loop
# running agm-sniper.cjs --chain <key> --rounds N then sleeping.
# Per-chain locks in the sniper prevent double-trading a chain; state
# saves merge under a lock so parallel processes never clobber.
# Single-instance via flock. Kill-switch stops everything.
#
# Start:  nohup sniper/agm-engine.sh >/dev/null 2>&1 &
# Stop:   touch ~/workspace/goals/burner-wallet/hidden_files/agm-sniper-KILL
# Log:    ~/workspace/goals/burner-wallet/hidden_files/agm-engine.log
# Env:    AGM_ROUNDS (rounds per chain per pass, default 5)
#         AGM_SLEEP  (seconds between passes per chain, default 10)
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HIDDEN="$HOME/workspace/goals/burner-wallet/hidden_files"
KILL_FILE="$HIDDEN/agm-sniper-KILL"
LOG_FILE="$HIDDEN/agm-engine.log"
LOCK_FILE="$HIDDEN/agm-engine.lock"
ROUNDS="${AGM_ROUNDS:-50}"
SLEEP_SECS="${AGM_SLEEP:-2}"
CHAINS="sepolia base-sepolia arc-testnet robinhood-testnet litvm-testnet dogeos-testnet giwa-sepolia"

mkdir -p "$HIDDEN"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) agm-engine already running (flock held), exiting" >>"$LOG_FILE"
  exit 0
fi

CHILD_PIDS=""
cleanup() {
  # Kill chain loops and their sniper children.
  for p in $CHILD_PIDS; do kill "$p" 2>/dev/null; done
  pkill -P $$ 2>/dev/null
  echo "$(date -u +%FT%TZ) agm-engine stopped (signal)" >>"$LOG_FILE"
  exit 0
}
trap cleanup INT TERM

chain_loop() {
  local chain="$1"
  while true; do
    if [ -e "$KILL_FILE" ]; then return 0; fi
    node "$SCRIPT_DIR/agm-sniper.cjs" --chain "$chain" --rounds "$ROUNDS" >>"$LOG_FILE" 2>&1
    if [ -e "$KILL_FILE" ]; then return 0; fi
    sleep "$SLEEP_SECS"
  done
}

echo "$(date -u +%FT%TZ) agm-engine start pid=$$ PARALLEL chains=7 rounds=$ROUNDS sleep=$SLEEP_SECS" >>"$LOG_FILE"

for chain in $CHAINS; do
  chain_loop "$chain" &
  CHILD_PIDS="$CHILD_PIDS $!"
done

# Supervise: if a chain loop dies (shouldn't — it loops forever), restart
# it. Exit only on kill-switch or signal.
while true; do
  if [ -e "$KILL_FILE" ]; then
    echo "$(date -u +%FT%TZ) agm-engine kill-switch present, exiting" >>"$LOG_FILE"
    cleanup
  fi
  # Reap/restart dead loops.
  NEW_PIDS=""
  set -- $CHILD_PIDS
  i=0
  for chain in $CHAINS; do
    i=$((i + 1))
    pid="${!i:-}"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      NEW_PIDS="$NEW_PIDS $pid"
    else
      echo "$(date -u +%FT%TZ) agm-engine chain loop $chain died, restarting" >>"$LOG_FILE"
      chain_loop "$chain" &
      NEW_PIDS="$NEW_PIDS $!"
    fi
  done
  CHILD_PIDS="$NEW_PIDS"
  sleep 15 &
  wait $! 2>/dev/null
done
