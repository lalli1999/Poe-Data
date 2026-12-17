#!/usr/bin/env bash
# Data collector for PoE 2 Helper: runs the castle job and the price job and publishes their files to the `data` branch.
#   bash collector.sh castles   one castle round  (load last castle files -> castles.js -> publish if changed)
#   bash collector.sh prices    one price round   (load last cache + history -> fetch.js (+ history.js) -> publish)
#   bash collector.sh loop      both, on a timer, for LOOP_MINUTES (used by .github/workflows/collector.yml)
#
# Why a loop: GitHub's `schedule` trigger is best effort and often skips runs for hours, so one long job does the
# timing itself and the workflow re-dispatches itself when the loop ends (see collector.yml).
# Each round runs in its own temporary folder (no files leak between rounds) and is wrapped in a time limit; a failed
# round (network, bad data, publish conflict) is logged and the loop just carries on.
#
# Settings (environment, minutes; decimals allowed for tests):
#   LOOP_MINUTES=340  CASTLE_EVERY=15  PRICE_EVERY=60
#   PRICE_MIN_AGE=45  in loop mode the first price round is skipped if the published prices.json is younger than this
#                     (a chained run starting right after the previous one does not ask poe.ninja again early)
#   CASTLE_TIMEOUT=3  PRICE_TIMEOUT=8   hard time limit of one round
# Test hooks: COLLECTOR_CASTLES_CMD / COLLECTOR_PRICES_CMD replace `node castles.js` / `node fetch.js`.
# A loop that ran to its end writes loop_done=true to $GITHUB_OUTPUT (the workflow only chains the next run then).
set -uo pipefail
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export GIT_DIR="$REPO_DIR/.git"          # git (and publish.sh) work on the checkout while rounds run in a temp folder
REPO="${GITHUB_REPOSITORY:-lalli1999/Poe-Data}"
secs() { awk -v m="$1" 'BEGIN { printf "%d", m * 60 }'; }
log() { echo "[$(date -u +%FT%TZ)] $*"; }

# fetches origin/data; exit 0 = fetched, 2 = branch does not exist yet, other = remote unreachable
fetch_data() {
  local rc=0
  git ls-remote --exit-code --heads origin data >/dev/null || rc=$?
  if [ "$rc" = 0 ]; then git fetch -q --depth=1 origin +refs/heads/data:refs/remotes/origin/data || rc=1; fi
  return "$rc"
}
# raw_get <file> <out>: fallback when git cannot reach the branch (0 = got it, 2 = 404, 1 = other failure)
raw_get() {
  local code
  code=$(curl -sSL --max-time 30 --retry 2 -o "$2" -w '%{http_code}' "https://raw.githubusercontent.com/$REPO/data/$1" || echo 000)
  if [ "$code" = 200 ]; then return 0; fi
  rm -f "$2"; [ "$code" = 404 ] && return 2; return 1
}

castles_round() {
  local rc=0
  fetch_data || rc=$?
  if [ "$rc" = 0 ]; then
    git show origin/data:castles.json > castles.prev.json 2>/dev/null || rm -f castles.prev.json
    git show origin/data:castles-history.json > castles-history.prev.json 2>/dev/null || rm -f castles-history.prev.json
    if git cat-file -e origin/data:castle-series.json 2>/dev/null; then
      git show origin/data:castle-series.json > castle-series.prev.json || { rm -f castle-series.prev.json; touch castle-series.skip; }
    fi
  elif [ "$rc" = 2 ]; then
    log "castles: no data branch yet"
  else
    rc=0; raw_get castles-history.json castles-history.prev.json || rc=$?
    if [ "$rc" = 1 ]; then log "castles: could not load the previous castle history: not running this round"; return 1; fi
    raw_get castles.json castles.prev.json || true
    rc=0; raw_get castle-series.json castle-series.prev.json || rc=$?
    [ "$rc" = 1 ] && touch castle-series.skip   # unknown state: keep the published series, do not start a new one
  fi
  export GITHUB_OUTPUT="$PWD/out.txt"; : > out.txt
  ${COLLECTOR_CASTLES_CMD:-node "$REPO_DIR/castles.js"} || return 1
  if grep -q '^changed=true' out.txt; then
    local files="castles.json castles-history.json"
    [ -f castle-series.json ] && files="$files castle-series.json"
    [ -d archive ] && files="$files archive"
    bash "$REPO_DIR/publish.sh" "Castles $(date -u +%FT%TZ)" $files || return 1
  else
    log "castles: nothing new to publish"
  fi
}

