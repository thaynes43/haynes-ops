package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/distribution/reference"
	"github.com/opencontainers/go-digest"
)

const probeTimeout = 15 * time.Second

var (
	errPullFailed       = errors.New("pull failed")
	registryServerError = regexp.MustCompile(`(?m)(?:\b(?:status(?: code)?[ :]+|http/[0-9.]+[ \t]+)5[0-9]{2}\b|(?:^|:[ \t]*)5[0-9]{2}(?:[ \t][^\r\n]*)?\r?$)`)
)

type probeOutput struct {
	buf      bytes.Buffer
	overflow bool
	cancel   context.CancelFunc
}

func (out *probeOutput) Write(data []byte) (int, error) {
	if out.buf.Len()+len(data) > maxVersionOutput {
		out.overflow = true
		out.cancel()
		return 0, errors.New("agentd version stdout exceeds 4 KiB")
	}
	return out.buf.Write(data)
}

// Drain Docker stderr without retaining progress or error details that can
// include temporary registry URLs.
type pullDiagnostic struct {
	prefix bytes.Buffer
}

func (out *pullDiagnostic) Write(data []byte) (int, error) {
	keep := min(len(data), maxVersionOutput-out.prefix.Len())
	_, _ = out.prefix.Write(data[:keep])
	return len(data), nil
}

func (out *pullDiagnostic) failure(deadline error) (reason string, transient bool) {
	message := strings.ToLower(out.prefix.String())
	for _, cause := range []struct{ text, reason string }{
		{"denied", "registry access denied"},
		{"unauthorized", "registry access denied"},
		{"forbidden", "registry access denied"},
		{"no space left on device", "runner disk is full"},
		{"disk quota exceeded", "runner disk quota exceeded"},
		{"manifest unknown", "registry did not find the pinned manifest"},
		{"not found", "registry did not find the pinned manifest or a layer"},
		{"too many requests", "registry rate limit"},
	} {
		if strings.Contains(message, cause.text) {
			return cause.reason, false
		}
	}
	if errors.Is(deadline, context.DeadlineExceeded) {
		return "Docker pull timed out", true
	}
	for _, cause := range []struct{ text, reason string }{
		{"unexpected eof", "registry connection closed early"},
		{"timeout", "registry connection timed out"},
		{"context deadline exceeded", "registry connection timed out"},
		{"connection reset", "registry connection was reset"},
	} {
		if strings.Contains(message, cause.text) {
			return cause.reason, true
		}
	}
	if registryServerError.MatchString(message) {
		return "registry returned HTTP 5xx", true
	}
	return "Docker pull failed", false
}

func pullImage(ctx context.Context, imageRef string, backoff time.Duration) error {
	const maxRetries = 3
	for attempt := 0; ; attempt++ {
		// A hung pull must leave time for another attempt within the overall budget.
		attemptCtx, cancel := context.WithTimeout(ctx, 4*time.Minute)
		var diagnostic pullDiagnostic
		pull := exec.CommandContext(attemptCtx, "docker", "pull", imageRef)
		pull.Stderr = &diagnostic
		err := pull.Run()
		deadline := attemptCtx.Err()
		cancel()
		if err == nil {
			return nil
		}
		reason, transient := diagnostic.failure(deadline)
		failure := fmt.Errorf("%w for %s: %s: %w", errPullFailed, imageRef, reason, err)
		if !transient || attempt == maxRetries || ctx.Err() != nil {
			return failure
		}
		fmt.Printf("Pull %s: %s (retry %d/%d in %s)\n", imageRef, reason, attempt+1, maxRetries, backoff)
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.Join(failure, ctx.Err())
		case <-timer.C:
			backoff *= 2
		}
	}
}

