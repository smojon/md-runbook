//go:build unix

package gate

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// A login through md-runbook's relay (docs/design/relay-pairing.md) comes from 127.x: sshd sees
// md-runbook-relay-connect, not the client. For each session the connector writes a file named
// after the address sshd sees (SSH_CLIENT's), in relay_sessions = (MDRB_RELAY_SESSIONS_DIR):
//
//	{"time":"…","relay":"wss://relay1.example.net","client":"203.0.113.5","session":"Ab3dEf9h"}
//
// client is what the relay says the client's address is. The gate logs it (relay_client), with
// "via":"relay", the relay and the session's prefix, on every line of the session. It is a claim,
// in the log only: from=, sshd's penalties, run reports (from) and every check still see
// SSH_CLIENT's 127.x.

// maxRelayClaim: the most of a sessions file the gate reads (the connector's are about 150 bytes).
const maxRelayClaim = 4096

// relayClaimAge: a sessions file older than this is not this login's (the connector writes it
// just before the client's first byte reaches sshd; sshd's LoginGraceTime is 2 minutes).
const relayClaimAge = 10 * time.Minute

// maxRelayURL: the longest relay address logged.
const maxRelayURL = 256

var (
	relaySessionRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8}$`)
	relayURLRE     = regexp.MustCompile(`^wss?://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$`)
)

// relayClaimFor: the log's fields for a login whose SSH_CLIENT is sshClient, from the sessions
// file in dir (none when SSH_CLIENT isn't loopback or there is no file), and at most one note on
// why a file was not used. canWrite says whether this account could change a path: a file the
// cells could forge is not logged.
func relayClaimFor(dir, sshClient string, now time.Time, canWrite func(string) bool) (kv []string, note string) {
	f := strings.Fields(sshClient)
	if len(f) != 3 {
		return nil, ""
	}
	ip := net.ParseIP(f[0])
	port, err := strconv.Atoi(f[1])
	if ip == nil || !ip.IsLoopback() || err != nil || port < 1 || port > 65535 || dir == "" {
		return nil, ""
	}
	name := ip.String() + "_" + strconv.Itoa(port)
	path := filepath.Join(dir, name)
	what := "relay sessions file " + path + ": "
	st, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, "" // a login from this host, or kubectl port-forward
		}
		return nil, what + "can't read it"
	}
	if !st.Mode().IsRegular() {
		return nil, what + "not a regular file: not logged"
	}
	if canWrite(dir) || canWrite(path) {
		return nil, what + "this account can change it, so a block could forge it: not logged (mount " + dir + " read-only)"
	}
	fd, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, what + "can't read it"
	}
	defer fd.Close()
	if st, err = fd.Stat(); err != nil || !st.Mode().IsRegular() {
		return nil, what + "not a regular file: not logged"
	}
	if age := now.Sub(st.ModTime()); age > relayClaimAge || age < -time.Minute {
		return nil, what + "stale (written " + st.ModTime().UTC().Format("2006-01-02T15:04:05Z") + "): not logged"
	}
	data, err := io.ReadAll(io.LimitReader(fd, maxRelayClaim+1))
	if err != nil {
		return nil, what + "can't read it"
	}
	if len(data) > maxRelayClaim {
		return nil, what + "over 4 KiB: not logged"
	}
	var c struct {
		Relay   string `json:"relay"`
		Client  string `json:"client"`
		Session string `json:"session"`
	}
	if json.Unmarshal(data, &c) != nil {
		return nil, what + "not the connector's JSON: not logged"
	}
	kv = []string{"via", "relay"}
	if c.Client != "" {
		cip := net.ParseIP(c.Client)
		if cip == nil {
			return nil, what + "its client is not an IP address: not logged"
		}
		kv = append(kv, "relay_client", cip.String())
	}
	if c.Relay != "" {
		if len(c.Relay) > maxRelayURL || !relayURLRE.MatchString(c.Relay) {
			return nil, what + "its relay is not a ws:// or wss:// address: not logged"
		}
		kv = append(kv, "relay", c.Relay)
	}
	if c.Session != "" {
		if !relaySessionRE.MatchString(c.Session) {
			return nil, what + "its session is not an 8-character id: not logged"
		}
		kv = append(kv, "relay_session", c.Session)
	}
	return kv, ""
}

// relayClaim puts the relay's claim, if any, on every line of the session's log (identify).
func (g *Gate) relayClaim() {
	kv, note := relayClaimFor(g.cfg.RelaySessions, os.Getenv("SSH_CLIENT"), time.Now(), writable)
	g.log.Claim = kv
	if note != "" {
		g.log.Event("event", "notice", "reason", note)
	}
}
