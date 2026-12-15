"""Compare legacy and CEL admission decisions on a corpus of real objects (OP1231).

Usage (from a session that can read the cluster; the corpus stays outside git):

    for r in pods deployments daemonsets statefulsets replicasets jobs cronjobs \
             replicationcontrollers clusterroles roles clusterrolebindings rolebindings; do
      kubectl get "$r" -A -o json | jq -c '.items[] | del(.metadata.managedFields, .status)' > "$DIR/$r.jsonl"
    done
    KYVERNO_LEGACY_CLI=.../1.19.2/kyverno KYVERNO_CLIS=.../1.19.2/kyverno,.../1.20.0/kyverno \
      python3 differential.py "$DIR"

Every object is evaluated as a CREATE by the legacy ClusterPolicies (policies/app/legacy)
and by their CEL ports, with the matching exceptions, and the decisions must agree.
Image-signature policies are not included (they need the network per image; see
test_policies.py). Prints one line per disagreement and exits 1 if there is any.
With KYVERNO_DIFF_NO_EXCEPTIONS=1 both sides run without exceptions, which compares
the policy logic itself on every privileged workload the exceptions normally admit.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import yaml

APP = Path(__file__).resolve().parents[3] / 'kubernetes/main/apps/kyverno/policies/app'
POLICIES = ['pod-security-baseline', 'restrict-image-registries', 'restrict-rbac-escalation']


def decisions(cli, policies, exceptions, resources):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'resources.yaml'
        path.write_text(yaml.safe_dump_all(resources))
        cmd = [cli, 'apply', *map(str, policies), '--resource', str(path), '-p', '--output-format', 'json']
        if exceptions and os.environ.get('KYVERNO_DIFF_NO_EXCEPTIONS') != '1':
            cmd += ['--exceptions', ','.join(map(str, exceptions))]
        run = subprocess.run(cmd, env=dict(os.environ, GOMAXPROCS='2'), text=True, capture_output=True, timeout=3600)
    out = run.stdout
    report = json.loads(out[out.find('{'):out.rfind('}') + 1])
    got = {}
    for r in report.get('results') or []:
        for res in r.get('resources') or []:
            key = (r['policy'], res['kind'], res.get('namespace', ''), res['name'])
            got.setdefault(key, set()).add((r['result'], (r.get('message') or '')[:160]))
    return got


def verdict(results, legacy):
    statuses = {s for s, _ in results}
    if 'fail' in statuses:
        return 'deny'
    # the legacy webhook denied when it could not parse an image (policy context error)
    if legacy and any(s == 'error' and 'invalid image' in m for s, m in results):
        return 'deny'
    return 'allow'


def main(corpus):
    resources = []
    for f in sorted(Path(corpus).glob('*.jsonl')):
        resources += [json.loads(line) for line in f.read_text().splitlines() if line.strip()]
    legacy = decisions(os.environ['KYVERNO_LEGACY_CLI'], [APP / 'legacy' / f'{p}.yaml' for p in POLICIES],
                       sorted((APP / 'legacy/exceptions').glob('*.yaml')), resources)
    mismatches = 0
    for cli in [c for c in os.environ['KYVERNO_CLIS'].split(',') if c]:
        new = decisions(cli, [APP / f'{p}.yaml' for p in POLICIES], sorted((APP / 'exceptions').glob('*.yaml')), resources)
        keys = {k[1:] for k in legacy} | {k[1:] for k in new}
        denied = {'legacy': 0, 'new': 0}
        for policy in POLICIES:
            for key in sorted(keys):
                lv = verdict(legacy.get((policy, *key), set()), True)
                nv = verdict(new.get((policy, *key), set()), False)
                denied['legacy'] += lv == 'deny'
                denied['new'] += nv == 'deny'
                if lv != nv:
                    mismatches += 1
                    print(f'MISMATCH {Path(cli).parent.name} {policy} {key}: legacy={lv} {sorted(legacy.get((policy, *key), set()))} '
                          f'new={nv} {sorted(new.get((policy, *key), set()))}')
        errors = sum(1 for v in new.values() for s, _ in v if s == 'error')
        print(f'{Path(cli).parent.name}: {len(resources)} objects x {len(POLICIES)} policies; '
              f'denied legacy={denied["legacy"]} new={denied["new"]}; CEL evaluation errors={errors}')
    return 1 if mismatches else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
