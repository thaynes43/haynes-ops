import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from preflight import DIFF_SCOPE_WORKFLOW, INSTALLER, MINIMUM, WORKFLOW

PREFLIGHT = Path(__file__).resolve().with_name("preflight.py")
FLUX_WORKFLOW = PREFLIGHT.parents[3] / WORKFLOW


class PreflightTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.repo = Path(scratch.name)
        self.git("init", "--quiet")
        self.git("config", "user.name", "Installer fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.write(MINIMUM, self.floor("2.116.0"))
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def write(self, relative, content):
        file = self.repo / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "installer fixture")
        return self.git("rev-parse", "HEAD")

    @staticmethod
    def floor(version):
        return json.dumps({"minimum": version, "source": "fixture"})

    def run_preflight(self, base, head, merged, actions=False):
        return subprocess.run(
            [sys.executable, "-I", "-B", str(PREFLIGHT), "actions" if actions else "plan", base, head, merged],
            cwd=self.repo,
            env={**os.environ, "GITHUB_OUTPUT": str(self.repo / ".git/step-output"),
                 "J44_PLAN": str(self.repo / ".git/plan.json")},
            text=True, capture_output=True, check=False,
        )

    def assertRefused(self, result, reason):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(reason, result.stderr)

    def test_unrelated_pr_stays_offline(self):
        self.write("docs/example.md", "unrelated")
        head = self.commit()
        result = self.run_preflight(self.base, head, head, actions=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("not applicable (fast path)", result.stdout)
        self.assertEqual((self.repo / ".git/step-output").read_text(),
                         "applicable=false\ninstaller_changed=false\nfixed_evidence_changed=false\n")

    def test_every_kubernetes_or_installer_edit_renders(self):
        for path, installer_changed, fixed_evidence_changed in (
            ("kubernetes/main/apps/other/patch.md", False, False),
            ("kubernetes/main/flux/config/flux.yaml", False, False),
            ("kubernetes/shared/components/common/repos/app-template/ocirepository.yaml", False, False),
            (INSTALLER + "render.py", True, True),
            (DIFF_SCOPE_WORKFLOW, True, False),
        ):
            with self.subTest(path=path):
                self.git("reset", "--hard", self.base)
                self.write(path, "fixture")
                head = self.commit()
                result = self.run_preflight(self.base, head, head)
                self.assertEqual(result.returncode, 0, result.stderr)
                plan = json.loads(result.stdout)
                self.assertTrue(plan["applicable"])
                self.assertEqual(plan["installer_code_changed"], installer_changed)
                self.assertEqual(plan["installer_changed"], installer_changed)
                self.assertEqual(plan["fixed_evidence_changed"], fixed_evidence_changed)

    def test_flux_workflow_only_uses_fixed_evidence_for_installer_steps(self):
        workflow = FLUX_WORKFLOW.read_text()
        self.write(WORKFLOW, workflow)
        base = self.commit()
        for original, fixed_evidence in (
            ("Get Studio Release Guard Files", False),
            ("Flux Local - Codex stop installer\n", False),
            ("Classify installer inputs offline with base policy", True),
        ):
            with self.subTest(edit=original):
                self.git("reset", "--hard", base)
                self.assertIn(original, workflow)
                self.write(WORKFLOW, workflow.replace(original, "Updated " + original, 1))
                head = self.commit()
                result = self.run_preflight(base, head, head, actions=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                enabled = str(fixed_evidence).lower()
                output = self.repo / ".git/step-output"
                self.assertEqual(output.read_text(),
                                 f"applicable={enabled}\ninstaller_changed=true\nfixed_evidence_changed={enabled}\n")
                self.assertTrue(json.loads((self.repo / ".git/plan.json").read_text())["installer_code_changed"])
                output.unlink()

        self.git("reset", "--hard", base)
        self.write(WORKFLOW, workflow.replace("Get Studio Release Guard Files", "Updated Studio guard", 1))
        self.write("kubernetes/main/apps/dev-env-system/configmap.yaml", "# fixture image bump\n")
        head = self.commit()
        result = self.run_preflight(base, head, head, actions=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.repo / ".git/step-output").read_text(),
                         "applicable=true\ninstaller_changed=true\nfixed_evidence_changed=false\n")

    def test_flux_workflow_detects_changes_to_steps_referenced_by_yaml_alias(self):
        workflow = """jobs:
  other:
    steps: &shared
      - run: echo before
  codex-stop-installer:
    steps: *shared
"""
        self.write(WORKFLOW, workflow)
        base = self.commit()
        self.write(WORKFLOW, workflow.replace("echo before", "echo after"))
        head = self.commit()
        result = self.run_preflight(base, head, head)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["fixed_evidence_changed"])

    def test_flux_workflow_wires_offline_tests_and_fixed_probes_to_different_outputs(self):
        import yaml

        jobs = yaml.safe_load(FLUX_WORKFLOW.read_text())["jobs"]
        installer = jobs["codex-stop-installer"]
        self.assertEqual(installer["outputs"]["fixed-evidence-changed"],
                         "${{ steps.preflight.outputs.fixed_evidence_changed }}")
        dry_evidence = jobs["codex-stop-installer-evidence"]
        installer_changed = "needs.codex-stop-installer.outputs.installer-changed == 'true'"
        fixed_evidence_changed = "needs.codex-stop-installer.outputs.fixed-evidence-changed == 'true'"
        self.assertIn(installer_changed, dry_evidence["if"])
        for fixture in ("test_preflight", "test_render", "go test"):
            with self.subTest(fixture=fixture):
                steps = [step for step in dry_evidence["steps"] if fixture in step.get("run", "")]
                self.assertEqual(len(steps), 1)
                self.assertEqual(steps[0]["if"], "${{ " + installer_changed + " }}")
        fixed_probes = [step for step in dry_evidence["steps"] if ". evidence " in step.get("run", "")]
        self.assertEqual(len(fixed_probes), 3)
        for step in fixed_probes:
            self.assertEqual(step["if"], "${{ !cancelled() && " + fixed_evidence_changed + " }}")

    def diff_scope_guard(self):
        import yaml

        mounted_workflow = os.environ.get("J44_DIFF_SCOPE_WORKFLOW")
        workflow = Path(mounted_workflow) if mounted_workflow else PREFLIGHT.parents[3] / DIFF_SCOPE_WORKFLOW
        steps = yaml.safe_load(workflow.read_text())["jobs"]["scope"]["steps"]
        return next(step["run"] for step in steps if step["name"].startswith("Check deployment impact of J44"))

    def run_diff_scope_guard(self, guard, base):
        head = self.commit()
        merge = self.git("commit-tree", f"{head}^{{tree}}", "-p", base, "-p", head, "-m", "tested merge")
        self.git("reset", "--hard", merge)
        return subprocess.run(
            ["bash", "-eo", "pipefail", "-c", guard], cwd=self.repo,
            env={**os.environ, "RUNNER_TEMP": str(self.repo / ".git")}, text=True, capture_output=True,
        )

    def test_diff_scope_executes_base_policy_when_flux_workflow_and_inputs_change(self):
        guard = self.diff_scope_guard()
        self.write(INSTALLER + "preflight.py", PREFLIGHT.read_text())
        self.write(INSTALLER + "render.sh", "echo 'base policy refused' >&2\nexit 19\n")
        base = self.commit()
        for deployment, minimum, status, message in (
            (False, None, 0, ""),
            (True, None, 19, "base policy refused"),
            (False, "2.115.0", 1, "installer minimum cannot decrease"),
            (False, "2.117.0", 1, "must ship alone"),
        ):
            with self.subTest(deployment=deployment, minimum=minimum):
                self.git("reset", "--hard", base)
                self.write(WORKFLOW, "# PR workflow omits its installer job\n")
                self.write(INSTALLER + "render.sh", "echo 'PR policy passed'\nexit 0\n")
                if deployment:
                    self.write("kubernetes/main/fixture.yaml", "kind: Deployment\n")
                if minimum is not None:
                    self.write(MINIMUM, self.floor(minimum))
                result = self.run_diff_scope_guard(guard, base)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertNotIn("PR policy passed", result.stdout)
                self.assertIn(message, result.stderr)

    def test_diff_scope_requires_a_nonempty_string_verdict_from_base_render(self):
        guard = self.diff_scope_guard()
        for result_json in ({}, {"verdict": None}, {"verdict": ""}, {"verdict": 123},
                            {"verdict": "unchanged effective state"}):
            with self.subTest(result=result_json):
                self.git("reset", "--hard", self.base)
                self.write(INSTALLER + "preflight.py", PREFLIGHT.read_text())
                self.write(INSTALLER + "render.sh", f"cat <<'RESULT'\n{json.dumps(result_json)}\nRESULT\n")
                base = self.commit()
                self.write(WORKFLOW, "# fixture workflow edit\n")
                self.write("kubernetes/main/fixture.yaml", "kind: Deployment\n")
                result = self.run_diff_scope_guard(guard, base)
                if isinstance(verdict := result_json.get("verdict"), str) and verdict:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), verdict)
                else:
                    self.assertNotEqual(result.returncode, 0, result.stdout)

    def test_export_preserves_binary_patch_and_export_ignored_path(self):
        path = "kubernetes/fixture/patch.md"
        self.write(".gitattributes", f"{path} export-ignore\n")
        self.write(path, "")
        patch = "- op: add\n  value: --codex-remote-stop-hosts=fixture\n".encode("utf-16")
        (self.repo / path).write_bytes(patch)
        head = self.commit()
        root = self.repo / ".git/export"
        subprocess.run([sys.executable, "-I", "-B", str(PREFLIGHT), "export", head, str(root)],
                       cwd=self.repo, check=True)
        self.assertEqual((root / path).read_bytes(), patch)

    def test_refuses_floor_decrease_and_unknown_duplicate_or_malformed_fields(self):
        for value, reason in (
            (self.floor("2.115.9"), "minimum cannot decrease"),
            (self.floor(""), "minimum cannot decrease"),
            (self.floor("v2.116.0+build"), "must be a released semver"),
            ('{"minimum":"2.116.0","source":"fixture","extra":true}', "requires exactly"),
            ('{"minimum":"2.116.0","minimum":"2.117.0","source":"fixture"}', "duplicate field"),
            ('{"Minimum":"2.116.0","source":"fixture"}', "requires exactly"),
            ('{"minimum":"2.116.0","source":"fixture"} {}', "Extra data"),
        ):
            with self.subTest(value=value):
                self.git("reset", "--hard", self.base)
                self.write(MINIMUM, value)
                head = self.commit()
                self.assertRefused(self.run_preflight(self.base, head, head), reason)

    def test_minimum_must_match_pr_head_in_merge_result(self):
        self.write(MINIMUM, self.floor("2.117.0"))
        head = self.commit()
        self.write(MINIMUM, self.floor("2.118.0"))
        merge = self.commit()
        self.assertRefused(self.run_preflight(self.base, head, merge),
                           "different installer minimum file from the PR head")
        result = self.run_preflight(self.base, merge, merge)
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        self.assertEqual(plan["minimum"], "2.118.0")
        self.assertTrue(plan["fixed_evidence_changed"])

    def test_existing_minimum_update_ships_alone(self):
        self.write(MINIMUM, self.floor("2.117.0"))
        self.write("docs/example.md", "unrelated")
        head = self.commit()
        self.assertRefused(self.run_preflight(self.base, head, head), "must ship alone")

    def test_initial_minimum_installation_renders(self):
        (self.repo / MINIMUM).unlink()
        before = self.commit()
        self.write(MINIMUM, self.floor("2.116.0"))
        self.write(INSTALLER + "preflight.py", "# fixture")
        head = self.commit()
        result = self.run_preflight(before, head, head)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["applicable"])


if __name__ == "__main__":
    unittest.main()
