package update

// UPDATE admissions whose old object differs from the new one, evaluated by the pinned
// Kyverno CEL compiler (OP1231). The Kyverno CLI can only simulate an UPDATE whose old
// object equals the new one, so these cases pin the parts of the ports that reproduce the
// legacy engine's allowExistingViolations behavior:
//   - pod-security-baseline judges the old object with the exceptions that matched the
//     OLD object (the `-old-object` twins), as the legacy PSS handler did;
//   - restrict-rbac-escalation judges the old object without exceptions, as the legacy
//     deny handler did;
//   - restrict-image-registries judges the old object by its own images (OP1244 closed
//     the legacy quirk that judged old containers by the new images).
// Each expectation says why (the legacy engine code that decided it, or the OP1244
// rule that replaced it). Finite synthetic
// admissions only: no cluster, no network.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	policies "github.com/kyverno/api/api/policies.kyverno.io/v1beta1"
	"github.com/kyverno/kyverno/pkg/cel/libs"
	celmatching "github.com/kyverno/kyverno/pkg/cel/matching"
	"github.com/kyverno/kyverno/pkg/cel/policies/vpol/compiler"
	admissionv1 "k8s.io/api/admission/v1"
	authentication "k8s.io/api/authentication/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/apiserver/pkg/admission"
	"k8s.io/apiserver/pkg/authentication/user"
	"sigs.k8s.io/yaml"
)

type obj = map[string]any

const app = "../../../../kubernetes/main/apps/kyverno/policies/app"

func loadPolicy(t *testing.T, file string) (*compiler.Policy, *policies.ValidatingPolicy) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(app, file))
	if err != nil {
		t.Fatal(err)
	}
	var p policies.ValidatingPolicy
	if err := yaml.Unmarshal(b, &p); err != nil {
		t.Fatal(err)
	}
	var exceptions []*policies.PolicyException
	files, _ := filepath.Glob(filepath.Join(app, "exceptions", "*.yaml"))
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		dec := utilyaml.NewYAMLOrJSONDecoder(bytes.NewReader(data), 4096)
		for {
			var e policies.PolicyException
			if err := dec.Decode(&e); err != nil {
				break
			}
			for _, ref := range e.Spec.PolicyRefs {
				if ref.Name == p.Name {
					exceptions = append(exceptions, e.DeepCopy())
				}
			}
		}
	}
	libs.LibraryContext = libs.NewFakeContextProvider()
	compiled, errs := compiler.NewCompiler().Compile(&p, exceptions)
	if len(errs) != 0 {
		t.Fatalf("compile %s: %v", file, errs)
	}
	return compiled, &p
}

type admissionCase struct {
	name     string
	gvr      schema.GroupVersionResource
	kind     string
	old, new obj
	actor    string
	allow    bool
	why      string
	msg      string // when set, the denial message must contain it
}

func run(t *testing.T, policy *compiler.Policy, c admissionCase) {
	t.Helper()
	meta := c.new["metadata"].(obj)
	namespace, _ := meta["namespace"].(string)
	name := meta["name"].(string)
	gvk := schema.GroupVersionKind{Group: c.gvr.Group, Version: c.gvr.Version, Kind: c.kind}
	actor := c.actor
	if actor == "" {
		actor = "system:serviceaccount:flux-system:kustomize-controller"
	}
	req := admissionv1.AdmissionRequest{
		Kind: metav1.GroupVersionKind(gvk), Resource: metav1.GroupVersionResource(c.gvr),
		Namespace: namespace, Name: name, Operation: admissionv1.Update,
		UserInfo: authentication.UserInfo{Username: actor, Groups: []string{"system:authenticated"}},
	}
	attr := admission.NewAttributesRecord(&unstructured.Unstructured{Object: clone(c.new)}, &unstructured.Unstructured{Object: clone(c.old)},
		gvk, namespace, name, c.gvr, "", admission.Update, nil, false, &user.DefaultInfo{Name: actor})
	var nsObj runtime.Object = &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: namespace, Labels: map[string]string{"kubernetes.io/metadata.name": namespace}}}
	matched, err := celmatching.NewMatcher().Match(&celmatching.MatchCriteria{Constraints: policy.MatchConstraints()}, attr, nsObj)
	if err != nil || !matched {
		t.Fatalf("%s: not matched (%v)", c.name, err)
	}
	result, err := policy.Evaluate(context.Background(), nil, attr, &req, nsObj, nil, libs.NewFakeContextProvider())
	if err != nil {
		t.Fatalf("%s: evaluation error (fail-open, never an expected decision): %v", c.name, err)
	}
	if result != nil && result.Error != nil {
		t.Fatalf("%s: evaluation error (fail-open, never an expected decision): %v", c.name, result.Error)
	}
	allow := result == nil || len(result.Exceptions) > 0 || result.Result
	if allow != c.allow {
		msg := ""
		if result != nil {
			msg = result.Message
		}
		t.Errorf("%s: allow=%v, want %v (%s); %s", c.name, allow, c.allow, c.why, msg)
	}
	if c.msg != "" && (result == nil || !strings.Contains(result.Message, c.msg)) {
		t.Errorf("%s: message does not contain %q (%s)", c.name, c.msg, c.why)
	}
}

