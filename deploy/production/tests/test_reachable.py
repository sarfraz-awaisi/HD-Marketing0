"""check_reachable.py against a local socket; never connects anywhere else."""
import importlib.util
import os
import socket
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "check_reachable.py"
spec = importlib.util.spec_from_file_location("check_reachable", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class ReachableTests(unittest.TestCase):
    def test_passes_when_the_port_opens(self):
        lines = []
        with socket.create_server(("127.0.0.1", 0)) as server:
            self.assertTrue(check.reach("127.0.0.1", server.getsockname()[1], wait=0, log=lines.append))
        self.assertEqual(len(lines), 1)
        self.assertIn("(try 1 of 3)", lines[0])

    def test_tries_again_and_then_gives_up(self):
        with socket.create_server(("127.0.0.1", 0)) as server:
            closed = server.getsockname()[1]
        lines = []
        self.assertFalse(check.reach("127.0.0.1", closed, tries=3, timeout=1, wait=0, log=lines.append))
        self.assertEqual([line[:16] for line in lines], ["WAIT  try 1 of 3", "WAIT  try 2 of 3", "WAIT  try 3 of 3"])

    def test_a_later_try_is_enough(self):
        real, calls = socket.create_connection, []

        def flaky(address, timeout):
            calls.append(address)
            if len(calls) < 3:
                raise TimeoutError("timed out")
            return real(address, timeout)

        with socket.create_server(("127.0.0.1", 0)) as server:
            check.socket.create_connection = flaky
            try:
                self.assertTrue(check.reach("127.0.0.1", server.getsockname()[1], wait=0, log=lambda _: None))
            finally:
                check.socket.create_connection = real
        self.assertEqual(len(calls), 3)

    def test_says_whether_it_connected_and_never_fails_the_job(self):
        real = check.reach
        try:
            for reached in (True, False):
                with tempfile.NamedTemporaryFile("r") as output:
                    check.reach = lambda host: reached
                    with unittest.mock.patch.dict(os.environ, DEPLOY_HOST="203.0.113.10", GITHUB_OUTPUT=output.name):
                        self.assertEqual(check.main(), 0)
                    self.assertEqual(output.read(), f"reached={str(reached).lower()}\n")
        finally:
            check.reach = real

    def test_refuses_a_missing_or_strange_host(self):
        for host in ("", "-oProxyCommand=x", "a b"):
            result = subprocess.run([sys.executable, str(SCRIPT)], env={**os.environ, "DEPLOY_HOST": host},
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 1, host)
            self.assertIn("DEPLOY_HOST variable is missing", result.stdout)


if __name__ == "__main__":
    unittest.main()
