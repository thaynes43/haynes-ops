"""Admission decisions of the kyverno policies, per rule, with the real Kyverno engine.

Every resource under cases/ carries the decision it must get, in annotations:

  kyverno-test.haynesops.com/expect     allow | deny
  kyverno-test.haynesops.com/operation  CREATE (default) | UPDATE (old object == new)
  kyverno-test.haynesops.com/requester  a username (e.g. the dev-env broker), optional

cases/default-cpu-request.yaml instead says which Namespaces get a generated
LimitRange (`expect: generate | skip`).

The policies under kubernetes/main/apps/kyverno/policies/app are evaluated with every
Kyverno CLI in KYVERNO_CLIS (comma-separated paths). While the legacy kyverno.io
ClusterPolicies still exist (policies/app/legacy, OP1231 migration window), the same
cases also run against them with KYVERNO_LEGACY_CLI, so one expectation proves both
engines decide alike. Image-signature cases reach ghcr.io and Sigstore; they run only
with KYVERNO_TEST_NETWORK=1.

A `fail` result denies (every policy here is Enforce/Deny). An `error` result admits
for a ValidatingPolicy (failurePolicy Ignore: Kyverno's vpol handler blocks an error only
under Fail) and denies for a Deny ImageValidatingPolicy (Kyverno's ivpol admission
handler blocks any error of a Deny policy, e.g. an image it cannot fetch).

PyYAML is required. Keep CPU low: GOMAXPROCS=2, one CLI process at a time.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / 'kubernetes/main/apps/kyverno/policies/app'
CASES = Path(__file__).resolve().parent / 'cases'
A = 'kyverno-test.haynesops.com/'

# case file stem -> (policy file, legacy policy file, needs network, CEL error denies)
POLICIES = {
    'pod-security-baseline': ('pod-security-baseline.yaml', 'legacy/pod-security-baseline.yaml', False, False),
    'restrict-image-registries': ('restrict-image-registries.yaml', 'legacy/restrict-image-registries.yaml', False, False),
    'restrict-rbac-escalation': ('restrict-rbac-escalation.yaml', 'legacy/restrict-rbac-escalation.yaml', False, False),
    'verify-haynesnetwork-images': ('verify-haynesnetwork-images.yaml', 'legacy/verify-haynesnetwork-images.yaml', True, True),
}


def clis():
    return [c for c in os.environ.get('KYVERNO_CLIS', '').split(',') if c]


def load_cases(stem):
    docs = [d for d in yaml.safe_load_all((CASES / f'{stem}.yaml').read_text()) if d]
    seen = set()
    for d in docs:
        key = (d['kind'], d['metadata'].get('namespace', ''), d['metadata']['name'])
        assert key not in seen, f'duplicate case {key}'
        seen.add(key)
        assert d['metadata']['annotations'][A + 'expect'] in ('allow', 'deny'), key
    return docs


def evaluate(cli, policy, exceptions, docs, operation, requester):
    """Return {(kind, namespace, name): [results]} for one CLI run."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        (tmp / 'resources.yaml').write_text(yaml.safe_dump_all(docs))
        cmd = [cli, 'apply', str(policy), '--resource', str(tmp / 'resources.yaml'),
               '-p', '--output-format', 'json']
        if exceptions:
            cmd += ['--exceptions', ','.join(str(e) for e in exceptions)]
        if operation != 'CREATE':
            (tmp / 'values.yaml').write_text(yaml.safe_dump({
                'apiVersion': 'cli.kyverno.io/v1alpha1', 'kind': 'Values', 'metadata': {'name': 'values'},
                'globalValues': {'request.operation': operation}}))
            cmd += ['-f', str(tmp / 'values.yaml')]
        if requester:
            (tmp / 'userinfo.yaml').write_text(yaml.safe_dump({
                'apiVersion': 'cli.kyverno.io/v1alpha1', 'kind': 'UserInfo', 'metadata': {'name': 'userinfo'},
                'userInfo': {'username': requester}}))
            cmd += ['--userinfo', str(tmp / 'userinfo.yaml')]
        run = subprocess.run(cmd, env=dict(os.environ, GOMAXPROCS='2'), text=True, capture_output=True, timeout=600)
        start = run.stdout.find('{')
        if start < 0:
            raise AssertionError(f'{cli}: no report\n{run.stdout[-2000:]}\n{run.stderr[-2000:]}')
        report = json.loads(run.stdout[start:run.stdout.rfind('}') + 1])
    results = {}
    for r in report.get('results') or []:
        for res in r.get('resources') or []:
            results.setdefault((res['kind'], res.get('namespace', ''), res['name']), []).append(r)
    return results