func clone(o obj) obj {
	b, _ := json.Marshal(o)
	var c obj
	_ = json.Unmarshal(b, &c)
	return c
}

var (
	pods        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	deployments = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	roles       = schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}
	bindings    = schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}
)

func pod(name, namespace string, labels obj, spec obj) obj {
	m := obj{"name": name, "namespace": namespace}
	if labels != nil {
		m["labels"] = labels
	}
	return obj{"apiVersion": "v1", "kind": "Pod", "metadata": m, "spec": spec}
}

func deployment(name, namespace string, labels obj, spec obj) obj {
	m := obj{"name": name, "namespace": namespace}
	if labels != nil {
		m["labels"] = labels
	}
	return obj{"apiVersion": "apps/v1", "kind": "Deployment", "metadata": m, "spec": obj{
		"selector": obj{"matchLabels": obj{"app": name}},
		"template": obj{"metadata": obj{"labels": obj{"app": name}}, "spec": spec}}}
}

func containers(images ...string) obj {
	var cs []any
	for i, image := range images {
		cs = append(cs, obj{"name": string(rune('a' + i)), "image": image})
	}
	return obj{"containers": cs}
}

func named(pairs ...string) obj {
	var cs []any
	for i := 0; i < len(pairs); i += 2 {
		cs = append(cs, obj{"name": pairs[i], "image": pairs[i+1]})
	}
	return obj{"containers": cs}
}

func llamaSpec(t *testing.T, script string) obj {
	t.Helper()
	image := "ghcr.io/ggml-org/llama.cpp:server-cuda-b11096@sha256:0192ab2545efcbe79c240645e34abd8fffbe4813aedcef5a0e3a886ef6d6d82f"
	return obj{
		"nodeSelector":                 obj{"kubernetes.io/hostname": "talosw04"},
		"automountServiceAccountToken": false,
		"initContainers": []any{obj{"name": "power-cap", "image": image, "command": []any{"/bin/sh", "-c"}, "args": []any{script},
			"env": []any{
				obj{"name": "NVIDIA_VISIBLE_DEVICES", "value": "GPU-18bf6eab-c76a-26ba-74c8-76093b705b8b"},
				obj{"name": "NVIDIA_DRIVER_CAPABILITIES", "value": "utility"},
				obj{"name": "POD_NODE_NAME", "valueFrom": obj{"fieldRef": obj{"fieldPath": "spec.nodeName"}}}},
			"securityContext": obj{"capabilities": obj{"add": []any{"SYS_ADMIN"}}}}},
		"containers": []any{obj{"name": "llama-server", "image": image}},
	}
}

