package main

import (
	"context"
	_ "crypto/sha512" // Exercise the SHA-256 gate with a valid alternative digest.
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fixtureMinimum = "2.116.0"

var fixturePin = agentRepository + ":2.116.0@sha256:" + strings.Repeat("a", 64)

func checkFixture(t *testing.T, images ...string) []string {
	t.Helper()
	plan := checkPlan{Verdict: "qualify candidate digests", Minimum: fixtureMinimum, Images: images}
	data, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "effective.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return []string{"check", path}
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
	pull)
		attempt=$(awk '$1 == "pull" { count++ } END { print count }' "$INSTALLER_TEST_CALLS")
		if [ "$attempt" -le "$INSTALLER_TEST_FAILED_PULLS" ]; then
			printf '%s\n' "$INSTALLER_TEST_PULL_ERROR" >&2
			exit 1
		fi
		;;
	rm|rmi) exit 0 ;;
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
	t.Setenv("INSTALLER_TEST_FAILED_PULLS", "0")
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
			args := checkFixture(t, fixturePin)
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
	args := checkFixture(t, fixturePin)
	expectFailure(t, args, probeTimeout, "exited 2")
}

func TestProbeRefusesImageDeclaredVolumesBeforeRun(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_VOLUMES", `{"/home/dev":{}}`)
	args := checkFixture(t, fixturePin)
	expectFailure(t, args, probeTimeout, "without declared volumes")
	if calls := readFixture(t, fake.calls); strings.Contains(calls, "\nrun ") {
		t.Fatalf("Docker ran an image declaring volumes: %s", calls)
	}
}

func TestProbeClassifiesTimeoutAndCleansUp(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_TIMEOUT", "true")
	args := checkFixture(t, fixturePin)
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
	second := agentRepository + "@sha256:" + strings.Repeat("b", 64)
	args := checkFixture(t, fixturePin, second)
	if err := run(args, probeTimeout); err != nil {
		t.Fatal(err)
	}
	calls := readFixture(t, fake.calls)
	for _, want := range []string{
		"pull " + agentRepository + "@sha256:" + strings.Repeat("a", 64),
		"pull " + second,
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

func TestEvidenceReportsPullFailureWithoutLeakingRegistryDetails(t *testing.T) {
	fake := installFakeDocker(t)
	t.Setenv("INSTALLER_TEST_PULL_ERROR", "Get https://example.invalid/blob?signature=fixture: manifest unknown")
	t.Setenv("INSTALLER_TEST_FAILED_PULLS", "1")
	expectFailure(t, []string{"evidence", fixturePin, "2.116.0", "refuse"}, probeTimeout, "registry did not find the pinned manifest")
	if summary := readFixture(t, fake.summary); strings.Contains(summary, "signature=fixture") {
		t.Fatalf("unexpected registry detail in summary: %s", summary)
	}
}

func TestRegistryPullRetriesTransientFailuresOnly(t *testing.T) {
	for _, tc := range []struct {
		name, diagnostic, failures string
		attempts                   int
		wantError                  bool
	}{
		{"connection reset", "read: connection reset by peer", "3", 4, false},
		{"registry 5xx", "received unexpected HTTP status: 500 Internal Server Error", "1", 2, false},
		{"registry timeout", "Get https://example.invalid/token: net/http: TLS handshake timeout", "1", 2, false},
		{"retries exhausted", "unexpected status from GET request: 504 Gateway Timeout", "4", 4, true},
		{"access denied", "denied: timeout contacting registry", "1", 1, true},
		{"disk full", "write layer: no space left on device", "1", 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := installFakeDocker(t)
			t.Setenv("INSTALLER_TEST_PULL_ERROR", tc.diagnostic)
			t.Setenv("INSTALLER_TEST_FAILED_PULLS", tc.failures)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err := pullImage(ctx, fixturePin, time.Millisecond)
			if (err != nil) != tc.wantError || (err != nil && !errors.Is(err, errPullFailed)) {
				t.Fatalf("pullImage returned %v, want pull error: %t", err, tc.wantError)
			}
			if calls := readFixture(t, fake.calls); calls != strings.Repeat("pull "+fixturePin+"\n", tc.attempts) {
				t.Fatalf("wanted %d pulls of the exact image, got:\n%s", tc.attempts, calls)
			}
		})
	}
}

func TestCandidateDispatchReturnsPullErrorAndRecordsItAsError(t *testing.T) {
	fake := installFakeDocker(t)
	digest := "sha256:" + strings.Repeat("c", 64)
	t.Setenv("INSTALLER_TEST_PULL_ERROR", "manifest unknown")
	t.Setenv("INSTALLER_TEST_FAILED_PULLS", "1")
	err := run([]string{"candidate", digest, fixtureMinimum}, probeTimeout)
	if !errors.Is(err, errPullFailed) {
		t.Fatalf("candidate dispatch returned %v, want a pull error", err)
	}
	if summary := readFixture(t, fake.summary); !strings.Contains(summary, "Result: ERROR (pull failed)\n") {
		t.Fatalf("candidate dispatch did not record the pull error: %s", summary)
	}
	if calls := readFixture(t, fake.calls); calls != "pull "+agentRepository+"@"+digest+"\n" {
		t.Fatalf("candidate dispatch proceeded after its pull failed: %s", calls)
	}
}

func TestCandidateDispatchProbesExactlyOneDigestAndRecordsEitherVerdict(t *testing.T) {
	digest := "sha256:" + strings.Repeat("c", 64)
	image := agentRepository + "@" + digest
	for _, tc := range []struct{ answer, verdict string }{
		{goodAnswer, "QUALIFIED"},
		{strings.Replace(goodAnswer, "2.116.0", "2.114.0", 1), "REFUSED"},
	} {
		t.Run(tc.verdict, func(t *testing.T) {
			fake := installFakeDocker(t)
			t.Setenv("INSTALLER_TEST_ANSWER", tc.answer)
			if err := run([]string{"candidate", digest, fixtureMinimum}, time.Second); err != nil {
				t.Fatal(err)
			}
			calls := strings.Split(strings.TrimSpace(readFixture(t, fake.calls)), "\n")
			if len(calls) != 5 || calls[0] != "pull "+image ||
				!strings.HasPrefix(calls[3], "rm --force --volumes ") || calls[4] != "rmi "+image {
				t.Fatalf("unexpected Docker calls: %q", calls)
			}
			summary := readFixture(t, fake.summary)
			if !strings.Contains(summary, "- Result: "+tc.verdict) ||
				!strings.Contains(summary, "- Digest: `"+digest+"`") {
				t.Fatalf("digest and verdict missing from summary: %s", summary)
			}
		})
	}
}

func TestCandidateDispatchRejectsRepositoryTagAndBadDigestsBeforePull(t *testing.T) {
	fake := installFakeDocker(t)
	for _, raw := range []string{fixturePin, "2.116.0", strings.Repeat("a", 64),
		"sha256:" + strings.Repeat("A", 64), "sha256:" + strings.Repeat("a", 63),
		"sha512:" + strings.Repeat("a", 128)} {
		expectFailure(t, []string{"candidate", raw, fixtureMinimum}, time.Second, "candidate_digest requires sha256")
	}
	if _, err := os.Stat(fake.calls); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Docker was called with invalid digest input: %v", err)
	}
}
