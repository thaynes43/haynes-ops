"""Miniature Flux clusters rendered with Kustomize and an offline Helm chart."""

import asyncio
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import chdir
from unittest.mock import patch

import yaml
from flux_local import command

from effective import AGENT_IMAGE, OPERATOR, OPERATOR_IMAGE, Snapshot, decide
from render import BOOTSTRAP_URL, compare, documents, read_templates, render

KUSTOMIZE = "kustomize.config.k8s.io/v1beta1"
FLUX = "kustomize.toolkit.fluxcd.io/v1"
SOURCE = "source.toolkit.fluxcd.io/v1"
RELEASE = "helm.toolkit.fluxcd.io/v2"
ROOT = "kubernetes/main/flux"
APPS = "kubernetes/main/apps"
NAMESPACE = "dev-env-system"
STOP = "--codex-remote-stop-hosts"
NAMED = f"{STOP}=fixture-host"
PRIMARY = f"{AGENT_IMAGE}@sha256:" + "a" * 64
ROLLOUT = f"{AGENT_IMAGE}@sha256:" + "b" * 64
OVERRIDE = f"{AGENT_IMAGE}@sha256:" + "c" * 64
PLAN = {"installer_code_changed": False, "minimum_changed": False, "minimum": "2.116.0"}


def obj(api, kind, name, namespace=NAMESPACE, **fields):
    return {"apiVersion": api, "kind": kind, "metadata": {"name": name, "namespace": namespace}, **fields}


def ks(name, path):
    return obj(FLUX, "Kustomization", name, "flux-system", spec={
        "path": path, "sourceRef": {"kind": "GitRepository", "name": "haynes-ops"},
    })


def configmap(name="dev-env-templates", namespace=NAMESPACE, image=PRIMARY, rollout=ROLLOUT):
    return obj("v1", "ConfigMap", name, namespace, data={"templates.yaml": yaml.safe_dump({
        "image": image, "rollout": {"newSessionsOnlyImage": rollout},
    })})


def chart_release(*args, command=None, env=(), image=OPERATOR_IMAGE + ":fixture"):
    spec = {
        "chart": {"spec": {"chart": "./kubernetes/chart", "sourceRef": {
            "kind": "GitRepository", "name": "haynes-ops", "namespace": "flux-system",
        }}},
        "values": {"args": list(args), "command": command or [], "env": list(env), "image": image},
    }
    return obj(RELEASE, "HelmRelease", "dev-env-operator", spec=spec)


def deployment(name, *args, namespace=NAMESPACE, command=None):
    return obj("apps/v1", "Deployment", name, namespace, spec={"template": {"spec": {"containers": [
        {"name": "operator", "image": OPERATOR_IMAGE + ":fixture", "args": list(args), "command": command or []},
    ]}}})


