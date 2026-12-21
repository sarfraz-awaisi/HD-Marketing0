import importlib.util
import unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location("workflow_policy", Path(__file__).parents[1] / "workflow_policy.py")
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)
WORKFLOWS = Path(__file__).resolve().parents[3] / ".github" / "workflows"


def repository():
    return {file.name: file.read_text() for file in WORKFLOWS.glob("*.yml")}


class WorkflowPolicyTests(unittest.TestCase):
    def test_repository_workflows_follow_the_release_policy(self):
        workflows = repository()
        self.assertEqual(policy.errors(workflows), [])
        self.assertNotIn("staging.yml", workflows)
        self.assertEqual(policy.triggers(workflows["ci.yml"]), {"push", "pull_request"})

    def test_rejects_a_deployment_started_by_a_push(self):
        workflows = repository()
        workflows["production.yml"] = workflows["production.yml"].replace("on:\n", "on:\n  push:\n    branches: [main]\n", 1)
        self.assertTrue(any("starts automatically on push" in e for e in policy.errors(workflows)))
        for trigger in ("on: [push]", "on: push", '"on": push', "'on': [push, workflow_dispatch]"):
            extra = dict(repository(), **{"auto.yml": f"{trigger}\njobs:\n  deploy:\n    uses: ./.github/workflows/release.yml\n"})
            self.assertIn("auto.yml: deploys but starts automatically on push", policy.errors(extra), trigger)

    def test_rejects_scheduled_or_chained_deployments(self):
        for trigger in ("schedule:\n    - cron: '0 1 * * *'", "workflow_run:\n    workflows: [CI]"):
            extra = dict(repository(), **{"auto.yml": f"on:\n  {trigger}\njobs:\n  deploy:\n    uses: ./.github/workflows/release.yml\n"})
            self.assertTrue(any(e.startswith("auto.yml: deploys but starts automatically") for e in policy.errors(extra)))

    def test_automatic_workflows_cannot_use_secrets_or_environments(self):
        for job in ("    env:\n      KEY: ${{ secrets.ANY_KEY }}\n", "    environment: production\n", "    env:\n      DEPLOY_HOST: ${{ vars.DEPLOY_HOST }}\n"):
            extra = dict(repository(), **{"auto.yml": f"on: push\njobs:\n  ship:\n    runs-on: ubuntu-24.04\n{job}    steps:\n      - run: true\n"})
            self.assertIn("auto.yml: deploys but starts automatically on push", policy.errors(extra), job)
        unreadable = dict(repository(), **{"auto.yml": "true:\n  push:\njobs:\n  deploy:\n    uses: ./.github/workflows/release.yml\n"})
        self.assertIn("auto.yml: deploys but its triggers cannot be read", policy.errors(unreadable))

    def test_requires_main_ci_evidence_approval_and_the_exact_commit(self):
        workflows = repository()
        for file, removed, message in [
            ("production.yml", "actions/workflows/ci.yml/runs", "successful CI run"),
            ("production.yml", "needs: ci-evidence", "successful CI run"),
            ("production.yml", "if: github.ref == 'refs/heads/main'", "part of main"),
            ("production.yml", "/compare/$RELEASE_SHA...$GITHUB_SHA", "part of main"),
            ("release.yml", "environment: production", "protected production environment"),
            ("release.yml", "actions/runs/$GITHUB_RUN_ID/approvals", "recorded a production approval"),
            ("release.yml", "ref: ${{ inputs.sha }}", "exact release commit"),
            ("release.yml", "git rev-parse HEAD", "exact release commit"),
        ]:
            changed = dict(workflows, **{file: workflows[file].replace(removed, "removed")})
            self.assertTrue(any(message in e for e in policy.errors(changed)), removed)
        # The SSH settings are checked against the pinned host key before any upload.
        release = workflows["release.yml"]
        check, upload = "run: bash deploy/production/check-ssh.sh", "run: bash deploy/production/remote.sh"
        swapped = release.replace(check, "@check@").replace(upload, check).replace("@check@", upload)
        self.assertGreater(swapped.find("check-ssh.sh"), swapped.find("remote.sh"))
        for changed in (release.replace("bash deploy/production/check-ssh.sh", "true"),
                        release.replace("TRUSTED_HOST_KEY: SHA256:", "TRUSTED_HOST_KEY: "),
                        swapped):
            self.assertIn("release.yml: must check the SSH host key against TRUSTED_HOST_KEY before uploading",
                          policy.errors(dict(workflows, **{"release.yml": changed})))
        # The environment must be named literally, not chosen by the caller.
        release = workflows["release.yml"].replace("    environment: production", "    environment: ${{ inputs.environment }}")
        self.assertIn("release.yml: must deploy through the protected production environment",
                      policy.errors(dict(workflows, **{"release.yml": release})))

    def test_ci_counts_every_part_because_the_release_repeats_no_test(self):
        workflows = repository()
        ci = workflows["ci.yml"]
        self.assertNotIn("npm test", workflows["release.yml"])
        every = "ci.yml: validate must require the success of every other job"
        tests = "ci.yml: must run every server and page test on main, or a release would go out untested"
        for old, new, message in [
            ("needs: [server, client, checks]", "needs: [client, checks]", every),
            ("    if: always()\n", "", every),
            ('== "success success success"', '!= ""', every),
            ("  validate:\n", "  extra:\n    runs-on: ubuntu-24.04\n  validate:\n", every),
            ("    branches: [main]\n", "    branches: [other]\n", tests),
            ("npm run test -w client", "true", tests),
            ('npm run test -w server -- --shard="$PART"', "true", tests),
            ("${{ strategy.job-total }}", "9", tests),
            ("      - run: npm ci\n", "      - run: npm ci\n        continue-on-error: true\n", tests),
        ]:
            changed = ci.replace(old, new)
            self.assertNotEqual(changed, ci, old)
            self.assertIn(message, policy.errors(dict(workflows, **{"ci.yml": changed})), old)

    def test_finds_every_refusal_before_the_long_steps(self):
        release = repository()["release.yml"]
        order = [release.index(text) for text in (
            "git rev-parse HEAD", "run: python3 deploy/production/check_reachable.py",
            "run: python3 deploy/production/choose_runner.py", "run: bash deploy/production/check-ssh.sh", "- run: npm ci",
            "node scripts/audit-gate.mjs", "npm run build", "run: bash deploy/production/remote.sh")]
        self.assertEqual(order, sorted(order))
        # No secret before one runner is chosen.
        self.assertNotIn("secrets.", release[release.index("    steps:"):order[2]])

    def test_deploys_only_from_the_chosen_runner(self):
        workflows = repository()
        release = workflows["release.yml"]
        chosen = "        if: steps.turn.outputs.release == 'true'\n"
        # Every step after the choice runs only on that runner.
        after = release[release.index("run: python3 deploy/production/choose_runner.py"):]
        steps = after.split("\n      - ")[1:]
        self.assertGreater(len(steps), 8)
        for text in steps:
            self.assertIn("steps.turn.outputs.release == 'true'", text)
        message = "release.yml: must deploy only from the runner choose_runner.py chose"
        for changed in (release.replace("- name: Upload and deploy\n" + chosen, "- name: Upload and deploy\n"),
                        release.replace("- name: Check deployment SSH settings\n" + chosen, "- name: Check deployment SSH settings\n"),
                        release.replace("run: python3 deploy/production/choose_runner.py", "run: echo release=true"),
                        release.replace("fail-fast: false", "fail-fast: true")):
            self.assertNotEqual(changed, release)
            self.assertIn(message, policy.errors(dict(workflows, **{"release.yml": changed})))

    def test_step_names_the_choice_reads_exist_in_both_workflows(self):
        spec = importlib.util.spec_from_file_location("choose_runner", Path(__file__).parents[1] / "choose_runner.py")
        choose = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(choose)
        for name in ("release.yml", "release-rehearsal.yml"):
            text = repository()[name]
            self.assertIn(f"- name: {choose.REACHED}\n        if: steps.reach.outputs.reached == 'true'\n", text, name)
            self.assertIn(f"- name: {choose.CHOSEN}\n        if: steps.turn.outputs.release == 'true'\n", text, name)
            self.assertIn("(runner ${{ matrix.runner }})\n", text, name)

    def test_passes_exactly_the_two_deployment_secrets_by_name(self):
        workflows = repository()
        production, release = workflows["production.yml"], workflows["release.yml"]
        passing = "    secrets:\n      DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}\n      DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}\n"
        self.assertIn(passing, production)
        message = "production.yml: must pass exactly DEPLOY_SSH_KEY and DEPLOY_KNOWN_HOSTS to release.yml by name, never secrets: inherit"
        for changed in (production.replace(passing, ""),  # the original bug: nothing passed, secrets arrive empty
                        production.replace(passing, "    secrets: inherit\n"),
                        production.replace(passing, passing + "      SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.SUPABASE_SERVICE_ROLE_KEY }}\n"),
                        production.replace("DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}", "DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_SSH_KEY }}")):
            self.assertIn(message, policy.errors(dict(workflows, **{"production.yml": changed})))
        required = "      DEPLOY_KNOWN_HOSTS:\n        required: true\n"
        self.assertIn(required, release)
        self.assertIn("release.yml: must declare DEPLOY_SSH_KEY and DEPLOY_KNOWN_HOSTS as required secrets",
                      policy.errors(dict(workflows, **{"release.yml": release.replace(required, "")})))

    def test_rejects_any_staging_deployment(self):
        workflows = dict(repository(), **{"staging.yml": "on:\n  workflow_dispatch:\njobs:\n  deploy:\n    uses: ./.github/workflows/release.yml\n    with:\n      environment: staging\n"})
        self.assertIn("staging.yml: refers to staging; production is the only environment", policy.errors(workflows))
        release = repository()["release.yml"].replace("    environment: production", "    environment: staging")
        errors = policy.errors(dict(repository(), **{"release.yml": release}))
        self.assertIn("release.yml: refers to staging; production is the only environment", errors)
        self.assertIn("release.yml: must deploy through the protected production environment", errors)

    def test_comments_do_not_count(self):
        workflows = repository()
        workflows["production.yml"] = "# on:\n#   push:\n# staging\n" + workflows["production.yml"]
        self.assertEqual(policy.errors(workflows), [])


if __name__ == "__main__":
    unittest.main()
