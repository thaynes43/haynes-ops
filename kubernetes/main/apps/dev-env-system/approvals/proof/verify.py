"""Run the OP219 admission and ingress checks against one loopback-only API."""
import argparse
from base64 import b64encode
from contextlib import ExitStack, contextmanager
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import tempfile
from threading import Thread
from time import monotonic, sleep

import requests
import yaml


ROOT = Path(__file__).resolve().parents[1]
APP_NS = "dev-env-approvals"
SYSTEM_NS = "dev-env-system"
APP = "dev-env-approvals"
LEDGER = "dev-env-phone-notices"
FLUX = "system:serviceaccount:flux-system:kustomize-controller"
OPERATOR = "system:serviceaccount:dev-env-system:dev-env-operator"
KEEPER = "system:serviceaccount:dev-env-system:dev-env-keeper"
WORKBENCH = "system:serviceaccount:dev-agents:dev-env-workbench"
SESSION = "system:serviceaccount:dev-agents:dev-env-agent"
TOOLS = "system:serviceaccount:dev-tools:synthetic"
CALLER = "system:serviceaccount:upgrade-agent:synthetic"
DEPLOYMENT_CONTROLLER = "system:serviceaccount:kube-system:deployment-controller"
REPLICASET_CONTROLLER = "system:serviceaccount:kube-system:replicaset-controller"

CORE = "/api/v1"
APPS = "/apis/apps/v1"
RBAC = "/apis/rbac.authorization.k8s.io/v1"
ADMISSION = "/apis/admissionregistration.k8s.io/v1"
CRDS = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions"
KUSTOMIZATIONS = "/apis/kustomize.toolkit.fluxcd.io/v1"
SOURCES = "/apis/source.toolkit.fluxcd.io/v1"
ROUTING = "/apis/traefik.io/v1alpha1"
ASKS = "/portal/projects/dev-env/environments/internal/asks"
HOST = "approve.haynesnetwork.com"

CHILD_ENV = {
    key: value for key, value in os.environ.items()
    if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
}


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def wait_for(check, description, timeout=30):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        try:
            if check():
                return
        except (OSError, requests.RequestException):
            pass
        sleep(0.2)
    raise AssertionError(f"Timed out waiting for {description}")


def render(step):
    output = subprocess.check_output(
        ["kustomize", "build", ROOT / step], env=CHILD_ENV, text=True
    )
    return list(yaml.safe_load_all(output))


def at(group, resource, namespace=None, name=None):
    scope = f"/namespaces/{namespace}" if namespace else ""
    return f"{group}{scope}/{resource}" + (f"/{name}" if name else "")


def resource(api_version, kind, name, namespace=None, **fields):
    meta = {"name": name}
    if namespace:
        meta["namespace"] = namespace
    return {"apiVersion": api_version, "kind": kind, "metadata": meta, **fields}


def named(documents, kind, name=None):
    return next(item for item in documents if item["kind"] == kind
                and (name is None or item["metadata"]["name"] == name))


class API:
    def __init__(self, endpoint, ca, token):
        self.endpoint = endpoint
        self.token = token
        self.session = requests.Session()
        self.session.trust_env = False
        self.session.verify = ca
        self.session.headers["Authorization"] = f"Bearer {token}"
        self.count = 0

    def request(self, method, path, document=None, actor=None):
        headers = {"Impersonate-User": actor} if actor else {}
        if method == "PATCH":
            headers["Content-Type"] = "application/merge-patch+json"
        return self.session.request(
            method, self.endpoint + path, json=document, headers=headers, timeout=5
        )

    def expect(self, statuses, method, path, document=None, actor=None, policy=None):
        response = self.request(method, path, document, actor)
        if isinstance(statuses, int):
            statuses = (statuses,)
        if response.status_code not in statuses or (policy and policy not in response.text):
            raise AssertionError(
                f"{actor} {method} {path}: expected {statuses} {policy or ''}; "
                f"got {response.status_code} {response.text[:1200]}"
            )
        self.count += 1
        return response.json() if response.content else None

    def install_crd(self, document):
        name = document["metadata"]["name"]
        self.expect(201, "POST", CRDS, document)
        wait_for(lambda: any(
            condition["type"] == "Established" and condition["status"] == "True"
            for condition in self.request("GET", f"{CRDS}/{name}").json()
            .get("status", {}).get("conditions") or []
        ), name)