def decision(results, legacy, error_denies):
    statuses = {r['result'] for r in results}
    if 'fail' in statuses:
        return 'deny'
    if not legacy and error_denies and 'error' in statuses:
        return 'deny'
    return 'allow'


class PolicyDecisions(unittest.TestCase):
    maxDiff = None

    def run_policy(self, stem):
        engines = [(c, False) for c in clis()]
        legacy_cli = os.environ.get('KYVERNO_LEGACY_CLI')
        if legacy_cli and (APP / 'legacy').is_dir():
            engines.append((legacy_cli, True))
        if not engines:
            self.skipTest('set KYVERNO_CLIS (and KYVERNO_LEGACY_CLI) to evaluate')
        new_file, legacy_file, network, error_denies = POLICIES[stem]
        if network and os.environ.get('KYVERNO_TEST_NETWORK') != '1':
            self.skipTest('set KYVERNO_TEST_NETWORK=1 for image signature cases')
        docs = load_cases(stem)
        groups = {}
        for d in docs:
            ann = d['metadata']['annotations']
            groups.setdefault((ann.get(A + 'operation', 'CREATE'), ann.get(A + 'requester', '')), []).append(d)
        checked = 0
        for cli, legacy in engines:
            policy = APP / (legacy_file if legacy else new_file)
            exceptions = sorted((APP / ('legacy/exceptions' if legacy else 'exceptions')).glob('*.yaml'))
            for (operation, requester), group in sorted(groups.items()):
                results = evaluate(cli, policy, exceptions, group, operation, requester)
                for d in group:
                    key = (d['kind'], d['metadata'].get('namespace', ''), d['metadata']['name'])
                    ann = d['metadata']['annotations']
                    got = decision(results.get(key, []), legacy, error_denies)
                    with self.subTest(engine=('legacy ' if legacy else '') + Path(cli).parent.name, case=key,
                                      operation=operation):
                        self.assertEqual(got, ann[A + 'expect'], json.dumps(results.get(key, []))[:1500])
                    checked += 1
        print(f'{stem}: {checked} decisions checked')

    def test_pod_security_baseline(self):
        self.run_policy('pod-security-baseline')

    def test_restrict_image_registries(self):
        self.run_policy('restrict-image-registries')

    def test_restrict_rbac_escalation(self):
        self.run_policy('restrict-rbac-escalation')

    def test_verify_haynesnetwork_images(self):
        self.run_policy('verify-haynesnetwork-images')

    def test_default_cpu_request_generation(self):
        """The GeneratingPolicy creates exactly one 50m LimitRange per non-system namespace."""
        if not clis():
            self.skipTest('set KYVERNO_CLIS to evaluate')
        docs = [d for d in yaml.safe_load_all((CASES / 'default-cpu-request.yaml').read_text()) if d]
        expected = sorted(d['metadata']['name'] for d in docs
                          if d['metadata']['annotations'][A + 'expect'] == 'generate')
        for cli in clis():
            with self.subTest(engine=Path(cli).parent.name):
                run = subprocess.run([cli, 'apply', str(APP / 'default-cpu-request.yaml'),
                                      '--resource', str(CASES / 'default-cpu-request.yaml')],
                                     env=dict(os.environ, GOMAXPROCS='2'), text=True, capture_output=True, timeout=120)
                generated = []
                for chunk in run.stdout.split('---'):
                    try:
                        doc = yaml.safe_load(chunk[chunk.find('apiVersion:'):]) if 'kind: LimitRange' in chunk else None
                    except yaml.YAMLError:
                        doc = None
                    if doc:
                        self.assertEqual(doc['metadata']['name'], 'default-cpu-request')
                        self.assertEqual(doc['spec'], {'limits': [{'type': 'Container', 'defaultRequest': {'cpu': '50m'}}]})
                        generated.append(doc['metadata']['namespace'])
                self.assertEqual(sorted(generated), expected, run.stdout[-3000:] + run.stderr[-1000:])


if __name__ == '__main__':
    unittest.main()
