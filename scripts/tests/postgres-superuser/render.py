"""Render the affected PostgreSQL workloads without Flux substitutions or postRenderers."""

import argparse
from io import StringIO
from pathlib import Path
import subprocess
import sys

from ruamel.yaml import YAML

from check import documents


APPS = (
    ("frontend", "cigar-journal/app"),
    ("frontend", "haynes-quest/app"),
    ("frontend", "haynesnetwork/app"),
    ("frontend", "outline/app"),
    ("frontend", "todos-for-dues/app"),
    ("frontend", "wowforever/app"),
    ("network", "authentik/app"),
    ("observability", "grafana/app"),
    ("office", "paperless-ngx/app"),
    ("photos", "immich/shared"),
    ("photos", "immich/server"),
    ("photos", "immich/machine-learning"),
)
APP_TEMPLATE = Path("kubernetes/shared/components/common/repos/app-template/ocirepository.yaml")


def run(*command):
    return subprocess.check_output(command, text=True)


def chart_archive(release, sources, chart_dir):
    spec = release["spec"]
    if "chartRef" in spec:
        source = sources["OCIRepository", spec["chartRef"]["name"]]
        url = source["url"]
        chart = url.rsplit("/", 1)[-1]
        version = source["ref"]["tag"]
        pull = [url]
    else:
        chart_spec = spec["chart"]["spec"]
        source = sources["HelmRepository", chart_spec["sourceRef"]["name"]]
        chart = chart_spec["chart"]
        version = chart_spec["version"]
        pull = [chart, "--repo", source["url"]]

    archive = chart_dir / f"{chart}-{version}.tgz"
    if not archive.exists():
        run("helm", "pull", *pull, "--version", version, "--destination", str(chart_dir))
    return archive


def render_apps(root, chart_dir, output):
    yaml = YAML(typ="safe")
    yaml.explicit_start = True
    app_template = yaml.load(root / APP_TEMPLATE)
    for namespace, app in APPS:
        bundle = list(documents(run("kustomize", "build", str(root / "kubernetes/main/apps" / namespace / app))))
        sources = {
            (doc["kind"], doc["metadata"]["name"]): doc["spec"]
            for doc in bundle
            if doc["kind"] in {"OCIRepository", "HelmRepository"}
        }
        # Several apps load this shared component in their Flux Kustomization.
        sources.setdefault(("OCIRepository", "app-template"), app_template["spec"])
        for doc in bundle:
            kind = doc["kind"]
            if kind in {"CronJob", "Deployment", "ExternalSecret", "Job", "StatefulSet"}:
                doc["metadata"].setdefault("namespace", namespace)
                yaml.dump(doc, output)
            elif kind == "HelmRelease":
                archive = chart_archive(doc, sources, chart_dir)
                spec = doc["spec"]
                if spec.get("valuesFrom"):
                    raise ValueError(f"Add valuesFrom support for {namespace}/{app}")
                release = spec.get("releaseName", doc["metadata"]["name"])
                values = StringIO()
                yaml.dump(spec.get("values") or {}, values)
                for resource in documents(subprocess.check_output(
                    ["helm", "template", release, str(archive), "--namespace", namespace, "--values", "-"],
                    input=values.getvalue(), text=True,
                )):
                    resource["metadata"].setdefault("namespace", namespace)
                    yaml.dump(resource, output)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chart_dir", type=Path)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args()
    render_apps(args.root.resolve(), args.chart_dir.resolve(), sys.stdout)