@contextmanager
def process(command, directory, logfile):
    with (directory / logfile).open("w+") as log:
        proc = subprocess.Popen(
            command, cwd=directory, env=CHILD_ENV, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            yield proc
        except Exception:
            log.seek(0)
            tail = log.readlines()[-12:]
            print(f"{logfile} tail:\n" + "".join(tail), flush=True)
            raise
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def make_local_api(stack, args, directory):
    etcd_port, peer_port, api_port = (free_port() for _ in range(3))
    cert, key = directory / "ca.crt", directory / "ca.key"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-subj", "/CN=OP219 disposable", "-addext",
         f"subjectAltName=IP:127.0.0.1,DNS:{HOST}", "-keyout", key, "-out", cert],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=CHILD_ENV,
    )
    token = secrets.token_hex(32)
    (directory / "tokens").write_text(f'{token},local-proof,local-proof,"system:masters"\n')
    etcd_url = f"http://127.0.0.1:{etcd_port}"
    peer_url = f"http://127.0.0.1:{peer_port}"
    stack.enter_context(process(
        [args.envtest / "etcd", "--name=proof", f"--listen-client-urls={etcd_url}",
         f"--advertise-client-urls={etcd_url}", f"--listen-peer-urls={peer_url}",
         f"--initial-advertise-peer-urls={peer_url}", f"--initial-cluster=proof={peer_url}",
         "--data-dir=etcd-data"],
        directory, "etcd.log",
    ))
    stack.enter_context(process(
        [args.envtest / "kube-apiserver", f"--etcd-servers={etcd_url}",
         "--bind-address=127.0.0.1", "--advertise-address=127.0.0.1",
         f"--secure-port={api_port}", "--authorization-mode=RBAC",
         "--enable-admission-plugins=PodSecurity,ValidatingAdmissionPolicy",
         "--service-cluster-ip-range=198.51.100.0/24", "--endpoint-reconciler-type=none",
         f"--tls-cert-file={cert}", f"--tls-private-key-file={key}",
         f"--service-account-key-file={key}", f"--service-account-signing-key-file={key}",
         "--service-account-issuer=https://127.0.0.1/proof", "--token-auth-file=tokens"],
        directory, "apiserver.log",
    ))
    api = API(f"https://127.0.0.1:{api_port}", cert, token)
    wait_for(lambda: api.request("GET", "/readyz").ok, "Kubernetes API")
    assert api.expect(200, "GET", "/version")["minor"] == "35"
    return api, cert, key


def install_fixtures(api, args):
    flux_crds = list(item for item in yaml.safe_load_all(args.flux.read_text()) if item)
    for crd in ("kustomizations.kustomize.toolkit.fluxcd.io", "gitrepositories.source.toolkit.fluxcd.io"):
        api.install_crd(named(flux_crds, "CustomResourceDefinition", crd))
    api.install_crd(yaml.safe_load(
        (ROOT.parent / "crds/app/dev-env.haynesops.com_callerpolicies.yaml").read_text()
    ))
    for path in sorted(args.traefik_crds.glob("traefik.io_*.yaml")):
        api.install_crd(yaml.safe_load(path.read_text()))
    for namespace in (APP_NS, SYSTEM_NS, "network", "flux-system", "unrelated"):
        document = named(render("base"), "Namespace") if namespace == APP_NS else resource(
            "v1", "Namespace", namespace
        )
        api.expect(201, "POST", at(CORE, "namespaces"), document)

    # Exercise the actual Role and RoleBinding before giving disposable
    # impersonated actors test-only permissions to reach admission.
    for item in render("rights"):
        if item["kind"] == "CiliumNetworkPolicy":
            continue
        mapping = {"Role": (RBAC, "roles"), "RoleBinding": (RBAC, "rolebindings"),
                   "ConfigMap": (CORE, "configmaps")}
        group, plural = mapping[item["kind"]]
        api.expect(201, "POST", at(group, plural, item["metadata"]["namespace"]), item)
    rules = (
        (OPERATOR, "", "pods", APP_NS, "some-pod", "get", True),
        (OPERATOR, "", "pods", APP_NS, "", "list", False),
        (OPERATOR, "", "pods/exec", APP_NS, "some-pod", "create", False),
        (OPERATOR, "dev-env.haynesops.com", "callerpolicies", SYSTEM_NS, "", "list", True),
        (OPERATOR, "dev-env.haynesops.com", "callerpolicies", SYSTEM_NS, "some-caller", "get", False),
        (OPERATOR, "", "configmaps", SYSTEM_NS, LEDGER, "update", True),
        (KEEPER, "", "configmaps", SYSTEM_NS, LEDGER, "get", True),
        (KEEPER, "", "configmaps", SYSTEM_NS, LEDGER, "update", True),
        (KEEPER, "", "configmaps", SYSTEM_NS, LEDGER, "delete", False),
        (KEEPER, "", "configmaps", SYSTEM_NS, "other", "update", False),
        (KEEPER, "", "secrets", SYSTEM_NS, "other", "get", False),
        ("system:serviceaccount:dev-env-approvals:dev-env-v2-approvals", "", "pods",
         APP_NS, "", "list", False),
    )
    for actor, group, plural, namespace, name, verb, allowed in rules:
        fields = {"group": group, "resource": plural.split("/")[0], "namespace": namespace,
                  "name": name, "verb": verb}
        if "/" in plural:
            fields["subresource"] = plural.split("/")[1]
        review = {"apiVersion": "authorization.k8s.io/v1", "kind": "SubjectAccessReview",
                  "spec": {"user": actor, "resourceAttributes": fields}}
        result = api.expect(201, "POST", "/apis/authorization.k8s.io/v1/subjectaccessreviews", review)
        assert result["status"]["allowed"] == allowed, (actor, fields, result)

    actors = (FLUX, OPERATOR, KEEPER, WORKBENCH, SESSION, TOOLS, CALLER,
              DEPLOYMENT_CONTROLLER, REPLICASET_CONTROLLER)
    binding = resource(
        "rbac.authorization.k8s.io/v1", "ClusterRoleBinding", "disposable-proof-actors",
        roleRef={"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": "cluster-admin"},
        subjects=[{"apiGroup": "rbac.authorization.k8s.io", "kind": "User", "name": actor}
                  for actor in actors],
    )
    api.expect(201, "POST", at(RBAC, "clusterrolebindings"), binding)
    for item in render("guard"):
        plural = ("validatingadmissionpolicies" if item["kind"] == "ValidatingAdmissionPolicy"
                  else "validatingadmissionpolicybindings")
        api.expect(201, "POST", at(ADMISSION, plural), item, FLUX)
    boundary = "dev-env-approvals-session-boundary"
    path = at(CORE, "configmaps", APP_NS)
    probe = resource("v1", "ConfigMap", "admission-ready", APP_NS)
    wait_for(lambda: boundary in api.request("POST", path, probe, WORKBENCH).text,
             "policy enforcement")


