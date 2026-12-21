"""Release policy for the GitHub workflows, checked by check.py in CI and in
every release: deployment is production-only and always started by a person,
from main, after CI passed for that exact commit, and approved in the
protected production environment. There is no staging."""
import re

# A workflow that can reach the server, a secret or an environment deploys.
DEPLOY_MARKERS = ("release.yml", "remote.sh", "DEPLOY_", "secrets.", "environment:")
MANUAL = {"workflow_dispatch", "workflow_call"}
ON = r"""^["']?on["']?:"""


def code(text):
    """Workflow text without comment lines."""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def triggers(text):
    """Event names under the top-level `on:` key (block or inline form)."""
    text = code(text) + "\n"
    inline = re.search(ON + r"[ \t]*(\S.*)$", text, re.M)
    if inline:
        return set(re.findall(r"[a-z_]+", inline.group(1)))
    block = re.search(ON + r"[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n)*)", text, re.M)
    first = block and re.search(r"^([ \t]+)[a-z_]+:", block.group(1), re.M)
    if not first:
        return set()
    # Only the direct children of `on:`, not their nested settings.
    return set(re.findall(rf"^{re.escape(first.group(1))}([a-z_]+):", block.group(1), re.M))


def errors(workflows):
    """workflows maps file name to text; returns the policy violations."""
    found = []
    for name, text in sorted(workflows.items()):
        body = code(text)
        if re.search(r"staging", body, re.I):
            found.append(f"{name}: refers to staging; production is the only environment")
        if any(marker in body for marker in DEPLOY_MARKERS):
            started_by = triggers(text)
            if not started_by:
                found.append(f"{name}: deploys but its triggers cannot be read")
            elif started_by - MANUAL:
                found.append(f"{name}: deploys but starts automatically on {', '.join(sorted(started_by - MANUAL))}")
    production = code(workflows.get("production.yml", ""))
    if triggers(production) != {"workflow_dispatch"}:
        found.append("production.yml: must start only by manual workflow_dispatch")
    if not (re.search(r"if: github\.ref == 'refs/heads/main'", production)
            and "/compare/$RELEASE_SHA...$GITHUB_SHA" in production):
        found.append("production.yml: must release only a commit that is part of main")
    if not ("actions/workflows/ci.yml/runs" in production and "status=success" in production
            and re.search(r"needs: ci-evidence", production)):
        found.append("production.yml: must require a successful CI run of the release commit")
    # The release does not repeat the tests: that CI run is the only proof, so
    # every one of its parts must count.
    ci = code(workflows.get("ci.yml", ""))
    jobs = re.findall(r"^  ([a-z][a-z0-9_-]*):[ \t]*$", ci[ci.find("\njobs:"):], re.M)
    needs = re.search(r"^  validate:\n    needs: \[([^\]]*)\]\n    if: always\(\)\n", ci, re.M)
    needed = [name.strip() for name in needs.group(1).split(",")] if needs else []
    if not (needed and sorted(needed) == sorted(set(jobs) - {"validate"})
            and '[[ "$RESULTS" == "' + " ".join(["success"] * len(needed)) + '" ]]' in ci):
        found.append("ci.yml: validate must require the success of every other job")
    if not (re.search(r"^  push:\n    branches: \[main\]$", ci, re.M) and "continue-on-error" not in ci
            and 'npm run test -w server -- --shard="$PART"' in ci and "/${{ strategy.job-total }}" in ci
            and "npm run test -w client" in ci):
        found.append("ci.yml: must run every server and page test on main, or a release would go out untested")
    # A reusable workflow gets only the secrets its caller passes, environment
    # secrets included; pass the two deployment secrets by name and nothing else.
    names = ("DEPLOY_SSH_KEY", "DEPLOY_KNOWN_HOSTS")
    passed = set(re.findall(r"\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}", production))
    by_name = all(re.search(r"^\s+" + n + r": \$\{\{ secrets\." + n + r" \}\}\s*$", production, re.M) for n in names)
    if passed != set(names) or not by_name or re.search(r"secrets:\s*inherit", production):
        found.append("production.yml: must pass exactly DEPLOY_SSH_KEY and DEPLOY_KNOWN_HOSTS to release.yml by name, never secrets: inherit")
    release = code(workflows.get("release.yml", ""))
    if not all(re.search(r"^\s+" + n + r":\s*\n\s+required: true\s*$", release, re.M) for n in names):
        found.append("release.yml: must declare DEPLOY_SSH_KEY and DEPLOY_KNOWN_HOSTS as required secrets")
    if triggers(release) != {"workflow_call"}:
        found.append("release.yml: must only be called by production.yml")
    if not re.search(r"^[ \t]+environment: production[ \t]*$", release, re.M):
        found.append("release.yml: must deploy through the protected production environment")
    if "actions/runs/$GITHUB_RUN_ID/approvals" not in release:
        found.append("release.yml: must stop unless GitHub recorded a production approval")
    if not ("ref: ${{ inputs.sha }}" in release and '[[ "$(git rev-parse HEAD)" == "$RELEASE_SHA" ]]' in release):
        found.append("release.yml: must check out and confirm the exact release commit")
    check, upload = release.find("deploy/production/check-ssh.sh"), release.find("deploy/production/remote.sh")
    if check < 0 or upload < 0 or check > upload or not re.search(r"TRUSTED_HOST_KEY: SHA256:[A-Za-z0-9+/]{43}\b", release):
        found.append("release.yml: must check the SSH host key against TRUSTED_HOST_KEY before uploading")
    # Several runners start; only the chosen one may check the key or upload.
    chosen = r"\n[ \t]+if: steps\.turn\.outputs\.release == 'true'\n"
    turn = release.find("run: python3 deploy/production/choose_runner.py")
    if not (0 <= turn < check and "fail-fast: false" in release
            and re.search(r"- name: Check deployment SSH settings" + chosen, release)
            and re.search(r"- name: Upload and deploy" + chosen, release)):
        found.append("release.yml: must deploy only from the runner choose_runner.py chose")
    return found