prices_round() {
  local rc=0
  fetch_data || rc=$?
  if [ "$rc" = 0 ]; then
    git show origin/data:raw.json > raw.json 2>/dev/null || echo '{}' > raw.json
    git show origin/data:history.json > history.prev.json 2>/dev/null || rm -f history.prev.json
    git archive origin/data archive 2>/dev/null | tar -x 2>/dev/null || true   # histories of earlier leagues (never deleted)
  elif [ "$rc" = 2 ]; then
    echo '{}' > raw.json; log "prices: no data branch yet"
  else
    echo '{}' > raw.json
    rc=0; raw_get history.json history.prev.json || rc=$?
    if [ "$rc" = 1 ]; then log "prices: could not load the previous history: not running this round"; return 1; fi
  fi
  ${COLLECTOR_PRICES_CMD:-node "$REPO_DIR/fetch.js"} || return 1
  local files="prices.json raw.json history.json"
  [ -d archive ] && files="$files archive"
  bash "$REPO_DIR/publish.sh" "Prices $(date -u +%FT%TZ)" $files
}

# round <castles|prices>: one round in a fresh temp folder, with a time limit; never fails the caller in loop mode
round() {
  local kind="$1" limit dir rc=0
  [ "$kind" = castles ] && limit=$(secs "${CASTLE_TIMEOUT:-3}") || limit=$(secs "${PRICE_TIMEOUT:-8}")
  dir=$(mktemp -d)
  log "---- $kind round ----"
  ( cd "$dir" && export -f "${kind}_round" fetch_data raw_get log secs && export REPO_DIR REPO \
      && timeout --kill-after=20 "$limit" bash -c "${kind}_round" ) || rc=$?
  rm -rf "$dir"
  if [ "$rc" = 0 ]; then log "$kind round ok"; else log "::warning::$kind round failed (exit $rc); carrying on"; fi
  return "$rc"
}

# age in seconds of a published file's timestamp field (empty if unknown)
published_age() {
  git show "origin/data:$1" 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      try { const t = Date.parse(JSON.parse(s)[process.argv[1]]); if (isFinite(t)) console.log(Math.round((Date.now() - t) / 1000)); } catch {}
    });' "$2"
}

loop() {
  local start end now next_c next_p ce pe wake
  start=$(date +%s); end=$((start + $(secs "${LOOP_MINUTES:-340}")))
  ce=$(secs "${CASTLE_EVERY:-15}"); pe=$(secs "${PRICE_EVERY:-60}")
  [ "$ce" -ge 1 ] && [ "$pe" -ge 1 ] || { echo "bad intervals"; exit 2; }
  next_c=$start; next_p=$start
  # politeness: if the last published prices are recent (previous chained run), wait until they are PRICE_MIN_AGE old
  fetch_data >/dev/null 2>&1 || true
  local age; age=$(published_age prices.json when)
  local min_age; min_age=$(secs "${PRICE_MIN_AGE:-45}")
  if [ -n "$age" ] && [ "$age" -lt "$min_age" ]; then
    next_p=$((start + min_age - age)); log "prices.json is ${age}s old: first price round in $((next_p - start))s"
  fi
  log "collector loop: ${LOOP_MINUTES:-340} min, castles every ${CASTLE_EVERY:-15} min, prices every ${PRICE_EVERY:-60} min"
  local nc=0 np=0 fc=0 fp=0
  while :; do
    now=$(date +%s)
    [ "$now" -ge "$end" ] && break
    if [ "$now" -ge "$next_c" ]; then
      nc=$((nc + 1)); round castles || fc=$((fc + 1))
      while [ "$next_c" -le "$(date +%s)" ]; do next_c=$((next_c + ce)); done
    fi
    now=$(date +%s); [ "$now" -ge "$end" ] && break
    if [ "$now" -ge "$next_p" ]; then
      np=$((np + 1)); round prices || fp=$((fp + 1))
      while [ "$next_p" -le "$(date +%s)" ]; do next_p=$((next_p + pe)); done
    fi
    now=$(date +%s)
    wake=$next_c; [ "$next_p" -lt "$wake" ] && wake=$next_p; [ "$end" -lt "$wake" ] && wake=$end
    [ "$wake" -gt "$now" ] && sleep $((wake - now))
  done
  log "collector loop done: castle rounds $nc ($fc failed), price rounds $np ($fp failed)"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "Collector loop: castle rounds $nc ($fc failed), price rounds $np ($fp failed)" >> "$GITHUB_STEP_SUMMARY"
  fi
  [ -n "${GITHUB_OUTPUT:-}" ] && echo "loop_done=true" >> "$GITHUB_OUTPUT"
  return 0
}

case "${1:-}" in
  castles|prices) round "$1" ;;
  loop) loop ;;
  *) echo "usage: bash collector.sh castles|prices|loop"; exit 2 ;;
esac
