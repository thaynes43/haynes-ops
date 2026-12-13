package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"os"
	"os/exec"
	"time"

	"github.com/distribution/reference"
)

const (
	helmPath      = "kubernetes/main/apps/dev-env-system/operator/app/helmrelease.yaml"
	templatesPath = "kubernetes/main/apps/dev-env-system/templates/app/templates.yaml"
	minimumPath   = ".github/codex-stop-installer-minimum.json"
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

func prCandidate(base, head, merged string) (reference.Canonical, error) {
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
	return detect(before, proposed, effective)
}

func dryCandidate(base string) (reference.Canonical, error) {
	data, err := gitFile(base, templatesPath)
	if err != nil {
		return nil, err
	}
	return candidateFromYAML(data)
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

// probe returns the decoded answer, a qualification refusal, or a runner error.
// Evidence-only mode tolerates a refusal from the actual probe.
func probe(image reference.Canonical) (answer versionAnswer, refusal, runnerError error) {
	pullCtx, cancelPull := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancelPull()
	if err := exec.CommandContext(pullCtx, "docker", "pull", image.String()).Run(); err != nil {
		return answer, nil, fmt.Errorf("pull %s: %w", image, err)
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

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out := &probeOutput{cancel: cancel}
	cmd := exec.CommandContext(ctx, "docker", "run", "--rm", "--network", "none", "--read-only",
		"--name", name, "--pull", "never", "--log-driver", "none", "--cap-drop", "ALL",
		"--security-opt", "no-new-privileges", "--entrypoint", "/usr/local/bin/agentd",
		image.String(), "version", "--format=json")
	cmd.Stdout = out
	err = cmd.Run()
	switch {
	case out.overflow:
		return answer, errors.New("agentd version stdout exceeds 4 KiB"), nil
	case ctx.Err() == context.DeadlineExceeded:
		return answer, errors.New("agentd version probe exceeded 15 seconds"), nil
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

func recordEvidence(image reference.Canonical, answer versionAnswer, minimum string, failure error) error {
	version, capability := "unavailable", "unverified"
	if answer.Version != "" {
		version, capability = answer.Version, fmt.Sprint(answer.Recovery)
	}
	if minimum == "" {
		minimum = "unset"
	}
	verdict := "qualified"
	if failure != nil {
		verdict = "refused (" + failure.Error() + ")"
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
		"- Image: `%s`\n- Digest: `%s`\n- Version: <code>%s</code>\n"+
		"- codexStopRecovery: `%s`\n- Installer minimum: `%s`\n- Result: %s\n",
		image, image.Digest(), html.EscapeString(version), capability, minimum, verdict)
	return errors.Join(err, file.Close())
}

func run(args []string) error {
	var image reference.Canonical
	var err error
	var minimumRev string
	switch {
	case len(args) == 4 && args[0] == "check":
		image, err = prCandidate(args[1], args[2], args[3])
		minimumRev = args[3]
	case len(args) == 3 && args[0] == "evidence":
		image, err = dryCandidate(args[1])
		minimumRev = args[2]
	default:
		return errors.New("usage: codex-stop-installer check BASE_SHA HEAD_SHA MERGE_SHA or evidence BASE_SHA MERGE_SHA")
	}
	if err != nil {
		return err
	}
	if image == nil {
		fmt.Println("Codex stop installer: not applicable")
		return nil
	}

	data, err := gitFile(minimumRev, minimumPath)
	if err != nil {
		return err
	}
	var config struct {
		Minimum string `json:"minimum"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return err
	}
	if config.Minimum != "" && !stableSemver.MatchString(config.Minimum) {
		return errors.New("installer minimum must be a released semver")
	}
	answer, refusal, runnerError := probe(image)
	if runnerError == nil && refusal == nil {
		refusal = meetsMinimum(answer, config.Minimum)
	}
	if err := recordEvidence(image, answer, config.Minimum, errors.Join(runnerError, refusal)); err != nil {
		return err
	}
	if args[0] == "evidence" {
		return runnerError
	}
	return errors.Join(runnerError, refusal)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
