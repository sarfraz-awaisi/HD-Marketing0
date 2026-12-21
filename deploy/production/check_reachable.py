"""First step of a release: can this GitHub runner open the server's SSH port?

Since December 2026 some runners cannot reach the server ("Connection timed
out") while others can at the same moment; the block is in the network between
them, not on the server. The release used one runner and found out only after
every test and the build. Now several runners try at the start and
choose_runner.py picks one that connected.

It only opens and closes a connection: no secret, no sign-in, nothing on the
server changes. check-ssh.sh still verifies the host key and the deploy key.
Writes reached=true or reached=false to GITHUB_OUTPUT."""
import os
import re
import socket
import sys
import time


def reach(host, port=22, tries=3, timeout=4, wait=1, log=print):
    """True as soon as one connection opens. A runner that can connect does so in
    well under a second; a blocked one never does, and the others wait for its
    answer, so it gives up within 15 seconds."""
    for attempt in range(1, tries + 1):
        try:
            with socket.create_connection((host, port), timeout=timeout):
                log(f"OK    {host} answers on port {port} (try {attempt} of {tries})")
                return True
        except OSError as error:
            log(f"WAIT  try {attempt} of {tries}: {error}")
        if attempt < tries:
            time.sleep(wait)
    return False


def main():
    host = os.environ.get("DEPLOY_HOST", "")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", host):
        print("::error title=Server not reachable::The DEPLOY_HOST variable is missing or is not a plain host name or IP address.")
        return 1
    reached = reach(host)
    if not reached:
        print(f"NOTE  This runner cannot connect to {host}; another one makes the release.")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write(f"reached={'true' if reached else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
