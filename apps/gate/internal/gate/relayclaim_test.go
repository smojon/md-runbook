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
	"github.com/smojon/md-runbook/apps/gate/internal/procs"
)

// trusting: a folder on a read-only mount (the stock Kubernetes patch).
func trusting() claimCheck {
	return claimCheck{now: time.Now(), canWrite: func(string) bool { return false }, badOwner: func(int) bool { return false },
		readOnly: func(string) bool { return true }}
}

// strict: a folder on a writable file system, the ownership rule with this test's account as the
// one blocks run as.
func strict() claimCheck {
	me := os.Geteuid()
	return claimCheck{now: time.Now(), canWrite: writable, badOwner: func(uid int) bool { return uid == me },
		readOnly: func(string) bool { return false }}
}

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
	writeClaim(t, dir, "::1_40002", `{"relay":"ws://127.0.0.1:8022","client":"192.0.2.1","session":"________"}`)
	writeClaim(t, dir, "127.0.0.1_40003", `{"client":"2001:db8::1","unknown":1}`)
	// No client named: nothing logged, and no note (review of pair-ops, L6).
	writeClaim(t, dir, "127.0.0.1_40004", `{}`)
	writeClaim(t, dir, "127.0.0.1_40005", `null`)
	writeClaim(t, dir, "127.0.0.1_40006", `{"relay":"wss://relay1.example.net","session":"Ab3dEf9h"}`)
	for _, c := range []struct {
		client string
		want   []string
	}{
		{"127.1.2.3 40001 2222", []string{"via", "relay", "relay_client", "203.0.113.5", "relay", "wss://relay1.example.net", "relay_session", "Ab3dEf9h"}},
		{"::1 40002 2222", []string{"via", "relay", "relay_client", "192.0.2.1", "relay", "ws://127.0.0.1:8022", "relay_session", "________"}},
		{"::ffff:127.0.0.1 40003 2222", []string{"via", "relay", "relay_client", "2001:db8::1"}},
		{"127.0.0.1 40004 2222", nil},
		{"127.0.0.1 40005 2222", nil},
		{"127.0.0.1 40006 2222", nil},
		// Not loopback: never read, even with a file of that name.
		{"203.0.113.9 40001 2222", nil},
		// No file: a login from this host, or kubectl port-forward.
		{"127.0.0.1 40009 2222", nil},
		{"127.1.2.3 40001", nil},
		{"127.1.2.3 0 2222", nil},
		{"127.1.2.3 x 2222", nil},
		{"", nil},
	} {
		kv, note := relayClaimFor(dir, c.client, trusting())
		if !reflect.DeepEqual(kv, c.want) || note != "" {
			t.Errorf("%q: %q %q, want %q", c.client, kv, note, c.want)
		}
	}
	for _, d := range []string{"", filepath.Join(dir, "none")} {
		if kv, note := relayClaimFor(d, "127.1.2.3 40001 2222", trusting()); kv != nil || note != "" {
			t.Errorf("no folder %q: %q %q", d, kv, note)
		}
	}
}