class Cluster:
    def __init__(self, root):
        self.root = root
        self.artifacts = {}

    def put(self, path, data):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, bytes):
            file.write_bytes(data)
        else:
            file.write_text(data if isinstance(data, str) else yaml.safe_dump(data))

    def kustomization(self, path, resources, **extra):
        self.put(f"{path}/kustomization.yaml", {
            "apiVersion": KUSTOMIZE, "kind": "Kustomization", "resources": resources, **extra,
        })

    def fixture(self, *args, **kwargs):
        self.kustomization(ROOT, ["cluster.yaml", "source.yaml", "apps.yaml", "controllers.yaml", "controller-source.yaml"])
        self.put(f"{ROOT}/cluster.yaml", ks("cluster", f"./{ROOT}"))
        self.put(f"{ROOT}/source.yaml", obj(SOURCE, "GitRepository", "haynes-ops", "flux-system", spec={
            "url": "https://github.com/thaynes43/haynes-ops", "ref": {"branch": "main"},
            "ignore": "/*\n!/kubernetes\n",
        }))
        self.put(f"{ROOT}/apps.yaml", ks("cluster-apps", f"./{APPS}"))
        flux = ks("flux", "./")
        flux["spec"]["sourceRef"] = {"kind": "OCIRepository", "name": "flux-manifests"}
        self.put(f"{ROOT}/controllers.yaml", flux)
        # This fixture Deployment models a Flux image bump without changing the
        # operator image family.
        self.controller("v2.10.1")
        self.kustomization(APPS, ["operator.yaml", "templates.yaml"])
        self.put(f"{APPS}/operator.yaml", ks("operator", f"./{APPS}/operator"))
        self.put(f"{APPS}/templates.yaml", ks("templates", f"./{APPS}/templates"))
        self.kustomization(f"{APPS}/operator", ["release.yaml"], components=["../../shared/app-template"])
        self.put("kubernetes/main/shared/app-template/kustomization.yaml", {
            "apiVersion": "kustomize.config.k8s.io/v1alpha1", "kind": "Component",
            "commonAnnotations": {"fixture/chart-component": "before"},
        })
        self.kustomization(f"{APPS}/templates", ["config.yaml"])
        self.put(f"{APPS}/templates/config.yaml", configmap())
        self.put(f"{APPS}/operator/release.yaml", chart_release(*args, **kwargs))
        self.put("kubernetes/chart/Chart.yaml", {"apiVersion": "v2", "name": "fixture", "version": "0.1.0"})
        self.put("kubernetes/chart/templates/deployment.yaml", '''apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
spec:
  template:
    spec:
      containers:
        - name: operator
          image: {{ .Values.image | quote }}
          command: {{ .Values.command | toJson }}
          args: {{ .Values.args | toJson }}
          env: {{ .Values.env | toJson }}
''')
        return self

    def controller(self, tag):
        doc = deployment("flux-controller")
        doc["spec"]["template"]["spec"]["containers"][0]["image"] = f"ghcr.io/fluxcd/helm-controller:{tag}"
        self.put(f"{ROOT}/controller-source.yaml", obj(SOURCE, "OCIRepository", "flux-manifests", "flux-system", spec={
            "url": BOOTSTRAP_URL, "ref": {"tag": tag},
        }))
        artifact = self.root / "fixtures" / tag
        artifact.mkdir(parents=True, exist_ok=True)
        (artifact / "controllers.yaml").write_text(yaml.safe_dump(doc))
        self.artifacts[f"{BOOTSTRAP_URL}:{tag}"] = artifact

    def extra_owner(self, doc):
        self.kustomization(APPS, ["operator.yaml", "templates.yaml", "another.yaml"])
        self.put(f"{APPS}/another.yaml", ks("other-owner", f"./{APPS}/elsewhere"))
        self.kustomization(f"{APPS}/elsewhere", ["resource.yaml"])
        self.put(f"{APPS}/elsewhere/resource.yaml", doc)

    def snapshot(self):
        subprocess.run(["git", "init", "-q", self.root], check=True)
        command._SEM = asyncio.Semaphore(2)
        with tempfile.TemporaryDirectory() as dirname, chdir(self.root):
            cache = Path(dirname)
            snapshot = Snapshot()
            asyncio.run(render(self.root, cache, cache, self.artifacts, snapshot))
            return snapshot


