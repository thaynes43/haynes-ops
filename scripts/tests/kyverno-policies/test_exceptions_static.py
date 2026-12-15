"""Static checks of the policies.kyverno.io PolicyExceptions (no Kyverno CLI needed).

- Every pod-security-baseline exception has an `-old-object` twin: same policy, its
  matchConditions on `oldObject` behind an UPDATE guard, and its waivers prefixed
  `oldObject:` (or `oldObject:all` for a full exemption). The policy uses the twins to
  reproduce the legacy allowExistingViolations behavior (the legacy PSS handler applied
  exceptions to the old object), so a twin that drifts from its exception changes
  UPDATE decisions. No other policy's exception has a twin: the legacy handler for
  deny/foreach rules judged the old object without exceptions.
- Exceptions live in the kyverno namespace and are all listed in the kustomization.
- matchConditions use only what Kyverno's PolicyException webhook compiles them with
  (the Kubernetes base CEL environment): no cel.bind and no Kyverno library functions.
"""
from pathlib import Path
import re
import unittest

import yaml

APP = Path(__file__).resolve().parents[3] / 'kubernetes/main/apps/kyverno/policies/app'
GUARD = {'name': 'update-of-existing-object', 'expression': "request.operation == 'UPDATE' && oldObject != null"}
FORBIDDEN = re.compile(r'cel\.bind\(|\bsha256\(|\bjson\.|\bparseImageReference\(|\bimage\(|\bresource\.|\bhttp\.')


def exceptions():
    out = {}
    for f in sorted((APP / 'exceptions').glob('*.yaml')):
        for d in yaml.safe_load_all(f.read_text()):
            if d and d.get('kind') == 'PolicyException':
                out[d['metadata']['name']] = (f, d)
    return out


class ExceptionTwins(unittest.TestCase):
    def test_every_exception_has_an_exact_old_object_twin(self):
        ex = exceptions()
        bases = [n for n in ex if not n.endswith('-old-object')
                 and ex[n][1]['spec']['policyRefs'] == [{'name': 'pod-security-baseline', 'kind': 'ValidatingPolicy'}]]
        others = [n for n in ex if not n.endswith('-old-object') and n not in bases]
        self.assertTrue(bases and others)
        self.assertEqual(sorted(ex), sorted(bases + others + [n + '-old-object' for n in bases]))
        for name in bases:
            with self.subTest(exception=name):
                base, twin = ex[name][1]['spec'], ex[name + '-old-object'][1]['spec']
                self.assertEqual(twin['policyRefs'], base['policyRefs'])
                expected = [GUARD] + [{'name': c['name'],
                                       'expression': re.sub(r'(?<![A-Za-z])object\.', 'oldObject.', c['expression'])}
                                      for c in base['matchConditions']]
                self.assertEqual(twin['matchConditions'], expected)
                values = base.get('allowedValues') or []
                self.assertEqual(twin['allowedValues'], ['oldObject:' + v for v in values] or ['oldObject:all'])
                self.assertNotIn('oldObject', ''.join(c['expression'] for c in base['matchConditions']))

    def test_namespace_kustomization_and_cel_environment(self):
        k = yaml.safe_load((APP / 'kustomization.yaml').read_text())
        files = {f for f, _ in exceptions().values()}
        for f in files:
            self.assertIn('./exceptions/' + f.name, k['resources'])
        for name, (_, d) in exceptions().items():
            with self.subTest(exception=name):
                self.assertEqual(d['metadata']['namespace'], 'kyverno')
                self.assertEqual(d['apiVersion'], 'policies.kyverno.io/v1')
                for c in d['spec']['matchConditions']:
                    self.assertIsNone(FORBIDDEN.search(c['expression']), c['name'])

    def test_legacy_exceptions_all_ported(self):
        legacy = APP / 'legacy/exceptions'
        if not legacy.is_dir():
            self.skipTest('legacy exceptions removed')
        names = {d['metadata']['name'] for f in legacy.glob('*.yaml') for d in yaml.safe_load_all(f.read_text()) if d}
        self.assertEqual(names, {n for n in exceptions() if not n.endswith('-old-object')})


if __name__ == '__main__':
    unittest.main()