// Anything not the connector's: not logged, and one note says why.
func TestRelayClaimRefused(t *testing.T) {
	dir := t.TempDir()
	big := `{"client":"203.0.113.5","pad":"` + strings.Repeat("x", maxRelayClaim) + `"}`
	for name, body := range map[string]string{
		"not JSON":       "203.0.113.5",
		"wrong types":    `{"client":7}`,
		"over 4 KiB":     big,
		"a host name":    `{"client":"evil.example.net"}`,
		"a bad relay":    `{"client":"203.0.113.5","relay":"https://x\u001b[2J"}`,
		"a long relay":   `{"client":"203.0.113.5","relay":"wss://` + strings.Repeat("a", maxRelayURL) + `"}`,
		"a bad session":  `{"client":"203.0.113.5","session":"abc def\n"}`,
		"a long session": `{"client":"203.0.113.5","session":"Ab3dEf9hX"}`,
	} {
		writeClaim(t, dir, "127.0.0.1_40001", body)
		kv, note := relayClaimFor(dir, "127.0.0.1 40001 2222", trusting())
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
	if kv, note := relayClaimFor(dir, "127.0.0.1 40001 2222", trusting()); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("symlink: %q %q", kv, note)
	}
	// A FIFO: never opened (a read would block).
	if err := syscall.Mkfifo(filepath.Join(dir, "127.0.0.1_40002"), 0o644); err != nil {
		t.Fatal(err)
	}
	if kv, note := relayClaimFor(dir, "127.0.0.1 40002 2222", trusting()); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("fifo: %q %q", kv, note)
	}
	// A folder.
	os.Mkdir(filepath.Join(dir, "127.0.0.1_40003"), 0o755)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40003 2222", trusting()); kv != nil || !strings.Contains(note, "not a regular file") {
		t.Errorf("folder: %q %q", kv, note)
	}
	// The sessions folder itself a link (review of pair-ops, M1: a folder swapped for one of the
	// account's), even to a good one.
	realDir := t.TempDir()
	writeClaim(t, realDir, "127.0.0.1_40001", goodClaim)
	link := filepath.Join(t.TempDir(), "relay")
	os.Symlink(realDir, link)
	if kv, note := relayClaimFor(link, "127.0.0.1 40001 2222", trusting()); kv != nil || !strings.Contains(note, "its folder is a link") {
		t.Errorf("folder link: %q %q", kv, note)
	}

	// Stale: an earlier session's (the connector died before removing it).
	p := writeClaim(t, dir, "127.0.0.1_40004", goodClaim)
	old := time.Now().Add(-relayClaimAge - time.Minute)
	os.Chtimes(p, old, old)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40004 2222", trusting()); kv != nil || !strings.Contains(note, "stale") {
		t.Errorf("stale: %q %q", kv, note)
	}
	// Written before this connection's sshd process started (review of pair-ops, L1): a file
	// left by a killed connector, met by a new connection from the same address and port.
	p = writeClaim(t, dir, "127.0.0.1_40005", goodClaim)
	earlier := time.Now().Add(-time.Minute)
	os.Chtimes(p, earlier, earlier)
	c := trusting()
	c.connStart = time.Now().Add(-30 * time.Second)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40005 2222", c); kv != nil || !strings.Contains(note, "before this connection") {
		t.Errorf("before the connection: %q %q", kv, note)
	}
	// Within the slack: logged.
	c.connStart = earlier.Add(time.Second)
	if kv, note := relayClaimFor(dir, "127.0.0.1 40005 2222", c); kv == nil || note != "" {
		t.Errorf("within the slack: %q %q", kv, note)
	}
}

// Off a read-only mount, the folder and the file must be out of the blocks' reach: not owned by
// an account blocks run as (chmod would bring write back), not writable by group or others, not
// writable by this account (review of pair-ops, M1 and M2).
func TestRelayClaimOwnership(t *testing.T) {
	// The review's case: the account's own folder and file, made read-only by mode only.
	dir := filepath.Join(t.TempDir(), "relay")
	os.Mkdir(dir, 0o755)
	p := writeClaim(t, dir, "127.1.2.3_40001", `{"client":"198.51.100.66","session":"FORGED00"}`)
	os.Chmod(p, 0o444)
	os.Chmod(dir, 0o555)
	t.Cleanup(func() { os.Chmod(dir, 0o755) })
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", strict()); kv != nil || !strings.Contains(note, "could forge") {
		t.Errorf("own, mode 0555/0444: %q %q", kv, note)
	}
	// Owned by another account (root, the connector's), but writable by group or others.
	other := claimCheck{now: time.Now(), canWrite: func(string) bool { return false }, badOwner: func(int) bool { return false },
		readOnly: func(string) bool { return false }}
	os.Chmod(dir, 0o775)
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", other); kv != nil || !strings.Contains(note, "could forge") {
		t.Errorf("group-writable folder: %q %q", kv, note)
	}
	os.Chmod(dir, 0o755)
	os.Chmod(p, 0o666)
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", other); kv != nil || !strings.Contains(note, "could forge") {
		t.Errorf("world-writable file: %q %q", kv, note)
	}
	os.Chmod(p, 0o644)
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", other); kv == nil || note != "" {
		t.Errorf("another account's, 0755/0644: %q %q", kv, note)
	}
	// A cells account's (separated mode).
	st, _ := os.Stat(p)
	owner := int(st.Sys().(*syscall.Stat_t).Uid)
	cells := other
	cells.badOwner = func(uid int) bool { return uid == owner }
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", cells); kv != nil || !strings.Contains(note, "could forge") {
		t.Errorf("a cells account's: %q %q", kv, note)
	}
	// This account can write it (access W_OK).
	w := other
	w.canWrite = func(x string) bool { return x == p }
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", w); kv != nil || !strings.Contains(note, "could forge") {
		t.Errorf("writable: %q %q", kv, note)
	}
	// On a read-only mount none of that counts: nothing there can change.
	if kv, note := relayClaimFor(dir, "127.1.2.3 40001 2222", trusting()); kv == nil || note != "" {
		t.Errorf("read-only mount: %q %q", kv, note)
	}
	if readOnlyFS(t.TempDir()) {
		t.Error("a test's temporary folder is on a read-only mount")
	}
}