func TestPodSecurityBaselineUpdates(t *testing.T) {
	policy, _ := loadPolicy(t, "pod-security-baseline.yaml")
	script, err := os.ReadFile("../../../../kubernetes/main/apps/ai/llama-server/app/card-b-power-cap.sh")
	if err != nil {
		t.Fatal(err)
	}
	privileged := obj{"containers": []any{obj{"name": "a", "image": "busybox", "securityContext": obj{"privileged": true}}}}
	hostPath := obj{"containers": []any{obj{"name": "a", "image": "busybox"}}, "volumes": []any{obj{"name": "h", "hostPath": obj{"path": "/dev"}}}}
	volsync := obj{"app.kubernetes.io/created-by": "volsync"}
	llama := obj{"app.kubernetes.io/name": "llama-server"}
	for _, c := range []admissionCase{
		{name: "introduce a violation", gvr: pods, kind: "Pod", old: pod("p1", "default", nil, containers("busybox")), new: pod("p1", "default", nil, privileged),
			allow: false, why: "new fails, old passes (validate_pss.go validateOldObject)"},
		{name: "keep an existing violation", gvr: pods, kind: "Pod", old: pod("p2", "default", nil, hostPath), new: pod("p2", "default", obj{"x": "y"}, privileged),
			allow: true, why: "new and old both fail: pre-existing violation"},
		{name: "drop the exempting label", gvr: pods, kind: "Pod", old: pod("mover", "media", volsync, hostPath), new: pod("mover", "media", nil, hostPath),
			allow: false, why: "old was exempt by pss-baseline-privileged-infra (skip), new fails"},
		{name: "keep the exempting label", gvr: pods, kind: "Pod", old: pod("mover2", "media", nil, hostPath), new: pod("mover2", "media", volsync, hostPath),
			allow: true, why: "new is exempt"},
		{name: "break the llama script binding", gvr: deployments, kind: "Deployment",
			old: deployment("llama-server", "ai", llama, llamaSpec(t, string(script))), new: deployment("llama-server", "ai", llama, llamaSpec(t, string(script)+"\n")),
			allow: false, why: "old waived by the llama exception (it matched the old object), new not: old passes, new fails"},
		{name: "llama unchanged", gvr: deployments, kind: "Deployment",
			old: deployment("llama-server", "ai", llama, llamaSpec(t, string(script))), new: deployment("llama-server", "ai", llama, llamaSpec(t, string(script))),
			allow: true, why: "new waived"},
	} {
		run(t, policy, c)
	}
}

func TestRBACUpdates(t *testing.T) {
	policy, _ := loadPolicy(t, "restrict-rbac-escalation.yaml")
	wildcard := []any{obj{"apiGroups": []any{"*"}, "resources": []any{"*"}, "verbs": []any{"*"}}}
	read := []any{obj{"apiGroups": []any{""}, "resources": []any{"pods"}, "verbs": []any{"get"}}}
	role := func(name string, labels obj, rules []any) obj {
		m := obj{"name": name}
		if labels != nil {
			m["labels"] = labels
		}
		return obj{"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRole", "metadata": m, "rules": rules}
	}
	builtin := obj{"kubernetes.io/bootstrapping": "rbac-defaults"}
	binding := func(name, ref string) obj {
		return obj{"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRoleBinding", "metadata": obj{"name": name},
			"roleRef": obj{"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": ref}}
	}
	for _, c := range []admissionCase{
		{name: "grant a wildcard", gvr: roles, kind: "ClusterRole", old: role("r1", nil, read), new: role("r1", nil, wildcard),
			allow: false, why: "new fails, old passes"},
		{name: "keep a wildcard", gvr: roles, kind: "ClusterRole", old: role("r2", nil, wildcard), new: role("r2", obj{"a": "b"}, wildcard),
			allow: true, why: "pre-existing violation"},
		{name: "drop the bootstrap label", gvr: roles, kind: "ClusterRole", old: role("cluster-admin", builtin, wildcard), new: role("cluster-admin", nil, wildcard),
			allow: true, why: "old judged without exceptions (validate_resource.go validateOldObject calls validate, not Process): old fails too"},
		{name: "relabel a binding to cluster-admin", gvr: bindings, kind: "ClusterRoleBinding", old: binding("b1", "cluster-admin"), new: binding("b1", "cluster-admin"),
			allow: true, why: "roleRef is immutable: a violating binding stays a pre-existing violation"},
	} {
		run(t, policy, c)
	}
}

