"""server-ready.sh against fake executables in a temporary folder."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "server-ready.sh"
LIVE, NEW = "a" * 40, "b" * 40
FAKES = {
    "flock": '[[ "$FAIL" != locked ]]',
    "systemctl": '[[ "$FAIL" != pm2down ]]',
    "df": 'echo "Filesystem 1024-blocks Used Available"; echo "disk 100 1 $([[ "$FAIL" == disk ]] && echo 1000 || echo 41943040)"',
    "pm2": 'echo "pm2 $*" >> "$LOG"; case "$1" in jlist) [[ "$FAIL" != silent ]] || exit 1; echo "[{\\"cwd\\":\\"$USES\\"}]" ;;'
           ' describe) [[ "$2" == "$OCCUPIED" ]] ;; *) exit 1 ;; esac',
    # The live version is green: port 3102, and what the public site answers.
    "curl": 'case "$*" in *http://127.0.0.1:3102/ready) [[ "$FAIL" != livedown ]] || exit 22; echo "{\\"status\\":\\"ready\\",\\"release\\":\\"$SERVES\\"}" ;;'
            ' *https://fixture.invalid/health) printf "HTTP/1.1 200 OK\\r\\nX-Release-SHA: $PUBLIC\\r\\n" ;; *) exit 7 ;; esac',
    "sleep": "true",
}


class ServerReadyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.base = self.root / "production"
        (self.base / "releases").mkdir(parents=True)
        (self.base / "release.lock").write_text("")
        (self.base / "active").write_text(f"green {LIVE}\n")
        (self.base / "origin").write_text("https://fixture.invalid\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name, body in FAKES.items():
            (self.bin / name).write_text("#!/usr/bin/env bash\n" + body + "\n")
            (self.bin / name).chmod(0o755)

    def run_script(self, mode="check", sha=NEW, **env):
        # Sent over standard input, as check-ssh.sh and remote.sh send it.
        with SCRIPT.open() as script:
            result = subprocess.run(["bash", "-s", "--", mode, sha], stdin=script, capture_output=True, text=True, timeout=20, env={
                **os.environ, "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}", "HD_CRM_ROOT": str(self.root),
                "LOG": str(self.root / "log"), "FAIL": "", "OCCUPIED": "", "SERVES": LIVE, "PUBLIC": LIVE, "USES": f"/srv/hd-crm/production/releases/{LIVE}", **env})
        return result.returncode, result.stdout + result.stderr

    def folders(self):
        return sorted(p.name for p in (self.base / "releases").iterdir())

    def test_ready_and_the_check_changes_nothing(self):
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertIn("OK    the standby slot (blue) is free", output)
        self.assertEqual(self.folders(), [])
        self.assertEqual((self.root / "log").read_text(), "pm2 jlist\npm2 describe crm-production-blue\n")

    def test_an_earlier_standby_is_no_obstacle_and_is_not_touched_here(self):
        for mode in ("check", "prepare"):
            code, output = self.run_script(mode, OCCUPIED="crm-production-blue")
            self.assertEqual(code, 0, output)
            self.assertIn("OK    the standby slot (blue) runs an earlier release; it is removed right before the new version starts", output)
        self.assertEqual(set((self.root / "log").read_text().splitlines()), {"pm2 jlist", "pm2 describe crm-production-blue"})

    def test_names_every_reason_to_stop(self):
        for env, message in [({"FAIL": "locked"}, "Another release is running"),
                             ({"FAIL": "pm2down"}, "is not running"),
                             ({"FAIL": "silent"}, "PM2 did not answer"),
                             ({"FAIL": "disk"}, "Less than 2 GB"),
                             ({"OCCUPIED": "crm-production-blue", "FAIL": "livedown"}, "so the standby slot (blue) is kept"),
                             ({"OCCUPIED": "crm-production-blue", "SERVES": NEW}, "so the standby slot (blue) is kept"),
                             ({"OCCUPIED": "crm-production-blue", "PUBLIC": NEW}, "so the standby slot (blue) is kept"),
                             ({"sha": LIVE}, "already live")]:
            for mode in ("check", "prepare"):
                code, output = self.run_script(mode, **env)
                self.assertEqual(code, 1, (mode, env, output))
                self.assertIn("STOP  ", output)
                self.assertIn(message, output)
                self.assertEqual(self.folders(), [])

    def test_sets_a_failed_try_aside_instead_of_stopping(self):
        left = self.base / "releases" / NEW
        left.mkdir()
        (left / "release.tar.gz").write_text("earlier try")
        code, output = self.run_script("check")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.folders(), [NEW])
        code, output = self.run_script("prepare")
        self.assertEqual(code, 0, output)
        new, aside = self.folders()
        self.assertEqual(new, NEW)
        self.assertEqual(list(left.iterdir()), [])
        self.assertRegex(aside, rf"^failed-{NEW}-\d{{8}}T\d{{6}}Z$")
        self.assertEqual((self.base / "releases" / aside / "release.tar.gz").read_text(), "earlier try")

    def test_never_moves_a_folder_a_process_uses(self):
        (self.base / "releases" / NEW).mkdir()
        code, output = self.run_script("prepare", USES=f"/srv/hd-crm/production/releases/{NEW}")
        self.assertEqual(code, 1, output)
        self.assertIn("A running process still uses", output)
        self.assertEqual(self.folders(), [NEW])

    def test_refuses_anything_but_a_full_commit(self):
        for mode, sha in [("check", "main"), ("check", NEW + ";id"), ("remove", NEW)]:
            self.assertEqual(self.run_script(mode, sha)[0], 2)


if __name__ == "__main__":
    unittest.main()