// probe returns the decoded answer, a qualification refusal, or a runner error.
// Runner failures cannot satisfy a dry evidence expectation.
func probe(image reference.Canonical, timeout time.Duration) (answer versionAnswer, refusal, runnerError error) {
	imageRef := image.String()
	pullCtx, cancelPull := context.WithTimeout(context.Background(), 8*time.Minute)
	err := pullImage(pullCtx, imageRef, time.Second)
	cancelPull()
	if err != nil {
		return answer, nil, err
	}
	// Remove the image after container cleanup, including on probe refusal.
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := exec.CommandContext(ctx, "docker", "rmi", imageRef).Run(); err != nil {
			runnerError = errors.Join(runnerError, fmt.Errorf("remove probed image %s: %w", imageRef, err))
		}
	}()
	inspectCtx, cancelInspect := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancelInspect()
	volumes, err := exec.CommandContext(inspectCtx, "docker", "image", "inspect",
		"--format", "{{json .Config.Volumes}}", imageRef).Output()
	if err != nil {
		return answer, nil, fmt.Errorf("inspect agent image volumes: %w", err)
	}
	var declared map[string]json.RawMessage
	if err := json.Unmarshal(volumes, &declared); err != nil || len(declared) != 0 {
		return answer, nil, errors.New("agent image must support probing without declared volumes")
	}

	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return answer, nil, err
	}
	name := "codex-stop-version-" + hex.EncodeToString(nonce[:])
	// Killing the Docker CLI on deadline/overflow may leave its container behind.
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = exec.CommandContext(ctx, "docker", "rm", "--force", "--volumes", name).Run()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out := &probeOutput{cancel: cancel}
	cmd := exec.CommandContext(ctx, "docker", "run", "--rm", "--network", "none", "--read-only",
		"--name", name, "--pull", "never", "--log-driver", "none", "--cap-drop", "ALL",
		"--memory", "256m", "--pids-limit", "64",
		"--security-opt", "no-new-privileges", "--entrypoint", "/usr/local/bin/agentd",
		imageRef, "version", "--format=json")
	cmd.Stdout = out
	err = cmd.Run()
	switch {
	case out.overflow:
		return answer, errors.New("agentd version stdout exceeds 4 KiB"), nil
	case ctx.Err() == context.DeadlineExceeded:
		return answer, fmt.Errorf("agentd version probe exceeded %s", timeout), nil
	case err != nil:
		var exit *exec.ExitError
		// Docker reserves 125-127 for runner/start failures.
		if errors.As(err, &exit) && exit.ExitCode() > 0 && exit.ExitCode() < 125 {
			return answer, fmt.Errorf("agentd version --format=json exited %d", exit.ExitCode()), nil
		}
		return answer, nil, fmt.Errorf("run agentd version probe: %w", err)
	}
	answer, refusal = parseVersion(out.buf.Bytes())
	return answer, refusal, nil
}

func versionCode(version string) string {
	delimiter := "`"
	for strings.Contains(version, delimiter) {
		delimiter += "`"
	}
	return delimiter + " " + version + " " + delimiter
}

