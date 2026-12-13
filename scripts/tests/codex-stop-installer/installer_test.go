package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"testing"
)

const goodAnswer = `{"binary":"agentd","version":"v2.116.0","codexStopRecovery":1}`

func TestParseVersion(t *testing.T) {
	for _, tc := range []struct {
		name, stdout string
		valid        bool
	}{
		{"good answer", goodAnswer + "\n", true},
		{"duplicates in an unknown nested object are permitted", strings.TrimSuffix(goodAnswer, "}") + `,"extra":{"k":0,"k":1}}`, true},
		{"old plain answer", "agentd 2.999.0 (commit abc, go, linux/amd64)\n", false},
		{"missing capability", `{"binary":"agentd","version":"2.116.0"}`, false},
		{"missing binary", `{"version":"2.116.0","codexStopRecovery":1}`, false},
		{"missing version", `{"binary":"agentd","codexStopRecovery":1}`, false},
		{"wrong binary", strings.Replace(goodAnswer, "agentd", "agent-run", 1), false},
		{"wrong key case", strings.Replace(goodAnswer, "version", "Version", 1), false},
		{"numeric version", strings.Replace(goodAnswer, `"v2.116.0"`, "21160", 1), false},
		{"string capability", strings.Replace(goodAnswer, ":1", `:"1"`, 1), false},
		{"float capability", strings.Replace(goodAnswer, ":1", ":1.0", 1), false},
		{"exponent capability", strings.Replace(goodAnswer, ":1", ":1e0", 1), false},
		{"bool capability", strings.Replace(goodAnswer, ":1", ":true", 1), false},
		{"null capability", strings.Replace(goodAnswer, ":1", ":null", 1), false},
		{"unknown capability", strings.Replace(goodAnswer, ":1", ":2", 1), false},
		{"duplicate capability", strings.TrimSuffix(goodAnswer, "}") + `,"codexStop\u0052ecovery":1}`, false},
		{"duplicate unknown key", strings.TrimSuffix(goodAnswer, "}") + `,"extra":null,"extra":0}`, false},
		{"trailing object", goodAnswer + " {}", false},
		{"trailing junk", goodAnswer + " remainder", false},
		{"unprintable token", strings.Replace(goodAnswer, "v2.116.0", `2.116.0\n`, 1), false},
		{"non-ASCII token", strings.Replace(goodAnswer, "v2.116.0", "2.116.0é", 1), false},
		{"64 byte token", strings.Replace(goodAnswer, "v2.116.0", strings.Repeat("x", 64), 1), true},
		{"65 byte token", strings.Replace(goodAnswer, "v2.116.0", strings.Repeat("x", 65), 1), false},
		{"4 KiB", goodAnswer + strings.Repeat(" ", maxVersionOutput-len(goodAnswer)), true},
		{"over 4 KiB", goodAnswer + strings.Repeat(" ", maxVersionOutput-len(goodAnswer)+1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer, err := parseVersion([]byte(tc.stdout))
			if (err == nil) != tc.valid {
				t.Fatalf("parseVersion() = %+v, %v, want valid=%t", answer, err, tc.valid)
			}
			if tc.valid && (answer.Binary != "agentd" || answer.Recovery != 1 || answer.Version == "") {
				t.Fatalf("incomplete answer: %+v", answer)
			}
		})
	}
}

func TestInstallerMinimum(t *testing.T) {
	for _, tc := range []struct {
		name, version, minimum string
		qualified              bool
	}{
		{"equal", "v2.116.0", "2.116.0", true},
		{"above", "2.117.0", "v2.116.0", true},
		{"build metadata", "2.116.0+build.1", "2.116.0", false},
		{"v-prefixed build metadata", "v2.116.0+build.1", "2.116.0", false},
		{"below minimum", "2.99.0", "2.116.0", false},
		{"prerelease", "2.117.0-rc.1", "2.116.0", false},
		{"dev", "dev", "2.116.0", false},
		{"incomplete semver", "v3.0", "2.116.0", false},
		{"leading zero in semver", "2.0116.0", "2.116.0", false},
		{"unset minimum", "v2.116.0", "", false},
		{"prerelease minimum", "2.117.0", "2.116.0-rc.1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer, err := parseVersion([]byte(strings.Replace(goodAnswer, "v2.116.0", tc.version, 1)))
			if err != nil {
				t.Fatalf("the runtime parser should accept printable version tokens: %v", err)
			}
			if err := meetsMinimum(answer, tc.minimum); (err == nil) != tc.qualified {
				t.Fatalf("meetsMinimum() = %v, want qualified=%t", err, tc.qualified)
			}
		})
	}
}

