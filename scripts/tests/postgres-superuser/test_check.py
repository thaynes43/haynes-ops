from pathlib import Path
import os
import tempfile
import unittest

from check import documents, findings, secret_index, source_objects


EXTERNAL_SECRETS = """
kind: ExternalSecret
metadata:
  name: db-init
  namespace: test
spec:
  target:
    name: bootstrap
    template:
      data:
        INIT_POSTGRES_HOST: postgres16-rw.database.svc
        PGPASSWORD: '{{ .ADMIN }}'
  data:
    - secretKey: ADMIN
      remoteRef:
        key: cloudnative-pg
        property: POSTGRES_SUPER_PASS
---
kind: ExternalSecret
metadata:
  name: runtime
  namespace: test
spec:
  target:
    template:
      data:
        DATABASE_PASSWORD: '{{ .APP_PASS }}'
  data:
    - secretKey: APP_PASS
      remoteRef:
        key: example-app
        property: DB_PASSWORD
---
kind: Cluster
apiVersion: postgresql.cnpg.io/v1
metadata:
  name: postgres16
  namespace: test
spec:
  superuserSecret:
    name: postgres-admin
"""


class GuardTests(unittest.TestCase):
    def scan(self, manifest):
        objects = [("default", doc) for doc in documents(EXTERNAL_SECRETS + "\n---\n" + manifest)]
        return {entry[-3:] for entry in findings(objects, secret_index(objects))}

    def test_deployment_env_and_namespace(self):
        found = self.scan("""
kind: Deployment
metadata:
  name: test-web
  namespace: test
spec:
  template:
    spec:
      containers:
        - name: web
          envFrom:
            - prefix: APP_
              secretRef: {name: bootstrap}
          env:
            - name: SQL_PASSWORD
              valueFrom:
                secretKeyRef: {name: postgres-admin, key: password}
            - name: SUPER_USER
              value: postgres
        - name: sidecar
          env:
            - name: SQL_HOST
              valueFrom:
                secretKeyRef: {name: bootstrap, key: INIT_POSTGRES_HOST}
---
kind: StatefulSet
metadata:
  name: another-web
  namespace: another
spec:
  template:
    spec:
      containers:
        - name: web
          envFrom:
            - secretRef: {name: bootstrap}
""")
        self.assertEqual(found, {
            ("web", "bootstrap", "PGPASSWORD"),
            ("web", "postgres-admin", "password"),
            ("web", "(direct env)", "SUPER_USER"),
        })

    def test_cronjob_and_restartable_init(self):
        found = self.scan("""
kind: CronJob
metadata:
  name: test-job
  namespace: test
spec:
  jobTemplate:
    spec:
      template:
        spec:
          initContainers:
            - name: bootstrap
              envFrom: &bootstrap
                - secretRef: {name: bootstrap}
            - name: native-sidecar
              restartPolicy: Always
              envFrom: *bootstrap
          containers:
            - name: app
              envFrom:
                - secretRef: {name: runtime}
""")
        self.assertEqual(found, {("native-sidecar", "bootstrap", "PGPASSWORD")})

    def test_app_template_and_chart_global_env(self):
        found = self.scan("""
kind: HelmRelease
metadata:
  name: test-chart
  namespace: test
spec:
  values:
    global:
      envFromSecrets:
        - name: bootstrap
    controllers:
      main:
        initContainers:
          setup:
            envFrom:
              - secretRef: {name: bootstrap}
        containers:
          app:
            env:
              DATABASE_ADMIN:
                valueFrom:
                  secretKeyRef: {name: unknown, key: INIT_POSTGRES_SUPER_PASS}
""")
        self.assertEqual(found, {
            ("global", "bootstrap", "PGPASSWORD"),
            ("values/global/envFromSecrets/0/name", "bootstrap", "(Secret reference in values)"),
            ("controllers/main/containers/app", "unknown", "INIT_POSTGRES_SUPER_PASS"),
        })

    def test_external_secret_merge_keeps_raw_superuser_key(self):
        found = self.scan("""
kind: ExternalSecret
metadata:
  name: mixed
  namespace: test
spec:
  target:
    template:
      mergePolicy: Merge
      data:
        APP: ordinary
  dataFrom:
    - extract: {key: cloudnative-pg}
---
kind: Job
metadata:
  name: merge-test
  namespace: test
spec:
  template:
    spec:
      containers:
        - name: job
          envFrom:
            - secretRef: {name: mixed}
""")
        self.assertEqual(found, {
            ("job", "mixed", "*"),
        })

    def test_any_property_from_admin_item(self):
        fixture = """
kind: ExternalSecret
metadata: {name: source, namespace: test}
spec:
  target:
    template:
      data:
        DATABASE_CONNECTION: '{{ .APP_CREDENTIAL }}'
  data:
    - secretKey: APP_CREDENTIAL
      remoteRef: {key: ordinary-app, property: CUSTOM_CONNECTION}
---
kind: Pod
metadata: {name: consumer, namespace: test}
spec:
  containers:
    - name: app
      envFrom:
        - secretRef: {name: source}
"""
        self.assertEqual(self.scan(fixture), set())
        mutant = fixture.replace("key: ordinary-app", "key: cloudnative-pg")
        self.assertEqual(self.scan(mutant), {("app", "source", "DATABASE_CONNECTION")})

    def test_rewritten_admin_item_extract(self):
        fixture = """
kind: ExternalSecret
metadata: {name: source, namespace: test}
spec:
  target:
    template:
      data:
        CONNECTION: '{{ .custom }}'
  dataFrom:
    - extract: {key: ordinary-app}
      rewrite:
        - regexp: {source: '.*', target: custom}
---
kind: Pod
metadata: {name: consumer, namespace: test}
spec:
  containers:
    - name: app
      env:
        - name: CONNECTION
          valueFrom:
            secretKeyRef: {name: source, key: CONNECTION}
"""
        self.assertEqual(self.scan(fixture), set())
        mutant = fixture.replace("key: ordinary-app", "key: cloudnative-pg")
        self.assertEqual(self.scan(mutant), {("app", "source", "CONNECTION")})
        opaque = mutant.replace("    template:\n      data:\n        CONNECTION: '{{ .custom }}'\n",
                                "    template:\n      mergePolicy: Merge\n")
        self.assertEqual(self.scan(opaque), {("app", "source", "CONNECTION")})

    def test_secret_and_projected_volume_mounts(self):
        fixture = """
kind: Deployment
metadata: {name: consumer, namespace: test}
spec:
  template:
    spec:
      volumes:
        - name: raw-admin
          secret: {secretName: postgres-admin}
        - name: projected-admin
          projected:
            sources:
              - secret:
                  name: bootstrap
                  items:
                    - {key: PGPASSWORD, path: db.conf}
        - name: host-only
          secret:
            secretName: bootstrap
            items:
              - {key: INIT_POSTGRES_HOST, path: host}
      containers:
        - name: app
          volumeMounts:
            - {name: host-only, mountPath: /host}
      initContainers:
        - name: init
          volumeMounts:
            - {name: raw-admin, mountPath: /bootstrap}
"""
        self.assertEqual(self.scan(fixture), set())
        for name, secret, key in [
            ("raw-admin", "postgres-admin", "password"),
            ("projected-admin", "bootstrap", "PGPASSWORD"),
        ]:
            with self.subTest(volume=name):
                mutant = fixture.replace("name: host-only, mountPath: /host",
                                         f"name: {name}, mountPath: /host")
                self.assertIn(("app", secret, key), self.scan(mutant))
        mutant = fixture.replace("- name: init", "- name: init\n          restartPolicy: Always")
        self.assertIn(("init", "postgres-admin", "password"), self.scan(mutant))

    def test_helm_values_secret_name_outside_init(self):
        fixture = """
kind: HelmRelease
metadata: {name: consumer, namespace: flux-system}
spec:
  targetNamespace: test
  values:
    extraEnvFrom: |
      - secretRef: {name: runtime}
    extraInitContainers:
      - name: init
        envFrom:
          - secretRef: {name: bootstrap}
"""
        self.assertEqual(self.scan(fixture), set())
        mutant = fixture.replace("name: runtime", "name: bootstrap")
        self.assertEqual(self.scan(mutant), {
            ("values/extraEnvFrom", "bootstrap", "(Secret reference in values)"),
        })

    def test_source_namespace_resolution(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP") or os.environ.get("XDG_RUNTIME_DIR")) as directory:
            root = Path(directory)
            app = root / "kubernetes" / "app"
            app.mkdir(parents=True)
            (app / "resources.yaml").write_text("""
kind: Secret
metadata: {name: admin, namespace: wrong}
stringData: {SUPER_PASS: placeholder}
---
kind: Pod
metadata: {name: consumer}
spec:
  containers:
    - name: app
      envFrom:
        - secretRef: {name: admin}
""")
            (app / "kustomization.yaml").write_text("""
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: test
""")
            (app.parent / "ks.yaml").write_text("""
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata: {name: app, namespace: flux-system}
spec:
  path: ./kubernetes/app
""")
            objects = list(source_objects(root))
            self.assertEqual(findings(objects, secret_index(objects)), [
                ("test", "Pod", "consumer", "app", "admin", "SUPER_PASS"),
            ])


if __name__ == "__main__":
    unittest.main()
