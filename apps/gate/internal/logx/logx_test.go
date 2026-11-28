//go:build unix

package logx

import (
	"encoding/json"
	"testing"
)

// The relay's claim follows client and cert_ca; its keys are quoted like its values (a report
// sender takes them from its stdin).
func TestLineClaim(t *testing.T) {
	l := &Logger{Account: "ops", Who: "alice", Client: "127.1.2.3", CA: "SHA256:ca",
		Claim: []string{"via", "relay", "relay_client", "203.0.113.5", `x","event":"forged`, "y"}}
	line := l.Line("event", "session")
	var m map[string]string
	if err := json.Unmarshal([]byte(line), &m); err != nil {
		t.Fatalf("%v: %s", err, line)
	}
	if m["event"] != "session" || m["via"] != "relay" || m["relay_client"] != "203.0.113.5" || m[`x","event":"forged`] != "y" {
		t.Errorf("%s", line)
	}
}
