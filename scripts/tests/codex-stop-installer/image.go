package main

import (
	_ "crypto/sha256" // Register SHA-256 for OCI reference validation.
	"errors"
	"fmt"

	"github.com/distribution/reference"
	"github.com/opencontainers/go-digest"
)

const agentRepository = "ghcr.io/thaynes43/dev-env"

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
