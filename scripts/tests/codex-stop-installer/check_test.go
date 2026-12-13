package main

import (
	_ "crypto/sha512" // Exercise the SHA-256 gate with a valid alternative digest.
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fixtureMinimum = `{"minimum":"2.116.0","source":"fixture release"}`

var fixturePin = agentRepository + ":2.116.0@sha256:" + strings.Repeat("a", 64)

func gitFixture(t *testing.T, root string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = root
	data, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, data)
	}
	return strings.TrimSpace(string(data))
}

func writeFixture(t *testing.T, root, name, text string) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

func commitFixture(t *testing.T, root string) string {
	t.Helper()
	gitFixture(t, root, "add", ".")
	gitFixture(t, root, "commit", "-qm", "installer fixture")
	return gitFixture(t, root, "rev-parse", "HEAD")
}

func deployFixture(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	// Use the repository's supported wiring with synthetic operator args and
	// image pins. These objects are never installed.
	for _, path := range []string{
		devEnvPath + "kustomization.yaml",
		devEnvPath + "operator/ks.yaml",
		devEnvPath + "operator/app/kustomization.yaml",
		devEnvPath + "templates/ks.yaml",
		devEnvPath + "templates/app/kustomization.yaml",
		chartPath + "kustomization.yaml",
		chartPath + "ocirepository.yaml",
		"kubernetes/main/flux/apps.yaml",
		"kubernetes/main/flux/config/kustomization.yaml",
		"kubernetes/main/flux/config/cluster.yaml",
	} {
		data, err := gitFile("HEAD", path)
		if err != nil {
			t.Fatal(err)
		}
		writeFixture(t, root, path, string(data))
	}
	writeFixture(t, root, helmPath, string(helmFixture()))
	writeFixture(t, root, templatesPath, string(templateFixture(fixturePin, fixturePin)))
	writeFixture(t, root, ".github/codex-stop-installer-minimum.json", fixtureMinimum)
	gitFixture(t, root, "init", "-q")
	gitFixture(t, root, "config", "user.name", "Installer fixture")
	gitFixture(t, root, "config", "user.email", "fixture@example.invalid")
	base := commitFixture(t, root)
	t.Setenv("GIT_DIR", filepath.Join(root, ".git"))
	t.Setenv("GIT_WORK_TREE", root)
	return root, base
}

func checkFixture(t *testing.T, release string) []string {
	t.Helper()
	root, base := deployFixture(t)
	writeFixture(t, root, helmPath, release)
	head := commitFixture(t, root)
	return []string{"check", base, head, head}
}

type fakeDocker struct {
	calls, summary string
}