func TestRegistryUpdates(t *testing.T) {
	policy, _ := loadPolicy(t, "restrict-image-registries.yaml")
	for _, c := range []admissionCase{
		{name: "repoint an existing container", gvr: deployments, kind: "Deployment",
			old: deployment("d1", "default", nil, named("web", "busybox")), new: deployment("d1", "default", nil, named("web", "evil.io/x")),
			allow: false, why: "OP1244: the old object is judged by its own images, which pass; the new one fails"},
		{name: "introduce an unparseable image", gvr: deployments, kind: "Deployment",
			old: deployment("d4", "default", nil, named("web", "busybox")), new: deployment("d4", "default", nil, named("web", "busybox", "side", "ghcr.io/Foo/Bar:1")),
			allow: false, why: "OP1244: an unparseable image fails the new object; the old one passed"},
		{name: "keep an unparseable image", gvr: deployments, kind: "Deployment",
			old: deployment("d5", "default", nil, named("side", "ghcr.io/Foo/Bar:1")), new: deployment("d5", "default", obj{"a": "b"}, named("side", "ghcr.io/Foo/Bar:1")),
			allow: true, why: "pre-existing violation: the old object failed too"},
		{name: "add a foreign container", gvr: deployments, kind: "Deployment",
			old: deployment("d2", "default", nil, named("web", "busybox")), new: deployment("d2", "default", nil, named("web", "busybox", "side", "evil.io/x")),
			allow: false, why: "old container web maps to an allowed image: old passes, new fails"},
		{name: "rename into a foreign container", gvr: deployments, kind: "Deployment",
			old: deployment("d3", "default", nil, named("web", "busybox")), new: deployment("d3", "default", nil, named("api", "evil.io/x")),
			allow: false, why: "the old object passes on its own images; the new one fails"},
		{name: "keep a foreign container", gvr: pods, kind: "Pod",
			old: pod("p1", "default", nil, named("web", "evil.io/x")), new: pod("p1", "default", nil, named("web", "evil.io/x", "side", "busybox")),
			allow: true, why: "pre-existing violation"},
		{name: "fix a foreign container", gvr: pods, kind: "Pod",
			old: pod("p2", "default", nil, named("web", "evil.io/x")), new: pod("p2", "default", nil, named("web", "busybox")),
			allow: true, why: "new passes"},
	} {
		run(t, policy, c)
	}
}

