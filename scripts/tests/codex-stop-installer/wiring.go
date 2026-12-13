package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"
)

const (
	devEnvPath = "kubernetes/main/apps/dev-env-system/"
	chartPath  = "kubernetes/shared/components/common/repos/app-template/"
)

type generator struct {
	Name  string         `yaml:"name"`
	Files []string       `yaml:"files"`
	Extra map[string]any `yaml:",inline"`
}

type localKustomization struct {
	Namespace  string      `yaml:"namespace"`
	Resources  []string    `yaml:"resources"`
	Components []string    `yaml:"components"`
	Generators []generator `yaml:"configMapGenerator"`
	Options    struct {
		DisableHash bool           `yaml:"disableNameSuffixHash"`
		Extra       map[string]any `yaml:",inline"`
	} `yaml:"generatorOptions"`
	Extra map[string]any `yaml:",inline"`
}

func localWiring(rev, file string) (localKustomization, error) {
	var config localKustomization
	data, err := gitFile(rev, file)
	if err != nil {
		return config, err
	}
	if err := readYAML(data, &config); err != nil {
		return config, err
	}
	delete(config.Extra, "apiVersion")
	delete(config.Extra, "kind")
	if len(config.Extra) != 0 || len(config.Options.Extra) != 0 {
		return config, fmt.Errorf("cannot resolve Kustomize transformations in %s", file)
	}
	return config, nil
}

type fluxStage struct {
	Kind     string `yaml:"kind"`
	Metadata struct {
		Name      string `yaml:"name"`
		Namespace string `yaml:"namespace"`
	} `yaml:"metadata"`
	Spec struct {
		Path            string `yaml:"path"`
		TargetNamespace string `yaml:"targetNamespace"`
		SourceRef       struct {
			Kind      string         `yaml:"kind"`
			Name      string         `yaml:"name"`
			Namespace string         `yaml:"namespace"`
			Extra     map[string]any `yaml:",inline"`
		} `yaml:"sourceRef"`
		Extra map[string]any `yaml:",inline"`
	} `yaml:"spec"`
}

func (stage fluxStage) verify(file, name, namespace, sourcePath string) error {
	for _, key := range []string{"interval", "retryInterval", "timeout", "commonMetadata", "dependsOn", "prune", "wait"} {
		delete(stage.Spec.Extra, key)
	}
	if stage.Kind != "Kustomization" || stage.Metadata.Name != name || stage.Metadata.Namespace != namespace ||
		stage.Spec.Path != "./"+sourcePath ||
		(stage.Spec.TargetNamespace != "" && stage.Spec.TargetNamespace != namespace) ||
		stage.Spec.SourceRef.Kind != "GitRepository" || stage.Spec.SourceRef.Name != "haynes-ops" ||
		(stage.Spec.SourceRef.Namespace != "" && stage.Spec.SourceRef.Namespace != "flux-system") ||
		len(stage.Spec.SourceRef.Extra) != 0 || len(stage.Spec.Extra) != 0 {
		return fmt.Errorf("cannot resolve Flux source or transformations in %s", file)
	}
	return nil
}

func fluxWiring(rev, file, name, namespace, sourcePath string) error {
	data, err := gitFile(rev, file)
	if err != nil {
		return err
	}
	var stage fluxStage
	if err := readYAML(data, &stage); err != nil {
		return err
	}
	return stage.verify(file, name, namespace, sourcePath)
}

