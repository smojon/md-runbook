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

	"github.com/smojon/md-runbook/apps/gate/internal/procs"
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
//
// Blocks run as the gate's account (or, in separated mode, as the cells' accounts): a folder they
// could change would let them forge a claim. So the folder must be on a read-only mount (the
// stock Kubernetes patch), or else hold up to the rule: neither the folder nor the file a link,
// owned by those accounts, writable by group or others, or writable by this account (the review
// of pair-ops, M1 and M2).

// maxRelayClaim: the most of a sessions file the gate reads (the connector's are about 150 bytes).
const maxRelayClaim = 4096

// relayClaimAge: a sessions file older than this is not this login's (the connector writes it
// just before the client's first byte reaches sshd; sshd's LoginGraceTime is 30 seconds in the
// ops image, 2 minutes by default).
const relayClaimAge = 10 * time.Minute

// connSlack: how much older than this connection's sshd process a sessions file may look. The
// process's start is known to about a second (/proc/stat's btime is in whole seconds).
const connSlack = 2 * time.Second

// maxRelayURL: the longest relay address logged.
const maxRelayURL = 256

var (
	relaySessionRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8}$`)
	relayURLRE     = regexp.MustCompile(`^wss?://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$`)
)

// claimCheck: what relayClaimFor needs to know of the system (tests give their own).
type claimCheck struct {
	now time.Time
	// canWrite: this account could change the path (access W_OK).
	canWrite func(string) bool
	// badOwner: the uid is one blocks run as (the gate's account, the cells' accounts).
	badOwner func(uid int) bool
	// readOnly: the folder is on a file system mounted read-only (statfs).
	readOnly func(dir string) bool
	// connStart: when sshd took this connection; zero when unknown.
	connStart time.Time
}

// relayClaimFor: the log's fields for a login whose SSH_CLIENT is sshClient, from the sessions
// file in dir (none when SSH_CLIENT isn't loopback, there is no file, or it names no client), and
// at most one note on why a file was not used.
func relayClaimFor(dir, sshClient string, c claimCheck) (kv []string, note string) {
	f := strings.Fields(sshClient)
	if len(f) != 3 {
		return nil, ""
	}
	ip := net.ParseIP(f[0])
	port, err := strconv.Atoi(f[1])
	if ip == nil || !ip.IsLoopback() || err != nil || port < 1 || port > 65535 || dir == "" {
		return nil, ""
	}
	path := filepath.Join(dir, ip.String()+"_"+strconv.Itoa(port))
	what := "relay sessions file " + path + ": "
	dst, err := os.Lstat(dir)
	if err != nil {
		return nil, "" // no relay here
	}
	if !dst.IsDir() {
		return nil, what + "its folder is a link or not a folder: not logged"
	}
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
	if !c.readOnly(dir) {
		for _, x := range []struct {
			p  string
			fi os.FileInfo
		}{{dir, dst}, {path, st}} {
			sys, ok := x.fi.Sys().(*syscall.Stat_t)
			if !ok || c.badOwner(int(sys.Uid)) || x.fi.Mode().Perm()&0o022 != 0 || c.canWrite(x.p) {
				return nil, what + "a block could forge it (" + x.p + " is writable, or owned by an account blocks run as): not logged. Mount " + dir + " read-only for the gate"
			}
		}
	}
	fd, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, what + "can't read it"
	}
	defer fd.Close()
	if st, err = fd.Stat(); err != nil || !st.Mode().IsRegular() {
		return nil, what + "not a regular file: not logged"
	}
	mt := st.ModTime()
	if age := c.now.Sub(mt); age > relayClaimAge || age < -time.Minute {
		return nil, what + "stale (written " + mt.UTC().Format("2006-01-02T15:04:05Z") + "): not logged"
	}
	if !c.connStart.IsZero() && mt.Before(c.connStart.Add(-connSlack)) {
		return nil, what + "written before this connection (an earlier session's): not logged"
	}
	data, err := io.ReadAll(io.LimitReader(fd, maxRelayClaim+1))
	if err != nil {
		return nil, what + "can't read it"
	}
	if len(data) > maxRelayClaim {
		return nil, what + "over 4 KiB: not logged"
	}
	var cl struct {
		Relay   string `json:"relay"`
		Client  string `json:"client"`
		Session string `json:"session"`
	}
	if json.Unmarshal(data, &cl) != nil {
		return nil, what + "not the connector's JSON: not logged"
	}
	// No client named ({}, null, or a relay that had none): nothing to log.
	if cl.Client == "" {
		return nil, ""
	}
	cip := net.ParseIP(cl.Client)
	if cip == nil {
		return nil, what + "its client is not an IP address: not logged"
	}
	kv = []string{"via", "relay", "relay_client", cip.String()}
	if cl.Relay != "" {
		if len(cl.Relay) > maxRelayURL || !relayURLRE.MatchString(cl.Relay) {
			return nil, what + "its relay is not a ws:// or wss:// address: not logged"
		}
		kv = append(kv, "relay", cl.Relay)
	}
	if cl.Session != "" {
		if !relaySessionRE.MatchString(cl.Session) {
			return nil, what + "its session is not an 8-character id: not logged"
		}
		kv = append(kv, "relay_session", cl.Session)
	}
	return kv, ""
}

