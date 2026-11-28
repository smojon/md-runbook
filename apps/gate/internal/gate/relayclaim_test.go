//go:build unix

package gate

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/smojon/md-runbook/apps/gate/internal/logx"
)

func readOnly(string) bool { return false }

func writeClaim(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

const goodClaim = `{"time":"2026-11-28T12:00:00Z","relay":"wss://relay1.example.net","client":"203.0.113.5","session":"Ab3dEf9h"}` + "\n"

func TestRelayClaim(t *testing.T) {
	dir := t.TempDir()
	writeClaim(t, dir, "127.1.2.3_40001", goodClaim)
	writeClaim(t, dir, "::1_40002", `{"relay":"ws://127.0.0.1:8022","session":"________"}`)
	writeClaim(t, dir, "127.0.0.1_40003", `{"client":"2001:db8::1","unknown":1}`)
	now := time.Now()
	for _, c := range []struct {
		client string
		want   []string
	}{
		{"127.1.2.3 40001 2222", []string{"via", "relay", "relay_client", "203.0.113.5", "relay", "wss://relay1.example.net", "relay_session", "Ab3dEf9h"}},
		{"::1 40002 2222", []string{"via", "relay", "relay", "ws://127.0.0.1:8022", "relay_session", "________"}},
		{"::ffff:127.0.0.1 40003 2222", []string{"via", "relay", "relay_client", "2001:db8::1"}},
		// Not loopback: never read, even with a file of that name.
		{"203.0.113.9 40001 2222", nil},
		// No file: a login from this host, or kubectl port-forward.
		{"127.0.0.1 40009 2222", nil},
		{"127.1.2.3 40001", nil},
		{"127.1.2.3 0 2222", nil},
		{"127.1.2.3 x 2222", nil},
		{"", nil},
	} {
		kv, note := relayClaimFor(dir, c.client, now, readOnly)
		if !reflect.DeepEqual(kv, c.want) || note != "" {
			t.Errorf("%q: %q %q, want %q", c.client, kv, note, c.want)
		}
	}
	if kv, note := relayClaimFor("", "127.1.2.3 40001 2222", now, readOnly); kv != nil || note != "" {
		t.Errorf("no folder: %q %q", kv, note)
	}
}

// Anything not the connector's: not logged, and one note says why.
func TestRelayClaimRefused(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	big := `{"client":"203.0.113.5","pad":"` + strings.Repeat("x", maxRelayClaim) + `"}`
	for name, body := range map[string]string{
		"not JSON":       "203.0.113.5",
		"wrong types":    `{"client":7}`,
		"over 4 KiB":     big,
		"a host name":    `{"client":"evil.example.net"}`,
		"a bad relay":    `{"relay":"https://x\u001b[2J"}`,
		"a long relay":   `{"relay":"wss://` + strings.Repeat("a", maxRelayURL) + `"}`,
		"a bad session":  `{"session":"abc def\n"}`,
		"a long session": `{"session":"Ab3dEf9hX"}`,
	} {
		writeClaim(t, dir, "127.0.0.1_40001", body)
		kv, note := relayClaimFor(dir, "127.0.0.1 40001 2222", now, readOnly)
		if kv != nil || !strings.Contains(note, "not logged") || strings.Contains(note, "\n") {
			t.Errorf("%s: %q %q", name, kv, note)
		}
	}

	// A link, even to a good file.
	good := writeClaim(t, t.TempDir(), "x", goodClaim)
	os.Remove(filepath.Join(dir, "127.0.0.1_40001"))
	if err := os.Symlink(good, filepath.Join(dir, "127.0.0.1_40001")); err != nil {
		t.Fatal(err)
	}
	if kv, note := relayClaimFor(dir, "127.0.0.1 40001 2222", now, readOnly); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("symlink: %q %q", kv, note)
	}
	// A FIFO: never opened (a read would block).
	if err := syscall.Mkfifo(filepath.Join(dir, "127.0.0.1_40002"), 0o644); err != nil {
		t.Fatal(err)
	}
	if kv, note := relayClaimFor(dir, "127.0.0.1 40002 2222", now, readOnly); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("fifo: %q %q", kv, note)
	}
	// A folder.
	os.Mkdir(filepath.Join(dir, "127.0.0.1_40003"), 0o755)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40003 2222", now, readOnly); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("folder: %q %q", kv, note)
	}

	// Stale: an earlier session's (the connector died before removing it).
	p := writeClaim(t, dir, "127.0.0.1_40004", goodClaim)
	old := now.Add(-relayClaimAge - time.Minute)
	os.Chtimes(p, old, old)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40004 2222", now, readOnly); kv != nil || !strings.Contains(note, "stale") {
		t.Errorf("stale: %q %q", kv, note)
	}

	// The account could write it (the folder isn't mounted read-only): the cells could forge it.
	writeClaim(t, dir, "127.0.0.1_40005", goodClaim)
	for _, w := range []string{dir, filepath.Join(dir, "127.0.0.1_40005")} {
		canWrite := func(p string) bool { return p == w }
		if kv, note := relayClaimFor(dir, "127.0.0.1 40005 2222", now, canWrite); kv != nil || !strings.Contains(note, "could forge") {
			t.Errorf("writable %s: %q %q", w, kv, note)
		}
	}
}

// The claim is on every line, after client and cert_ca; the client stays SSH_CLIENT's.
func TestRelayClaimOnEveryLine(t *testing.T) {
	dir := t.TempDir()
	writeClaim(t, dir, "127.1.2.3_40001", goodClaim)
	logFile := filepath.Join(t.TempDir(), "gate.log")
	t.Setenv("SSH_CLIENT", "127.1.2.3 40001 2222")
	g := &Gate{log: &logx.Logger{Dest: logFile, Client: "127.1.2.3", CA: "SHA256:ca"}}
	g.cfg.RelaySessions = dir
	// relayClaim checks writable(): as root (CI's container) every folder is.
	kv, _ := relayClaimFor(dir, os.Getenv("SSH_CLIENT"), time.Now(), readOnly)
	g.log.Claim = kv
	g.log.Event("event", "session")
	g.log.Event("event", "run", "id", "x")
	data, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 2 {
		t.Fatalf("%s", data)
	}
	for _, l := range lines {
		var m map[string]string
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("%v: %s", err, l)
		}
		if m["client"] != "127.1.2.3" || m["via"] != "relay" || m["relay_client"] != "203.0.113.5" || m["relay_session"] != "Ab3dEf9h" {
			t.Errorf("%s", l)
		}
		if !strings.Contains(l, `"cert_ca":"SHA256:ca","via":"relay"`) {
			t.Errorf("order: %s", l)
		}
	}
	// The gate's own path: as a non-root account, the folder it can write is refused with a note.
	if os.Geteuid() != 0 {
		g.log.Claim = nil
		g.relayClaim()
		if g.log.Claim != nil {
			t.Errorf("a writable folder was used: %q", g.log.Claim)
		}
		data, _ = os.ReadFile(logFile)
		if !strings.Contains(string(data), `"event":"notice"`) || !strings.Contains(string(data), "could forge") {
			t.Errorf("no notice: %s", data)
		}
	}
}
