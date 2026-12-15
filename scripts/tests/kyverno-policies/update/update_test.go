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