func TestBoundedProbeOutput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := &probeOutput{cancel: cancel}
	if n, err := out.Write(bytes.Repeat([]byte("a"), maxVersionOutput)); err != nil || n != maxVersionOutput {
		t.Fatalf("exact limit: wrote %d bytes: %v", n, err)
	}
	// exec copies from a pipe. A promoted Buffer.ReadFrom could bypass Write.
	if n, err := io.Copy(out, io.LimitReader(strings.NewReader("a"), 1)); err == nil || n != 0 ||
		!out.overflow || ctx.Err() != context.Canceled || out.buf.Len() != maxVersionOutput {
		t.Fatalf("overflow: wrote %d bytes: %v", n, err)
	}
}

func helmFixture(args ...string) []byte {
	var out strings.Builder
	out.WriteString("kind: HelmRelease\nspec:\n  chartRef: {kind: OCIRepository, name: app-template}\n  values:\n    controllers:\n      dev-env-operator:\n        containers:\n          app:\n            args:\n              - --enable-reminders-api=true\n")
	for _, arg := range args {
		fmt.Fprintf(&out, "              - %q\n", arg)
	}
	return []byte(out.String())
}

func templateFixture(image, rollout string) []byte {
	data := fmt.Sprintf("image: %q\n", image)
	if rollout != "" {
		data += fmt.Sprintf("rollout:\n  newSessionsOnlyImage: %q\n", rollout)
	}
	return []byte(data)
}

func TestDetectInstallerChanges(t *testing.T) {
	const repository = "ghcr.io/thaynes43/dev-env"
	oldDigest, newDigest := "sha256:"+strings.Repeat("a", 64), "sha256:"+strings.Repeat("b", 64)
	old, next := repository+":2.114.0@"+oldDigest, repository+":2.116.0@"+newDigest
	oldPins, newPins := templateFixture(old, old), templateFixture(next, next)
	noHosts, named := helmFixture(), helmFixture("--codex-remote-stop-hosts=proof-1,proof-2")
	comment := append(helmFixture(), []byte("# --codex-remote-stop-hosts=example\n")...)
	for _, tc := range []struct {
		name                                 string
		baseHelm, headHelm, baseTpl, headTpl []byte
		wantDigest                           string
		wantError                            bool
	}{
		{"unrelated PR", named, named, oldPins, oldPins, "", false},
		{"comment is not an argument", noHosts, comment, oldPins, newPins, "", false},
		{"add names", noHosts, named, oldPins, oldPins, oldDigest, false},
		{"separate value", noHosts, helmFixture("--codex-remote-stop-hosts", "proof-1"), oldPins, oldPins, oldDigest, false},
		{"single dash", noHosts, helmFixture("-codex-remote-stop-hosts=proof-1"), oldPins, oldPins, oldDigest, false},
		{"change names", named, helmFixture("--codex-remote-stop-hosts=proof-3"), oldPins, oldPins, oldDigest, false},
		{"empty names", named, helmFixture("--codex-remote-stop-hosts="), oldPins, newPins, "", false},
		{"remove names", named, noHosts, oldPins, newPins, "", false},
		{"new digest with names", named, named, oldPins, newPins, newDigest, false},
		{"new digest without names", noHosts, noHosts, oldPins, newPins, "", false},
		{"tag-only edit", named, named, oldPins, templateFixture(repository+":new@"+oldDigest, repository+":new@"+oldDigest), "", false},
		{"change rollout only", named, named, oldPins, templateFixture(old, next), "", true},
		{"add rollout only", named, named, templateFixture(old, ""), oldPins, oldDigest, false},
		{"remove rollout only", named, named, oldPins, templateFixture(old, ""), oldDigest, false},
		{"top-level pin without rollout", named, named, templateFixture(old, ""), templateFixture(next, ""), newDigest, false},
		{"unpinned candidate", named, named, oldPins, templateFixture(repository+":2.116.0", ""), "", true},
		{"unpinned rollout override", noHosts, named, oldPins, templateFixture(old, repository+":2.114.0"), "", true},
		{"duplicate stop flags", noHosts, helmFixture("--codex-remote-stop-hosts=proof-1", "--codex-remote-stop-hosts="), oldPins, oldPins, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := deploymentFiles{tc.baseHelm, tc.baseTpl}
			head := deploymentFiles{tc.headHelm, tc.headTpl}
			candidate, err := detect(base, head, head, checkPlan{})
			if (err != nil) != tc.wantError {
				t.Fatalf("detect() error = %v, want error=%t", err, tc.wantError)
			}
			if tc.wantDigest == "" {
				if candidate != nil {
					t.Fatalf("unexpected candidate: %s", candidate)
				}
			} else if candidate == nil || candidate.String() != repository+"@"+tc.wantDigest {
				t.Fatalf("candidate = %v, want %s@%s", candidate, repository, tc.wantDigest)
			}
		})
	}
}

