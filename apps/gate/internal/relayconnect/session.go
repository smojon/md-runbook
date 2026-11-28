package relayconnect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/smojon/md-runbook/apps/gate/internal/wsclient"
)

// session runs one session (section 1.2): sshd first, then the data socket, then the splice.
func (r *Runner) session(ctx context.Context, base string, ctl *wsclient.Conn, tok, id, claim string, ping time.Duration) {
	short := id[:8]
	if claim == "?" {
		claim = "" // the relay's word for "no address"
	}
	ip := ParseClient(claim)
	client := ""
	if ip != nil {
		client = ip.String()
	}
	var src net.IP
	if r.spread && ip != nil {
		src = SpreadSource(ClientKey(ip))
	}
	sshd, err := r.dialSSHD(ctx, src)
	if err != nil {
		r.refuse(ctl, base, id, "sshd", err.Error())
		return
	}
	defer sshd.Close()

	ws, err := r.dial(ctx, base+AcceptPath+"?id="+url.QueryEscape(id), tok, MaxFrame, r.acceptTimeout)
	if err != nil {
		// Only this session is dropped (sshd closes); the control socket goes on.
		// Never the 5-minute wait: that is for control-socket handshakes. A 404 here is a late
		// accept: the relay gave the session to another connector of the name (no pong in time).
		why, kind := err.Error(), "error"
		var he *wsclient.HandshakeError
		if errors.As(err, &he) {
			kind = strconv.Itoa(he.Status)
			switch he.Status {
			case http.StatusGone:
				why = "the session ended before it paired (410: the client left or waited too long)"
			case http.StatusNotFound:
				why = "the relay no longer has this session (404: too late, or handed to another connector)"
			}
		}
		sshd.Close() // before the line
		// Limited per relay and status: a burst of 410s from one relay hides no other failure.
		r.log.limited("session-failed-"+base+"-"+kind, "relay-session-failed", "relay", base, "session", short, "client", client, "why", why)
		return
	}
	defer ws.Close()
	// The relay pings each socket: nothing heard for twice its interval and more means it's gone.
	ws.SetReadIdle(2*ping + r.idleSlack)

	// The sessions file first: it exists before the relay-session line and before any client byte
	// reaches sshd (the splice starts after it), so the gate never sees a session without it. It
	// goes just before sshd's connection closes (its port may then be reused: no stale claim for
	// the next connection), so also before the relay-session-end line.
	removeFile := func() {}
	if file := r.writeSessionFile(sshd.LocalAddr(), base, client, short); file != "" {
		var once sync.Once
		removeFile = func() { once.Do(func() { r.removeSessionFile(file) }) }
		defer removeFile()
	}
	local := sshd.LocalAddr().String()
	kv := []string{"relay", base, "session", short, "client", client, "local", local}
	if ip == nil && claim != "" {
		kv = append(kv, "client_dropped", "not an IP address")
	}
	r.log.event("relay-session", kv...)

	started := time.Now()
	up, down, why := r.splice(ctx, ws, sshd, removeFile)
	r.log.event("relay-session-end", "relay", base, "session", short, "local", local, "why", why,
		"up", strconv.FormatInt(up, 10), "down", strconv.FormatInt(down, 10), "ms", strconv.FormatInt(time.Since(started).Milliseconds(), 10))
}

// dialSSHD connects to sshd from src (nil: the system's choice). If binding src fails (127/8
// not all local), it tries once more without, and says so.
func (r *Runner) dialSSHD(ctx context.Context, src net.IP) (net.Conn, error) {
	d := net.Dialer{Timeout: r.sshdTimeout}
	if src == nil {
		return d.DialContext(ctx, "tcp", r.cfg.SSHD)
	}
	d.LocalAddr = &net.TCPAddr{IP: src}
	c, err := d.DialContext(ctx, "tcp", r.cfg.SSHD)
	if err == nil {
		return c, nil
	}
	d.LocalAddr = nil
	c, err2 := d.DialContext(ctx, "tcp", r.cfg.SSHD)
	if err2 == nil {
		r.log.event("warning", "what", "spread-sources", "why", "binding "+src.String()+": "+err.Error()+"; this session comes from the system's address")
		return c, nil
	}
	return nil, err2
}

