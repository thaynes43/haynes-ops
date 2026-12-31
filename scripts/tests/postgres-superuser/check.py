"""Report PostgreSQL superuser keys delivered to regular containers."""

import argparse
from collections import defaultdict
from pathlib import Path
import re
import warnings

from ruamel.yaml import YAML
from ruamel.yaml.error import ReusedAnchorWarning, YAMLError


WORKLOADS = {
    "CronJob", "DaemonSet", "Deployment", "Job", "Pod", "ReplicaSet",
    "ReplicationController", "StatefulSet",
}
SOURCE_KINDS = WORKLOADS | {"Cluster", "ExternalSecret", "HelmRelease", "Kustomization", "List", "Secret"}
RESOURCE_HEADER = re.compile(r"^kind:\s+['\"]?(?:" + "|".join(sorted(SOURCE_KINDS)) + r")\b", re.M)
INIT_VALUES = {"initContainers", "extraInitContainers"}
SUPERUSER_KEY = re.compile(
    r"(?<![A-Z0-9_])(?:INIT_POSTGRES_|POSTGRES_)?SUPER_(?:USER|PASS(?:WORD)?)(?![A-Z0-9_])"
)
CNPG_KEYS = {"username", "password", "uri", "jdbc-uri", "pgpass", "fqdn-uri", "fqdn-jdbc-uri"}


def documents(stream):
    # Go's Kubernetes YAML parser allows a later anchor to shadow the first.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", ReusedAnchorWarning)
        for doc in YAML(typ="safe", pure=True).load_all(stream):
            if isinstance(doc, dict):
                if doc.get("kind") == "List":
                    yield from doc.get("items", [])
                else:
                    yield doc


def read_documents(path):
    try:
        with path.open() as stream:
            return list(documents(stream))
    except YAMLError as exc:
        # YAML exceptions can echo a source line. Report location only.
        line = getattr(getattr(exc, "problem_mark", None), "line", 0) + 1
        raise ValueError(f"Invalid YAML at {path}:{line}") from None


def source_objects(root):
    objects = []
    for path in sorted(root.joinpath("kubernetes").rglob("*")):
        is_chart_template = "templates" in path.parts and {"chart", "charts"}.intersection(path.parts)
        if path.suffix not in {".yaml", ".yml"} or ".sops." in path.name or is_chart_template:
            continue
        if not RESOURCE_HEADER.search(path.read_text()):
            continue
        objects.extend((path, doc) for doc in read_documents(path))

    targets = {}
    for _, doc in objects:
        spec = doc.get("spec") or {}
        if doc.get("kind") == "Kustomization" and doc.get("apiVersion", "").startswith("kustomize.toolkit.fluxcd.io/"):
            if spec.get("path") and spec.get("targetNamespace"):
                targets[root / spec["path"]] = spec["targetNamespace"]

    for path, doc in objects:
        inherited_namespace = next((targets[p] for p in path.parents if p in targets), "default")
        yield inherited_namespace, doc


