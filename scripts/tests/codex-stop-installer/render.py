"""Render Git trees with the pinned Flux Local toolchain before making a decision."""

import argparse
import asyncio
from contextlib import chdir, contextmanager
from dataclasses import replace
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

import yaml
from flux_local import command, git_repo, helm, kustomize, values
from flux_local.manifest import ConfigMap, HelmChartSource, HelmRelease, HelmRepository, Kustomization, OCIRepository
from flux_local.visitor import HelmVisitor

from effective import STOP, Snapshot, arguments, decide, image_repository, operator_argv

FLUX_PATH = "kubernetes/main/flux"
LOCAL_SOURCE = ("GitRepository", "flux-system", "haynes-ops")
LOCAL_URL = "https://github.com/thaynes43/haynes-ops"
BOOTSTRAP_SOURCE = ("OCIRepository", "flux-system", "flux-manifests")
BOOTSTRAP_URL = "oci://ghcr.io/fluxcd/flux-manifests"


SafeLoader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


class UniqueKeys(SafeLoader):
    def construct_mapping(self, node, deep=False):
        mapping = super().construct_mapping(node, deep=deep)
        if len(mapping) != len(node.value):
            raise ValueError("duplicate key in rendered templates.yaml")
        return mapping


def read_templates(data):
    try:
        return yaml.load(data, Loader=UniqueKeys)
    except yaml.YAMLError:
        raise ValueError("invalid rendered templates.yaml") from None


def document_objects(doc):
    if doc is None:
        return
    if not isinstance(doc, dict):
        raise ValueError("rendered manifest is not an object")
    if "kind" not in doc:
        # Helm 4.2 emits OCI pull notices on stdout. Flux Local's Kustomize
        # grep can pass them through as a standalone YAML map.
        if (set(doc) <= {"Pulled", "Digest", "metadata"} and isinstance(doc.get("Pulled"), str)
                and re.fullmatch(r"sha256:[a-f0-9]{64}", str(doc.get("Digest")))):
            return
        raise ValueError("rendered manifest has no kind")
    if doc["kind"] == "List":
        for item in doc["items"]:
            yield from document_objects(item)
    elif doc["kind"] not in {"Secret", "CustomResourceDefinition"}:
        yield doc


def documents(text):
    for doc in yaml.load_all(text, Loader=SafeLoader):
        yield from document_objects(doc)


def key(doc, default_namespace="default"):
    return doc["metadata"].get("namespace", default_namespace), doc["metadata"]["name"]


def safe_reason(error):
    if type(error) is ValueError:
        return str(error)
    # Flux Local exceptions can contain manifests or credential-bearing URLs.
    message = str(error).lower()
    for clue, explanation in (
        ("failed to create cache directory", "cannot create Helm's content cache"),
        ("401 unauthorized", "registry access denied (401)"),
        ("403 forbidden", "registry access denied (403)"),
        ("429 too many requests", "registry rate limit (429)"),
        ("timeout", "renderer dependency timed out"),
    ):
        if clue in message:
            return explanation
    return type(error).__name__


