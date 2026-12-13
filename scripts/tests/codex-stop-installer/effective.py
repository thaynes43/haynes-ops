"""Decide the installer gate from two rendered cluster snapshots."""

import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import PurePosixPath

OPERATOR_IMAGE = "ghcr.io/thaynes43/dev-env-operator"
AGENT_IMAGE = "ghcr.io/thaynes43/dev-env"
STOP = "codex-remote-stop-hosts"
RC_IMAGE = "codex-rc-agent-image"
RC_SESSION = "codex-rc-agent-session"
PIN = re.compile(rf"{re.escape(AGENT_IMAGE)}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{{0,127}})?@(sha256:[0-9a-f]{{64}})")
HOST = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
UID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CONTAINER_LISTS = {"containers", "initContainers", "ephemeralContainers"}
OPERATOR = "/usr/local/bin/dev-env-operator"
EXPANSION = re.compile(r"\$\{[^}]*\}|\$\([^)]*\)")


def image_repository(image):
    if not isinstance(image, str):
        return ""
    name = image.partition("@")[0]
    prefix, _, last = name.rpartition("/")
    path = last.partition(":")[0]
    if not prefix:
        return f"docker.io/library/{path}"
    host, slash, rest = prefix.partition("/")
    if not ("." in host or ":" in host or host.lower() == "localhost"):
        return f"docker.io/{prefix}/{path}"
    host = host.lower().removesuffix(":443")
    return f"{host}/{rest + slash if rest else ''}{path}"


def digest_key(image):
    match = PIN.fullmatch(image)
    return match[1] if match else image


def operator_argv(container):
    command = argv_values(container, "command")
    executable = command[0] if command else OPERATOR
    if executable not in {OPERATOR, PurePosixPath(OPERATOR).name}:
        return None
    args = argv_values(container, "args")
    argv = command[1:] + args
    # The image defaults to the operator entrypoint. Its main() selects broker
    # by the first argument and version by a single argument.
    if argv[:1] == ("broker",) or argv in {("version",), ("--version",)}:
        return None
    return command, args, argv


def argv_values(container, key):
    values = container.get(key)
    if values is None:
        return ()
    if not isinstance(values, list) or any(not isinstance(value, str) for value in values):
        raise ValueError(f"invalid operator container {key}")
    return tuple(values)


def pod_namespace(container, namespace):
    entries = [entry for entry in (container.get("env") or []) if entry.get("name") == "POD_NAMESPACE"]
    if not entries:
        return None if container.get("envFrom") else "dev-env-system"
    if len(entries) == 1:
        entry = entries[0]
        if "valueFrom" not in entry:
            value = entry.get("value", "")
            return value or "dev-env-system"
        if entry["valueFrom"].get("fieldRef", {}).get("fieldPath") == "metadata.namespace":
            return namespace
    return None


def arguments(argv):
    """Yield Go flag spellings, their values, and the original argument spans."""
    index = 0
    while index < len(argv):
        start = index
        token = argv[index]
        name, equal, value = token.removeprefix("-").removeprefix("-").partition("=")
        if not token.startswith("-") or not name or name.startswith("-"):
            index += 1
            yield None, "", argv[start:index]
            continue
        index += 1
        if not equal and index < len(argv) and not argv[index].startswith("-"):
            value = argv[index]
            index += 1
        yield name, value, argv[start:index]


@dataclass
class Operator:
    workload: tuple
    image: str
    command: tuple
    args: tuple
    namespace_env: str | None
    location: tuple
    flags: dict = field(default_factory=dict)
    names: frozenset = frozenset()
    non_stop: tuple = ()
    problem: str = ""
    stop_problem: str = ""

    @classmethod
    def read(cls, workload, location, container, invocation):
        command, args, argv = invocation
        op = cls(workload, container["image"], command, args, pod_namespace(container, workload[1]), location)
        if any(EXPANSION.search(token) for token in argv):
            op.problem = "operator args contain unresolved environment expansion"
        flags, other, stop, names = {}, [], [], []
        for name, value, tokens in arguments(argv):
            if name is None:
                op.problem = op.problem or "cannot resolve positional operator arguments"
                other.extend(tokens)
                continue
            if name == STOP:
                stop.append(tokens)
                if value:
                    names.extend(value.split(","))
            else:
                other.extend(tokens)
            if name in flags and name in {"templates-name", "templates-namespace", RC_IMAGE, RC_SESSION}:
                op.problem = op.problem or f"operator repeats --{name}"
            flags[name] = value
        op.flags, op.non_stop = flags, tuple(other)
        op.names = frozenset(names)
        if len(stop) > 1:
            op.stop_problem = "operator repeats the Codex remote stop host flag"
        elif len(names) > 16 or len(names) != len(op.names) or any(not HOST.fullmatch(name) for name in names):
            op.stop_problem = "invalid Codex remote stop host list"
        elif stop and len(stop[0]) == 1 and "=" not in stop[0][0]:
            op.stop_problem = "Codex remote stop host flag requires a value"
        return op

    @property
    def selection(self):
        return (self.flags.get("templates-namespace", self.namespace_env),
                self.flags.get("templates-name", "dev-env-templates"))

    @property
    def raw_identity(self):
        return self.workload, self.location, self.image, self.command, self.args, self.namespace_env

    @property
    def without_stop(self):
        return self.workload, self.location, self.image, self.command[:1], self.non_stop, self.namespace_env