func installFakeDocker(t *testing.T) fakeDocker {
	t.Helper()
	root := t.TempDir()
	script := `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$INSTALLER_TEST_CALLS"
case "$1" in
	pull) printf '%s\n' "$INSTALLER_TEST_PULL_ERROR" >&2; exit "$INSTALLER_TEST_PULL_EXIT" ;;
	rm) exit 0 ;;
	image) printf '%s\n' "$INSTALLER_TEST_VOLUMES" ;;
	run)
		if [ "$INSTALLER_TEST_TIMEOUT" = true ]; then
			exec sleep 30
		fi
		printf '%s\n' "$INSTALLER_TEST_ANSWER"
		exit "$INSTALLER_TEST_EXIT"
		;;
	*) exit 99 ;;
esac
`
	if err := os.WriteFile(filepath.Join(root, "docker"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	fake := fakeDocker{calls: filepath.Join(root, "calls"), summary: filepath.Join(root, "summary")}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("INSTALLER_TEST_CALLS", fake.calls)
	t.Setenv("INSTALLER_TEST_PULL_ERROR", "")
	t.Setenv("INSTALLER_TEST_PULL_EXIT", "0")
	t.Setenv("INSTALLER_TEST_VOLUMES", "null")
	t.Setenv("INSTALLER_TEST_TIMEOUT", "false")
	t.Setenv("INSTALLER_TEST_ANSWER", goodAnswer)
	t.Setenv("INSTALLER_TEST_EXIT", "0")
	t.Setenv("GITHUB_STEP_SUMMARY", fake.summary)
	return fake
}

func expectFailure(t *testing.T, args []string, timeout time.Duration, reason string) {
	t.Helper()
	if err := run(args, timeout); err == nil || !strings.Contains(err.Error(), reason) {
		t.Fatalf("run %v = %v, want refusal containing %q", args, err, reason)
	}
}

func readFixture(t *testing.T, file string) string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestCodexStopInstallerRejectsUnqualifiedNamedTemplate(t *testing.T) {
	for _, tc := range []struct {
		name, answer, reason string
	}{
		{"invalid protocol", `{"binary":"agentd","version":"2.116.0","codexStopRecovery":0}`, "invalid agentd stop recovery version answer"},
		{"released but below floor", strings.Replace(goodAnswer, "v2.116.0", "2.115.9", 1), "below the installer minimum"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := installFakeDocker(t)
			t.Setenv("INSTALLER_TEST_ANSWER", tc.answer)
			args := checkFixture(t, string(helmFixture("--codex-remote-stop-hosts=fixture")))
			expectFailure(t, args, probeTimeout, tc.reason)
			if summary := readFixture(t, fake.summary); !strings.Contains(summary, "Result: REFUSED") {
				t.Fatalf("missing refusal evidence: %s", summary)
			}
		})
	}
}

func TestProbeRefusesNonzeroAgentExitDespiteValidAnswer(t *testing.T) {
	installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_EXIT", "2")
	args := checkFixture(t, string(helmFixture("--codex-remote-stop-hosts=fixture")))
	expectFailure(t, args, probeTimeout, "exited 2")
}

func TestProbeRefusesImageDeclaredVolumesBeforeRun(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_VOLUMES", `{"/home/dev":{}}`)
	args := checkFixture(t, string(helmFixture("--codex-remote-stop-hosts=fixture")))
	expectFailure(t, args, probeTimeout, "without declared volumes")
	if calls := readFixture(t, fake.calls); strings.Contains(calls, "\nrun ") {
		t.Fatalf("Docker ran an image declaring volumes: %s", calls)
	}
}

func TestProbeClassifiesTimeoutAndCleansUp(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_TIMEOUT", "true")
	args := checkFixture(t, string(helmFixture("--codex-remote-stop-hosts=fixture")))
	expectFailure(t, args, 500*time.Millisecond, "agentd version probe exceeded 500ms")
	if calls := readFixture(t, fake.calls); !strings.Contains(calls, "\nrm --force --volumes codex-stop-version-") {
		t.Fatalf("missing cleanup after timeout: %s", calls)
	}
}

func TestProbeRefusesUnapprovedDigestOrRepositoryBeforePull(t *testing.T) {
	fake := installFakeDocker(t)
	for _, tc := range []struct{ pin, reason string }{
		{agentRepository + "@sha512:" + strings.Repeat("a", 128), "must be pinned by a sha256 digest"},
		{"ghcr.io/another/dev-env@sha256:" + strings.Repeat("a", 64), "must use " + agentRepository},
	} {
		expectFailure(t, []string{"evidence", tc.pin, "2.116.0", "refuse"}, probeTimeout, tc.reason)
	}
	if _, err := os.Stat(fake.calls); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected Docker calls: %v", err)
	}
}

func TestCodexStopInstallerQualifiesCommandAndBindsEvidenceToDigest(t *testing.T) {
	fake := installFakeDocker(t)
	release := strings.Replace(string(helmFixture("--codex-remote-stop-hosts=fixture")), "args:", "command:", 1)
	args := checkFixture(t, release)
	if err := run(args, probeTimeout); err != nil {
		t.Fatal(err)
	}
	calls := readFixture(t, fake.calls)
	for _, want := range []string{
		"pull " + agentRepository + "@sha256:" + strings.Repeat("a", 64),
		"--network none --read-only", "--memory 256m --pids-limit 64", "/usr/local/bin/agentd",
		"version --format=json",
	} {
		if !strings.Contains(calls, want) {
			t.Errorf("Docker invocations missing %q: %s", want, calls)
		}
	}
	summary := readFixture(t, fake.summary)
	for _, want := range []string{
		"Digest: `sha256:" + strings.Repeat("a", 64) + "`",
		"Version: ` 2.116.0 `", "Reported version: ` v2.116.0 `", "codexStopRecovery: `1`", "Result: QUALIFIED",
	} {
		if !strings.Contains(summary, want) {
			t.Errorf("job summary missing %q: %s", want, summary)
		}
	}
}

