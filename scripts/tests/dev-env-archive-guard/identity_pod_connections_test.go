package archiveguard

import "testing"

func TestIdentityPodConnections(t *testing.T) {
	h := compile(t, load(t, execGuardPath))
	for _, target := range []struct {
		name, namespace, account string
		labels                   obj
		refusal                  string
	}{
		{"authentik-server", "network", "default", obj{"app.kubernetes.io/name": "authentik", "app.kubernetes.io/instance": "authentik"}, "protected pod selector Authentik server/worker (OP1599)"},
		{"authentik-worker", "network", "authentik", obj{"app.kubernetes.io/name": "authentik", "app.kubernetes.io/instance": "authentik", "app.kubernetes.io/component": "worker"}, "privileged ServiceAccount network/authentik ("},
		{"authentik-worker-labels-removed", "network", "authentik", nil, "privileged ServiceAccount network/authentik ("},
		{"authentik-outpost", "network", "default", obj{"app.kubernetes.io/managed-by": "goauthentik.io"}, "protected pod selector Authentik outpost (OP1599)"},
		{"postgres16", "database", "postgres16", obj{"cnpg.io/cluster": "postgres16"}, "privileged ServiceAccount database/postgres16 ("},
		{"postgres16-labels-removed", "database", "postgres16", nil, "privileged ServiceAccount database/postgres16 ("},
		{"postgres16-label-only", "database", "default", obj{"cnpg.io/cluster": "postgres16"}, "protected pod selector postgres16 (OP1599)"},
		{"external-dns-cloudflare", "network", "external-dns-cloudflare", nil, "privileged ServiceAccount network/external-dns-cloudflare ("},
		{"ordinary-network-pod", "network", "default", obj{"app": "fixture"}, ""},
		{"no-labels", "network", "default", nil, ""},
		{"authentik-elsewhere", "frontend", "default", obj{"app.kubernetes.io/name": "authentik", "app.kubernetes.io/instance": "authentik"}, ""},
		{"authentik-name-only", "network", "default", obj{"app.kubernetes.io/name": "authentik"}, ""},
		{"authentik-instance-only", "network", "default", obj{"app.kubernetes.io/instance": "authentik"}, ""},
		{"authentik-wrong-name", "network", "default", obj{"app.kubernetes.io/name": "other", "app.kubernetes.io/instance": "authentik"}, ""},
		{"authentik-wrong-instance", "network", "default", obj{"app.kubernetes.io/name": "authentik", "app.kubernetes.io/instance": "other"}, ""},
		{"outpost-wrong-manager", "network", "default", obj{"app.kubernetes.io/managed-by": "other"}, ""},
		{"postgres16-pgvecto", "database", "postgres16-pgvecto", obj{"cnpg.io/cluster": "postgres16-pgvecto"}, "privileged ServiceAccount database/postgres16-pgvecto ("},
		{"postgres16-pgvecto-labels-removed", "database", "postgres16-pgvecto", nil, "privileged ServiceAccount database/postgres16-pgvecto ("},
		{"postgres16-pgvecto-label-only", "database", "default", obj{"cnpg.io/cluster": "postgres16-pgvecto"}, "protected pod selector postgres16-pgvecto (OP1599)"},
		{"ordinary-database-pod", "database", "default", obj{"app": "fixture"}, ""},
		{"ytdrivarr-postgres16", "downloads", "ytdrivarr-postgres16", obj{"cnpg.io/cluster": "ytdrivarr-postgres16"}, ""},
		{"postgres16-pgvecto-elsewhere", "downloads", "postgres16-pgvecto", obj{"cnpg.io/cluster": "postgres16-pgvecto"}, ""},
	} {
		pod := workload("Pod", "fixture", "")
		meta := pod["metadata"].(obj)
		meta["namespace"] = target.namespace
		if target.labels == nil {
			delete(meta, "labels")
		} else {
			meta["labels"] = target.labels
		}
		pod["spec"].(obj)["serviceAccountName"] = target.account
		for _, tc := range summoningConnectCases() {
			t.Run(target.name+"/"+tc.name, func(t *testing.T) {
				f := connectFixture(tc, target.namespace, agent, pod, target.refusal == "")
				checkSummoningDecision(t, h, f, target.refusal)
			})
			if target.refusal != "" {
				t.Run(target.name+"/workbench/"+tc.name, func(t *testing.T) {
					f := connectFixture(tc, target.namespace, sa("dev-agents/dev-env-workbench"), pod, true)
					f.wantCalls = 0
					checkSummoningDecision(t, h, f, "")
				})
			}
		}
	}
}