class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        shared = tempfile.TemporaryDirectory()
        cls.addClassCleanup(shared.cleanup)
        cls.shared = Path(shared.name)
        cls.base = Cluster(cls.shared / "empty").fixture().snapshot()
        cls.named = Cluster(cls.shared / "named").fixture(NAMED).snapshot()

    def fixture(self, *args, **kwargs):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        return Cluster(Path(scratch.name)).fixture(*args, **kwargs)

    def check(self, base, merge, plan=PLAN):
        return decide(base, merge, plan, read_templates)

    def test_env_expansion_in_helm_values(self):
        for value, variables in (
            ("$(A)$(B)", {"A": "--codex-remote-", "B": "stop-hosts=fixture-host"}),
            ("--codex-remote-$(X)", {"X": "stop-hosts=fixture-host"}),
            ("--templates-$(X)=other", {"X": "name"}),
            ("--templates-name=${TEMPLATES}", {}),
            (f"{STOP}=$(HOST)", {"HOST": "fixture-host"}),
        ):
            with self.subTest(value=value):
                env = [{"name": name, "value": payload} for name, payload in variables.items()]
                rendered = self.fixture(value, env=env).snapshot()
                with self.assertRaisesRegex(ValueError, "environment expansion"):
                    self.check(self.named, rendered)
                if not rendered.names:
                    verdict, images = self.check(self.base, rendered)
                    self.assertIn("warning:", verdict)
                    self.assertEqual(images, [])

    def test_patches_render_from_escaped_lines_markdown_and_utf16(self):
        target = {"kind": "HelmRelease", "name": "dev-env-operator"}
        patch = f"- op: add\n  path: /spec/values/args/-\n  value: {NAMED}\n"
        for form in ("split-line", "markdown", "utf16"):
            with self.subTest(form=form):
                tree = self.fixture()
                if form == "split-line":
                    inline = patch.replace(NAMED, f'"--codex-remote-\\\n    stop-hosts=fixture-host"')
                    change = {"target": target, "patch": inline}
                else:
                    name = "patch.md" if form == "markdown" else "patch.yaml"
                    tree.put(f"{APPS}/operator/{name}", patch if form == "markdown" else patch.encode("utf-16"))
                    change = {"target": target, "path": name}
                tree.kustomization(f"{APPS}/operator", ["release.yaml"], patches=[change])
                merged = tree.snapshot()
                self.assertEqual(merged.names, {"fixture-host"})
                self.assertEqual(self.check(self.base, merged), ("qualify candidate digests", [PRIMARY, ROLLOUT]))

    def test_second_operator_in_another_namespace(self):
        for value, reason in (("$(A)$(B)", "environment expansion"), (NAMED, "more than one rendered operator workload")):
            with self.subTest(value=value):
                tree = self.fixture(NAMED)
                second = deployment("second-operator", value, namespace="other")
                second["spec"]["template"]["spec"]["containers"][0]["env"] = [
                    {"name": "A", "value": "--codex-remote-"},
                    {"name": "B", "value": "stop-hosts=fixture-host"},
                ]
                tree.extra_owner(second)
                with self.assertRaisesRegex(ValueError, reason):
                    self.check(self.named, tree.snapshot())

    def test_codex_override_without_provably_unnamed_target_is_qualified(self):
        merged = self.fixture(NAMED, "--codex-rc-agent-image", OVERRIDE).snapshot()
        self.assertEqual(self.check(self.named, merged), ("qualify candidate digests", [PRIMARY, ROLLOUT, OVERRIDE]))
        self.assertEqual(self.check(self.base, merged)[1], [PRIMARY, ROLLOUT, OVERRIDE])

    def test_excluded_agent_image_flags_do_not_trigger_probes_or_require_pins(self):
        for flag in ("pilot-agent-image", "task-pilot-agent-image", "remote-pilot-agent-image",
                     "coordinator-instruction-agent-image", "task-budget-worker-image", "future-image-flag"):
            with self.subTest(flag=flag):
                created = self.fixture(NAMED, f"--{flag}", OVERRIDE).snapshot()
                self.assertEqual(self.check(self.base, created)[1], [PRIMARY, ROLLOUT])
                self.assertEqual(self.check(self.named, created)[1], [])
        unpinned = self.fixture(NAMED, "--pilot-agent-image=registry.example.com/agent:latest").snapshot()
        self.assertEqual(self.check(self.base, unpinned)[1], [PRIMARY, ROLLOUT])

    def test_exact_other_codex_rc_target_is_excluded_and_retargeting_qualifies(self):
        pin = f"--codex-rc-agent-image={OVERRIDE}"
        uid = "11111111-2222-3333-4444-555555555555"
        other = self.fixture(NAMED, pin, f"--codex-rc-agent-session=somewhere-else/{uid}").snapshot()
        named = self.fixture(NAMED, pin, f"--codex-rc-agent-session=fixture-host/{uid}").snapshot()
        self.assertEqual(self.check(self.base, other)[1], [PRIMARY, ROLLOUT])
        self.assertEqual(self.check(self.named, other)[1], [])
        self.assertEqual(self.check(other, named)[1], [PRIMARY, ROLLOUT, OVERRIDE])

    def test_duplicate_templates_configmap_from_a_second_flux_owner_refuses(self):
        tree = self.fixture(NAMED)
        tree.extra_owner(configmap(image=OVERRIDE))
        with self.assertRaisesRegex(ValueError, "exactly one rendered templates ConfigMap"):
            self.check(self.named, tree.snapshot())

    def test_templates_lookup_and_rollout_use_rendered_values(self):
        tree = self.fixture(NAMED, "--templates-name", "alternate", "--templates-namespace=elsewhere")
        tree.put(f"{APPS}/templates/config.yaml", configmap("alternate", "elsewhere", PRIMARY, OVERRIDE))
        merged = tree.snapshot()
        self.assertEqual(self.check(self.named, merged)[1], [PRIMARY, OVERRIDE])
        with self.assertRaisesRegex(ValueError, "exactly one rendered templates ConfigMap"):
            self.check(self.base, self.fixture(NAMED, "--templates-name=missing").snapshot())

    def test_flux_and_shared_component_changes_leave_named_state_unchanged(self):
        tree = self.fixture(NAMED)
        tree.controller("v2.10.2")
        self.assertEqual(self.check(self.named, tree.snapshot()), ("unchanged effective state", []))
        tree.controller("v2.10.1")
        tree.put("kubernetes/main/shared/app-template/kustomization.yaml", {
            "apiVersion": "kustomize.config.k8s.io/v1alpha1", "kind": "Component",
            "commonAnnotations": {"fixture/chart-component": "after"},
        })
        self.assertEqual(self.check(self.named, tree.snapshot()), ("unchanged effective state", []))

    def test_revert_passes_even_if_base_has_stray_stop_flag(self):
        malformed = self.fixture(NAMED, NAMED).snapshot()
        self.assertEqual(self.check(malformed, self.base), ("only removes stop hosts", []))
        with self.assertRaisesRegex(ValueError, "repeats the Codex remote stop host flag"):
            self.check(self.base, malformed)
        self.assertEqual(self.check(self.named, self.base), ("only removes stop hosts", []))

    def test_rollback_must_validate_malformed_remaining_hosts(self):
        before = self.fixture(f"{NAMED},other-host").snapshot()
        after = self.fixture(NAMED, NAMED).snapshot()
        self.assertEqual(before.without_stop(), after.without_stop())
        with self.assertRaisesRegex(ValueError, "repeats the Codex remote stop host flag"):
            self.check(before, after)

    def test_revert_can_clear_the_last_name_with_a_malformed_base_template(self):
        before, after = self.fixture(NAMED), self.fixture()
        for tree in (before, after):
            malformed = configmap()
            malformed["data"]["templates.yaml"] = "image: ["
            tree.put(f"{APPS}/templates/config.yaml", malformed)
        self.assertEqual(self.check(before.snapshot(), after.snapshot()), ("only removes stop hosts", []))

    def test_installer_or_workflow_change_cannot_change_hosts_or_candidate_digests(self):
        policy_changed = {**PLAN, "installer_code_changed": True}
        with self.assertRaisesRegex(ValueError, "change installer code or workflow separately"):
            self.check(self.base, self.named, policy_changed)
        with self.assertRaisesRegex(ValueError, "change installer code or workflow separately"):
            self.check(self.named, self.base, policy_changed)
        self.assertEqual(self.check(self.named, self.named, policy_changed), ("unchanged effective state", []))

    def test_workflow_edit_with_template_digest_bump_requires_names_to_refuse(self):
        workflow_changed = {**PLAN, "installer_code_changed": True}
        for args, before in (((), self.base), ((NAMED,), self.named)):
            with self.subTest(names=args):
                tree = self.fixture(*args)
                tree.put(f"{APPS}/templates/config.yaml", configmap(rollout=OVERRIDE))
                after = tree.snapshot()
                if args:
                    with self.assertRaisesRegex(ValueError, "change installer code or workflow separately"):
                        self.check(before, after, workflow_changed)
                else:
                    self.assertEqual(self.check(before, after, workflow_changed),
                                     ("not applicable (no new stop hosts or candidate image change)", []))

    def test_helm_post_renderer_and_operator_command_are_effective(self):
        tree = self.fixture()
        release = chart_release(command=[OPERATOR])
        release["spec"]["postRenderers"] = [{"kustomize": {"patches": [{
            "target": {"kind": "Deployment", "name": "dev-env-operator"},
            "patch": f"- op: add\n  path: /spec/template/spec/containers/0/args/-\n  value: {NAMED}",
        }]}}]
        tree.put(f"{APPS}/operator/release.yaml", release)
        self.assertEqual(self.check(self.base, tree.snapshot())[1], [PRIMARY, ROLLOUT])
        direct = self.fixture(command=[OPERATOR, NAMED]).snapshot()
        self.assertEqual(self.check(self.base, direct)[1], [PRIMARY, ROLLOUT])

    def test_unresolved_helm_values_refuse_only_with_names(self):
        for ref, reason in (
            ({"kind": "ConfigMap", "name": "missing"}, "referenced Helm values ConfigMap"),
            ({"kind": "ConfigMap", "name": "other", "targetPath": "args"}, "targetPath"),
            ({"kind": "Secret", "name": "fixture-credentials"}, "Secret-backed"),
        ):
            with self.subTest(ref=ref):
                tree = self.fixture()
                release = chart_release(image="ghcr.io/example/unrelated:1")
                release["metadata"]["name"] = "unrelated"
                release["spec"]["valuesFrom"] = [ref]
                tree.extra_owner(release)
                rendered = tree.snapshot()
                verdict, images = self.check(self.base, rendered)
                self.assertIn("warning:", verdict)
                self.assertIn(reason, verdict)
                self.assertEqual(images, [])
                with self.assertRaisesRegex(ValueError, reason):
                    self.check(self.named, rendered)

    def test_secret_values_on_named_operator_refuse_even_if_other_side_has_no_names(self):
        tree = self.fixture()
        release = chart_release(NAMED)
        release["spec"]["valuesFrom"] = [{"kind": "Secret", "name": "fixture-credentials", "optional": True}]
        tree.put(f"{APPS}/operator/release.yaml", release)
        with self.assertRaisesRegex(ValueError, "Secret-backed"):
            self.check(self.base, tree.snapshot())

    def test_app_template_chart_failure_retains_explicit_operator_names(self):
        for args in ([], [NAMED]):
            with self.subTest(args=args):
                tree = self.fixture()
                release = chart_release()
                del release["spec"]["chart"]
                release["spec"]["chartRef"] = {"kind": "OCIRepository", "name": "app-template"}
                release["spec"]["values"] = {"controllers": {"operator": {"containers": {
                    "operator": {"image": {"repository": OPERATOR_IMAGE}, "args": args},
                }}}}
                tree.put(f"{APPS}/operator/release.yaml", release)
                rendered = tree.snapshot()
                if args:
                    self.assertEqual(rendered.names, {"fixture-host"})
                    with self.assertRaisesRegex(ValueError, "HelmRelease dev-env-system/dev-env-operator"):
                        self.check(self.base, rendered)
                else:
                    self.assertIn("warning:", self.check(self.base, rendered)[0])

    def test_helm_post_render_failure_preserves_names_discovered_in_chart(self):
        for args in ((), (NAMED,)):
            with self.subTest(args=args):
                tree = self.fixture()
                release = chart_release(*args)
                release["spec"]["postRenderers"] = [{"unsupported": {}}]
                tree.put(f"{APPS}/operator/release.yaml", release)
                rendered = tree.snapshot()
                if args:
                    with self.assertRaisesRegex(ValueError, "unsupported HelmRelease postRenderer"):
                        self.check(self.base, rendered)
                else:
                    self.assertIn("warning:", self.check(self.base, rendered)[0])

    def test_keeper_broker_and_agent_run_cronjob_do_not_count_as_operators(self):
        keeper = deployment("keeper", "$(POD_NAME)", NAMED, command=["/usr/local/bin/dev-env-keeper"])
        broker = deployment("broker", "broker", "$(POD_NAME)", NAMED)
        worker = deployment("worker", "$(POD_NAME)", NAMED, command=["/usr/local/bin/agent-run"])
        cron = obj("batch/v1", "CronJob", "agent-run", spec={
            "schedule": "0 0 * * *", "jobTemplate": {"spec": worker["spec"]},
        })
        for args, before in (((), self.base), ((NAMED,), self.named)):
            for doc in (keeper, broker, cron):
                with self.subTest(args=args, kind=doc["kind"], name=doc["metadata"]["name"]):
                    tree = self.fixture(*args)
                    tree.extra_owner(doc)
                    self.assertEqual(self.check(before, tree.snapshot()), ("unchanged effective state", []))

    def test_operator_repository_normalizes_registry_and_refuses_forks(self):
        for repository, supported in (
            ("GHCR.IO/thaynes43/dev-env-operator", True),
            ("GHCR.IO:443/thaynes43/dev-env-operator", True),
            ("ghcr.io/other/dev-env-operator", False),
            ("REGISTRY.EXAMPLE:8443/thaynes43/dev-env-operator", False),
        ):
            with self.subTest(repository=repository):
                merged = self.fixture(NAMED, image=f"{repository}:fixture").snapshot()
                self.assertEqual(merged.names, {"fixture-host"})
                if supported:
                    self.assertEqual(self.check(self.base, merged)[1], [PRIMARY, ROLLOUT])
                else:
                    with self.assertRaisesRegex(ValueError, "operator-mode container must use"):
                        self.check(self.base, merged)

    def test_suspend_toggles_on_operator_and_templates_ownership_chain(self):
        for path in (f"{ROOT}/cluster.yaml", f"{ROOT}/apps.yaml", f"{APPS}/operator.yaml",
                     f"{APPS}/templates.yaml", f"{APPS}/operator/release.yaml"):
            with self.subTest(path=path):
                tree = self.fixture(NAMED)
                doc = yaml.safe_load((tree.root / path).read_text())
                doc["spec"]["suspend"] = True
                tree.put(path, doc)
                suspended = tree.snapshot()
                for before, after in ((self.named, suspended), (suspended, self.named)):
                    with self.assertRaisesRegex(ValueError, "changes spec.suspend"):
                        self.check(before, after)

    def test_suspend_toggles_pass_without_names_or_outside_the_ownership_chain(self):
        tree = self.fixture()
        path = f"{APPS}/operator/release.yaml"
        release = chart_release()
        release["spec"]["suspend"] = True
        tree.put(path, release)
        self.assertEqual(self.check(self.base, tree.snapshot()), ("unchanged effective state", []))
        tree = self.fixture(NAMED)
        tree.extra_owner(deployment("keeper", command=["/usr/local/bin/dev-env-keeper"]))
        path = f"{APPS}/another.yaml"
        other = yaml.safe_load((tree.root / path).read_text())
        other["spec"]["suspend"] = True
        tree.put(path, other)
        self.assertEqual(self.check(self.named, tree.snapshot()), ("unchanged effective state", []))

    def test_nested_manifest_lists_preserve_every_configmap(self):
        wrapped = {"apiVersion": "v1", "kind": "List", "items": [
            configmap(),
            {"apiVersion": "v1", "kind": "List", "items": [configmap(image=OVERRIDE)]},
        ]}
        self.assertEqual(list(documents(yaml.safe_dump(wrapped))), [configmap(), configmap(image=OVERRIDE)])

    def test_helm_oci_notices_are_not_manifest_objects(self):
        digest = "a" * 64
        text = f"Pulled: ghcr.io/example/chart:1.0.0\nDigest: sha256:{digest}\nmetadata: {{}}\n---\nkind: Secret\n"
        self.assertEqual(list(documents(text)), [])
        with self.assertRaisesRegex(ValueError, "manifest has no kind"):
            list(documents("spec: {}\n"))

    def test_unknown_git_artifact_refuses(self):
        tree = self.fixture(NAMED)
        tree.put(f"{ROOT}/source.yaml", obj(SOURCE, "GitRepository", "haynes-ops", "flux-system", spec={
            "url": "https://github.com/example/other", "ref": {"branch": "main"},
            "ignore": "/*\n!/kubernetes\n",
        }))
        with self.assertRaisesRegex(ValueError, "cannot resolve the local Flux Git artifact"):
            self.check(self.named, tree.snapshot())

    def test_unpinned_candidate_refuses(self):
        merged = self.fixture(NAMED, f"--codex-rc-agent-image={AGENT_IMAGE}:mutable").snapshot()
        with self.assertRaisesRegex(ValueError, "sha256 digest"):
            self.check(self.named, merged)

    def test_minimum_bootstrap_cannot_change_host_names_or_images(self):
        merged = self.fixture(NAMED).snapshot()
        with self.assertRaisesRegex(ValueError, "change the installer minimum separately"):
            self.check(self.base, merged, {**PLAN, "minimum_changed": True})

    def test_broken_render_warns_without_names_and_refuses_with_names_on_either_side(self):
        broken = self.fixture()
        broken.kustomization(ROOT, ["missing.yaml"])
        empty = self.fixture()
        named = self.fixture(NAMED)
        with patch("render.bootstrap", return_value=""):
            result = asyncio.run(compare(empty.root, broken.root, PLAN))
            self.assertIn("warning: merge render failed", result["verdict"])
            self.assertEqual(result["images"], [])
            for base, merge in ((named, broken), (broken, named)):
                with self.subTest(base=base.root), self.assertRaisesRegex(ValueError, "render failed"):
                    asyncio.run(compare(base.root, merge.root, PLAN))

    def test_flux_dependency_cycle_does_not_hide_names_in_same_tree(self):
        broken = self.fixture(NAMED)
        broken.extra_owner(configmap(name="unrelated"))
        unrelated = ks("other-owner", f"./{APPS}/elsewhere")
        unrelated["spec"]["dependsOn"] = [{"name": "other-owner"}]
        broken.put(f"{APPS}/another.yaml", unrelated)
        rendered = broken.snapshot()
        self.assertEqual(rendered.names, {"fixture-host"})
        with self.assertRaisesRegex(ValueError, "Flux discovery"):
            self.check(self.base, rendered)

    def test_discovery_recovery_keeps_names_from_supported_helm_configmap_values(self):
        tree = self.fixture()
        release = chart_release()
        del release["spec"]["values"]["args"]
        release["spec"]["valuesFrom"] = [{"kind": "ConfigMap", "name": "operator-settings"}]
        tree.put(f"{APPS}/operator/release.yaml", release)
        tree.put(f"{APPS}/operator/names.yaml", obj("v1", "ConfigMap", "operator-settings", data={
            "values.yaml": yaml.safe_dump({"args": [NAMED]}),
        }))
        tree.kustomization(f"{APPS}/operator", ["release.yaml", "names.yaml"])
        self.assertEqual(tree.snapshot().names, {"fixture-host"})

        tree.extra_owner(configmap(name="unrelated"))
        unrelated = ks("other-owner", f"./{APPS}/elsewhere")
        unrelated["spec"]["dependsOn"] = [{"name": "other-owner"}]
        tree.put(f"{APPS}/another.yaml", unrelated)
        with self.assertRaisesRegex(ValueError, "Flux discovery"):
            self.check(self.base, tree.snapshot())

    def test_unresolved_helm_chart_reference_does_not_hide_names_in_same_tree(self):
        broken = self.fixture(NAMED)
        release = chart_release(image="ghcr.io/example/unrelated:1")
        release["metadata"]["name"] = "unrelated"
        del release["spec"]["chart"]
        release["spec"]["chartRef"] = {"kind": "HelmChart", "name": "missing"}
        broken.extra_owner(release)
        rendered = broken.snapshot()
        self.assertEqual(rendered.names, {"fixture-host"})
        with self.assertRaisesRegex(ValueError, "Flux discovery"):
            self.check(self.base, rendered)

    def test_missing_kustomization_directory_does_not_hide_names_in_same_tree(self):
        for args in ((), (NAMED,)):
            with self.subTest(args=args):
                broken = self.fixture(*args)
                broken.extra_owner(configmap(name="unrelated"))
                broken.put(f"{APPS}/another.yaml", ks("other-owner", "./does-not-exist"))
                rendered = broken.snapshot()
                if args:
                    self.assertEqual(rendered.names, {"fixture-host"})
                    with self.assertRaisesRegex(ValueError, "Kustomization flux-system/other-owner"):
                        self.check(self.base, rendered)
                else:
                    self.assertIn("warning:", self.check(self.base, rendered)[0])

    def test_unrelated_kustomization_failure_does_not_hide_names_in_same_tree(self):
        broken = self.fixture(NAMED)
        broken.extra_owner(configmap(name="unrelated"))
        broken.kustomization(f"{APPS}/elsewhere", ["missing.yaml"])
        with self.assertRaisesRegex(ValueError, "Kustomization flux-system/other-owner"):
            self.check(self.base, broken.snapshot())


if __name__ == "__main__":
    unittest.main()
