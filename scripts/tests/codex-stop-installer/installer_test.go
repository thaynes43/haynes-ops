package main

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
)

const goodAnswer = `{"binary":"agentd","version":"v2.116.0","codexStopRecovery":1}`

func TestParseVersion(t *testing.T) {
	for _, tc := range []struct {
		name, stdout string
		valid        bool
	}{
		{"good answer", goodAnswer + "\n", true},
		{"duplicates in an unknown nested object are permitted", strings.TrimSuffix(goodAnswer, "}") + `,"extra":{"k":0,"k":1}}`, true},
		{"old plain answer", "agentd 2.999.0 (commit abc, go, linux/amd64)\n", false},
		{"missing capability", `{"binary":"agentd","version":"2.116.0"}`, false},
		{"missing binary", `{"version":"2.116.0","codexStopRecovery":1}`, false},
		{"missing version", `{"binary":"agentd","codexStopRecovery":1}`, false},
		{"wrong binary", strings.Replace(goodAnswer, "agentd", "agent-run", 1), false},
		{"wrong key case", strings.Replace(goodAnswer, "version", "Version", 1), false},
		{"numeric version", strings.Replace(goodAnswer, `"v2.116.0"`, "21160", 1), false},
		{"string capability", strings.Replace(goodAnswer, ":1", `:"1"`, 1), false},
		{"float capability", strings.Replace(goodAnswer, ":1", ":1.0", 1), false},
		{"exponent capability", strings.Replace(goodAnswer, ":1", ":1e0", 1), false},
		{"bool capability", strings.Replace(goodAnswer, ":1", ":true", 1), false},
		{"null capability", strings.Replace(goodAnswer, ":1", ":null", 1), false},
		{"unknown capability", strings.Replace(goodAnswer, ":1", ":2", 1), false},
		{"duplicate capability", strings.TrimSuffix(goodAnswer, "}") + `,"codexStop\u0052ecovery":1}`, false},
		{"duplicate unknown key", strings.TrimSuffix(goodAnswer, "}") + `,"extra":null,"extra":0}`, false},
		{"trailing object", goodAnswer + " {}", false},
		{"trailing junk", goodAnswer + " remainder", false},
		{"unprintable token", strings.Replace(goodAnswer, "v2.116.0", `2.116.0\n`, 1), false},
		{"non-ASCII token", strings.Replace(goodAnswer, "v2.116.0", "2.116.0é", 1), false},
		{"64 byte token", strings.Replace(goodAnswer, "v2.116.0", strings.Repeat("x", 64), 1), true},
		{"65 byte token", strings.Replace(goodAnswer, "v2.116.0", strings.Repeat("x", 65), 1), false},
		{"4 KiB", goodAnswer + strings.Repeat(" ", maxVersionOutput-len(goodAnswer)), true},
		{"over 4 KiB", goodAnswer + strings.Repeat(" ", maxVersionOutput-len(goodAnswer)+1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer, err := parseVersion([]byte(tc.stdout))
			if (err == nil) != tc.valid {
				t.Fatalf("parseVersion() = %+v, %v, want valid=%t", answer, err, tc.valid)
			}
			if tc.valid && (answer.Binary != "agentd" || answer.Recovery != 1 || answer.Version == "") {
				t.Fatalf("incomplete answer: %+v", answer)
			}
		})
	}
}

func TestInstallerMinimum(t *testing.T) {
	for _, tc := range []struct {
		name, version, minimum string
		qualified              bool
	}{
		{"equal", "v2.116.0", "2.116.0", true},
		{"above", "2.117.0", "v2.116.0", true},
		{"build metadata", "2.116.0+build.1", "2.116.0", false},
		{"v-prefixed build metadata", "v2.116.0+build.1", "2.116.0", false},
		{"below minimum", "2.99.0", "2.116.0", false},
		{"prerelease", "2.117.0-rc.1", "2.116.0", false},
		{"dev", "dev", "2.116.0", false},
		{"incomplete semver", "v3.0", "2.116.0", false},
		{"leading zero in semver", "2.0116.0", "2.116.0", false},
		{"unset minimum", "v2.116.0", "", false},
		{"prerelease minimum", "2.117.0", "2.116.0-rc.1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer, err := parseVersion([]byte(strings.Replace(goodAnswer, "v2.116.0", tc.version, 1)))
			if err != nil {
				t.Fatalf("the runtime parser should accept printable version tokens: %v", err)
			}
			if err := meetsMinimum(answer, tc.minimum); (err == nil) != tc.qualified {
				t.Fatalf("meetsMinimum() = %v, want qualified=%t", err, tc.qualified)
			}
		})
	}
}

func TestBoundedProbeOutput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := &probeOutput{cancel: cancel}
	if n, err := out.Write(bytes.Repeat([]byte("a"), maxVersionOutput)); err != nil || n != maxVersionOutput {
		t.Fatalf("exact limit: wrote %d bytes: %v", n, err)
	}
	// exec copies from a pipe. A promoted Buffer.ReadFrom could bypass Write.
	if n, err := io.Copy(out, io.LimitReader(strings.NewReader("a"), 1)); err == nil || n != 0 ||
		!out.overflow || ctx.Err() != context.Canceled || out.buf.Len() != maxVersionOutput {
		t.Fatalf("overflow: wrote %d bytes: %v", n, err)
	}
}
