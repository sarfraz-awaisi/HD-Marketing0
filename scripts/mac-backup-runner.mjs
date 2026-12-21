// The Mac backup runner (~/.hd-crm/bin/run-backup.sh), written by
// install-mac-backup.mjs. Kept here so it can be tested with stand-in tools.
// caffeinate, pause and healthPause exist only for tests.
export function runnerScript({
  node,
  toolDirs,
  at,
  caffeinate = "/usr/bin/caffeinate",
  pause = 60,
  healthPause = 30,
}) {
  const path = [
    ...new Set([node.slice(0, node.lastIndexOf("/")), ...toolDirs]),
  ];
  return `#!/bin/bash
# HD Marketing CRM backup: database, then uploaded files. launchd starts this
# at login, every hour and at ${at}. Each part runs only when it is due: once
# a day after ${at}, or whenever its last success is over 24 hours old (the
# Mac was off or offline). Waking from sleep can start this before Wi-Fi is
# back, so it waits for Supabase and retries before giving up until next hour.
# HD_CRM_BACKUP_FORCE=1 runs both parts now, whatever their last success.
set -uo pipefail
umask 077
# Homebrew's libpq is not linked into the usual PATH, so name the tools here.
export PATH="${path.join(":")}"
dir="$HOME/.hd-crm"
# One run at a time. The lock records this run's process ID and start time;
# it is replaced only when over three hours old AND that process is gone, so
# a long run, or one paused while the Mac slept, keeps its lock.
lock="$dir/run.lock"
started_at() { ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //;s/ $//'; }
holder_alive() {
  local pid started
  read -r pid started < "$lock/holder" 2>/dev/null || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] && [ -n "$started" ] && [ "$(started_at "$pid")" = "$started" ]
}
if ! mkdir "$lock" 2>/dev/null; then
  [ -n "$(find "$lock" -maxdepth 0 -mmin +180 2>/dev/null)" ] || exit 0
  holder_alive && exit 0
  # Renaming is atomic: if two runs find the same stale lock, only one wins.
  mv "$lock" "$lock.stale.$$" 2>/dev/null || exit 0
  rm -rf "$lock.stale.$$"
  mkdir "$lock" 2>/dev/null || exit 0
fi
echo "$$ $(started_at $$)" > "$lock/holder"
trap 'rm -rf "$lock"' EXIT
now=$(date +%s)
cutoff=$(date -j -f "%Y-%m-%d %H:%M:%S" "$(date +%Y-%m-%d) ${at}:00" +%s)
# A success in the three hours before ${at} already is that day's backup (a
# catch-up run at 21:05 must not be followed by a second full one at 21:30).
grace=10800
# A part's last success: only a whole number of seconds, not in the future.
# Anything else (missing, empty, damaged) counts as no success, so it runs.
last_success() {
  local value=""
  [ -f "$dir/last-$1-success" ] && value=$(head -c 32 "$dir/last-$1-success" | tr -d '[:space:]')
  if [[ "$value" =~ ^[0-9]{1,12}$ ]] && [ "$value" -le "$now" ]; then echo "$value"; else echo 0; fi
}
due() {
  [ "\${HD_CRM_BACKUP_FORCE:-}" = "1" ] && return 0
  local last
  last=$(last_success "$1")
  { [ "$now" -ge "$cutoff" ] && [ "$last" -lt $((cutoff - grace)) ]; } || [ $((now - last)) -gt 86400 ]
}
due database || due files || exit 0
echo "== $(date '+%Y-%m-%d %H:%M:%S') HD Marketing CRM backup"
# Keep the Mac awake until this run ends: -i stops idle sleep; -s stops
# system sleep on mains power only. Closing the lid (or a low battery) can
# still sleep the Mac. The assertion ends with this script (-w and the trap).
if [ -x "${caffeinate}" ]; then
  "${caffeinate}" -i -s -w $$ &
  awake=$!
  trap 'kill "$awake" 2>/dev/null; rm -rf "$lock"' EXIT
else
  echo "caffeinate not found; the Mac may sleep during this backup."
fi
url=$(grep -E '^SUPABASE_URL=' "$dir/backup.env" | head -1 | cut -d= -f2-)
for wait in $(seq 1 20); do
  curl -s -o /dev/null --max-time 10 "$url/auth/v1/health" && break
  if [ "$wait" -eq 20 ]; then
    echo "No connection to Supabase after 10 minutes; trying again next hour."
    exit 1
  fi
  sleep ${healthPause}
done
step() {
  due "$1" || return 0
  local code
  for attempt in 1 2 3; do
    "${node}" --env-file="$dir/backup.env" "$dir/bin/$2"
    code=$?
    if [ "$code" -eq 0 ]; then
      date +%s > "$dir/last-$1-success.tmp" && mv -f "$dir/last-$1-success.tmp" "$dir/last-$1-success"
      return 0
    fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') $1 backup attempt $attempt of 3 failed (exit $code)."
    [ "$attempt" -lt 3 ] && sleep ${pause}
  done
  return 1
}
status=0
step database backup.mjs || status=1
step files backup-files.mjs || status=1
exit $status
`;
}