// The connection's sshd process among the gate's ancestors.
func TestConnProc(t *testing.T) {
	p := func(comms ...string) []procs.Proc {
		var l []procs.Proc
		for _, c := range comms {
			l = append(l, procs.Proc{Comm: c})
		}
		return l
	}
	for _, c := range []struct {
		chain []procs.Proc
		want  int
	}{
		// OpenSSH 9.8+: the session's child, the connection's monitor, the listener.
		{p("sshd-session", "sshd-session", "sshd", "tini"), 1},
		// Through ForceCommand's shell.
		{p("sh", "sshd-session", "sshd-session", "sshd", "tini"), 2},
		// Older OpenSSH, all sshd.
		{p("sshd", "sshd", "sshd", "systemd"), 1},
		// The ops image (sshd as ops): one child per connection under the listener.
		{p("sshd-session", "sshd", "tini"), 0},
		{p("sshd"), 0},
		{p("sh", "bash", "make", "sshd"), -1},
		{nil, -1},
	} {
		if got := connProc(c.chain); got != c.want {
			t.Errorf("%v: %d, want %d", c.chain, got, c.want)
		}
	}
	// The walk itself, with sshd's listener as PID 1 (an image running `sshd -D` alone): PID 1 is
	// walked, so the connection's process (pid 20) is found, not the login's child (pid 30).
	stats := map[int]string{
		31: "31 (sh) S 30 31 31 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0",
		30: "30 (sshd-session) S 20 30 30 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 800 0 0",
		20: "20 (sshd-session) S 1 20 20 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0",
		1:  "1 (sshd) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0",
	}
	read := func(pid int) (string, bool) { s, ok := stats[pid]; return s, ok }
	chain, starts := ancestors(31, read)
	if len(chain) != 4 || chain[3].PID != 1 {
		t.Fatalf("ancestors: %+v", chain)
	}
	if i := connProc(chain); i != 2 || chain[i].PID != 20 || starts[i] != "500" {
		t.Errorf("listener as PID 1: %d %+v %q", i, chain, starts)
	}
	// PID 1 another program (tini, as in the ops image): walked too, and not taken for sshd.
	stats[1] = "1 (tini) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0"
	stats[20] = "20 (sshd) S 1 20 20 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0"
	stats[30] = "30 (sshd-session) S 20 30 30 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 800 0 0"
	if chain, starts := ancestors(30, read); connProc(chain) != 0 || starts[connProc(chain)] != "800" {
		t.Errorf("under tini: %+v %q", chain, starts)
	}
	boot := time.Unix(1_800_000_000, 0)
	if got := procStart(boot, "12345"); !got.Equal(boot.Add(123450 * time.Millisecond)) {
		t.Errorf("procStart: %v", got)
	}
	if !procStart(time.Time{}, "1").IsZero() || !procStart(boot, "").IsZero() {
		t.Error("procStart: unknown isn't zero")
	}
	if procs.HaveProc() {
		if bootTime().IsZero() || time.Since(bootTime()) < 0 {
			t.Errorf("bootTime: %v", bootTime())
		}
		// This test's process: started after boot, before now.
		s := procStart(bootTime(), procs.StartTime(os.Getpid()))
		if s.IsZero() || s.After(time.Now().Add(2*time.Second)) || s.Before(bootTime()) {
			t.Errorf("this process started %v", s)
		}
	}
}

// The claim is on every line, after client and cert_ca; the client stays SSH_CLIENT's.
func TestRelayClaimOnEveryLine(t *testing.T) {
	dir := t.TempDir()
	writeClaim(t, dir, "127.1.2.3_40001", goodClaim)
	logFile := filepath.Join(t.TempDir(), "gate.log")
	t.Setenv("SSH_CLIENT", "127.1.2.3 40001 2222")
	g := &Gate{log: &logx.Logger{Dest: logFile, Client: "127.1.2.3", CA: "SHA256:ca"}, uid: os.Geteuid()}
	g.cfg.RelaySessions = dir
	kv, _ := relayClaimFor(dir, os.Getenv("SSH_CLIENT"), trusting())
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
	// The gate's own path: the test's temporary folder is this account's, on a writable mount:
	// refused, with a notice (root or not: the owner is the account itself).
	g.log.Claim = nil
	g.relayClaim()
	if g.log.Claim != nil {
		t.Errorf("the account's own folder was used: %q", g.log.Claim)
	}
	data, _ = os.ReadFile(logFile)
	if !strings.Contains(string(data), `"event":"notice"`) || !strings.Contains(string(data), "could forge") {
		t.Errorf("no notice: %s", data)
	}
}
