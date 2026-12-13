package main

import (
	"bytes"
	_ "crypto/sha256" // Register SHA-256 for OCI reference validation.
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/distribution/reference"
	"github.com/opencontainers/go-digest"
	"go.yaml.in/yaml/v3"
)

const (
	stopFlag        = "codex-remote-stop-hosts"
	agentRepository = "ghcr.io/thaynes43/dev-env"
)

type container struct {
	Command []string `yaml:"command"`
	Args    []string `yaml:"args"`
}

type helmRelease struct {
	Spec struct {
		Chart    *yaml.Node `yaml:"chart"`
		ChartRef struct {
			Kind      string `yaml:"kind"`
			Name      string `yaml:"name"`
			Namespace string `yaml:"namespace"`
		} `yaml:"chartRef"`
		KubeConfig      *yaml.Node  `yaml:"kubeConfig"`
		TargetNamespace string      `yaml:"targetNamespace"`
		ValuesFrom      []yaml.Node `yaml:"valuesFrom"`
		PostRenderers   []yaml.Node `yaml:"postRenderers"`
		Values          struct {
			Controllers map[string]struct {
				Containers map[string]container `yaml:"containers"`
			} `yaml:"controllers"`
		} `yaml:"values"`
	} `yaml:"spec"`
}

type operatorFlags struct {
	hosts          string
	templates      []string
	indirectValues bool
	otherChart     bool
}

type templateImages struct {
	Image   string `yaml:"image"`
	Rollout *struct {
		Image string `yaml:"newSessionsOnlyImage"`
	} `yaml:"rollout"`
}

func (t templateImages) rolloutImage() string {
	if t.Rollout != nil {
		return t.Rollout.Image
	}
	return ""
}

func readYAML(data []byte, target any) error {
	reader := yaml.NewDecoder(bytes.NewReader(data))
	if err := reader.Decode(target); err != nil {
		return err
	}
	if err := reader.Decode(new(yaml.Node)); err != io.EOF {
		return errors.New("expected one YAML document")
	}
	return nil
}

// Count scalar mentions to catch flags under an unsupported field or embedded
// in a shell command. yaml.Node excludes source comments.
func countMentions(node *yaml.Node, flag string) int {
	count := strings.Count(node.Value, flag)
	for _, child := range node.Content {
		count += countMentions(child, flag)
	}
	return count
}