@dataclass
class Snapshot:
    operators: list = field(default_factory=list)
    config_maps: dict = field(default_factory=dict)
    owners: dict = field(default_factory=dict)
    issues: list = field(default_factory=list)
    declared_names: set = field(default_factory=set)

    def add(self, doc, owner, default_namespace="default"):
        metadata = doc.get("metadata", {})
        namespace = metadata.get("namespace", default_namespace)
        key = (doc.get("kind"), namespace, metadata.get("name"), owner)
        if key[0] == "ConfigMap" and doc.get("apiVersion") == "v1":
            templates = (doc.get("data") or {}).get("templates.yaml")
            self.config_maps.setdefault(key[1:3], []).append((owner, templates if isinstance(templates, str) else None))
        for location, container, invocation in operator_containers(doc):
            self.operators.append(Operator.read(key, location, container, invocation))

    @property
    def names(self):
        return self.declared_names.union(name for op in self.operators for name in op.names)

    def templates(self, operator):
        return [data for _, data in self.config_maps.get(operator.selection, [])]

    def ownership_chain(self):
        pending = {op.workload[3] for op in self.operators}
        pending.update(owner for op in self.operators for owner, _ in self.config_maps.get(op.selection, []))
        seen = set()
        while pending:
            owner = pending.pop()
            if owner is not None and owner not in seen:
                seen.add(owner)
                parent, _ = self.owners.get(owner, (None, False))
                pending.add(parent)
        return seen

    def suspended(self, owner):
        return self.owners.get(owner, (None, False))[1]

    def signature(self, read_yaml):
        return Counter(
            (op.raw_identity, op.selection, len(self.templates(op)), *map(digest_key, template_pins(self, op, read_yaml, required=False)))
            for op in self.operators
        )

    def without_stop(self):
        # Use the original ConfigMap records to prove a pure rollback even if
        # the base could not parse a selected template. Count duplicate owners.
        return Counter(
            (op.without_stop, op.selection, tuple(sorted(self.templates(op), key=str)))
            for op in self.operators
        )


def operator_containers(node, path=()):
    # Scan nested pod templates as well as Pods. Custom workload kinds may also
    # carry a PodSpec, and a manifest List may include workloads of its own.
    if isinstance(node, dict):
        for key, value in node.items():
            if key in CONTAINER_LISTS and isinstance(value, list):
                for index, item in enumerate(value):
                    if isinstance(item, dict) and image_repository(item.get("image")).endswith("/dev-env-operator"):
                        invocation = operator_argv(item)
                        if invocation is not None:
                            yield path + (key, index), item, invocation
            elif isinstance(value, (dict, list)):
                yield from operator_containers(value, path + (key,))
    elif isinstance(node, list):
        for index, item in enumerate(node):
            yield from operator_containers(item, path + (index,))


def template_pins(snapshot, op, read_yaml, required):
    records = snapshot.templates(op)
    if len(records) != 1 or not isinstance(records[0], str):
        if required:
            raise ValueError("expected exactly one rendered templates ConfigMap with a templates.yaml key")
        return ()
    data = read_yaml(records[0])
    if not isinstance(data, dict) or not isinstance(data.get("image"), str):
        if required:
            raise ValueError("rendered templates must specify an agent image")
        return ()
    if "rollout" not in data:
        return (data["image"],)
    rollout = data["rollout"]
    if not isinstance(rollout, dict) or not isinstance(rollout.get("newSessionsOnlyImage"), str):
        if required:
            raise ValueError("rendered rollout must specify newSessionsOnlyImage")
        return (data["image"],)
    return data["image"], rollout["newSessionsOnlyImage"]