def admission_cases(api):
    initial_count = api.count
    boundary = "dev-env-approvals-session-boundary"
    workloads = "dev-env-approvals-workloads"
    flux_boundary = "dev-env-approvals-flux-boundary"
    notice_boundary = "dev-env-approvals-phone-notices"
    configs = at(CORE, "configmaps", APP_NS)
    config = resource("v1", "ConfigMap", "general", APP_NS)
    api.expect(201, "POST", configs, config, FLUX)

    app = render("app")
    deployment = named(app, "Deployment")
    deployments = at(APPS, "deployments", APP_NS)
    api.expect(201, "POST", deployments, deployment, FLUX)
    template = deployment["spec"]["template"]
    replicas = at(APPS, "replicasets", APP_NS)
    replica_name = f"{APP}-abc"
    replica = resource("apps/v1", "ReplicaSet", replica_name, APP_NS,
                       spec={"selector": deployment["spec"]["selector"], "template": template})
    replica["metadata"]["ownerReferences"] = [
        {"apiVersion": "apps/v1", "kind": "Deployment", "name": APP,
         "uid": "synthetic-deployment", "controller": True}
    ]
    api.expect(403, "POST", replicas, replica, FLUX, workloads)
    api.expect(201, "POST", replicas, replica, DEPLOYMENT_CONTROLLER)
    pod_name = f"{replica_name}-probe"
    pods = at(CORE, "pods", APP_NS)
    pod = resource("v1", "Pod", pod_name, APP_NS, spec=template["spec"])
    pod["metadata"]["ownerReferences"] = [
        {"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": replica_name,
         "uid": "synthetic-replicaset", "controller": True}
    ]
    api.expect(201, "POST", at(CORE, "serviceaccounts", APP_NS),
               named(render("base"), "ServiceAccount"), FLUX)
    api.expect(403, "POST", pods, pod, DEPLOYMENT_CONTROLLER, workloads)
    api.expect(201, "POST", pods, pod, REPLICASET_CONTROLLER)
    api.expect(200, "GET", f"{pods}/{pod_name}", actor=OPERATOR)

    svc = named(app, "Service")
    api.expect(201, "POST", at(CORE, "services", APP_NS), svc, FLUX)
    binding = resource("rbac.authorization.k8s.io/v1", "RoleBinding", "agent-bind", APP_NS,
                       roleRef={"apiGroup": "rbac.authorization.k8s.io",
                                "kind": "ClusterRole", "name": "view"}, subjects=[])
    namespace = at(CORE, "namespaces", name=APP_NS)
    debug = {"spec": {"ephemeralContainers": [
        {"name": "debug", "image": "example.invalid/placeholder",
         "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}}
    ]}}
    for actor in (WORKBENCH, SESSION, TOOLS, CALLER):
        api.expect(403, "POST", configs, config, actor, boundary)
        api.expect(403, "PATCH", f"{configs}/general", {"data": {"k": "v"}}, actor, boundary)
        api.expect(403, "DELETE", f"{configs}/general", actor=actor, policy=boundary)
        api.expect(403, "POST", at(RBAC, "rolebindings", APP_NS), binding, actor, boundary)
        api.expect(403, "PATCH", f"{deployments}/{APP}", {"spec": {"replicas": 0}}, actor, boundary)
        api.expect(403, "DELETE", f"{pods}/{pod_name}", actor=actor, policy=boundary)
        pod_binding = resource("v1", "Binding", pod_name, APP_NS,
                               target={"kind": "Node", "name": "test-node"})
        api.expect(403, "POST", f"{pods}/{pod_name}/binding", pod_binding, actor, boundary)
        api.expect(403, "PATCH", f"{pods}/{pod_name}/ephemeralcontainers", debug, actor, boundary)
        api.expect(403, "PATCH", namespace, {"metadata": {"labels": {"test": "yes"}}}, actor, boundary)
        api.expect(403, "DELETE", namespace, actor=actor, policy=boundary)
        api.expect(403, "POST", at(CORE, "namespaces"), resource("v1", "Namespace", APP_NS),
                   actor, boundary)
        for subresource, query in (("exec", "?container=approvals&command=true&stdout=true"),
                                   ("attach", "?container=approvals&stdout=true"),
                                   ("portforward", "?ports=8443"), ("proxy", "")):
            for method in ("GET", "POST"):
                api.expect(403, method, f"{pods}/{pod_name}/{subresource}{query}",
                           actor=actor, policy=boundary)
        services = at(CORE, "services", APP_NS)
        api.expect(403, "GET", f"{services}/{APP}:8443/proxy/", actor=actor, policy=boundary)


    job_template = {"spec": {"template": {**template,
                                         "spec": {**template["spec"], "restartPolicy": "Never"}}}}
    for group, plural, kind in ((APPS, "daemonsets", "DaemonSet"),
                                (APPS, "statefulsets", "StatefulSet"),
                                ("/apis/batch/v1", "jobs", "Job"),
                                ("/apis/batch/v1", "cronjobs", "CronJob"),
                                (CORE, "replicationcontrollers", "ReplicationController")):
        version = group.removeprefix("/apis/") if group.startswith("/apis/") else "v1"
        if kind == "Job":
            spec = job_template["spec"]
        elif kind == "CronJob":
            spec = {"schedule": "0 0 * * *", "jobTemplate": job_template}
        else:
            selector = (deployment["spec"]["selector"]["matchLabels"] if kind == "ReplicationController"
                        else deployment["spec"]["selector"])
            spec = {"selector": selector, "template": template}
            if kind == "StatefulSet":
                spec["serviceName"] = APP
        api.expect(403, "POST", at(group, plural, APP_NS),
                   resource(version, kind, "blocked", APP_NS, spec=spec), FLUX, workloads)

    for namespace in ("network", "unrelated"):
        api.expect(201, "POST", at(CORE, "serviceaccounts", namespace),
                   resource("v1", "ServiceAccount", "default", namespace), FLUX)
    other_pods = at(CORE, "pods", "unrelated")
    external = resource("v1", "Pod", "unrelated", "unrelated",
                        spec={"containers": [{"name": "probe", "image": "example.invalid/proof"}]})
    api.expect(201, "POST", other_pods, external, WORKBENCH)
    # Connect reaches the regular handler, which has no node for this test pod.
    api.expect(400, "POST", f"{other_pods}/unrelated/exec?container=probe&command=true&stdout=true",
               actor=WORKBENCH)
    api.expect(200, "PATCH", f"{other_pods}/unrelated", {"metadata": {"labels": {"proof": "pass"}}},
               SESSION)
    api.expect(200, "DELETE", f"{other_pods}/unrelated", actor=WORKBENCH)

    notices = at(CORE, "configmaps", SYSTEM_NS, LEDGER)
    for actor in (WORKBENCH, SESSION, TOOLS, CALLER, FLUX):
        api.expect(403, "PATCH", notices, {"data": {"notices.json": '{"forged":true}'}},
                   actor, notice_boundary)
        api.expect(403, "DELETE", notices, actor=actor, policy=notice_boundary)
    for actor in (OPERATOR, KEEPER):
        api.expect(200, "GET", notices, actor=actor)
        api.expect(200, "PATCH", notices, {"data": {"notices.json": '{}'}}, actor)
    api.expect(200, "DELETE", notices, actor=KEEPER)
    api.expect(201, "POST", at(CORE, "configmaps", SYSTEM_NS),
               named(render("rights"), "ConfigMap"), FLUX)
    api.expect(200, "DELETE", notices, actor=OPERATOR)

    for item in yaml.safe_load_all((ROOT / "ks.yaml").read_text()):
        configs = at(KUSTOMIZATIONS, "kustomizations", SYSTEM_NS)
        name = item["metadata"]["name"]
        api.expect(201, "POST", configs, item, FLUX)
        assert api.expect(200, "GET", f"{configs}/{name}")["spec"]["suspend"] is True
        for actor in (WORKBENCH, SESSION, TOOLS, CALLER):
            api.expect(403, "POST", configs, item, actor, flux_boundary)
            for change in ({"spec": {"suspend": False}}, {"spec": {"suspend": True}},
                           {"metadata": {"annotations": {"reconcile.fluxcd.io/requestedAt": "now"}}}):
                api.expect(403, "PATCH", f"{configs}/{name}", change, actor, flux_boundary)
            api.expect(403, "DELETE", f"{configs}/{name}", actor=actor, policy=flux_boundary)
            api.expect(403, "PATCH", f"{configs}/{name}/status", {"status": {"observedGeneration": 1}},
                       actor, flux_boundary)
        api.expect(200, "PATCH", f"{configs}/{name}", {"spec": {"suspend": True}}, FLUX)

    for name in ("cluster", "cluster-apps", "another-app"):
        item = resource("kustomize.toolkit.fluxcd.io/v1", "Kustomization", name, "flux-system",
                        spec={"interval": "30m", "prune": True,
                              "sourceRef": {"kind": "GitRepository", "name": "haynes-ops"}})
        configs = at(KUSTOMIZATIONS, "kustomizations", "flux-system")
        api.expect(201, "POST", configs, item, FLUX)
        path = f"{configs}/{name}"
        api.expect(200, "PATCH", path, {"spec": {"suspend": True}}, WORKBENCH)
        api.expect(200, "PATCH", path, {"spec": {"suspend": False}}, WORKBENCH)
        api.expect(200, "PATCH", path, {"metadata": {"annotations": {
            "reconcile.fluxcd.io/requestedAt": "now"}}}, WORKBENCH)
        if name != "another-app":
            api.expect(403, "PATCH", path, {"spec": {"path": "./other"}}, WORKBENCH, flux_boundary)
            api.expect(403, "DELETE", path, actor=WORKBENCH, policy=flux_boundary)

    sources = at(SOURCES, "gitrepositories", "flux-system")
    source = resource("source.toolkit.fluxcd.io/v1", "GitRepository", "haynes-ops", "flux-system",
                      spec={"interval": "30m", "url": "https://example.invalid/disposable"})
    api.expect(201, "POST", sources, source, FLUX)
    source_path = f"{sources}/haynes-ops"
    api.expect(200, "PATCH", source_path, {"metadata": {"annotations": {
        "reconcile.fluxcd.io/requestedAt": "now"}}}, WORKBENCH)
    for change in ({"spec": {"suspend": True}}, {"spec": {"ref": {"branch": "other"}}},
                   {"metadata": {"annotations": {"another": "value"}}}):
        api.expect(403, "PATCH", source_path, change, WORKBENCH, flux_boundary)
    api.expect(403, "DELETE", source_path, actor=WORKBENCH, policy=flux_boundary)
    api.expect(403, "PATCH", f"{source_path}/status", {"status": {"observedGeneration": 1}},
               WORKBENCH, flux_boundary)
    api.expect(200, "PATCH", source_path, {"spec": {"suspend": True}}, FLUX)

    network_cases(api)
    print(f"Admission: {api.count - initial_count} passed cases", flush=True)


def network_cases(api):
    policy = "dev-env-approvals-network-boundary"
    network_pods = at(CORE, "pods", "network")
    networks = at(APPS, "deployments", "network")
    pod_spec = {"containers": [{"name": "probe", "image": "example.invalid/proof"}]}
    connects = (("exec", "?command=true&stdout=true"), ("attach", "?stdout=true"),
                ("portforward", "?ports=8443"), ("proxy", ""))
    for name in ("traefik-external", "cloudflare-tunnel", "cloudflare-tunnel-sigoalumni"):
        labels = {"app.kubernetes.io/name": name}
        secured_pod_spec = {**pod_spec, "serviceAccountName": name}
        api.expect(201, "POST", at(CORE, "serviceaccounts", "network"),
                   resource("v1", "ServiceAccount", name, "network"), FLUX)
        deployment = resource("apps/v1", "Deployment", name, "network", spec={
            "selector": {"matchLabels": labels}, "template": {
                "metadata": {"labels": labels}, "spec": secured_pod_spec,
            },
        })
        api.expect(201, "POST", networks, deployment, FLUX)
        pod_name = f"{name}-abc-probe"
        pod = resource("v1", "Pod", pod_name, "network", spec=secured_pod_spec)
        api.expect(201, "POST", network_pods, pod, FLUX)
        for actor in (WORKBENCH, SESSION):
            for subresource, query in connects:
                for method in ("GET", "POST"):
                    api.expect(403, method, f"{network_pods}/{pod_name}/{subresource}{query}",
                               actor=actor, policy=policy)
            for address in (f"{pod_name}:8443", f"https:{pod_name}:https"):
                api.expect(403, "GET", f"{network_pods}/{address}/proxy/",
                           actor=actor, policy=policy)
        api.expect(200, "PATCH", f"{networks}/{name}", {"spec": {"template": {"metadata": {
            "annotations": {"kubectl.kubernetes.io/restartedAt": "2026-12-30T00:00:00Z"},
        }}}}, WORKBENCH)
        api.expect(200, "DELETE", f"{network_pods}/{pod_name}", actor=WORKBENCH)

    for namespace, pod_name in (("network", "other"), ("unrelated", "traefik-external-probe")):
        pods = at(CORE, "pods", namespace)
        for actor in (WORKBENCH, SESSION):
            api.expect(201, "POST", pods, resource("v1", "Pod", pod_name, namespace, spec=pod_spec),
                       FLUX)
            # A pod without a node reaches the ordinary connect handler and returns 400.
            api.expect(400, "POST", f"{pods}/{pod_name}/exec?command=true&stdout=true", actor=actor)
            api.expect(200, "DELETE", f"{pods}/{pod_name}", actor=actor)

    for item in render("route"):
        name = item["metadata"]["name"]
        plural = {"IngressRoute": "ingressroutes", "Middleware": "middlewares"}[item["kind"]]
        target = at(ROUTING, plural, "network")
        api.expect(201, "POST", target, item, FLUX)
        for actor in (WORKBENCH, SESSION):
            api.expect(403, "POST", target, item, actor, policy)
            api.expect(403, "PATCH", f"{target}/{name}", {"metadata": {"labels": {"test": "yes"}}},
                       actor, policy)
            api.expect(403, "DELETE", f"{target}/{name}", actor=actor, policy=policy)
        other_name = f"{name}-unrelated"
        item["metadata"]["name"] = other_name
        api.expect(201, "POST", target, item, WORKBENCH)
        api.expect(200, "DELETE", f"{target}/{other_name}", actor=WORKBENCH)


class Echo(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        super().setup()

    def log_message(self, *args):
        pass

    def respond(self):
        # Echo the raw target before the Python handler's own path cleanup.
        target = self.requestline.split(" ", 2)[1]
        body = f"{self.command} {target}".encode()
        self.send_response(200)
        self.send_header("X-Approval-Echo", "reached")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = respond
    do_POST = respond
    do_HEAD = respond
    do_PUT = respond
    do_DELETE = respond
    do_OPTIONS = respond
    do_PATCH = respond
    do_TRACE = respond


@contextmanager
def echo_server(cert, key):
    # The real IngressRoute Service port stays 8443. The echo and Traefik
    # each bind a local socket; no loopback EndpointSlice can be registered.
    with ThreadingHTTPServer(("127.0.0.1", 8443), Echo) as server:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join(timeout=5)


class Ingress(HTTPSConnection):
    def __init__(self, port, cert):
        super().__init__(HOST, port, context=ssl.create_default_context(cafile=str(cert)), timeout=4)

    def connect(self):
        connection = socket.create_connection(("127.0.0.1", self.port), self.timeout)
        self.sock = self._context.wrap_socket(connection, server_hostname=self.host)

    def call(self, method, path, ip="192.0.2.25", host=HOST):
        headers = {"Host": host}
        if ip is not None:
            headers["Cf-Connecting-Ip"] = ip
        try:
            self.request(method, path, headers=headers)
            response = self.getresponse()
            return response.status, response.getheader("X-Approval-Echo"), response.read()
        except OSError:
            self.close()
            raise

def install_backend(api, cert, key):
    secret_fields = {name: b64encode(path.read_bytes()).decode() for name, path in
                     (("tls.crt", cert), ("tls.key", key), ("ca.crt", cert))}
    for namespace, name in ((APP_NS, "dev-env-approvals-tls"), ("network", "certificate-haynesnetwork")):
        doc = resource("v1", "Secret", name, namespace, data=secret_fields,
                       type="kubernetes.io/tls")
        api.expect(201, "POST", at(CORE, "secrets", namespace), doc, FLUX)
    # Envtest has no service dataplane. Redirect only the target of the
    # Service to the loopback echo; use the unchanged IngressRoute and TLS transport.
    api.expect(200, "PATCH", at(CORE, "services", APP_NS, APP), {"spec": {
        "type": "ExternalName", "externalName": "localhost",
        "clusterIP": None, "clusterIPs": None, "selector": None,
    }}, FLUX)
    transport = named(render("app"), "ServersTransport")
    api.expect(201, "POST", at(ROUTING, "serverstransports", APP_NS), transport, FLUX)


def route_cases(stack, api, args, directory, cert, key):
    stack.enter_context(echo_server(cert, key))
    install_backend(api, cert, key)
    port = free_port()
    config = directory / "traefik.yaml"
    external = ROOT.parents[1] / "network/traefik/traefik-external/app/helmrelease.yaml"
    access_log = yaml.safe_load(external.read_text())["spec"]["values"]["accessLog"]
    assert access_log.pop("enabled") is True
    access_log["filePath"] = str(directory / "access.log")
    config.write_text(yaml.safe_dump({
        "entryPoints": {"websecure": {"address": f"127.0.0.1:{port}", "http": {"tls": {}}}},
        "providers": {"kubernetesCRD": {
            "endpoint": api.endpoint, "token": api.token, "certAuthFilePath": str(cert),
            "ingressClass": "traefik-external", "allowCrossNamespace": True,
            "allowExternalNameServices": True,
        }},
        "accessLog": access_log,
        "log": {"level": "DEBUG"},
    }))
    traefik = stack.enter_context(process([args.traefik, "--configFile", config], directory, "traefik.log"))
    ingress = Ingress(port, cert)
    stack.callback(ingress.close)
    expected = {
        "GET": ("/auth/bootstrap", "/auth/callback", "/phone/setup", "/phone/this",
                "/phone/app.js", "/phone/app.webmanifest", "/phone/icon-192.png",
                "/phone/icon-512.png", ASKS, f"{ASKS}/ask-0123456789abcdef"),
        "POST": ("/auth/login", "/auth/logout", "/phone/setup/begin", "/phone/setup/finish",
                 "/phone/open/begin", "/phone/open/finish", "/phone/remove",
                 f"{ASKS}/ask-0123456789abcdef/answer", f"{ASKS}/ask-0123456789abcdef/challenge"),
    }
    wait_for(lambda: ingress.call("GET", "/auth/bootstrap")[0] == 200, "Traefik route")
    count = 0
    for method, paths in expected.items():
        for path in paths:
            count += 1
            result = ingress.call(method, path, f"192.0.2.{40 + count}")
            assert result == (200, "reached", f"{method} {path}".encode()), (path, result)

    wrong_paths = (
        "/", "/healthz", "/readyz", "/phone", "/phone/setup/", "/phone/setup/extra",
        "/phone/setup.json", "/auth", "/auth/bootstrap/", "/portal",
        f"{ASKS}/", f"{ASKS}/not-an-ask", f"{ASKS}/ask-0123456789abcdeF",
        f"{ASKS}/ask-0123456789abcdef/nope",
    )
    methods = ("GET", "POST", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE", "TRACE", "BREW")
    rejected = [("GET", path) for path in wrong_paths]
    rejected += [(method, path) for valid, paths in expected.items() for path in paths
                 for method in methods if method != valid]
    for index, (method, path) in enumerate(rejected, 1):
        result = ingress.call(method, path, f"2001:db8:1::{index:x}")
        refusals = (418,) if path == "/auth/callback" else (400, 404, 405)
        assert result[0] in refusals and result[1] is None, (method, path, result)
    for ip in (None, "", "not-a-client-address"):
        result = ingress.call("GET", "/auth/bootstrap", ip)
        assert result[0] == 404 and result[1] is None, (ip, result)

    assert ingress.call("GET", "/auth/bootstrap", host="unrelated.invalid")[:2] == (404, None)

    aliases = (
        "/auth//bootstrap", "//auth/bootstrap", "/auth/./bootstrap", "/other/../auth/bootstrap",
        "/other/%2e%2e/auth/bootstrap", "/%61uth/bootstrap", "/auth/bootstr%61p",
        f"{ASKS}/ask-0123456789abcde%66", "/auth%2Fbootstrap", "/auth%2fbootstrap",
        "/auth%252Fbootstrap", "/auth%5Cbootstrap", "/phone/setup%3F",
        "/other/../healthz", "/other//readyz", "/%68ealthz",
    )
    normalized_cases = [("GET", path) for path in aliases] + [
        ("POST", "/phone//open/begin"), ("POST", "/other/../auth/login"),
        ("POST", "/%61uth/bootstrap"), ("GET", "/other/../auth/login"),
    ]
    for index, (method, path) in enumerate(normalized_cases, 1):
        status, reached, body = ingress.call(method, path, f"2001:db8:2::{index:x}")
        if reached is None:
            assert status in (400, 404), (path, status, body)
            print(f"{method} {path} -> refused ({status})")
        else:
            assert status == 200 and body in {
                f"{method} {allowed}".encode() for allowed in expected[method]
            }, (path, status, body)
            print(f"{method} {path} -> {body.decode()}")

    callback = "/auth/callback?code=synthetic-code&state=accepted-state%2Fvalue"
    assert ingress.call("GET", callback, "192.0.2.200") == (200, "reached", f"GET {callback}".encode())
    assert ingress.call("GET", f"{ASKS}?cursor=opaque%2Fvalue", "192.0.2.200")[0] == 200
    for method, ip in (("GET", None), ("GET", "not-an-address"), ("POST", "192.0.2.200")):
        denied = ingress.call(method, "/auth/callback?code=synthetic-refused&state=refused-state", ip)
        assert denied[:2] == (418, None), denied

    noisy_ip = "192.0.2.201"
    second_connection = Ingress(port, cert)
    stack.callback(second_connection.close)
    assert second_connection.call("GET", "/auth/bootstrap", "2001:db8::2")[:2] == (200, "reached")

    burst_start = monotonic()
    burst = [ingress.call("GET", "/auth/bootstrap", noisy_ip)[0] for _ in range(16)]
    assert burst == [200] * 16, burst
    limited = second_connection.call("GET", "/auth/callback?code=synthetic-limited&state=limited-state", noisy_ip)
    assert limited[:2] == (429, None), (limited[:2], monotonic() - burst_start)
    assert second_connection.call("POST", "/auth/login", noisy_ip)[:2] == (429, None)
    assert second_connection.call("GET", "/auth/bootstrap", "2001:db8::2")[:2] == (200, "reached")
    sleep(0.35)
    assert second_connection.call("POST", "/auth/login", noisy_ip)[:2] == (200, "reached")
    sleep(4.1)
    assert [ingress.call("GET", "/auth/bootstrap", noisy_ip)[0] for _ in range(16)] == [200] * 16

    traefik.terminate()
    traefik.wait(timeout=5)
    access_entries = (directory / "access.log").read_text()
    debug_entries = (directory / "traefik.log").read_text()
    assert "/healthz" in access_entries, "expected a control entry from the shared listener"
    for marker in ("synthetic-code", "synthetic-refused", "synthetic-limited",
                   "accepted-state", "refused-state", "limited-state"):
        assert marker not in access_entries and marker not in debug_entries, f"callback query logged: {marker}"

    print(f"Ingress: {count} allowed routes, {len(rejected) + 7} method/path/host/header refusals, "
          f"{len(normalized_cases)} normalization cases, query preserved, "
          "accepted and refused callbacks absent from access and debug logs, "
          "visitor isolated and burst shared across methods and connections", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--envtest", required=True, type=Path)
    parser.add_argument("--flux", required=True, type=Path)
    parser.add_argument("--traefik", required=True, type=lambda path: Path(path).resolve())
    parser.add_argument("--traefik-crds", required=True, type=Path)
    args = parser.parse_args()
    args.envtest = args.envtest.resolve()
    with tempfile.TemporaryDirectory(prefix="op219-") as temp, ExitStack() as stack:
        directory = Path(temp)
        api, cert, key = make_local_api(stack, args, directory)
        stack.callback(api.session.close)
        install_fixtures(api, args)
        admission_cases(api)
        route_cases(stack, api, args, directory, cert, key)


if __name__ == "__main__":
    main()