func readOperatorFlags(data []byte) (operatorFlags, error) {
	var doc yaml.Node
	if err := readYAML(data, &doc); err != nil {
		return operatorFlags{}, err
	}
	var release helmRelease
	if err := doc.Decode(&release); err != nil {
		return operatorFlags{}, err
	}
	app, ok := release.Spec.Values.Controllers["dev-env-operator"].Containers["app"]
	if !ok {
		return operatorFlags{}, errors.New("missing operator app container")
	}

	spec := release.Spec
	flags := operatorFlags{
		indirectValues: len(spec.ValuesFrom)+len(spec.PostRenderers) != 0,
		otherChart: spec.Chart != nil || spec.KubeConfig != nil || spec.ChartRef.Kind != "OCIRepository" ||
			spec.ChartRef.Name != "app-template" || (spec.ChartRef.Namespace != "" && spec.ChartRef.Namespace != "dev-env-system") ||
			(spec.TargetNamespace != "" && spec.TargetNamespace != "dev-env-system"),
	}
	var seenStop int
	argv := slices.Concat(app.Command, app.Args)
	for index, arg := range argv {
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		name, value, joined := strings.Cut(strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-"), "=")
		switch name {
		case stopFlag, "templates-name", "templates-namespace":
			if !joined {
				if index+1 == len(argv) || strings.HasPrefix(argv[index+1], "-") {
					return operatorFlags{}, fmt.Errorf("operator flag --%s is missing its value", name)
				}
				value = argv[index+1]
			}
			if name == stopFlag {
				seenStop++
				flags.hosts = value
			} else {
				flags.templates = append(flags.templates, name+"="+value)
			}
		}
	}
	if seenStop > 1 {
		return operatorFlags{}, errors.New("operator repeats the Codex remote stop host flag")
	}
	if seenStop != countMentions(&doc, stopFlag) {
		return operatorFlags{}, errors.New("cannot resolve Codex remote stop host flag in operator HelmRelease")
	}
	// This prefix covers both --templates-name and --templates-namespace.
	if countMentions(&doc, "-templates-name") != len(flags.templates) {
		return operatorFlags{}, errors.New("cannot resolve template lookup flags in operator HelmRelease")
	}
	if seenStop != 0 && (!hasSourceFlag(data) || strings.Contains(flags.hosts, "$(")) {
		return operatorFlags{}, errors.New("cannot resolve an encoded or substituted Codex remote stop host flag")
	}
	return flags, nil
}

func hasSourceFlag(data []byte) bool {
	for _, line := range bytes.Split(data, []byte("\n")) {
		if !bytes.HasPrefix(bytes.TrimSpace(line), []byte("#")) && bytes.Contains(line, []byte(stopFlag)) {
			return true
		}
	}
	return false
}

// immutableImage strips the display tag before Docker resolves the reference.
func immutableImage(pin string) (reference.Canonical, error) {
	named, err := reference.ParseNormalizedNamed(pin)
	if err != nil {
		return nil, errors.New("agent image must be a valid digest-pinned reference")
	}
	if named.Name() != agentRepository {
		return nil, fmt.Errorf("agent image must use %s", agentRepository)
	}
	pinned, ok := named.(reference.Digested)
	if !ok || pinned.Digest().Algorithm() != digest.SHA256 {
		return nil, errors.New("agent image must be pinned by a sha256 digest")
	}
	return reference.WithDigest(reference.TrimNamed(named), pinned.Digest())
}

func comparableImage(pin string) string {
	if image, err := immutableImage(pin); err == nil {
		return image.String()
	}
	return pin
}

func candidateImage(images templateImages) (reference.Canonical, error) {
	candidate, err := immutableImage(images.Image)
	if err != nil {
		return nil, err
	}
	// The operator rejects any rollout override that differs from image.
	if images.Rollout != nil && images.rolloutImage() != images.Image {
		return nil, errors.New("rollout.newSessionsOnlyImage must equal image or the rollout must be removed")
	}
	return candidate, nil
}

type deploymentFiles struct {
	release, templates []byte
}

type deployment struct {
	operatorFlags
	templateImages
}

func readDeployment(files deploymentFiles) (deployment, error) {
	flags, err := readOperatorFlags(files.release)
	if err != nil {
		return deployment{}, err
	}
	var images templateImages
	if err := readYAML(files.templates, &images); err != nil {
		return deployment{}, err
	}
	return deployment{flags, images}, nil
}

func (d deployment) pins() [2]string {
	return [2]string{comparableImage(d.Image), comparableImage(d.rolloutImage())}
}

type checkPlan struct {
	Applicable     bool     `json:"applicable"`
	Minimum        string   `json:"minimum"`
	MinimumChanged bool     `json:"minimum_changed"`
	Wiring         []string `json:"wiring"`
}

func detect(base, head, merged deploymentFiles, plan checkPlan) (reference.Canonical, error) {
	before, err := readDeployment(base)
	if err != nil {
		return nil, fmt.Errorf("base deployment: %w", err)
	}
	proposed, err := readDeployment(head)
	if err != nil {
		return nil, fmt.Errorf("PR head deployment: %w", err)
	}
	effective, err := readDeployment(merged)
	if err != nil {
		return nil, fmt.Errorf("merged deployment: %w", err)
	}
	newHosts := effective.hosts != "" && effective.hosts != before.hosts
	pinChanged := effective.pins() != before.pins()
	templateSelectionChanged := !slices.Equal(effective.templates, before.templates)
	if plan.MinimumChanged && (newHosts || pinChanged || templateSelectionChanged) {
		return nil, errors.New("change the installer minimum separately from naming hosts or changing the agent template image")
	}

	if effective.indirectValues || proposed.indirectValues {
		return nil, errors.New("cannot resolve indirect operator Helm values or post renderers")
	}
	if before.hosts == "" && proposed.hosts == "" && effective.hosts == "" {
		return nil, nil
	}
	if len(plan.Wiring) != 0 {
		return nil, fmt.Errorf("cannot resolve Codex stop installer wiring change: %s", plan.Wiring[0])
	}
	for _, d := range []deployment{before, proposed, effective} {
		if len(d.templates) != 0 || d.indirectValues || d.otherChart {
			return nil, errors.New("cannot resolve Codex stop installer with template lookup overrides, indirect Helm values or an alternate chart")
		}
	}
	if effective.hosts == "" && proposed.hosts == "" {
		return nil, nil
	}
	if !newHosts && !pinChanged {
		return nil, nil
	}

	deployed, err := candidateImage(effective.templateImages)
	if err != nil {
		return nil, err
	}
	// An intervening main update must not substitute a different image from
	// the exact PR head digest that J44 qualifies.
	probed, err := candidateImage(proposed.templateImages)
	if err != nil {
		return nil, fmt.Errorf("PR head agent templates: %w", err)
	}
	if probed.String() != deployed.String() {
		return nil, errors.New("merge would deploy a different agent image digest from the PR head; update the PR from main")
	}
	return probed, nil
}