def rc_override(snapshot, op):
    image = op.flags.get(RC_IMAGE)
    if not image:
        return "", ""
    scope = op.flags.get(RC_SESSION, "")
    target, _, uid = scope.partition("/")
    if HOST.fullmatch(target) and UID.fullmatch(uid) and target not in snapshot.names:
        return "", ""
    return image, scope


def candidate_inputs(snapshot, read_yaml, digests_only=False):
    inputs = []
    for op in snapshot.operators:
        override, scope = rc_override(snapshot, op)
        pins = tuple(map(digest_key, template_pins(snapshot, op, read_yaml, required=False)))
        inputs.append((pins, digest_key(override) if digests_only else override, scope))
    return Counter(inputs)


def candidate_pins(snapshot, op, read_yaml):
    pins = template_pins(snapshot, op, read_yaml, required=True)
    override, _ = rc_override(snapshot, op)
    return (*pins, override) if override else pins


def validate(snapshot, read_yaml, names_exist):
    for op in snapshot.operators:
        if op.stop_problem:
            raise ValueError(op.stop_problem)
    if not names_exist:
        return
    operator_workloads = {op.workload for op in snapshot.operators}
    if len(operator_workloads) > 1:
        raise ValueError("more than one rendered operator workload while a stop host is named")
    for op in snapshot.operators:
        for pin in candidate_pins(snapshot, op, read_yaml):
            if not PIN.fullmatch(pin):
                raise ValueError("candidate agent image must use the agent repository and a sha256 digest")


def candidates(snapshot, read_yaml):
    return sorted({f"{AGENT_IMAGE}@{digest_key(pin)}"
                   for op in snapshot.operators for pin in candidate_pins(snapshot, op, read_yaml)})


def decide(base, merged, plan, read_yaml):
    names_exist = bool(base.names or merged.names)
    issues = [*base.issues, *merged.issues]
    for op in (*base.operators, *merged.operators):
        if op.problem:
            issues.append(op.problem)
        if names_exist and image_repository(op.image) != OPERATOR_IMAGE:
            issues.append(f"operator-mode container must use {OPERATOR_IMAGE} while a stop host is named")
        if not names_exist and op.stop_problem:
            issues.append(op.stop_problem)
    if issues:
        if names_exist:
            raise ValueError(issues[0])
        return f"warning: {issues[0]}. No stop hosts found in base or merge", []

    if names_exist:
        for owner in sorted(base.ownership_chain() | merged.ownership_chain()):
            if base.suspended(owner) != merged.suspended(owner):
                kind, namespace, name = owner
                raise ValueError(f"{kind} {namespace}/{name} changes spec.suspend in an operator or templates ownership chain")

    names_changed = base.names != merged.names
    if names_changed and plan["installer_code_changed"]:
        raise ValueError("change installer code or workflow separately from stop hosts or candidate digests")
    if names_changed and plan["minimum_changed"]:
        raise ValueError("change the installer minimum separately from stop hosts or candidate images")

    # A rollback can discard a stray stop flag while preserving every other
    # argument, workload and selected ConfigMap. Validate the result first.
    removes_names = merged.names <= base.names and (names_changed or any(op.stop_problem for op in base.operators))
    if removes_names and base.without_stop() == merged.without_stop():
        validate(merged, read_yaml, bool(merged.names))
        return "only removes stop hosts", []

    validate(merged, read_yaml, names_exist)
    validate(base, read_yaml, names_exist)
    if not names_exist:
        try:
            for snapshot in (base, merged):
                for op in snapshot.operators:
                    template_pins(snapshot, op, read_yaml, required=True)
        except ValueError as err:
            return f"warning: {err}. No stop hosts found in base or merge", []

    old_inputs = candidate_inputs(base, read_yaml)
    new_inputs = candidate_inputs(merged, read_yaml)
    if (names_exist and plan["installer_code_changed"]
            and candidate_inputs(base, read_yaml, digests_only=True) != candidate_inputs(merged, read_yaml, digests_only=True)):
        raise ValueError("change installer code or workflow separately from stop hosts or candidate digests")
    if old_inputs != new_inputs and plan["minimum_changed"]:
        raise ValueError("change the installer minimum separately from stop hosts or candidate images")

    if base.signature(read_yaml) == merged.signature(read_yaml):
        return "unchanged effective state", []
    if merged.names and (merged.names - base.names or old_inputs != new_inputs):
        return "qualify candidate digests", candidates(merged, read_yaml)
    return "not applicable (no new stop hosts or candidate image change)", []
