#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["PyYAML==6.0.3", "jsonschema==4.25.1"]
# ///
"""Unregistered packet guard + synthetic mapping tests, not live IdP/DB proof."""
import argparse
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
import hashlib
import io
import json
import importlib.util
import re
from pathlib import Path
import sys
import textwrap
from types import ModuleType, SimpleNamespace
import unittest
from unittest import mock

import jsonschema
import yaml

ROOT = Path(__file__).resolve().parents[3]
PACKET = ROOT / ".agents/reports/portal178-m5c/pending"
BLUEPRINT = ROOT / "kubernetes/main/apps/network/authentik/app/blueprints/97-dev-env-v2-portal-oidc.yaml"
AUTHENTIK_KUSTOMIZATION = BLUEPRINT.parents[1] / "kustomization.yaml"
CLUSTER = ROOT / "kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml"
# The portal ServiceAccount. The witness RBAC beside it is gone (Tom, 2026-10-26: "drop the switch").
PORTAL_SA = ROOT / "kubernetes/main/apps/dev-env-system/rbac/app/portal-serviceaccount.yaml"
PORTAL_OIDC = ROOT / "kubernetes/main/apps/dev-env-system/secrets/app/externalsecret-portal-oidc.yaml"
RUNTIME = "dev_env_v2_portal_runtime"
MIGRATOR = "dev_env_v2_portal_migrator"
# What makes an Authentik object the portal's: its name, slug or client id, or a
# sign-in callback on the portal's host. Blueprint 97 is the only file that may use them.
PORTAL_NAME = re.compile(r"dev-env(-v\d+)?-portal")
PORTAL_HOST = "dev-env-v2.haynesops.com"
PORTAL_CALLBACK = f"https://{PORTAL_HOST}/auth/callback"
VERIFY_CHECKS = {"target", "roles", "database_acl", "schema_acl", "tables_acl", "default_acl",
                 "role_settings", "portal_objects", "cluster_role_settings", "portal_backends"}


class BlueprintLoader(yaml.SafeLoader):
    pass

BlueprintLoader.add_constructor("!Find", lambda loader, node: {"!Find": loader.construct_sequence(node, deep=True)})
BlueprintLoader.add_constructor("!KeyOf", lambda loader, node: {"!KeyOf": loader.construct_scalar(node)})


class AnyBlueprintLoader(BlueprintLoader):
    """Also keeps every other tag (!File, !Context, ...) as {tag: argument}, unresolved.

    Blueprint 97 stays on the strict loader: a new tag there is a change to review.
    """


def keep_tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return {"!" + suffix: loader.construct_scalar(node)}
    if isinstance(node, yaml.SequenceNode):
        return {"!" + suffix: loader.construct_sequence(node, deep=True)}
    return {"!" + suffix: loader.construct_mapping(node, deep=True)}


AnyBlueprintLoader.add_multi_constructor("!", keep_tag)


def load(name):
    return yaml.load((PACKET / name).read_text(), Loader=BlueprintLoader)


def load_component_guard():
    component_path = ROOT / "scripts/tests/portal178-m5d/test_component.py"
    spec = importlib.util.spec_from_file_location("portal_component_guard", component_path)
    component = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(component)
    return component


def approved_portal_oidc_violations(path, doc):
    """Allow only the installed OIDC projection, including its exact contents."""
    expected = {
        "apiVersion": "external-secrets.io/v1",
        "kind": "ExternalSecret",
        "metadata": {"name": "dev-env-v2-portal-oidc", "namespace": "dev-agents"},
        "spec": {
            "secretStoreRef": {"kind": "ClusterSecretStore", "name": "onepassword-connect"},
            "refreshInterval": "1h",
            "target": {
                "name": "dev-env-v2-portal-oidc", "creationPolicy": "Owner", "deletionPolicy": "Delete",
                "template": {"engineVersion": "v2", "mergePolicy": "Replace", "type": "Opaque", "data": {
                    "OIDC_CLIENT_ID": "{{ .OIDC_CLIENT_ID }}",
                    "OIDC_CLIENT_SECRET": "{{ .OIDC_CLIENT_SECRET }}",
                }},
            },
            "data": [
                {"secretKey": "OIDC_CLIENT_ID", "remoteRef": {"key": "dev-env", "property": "OIDC_CLIENT_ID"}},
                {"secretKey": "OIDC_CLIENT_SECRET", "remoteRef": {"key": "dev-env", "property": "OIDC_CLIENT_SECRET"}},
            ],
        },
    }
    violations = []
    if path.resolve() != PORTAL_OIDC.resolve():
        violations.append("wrong-path")
    if doc != expected:
        violations.append("noncanonical-oidc-projection")
    return violations


def structural_schema(path):
    crd = yaml.safe_load(path.read_text())
    return next(v for v in crd["spec"]["versions"] if v["storage"])["schema"]["openAPIV3Schema"]


def matches(selector, labels):
    if any(labels.get(key) != value for key, value in selector.get("matchLabels", {}).items()):
        return False
    for expression in selector.get("matchExpressions", []):
        key, operator = expression["key"], expression["operator"]
        present = key in labels
        if operator == "In" and (not present or labels[key] not in expression["values"]):
            return False
        if operator == "NotIn" and present and labels[key] in expression["values"]:
            return False
        if operator == "Exists" and not present:
            return False
        if operator == "DoesNotExist" and present:
            return False
        if operator not in {"In", "NotIn", "Exists", "DoesNotExist"}:
            raise AssertionError("unhandled selector operator")
    return True


