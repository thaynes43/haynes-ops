import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from preflight import MINIMUM, OPERATOR, ROOT, SHARED_CHART, TEMPLATES

PREFLIGHT = Path(__file__).resolve().with_name("preflight.py")
STOP = "- --codex-remote-stop-hosts=fixture\n"
RELEASE = "kind: HelmRelease\n"
TEMPLATE = "image: ghcr.io/thaynes43/dev-env@sha256:" + "a" * 64 + "\n"


class PreflightTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.repo = Path(scratch.name)
        self.git("init", "--quiet")
        self.git("config", "user.name", "Installer fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.write(OPERATOR, RELEASE + "# " + STOP)
        self.write(TEMPLATES, TEMPLATE)
        self.write(MINIMUM, self.floor("2.116.0"))
        # Exercise invocation from the workflow's nested working directory.
        self.cwd = self.repo / "scripts/tests/codex-stop-installer"
        self.cwd.mkdir(parents=True)
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def write(self, relative, content):
        file = self.repo / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "--allow-empty", "-m", "installer fixture")
        return self.git("rev-parse", "HEAD")

    @staticmethod
    def floor(version):
        return json.dumps({"minimum": version, "source": "fixture"})

    def run_preflight(self, base, head, merged, actions=False):
        return subprocess.run(
            [sys.executable, "-B", str(PREFLIGHT), "actions" if actions else "plan", base, head, merged],
            cwd=self.cwd,
            env={**os.environ, "GITHUB_OUTPUT": str(self.repo / ".git/step-output")},
            text=True, capture_output=True, check=False,
        )

    def assertRefused(self, result, reason):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(reason, result.stderr)

    def test_fast_path_runs_without_go_for_initial_minimum_and_installer_edits(self):
        (self.repo / MINIMUM).unlink()
        base = self.commit()
        self.write(MINIMUM, self.floor("2.116.0"))
        self.write("scripts/tests/codex-stop-installer/main.go", "package main\n")
        self.write(f"{ROOT}/README.md", "Documentation uses " + STOP)
        head = self.commit()
        result = self.run_preflight(base, head, head, actions=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("not applicable (fast path)", result.stdout)
        self.assertEqual(
            (self.repo / ".git/step-output").read_text(),
            "applicable=false\ninstaller_changed=true\n",
        )

    def test_unrelated_pr_does_not_select_installer_tests_or_evidence(self):
        self.write("docs/example.md", "unrelated")
        head = self.commit()
        result = self.run_preflight(self.base, head, head)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(json.loads(result.stdout)["applicable"])
        self.assertFalse(json.loads(result.stdout)["installer_changed"])

    def test_wiring_changes_when_base_names_hosts_are_refused(self):
        self.write(OPERATOR, RELEASE + STOP)
        named = self.commit()
        for path, patch in (
            (f"{ROOT}/operator/app/kustomization.yaml", "patches:\n- patch: operator"),
            (SHARED_CHART + "kustomization.yaml", "patches:\n- patch: shared component"),
            (f"{ROOT}/templates/app/kustomization.yaml", "configMapGenerator:\n- files: [replacement.yaml]"),
            (f"{ROOT}/templates/app/kustomization.yaml", "patches:\n- patch: template ConfigMap"),
            (f"{ROOT}/operator/app/another-resource.yaml", "kind: Deployment"),
            ("kubernetes/main/flux/apps.yaml", "spec:\n  patches:\n  - patch: Flux stage"),
        ):
            with self.subTest(patch=patch):
                self.git("reset", "--hard", named)
                self.write(path, patch)
                head = self.commit()
                self.assertRefused(self.run_preflight(named, head, head), f"wiring change: {path}")

    def test_patch_can_introduce_first_names(self):
        for path in (
            f"{ROOT}/operator/app/kustomization.yaml",
            SHARED_CHART + "kustomization.yaml",
        ):
            with self.subTest(path=path):
                self.git("reset", "--hard", self.base)
                self.write(path, "patches:\n- patch: |\n    " + STOP)
                head = self.commit()
                self.assertRefused(self.run_preflight(self.base, head, head), path)

    def test_second_operator_in_other_paths_is_refused(self):
        for kind in ("HelmRelease", "Deployment"):
            with self.subTest(kind=kind):
                self.git("reset", "--hard", self.base)
                path = f"kubernetes/main/apps/other/elsewhere/{kind}.yaml"
                self.write(path, f"kind: {kind}\nargs:\n" + STOP)
                head = self.commit()
                self.assertRefused(self.run_preflight(self.base, head, head), path)

    def test_escaped_flag_in_alternate_workload_is_refused(self):
        path = "kubernetes/main/apps/other/alternate.yaml"
        self.write(path, r'args: ["--codex\u002dremote-stop-hosts=fixture"]')
        head = self.commit()
        self.assertRefused(self.run_preflight(self.base, head, head), path)

    def test_external_template_lookup_change_when_names_are_present_is_refused(self):
        self.write(OPERATOR, RELEASE + STOP)
        named = self.commit()
        self.write("kubernetes/main/apps/other/patch.yaml", "args: [--templates-namespace=other]")
        head = self.commit()
        self.assertRefused(self.run_preflight(named, head, head), "external templates-name or templates-namespace")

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

    def test_minimum_and_unresolved_generator_source_switch_are_refused_together(self):
        self.write(MINIMUM, self.floor("2.117.0"))
        self.write(f"{ROOT}/templates/app/kustomization.yaml", "configMapGenerator:\n- files: [replacement.yaml]")
        head = self.commit()
        self.assertRefused(self.run_preflight(self.base, head, head), "wiring change")

    def test_main_push_with_names_and_new_digest_selects_the_check(self):
        self.write(OPERATOR, RELEASE + STOP)
        prev = self.commit()
        self.write(TEMPLATES, TEMPLATE.replace("a" * 64, "b" * 64))
        head = self.commit()
        result = self.run_preflight(prev, head, head)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["applicable"])


if __name__ == "__main__":
    unittest.main()
