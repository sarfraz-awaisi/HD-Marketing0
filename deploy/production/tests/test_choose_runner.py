"""choose_runner.py on made-up job lists; never asks GitHub."""
import importlib.util
import itertools
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("choose_runner", Path(__file__).resolve().parents[1] / "choose_runner.py")
choose = importlib.util.module_from_spec(spec)
spec.loader.exec_module(choose)
T0, T1 = "2026-12-19T06:00:00Z", "2026-12-19T06:00:20Z"


def job(number, reached=None, status="in_progress", chosen=None, created=T0, started=T1):
    """reached: True, False or None (not known yet); chosen: True, False or None."""
    steps = [{"name": "Try the connection to the server", "status": "completed", "conclusion": "success"}]
    for name, value in ((choose.REACHED, reached), (choose.CHOSEN, chosen)):
        steps.append({"name": name, "status": "queued", "conclusion": None} if value is None
                     else {"name": name, "status": "completed", "conclusion": "success" if value else "skipped"})
    return {"name": f"deploy / Release (runner {number})", "status": status, "created_at": created, "started_at": started, "steps": steps}


EVIDENCE = {"name": "ci-evidence", "status": "completed", "created_at": T0, "started_at": T1, "steps": []}


class ChooseRunnerTests(unittest.TestCase):
    def test_exactly_one_runner_releases_whoever_connected(self):
        for results in itertools.product([True, False], repeat=5):
            jobs = [EVIDENCE] + [job(n, r) for n, r in enumerate(results, 1)]
            decisions = [choose.decide(n, r, jobs) for n, r in enumerate(results, 1)]
            if any(results):
                first = results.index(True) + 1
                self.assertEqual(decisions, [("release" if n == first else "standby", first) for n in range(1, 6)])
            else:
                self.assertEqual(decisions, [("none", None)] * 5)

    def test_waits_for_the_runners_before_it(self):
        self.assertEqual(choose.decide(2, True, [job(1), job(2)]), ("wait", None))
        self.assertEqual(choose.decide(1, True, [job(1), job(2)]), ("release", 1))
        self.assertEqual(choose.decide(1, False, [job(1), job(2)]), ("wait", None))
        # A runner that has not started, and one that stopped before its result.
        waiting = dict(job(1), status="queued", steps=[])
        self.assertEqual(choose.decide(2, True, [waiting, job(2)]), ("wait", None))
        self.assertEqual(choose.decide(2, True, [dict(waiting, status="completed"), job(2)]), ("release", 2))

    def test_a_late_runner_never_starts_a_second_release(self):
        self.assertEqual(choose.decide(2, True, [waiting := dict(job(1), status="queued", steps=[]), job(2)], last_call=True), ("release", 2))
        self.assertEqual(waiting["steps"], [])
        self.assertEqual(choose.decide(1, True, [job(1), job(2, True, chosen=True)]), ("standby", 2))

    def test_ignores_runners_of_an_earlier_attempt(self):
        # "Re-run failed jobs" ran only runner 2 again; 1 and 3 are listed with
        # their first start time.
        jobs = [job(1, False, "completed", created=T1, started=T0), job(2, created=T1, started=T1),
                job(3, True, "completed", created=T1, started=T0)]
        self.assertEqual(choose.decide(2, True, jobs), ("release", 2))
        self.assertEqual(choose.decide(2, False, jobs), ("none", None))

    def test_keeps_asking_and_never_releases_without_an_answer(self):
        now = [0]
        clock, sleep = (lambda: now[0]), (lambda seconds: now.__setitem__(0, now[0] + seconds))
        answers = iter([OSError("offline"), [job(1), job(2)], [job(1, False), job(2)]])

        def read():
            answer = next(answers)
            if isinstance(answer, Exception):
                raise answer
            return answer
        self.assertEqual(choose.choose(2, True, read, clock=clock, sleep=sleep, log=lambda _: None), ("release", 2))

        def offline():
            raise OSError("offline")
        self.assertEqual(choose.choose(1, True, offline, limit=30, clock=clock, sleep=sleep, log=lambda _: None), ("unknown", None))


if __name__ == "__main__":
    unittest.main()