def external_superuser_keys(spec):
    template = (spec.get("target") or {}).get("template") or {}
    output = template.get("data") or {}
    inputs = spec.get("data") or []
    sensitive_inputs = {
        entry["secretKey"] for entry in inputs
        if SUPERUSER_KEY.search(entry["secretKey"])
        or SUPERUSER_KEY.search((entry.get("remoteRef") or {}).get("property") or "")
    }
    extracts_superuser = any(
        (item.get("extract") or {}).get("key") == "cloudnative-pg"
        for item in spec.get("dataFrom") or []
    )
    if extracts_superuser:
        sensitive_inputs.update({"POSTGRES_SUPER_USER", "POSTGRES_SUPER_PASS"})

    # ESO copies input keys for Merge and for a template with no data template.
    keys = set()
    if template.get("mergePolicy") == "Merge" or not (output or template.get("templateFrom")):
        keys.update(sensitive_inputs)
    for key, value in output.items():
        if SUPERUSER_KEY.search(key) or SUPERUSER_KEY.search(str(value)):
            keys.add(key)
        elif any(re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", str(value)) for name in sensitive_inputs):
            keys.add(key)
    return keys


def secret_index(objects):
    secrets = defaultdict(set)
    for inherited, doc in objects:
        kind = doc.get("kind")
        metadata = doc.get("metadata") or {}
        namespace = metadata.get("namespace", inherited)
        name = metadata.get("name")
        spec = doc.get("spec") or {}
        if kind == "ExternalSecret":
            target = (spec.get("target") or {}).get("name") or name
            secrets[namespace, target].update(external_superuser_keys(spec))
        elif kind == "Secret":
            keys = set(doc.get("data") or {}) | set(doc.get("stringData") or {})
            secrets[namespace, name].update(key for key in keys if SUPERUSER_KEY.search(key))
        elif kind == "Cluster" and doc.get("apiVersion", "").startswith("postgresql.cnpg.io/"):
            explicit = (spec.get("superuserSecret") or {}).get("name")
            if explicit or spec.get("enableSuperuserAccess"):
                secrets[namespace, explicit or f"{name}-superuser"].update(CNPG_KEYS)
    return secrets


def runtime_values(value, path=()):
    """Find container env blocks in Helm values, including inherited chart options."""
    if isinstance(value, dict):
        if {"env", "envFrom", "envFromSecret", "envFromSecrets"} & value.keys():
            yield "/".join(path) or "values", value
        for key, child in value.items():
            if key in INIT_VALUES:
                # Native sidecars are long-running despite their location in initContainers.
                entries = child.items() if isinstance(child, dict) else enumerate(child or [])
                for name, container in entries:
                    if isinstance(container, dict) and container.get("restartPolicy") == "Always":
                        yield from runtime_values(container, (*path, key, str(name)))
            elif key not in {"env", "envFrom", "envFromSecret", "envFromSecrets"}:
                yield from runtime_values(child, (*path, str(key)))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            name = child.get("name", index) if isinstance(child, dict) else index
            yield from runtime_values(child, (*path, str(name)))


def workload_containers(doc):
    spec = doc.get("spec") or {}
    kind = doc.get("kind")
    if kind == "HelmRelease":
        yield from runtime_values(spec.get("values"))
    if kind not in WORKLOADS:
        return
    if kind == "CronJob":
        spec = (spec.get("jobTemplate") or {}).get("spec") or {}
    if kind != "Pod":
        spec = (spec.get("template") or {}).get("spec") or {}
    for container in (spec.get("containers") or []) + (spec.get("ephemeralContainers") or []):
        yield container["name"], container
    for container in spec.get("initContainers") or []:
        if container.get("restartPolicy") == "Always":
            yield container["name"], container


def secret_bindings(container, namespace, secrets):
    imports = [entry["secretRef"] for entry in container.get("envFrom") or []
               if isinstance(entry, dict) and "secretRef" in entry]
    imports.extend(container.get("envFromSecrets") or [])
    if container.get("envFromSecret"):
        imports.append(container["envFromSecret"])
    for item in imports:
        secret = item if isinstance(item, str) else item.get("name")
        for key in secrets.get((namespace, secret), ()):
            yield secret, key

    env = container.get("env") or []
    if isinstance(env, dict):
        env = [dict(value if isinstance(value, dict) else {}, name=key) for key, value in env.items()]
    for var in env:
        ref = (var.get("valueFrom") or {}).get("secretKeyRef") or {}
        key, secret = ref.get("key"), ref.get("name")
        if key and (SUPERUSER_KEY.search(key) or key in secrets.get((namespace, secret), ())):
            yield secret, key
        elif SUPERUSER_KEY.search(str(var.get("name", ""))):
            yield secret or "(direct env)", var["name"]


def findings(objects, secrets):
    results = set()
    for inherited, doc in objects:
        metadata = doc.get("metadata") or {}
        namespace = metadata.get("namespace", inherited)
        for container, spec in workload_containers(doc):
            for secret, key in secret_bindings(spec, namespace, secrets):
                results.add((namespace, doc["kind"], metadata["name"], container, secret, key))
    return sorted(results)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--rendered", type=Path, nargs="+")
    args = parser.parse_args()
    try:
        source = list(source_objects(args.root.resolve()))
        rendered = [
            ("default", doc) for path in (args.rendered or []) for doc in read_documents(path)
        ]
    except ValueError as exc:
        parser.exit(2, f"{exc}\n")
    secrets = secret_index(source + rendered)
    violations = findings(rendered if args.rendered else source, secrets)
    for namespace, kind, app, container, secret, key in violations:
        print(f"{namespace}/{kind}/{app}/{container}: {secret} [{key}]")
    print(f"PostgreSQL superuser credential bindings in regular containers: {len(violations)}")
    return int(bool(violations))


if __name__ == "__main__":
    raise SystemExit(main())
