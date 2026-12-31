package archiveguard

import "testing"

const agentGuardPath = "kubernetes/main/apps/dev-env-system/rbac/app/agent-guard.yaml"

const jobVolumeRefusal = "pod specs may mount only listed PVCs"
const jobNodeRefusal = "pod specs must leave nodeName unset"
const cronJobSuspendRefusal = "may only change a CronJob's spec.suspend"
const listedClaimRefusal = "may not create or delete a PVC on the Job mount list"

func jobMountFixture(kind, namespace, claim string, readOnly bool) obj {
	o := workload(kind, "fixture", claim)
	o["metadata"].(obj)["namespace"] = namespace
	spec := template(o)["spec"].(obj)
	spec["serviceAccountName"] = "default"
	spec["restartPolicy"] = "Never"
	if claim == "" {
		delete(spec["containers"].([]any)[0].(obj), "volumeMounts")
	} else if readOnly {
		spec["volumes"].([]any)[0].(obj)["persistentVolumeClaim"].(obj)["readOnly"] = true
	}
	return o
}

func TestJobMountGuards(t *testing.T) {
	for _, policy := range []struct {
		name, path string
		actors     []string
	}{
		{"agent", agentGuardPath, []string{agent}},
		{"identity", identityGuardPath, []string{agent, grant}},
	} {
		t.Run(policy.name, func(t *testing.T) {
			h := compile(t, loadVAP(t, policy.path))
			for _, actor := range policy.actors {
				for _, tc := range []struct {
					name, namespace, claim, refusal string
					readOnly                        bool
					podFields                       obj
				}{
					{name: "no-volume", namespace: "database"},
					{name: "emptyDir", namespace: "database", podFields: obj{"volumes": []any{obj{"name": "tmp", "emptyDir": obj{}}}}},
					{name: "unlisted", namespace: "database", claim: "fixture-data", refusal: jobVolumeRefusal},
					{name: "unlisted-read-only", namespace: "database", claim: "fixture-data", readOnly: true, refusal: jobVolumeRefusal},
					{name: "restore-check", namespace: "home-automation", claim: "home-assistant-restore-test", readOnly: true},
					{name: "immich-model-cache", namespace: "photos", claim: "immich-machine-learning", readOnly: true,
						podFields: obj{"nodeSelector": obj{"kubernetes.io/hostname": "fixture-node"}}},
					{name: "wan-diagnostic", namespace: "ai", claim: "wan-video", readOnly: true},
					{name: "audio-model-provisioning", namespace: "dev", claim: "audio-authoring-models"},
					{name: "wrong-namespace-audio", namespace: "database", claim: "audio-authoring-models", refusal: jobVolumeRefusal},
					{name: "wrong-namespace-restore", namespace: "database", claim: "home-assistant-restore-test", readOnly: true, refusal: jobVolumeRefusal},
					{name: "wrong-namespace-immich", namespace: "database", claim: "immich-machine-learning", readOnly: true, refusal: jobVolumeRefusal},
					{name: "wrong-namespace-wan", namespace: "database", claim: "wan-video", readOnly: true, refusal: jobVolumeRefusal},
					{name: "similar-claim-audio", namespace: "dev", claim: "audio-authoring-models-x", refusal: jobVolumeRefusal},
					{name: "similar-claim-restore", namespace: "home-automation", claim: "home-assistant-restore-test-x", readOnly: true, refusal: jobVolumeRefusal},
					{name: "similar-claim-immich", namespace: "photos", claim: "immich-machine-learning-x", readOnly: true, refusal: jobVolumeRefusal},
					{name: "similar-claim-wan", namespace: "ai", claim: "wan-video-x", readOnly: true, refusal: jobVolumeRefusal},
					{name: "writable-restore", namespace: "home-automation", claim: "home-assistant-restore-test", refusal: jobVolumeRefusal},
					{name: "ephemeral", namespace: "dev", refusal: jobVolumeRefusal, podFields: obj{"volumes": []any{
						obj{"name": "audio-authoring-models", "ephemeral": obj{"volumeClaimTemplate": obj{"spec": obj{
							"accessModes": []any{"ReadWriteOnce"}, "resources": obj{"requests": obj{"storage": "1Mi"}},
						}}}},
					}}},
					{name: "node-name", namespace: "database", refusal: jobNodeRefusal, podFields: obj{"nodeName": "fixture-node"}},
					{name: "kometa-node-selector", namespace: "media", podFields: obj{"nodeSelector": obj{"kubernetes.io/hostname": "fixture-node"}}},
				} {
					t.Run(actor+"/"+tc.name, func(t *testing.T) {
						o := jobMountFixture("Job", tc.namespace, tc.claim, tc.readOnly)
						spec := template(o)["spec"].(obj)
						for name, value := range tc.podFields {
							spec[name] = value
						}
						f := request(o, actor, "CREATE", tc.refusal == "")
						f.namespace, f.wantCalls = tc.namespace, 0
						checkSummoningDecision(t, h, f, tc.refusal)
					})
				}
				t.Run(actor+"/volsync-unlock", func(t *testing.T) {
					o := jobMountFixture("Job", "home-automation", "", false)
					main := template(o)["spec"].(obj)["containers"].([]any)[0].(obj)
					main["envFrom"] = []any{obj{"secretRef": obj{"name": "fixture-volsync-aws-secret"}}}
					f := request(o, actor, "CREATE", true)
					f.namespace, f.wantCalls = "home-automation", 0
					checkSummoningDecision(t, h, f, "")
				})
			}

			for _, actor := range []string{sa("dev-agents/dev-env-workbench"), sa("dev/dev-env"), sa("upgrade-agent/dev-env-ops")} {
				t.Run(actor, func(t *testing.T) {
					o := jobMountFixture("Job", "database", "fixture-data", false)
					template(o)["spec"].(obj)["nodeName"] = "fixture-node"
					f := request(o, actor, "CREATE", true)
					f.namespace, f.wantCalls = "database", 0
					checkSummoningDecision(t, h, f, "")
				})
			}
		})
	}
}