// relayClaim puts the relay's claim, if any, on every line of the session's log (identify).
func (g *Gate) relayClaim() {
	sshClient := os.Getenv("SSH_CLIENT")
	if f := strings.Fields(sshClient); len(f) == 0 || !loopback(f[0]) {
		return
	}
	c := claimCheck{now: time.Now(), canWrite: writable, readOnly: readOnlyFS, badOwner: g.blocksRunAs(), connStart: sshdConnStart()}
	kv, note := relayClaimFor(g.cfg.RelaySessions, sshClient, c)
	g.log.Claim = kv
	if note != "" {
		g.log.Event("event", "notice", "reason", note)
	}
}

func loopback(s string) bool {
	ip := net.ParseIP(s)
	return ip != nil && ip.IsLoopback()
}

// blocksRunAs: the uids blocks run as: the gate's account, and in separated mode on this host
// (cells_accounts =, cells_account =) each account of the pool, looked up with id -u. An account
// that can't be looked up counts as all of them (fail closed: the claim isn't logged).
// It looks them up once, when first asked (only a folder on a writable mount needs it).
func (g *Gate) blocksRunAs() func(int) bool {
	var uids map[int]bool
	unknown := false
	return func(uid int) bool {
		if uids == nil {
			uids = map[int]bool{g.uid: true}
			if g.cfg.CellsRunner != "kubernetes-job" {
				id := g.helper("id")
				for _, name := range g.cfg.CellsPool() {
					if id == "" {
						unknown = true
						break
					}
					out, err := runCmd([]string{id, "-u", name}, nil, nil)
					n, cerr := strconv.Atoi(strings.TrimSpace(string(out)))
					if err != nil || cerr != nil {
						unknown = true
						continue
					}
					uids[n] = true
				}
			}
		}
		return unknown || uids[uid]
	}
}

// sshdConnStart: when this connection's sshd process started: among this program's ancestors,
// the child of sshd's listener (sshd forks one per connection, before the login; Linux only).
// Zero when it can't tell.
func sshdConnStart() time.Time {
	if !procs.HaveProc() {
		return time.Time{}
	}
	chain, starts := ancestors(os.Getppid(), func(pid int) (string, bool) {
		b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		return string(b), err == nil
	})
	i := connProc(chain)
	if i < 0 {
		return time.Time{}
	}
	return procStart(bootTime(), starts[i])
}

// ancestors: the processes from pid up, parent first, and each one's starttime, from their
// /proc/PID/stat (stat reads it). PID 1 is one of them: sshd's listener is PID 1 in an image that
// runs `sshd -D` alone (re-check of pair-ops: without it, the walk took the login's child).
func ancestors(pid int, stat func(int) (string, bool)) (chain []procs.Proc, starts []string) {
	for i := 0; pid >= 1 && i < 12; i++ {
		s, ok := stat(pid)
		if !ok {
			break
		}
		p, ok := procs.ParseStat(s)
		if !ok {
			break
		}
		chain = append(chain, p)
		starts = append(starts, procs.ParseStartTime(s))
		if pid == 1 {
			break
		}
		pid = p.PPID
	}
	return chain, starts
}

func isSSHD(comm string) bool {
	return comm == "sshd" || strings.HasPrefix(comm, "sshd-")
}

// connProc: in the ancestors (parent first), the index of the connection's sshd process: the one
// below the topmost of the first run of sshd processes (the listener), or that one alone; -1
// when there is none within the first three (a shell of ForceCommand may come between).
func connProc(chain []procs.Proc) int {
	first := -1
	for i := 0; i < len(chain) && i < 3; i++ {
		if isSSHD(chain[i].Comm) {
			first = i
			break
		}
	}
	if first < 0 {
		return -1
	}
	top := first
	for top+1 < len(chain) && isSSHD(chain[top+1].Comm) {
		top++
	}
	if top > first {
		return top - 1
	}
	return top
}

// bootTime: /proc/stat's btime, zero when it can't be read.
func bootTime() time.Time {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return time.Time{}
	}
	for _, l := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(l, "btime "); ok {
			if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil {
				return time.Unix(n, 0)
			}
		}
	}
	return time.Time{}
}

// procStart: a process's start from the boot time and its starttime in clock ticks (USER_HZ,
// 100 on Linux); zero when either is unknown.
func procStart(boot time.Time, ticks string) time.Time {
	n, err := strconv.ParseInt(ticks, 10, 64)
	if boot.IsZero() || err != nil {
		return time.Time{}
	}
	return boot.Add(time.Duration(n) * 10 * time.Millisecond)
}
