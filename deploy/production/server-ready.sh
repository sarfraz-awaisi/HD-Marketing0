#!/usr/bin/env bash
# Is the server ready to take this release? Sent over SSH and run there:
#   check <sha> [environment]    reads only: changes nothing
#   prepare <sha> [environment]  the same checks, then the empty release folder
# Every reason release.sh would refuse is found here in the first minutes of a
# release instead of after the build and the upload. It never stops or starts a
# process: release.sh removes an occupied standby right before it starts the new
# version, and only while the live version is healthy and serving visitors.
set -uo pipefail
export PATH="$PATH:/usr/local/bin:/usr/bin:/bin"
mode=${1:-}; sha=${2:-}; environment=${3:-production}
[[ "$mode" == check || "$mode" == prepare ]] || exit 2
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || exit 2
[[ "$environment" == production || "$environment" == staging ]] || exit 2
base="${HD_CRM_ROOT:-/srv/hd-crm}/$environment"
cd "$base" || exit 2
failed=0
ok() { echo "OK    $*"; }
stop() { echo "STOP  $*"; failed=1; }

if [[ -e release.lock ]]; then
  exec 9<release.lock
  flock -n 9 || stop "Another release is running on the server; wait for it to finish."
fi
free=$(df -Pk "$base" | awk 'NR == 2 {print $4}')
if [[ "$free" =~ ^[0-9]+$ ]] && ((free >= 2097152)); then ok "$((free / 1048576)) GB of disk space free"
else stop "Less than 2 GB of disk space is free on the server."; fi

old_slot=; old_sha=
[[ ! -f active ]] || read -r old_slot old_sha < active
[[ "$sha" != "$old_sha" ]] || stop "This commit is already live."
slot=blue; [[ "$old_slot" != blue ]] || slot=green
if ! systemctl is-active --quiet "pm2-$(id -un)"; then
  stop "The PM2 service pm2-$(id -un) is not running."
elif ! processes=$(pm2 jlist 2>/dev/null); then
  stop "PM2 did not answer."
else
  if pm2 describe "crm-$environment-$slot" >/dev/null 2>&1; then
    # The same question release.sh asks before it removes the standby.
    port=3101; [[ "$environment" != staging ]] || port=3201
    [[ "$old_slot" != green ]] || port=$((port + 1))
    serving=no
    for try in 1 2 3; do
      [[ -n "$old_sha" ]] || break
      ready=$(curl -fsS --max-time 10 "http://127.0.0.1:$port/ready" 2>/dev/null)
      public=$(curl -fsS --max-time 10 -o /dev/null -D - "$(cat origin 2>/dev/null)/health" 2>/dev/null | tr -d '\r')
      if [[ "$ready" == *'"status":"ready"'* && "$ready" == *"\"release\":\"$old_sha\""* ]] \
        && grep -iq "^x-release-sha: $old_sha$" <<<"$public"; then serving=yes; break; fi
      sleep 5
    done
    if [[ "$serving" == yes ]]; then
      ok "the standby slot ($slot) runs an earlier release; it is removed right before the new version starts"
    else
      stop "The live version (${old_slot:-none}) is not healthy or not the one visitors get, so the standby slot ($slot) is kept. Check the server first (server guide, section 10)."
    fi
  else
    ok "the standby slot ($slot) is free"
  fi
  if [[ -e "releases/$sha" ]]; then
    if grep -q "releases/$sha" <<<"$processes"; then
      stop "A running process still uses releases/$sha (the background worker, for example)."
    else
      ok "a folder left by an earlier try of this commit will be set aside"
    fi
  fi
fi

if [[ "$mode" == prepare ]] && ((failed == 0)); then
  if [[ -e "releases/$sha" ]]; then
    aside="releases/failed-$sha-$(date -u +%Y%m%dT%H%M%SZ)"
    mv -- "releases/$sha" "$aside" || exit 1
    ok "the earlier try is kept in $aside"
  fi
  mkdir -- "releases/$sha" || exit 1
fi
exit "$failed"