func TestCronJobMountGuards(t *testing.T) {
	for _, policy := range []struct {
		name, path, actor, volumeRefusal, nodeRefusal string
	}{
		{"agent", agentGuardPath, agent, cronJobSuspendRefusal, cronJobSuspendRefusal},
		{"identity", identityGuardPath, grant, jobVolumeRefusal, jobNodeRefusal},
		{"identity-baseline", identityGuardPath, agent, "", ""},
	} {
		t.Run(policy.name, func(t *testing.T) {
			h := compile(t, loadVAP(t, policy.path))
			old := jobMountFixture("CronJob", "database", "", false)
			legacy := jobMountFixture("CronJob", "database", "fixture-data", false)
			paused := clone(legacy)
			paused["spec"].(obj)["suspend"] = true
			f := request(paused, policy.actor, "UPDATE", true)
			f.old, f.namespace, f.wantCalls = legacy, "database", 0
			checkSummoningDecision(t, h, f, "")

			t.Run("volume-edit", func(t *testing.T) {
				f := request(legacy, policy.actor, "UPDATE", policy.volumeRefusal == "")
				f.old, f.namespace, f.wantCalls = old, "database", 0
				checkSummoningDecision(t, h, f, policy.volumeRefusal)
			})

			t.Run("node-edit", func(t *testing.T) {
				pinned := clone(old)
				template(pinned)["spec"].(obj)["nodeName"] = "fixture-node"
				f := request(pinned, policy.actor, "UPDATE", policy.nodeRefusal == "")
				f.old, f.namespace, f.wantCalls = old, "database", 0
				checkSummoningDecision(t, h, f, policy.nodeRefusal)
			})

			if policy.path == identityGuardPath {
				f = request(legacy, policy.actor, "CREATE", false)
				f.namespace, f.wantCalls = "database", 0
				checkSummoningDecision(t, h, f, jobVolumeRefusal)

				allowed := jobMountFixture("CronJob", "photos", "immich-machine-learning", true)
				f = request(allowed, policy.actor, "CREATE", true)
				f.namespace, f.wantCalls = "photos", 0
				checkSummoningDecision(t, h, f, "")

				deployment := jobMountFixture("Deployment", "database", "fixture-data", false)
				f = request(deployment, policy.actor, "CREATE", true)
				f.namespace, f.wantCalls = "database", 0
				checkSummoningDecision(t, h, f, "")
			}
		})
	}
}

func TestListedJobClaimWrites(t *testing.T) {
	h := compile(t, loadVAP(t, identityGuardPath))
	for _, actor := range []struct {
		name    string
		matched bool
	}{
		{agent, true}, {grant, true}, {sa("dev-agents/dev-env-workbench"), false},
		{sa("flux-system/kustomize-controller"), false}, {sa("dev/dev-env"), false},
		{sa("upgrade-agent/dev-env-ops"), false},
	} {
		for _, claim := range []struct {
			namespace, name string
			listed          bool
		}{
			{"dev", "audio-authoring-models", true},
			{"home-automation", "home-assistant-restore-test", true},
			{"photos", "immich-machine-learning", true},
			{"ai", "wan-video", true},
			{"database", "home-assistant-restore-test", false},
			{"home-automation", "home-assistant-restore-test-x", false},
			{"home-automation", "fixture-data", false},
		} {
			pvc := obj{"apiVersion": "v1", "kind": "PersistentVolumeClaim",
				"metadata": obj{"namespace": claim.namespace, "name": claim.name}}
			for _, operation := range []string{"CREATE", "DELETE"} {
				t.Run(actor.name+"/"+operation+"/"+claim.namespace+"/"+claim.name, func(t *testing.T) {
					f := fixture{
						kind: "PersistentVolumeClaim", resource: "persistentvolumeclaims",
						actor: actor.name, operation: operation, namespace: claim.namespace,
						allow: !actor.matched || !claim.listed,
					}
					var refusal string
					if !f.allow {
						refusal = listedClaimRefusal
					}
					if operation == "CREATE" {
						f.new, f.emptyName = pvc, true // Collection POST uses the object's name.
					} else {
						f.old, f.name = pvc, claim.name // The incoming object is null on DELETE.
					}
					checkSummoningDecision(t, h, f, refusal)
				})
			}
		}
	}
}