func TestVersionSummaryUsesOneCodeSpan(t *testing.T) {
	fake := installFakeDocker(t)
	version := "`[x](https://example.invalid)``"
	t.Setenv("INSTALLER_TEST_ANSWER", strings.Replace(goodAnswer, "v2.116.0", version, 1))
	args := []string{"evidence", fixturePin, "2.116.0", "refuse"}
	if err := run(args, probeTimeout); err != nil {
		t.Fatal(err)
	}
	if summary := readFixture(t, fake.summary); !strings.Contains(summary, "Version: ``` "+version+" ```\n") {
		t.Fatalf("version must be a single literal code span: %s", summary)
	}
}

func TestEvidenceEnforcesExpectedVerdicts(t *testing.T) {
	installFakeDocker(t)
	expectFailure(t, []string{"evidence", fixturePin, "2.116.0", "refuse"}, probeTimeout, "negative evidence image to refuse")
	expectFailure(t, []string{"evidence", fixturePin, "2.116.0", "qualify", "2.117.0"}, probeTimeout, "expected evidence version")
	if err := run([]string{"evidence", fixturePin, "2.116.0", "qualify", "2.116.0"}, probeTimeout); err != nil {
		t.Fatal(err)
	}
	t.Setenv("INSTALLER_TEST_EXIT", "125")
	expectFailure(t, []string{"evidence", fixturePin, "2.116.0", "refuse"}, probeTimeout, "run agentd version probe")
}

func TestCheckRefusesExistingAlternateGeneratorWhenNamingHosts(t *testing.T) {
	fake := installFakeDocker(t)
	root, _ := deployFixture(t)
	path := devEnvPath + "templates/app/kustomization.yaml"
	data := readFixture(t, filepath.Join(root, path))
	writeFixture(t, root, path, strings.Replace(data, "- templates.yaml", "- templates.yaml=alternate.yaml", 1))
	base := commitFixture(t, root)
	writeFixture(t, root, helmPath, string(helmFixture("--codex-remote-stop-hosts=fixture")))
	head := commitFixture(t, root)
	expectFailure(t, []string{"check", base, head, head}, probeTimeout, "cannot resolve the dev-env-templates configMapGenerator")
	if _, err := os.Stat(fake.calls); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected Docker calls: %v", err)
	}
}

func TestCheckRefusesExistingMainAppsOverlayWhenNamingHosts(t *testing.T) {
	fake := installFakeDocker(t)
	root, _ := deployFixture(t)
	writeFixture(t, root, "kubernetes/main/apps/kustomization.yaml", "patches:\n- patch: alternate template ConfigMap\n")
	base := commitFixture(t, root)
	writeFixture(t, root, helmPath, string(helmFixture("--codex-remote-stop-hosts=fixture")))
	head := commitFixture(t, root)
	expectFailure(t, []string{"check", base, head, head}, probeTimeout, "cannot resolve a Kustomize overlay on the main Flux or apps inventory")
	if _, err := os.Stat(fake.calls); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected Docker calls: %v", err)
	}
}

func TestEvidenceReportsPullFailureWithoutLeakingRegistryDetails(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_PULL_ERROR", "Get https://example.invalid/blob?signature=fixture: unexpected EOF")
	t.Setenv("INSTALLER_TEST_PULL_EXIT", "1")
	expectFailure(t, []string{"evidence", fixturePin, "2.116.0", "refuse"}, probeTimeout, "registry connection closed early")
	if summary := readFixture(t, fake.summary); strings.Contains(summary, "signature=fixture") {
		t.Fatalf("unexpected registry detail in summary: %s", summary)
	}
}