def network_exclusion_proof(policies, pods):
    proposal = load("bff-network-exclusions.json")
    selected = {p["metadata"]["name"]: p for p in policies
                if p["metadata"]["name"] in proposal["excludeFromClusterPolicies"]}
    assert set(selected) == set(proposal["excludeFromClusterPolicies"])
    bff = {"io.kubernetes.pod.namespace": "dev-agents", "app.kubernetes.io/name": "dev-env-v2-portal"}
    checked = 0
    for policy in selected.values():
        staged = policy["spec"]["endpointSelector"]
        without = deepcopy(staged)
        expression, = [e for e in staged["matchExpressions"]
                       if e["key"] == "app.kubernetes.io/name" and e["operator"] == "NotIn"]
        assert expression["values"][-1] == proposal["podNameLabel"]
        assert expression["values"].count(proposal["podNameLabel"]) == 1
        removed, = [e for e in without["matchExpressions"]
                    if e["key"] == "app.kubernetes.io/name" and e["operator"] == "NotIn"]
        removed["values"] = [value for value in removed["values"] if value != proposal["podNameLabel"]]
        assert not matches(staged, bff) and matches(without, bff)
        for pod in pods:
            labels = dict(pod["metadata"].get("labels", {}))
            labels["io.kubernetes.pod.namespace"] = pod["metadata"]["namespace"]
            assert labels.get("app.kubernetes.io/name") != proposal["podNameLabel"], "name already exists; stop"
            assert matches(staged, labels) == matches(without, labels), "other pod selector changed"
            checked += 1
    return checked


def compose_hba(registered, allow_rule):
    if reject_stage_violations(registered, allow_rule):
        raise AssertionError("refuse to compose a reject stage that already allows")
    index = next(i for i, line in enumerate(registered) if line.startswith("host all "))
    return registered[:index] + [allow_rule] + registered[index:]


def hba_stage_violations(registered, allow_rule):
    violations = []
    for line in registered:
        if line.startswith("hostssl ") or "scram-sha-256" in line or not line.endswith(" reject"):
            violations.append("allow in reject stage")
        if not (line.startswith("host replication ") or line.startswith("hostnossl ") or line.startswith("host all ")):
            violations.append("non-reject rule")
    if (MIGRATOR in allow_rule or not allow_rule.startswith("hostssl dev_env_v2_portal " + RUNTIME + " ")
            or "scram-sha-256" not in allow_rule):
        violations.append("migrator or non-runtime allow")
    return violations


def expected_reject_hba():
    both = RUNTIME + "," + MIGRATOR
    return [
        f"host replication {both} 0.0.0.0/0 reject", f"host replication {both} ::/0 reject",
        f"hostnossl all {both} 0.0.0.0/0 reject", f"hostnossl all {both} ::/0 reject",
        f"host all {both} 0.0.0.0/0 reject", f"host all {both} ::/0 reject",
    ]


def reject_stage_violations(registered, allow_rule):
    violations = hba_stage_violations(registered, allow_rule)
    if registered != expected_reject_hba():
        violations.append("registered reject stage differs from the approved six rules")
    return violations


def compose_managed_roles(existing, staged):
    """Merge a future role stage by name without dropping unrelated roles."""
    merged = deepcopy(existing)
    positions = {role["name"]: i for i, role in enumerate(merged)}
    for role in staged:
        position = positions.get(role["name"])
        if position is None:
            positions[role["name"]] = len(merged)
            merged.append(deepcopy(role))
        else:
            merged[position] = deepcopy(role)
    return merged


def compose_role_stage(base, stage):
    """Apply the roles-only fragment without touching the base HBA or other spec."""
    composed = deepcopy(base)
    managed = composed["spec"].setdefault("managed", {})
    managed["roles"] = compose_managed_roles(managed.get("roles", []), stage["spec"]["managed"]["roles"])
    return composed


def load_blueprint():
    return yaml.load(BLUEPRINT.read_text(), Loader=BlueprintLoader)


def generated_files(kustomization):
    """Every file the kustomization puts in a ConfigMap or Secret, whatever its key or name."""
    doc = yaml.safe_load(kustomization.read_text())
    return [(kustomization.parent / item.split("=", 1)[-1]).resolve()
            for kind in ("configMapGenerator", "secretGenerator")
            for generator in doc.get(kind) or [] for item in generator.get("files") or []]


def nodes(value):
    """The value and everything below it, mapping keys included."""
    yield value
    if isinstance(value, dict):
        value = [*value, *value.values()]
    if isinstance(value, (list, tuple)):
        for child in value:
            yield from nodes(child)


def names_portal(value):
    return bool(PORTAL_NAME.search(re.sub(r"[^a-z0-9]+", "-", value.lower())))


def tags(value):
    return [(node, key) for node in nodes(value) if isinstance(node, dict)
            for key in node if isinstance(key, str) and key.startswith("!")]


def opaque(value, context):
    """True when a tag hides the value. Only a !Context that the blueprint itself fills is readable."""
    return any(tag != "!Context" or not isinstance(node[tag], str) or node[tag] not in context
               or opaque(context[node[tag]], {}) for node, tag in tags(value))


def entry_findings(entry, context):
    # Authentik ignores the case of a model name.
    model = entry["model"].lower() if isinstance(entry["model"], str) else "unreadable model"
    identifiers, attrs = entry.get("identifiers") or {}, entry.get("attrs") or {}
    fields = {**identifiers, **attrs}
    identity = [fields[key] for key in ("name", "slug", "client_id") if key in fields]
    reasons = []
    # Tag arguments count: !Find reaches the portal's objects from another file.
    if any(isinstance(node, str) and names_portal(node)
           for node in nodes([identifiers, identity, context, [node[tag] for node, tag in tags(attrs)]])):
        reasons.append("portal name")
    provider = model.startswith("authentik_providers_") and model.endswith("provider")
    if provider:
        regexes = [node["url"] for node in nodes(fields.get("redirect_uris")) if isinstance(node, dict)
                   and node.get("matching_mode") == "regex" and isinstance(node.get("url"), str)]
        if (any(isinstance(node, str) and PORTAL_HOST in node.lower() for node in nodes([fields, context]))
                or any(re.fullmatch(regex, PORTAL_CALLBACK) for regex in regexes)):
            reasons.append("portal callback")
    if provider or model in ("authentik_core.application", "unreadable model"):
        # Fail closed: a client that hides who it is could be the portal's.
        if not identity or opaque([identity, fields.get("redirect_uris"), fields.get("external_host")], context):
            reasons.append("unreadable identity")
    return [model + ": " + reason for reason in reasons]


