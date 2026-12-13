package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"

	"golang.org/x/mod/semver"
)

const maxVersionOutput = 4 << 10

var (
	versionToken = regexp.MustCompile(`^[!-~]{1,64}$`)
	stableSemver = regexp.MustCompile(`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`)
	errAnswer    = errors.New("invalid agentd stop recovery version answer")
)

type versionAnswer struct {
	Binary   string
	Version  string
	Recovery int
}

// Match dev-env internal/agentd/protocol.ParseCodexStopVersion (DESIGN-068 2.1).
// Unknown values are opaque JSON, but every top-level key must be unique and
// the required spelling and types must match the runtime parser.
func parseVersion(stdout []byte) (versionAnswer, error) {
	if len(stdout) > maxVersionOutput {
		return versionAnswer{}, errAnswer
	}
	reader := json.NewDecoder(bytes.NewReader(stdout))
	if token, err := reader.Token(); err != nil || token != json.Delim('{') {
		return versionAnswer{}, errAnswer
	}
	fields := map[string]json.RawMessage{}
	for reader.More() {
		token, err := reader.Token()
		key, isString := token.(string)
		if err != nil || !isString || fields[key] != nil {
			return versionAnswer{}, errAnswer
		}
		var value json.RawMessage
		if err := reader.Decode(&value); err != nil {
			return versionAnswer{}, errAnswer
		}
		fields[key] = value
	}
	if token, err := reader.Token(); err != nil || token != json.Delim('}') {
		return versionAnswer{}, errAnswer
	}
	if _, err := reader.Token(); err != io.EOF {
		return versionAnswer{}, errAnswer
	}

	var answer versionAnswer
	if json.Unmarshal(fields["binary"], &answer.Binary) != nil || answer.Binary != "agentd" ||
		json.Unmarshal(fields["version"], &answer.Version) != nil || !versionToken.MatchString(answer.Version) ||
		json.Unmarshal(fields["codexStopRecovery"], &answer.Recovery) != nil || answer.Recovery != 1 {
		return versionAnswer{}, errAnswer
	}
	return answer, nil
}

func meetsMinimum(answer versionAnswer, minimum string) error {
	if minimum == "" {
		return errors.New("installer minimum is unset")
	}
	if !stableSemver.MatchString(minimum) {
		return errors.New("installer minimum must be a released semver")
	}
	if !stableSemver.MatchString(answer.Version) {
		return errors.New("agentd version is not a released semver")
	}
	if semver.Compare("v"+strings.TrimPrefix(answer.Version, "v"), "v"+strings.TrimPrefix(minimum, "v")) < 0 {
		return errors.New("agentd version is below the installer minimum")
	}
	return nil
}