async def checked_output(argv):
    result = await asyncio.create_subprocess_exec(*map(str, argv), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    stdout, _ = await result.communicate()
    if result.returncode:
        raise ValueError(f"{argv[0]} {argv[1]} failed (exit {result.returncode})")
    return stdout


async def post_render(text, spec):
    # Flux helm-controller runs a Kustomize build per postRenderer, in order.
    for entry in spec.get("postRenderers", []):
        if set(entry) != {"kustomize"} or set(entry["kustomize"]) - {"patches", "images"}:
            raise ValueError("unsupported HelmRelease postRenderer")
        with tempfile.TemporaryDirectory(prefix="j44-post-render-") as directory:
            root = Path(directory)
            # Helm and Flux Local can leave comment-only document separators.
            # The Kustomize version in the Flux Local image rejects those.
            manifests = yaml.safe_dump_all(documents(text), sort_keys=False, explicit_start=True)
            (root / "helm.yaml").write_text(manifests)
            patches = entry["kustomize"].get("patches", [])
            if any(set(patch) - {"patch", "target"} for patch in patches):
                raise ValueError("unsupported HelmRelease postRenderer patch")
            (root / "kustomization.yaml").write_text(json.dumps({
                "apiVersion": "kustomize.config.k8s.io/v1beta1", "kind": "Kustomization",
                "resources": ["helm.yaml"], **entry["kustomize"],
            }))
            text = (await checked_output(["kustomize", "build", root])).decode()
    return text


async def bootstrap(kustomization, spec, cache_root, cache):
    # The existing Flux controller bundle is the cluster's non-Git
    # Kustomization. Flux Local's default traversal skips OCI Kustomizations.
    ref = spec.get("ref", {})
    if spec["url"] != BOOTSTRAP_URL or spec.get("secretRef") or spec.get("layerSelector"):
        raise ValueError("cannot resolve the Flux bootstrap OCI source offline")
    if digest := ref.get("digest"):
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise ValueError("invalid Flux bootstrap OCI digest")
        image = f"{BOOTSTRAP_URL}@{digest}"
    elif tag := ref.get("tag"):
        if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
            raise ValueError("invalid Flux bootstrap OCI release tag")
        image = f"{BOOTSTRAP_URL}:{tag}"
    else:
        raise ValueError("Flux bootstrap OCI source must select a release tag or digest")
    if image not in cache:
        root = cache_root / f"artifact-{len(cache)}"
        root.mkdir()
        await checked_output(["flux", "pull", "artifact", image, "--output", root])
        cache[image] = root
    root = cache[image]
    ks = Kustomization.parse_doc(kustomization)
    path = (root / ks.path).resolve()
    if not path.is_relative_to(root):
        raise ValueError("Flux bootstrap path must stay inside the OCI artifact")
    return await kustomize.flux_build(ks, path).run()


def validate_git_source(spec):
    ignore = [line.strip() for line in spec.get("ignore", "").splitlines()
              if line.strip() and not line.lstrip().startswith("#")]
    if (spec.get("url") != LOCAL_URL or spec.get("ref") != {"branch": "main"}
            or ignore != ["/*", "!/kubernetes"] or spec.get("include") or spec.get("sparseCheckout")):
        raise ValueError("cannot resolve the local Flux Git artifact from the committed Kubernetes tree")


@contextmanager
def record_failure(snapshot, phase):
    try:
        yield
    except Exception as err:
        snapshot.issues.append(f"{phase}: {safe_reason(err)}")


class PartialBuilder(git_repo.CachableBuilder):
    """Keep discovering other Flux owners if one Kustomization fails to build."""

    def __init__(self, snapshot):
        super().__init__()
        self.snapshot = snapshot
        self.successful = {}

    async def build(self, definition, path):
        with record_failure(self.snapshot, f"Kustomization {definition.namespace}/{definition.name}"):
            cmd = await super().build(definition, path)
            self.successful[(definition.namespace, definition.name)] = definition, cmd
            return cmd
        return kustomize.Kustomize([kustomize.Stash(b"")])


def declared_app_template_names(release):
    # A failed app-template render can still expose names explicitly declared
    # on its operator container. Use these only to refuse incomplete evidence.
    if release.chart.name != "app-template":
        return
    for controller in (release.values or {}).get("controllers", {}).values():
        if not controller.get("enabled", True):
            continue
        for container in controller.get("containers", {}).values():
            image = (container.get("image") or {}).get("repository")
            if not container.get("enabled", True) or not image_repository(image).endswith("/dev-env-operator"):
                continue
            invocation = operator_argv(container)
            if invocation is not None:
                for name, value, _ in arguments(invocation[2]):
                    if name == STOP and value:
                        yield from value.split(",")


async def render(root, helm_cache, cache_root, artifacts, snapshot):
    query = git_repo.ResourceSelector(path=git_repo.PathSelector(path=root / FLUX_PATH))
    query.kustomization.namespace = query.helm_release.namespace = None
    query.kustomization.skip_secrets = True
    query.kustomization.skip_crds = True
    helm_visitor = HelmVisitor()
    rendered_kustomizations = set()
    kustomizations, releases, sources, settings = {}, {}, {}, {}
    helm_sources = {}
    helm_charts = {}
    helm_source_types = {"HelmRepository": HelmRepository, "OCIRepository": OCIRepository}

    async def collect_kustomization(_path, ks, cmd):
        owner = ("Kustomization", ks.namespace, ks.name)
        rendered_kustomizations.add(owner)
        for doc in documents(await cmd.run()):
            kind = doc.get("kind")
            api_version = doc.get("apiVersion", "")
            if api_version.startswith("source.toolkit.fluxcd.io/") and kind in (*helm_source_types, "HelmChart"):
                identity = key(doc, ks.target_namespace or "default")
                normalized = {**doc, "metadata": {**doc["metadata"], "namespace": identity[0]}}
                if kind == "HelmChart":
                    helm_charts[identity] = normalized
                else:
                    helm_sources[(kind, *identity)] = normalized
            if kind == "Kustomization" and api_version.startswith("kustomize.toolkit.fluxcd.io/"):
                identity = key(doc)
                if identity in kustomizations:
                    raise ValueError("duplicate rendered Flux Kustomization")
                kustomizations[identity] = doc
                child = ("Kustomization", *identity)
                snapshot.owners[child] = (None if child == owner else owner, doc["spec"].get("suspend", False))
            elif kind == "HelmRelease" and api_version.startswith("helm.toolkit.fluxcd.io/"):
                identity = key(doc, ks.target_namespace or "default")
                if identity in releases:
                    raise ValueError("duplicate rendered HelmRelease")
                spec = doc["spec"]
                if spec.get("kubeConfig"):
                    snapshot.issues.append(f"HelmRelease {identity[0]}/{identity[1]}: cannot render a remote HelmRelease")
                releases[identity] = owner, {**doc, "metadata": {**doc["metadata"], "namespace": identity[0]}}
                snapshot.owners[("HelmRelease", *identity)] = (owner, spec.get("suspend", False))
            elif kind in {"GitRepository", "OCIRepository"} and api_version.startswith("source.toolkit.fluxcd.io/"):
                identity = (kind, *key(doc, ks.target_namespace or "default"))
                if identity in sources and sources[identity] != doc["spec"]:
                    raise ValueError("conflicting rendered Flux source definitions")
                sources[identity] = doc["spec"]
            else:
                if kind == "ConfigMap":
                    identity = key(doc, ks.target_namespace or "default")
                    normalized = {**doc, "metadata": {**doc["metadata"], "namespace": identity[0]}}
                    settings.setdefault(identity, []).append((owner, normalized))
                snapshot.add(doc, owner, ks.target_namespace or "default")

    query.kustomization.visitor = git_repo.ResourceVisitor(func=collect_kustomization)
    query.helm_repo.visitor = query.oci_repo.visitor = helm_visitor.repo_visitor()
    query.helm_release.visitor = helm_visitor.release_visitor()
    # Let discovery reach healthy owners even if a sibling path is missing.
    # The source validation below records unreachable local Kustomizations.
    options = git_repo.Options(skip_kustomize_path_validation=True)
    builder = PartialBuilder(snapshot)
    try:
        await git_repo.build_manifest(selector=query, builder=builder, options=options)
    except Exception as err:
        snapshot.issues.append(f"Flux discovery: {safe_reason(err)}")
        # Flux Local validates dependencies and chart references for the entire
        # graph before calling Helm visitors. Reuse successful Kustomize builds
        # to discover names from independently renderable workloads.
        for identity, (definition, cmd) in tuple(builder.successful.items()):
            if ("Kustomization", *identity) not in rendered_kustomizations:
                with record_failure(snapshot, f"Kustomization {identity[0]}/{identity[1]}"):
                    await collect_kustomization(None, definition, cmd)
        known_repos = {(repo.kind, repo.namespace, repo.name) for repo in helm_visitor.repos}
        for identity, doc in helm_sources.items():
            if identity not in known_repos:
                with record_failure(snapshot, f"{identity[0]} {identity[1]}/{identity[2]}"):
                    helm_visitor.repos.append(helm_source_types[identity[0]].parse_doc(doc))
        chart_refs = {}
        for identity, doc in helm_charts.items():
            with record_failure(snapshot, f"HelmChart {identity[0]}/{identity[1]}"):
                source = HelmChartSource.parse_doc(doc)
                chart_refs[source.resource_full_name] = source
        config_maps = {}
        for identity, records in settings.items():
            for owner, doc in records:
                with record_failure(snapshot, f"ConfigMap {identity[0]}/{identity[1]}"):
                    config_maps.setdefault(owner, []).append(ConfigMap.parse_doc(doc))
        known_releases = {(release.namespace, release.name) for release in helm_visitor.releases}
        for identity, (owner, doc) in releases.items():
            if identity not in known_releases:
                with record_failure(snapshot, f"HelmRelease {identity[0]}/{identity[1]}"):
                    release = HelmRelease.parse_doc(doc)
                    release.resolve_chart_ref(chart_refs)
                    with record_failure(snapshot, f"HelmRelease {identity[0]}/{identity[1]} values"):
                        definition, _ = builder.successful[owner[1:]]
                        ks = replace(definition, config_maps=config_maps.get(owner, []), secrets=[])
                        release = values.expand_value_references(release, ks)
                    helm_visitor.releases.append(release)
    with record_failure(snapshot, "Flux Git source"):
        validate_git_source(sources.get(LOCAL_SOURCE, {}))

    for identity, doc in kustomizations.items():
        owner = ("Kustomization", *identity)
        with record_failure(snapshot, f"Kustomization {identity[0]}/{identity[1]}"):
            spec = doc["spec"]
            source = spec["sourceRef"]
            ref = (source["kind"], source.get("namespace", identity[0]), source["name"])
            if spec.get("kubeConfig"):
                raise ValueError("cannot render a remote Flux Kustomization")
            if ref == LOCAL_SOURCE and owner in rendered_kustomizations:
                continue
            if ref != BOOTSTRAP_SOURCE or ref not in sources:
                raise ValueError("cannot resolve rendered Flux Kustomization")
            text = await bootstrap(doc, sources[ref], cache_root, artifacts)
            for obj in documents(text):
                if obj.get("kind") in {"Kustomization", "HelmRelease"}:
                    raise ValueError("nested Flux resource in bootstrap artifact")
                snapshot.add(obj, owner)

    async def collect_release(release):
        identity = (release.namespace, release.name)
        expanded.add(identity)
        owner, doc = releases[identity]
        spec = doc["spec"]
        # Record incomplete values, then attempt the chart anyway to discover
        # names already explicit in its render. Never qualify a partial render.
        with record_failure(snapshot, f"HelmRelease {identity[0]}/{identity[1]}"):
            for ref in spec.get("valuesFrom", []):
                if ref.get("kind") != "ConfigMap" or ref.get("targetPath"):
                    raise ValueError("cannot resolve a Secret-backed or targetPath Helm values reference")
                matches = settings.get((release.namespace, ref["name"]), [])
                if not matches and ref.get("optional"):
                    continue
                if (len(matches) != 1 or matches[0][0] != owner
                        or ref.get("valuesKey", "values.yaml") not in (matches[0][1].get("data") or {})):
                    raise ValueError("cannot resolve a referenced Helm values ConfigMap in its Flux render")
        chart = release.chart
        if chart.repo_kind == "GitRepository" and (chart.repo_kind, chart.repo_namespace, chart.repo_name) != LOCAL_SOURCE:
            raise ValueError("cannot resolve a Helm chart from another Git artifact")
        if spec.get("chart", {}).get("spec", {}).get("valuesFiles"):
            raise ValueError("cannot resolve Helm chart valuesFiles with Flux Local")
        actual_name = spec.get("releaseName") or (
            f"{release.target_namespace}-{release.name}" if release.target_namespace else release.name
        )
        if len(actual_name) > 53:
            actual_name = f"{actual_name[:40]}-{sha256(actual_name.encode()).hexdigest()[:12]}"
        cmd = await charts.template(replace(release, name=actual_name), options)
        text = await cmd.run()
        # Keep names from the chart if a post-renderer fails. The recorded
        # failure prevents qualification whenever a name was discovered.
        with record_failure(snapshot, f"HelmRelease {identity[0]}/{identity[1]} post-render"):
            text = await post_render(text, spec)
        for doc in documents(text):
            if doc.get("kind") in {"HelmRelease", "Kustomization"} and "/" in doc.get("apiVersion", ""):
                api_version = doc["apiVersion"]
                if api_version.startswith(("helm.toolkit.fluxcd.io/", "kustomize.toolkit.fluxcd.io/")):
                    raise ValueError("nested Flux resource in HelmRelease")
            snapshot.add(doc, ("HelmRelease", *identity), release.release_namespace)

    expanded = set()
    options = helm.Options(skip_crds=True, skip_secrets=True)
    with tempfile.TemporaryDirectory(prefix="j44-helm-") as directory, helm.empty_registry_config_file():
        charts = helm.Helm(Path(directory), helm_cache)
        charts.add_repos(helm_visitor.active_repos)
        with record_failure(snapshot, "Helm repository update"):
            await charts.update()
        for release in helm_visitor.releases:
            identity = (release.namespace, release.name)
            phase = f"HelmRelease {identity[0]}/{identity[1]}"
            try:
                await collect_release(release)
            except Exception as err:
                snapshot.issues.append(f"{phase}: {safe_reason(err)}")
                with record_failure(snapshot, phase):
                    snapshot.declared_names.update(declared_app_template_names(release))
    if expanded != set(releases):
        snapshot.issues.append("not every rendered HelmRelease was inflated")
    if not rendered_kustomizations:
        snapshot.issues.append("Flux render produced no Kustomizations")


async def compare(base, merge, plan):
    # Limit concurrent Flux/Kustomize subprocesses even on large clusters.
    command._SEM = asyncio.Semaphore(2)
    with tempfile.TemporaryDirectory(prefix="j44-cache-") as scratch:
        cache = Path(scratch)
        artifacts = {}
        snapshots = []
        for label, tree in (("base", base), ("merge", merge)):
            root = cache / label
            snapshot = Snapshot()
            snapshots.append(snapshot)
            with record_failure(snapshot, "snapshot"):
                shutil.copytree(tree, root, symlinks=True)
                await checked_output(["git", "init", "-q", root])
                # Flux Local resolves Git-sourced charts relative to cwd.
                with chdir(root):
                    await render(root, cache, cache, artifacts, snapshot)
            snapshot.issues = [f"{label} render failed: {issue}" for issue in snapshot.issues]
        verdict, images = decide(*snapshots, plan, read_templates)
        return {"verdict": verdict, "images": images, "minimum": plan["minimum"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("base", "merge", "plan"):
        parser.add_argument(name, type=lambda arg: Path(arg).resolve())
    args = parser.parse_args()
    try:
        result = asyncio.run(compare(args.base, args.merge, json.loads(args.plan.read_text())))
    except (ValueError, yaml.YAMLError) as err:
        detail = str(err) if type(err) is ValueError else "invalid YAML"
        print(f"Codex stop installer refused: {detail}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
