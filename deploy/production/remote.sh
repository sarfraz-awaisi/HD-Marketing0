#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ "$DEPLOY_ENV" == staging || "$DEPLOY_ENV" == production ]] || exit 2
[[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]] || exit 2
[[ "$DEPLOY_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
expected=crm-prod; [[ "$DEPLOY_ENV" != staging ]] || expected=crm-stage
[[ "$DEPLOY_USER" == "$expected" ]] || exit 2
mkdir -p "$HOME/.ssh"
printf '%s\n' "$SSH_KEY" > "$HOME/.ssh/crm_deploy"
printf '%s\n' "${SSH_KNOWN_HOSTS//$'\r'/}" > "$HOME/.ssh/known_hosts"
chmod 600 "$HOME/.ssh/crm_deploy" "$HOME/.ssh/known_hosts"
# Host keys must be verified out-of-band. Never use ssh-keyscan in this job.
# Only the keys written above count, whatever the runner's SSH configuration
# or account home directory says. A connection that times out is tried again
# (only opening the connection: no command ever runs twice).
opts=(-i "$HOME/.ssh/crm_deploy" -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes
      -o UserKnownHostsFile="$HOME/.ssh/known_hosts" -o GlobalKnownHostsFile=/dev/null
      -o ConnectTimeout=20 -o ConnectionAttempts=5)
base="/srv/hd-crm/$DEPLOY_ENV"
remote="$DEPLOY_USER@$DEPLOY_HOST"
# The server's own checks again, then an empty release folder. What an earlier
# failed try of this commit left is set aside for inspection, never reused.
ssh "${opts[@]}" "$remote" "bash -s -- prepare '$RELEASE_SHA' '$DEPLOY_ENV'" < "$(dirname "$0")/server-ready.sh"
scp "${opts[@]}" /tmp/release.tar.gz "$remote:$base/releases/$RELEASE_SHA/release.tar.gz"
# systemd keeps the release/rollback trap alive if the runner disconnects. Each
# try has its own unit name and leaves no failed unit behind (--collect).
unit="release-$RELEASE_SHA-${GITHUB_RUN_ID:-manual}-${GITHUB_RUN_ATTEMPT:-1}"
ssh "${opts[@]}" "$remote" "tar -xzf '$base/releases/$RELEASE_SHA/release.tar.gz' -C '$base/releases/$RELEASE_SHA' && systemd-run --user --wait --pipe --collect --setenv=PATH=/usr/local/bin:/usr/bin:/bin --unit=$unit bash '$base/releases/$RELEASE_SHA/deploy/production/release.sh' deploy '$DEPLOY_ENV' '$RELEASE_SHA'"