// guard against a silently skipped package: every test above must exist
func TestCaseFilesPresent(t *testing.T) {
	for _, f := range []string{"pod-security-baseline.yaml", "restrict-rbac-escalation.yaml", "restrict-image-registries.yaml"} {
		if _, err := os.Stat(filepath.Join(app, f)); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.HasSuffix(app, "policies/app") {
		t.Fatal(app)
	}
}

// OP1244: Kyverno stops a CEL program past its per-program cost limit with an error, and a
// fail-open policy then admits the object. Each policy's first validation bounds the object
// (variables.withinBounds). These cases pin both halves: the costliest object INSIDE the
// bounds, on both sides of an UPDATE (the old side is judged too) and with an exception's
// waivers in play, evaluates without error (run fails on any evaluation error); one step
// outside a bound is denied by the guard.
func TestCostBounds(t *testing.T) {
	long := func(prefix string, n int) string { return prefix + strings.Repeat("a", n-len(prefix)) }
	// nc containers; the capability and host-port budget (64 together, across all containers)
	// is spent on the first container when concentrated, else spread over all of them; plain
	// ports fill the 512-port budget on the last container.
	pssSpec := func(nc int, concentrated bool, img string) obj {
		var cs []any
		for i := 0; i < nc; i++ {
			caps, ports := []any{}, []any{}
			n := 1 // 24 containers: 2+2 on the first 8 and 1+1 on the rest spend all 64
			if i < 8 {
				n = 2
			}
			if concentrated {
				n = 0
				if i == 0 {
					n = 32
				}
			}
			for j := 0; j < n; j++ {
				caps = append(caps, long(fmt.Sprintf("CAP_%02d_", j), 64))
				ports = append(ports, obj{"containerPort": 1000 + j, "hostPort": 2000 + j})
			}
			probe := obj{"httpGet": obj{"host": "example.com", "port": 80}}
			cs = append(cs, obj{"name": fmt.Sprintf("c%d", i), "image": img, "ports": ports,
				"livenessProbe": probe, "readinessProbe": probe, "startupProbe": probe,
				"securityContext": obj{"privileged": true, "procMount": "Unmasked",
					"capabilities":   obj{"add": caps},
					"seLinuxOptions": obj{"user": long("u", 253), "role": long("r", 253), "type": long("t", 253)},
					"seccompProfile": obj{"type": "Unconfined"}, "appArmorProfile": obj{"type": "Unconfined"},
					"windowsOptions": obj{"hostProcess": true}}})
		}
		plain := 512
		for _, c := range cs {
			plain -= len(c.(obj)["ports"].([]any))
		}
		last := cs[len(cs)-1].(obj)
		for j := 0; j < plain; j++ {
			last["ports"] = append(last["ports"].([]any), obj{"containerPort": 3000 + j})
		}
		vols, sysctls := []any{}, []any{}
		for i := 0; i < 256; i++ {
			if i < 32 {
				vols = append(vols, obj{"name": fmt.Sprintf("v%d", i), "hostPath": obj{"path": long("/", 4096)}})
			} else {
				vols = append(vols, obj{"name": fmt.Sprintf("v%d", i), "emptyDir": obj{}})
			}
		}
		for i := 0; i < 16; i++ {
			sysctls = append(sysctls, obj{"name": long(fmt.Sprintf("k%02d.", i), 253), "value": "1"})
		}
		return obj{"hostNetwork": true, "hostPID": true, "hostIPC": true, "containers": cs, "volumes": vols,
			"securityContext": obj{"sysctls": sysctls, "seLinuxOptions": obj{"user": long("u", 253), "role": long("r", 253), "type": long("t", 253)},
				"seccompProfile": obj{"type": "Unconfined"}, "appArmorProfile": obj{"type": "Unconfined"}}}
	}
	pssPod := func(name, ns string, labels obj, nc int, concentrated bool, img string) obj {
		p := pod(name, ns, labels, pssSpec(nc, concentrated, img))
		ann := obj{}
		for i := 0; i < 256; i++ {
			if i < 32 {
				ann[fmt.Sprintf("container.apparmor.security.beta.kubernetes.io/c%d", i)] = long("x", 512)
			} else {
				ann[fmt.Sprintf("example.com/a%d", i)] = "v"
			}
		}
		p["metadata"].(obj)["annotations"] = ann
		return p
	}
	img512 := long("ghcr.io/", 512)
	arc := obj{"haynesops.com/arc-runner": "true", "haynesops.com/arc-container-mode": "dind"}
	pss, _ := loadPolicy(t, "pod-security-baseline.yaml")
	var pssCases []admissionCase
	for _, concentrated := range []bool{false, true} {
		k := fmt.Sprintf(" (concentrated=%v)", concentrated)
		pssCases = append(pssCases,
			admissionCase{name: "pss worst inside bounds, both sides" + k, gvr: pods, kind: "Pod",
				old: pssPod("w1", "default", nil, 24, concentrated, img512), new: pssPod("w1", "default", obj{"a": "b"}, 24, concentrated, img512),
				allow: true, why: "evaluates without error; pre-existing violation"},
			admissionCase{name: "pss worst inside bounds, new side" + k, gvr: pods, kind: "Pod",
				old: pod("w2", "default", nil, containers("busybox")), new: pssPod("w2", "default", nil, 24, concentrated, img512),
				allow: false, why: "evaluates without error, denied with the full message"},
			admissionCase{name: "pss worst inside bounds, waivers in play" + k, gvr: pods, kind: "Pod",
				old: pssPod("arc-demo-console-w3", "arc-runners", arc, 24, concentrated, img512), new: pssPod("arc-demo-console-w3", "arc-runners", arc, 24, concentrated, img512),
				allow: true, why: "the arc-dind exception's waivers are matched against every violation without error"},
			admissionCase{name: "pss worst inside bounds, waivers, new side" + k, gvr: pods, kind: "Pod",
				old: pod("arc-demo-console-w4", "arc-runners", arc, containers("busybox")), new: pssPod("arc-demo-console-w4", "arc-runners", arc, 24, concentrated, img512),
				allow: false, why: "evaluates without error, denied"})
	}
	over := pssSpec(24, true, "busybox")
	over["containers"].([]any)[0].(obj)["ports"] = append(over["containers"].([]any)[0].(obj)["ports"].([]any), obj{"containerPort": 999, "hostPort": 999})
	plain := pssSpec(24, true, "busybox")
	plain["containers"].([]any)[1].(obj)["ports"] = append(plain["containers"].([]any)[1].(obj)["ports"].([]any), obj{"containerPort": 999})
	pssCases = append(pssCases,
		admissionCase{name: "pss 25 containers", gvr: pods, kind: "Pod",
			old: pod("w5", "default", nil, containers("busybox")), new: pod("w5", "default", nil, containers(strings.Split(strings.Repeat("busybox ", 25), " ")[:25]...)),
			allow: false, why: "guard", msg: "Refused"},
		admissionCase{name: "pss 65 capabilities and host ports", gvr: pods, kind: "Pod",
			old: pod("w7", "default", nil, containers("busybox")), new: pod("w7", "default", nil, over),
			allow: false, why: "guard", msg: "Refused"},
		admissionCase{name: "pss 513 ports", gvr: pods, kind: "Pod",
			old: pod("w8", "default", nil, containers("busybox")), new: pod("w8", "default", nil, plain),
			allow: false, why: "guard", msg: "Refused"},
		admissionCase{name: "pss 513-character image", gvr: pods, kind: "Pod",
			old: pod("w6", "default", nil, containers("busybox")), new: pod("w6", "default", nil, containers(long("ghcr.io/", 513))),
			allow: false, why: "guard", msg: "Refused"})
	for _, c := range pssCases {
		run(t, pss, c)
	}

	valid := "ghcr.io/" + strings.Repeat("a", 240) + ":" + strings.Repeat("t", 128) + "@sha256:" + strings.Repeat("0", 64)
	regSpec := func(img, last string) obj {
		var cs, vols []any
		for i := 0; i < 32; i++ {
			image := img
			if i == 31 && last != "" {
				image = last
			}
			cs = append(cs, obj{"name": fmt.Sprintf("c%d", i), "image": image})
			vols = append(vols, obj{"name": fmt.Sprintf("v%d", i), "image": obj{"reference": img}})
		}
		for i := 32; i < 128; i++ {
			vols = append(vols, obj{"name": fmt.Sprintf("v%d", i), "emptyDir": obj{}})
		}
		return obj{"containers": cs, "volumes": vols}
	}
	reg, _ := loadPolicy(t, "restrict-image-registries.yaml")
	for _, c := range []admissionCase{
		{name: "registry worst inside bounds, both sides fail", gvr: pods, kind: "Pod",
			old: pod("r1", "default", nil, regSpec(img512, "")), new: pod("r1", "default", obj{"a": "b"}, regSpec(img512, "")),
			allow: true, why: "evaluates without error; pre-existing violation"},
		{name: "registry worst inside bounds, new side", gvr: pods, kind: "Pod",
			old: pod("r2", "default", nil, regSpec(valid, "")), new: pod("r2", "default", nil, regSpec(valid, "evil.io/x:1")),
			allow: false, why: "evaluates without error, denied"},
		{name: "registry 33 containers", gvr: pods, kind: "Pod",
			old:   pod("r3", "default", nil, containers("busybox")),
			new:   pod("r3", "default", nil, obj{"containers": append(regSpec("busybox", "")["containers"].([]any), obj{"name": "x", "image": "busybox"})}),
			allow: false, why: "guard", msg: "Refused"},
		{name: "registry 513-character image", gvr: pods, kind: "Pod",
			old: pod("r4", "default", nil, containers("busybox")), new: pod("r4", "default", nil, containers(long("ghcr.io/", 513))),
			allow: false, why: "guard", msg: "Refused"},
	} {
		run(t, reg, c)
	}

	// nrules rules sharing a budget of nv verbs and nr resources per rule (32- and
	// 128-character strings); the last rule is the wildcard, so every rule is scanned.
	rbacRole := func(name string, nrules, nv, nr int, wildcardLast bool) obj {
		var rules []any
		for i := 0; i < nrules; i++ {
			verbs, resources := []any{}, []any{}
			for j := 0; j < nv; j++ {
				verbs = append(verbs, long(fmt.Sprintf("v%02d", j), 32))
			}
			for j := 0; j < nr; j++ {
				resources = append(resources, long(fmt.Sprintf("r%04d", j), 128))
			}
			rules = append(rules, obj{"apiGroups": []any{""}, "resources": resources, "verbs": verbs})
		}
		if wildcardLast {
			rules = append(rules[:nrules-1], obj{"apiGroups": []any{"*"}, "resources": []any{"*"}, "verbs": []any{"*"}})
		}
		return obj{"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRole", "metadata": obj{"name": name}, "rules": rules}
	}
	labelled := func(r obj) obj {
		r["metadata"].(obj)["labels"] = obj{"kubernetes.io/bootstrapping": "rbac-defaults"}
		return r
	}
	concentrated := func(name string) obj {
		r := rbacRole(name, 2, 0, 0, true)
		r["rules"].([]any)[0] = rbacRole(name, 1, 16, 2030, false)["rules"].([]any)[0]
		return r
	}
	rbac, _ := loadPolicy(t, "restrict-rbac-escalation.yaml")
	for _, c := range []admissionCase{
		{name: "rbac worst inside bounds, both sides", gvr: roles, kind: "ClusterRole",
			old: rbacRole("b1", 256, 4, 4, true), new: rbacRole("b1", 256, 4, 4, true),
			allow: true, why: "evaluates without error; pre-existing violation"},
		{name: "rbac worst inside bounds, new side", gvr: roles, kind: "ClusterRole",
			old: rbacRole("b2", 1, 1, 1, false), new: rbacRole("b2", 256, 4, 4, true),
			allow: false, why: "evaluates without error, denied"},
		{name: "rbac worst inside bounds, one huge rule, both sides", gvr: roles, kind: "ClusterRole",
			old: concentrated("b3"), new: concentrated("b3"),
			allow: true, why: "evaluates without error; pre-existing violation"},
		{name: "rbac 257 rules", gvr: roles, kind: "ClusterRole",
			old: rbacRole("b4", 1, 1, 1, false), new: rbacRole("b4", 257, 1, 1, false),
			allow: false, why: "guard", msg: "Refused"},
		{name: "bootstrapping aggregate past the bounds", gvr: roles, kind: "ClusterRole",
			old: labelled(rbacRole("admin-like", 300, 4, 4, false)), new: labelled(rbacRole("admin-like", 301, 4, 4, false)),
			actor: "system:serviceaccount:kube-system:clusterrole-aggregation-controller",
			allow: true, why: "rbac-legit waives both checks for it already; the bound must not stop admin/edit/view aggregating"},
		{name: "aggregation controller padding an ordinary role", gvr: roles, kind: "ClusterRole",
			old: rbacRole("padded", 1, 1, 1, false), new: rbacRole("padded", 257, 1, 1, true),
			actor: "system:serviceaccount:kube-system:clusterrole-aggregation-controller",
			allow: false, why: "the exemption follows the object's waivers, not the actor", msg: "Refused"},
		{name: "rbac 2049 verbs and resources", gvr: roles, kind: "ClusterRole",
			old: rbacRole("b5", 1, 1, 1, false), new: rbacRole("b5", 1, 1, 2048, false),
			allow: false, why: "guard", msg: "Refused"},
	} {
		run(t, rbac, c)
	}
}
