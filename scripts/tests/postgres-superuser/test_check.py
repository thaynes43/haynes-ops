import unittest

from check import documents, findings, secret_index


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
            ("job", "mixed", "POSTGRES_SUPER_USER"),
            ("job", "mixed", "POSTGRES_SUPER_PASS"),
        })


if __name__ == "__main__":
    unittest.main()
