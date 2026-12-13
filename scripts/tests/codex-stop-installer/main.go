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
	"strings"
	"time"

	"github.com/distribution/reference"
)

const (
	helmPath      = devEnvPath + "operator/app/helmrelease.yaml"
	templatesPath = devEnvPath + "templates/app/templates.yaml"
	probeTimeout  = 15 * time.Second
)

func gitFile(rev, path string) ([]byte, error) {
	data, err := exec.Command("git", "show", "--end-of-options", rev+":"+path).Output()
	if err != nil {
		return nil, fmt.Errorf("read %s at %s: %w", path, rev, err)
	}
	return data, nil
}

func deploymentAt(rev string) (deploymentFiles, error) {
	release, err := gitFile(rev, helmPath)
	if err != nil {
		return deploymentFiles{}, err
	}
	templates, err := gitFile(rev, templatesPath)
	return deploymentFiles{release: release, templates: templates}, err
}

func prCandidate(base, head, merged string, plan checkPlan) (reference.Canonical, error) {
	before, err := deploymentAt(base)
	if err != nil {
		return nil, err
	}
	proposed, err := deploymentAt(head)
	if err != nil {
		return nil, err
	}
	effective, err := deploymentAt(merged)
	if err != nil {
		return nil, err
	}
	image, err := detect(before, proposed, effective, plan)
	if err != nil || image == nil {
		return image, err
	}
	for _, rev := range []string{head, merged} {
		if err := verifyWiring(rev); err != nil {
			return nil, fmt.Errorf("resolve template inputs at %s: %w", rev, err)
		}
	}
	return image, nil
}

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

func (out *pullDiagnostic) reason() string {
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
		{"429", "registry rate limit"},
		{"unexpected eof", "registry connection closed early"},
		{"timeout", "registry connection timed out"},
		{"connection reset", "registry connection was reset"},
		{"502 bad gateway", "registry returned Bad Gateway"},
		{"503 service unavailable", "registry service unavailable"},
	} {
		if strings.Contains(message, cause.text) {
			return cause.reason
		}
	}
	return "Docker pull failed"
}

// probe returns the decoded answer, a qualification refusal, or a runner error.
// Runner failures cannot satisfy a dry evidence expectation.
func probe(image reference.Canonical, timeout time.Duration) (answer versionAnswer, refusal, runnerError error) {
	pullCtx, cancelPull := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancelPull()
	var diagnostic pullDiagnostic
	pull := exec.CommandContext(pullCtx, "docker", "pull", image.String())
	pull.Stderr = &diagnostic
	if err := pull.Run(); err != nil {
		return answer, nil, fmt.Errorf("pull %s: %s: %w", image, diagnostic.reason(), err)
	}
	volumes, err := exec.CommandContext(pullCtx, "docker", "image", "inspect",
		"--format", "{{json .Config.Volumes}}", image.String()).Output()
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
		image.String(), "version", "--format=json")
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

func recordEvidence(image reference.Canonical, answer versionAnswer, minimum string, failure error) error {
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
	if failure != nil {
		verdict = "REFUSED (" + failure.Error() + ")"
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
	err := recordEvidence(image, answer, minimum, errors.Join(runnerError, refusal))
	return refusal, errors.Join(runnerError, err)
}

func check(base, head, merged string, timeout time.Duration) error {
	cmd := exec.Command("python3", "preflight.py", "plan", base, head, merged)
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("classify installer inputs: %w", err)
	}
	var plan checkPlan
	if err := json.Unmarshal(data, &plan); err != nil {
		return err
	}
	if !plan.Applicable {
		fmt.Println("Codex stop installer: not applicable (fast path)")
		return nil
	}
	image, err := prCandidate(base, head, merged, plan)
	if err != nil {
		return err
	}
	if image == nil {
		fmt.Println("Codex stop installer: not applicable")
		return nil
	}
	refusal, runnerError := qualify(image, plan.Minimum, "", timeout)
	return errors.Join(runnerError, refusal)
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

func run(args []string, timeout time.Duration) error {
	switch {
	case len(args) == 4 && args[0] == "check":
		return check(args[1], args[2], args[3], timeout)
	case len(args) == 5 && args[0] == "evidence" && args[3] == "qualify" && stableSemver.MatchString(args[4]):
		return evidence(args[1], args[2], args[3], args[4], timeout)
	case len(args) == 4 && args[0] == "evidence" && args[3] == "refuse":
		return evidence(args[1], args[2], args[3], "", timeout)
	default:
		return errors.New("usage: codex-stop-installer check BASE HEAD MERGE or evidence IMAGE MINIMUM qualify VERSION or evidence IMAGE MINIMUM refuse")
	}
}

func main() {
	if err := run(os.Args[1:], probeTimeout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
