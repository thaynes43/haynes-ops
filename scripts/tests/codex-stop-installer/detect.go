package main

import (
	"bytes"
	_ "crypto/sha256" // Register SHA-256 for OCI reference validation.
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/distribution/reference"
	"github.com/opencontainers/go-digest"
	"go.yaml.in/yaml/v3"
)

const stopFlag = "codex-remote-stop-hosts"

type container struct {
	Args []string `yaml:"args"`
}

type helmRelease struct {
	Spec struct {
		Values struct {
			Controllers map[string]struct {
				Containers map[string]container `yaml:"containers"`
			} `yaml:"controllers"`
		} `yaml:"values"`
	} `yaml:"spec"`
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

func stopHosts(data []byte) (string, error) {
	var release helmRelease
	if err := readYAML(data, &release); err != nil {
		return "", err
	}
	app, ok := release.Spec.Values.Controllers["dev-env-operator"].Containers["app"]
	if !ok {
		return "", errors.New("missing operator app container")
	}

	var hosts string
	seen := false
	for index, arg := range app.Args {
		flag, ok := strings.CutPrefix(arg, "-")
		if !ok {
			continue
		}
		flag = strings.TrimPrefix(flag, "-")
		name, value, joined := strings.Cut(flag, "=")
		if name != stopFlag {
			continue
		}
		if seen {
			return "", errors.New("operator repeats the Codex remote stop host flag")
		}
		if !joined {
			if index+1 == len(app.Args) {
				return "", errors.New("Codex remote stop host flag is missing its value")
			}
			value = app.Args[index+1]
		}
		hosts, seen = value, true
	}
	return hosts, nil
}

// immutableImage strips the display tag before Docker resolves the reference.
func immutableImage(pin string) (reference.Canonical, error) {
	named, err := reference.ParseNormalizedNamed(pin)
	if err != nil {
		return nil, errors.New("agent image must be a valid digest-pinned reference")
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

func detect(baseRelease, headRelease, baseTemplates, headTemplates []byte) (reference.Canonical, error) {
	if bytes.Equal(baseRelease, headRelease) && bytes.Equal(baseTemplates, headTemplates) {
		return nil, nil
	}

	headHosts, err := stopHosts(headRelease)
	if err != nil {
		return nil, fmt.Errorf("PR operator HelmRelease: %w", err)
	}
	if headHosts == "" {
		return nil, nil
	}
	baseHosts, err := stopHosts(baseRelease)
	if err != nil {
		return nil, fmt.Errorf("base operator HelmRelease: %w", err)
	}
	var head, base templateImages
	if err := readYAML(headTemplates, &head); err != nil {
		return nil, fmt.Errorf("PR agent templates: %w", err)
	}
	if headHosts == baseHosts {
		if err := readYAML(baseTemplates, &base); err != nil {
			return nil, fmt.Errorf("base agent templates: %w", err)
		}
		if comparableImage(head.Image) == comparableImage(base.Image) &&
			comparableImage(head.rolloutImage()) == comparableImage(base.rolloutImage()) {
			return nil, nil
		}
	}
	return candidateImage(head)
}