def portal_client_findings(text):
    """Why this text defines, changes or refers to the portal's sign-in client.

    Reads a blueprint file, or blueprint text inside a ConfigMap or another manifest.
    Comments and descriptions do not count. Findings name models, never values.
    """
    if "authentik_" not in text:
        return []
    try:
        docs = list(yaml.load_all(text, Loader=AnyBlueprintLoader))
    except yaml.YAMLError:
        # A template placeholder, for example. The raw text still gives the portal away.
        return ["unparsed text: portal name or host"] if names_portal(text) or PORTAL_HOST in text.lower() else []
    findings = []
    for doc in docs:
        context = doc.get("context") if isinstance(doc, dict) else None
        for node in nodes(doc):
            if isinstance(node, str) and len(node) < len(text):
                findings += portal_client_findings(node)
            elif isinstance(node, dict) and "model" in node and ("identifiers" in node or "attrs" in node):
                findings += entry_findings(node, context if isinstance(context, dict) else {})
    return findings


def check_crds(cluster_crd, database_crd):
    original = yaml.safe_load((ROOT / "kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml").read_text())
    original["metadata"]["namespace"] = "database"
    role_stage = load("roles-stage-preproof.patch.yaml")
    merged = compose_role_stage(original, role_stage)
    jsonschema.validate(merged, structural_schema(cluster_crd))
    post_proof = load("cluster-portal.patch.yaml")
    merged = deepcopy(original)
    managed = merged["spec"].setdefault("managed", {})
    managed["roles"] = compose_managed_roles(managed.get("roles", []), post_proof["spec"]["managed"]["roles"])
    merged["spec"]["postgresql"].update(post_proof["spec"]["postgresql"])
    jsonschema.validate(merged, structural_schema(cluster_crd))
    jsonschema.validate(load("database.yaml"), structural_schema(database_crd))
    print("PASS: supplied pinned/live CRD structural validation (not CEL/admission/controller execution)")


PORTAL_BLUEPRINT_FINDINGS = [
    "authentik_policies_expression.expressionpolicy: portal name",
    "authentik_providers_oauth2.scopemapping: portal name",
    "authentik_providers_oauth2.oauth2provider: portal name",
    "authentik_providers_oauth2.oauth2provider: portal callback",
    "authentik_core.application: portal name",
]