func TestDetectStalePR(t *testing.T) {
	const repository = "ghcr.io/thaynes43/dev-env"
	old := repository + "@sha256:" + strings.Repeat("a", 64)
	next := repository + "@sha256:" + strings.Repeat("b", 64)
	unnamed, named := helmFixture(), helmFixture("--codex-remote-stop-hosts=proof-1")
	oldPins, newPins := templateFixture(old, ""), templateFixture(next, "")

	t.Run("image PR inherits names from main", func(t *testing.T) {
		candidate, err := detect(deploymentFiles{named, oldPins},
			deploymentFiles{unnamed, newPins}, deploymentFiles{named, newPins}, checkPlan{})
		if err != nil || candidate == nil || candidate.String() != next {
			t.Fatalf("inherited names must qualify the PR digest: %v, %v", candidate, err)
		}
	})
	t.Run("image PR still names hosts on its head", func(t *testing.T) {
		candidate, err := detect(deploymentFiles{unnamed, oldPins},
			deploymentFiles{named, newPins}, deploymentFiles{unnamed, newPins}, checkPlan{})
		if err != nil || candidate == nil || candidate.String() != next {
			t.Fatalf("head names must qualify the PR digest: %v, %v", candidate, err)
		}
	})
	t.Run("naming PR head pins a different digest from the merge", func(t *testing.T) {
		candidate, err := detect(deploymentFiles{unnamed, newPins},
			deploymentFiles{named, oldPins}, deploymentFiles{named, newPins}, checkPlan{})
		if candidate != nil || err == nil || !strings.Contains(err.Error(), "different agent image digest") {
			t.Fatalf("cannot qualify a different digest: %v, %v", candidate, err)
		}
	})
	t.Run("unrelated PR predates names on main", func(t *testing.T) {
		base := deploymentFiles{named, oldPins}
		candidate, err := detect(base, deploymentFiles{unnamed, oldPins}, base, checkPlan{})
		if candidate != nil || err != nil {
			t.Fatalf("unrelated PR must be skipped: %v, %v", candidate, err)
		}
	})
}

func TestDetectRefusesTemplateLookupChangesWithNamedHosts(t *testing.T) {
	pins := templateFixture(fixturePin, fixturePin)
	named := helmFixture("--codex-remote-stop-hosts=fixture")
	base := deploymentFiles{named, pins}
	for _, flag := range []string{"--templates-name=other", "--templates-namespace=elsewhere"} {
		head := deploymentFiles{helmFixture("--codex-remote-stop-hosts=fixture", flag), pins}
		image, err := detect(base, head, head, checkPlan{})
		if image != nil || err == nil || !strings.Contains(err.Error(), "template lookup overrides") {
			t.Fatalf("detect %s = %v, %v", flag, image, err)
		}
	}
}

func TestDetectRefusesCombinedMinimumChanges(t *testing.T) {
	pins := templateFixture(fixturePin, fixturePin)
	base := deploymentFiles{helmFixture(), pins}
	named := helmFixture("--codex-remote-stop-hosts=fixture")
	nextPin := agentRepository + "@sha256:" + strings.Repeat("b", 64)
	for _, tc := range []struct {
		name  string
		files deploymentFiles
	}{
		{"names hosts with an unchanged digest", deploymentFiles{named, pins}},
		{"changes the default digest with no names", deploymentFiles{base.release, templateFixture(nextPin, nextPin)}},
		{"changes only the rollout digest with no names", deploymentFiles{base.release, templateFixture(fixturePin, nextPin)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			image, err := detect(base, tc.files, tc.files, checkPlan{MinimumChanged: true})
			if image != nil || err == nil || !strings.Contains(err.Error(), "change the installer minimum separately") {
				t.Fatalf("detect() = %v, %v", image, err)
			}
		})
	}
}

func TestDetectRefusesUnresolvedOperatorConfiguration(t *testing.T) {
	pins := templateFixture(fixturePin, fixturePin)
	base := deploymentFiles{helmFixture(), pins}
	for _, tc := range []struct {
		name, release string
	}{
		{"shell command", strings.Replace(string(helmFixture("operator --codex-remote-stop-hosts=fixture")), "args:", "command:", 1)},
		{"escaped flag", strings.Replace(string(helmFixture("--codex-remote-stop-hosts=fixture")), "codex-remote-stop-hosts", `codex\x2dremote-stop-hosts`, 1)},
		{"template override inside a wrapper", strings.Replace(
			string(helmFixture("--codex-remote-stop-hosts=fixture")),
			"            args:", "            command: [sh, -c, 'operator --templates-name=other $@']\n            args:", 1)},
		{"substituted value", string(helmFixture("--codex-remote-stop-hosts=$(STOP_HOSTS)"))},
		{"alternate chart", strings.Replace(string(helmFixture("--codex-remote-stop-hosts=fixture")), "name: app-template", "name: alternate", 1)},
		{"valuesFrom", strings.Replace(string(helmFixture()), "spec:\n", "spec:\n  valuesFrom: [{kind: ConfigMap, name: alternate}]\n", 1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			head := deploymentFiles{[]byte(tc.release), pins}
			image, err := detect(base, head, head, checkPlan{})
			if image != nil || err == nil || !strings.Contains(err.Error(), "cannot resolve") {
				t.Fatalf("detect() = %v, %v", image, err)
			}
		})
	}
}