func recordEvidence(image reference.Canonical, answer versionAnswer, minimum string, refusal, runnerError error) error {
	version, capability := "unavailable", "unverified"
	reported := ""
	if answer.Version != "" {
		version, capability = answer.Version, fmt.Sprint(answer.Recovery)
		if stableSemver.MatchString(version) {
			version = strings.TrimPrefix(version, "v")
		}
		if version != answer.Version {
			reported = "- Reported version: " + versionCode(answer.Version) + "\n"
		}
	}
	if minimum == "" {
		minimum = "unset"
	}
	verdict := "QUALIFIED"
	switch {
	case errors.Is(runnerError, errPullFailed):
		verdict = "ERROR (pull failed)"
	case runnerError != nil:
		verdict = "ERROR (" + runnerError.Error() + ")"
	case refusal != nil:
		verdict = "REFUSED (" + refusal.Error() + ")"
	}

	fmt.Printf("%s version=%s codexStopRecovery=%s minimum=%s: %s\n", image, version, capability, minimum, verdict)
	path := os.Getenv("GITHUB_STEP_SUMMARY")
	if path == "" {
		return nil
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(file, "## Codex stop installer evidence\n\n"+
		"- Image: `%s`\n- Digest: `%s`\n- Version: %s\n%s"+
		"- codexStopRecovery: `%s`\n- Installer minimum: `%s`\n- Result: %s\n",
		image, image.Digest(), versionCode(version), reported, capability, minimum, verdict)
	return errors.Join(err, file.Close())
}

func qualify(image reference.Canonical, minimum, expectedVersion string, timeout time.Duration) (refusal, runnerError error) {
	answer, refusal, runnerError := probe(image, timeout)
	if runnerError == nil && refusal == nil {
		refusal = meetsMinimum(answer, minimum)
		if refusal == nil && expectedVersion != "" &&
			strings.TrimPrefix(answer.Version, "v") != strings.TrimPrefix(expectedVersion, "v") {
			refusal = errors.New("agentd version does not match the expected evidence version")
		}
	}
	err := recordEvidence(image, answer, minimum, refusal, runnerError)
	return refusal, errors.Join(runnerError, err)
}

type checkPlan struct {
	Verdict string   `json:"verdict"`
	Images  []string `json:"images"`
	Minimum string   `json:"minimum"`
}

func check(path string, timeout time.Duration) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var plan checkPlan
	if err := json.Unmarshal(data, &plan); err != nil {
		return err
	}
	if plan.Verdict == "" || (len(plan.Images) != 0 && !stableSemver.MatchString(plan.Minimum)) {
		return errors.New("effective state requires a verdict and a released installer minimum for qualification")
	}
	fmt.Println("Codex stop installer: " + plan.Verdict)
	var refusals error
	for _, pin := range plan.Images {
		image, err := immutableImage(pin)
		if err != nil {
			return errors.Join(refusals, err)
		}
		refusal, runnerError := qualify(image, plan.Minimum, "", timeout)
		if runnerError != nil {
			return errors.Join(refusals, runnerError)
		}
		refusals = errors.Join(refusals, refusal)
	}
	return refusals
}

func evidence(pin, minimum, want, expectedVersion string, timeout time.Duration) error {
	image, err := immutableImage(pin)
	if err != nil {
		return err
	}
	if !stableSemver.MatchString(minimum) {
		return errors.New("evidence requires a released installer minimum")
	}
	refusal, runnerError := qualify(image, minimum, expectedVersion, timeout)
	if runnerError != nil {
		return runnerError
	}
	if want == "qualify" {
		return refusal
	}
	if refusal == nil {
		return errors.New("expected the negative evidence image to refuse")
	}
	return nil
}

func candidate(rawDigest, minimum string, timeout time.Duration) error {
	pin, err := digest.Parse(rawDigest)
	if err != nil || pin.Algorithm() != digest.SHA256 {
		return errors.New("candidate_digest requires sha256 followed by 64 lowercase hexadecimal digits")
	}
	if !stableSemver.MatchString(minimum) {
		return errors.New("evidence requires a released installer minimum")
	}
	image, err := immutableImage(agentRepository + "@" + pin.String())
	if err != nil {
		return err
	}
	_, runnerError := qualify(image, minimum, "", timeout)
	return runnerError
}

func run(args []string, timeout time.Duration) error {
	switch {
	case len(args) == 2 && args[0] == "check":
		return check(args[1], timeout)
	case len(args) == 3 && args[0] == "candidate":
		return candidate(args[1], args[2], timeout)
	case len(args) == 5 && args[0] == "evidence" && args[3] == "qualify" && stableSemver.MatchString(args[4]):
		return evidence(args[1], args[2], args[3], args[4], timeout)
	case len(args) == 4 && args[0] == "evidence" && args[3] == "refuse":
		return evidence(args[1], args[2], args[3], "", timeout)
	default:
		return errors.New("usage: codex-stop-installer check EFFECTIVE_PLAN or evidence IMAGE MINIMUM qualify VERSION or evidence IMAGE MINIMUM refuse or candidate DIGEST MINIMUM")
	}
}

func main() {
	if err := run(os.Args[1:], probeTimeout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