class Packet(unittest.TestCase):
    def test_role_and_projection_isolation(self):
        role_stage = load("roles-stage-preproof.patch.yaml")["spec"]
        post_proof = load("cluster-portal.patch.yaml")["spec"]
        self.assertEqual(set(role_stage), {"managed"})
        self.assertEqual(set(post_proof), {"managed", "postgresql"})
        self.assertEqual(role_stage["managed"], post_proof["managed"])
        roles = role_stage["managed"]["roles"]
        self.assertEqual([r["name"] for r in roles], [RUNTIME, MIGRATOR])
        for r in roles:
            self.assertIs(r["login"], r["name"] == RUNTIME)
            self.assertEqual(r["connectionLimit"], 8 if r["name"] == RUNTIME else 1)
            for flag in ("inherit", "superuser", "createdb", "createrole", "replication", "bypassrls"):
                self.assertIs(r[flag], False)
            self.assertEqual(r["inRoles"], [])
        self.assertEqual(roles[0]["passwordSecret"], {"name": "dev-env-v2-portal-runtime-db"})
        docs = list(yaml.safe_load_all((PACKET / "role-externalsecrets.yaml").read_text()))
        self.assertEqual(len(docs), 1, "NOLOGIN migrator receives no password/Secret")
        self.assertTrue(roles[1]["disablePassword"])
        self.assertNotIn("passwordSecret", roles[1])
        docs.append(load("runtime-externalsecret.yaml"))
        for i, doc in enumerate(docs):
            spec = doc["spec"]
            self.assertEqual(set(spec), {"secretStoreRef", "refreshInterval", "target", "data"})
            self.assertEqual(spec["secretStoreRef"], {"kind": "ClusterSecretStore", "name": "onepassword-connect"})
            fields = ["DB_USERNAME", "DB_PASSWORD"]
            if i == 1:
                fields += ["SESSION_AEAD_KEY", "SESSION_GENERATION"]
            item = "dev-env"
            self.assertEqual(spec["data"], [{"secretKey": f, "remoteRef": {"key": item, "property": f}} for f in fields])
            self.assertNotIn("dev-env-v2-portal", [entry["remoteRef"]["key"] for entry in spec["data"]])
            self.assertNotIn("dev-env-v2-portal-runtime", [entry["remoteRef"]["key"] for entry in spec["data"]])
            self.assertNotIn("dataFrom", spec)
            self.assertEqual(spec["target"]["deletionPolicy"], "Delete")
            self.assertEqual(spec["target"]["creationPolicy"], "Owner")
            if i == 0:
                self.assertEqual(spec["target"]["template"]["metadata"]["labels"], {"cnpg.io/reload": "true"})
            expected_keys = {"username", "password"} if i == 0 else set(fields)
            self.assertEqual(set(spec["target"]["template"]["data"]), expected_keys)

    def test_database_ownership_and_hba_order(self):
        db = load("database.yaml")["spec"]
        self.assertEqual(db["owner"], "postgres")
        self.assertEqual(db["databaseReclaimPolicy"], "retain")
        self.assertEqual(db["schemas"], [{"name": "portal", "owner": MIGRATOR, "ensure": "present"}])
        rules = load("cluster-portal.patch.yaml")["spec"]["postgresql"]["pg_hba"]
        both = RUNTIME + "," + MIGRATOR
        reject = load("hba-stage-reject.yaml")["pg_hba"]
        allow = load("hba-stage-allow.yaml")["rule"]
        self.assertEqual(reject_stage_violations(reject, allow), [])
        self.assertEqual(rules, compose_hba(reject, allow))
        self.assertEqual(rules, [
            f"host replication {both} 0.0.0.0/0 reject", f"host replication {both} ::/0 reject",
            f"hostnossl all {both} 0.0.0.0/0 reject", f"hostnossl all {both} ::/0 reject",
            f"hostssl dev_env_v2_portal {RUNTIME} 10.42.0.0/16 scram-sha-256",
            f"host all {both} 0.0.0.0/0 reject", f"host all {both} ::/0 reject"])
        shadowed = reject + [allow]
        catch = next(i for i, line in enumerate(shadowed) if line.startswith("host all "))
        self.assertGreater(shadowed.index(allow), catch, "appending the allow after the catch-all never matches")
        self.assertNotIn(MIGRATOR, allow)

    def test_role_preproof_preserves_reject_stage_and_existing_roles(self):
        role_stage = load("roles-stage-preproof.patch.yaml")
        self.assertEqual(role_stage["metadata"], {"name": "postgres16", "namespace": "database"})
        self.assertEqual(set(role_stage["spec"]), {"managed"})
        self.assertNotIn("postgresql", role_stage["spec"])
        registered = yaml.safe_load(CLUSTER.read_text())["spec"]["postgresql"]["pg_hba"]
        reject = load("hba-stage-reject.yaml")["pg_hba"]
        allow = load("hba-stage-allow.yaml")["rule"]
        # Post-proof (2026-10-26): exactly the reviewed six rejects plus the one
        # runtime-only hostssl allow, before the two "host all" rejects.
        post_proof = load("cluster-portal.patch.yaml")["spec"]["postgresql"]["pg_hba"]
        registered = load_component_guard().portal_hba_rules(registered, post_proof)
        self.assertEqual(registered, post_proof)
        self.assertEqual(registered, reject[:4] + [allow] + reject[4:])
        self.assertEqual([line for line in registered if not line.endswith(" reject")], [allow])
        registered_rejects = [line for line in registered if line.endswith(" reject")]
        self.assertEqual(registered_rejects, expected_reject_hba())
        self.assertEqual(reject_stage_violations(registered_rejects, allow), [])
        self.assertEqual(compose_hba(registered_rejects, allow), registered)
        existing = [{"name": "unrelated-managed-role", "ensure": "present"}]
        synthetic_base = {"spec": {"managed": {"roles": existing}, "postgresql": {"pg_hba": reject}}}
        composed = compose_role_stage(synthetic_base, role_stage)
        self.assertEqual(composed["spec"]["postgresql"]["pg_hba"], reject)
        self.assertEqual(composed["spec"]["managed"]["roles"][0], existing[0])
        self.assertEqual([role["name"] for role in composed["spec"]["managed"]["roles"]],
                         ["unrelated-managed-role", RUNTIME, MIGRATOR])
        self.assertNotEqual(reject_stage_violations(registered, allow), [])
        with self.assertRaises(AssertionError):
            compose_hba(registered, allow)
        with self.assertRaises(AssertionError):
            compose_hba(registered_rejects[:-1], allow)

    def test_portal_hba_guard_keeps_rules_in_reviewed_order(self):
        component = load_component_guard()
        reviewed = load("cluster-portal.patch.yaml")["spec"]["postgresql"]["pg_hba"]
        tenant_allow = 'hostssl tenant tenant_runtime, "tenant migration" 10.42.0.0/16 scram-sha-256'
        tenant_reject = "host all tenant_runtime,tenant_migration all reject"
        self.assertEqual(component.portal_hba_rules(
            [tenant_allow, *reviewed[:4], tenant_reject, *reviewed[4:],
             'hostssl "all" tenant_runtime 10.42.0.0/16 scram-sha-256'], reviewed), reviewed)
        for change, registered in (
            ("portal line removed", reviewed[:-1]),
            ("portal allow and reject swapped", reviewed[:4] + [reviewed[5], reviewed[4], reviewed[6]]),
        ):
            with self.subTest(change=change), self.assertRaisesRegex(AssertionError, "reviewed list or order"):
                component.portal_hba_rules(registered, reviewed)

    def test_portal_hba_guard_rejects_tenant_rules_reaching_portal(self):
        component = load_component_guard()
        reviewed = load("cluster-portal.patch.yaml")["spec"]["postgresql"]["pg_hba"]
        for database, user, reason in (
            ("tenant", f'tenant_runtime, "{RUNTIME}"', "names a portal role"),
            ("tenant", "all", "user field must list explicit role names"),
            ("tenant", "+tenant_group", "user field must list explicit role names"),
            ("tenant", "/^dev_env_v2_portal_", "user field must list explicit role names"),
            ("tenant", "@tenant-users", "user field must list explicit role names"),
            ('tenant, "dev_env_v2_portal"', "tenant_runtime", "names the portal database"),
            ("all", "tenant_runtime", "only the reviewed allow may admit connections"),
        ):
            line = f"hostssl {database} {user} 10.42.0.0/16 scram-sha-256"
            with self.subTest(line=line), self.assertRaisesRegex(AssertionError, f"pg_hba line 1 .*{reason}"):
                component.portal_hba_rules([line, *reviewed], reviewed)

    def test_live_mapping_semantics(self):
        expression = next(entry["attrs"]["expression"] for entry in load_blueprint()["entries"]
                          if entry.get("id") == "portal-live-profile")
        group = SimpleNamespace(pk="00000000-0000-4000-8000-000000000001", name="synthetic")
        other = SimpleNamespace(pk="00000000-0000-4000-8000-000000000002", name="synthetic")
        direct = []
        current = SimpleNamespace(is_active=True, groups=SimpleNamespace(all=lambda: direct))
        def fresh_user(**kwargs):
            self.assertEqual(kwargs, {"pk": 1})
            return current
        module = ModuleType("authentik.core.models")
        module.User = SimpleNamespace(objects=SimpleNamespace(get=fresh_user))
        previous = sys.modules.get(module.__name__)
        sys.modules[module.__name__] = module
        try:
            def evaluate(source):
                scope = {}
                exec("def mapping(user):\n" + textwrap.indent(source, "    "), scope)
                # Stale supplied active/groups must not mask the fresh ORM read.
                result = scope["mapping"](SimpleNamespace(pk=1, is_active=True, groups=[group]))
                self.assertEqual(set(result), {"portal_is_active", "portal_is_admin"})
                self.assertTrue(all(type(v) is bool for v in result.values()))
                return result
            direct[:] = [group]
            empty = re.sub(r'PINNED_ADMINS_SHA256 = "[a-f0-9]*"', 'PINNED_ADMINS_SHA256 = ""', expression)
            self.assertFalse(evaluate(empty)["portal_is_admin"], "empty pin must deny")
            self.assertIn('PINNED_ADMINS_SHA256 = "88619af8c7c3e52efd2c0368020478809cc7a673617406cfd1bf584c9b1d75ee"', expression)
            pin = hashlib.sha256(str(group.pk).encode()).hexdigest()
            ready = re.sub(r'PINNED_ADMINS_SHA256 = "[a-f0-9]*"', f'PINNED_ADMINS_SHA256 = "{pin}"', expression)
            self.assertTrue(evaluate(ready)["portal_is_admin"])
            group.name = "renamed synthetic group"
            self.assertTrue(evaluate(ready)["portal_is_admin"])
            direct[:] = [other]  # same mutable name, different immutable identity
            self.assertFalse(evaluate(ready)["portal_is_admin"])
            direct[:] = []  # inherited membership is deliberately absent here
            self.assertFalse(evaluate(ready)["portal_is_admin"])
            direct[:] = [group]
            # Claims report THIS account's active/direct status, never the
            # Actor parent. These booleans are not principal admission: BFF must
            # independently require exact issuer/sub, including for an Actor
            # directly added to Admins or an expired Actor still marked active.
            for kind in ("actor-mirror", "actor-copy", "actor-expired", "service_account", "internal_service_account"):
                current.type = kind
                direct[:] = []
                self.assertEqual(evaluate(ready), {"portal_is_active": True, "portal_is_admin": False})
                direct[:] = [group]
                self.assertEqual(evaluate(ready), {"portal_is_active": True, "portal_is_admin": True})
            current.is_active = False
            self.assertEqual(evaluate(ready), {"portal_is_active": False, "portal_is_admin": False})
        finally:
            if previous is None:
                del sys.modules[module.__name__]
            else:
                sys.modules[module.__name__] = previous

    def test_exact_mapping_set_and_one_shot_executor(self):
        blueprint = load_blueprint()
        providers = [entry for entry in blueprint["entries"]
                     if entry["model"] == "authentik_providers_oauth2.oauth2provider"]
        self.assertEqual(providers, [{
            "model": "authentik_providers_oauth2.oauth2provider", "id": "portal-provider", "state": "present",
            "identifiers": {"name": "dev-env-v2-portal-internal"},
            "attrs": providers[0]["attrs"] | {"property_mappings": [
                {"!Find": ["authentik_providers_oauth2.scopemapping", ["managed", "goauthentik.io/providers/oauth2/scope-openid"]]},
                {"!Find": ["authentik_providers_oauth2.scopemapping", ["managed", "goauthentik.io/providers/oauth2/scope-profile"]]},
                {"!KeyOf": "portal-live-profile"}]}}])
        self.assertEqual(len(providers[0]["attrs"]["property_mappings"]), 3)
        self.assertEqual(blueprint["entries"][0]["attrs"]["expression"], "return False")
        self.assertFalse((PACKET / "98-portal-live-profile.yaml").exists(), "98 must not compete with blueprint 97")
        self.assertFalse((PACKET / "setup-jobs.yaml").exists(), "no rerunnable migration Job")
        path = ROOT / "scripts/tests/portal178-m5c/peer_bootstrap.py"
        spec = importlib.util.spec_from_file_location("portal_peer", path)
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        for mode, filename, prefix in (("--apply-reviewed-sha256", "010-bootstrap.sql", ""),
                ("--migrate-reviewed-sha256", "020-tables.sql", "SET ROLE dev_env_v2_portal_migrator;\n")):
            calls = []
            def fake_invoke(args, **kwargs):
                calls.append((args, kwargs))
                payload = {"metadata": {"uid": "synthetic-cluster"}, "status": {"currentPrimary": "postgres16-1"}} if args[1] == "cluster.postgresql.cnpg.io" else {
                    "metadata": {"labels": {"cnpg.io/cluster": "postgres16"}, "ownerReferences": [{"kind": "Cluster", "name": "postgres16", "uid": "synthetic-cluster", "controller": True}]}}
                return SimpleNamespace(stdout=json.dumps(payload))
            digest = hashlib.sha256((PACKET / filename).read_bytes()).hexdigest()
            with mock.patch.object(helper, "invoke", fake_invoke), mock.patch.object(sys, "argv", [str(path), mode, digest]):
                helper.main()
            self.assertEqual(len(calls), 3, "one execution only")
            command, kwargs = calls[-1]
            self.assertEqual(command, ["exec", "-i", "-n", "database", "postgres16-1", "-c", "postgres", "--",
                "psql", "-X", "--no-password", "--set=ON_ERROR_STOP=1", "--host=/controller/run", "--username=postgres",
                "--dbname=dev_env_v2_portal", "--file=-"])
            self.assertEqual(kwargs["input"], prefix + (PACKET / filename).read_text())
            calls.clear()
            with mock.patch.object(helper, "invoke", fake_invoke), mock.patch.object(sys, "argv", [str(path), mode, "0"*64]):
                with self.assertRaisesRegex(RuntimeError, "differs from reviewed hash"):
                    helper.main()
            self.assertEqual(len(calls), 2, "hash mismatch must execute no SQL")
        verify = PACKET / "030-verify.sql"
        digest = hashlib.sha256(verify.read_bytes()).hexdigest()
        calls = []
        proof = json.dumps({"checks": {name: True for name in VERIFY_CHECKS}})
        def fake_verify(args, **kwargs):
            calls.append((args, kwargs))
            if args[0] == "exec":
                return SimpleNamespace(stdout=proof)
            payload = {"metadata": {"uid": "synthetic-cluster"}, "status": {"currentPrimary": "postgres16-1"}} if args[1] == "cluster.postgresql.cnpg.io" else {
                "metadata": {"labels": {"cnpg.io/cluster": "postgres16"}, "ownerReferences": [{"kind": "Cluster", "name": "postgres16", "uid": "synthetic-cluster", "controller": True}]}}
            return SimpleNamespace(stdout=json.dumps(payload))
        with mock.patch.object(helper, "invoke", fake_verify), mock.patch.object(sys, "argv", [str(path), "--verify-reviewed-sha256", digest]), redirect_stdout(io.StringIO()):
            helper.main()
        self.assertEqual(len(calls), 3)
        self.assertTrue(calls[-1][1]["input"].startswith(helper.VERIFY_PREFIX))
        self.assertIn("BEGIN READ ONLY;", calls[-1][1]["input"])
        pinned = (PACKET / "030-verify.sql").read_text()
        helper.assert_verify_readonly(pinned)
        for writable in ("BEGIN READ WRITE;", "SET TRANSACTION READ WRITE;",
                         "SET default_transaction_read_only = off;",
                         "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;",
                         "SET transaction_read_only = off;",
                         "SET LOCAL transaction_read_only TO off;",
                         "RESET ALL;", "RESET ROLE;", "DISCARD ALL;",
                         "\\c postgres", "\\i other.sql", "\\!\n",
                         "\\set ON_ERROR_STOP off"):
            with self.assertRaisesRegex(RuntimeError, "read-only transaction"):
                helper.assert_verify_readonly(writable)
        helper.assert_verify_readonly("\\set ON_ERROR_STOP on\nBEGIN READ ONLY;\nCOMMIT;\n")
        attacked = pinned + "\nSET LOCAL transaction_read_only TO off;\n"
        attacked_digest = hashlib.sha256(attacked.encode()).hexdigest()
        original_read = Path.read_bytes

        def read_attack(self):
            if self.name == "030-verify.sql":
                return attacked.encode()
            return original_read(self)

        calls.clear()
        with mock.patch.object(Path, "read_bytes", read_attack), mock.patch.object(helper, "invoke", fake_verify), mock.patch.object(sys, "argv", [str(path), "--verify-reviewed-sha256", attacked_digest]):
            with self.assertRaisesRegex(RuntimeError, "read-only transaction"):
                helper.main()
        self.assertEqual(len(calls), 2, "read-only denylist must refuse before psql")
        errors = io.StringIO()
        with redirect_stderr(errors), self.assertRaises(SystemExit):
            helper.stop(json.JSONDecodeError("bad", "secret-doc", 0))
        self.assertEqual(errors.getvalue().strip(),
                         "STOP: peer bootstrap JSONDecodeError; no retry or alternate identity")
        self.assertNotIn("secret-doc", errors.getvalue())
        self.assertTrue(issubclass(json.JSONDecodeError, ValueError))
        self.assertIn(KeyError, helper.STOP_ERRORS)
        calls.clear()
        with mock.patch.object(helper, "invoke", fake_verify), mock.patch.object(sys, "argv", [str(path), "--verify-reviewed-sha256", "0"*64]):
            with self.assertRaisesRegex(RuntimeError, "differs from reviewed hash"):
                helper.main()
        self.assertEqual(len(calls), 2, "verify hash mismatch must execute no SQL")
        with mock.patch.object(sys, "argv", [str(path)]):
            with self.assertRaises(SystemExit):
                helper.main()

    def test_staged_registration_surface(self):
        # Share the exact DB-precursor predicate rather than adding a name-only
        # exception or a second definition of its permitted fields/recipient.
        component = load_component_guard()
        cluster = yaml.safe_load(CLUSTER.read_text())
        reject = load("hba-stage-reject.yaml")["pg_hba"]
        allow = load("hba-stage-allow.yaml")["rule"]
        registered_hba = component.portal_hba_rules(
            cluster["spec"]["postgresql"]["pg_hba"], reject[:4] + [allow] + reject[4:])
        self.assertEqual(component.portal_managed_roles(cluster["spec"]["managed"]),
                         load("roles-stage-preproof.patch.yaml")["spec"]["managed"])
        resources = yaml.safe_load((CLUSTER.parent / "kustomization.yaml").read_text())["resources"]
        self.assertEqual(resources.count("./portal-database.yaml"), 1)
        self.assertEqual(load("database.yaml")["metadata"]["annotations"],
                         {"kustomize.toolkit.fluxcd.io/prune": "disabled"})
        self.assertEqual(load("database.yaml")["spec"]["databaseReclaimPolicy"], "retain")
        component.assert_portal_database_registration(component.registered_database_documents(), load("database.yaml"))
        registered_rejects = [line for line in registered_hba if line.endswith(" reject")]
        self.assertEqual(hba_stage_violations(registered_rejects, allow), [])
        self.assertTrue(hba_stage_violations(registered_rejects + [allow], allow))
        self.assertTrue(hba_stage_violations(registered_rejects, allow.replace(RUNTIME, MIGRATOR)))
        # Only the portal's ServiceAccount stays registered. The admission witness,
        # its recovery fence and their Roles and RoleBindings are gone (dev-env#560).
        registered = [doc for doc in yaml.safe_load_all(PORTAL_SA.read_text()) if doc]
        self.assertEqual(registered, [{
            "apiVersion": "v1", "kind": "ServiceAccount",
            "metadata": {"name": "dev-env-v2-portal", "namespace": "dev-agents"},
            "automountServiceAccountToken": False}])
        rbac_resources = yaml.safe_load((PORTAL_SA.parent / "kustomization.yaml").read_text())["resources"]
        self.assertEqual(rbac_resources.count("./portal-serviceaccount.yaml"), 1)
        self.assertNotIn("./portal-witness.yaml", rbac_resources)
        self.assertFalse((PORTAL_SA.parent / "portal-witness.yaml").exists())
        for path in (ROOT / "kubernetes").rglob("*.yaml"):
            text = path.read_text(errors="replace")
            if path.resolve() == CLUSTER.resolve():
                self.assertEqual(text.count("hostssl dev_env_v2_portal"), 1)
            else:
                self.assertNotIn("hostssl dev_env_v2_portal", text, str(path))
            self.assertNotIn("98-portal-live-profile", text, str(path))
            self.assertNotIn("cluster-portal.patch.yaml", text, str(path))
            self.assertNotIn("hba-stage-allow.yaml", text, str(path))
            # No admission seed, witness Role or RoleBinding names it anywhere.
            self.assertNotIn("dev-env-v2-portal-admission", text, str(path))
            if "kind: ExternalSecret" not in text:
                continue
            for doc in yaml.safe_load_all(text):
                if doc and doc.get("kind") == "ExternalSecret" and "dev-env-v2-portal" in doc.get("metadata", {}).get("name", ""):
                    if doc["metadata"]["name"] == "dev-env-v2-portal-runtime-db":
                        self.assertEqual(component.approved_portal_db_violations(path, doc), [], str(path))
                    elif doc["metadata"]["name"] == "dev-env-v2-portal-runtime":
                        # Story178 S4+S6: the reviewed four-property projection, one path only.
                        self.assertEqual(component.approved_portal_runtime_violations(path, doc), [], str(path))
                        self.assertEqual(doc["spec"], load("runtime-externalsecret.yaml")["spec"], str(path))
                    elif doc["metadata"]["name"] == "dev-env-v2-portal-openproject":
                        self.assertEqual(component.approved_portal_openproject_violations(path, doc), [], str(path))
                    else:
                        self.assertEqual(approved_portal_oidc_violations(path, doc), [], str(path))
                        self.assertEqual(path.resolve(), PORTAL_OIDC.resolve(), str(path))
        db = yaml.safe_load(component.PORTAL_DB.read_text())
        self.assertEqual(component.approved_portal_db_violations(component.PORTAL_DB, db), [])
        self.assertTrue(component.approved_portal_db_violations(component.PORTAL_DB.with_name("other.yaml"), db))
        for mutate in (
            lambda doc: doc["spec"]["data"][0]["remoteRef"].update(property="SESSION_AEAD_KEY"),
            lambda doc: doc["spec"].update(dataFrom=[{"extract": {"key": "dev-env"}}]),
            lambda doc: doc["metadata"].update(namespace="dev-agents"),
        ):
            invalid = deepcopy(db)
            mutate(invalid)
            self.assertTrue(component.approved_portal_db_violations(component.PORTAL_DB, invalid))
        # One portal client: blueprint 97 is registered once, and no other file that
        # Authentik could load defines or changes that client, whatever its name.
        registered = generated_files(AUTHENTIK_KUSTOMIZATION)
        self.assertEqual(registered.count(BLUEPRINT.resolve()), 1)
        self.assertEqual(portal_client_findings(BLUEPRINT.read_text()), PORTAL_BLUEPRINT_FINDINGS)
        manifests = [path.resolve() for glob in ("*.y*ml", "*.json") for path in (ROOT / "kubernetes").rglob(glob)]
        for path in sorted({*registered, *manifests} - {BLUEPRINT.resolve()}):
            self.assertEqual(portal_client_findings(path.read_text(errors="replace")), [],
                             str(path) + ": only blueprint 97 may define the portal client; any other must show its own name")
        oidc = yaml.safe_load(PORTAL_OIDC.read_text())
        self.assertEqual(approved_portal_oidc_violations(PORTAL_OIDC, oidc), [])
        for mutate in (
            lambda doc: doc["spec"]["data"].append({"secretKey": "EXTRA", "remoteRef": {"key": "dev-env", "property": "EXTRA"}}),
            lambda doc: doc["spec"]["data"][0]["remoteRef"].update(key="wrong-item"),
            lambda doc: doc["spec"].update(dataFrom=[{"extract": {"key": "dev-env"}}]),
        ):
            invalid = deepcopy(oidc)
            mutate(invalid)
            self.assertTrue(approved_portal_oidc_violations(PORTAL_OIDC, invalid))
        self.assertTrue(approved_portal_oidc_violations(
            ROOT / "kubernetes/main/apps/dev-env-system/secrets/app/another-portal-oidc.yaml", oidc))

    def test_portal_client_guard_reads_content_not_file_names(self):
        provider = "authentik_providers_oauth2.oauth2provider"

        def blueprint(model, identifiers, attrs="{}", context="{}"):
            return (f"version: 1\ncontext: {context}\nentries:\n"
                    f"  - model: {model}\n    identifiers: {identifiers}\n    attrs: {attrs}\n")

        def callback(url, mode="strict"):
            return "{client_id: other, redirect_uris: [{matching_mode: %s, url: %s}]}" % (mode, url)

        # The withdrawn 98-portal-live-profile blueprint: a mapping and a partial provider update.
        old_98 = blueprint("authentik_providers_oauth2.scopemapping", "{name: dev-env-v2-portal-live-profile}") + (
            f"  - model: {provider}\n    identifiers: {{client_id: dev-env-v2-portal-internal}}\n"
            "    attrs: {property_mappings: [!KeyOf portal-live-profile]}\n")
        self.assertEqual(portal_client_findings(old_98), [
            "authentik_providers_oauth2.scopemapping: portal name", provider + ": portal name"])
        renamed = PORTAL_NAME.sub("other", BLUEPRINT.read_text()).replace("Dev Env V2 Portal", "Other")
        self.assertEqual(portal_client_findings(renamed), [provider + ": portal callback"])
        embedded = json.dumps({"kind": "ConfigMap", "data": {"any.yaml": BLUEPRINT.read_text()}})
        self.assertEqual(portal_client_findings(embedded), PORTAL_BLUEPRINT_FINDINGS)
        for reason, text in (
            ("portal name", blueprint(provider, "{name: other}", "{client_id: dev-env-v2-portal-second}")),
            ("portal name", blueprint("authentik_core.application", "{slug: other}", "{name: Dev Env V2 Portal (external)}")),
            ("portal name", blueprint("authentik_policies.policybinding",
                "{target: !Find [authentik_core.application, [slug, dev-env-v2-portal]], order: 30}")),
            ("portal name", blueprint(provider, "{name: other}", "{client_id: !Context id}", "{id: dev-env-v2-portal-internal}")),
            ("portal callback", blueprint(provider, "{name: other}", callback("https://dev-env-v2.haynesops.com/other"))),
            ("portal callback", blueprint(provider, "{name: other}", callback("'https://.*[.]haynesops[.]com/.*'", "regex"))),
            ("portal callback", blueprint("authentik_providers_proxy.proxyprovider", "{name: other}",
                "{external_host: https://dev-env-v2.haynesops.com}")),
            ("unreadable identity", blueprint(provider, "{name: other}", "{client_id: !File /run/secrets/id}")),
            ("unreadable identity", blueprint(provider, "{pk: 7}", "{property_mappings: []}")),
            ("portal name or host", blueprint(provider, "{name: dev-env-v2-portal-second}", "{client_secret: {{ .X }}}")),
        ):
            self.assertIn(reason, [finding.split(": ")[1] for finding in portal_client_findings(text)], text)
        # A blueprint that only talks about the portal, or reads its own secret, is not a portal client.
        self.assertEqual(portal_client_findings("# Copied from dev-env-v2-portal, dev-env-v2.haynesops.com\n" + blueprint(
            provider, "{name: other}", "{client_id: other, client_secret: !Context secret, description: like dev-env-v2-portal, "
            "redirect_uris: [{matching_mode: strict, url: https://other.haynesops.com/auth/callback}]}",
            "{secret: !File /run/secrets/other/client-secret}")), [])

    def test_bff_only_network_proposal(self):
        folder = ROOT / "kubernetes/main/apps/dev-env-system/network/app"
        policies = [yaml.safe_load((folder / (name + ".yaml")).read_text())
                    for name in ("session-platform", "session-web")]
        pods = [{"metadata": {"namespace": "dev-agents", "labels": labels}} for labels in [
            {}, {"app.kubernetes.io/name": "synthetic-session"},
            {"app.kubernetes.io/name": "synthetic-session", "dev-env.haynesops.com/egress": "ops"},
            {"dev-env.haynesops.com/project-canary": "synthetic"},
            {"app.kubernetes.io/name": "dev-env-owned-native-lifecycle"}]]
        self.assertEqual(network_exclusion_proof(policies, pods), 10)
        proposal = load("bff-network-exclusions.json")
        self.assertEqual(proposal["requiredPodDNS"], {"dnsPolicy": "ClusterFirst",
            "dnsConfig": {"options": [{"name": "ndots", "value": "1"}]}})
        policy = load("bff-networkpolicy.yaml")["spec"]
        self.assertEqual(policy["endpointSelector"], {"matchLabels": {"app.kubernetes.io/name": "dev-env-v2-portal"}})
        self.assertEqual(policy["enableDefaultDeny"], {"ingress": True, "egress": True})
        self.assertEqual(policy["ingress"][0]["fromEndpoints"], [{"matchLabels": {
            "io.kubernetes.pod.namespace": "network", "app.kubernetes.io/name": "traefik",
            "app.kubernetes.io/instance": "traefik-internal-network"}}])
        self.assertEqual(policy["egress"][-1]["toFQDNs"], [{"matchName": "authentik.haynesnetwork.com"}])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cluster-crd", type=Path)
    parser.add_argument("--database-crd", type=Path)
    parser.add_argument("--network-snapshot", type=Path)
    args, test_args = parser.parse_known_args()
    if args.cluster_crd or args.database_crd:
        if not (args.cluster_crd and args.database_crd):
            parser.error("both CRDs required")
        check_crds(args.cluster_crd, args.database_crd)
    if args.network_snapshot:
        policies = json.loads((args.network_snapshot / "ccnps.json").read_text())["items"]
        pods = json.loads((args.network_snapshot / "dev-agents-pods.json").read_text())["items"]
        print("PASS: live snapshot proposed selector comparisons", network_exclusion_proof(policies, pods),
              "(no policy applied; not effective-network proof)")
    unittest.main(argv=[sys.argv[0], *test_args])
