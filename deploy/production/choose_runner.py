"""Chooses the one runner that makes a release.

release.yml starts several runners, named "... (runner N)", after one
approval. Each tries the connection to the server and then runs this script,
which reads the other runners' results from GitHub's list of this run's jobs:
the lowest-numbered runner that connected releases, the others finish without
doing anything. When none connected, all of them fail and nothing is uploaded.

It never lets a runner release when it could not read the other results, and
the server refuses a second release too (server-ready.sh, release.sh's lock).
Needs: GH_TOKEN (actions: read), RUNNER_NUMBER, REACHED. Writes release=true or
release=false to GITHUB_OUTPUT."""
import json
import os
import re
import sys
import time
import urllib.request

# Step names in release.yml and release-rehearsal.yml.
REACHED = "Server reachable"
CHOSEN = "This runner makes the release"


def candidates(jobs):
    """This attempt's runners by number. After "Re-run failed jobs" GitHub also
    lists the jobs it did not run again, with their earlier start time."""
    found = {}
    for job in jobs:
        number = re.search(r"\(runner (\d+)\)$", job["name"])
        if number and (job.get("started_at") or job["created_at"]) >= job["created_at"]:
            found[int(number[1])] = job
    return found


def step(job, name):
    return next((s for s in job.get("steps") or [] if s["name"] == name), {})


def connected(job):
    """True or False once known, otherwise None."""
    mark = step(job, REACHED)
    if mark.get("status") == "completed":
        return mark.get("conclusion") == "success"
    return False if job.get("status") == "completed" else None


def releasing(job):
    mark = step(job, CHOSEN)
    return mark.get("status") in ("in_progress", "completed") and mark.get("conclusion") != "skipped"


def decide(me, reached, jobs, last_call=False):
    """("release" | "standby" | "none" | "wait", the runner that releases)."""
    runners = candidates(jobs)
    for number, job in sorted(runners.items()):
        if number != me and releasing(job):
            return "standby", number
    results = {number: connected(job) for number, job in runners.items()}
    results[me] = reached
    for number, result in sorted(results.items()):
        if result:
            return ("release" if number == me else "standby"), number
        if result is None and not last_call:
            return "wait", None
    return "none", None


def run_jobs():
    env = os.environ
    request = urllib.request.Request(
        f"{env['GITHUB_API_URL']}/repos/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}/jobs?filter=latest&per_page=100",
        headers={"Authorization": f"Bearer {env['GH_TOKEN']}", "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)["jobs"]


def choose(me, reached, read=run_jobs, limit=600, pause=5, clock=time.monotonic, sleep=time.sleep, log=print):
    """Waits up to ten minutes for the runners before this one."""
    end = clock() + limit
    while True:
        late = clock() >= end
        try:
            decision, number = decide(me, reached, read(), last_call=late)
        except Exception as error:  # GitHub's API: ask again
            log(f"WAIT  could not read this run's jobs: {error}")
            decision, number = ("unknown" if late else "wait"), None
        if decision != "wait":
            return decision, number
        sleep(pause)


def main():
    me, reached = int(os.environ["RUNNER_NUMBER"]), os.environ["REACHED"] == "true"
    decision, number = choose(me, reached)
    if decision == "none":
        print("::error title=Server not reachable::None of this release's runners could connect to the server. Nothing was uploaded "
              "and production is unchanged. Use Re-run all jobs: GitHub starts new runners.")
        return 1
    if decision == "unknown":
        print("::error title=Runner not chosen::GitHub did not answer which runners connected. Nothing was uploaded and production is "
              "unchanged. Use Re-run all jobs.")
        return 1
    print("This runner makes the release." if decision == "release"
          else f"Runner {number} makes the release; this one is not needed.")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write(f"release={'true' if decision == 'release' else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
