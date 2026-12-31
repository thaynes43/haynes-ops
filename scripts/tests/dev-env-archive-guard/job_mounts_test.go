package archiveguard

import "testing"

const agentGuardPath = "kubernetes/main/apps/dev-env-system/rbac/app/agent-guard.yaml"

const jobVolumeRefusal = "Job and CronJob pod specs may mount only listed PVCs"
const jobNodeRefusal = "Job and CronJob pod specs must leave nodeName unset"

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
					{name: "wrong-namespace", namespace: "database", claim: "audio-authoring-models", refusal: jobVolumeRefusal},
					{name: "similar-claim", namespace: "dev", claim: "audio-authoring-models-other", refusal: jobVolumeRefusal},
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
		name, path, actor string
	}{
		{"agent", agentGuardPath, agent},
		{"identity", identityGuardPath, grant},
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

			f = request(legacy, policy.actor, "UPDATE", false)
			f.old, f.namespace, f.wantCalls = old, "database", 0
			checkSummoningDecision(t, h, f, jobVolumeRefusal)

			pinned := clone(old)
			template(pinned)["spec"].(obj)["nodeName"] = "fixture-node"
			f = request(pinned, policy.actor, "UPDATE", false)
			f.old, f.namespace, f.wantCalls = old, "database", 0
			checkSummoningDecision(t, h, f, jobNodeRefusal)

			if policy.actor == grant {
				f = request(legacy, grant, "CREATE", false)
				f.namespace, f.wantCalls = "database", 0
				checkSummoningDecision(t, h, f, jobVolumeRefusal)

				allowed := jobMountFixture("CronJob", "photos", "immich-machine-learning", true)
				f = request(allowed, grant, "CREATE", true)
				f.namespace, f.wantCalls = "photos", 0
				checkSummoningDecision(t, h, f, "")

				deployment := jobMountFixture("Deployment", "database", "fixture-data", false)
				f = request(deployment, grant, "CREATE", true)
				f.namespace, f.wantCalls = "database", 0
				checkSummoningDecision(t, h, f, "")
			}
		})
	}
}