func verifyClusterWiring(rev string) error {
	// Flux generates these two inventories. A checked-in root Kustomization
	// could transform either child Flux stage before its app is built.
	args := []string{"ls-tree", "--full-tree", "--name-only", rev, "--"}
	for _, dir := range []string{"kubernetes/main/apps/", "kubernetes/main/flux/"} {
		for _, name := range []string{"kustomization.yaml", "kustomization.yml", "Kustomization"} {
			args = append(args, dir+name)
		}
	}
	overlays, err := exec.Command("git", args...).Output()
	if err != nil {
		return err
	}
	if len(overlays) != 0 {
		return errors.New("cannot resolve a Kustomize overlay on the main Flux or apps inventory")
	}
	const fluxPath = "kubernetes/main/flux/"
	if err := fluxWiring(rev, fluxPath+"apps.yaml", "cluster-apps", "flux-system", "kubernetes/main/apps"); err != nil {
		return err
	}
	config, err := localWiring(rev, fluxPath+"config/kustomization.yaml")
	if err != nil {
		return err
	}
	if !slices.Equal(config.Resources, []string{"./flux.yaml", "./cluster.yaml"}) || config.Namespace != "" ||
		len(config.Components) != 0 || len(config.Generators) != 0 {
		return errors.New("cannot resolve the main Flux bootstrap wiring")
	}

	file := fluxPath + "config/cluster.yaml"
	data, err := gitFile(rev, file)
	if err != nil {
		return err
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	var source struct {
		Kind     string `yaml:"kind"`
		Metadata struct {
			Name      string `yaml:"name"`
			Namespace string `yaml:"namespace"`
		} `yaml:"metadata"`
		Spec struct {
			URL string            `yaml:"url"`
			Ref map[string]string `yaml:"ref"`
		} `yaml:"spec"`
	}
	if err := decoder.Decode(&source); err != nil {
		return err
	}
	if source.Kind != "GitRepository" || source.Metadata.Name != "haynes-ops" ||
		source.Metadata.Namespace != "flux-system" || source.Spec.URL != "https://github.com/thaynes43/haynes-ops" ||
		len(source.Spec.Ref) != 1 || source.Spec.Ref["branch"] != "main" {
		return errors.New("cannot resolve the main Flux GitRepository source")
	}
	var stage fluxStage
	if err := decoder.Decode(&stage); err != nil {
		return err
	}
	if err := decoder.Decode(new(yaml.Node)); err != io.EOF {
		return errors.New("expected one main Cluster Kustomization after the GitRepository")
	}
	// The cluster stage substitutes settings and decrypts SOPS manifests.
	// The downstream cluster-apps and dev-env stages use direct Git inputs.
	delete(stage.Spec.Extra, "decryption")
	delete(stage.Spec.Extra, "postBuild")
	return stage.verify(file, "cluster", "flux-system", "kubernetes/main/flux")
}

func verifyWiring(rev string) error {
	// Confirm the supported direct wiring even if an overlay was introduced
	// earlier, while there were no names to qualify.
	if err := verifyClusterWiring(rev); err != nil {
		return err
	}
	for _, item := range []struct{ app, name string }{
		{"operator", "dev-env-operator"}, {"templates", "dev-env-templates"},
	} {
		if err := fluxWiring(rev, devEnvPath+item.app+"/ks.yaml", item.name, "dev-env-system", devEnvPath+item.app+"/app"); err != nil {
			return err
		}
	}
	root, err := localWiring(rev, devEnvPath+"kustomization.yaml")
	if err != nil {
		return err
	}
	if !slices.Equal(root.Components, []string{"../../../shared/components/common/repos/app-template"}) ||
		!slices.Contains(root.Resources, "./operator/ks.yaml") || !slices.Contains(root.Resources, "./templates/ks.yaml") ||
		root.Namespace != "dev-env-system" || len(root.Generators) != 0 {
		return errors.New("cannot resolve the dev-env-system Kustomization wiring")
	}
	chart, err := localWiring(rev, chartPath+"kustomization.yaml")
	if err != nil {
		return err
	}
	if !slices.Equal(chart.Resources, []string{"./ocirepository.yaml"}) ||
		len(chart.Generators) != 0 || len(chart.Components) != 0 || chart.Namespace != "" {
		return errors.New("cannot resolve the shared app-template Kustomize component")
	}
	chartSource, err := gitFile(rev, chartPath+"ocirepository.yaml")
	if err != nil {
		return err
	}
	var chartRepo struct {
		Kind     string `yaml:"kind"`
		Metadata struct {
			Name string `yaml:"name"`
		} `yaml:"metadata"`
		Spec struct {
			URL string `yaml:"url"`
		} `yaml:"spec"`
	}
	if err := readYAML(chartSource, &chartRepo); err != nil {
		return err
	}
	if chartRepo.Kind != "OCIRepository" || chartRepo.Metadata.Name != "app-template" ||
		chartRepo.Spec.URL != "oci://ghcr.io/bjw-s-labs/helm/app-template" {
		return errors.New("cannot resolve the shared app-template chart source")
	}
	operator, err := localWiring(rev, devEnvPath+"operator/app/kustomization.yaml")
	if err != nil {
		return err
	}
	if !slices.Contains(operator.Resources, "./helmrelease.yaml") || len(operator.Generators) != 0 ||
		len(operator.Components) != 0 || operator.Namespace != "" {
		return errors.New("cannot resolve the operator Kustomize resources")
	}
	for _, resource := range operator.Resources {
		if path.Base(resource) != strings.TrimPrefix(resource, "./") {
			return errors.New("cannot resolve an indirect operator Kustomize resource")
		}
	}
	templates, err := localWiring(rev, devEnvPath+"templates/app/kustomization.yaml")
	if err != nil {
		return err
	}
	if templates.Namespace != "dev-env-system" || len(templates.Resources) != 0 ||
		len(templates.Components) != 0 || !templates.Options.DisableHash || len(templates.Generators) != 1 ||
		templates.Generators[0].Name != "dev-env-templates" || len(templates.Generators[0].Extra) != 0 ||
		!slices.Equal(templates.Generators[0].Files, []string{"templates.yaml"}) {
		return errors.New("cannot resolve the dev-env-templates configMapGenerator")
	}
	return nil
}
