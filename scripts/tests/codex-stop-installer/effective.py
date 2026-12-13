"""Decide the installer gate from two rendered cluster snapshots."""

import re
from collections import Counter
from dataclasses import dataclass, field

OPERATOR_IMAGE = "ghcr.io/thaynes43/dev-env-operator"
AGENT_IMAGE = "ghcr.io/thaynes43/dev-env"
STOP = "codex-remote-stop-hosts"
RC_IMAGE = "codex-rc-agent-image"
RC_SESSION = "codex-rc-agent-session"
IMAGE_FLAGS = {
    RC_IMAGE, "remote-pilot-agent-image", "pilot-agent-image", "coordinator-instruction-agent-image",
    "task-pilot-agent-image", "task-budget-worker-image",
}
PIN = re.compile(rf"{re.escape(AGENT_IMAGE)}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{{0,127}})?@(sha256:[0-9a-f]{{64}})")
HOST = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
UID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CONTAINER_LISTS = {"containers", "initContainers", "ephemeralContainers"}
OPERATOR = "/usr/local/bin/dev-env-operator"
KEEPER = "/usr/local/bin/dev-env-keeper"


def repository(image, name):
    return isinstance(image, str) and (image == name or image.startswith((name + ":", name + "@")))


def digest_key(image):
    match = PIN.fullmatch(image)
    return match[1] if match else image


def image_flags(flags):
    return {key: value for key, value in flags.items() if key in IMAGE_FLAGS or repository(value, AGENT_IMAGE)}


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
    runs_operator: bool = True

    @classmethod
    def read(cls, workload, location, container):
        command = argv_values(container, "command")
        args = argv_values(container, "args")
        op = cls(workload, container["image"], command, args, pod_namespace(container, workload[1]), location)
        executable = command[0] if command else OPERATOR
        argv = command[1:] + args
        if any("$(" in token or "${" in token for token in command + args):
            op.problem = "operator command or args contain environment expansion"
        if executable == KEEPER or (executable == OPERATOR and argv[:1] == ("broker",)):
            op.runs_operator = False
            return op
        if executable != OPERATOR:
            op.problem = op.problem or "cannot resolve the rendered operator executable"
            return op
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
            if name in flags and (name in {"templates-name", "templates-namespace", RC_SESSION} or
                                  name in image_flags({name: value}) or name in image_flags({name: flags[name]})):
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
        if not self.runs_operator:
            return self.raw_identity
        return self.workload, self.location, self.image, self.command[:1], self.non_stop, self.namespace_env


@dataclass
class Snapshot:
    operators: list = field(default_factory=list)
    config_maps: dict = field(default_factory=dict)

    def add(self, doc, owner, default_namespace="default"):
        metadata = doc.get("metadata", {})
        namespace = metadata.get("namespace", default_namespace)
        key = (doc.get("kind"), namespace, metadata.get("name"), owner)
        if key[0] == "ConfigMap" and doc.get("apiVersion") == "v1":
            templates = (doc.get("data") or {}).get("templates.yaml")
            self.config_maps.setdefault(key[1:3], []).append(templates if isinstance(templates, str) else None)
        for location, container in operator_containers(doc):
            self.operators.append(Operator.read(key, location, container))

    @property
    def names(self):
        return frozenset(name for op in self.operators for name in op.names)

    def templates(self, operator):
        return self.config_maps.get(operator.selection, [])

    def signature(self, read_yaml):
        return Counter(
            (op.raw_identity, op.selection, len(self.templates(op)), *map(digest_key, template_pins(self, op, read_yaml, required=False)))
            for op in self.operators if op.runs_operator
        ) + Counter(op.raw_identity for op in self.operators if not op.runs_operator)

    def without_stop(self):
        # Use the original ConfigMap records to prove a pure rollback even if
        # the base could not parse a selected template. Count duplicate owners.
        return Counter(
            (op.without_stop, op.selection, tuple(sorted(self.templates(op), key=str)) if op.runs_operator else ())
            for op in self.operators
        )


def operator_containers(node, path=()):
    # Scan nested pod templates as well as Pods. Custom workload kinds may also
    # carry a PodSpec, and a manifest List may include workloads of its own.
    if isinstance(node, dict):
        for key, value in node.items():
            if key in CONTAINER_LISTS and isinstance(value, list):
                for index, item in enumerate(value):
                    if isinstance(item, dict) and repository(item.get("image"), OPERATOR_IMAGE):
                        yield path + (key, index), item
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


def candidate_inputs(snapshot, read_yaml, digests_only=False):
    inputs = []
    for op in snapshot.operators:
        if not op.runs_operator:
            continue
        flags = image_flags(op.flags)
        pins = template_pins(snapshot, op, read_yaml, required=False)
        if digests_only:
            flags = {name: digest_key(value) for name, value in flags.items()}
        rc_scope = op.flags.get(RC_SESSION, "") if flags.get(RC_IMAGE) else ""
        inputs.append((tuple(map(digest_key, pins)), tuple(sorted(flags.items())), rc_scope))
    return Counter(inputs)


def validate(snapshot, read_yaml, names_exist):
    for op in snapshot.operators:
        if op.problem or op.stop_problem:
            raise ValueError(op.problem or op.stop_problem)
    if not names_exist:
        return
    operator_workloads = {op.workload for op in snapshot.operators if op.runs_operator}
    if len(operator_workloads) > 1:
        raise ValueError("more than one rendered operator workload while a stop host is named")
    for op in snapshot.operators:
        if op.runs_operator:
            pins = template_pins(snapshot, op, read_yaml, required=True)
            for pin in (*pins, *filter(None, image_flags(op.flags).values())):
                if not PIN.fullmatch(pin):
                    raise ValueError("candidate agent image must use the agent repository and a sha256 digest")


def candidates(snapshot, read_yaml):
    pins = set()
    for op in snapshot.operators:
        if not op.runs_operator:
            continue
        pins.update(template_pins(snapshot, op, read_yaml, required=True))
        for name, image in image_flags(op.flags).items():
            if not image:
                continue
            if name == RC_IMAGE:
                target, _, uid = op.flags.get(RC_SESSION, "").partition("/")
                if HOST.fullmatch(target) and UID.fullmatch(uid) and target not in snapshot.names:
                    continue
            pins.add(image)
    return sorted({f"{AGENT_IMAGE}@{digest_key(pin)}" for pin in pins})


def decide(base, merged, plan, read_yaml):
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

    names_exist = bool(base.names or merged.names)
    validate(merged, read_yaml, names_exist)
    validate(base, read_yaml, names_exist)
    old_inputs = candidate_inputs(base, read_yaml)
    new_inputs = candidate_inputs(merged, read_yaml)
    if plan["installer_code_changed"] and candidate_inputs(base, read_yaml, digests_only=True) != candidate_inputs(merged, read_yaml, digests_only=True):
        raise ValueError("change installer code or workflow separately from stop hosts or candidate digests")
    if old_inputs != new_inputs and plan["minimum_changed"]:
        raise ValueError("change the installer minimum separately from stop hosts or candidate images")

    if base.signature(read_yaml) == merged.signature(read_yaml):
        return "unchanged effective state", []
    if merged.names and (merged.names - base.names or old_inputs != new_inputs):
        return "qualify candidate digests", candidates(merged, read_yaml)
    return "not applicable (no new stop hosts or candidate image change)", []