// splice copies both ways until one side ends (section 1.4). Blocking writes are the
// back-pressure: a relay that doesn't read stops the sshd reads, and the other way round. sshd
// ending is a graceful close (1000) after its last bytes; the relay closing closes sshd.
// beforeClose runs just before sshd's connection is closed (the sessions file goes then).
func (r *Runner) splice(ctx context.Context, ws *wsclient.Conn, sshd net.Conn, beforeClose func()) (up, down int64, why string) {
	var nup, ndown atomic.Int64
	done := make(chan string, 2)
	go func() { // sshd → relay
		buf := make([]byte, SSHDChunk)
		for {
			n, err := sshd.Read(buf)
			if n > 0 {
				if werr := ws.WriteMessage(wsclient.OpBinary, buf[:n]); werr != nil {
					done <- "relay write: " + werr.Error()
					return
				}
				ndown.Add(int64(n))
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					done <- "sshd closed"
				} else {
					done <- "sshd error: " + err.Error()
				}
				return
			}
		}
	}()
	go func() { // relay → sshd
		for {
			op, data, err := ws.ReadMessage()
			if err != nil {
				var ce *wsclient.CloseError
				var ne net.Error
				switch {
				case errors.As(err, &ce):
					done <- fmt.Sprintf("relay closed %d", ce.Code)
				case errors.As(err, &ne) && ne.Timeout():
					done <- "nothing heard from the relay"
				default:
					done <- "relay error: " + err.Error()
				}
				return
			}
			if op != wsclient.OpBinary {
				done <- "text frame"
				return
			}
			if _, err := sshd.Write(data); err != nil {
				done <- "sshd write: " + err.Error()
				return
			}
			nup.Add(int64(len(data)))
		}
	}()

	ended := 0
	select {
	case why = <-done:
		ended = 1
	case <-ctx.Done():
		why = "connector stopping"
	}
	grace := r.closeGrace
	switch {
	case why == "sshd closed":
		// After its last bytes (writes are in order): close, and wait for the relay's answer.
		ws.WriteClose(wsclient.CloseNormal, "")
	case why == "text frame":
		ws.WriteClose(wsclient.ClosePolicyViolation, "binary only")
	case why == "connector stopping":
		ws.WriteClose(wsclient.CloseGoingAway, "connector stopping")
		grace = min(grace, time.Second)
	case strings.HasPrefix(why, "sshd "):
		ws.WriteClose(wsclient.CloseInternalError, "sshd error")
	default:
		// The relay closed (its close is answered) or failed: nothing to wait for.
		ws.Close()
	}
	beforeClose()
	sshd.Close()
	// The copiers end: the relay reader on the relay's close (or when the grace is over), the
	// sshd reader on the closed sshd.
	t := time.NewTimer(grace)
	defer t.Stop()
wait:
	for ended < 2 {
		select {
		case <-done:
			ended++
		case <-t.C:
			break wait
		}
	}
	ws.Close()
	for ; ended < 2; ended++ {
		<-done
	}
	return nup.Load(), ndown.Load(), why
}

// sessionFileRE: what prepareSessionsDir may remove (ours, from an earlier run).
var sessionFileRE = regexp.MustCompile(`^([0-9A-Fa-f.:]+_[0-9]{1,5}|\.tmp-.*)$`)

// prepareSessionsDir makes the sessions directory, or turns the sessions files off (with one
// warning) when it can't or can't write there (a read-only root file system without a volume
// mounted on it), and removes files an earlier run left: a port they name may be reused. The
// directory must be the connector's own: any .tmp-* file in it is removed.
func (r *Runner) prepareSessionsDir() {
	if r.sessionsDir == "" {
		return
	}
	off := func(err error) {
		dir := r.sessionsDir
		r.sessionsDir = "" // before the line, as everywhere: what is logged has happened
		r.log.event("warning", "what", "sessions-dir", "why", err.Error()+
			"; sessions files are off, so the gate won't log relay clients. Mount a writable volume (an emptyDir) on "+dir)
	}
	if err := os.MkdirAll(r.sessionsDir, 0o755); err != nil {
		off(err)
		return
	}
	probe, err := os.CreateTemp(r.sessionsDir, ".tmp-")
	if err != nil {
		off(err)
		return
	}
	probe.Close()
	os.Remove(probe.Name())
	entries, err := os.ReadDir(r.sessionsDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() && sessionFileRE.MatchString(e.Name()) {
			os.Remove(filepath.Join(r.sessionsDir, e.Name()))
		}
	}
}

// SessionFile is a session's entry in the sessions directory, named <ip>_<port> after the
// address sshd sees (SSH_CLIENT): the gate reads it to log who the relay says the client is.
type SessionFile struct {
	Time    string `json:"time"`
	Relay   string `json:"relay"`
	Client  string `json:"client,omitempty"` // none when the relay claimed none
	Session string `json:"session"`
}

// SessionFileName is the name of the entry for the address sshd sees.
func SessionFileName(ip net.IP, port int) string { return ip.String() + "_" + strconv.Itoa(port) }

// writeSessionFile writes it atomically (a temporary file renamed); "" when off or failed.
func (r *Runner) writeSessionFile(local net.Addr, relay, client, session string) string {
	ta, ok := local.(*net.TCPAddr)
	if r.sessionsDir == "" || !ok {
		return ""
	}
	path := filepath.Join(r.sessionsDir, SessionFileName(ta.IP, ta.Port))
	b, _ := json.Marshal(SessionFile{Time: time.Now().UTC().Format("2006-01-02T15:04:05Z"), Relay: relay, Client: client, Session: session})
	f, err := os.CreateTemp(r.sessionsDir, ".tmp-")
	if err == nil {
		_, err = f.Write(append(b, '\n'))
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			err = os.Chmod(f.Name(), 0o644)
		}
		if err == nil {
			err = os.Rename(f.Name(), path)
		}
		if err != nil {
			os.Remove(f.Name())
		}
	}
	if err != nil {
		r.log.limited("sessions-file", "warning", "what", "sessions-file", "why", err.Error())
		return ""
	}
	r.filesMu.Lock()
	if r.files == nil {
		r.files = map[string]bool{}
	}
	r.files[path] = true
	r.filesMu.Unlock()
	return path
}

func (r *Runner) removeSessionFile(path string) {
	r.filesMu.Lock()
	delete(r.files, path)
	r.filesMu.Unlock()
	os.Remove(path)
}

// removeSessionFiles removes those of sessions still open (at shutdown, before the exit cuts them).
func (r *Runner) removeSessionFiles() {
	r.filesMu.Lock()
	defer r.filesMu.Unlock()
	for path := range r.files {
		os.Remove(path)
		delete(r.files, path)
	}
}
