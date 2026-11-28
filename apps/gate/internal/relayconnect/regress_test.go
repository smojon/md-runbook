package relayconnect

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/smojon/md-runbook/apps/gate/internal/wsclient"
)

// The sessions file exists before the relay-session line and before sshd gets its first byte
// (the gate reads it after login, which needs those bytes). macOS CI once read it between the
// line and the file, when the line came first.
func TestSessionFileBeforeFirstByte(t *testing.T) {
	fr := newFakeRelay(t, false)
	found := make(chan error, 1)
	dirs := make(chan string, 1)
	sshd := newSSHD(t, func(c net.Conn) {
		dir := <-dirs
		b := make([]byte, 1)
		if _, err := c.Read(b); err != nil {
			found <- err
			return
		}
		ra := c.RemoteAddr().(*net.TCPAddr)
		_, err := os.Stat(filepath.Join(dir, SessionFileName(ra.IP, ra.Port)))
		found <- err
		io.Copy(io.Discard, c)
	})
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	dirs <- h.r.sessionsDir
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	a := recv(t, fr.accepts, "the data socket")
	a.c.WriteMessage(wsclient.OpBinary, []byte("S"))
	if err := recv(t, found, "sshd's first byte"); err != nil {
		t.Fatalf("no sessions file when the first byte reached sshd: %v", err)
	}
	ev := h.log.waitEvent(t, "relay-session", 1)
	host, port, _ := net.SplitHostPort(ev["local"])
	p, _ := strconv.Atoi(port)
	if _, err := os.Stat(filepath.Join(h.r.sessionsDir, SessionFileName(net.ParseIP(host), p))); err != nil {
		t.Fatalf("no sessions file once relay-session is logged: %v", err)
	}
}

// At the end: the sessions file is gone before sshd's connection closes (its port may be reused
// at once) and before the relay-session-end line. macOS CI once found it left after the line,
// when it went in a defer after the line. Both ends: the relay closes, or sshd does.
func TestSessionFileGoneAtTheEnd(t *testing.T) {
	for _, relayCloses := range []bool{true, false} {
		t.Run(map[bool]string{true: "relay closes", false: "sshd closes"}[relayCloses], func(t *testing.T) {
			fr := newFakeRelay(t, false)
			atEOF := make(chan error, 1)
			dirs := make(chan string, 1)
			sshd := newSSHD(t, func(c net.Conn) {
				dir := <-dirs
				ra := c.RemoteAddr().(*net.TCPAddr)
				file := filepath.Join(dir, SessionFileName(ra.IP, ra.Port))
				b := make([]byte, 1)
				c.Read(b) // the relay's first byte: the session runs
				if !relayCloses {
					return // sshd ends the session
				}
				io.Copy(io.Discard, c) // until the connector closes it
				_, err := os.Stat(file)
				if err == nil {
					err = errors.New("still there when sshd's connection closed")
				} else if os.IsNotExist(err) {
					err = nil
				}
				atEOF <- err
			})
			h := newHarness(t, sshd.ln.Addr().String(), fr.url())
			dirs <- h.r.sessionsDir
			h.start(t)
			ctl := recv(t, fr.ctl, "the control socket")
			offer(t, ctl, newID(), "203.0.113.5")
			a := recv(t, fr.accepts, "the data socket")
			ev := h.log.waitEvent(t, "relay-session", 1)
			a.c.WriteMessage(wsclient.OpBinary, []byte("S"))
			if relayCloses {
				a.c.WriteClose(wsclient.CloseNormal, "")
				if err := recv(t, atEOF, "sshd's EOF"); err != nil {
					t.Fatal(err)
				}
			}
			h.log.waitEvent(t, "relay-session-end", 1)
			host, port, _ := net.SplitHostPort(ev["local"])
			p, _ := strconv.Atoi(port)
			if _, err := os.Stat(filepath.Join(h.r.sessionsDir, SessionFileName(net.ParseIP(host), p))); !os.IsNotExist(err) {
				t.Fatalf("sessions file left once relay-session-end is logged: %v", err)
			}
		})
	}
}

// The relay's review fixes (pair-relay c5de340).

// A late accept (the relay handed the session to another connector): 404 on the accept socket
// drops that session only. No 5-minute wait, the control socket stays, the next offer pairs.
func TestLateAccept404(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.acceptStatus = http.StatusNotFound
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	if ev := h.log.waitEvent(t, "relay-session-failed", 1); !strings.Contains(ev["why"], "404") {
		t.Fatalf("%v", ev)
	}
	recv(t, sshd.closed, "sshd closed")
	fr.mu.Lock()
	fr.acceptStatus = 0
	fr.mu.Unlock()
	offer(t, ctl, newID(), "203.0.113.5")
	recv(t, fr.accepts, "the next data socket")
	select {
	case d := <-h.sleeps:
		t.Fatalf("the control loop backed off (%v)", d)
	default:
	}
	if n := len(h.log.events("relay-down")) + len(h.log.events("relay-refused")); n != 0 {
		t.Fatalf("the control socket went down:\n%s", h.log.String())
	}
}

// client "?": no claim. Nothing dropped, no client in the sessions file.
func TestClientQuestionMark(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "?")
	recv(t, fr.accepts, "the data socket")
	remote := recv(t, sshd.remotes, "the sshd connection").(*net.TCPAddr)
	ev := h.log.waitEvent(t, "relay-session", 1)
	if ev["client"] != "" || ev["client_dropped"] != "" {
		t.Fatalf("%v", ev)
	}
	file := filepath.Join(h.r.sessionsDir, SessionFileName(remote.IP, remote.Port))
	b, err := os.ReadFile(file)
	for end := time.Now().Add(5 * time.Second); err != nil && time.Now().Before(end); b, err = os.ReadFile(file) {
		time.Sleep(10 * time.Millisecond) // written just after the relay-session line
	}
	var m map[string]any
	if err != nil || json.Unmarshal(b, &m) != nil {
		t.Fatalf("%s %v", b, err)
	}
	if _, has := m["client"]; has {
		t.Fatalf("a client in %s", b)
	}
}

// The client's odd close code reaches the data socket as 1011: an ordinary end, not an error.
func TestRelayClosesDataSocket1011(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	a := recv(t, fr.accepts, "the data socket")
	a.c.WriteClose(wsclient.CloseInternalError, "")
	_, _, err := a.c.ReadMessage()
	var ce *wsclient.CloseError
	if !errors.As(err, &ce) || ce.Code != wsclient.CloseInternalError {
		t.Fatalf("the connector answered %v", err)
	}
	if end := h.log.waitEvent(t, "relay-session-end", 1); end["why"] != "relay closed 1011" {
		t.Fatalf("%v", end)
	}
	recv(t, sshd.closed, "sshd closed")
}

// Review of pair-go (2026-11-28).

// A huge Retry-After wrapped round to a short wait.
func TestRetryAfterOverflow(t *testing.T) {
	now := time.Now()
	for ra, want := range map[string]time.Duration{"300": 5 * time.Minute, "299": 299 * time.Second, "10000000000": 5 * time.Minute,
		"9223372037": 5 * time.Minute, "18446744074": 5 * time.Minute, "99999999999999999": 5 * time.Minute,
		"99999999999999999999999": time.Minute} {
		b := backoff{rand: func() float64 { return 0.5 }}
		if d := b.next(ending{status: http.StatusTooManyRequests, retryAfter: ra}, now); d != want {
			t.Errorf("Retry-After %s: %v, want %v", ra, d, want)
		}
	}
}

// A relay (or proxy) that echoes the offered subprotocols: the token never reaches the log (the
// harness's cleanup checks the whole log).
func TestNoTokenInLogFromEchoingRelay(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nc, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer nc.Close()
		nc.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
			wsclient.AcceptKey(r.Header.Get("Sec-WebSocket-Key")) + "\r\nSec-WebSocket-Protocol: " + r.Header.Get("Sec-WebSocket-Protocol") + "\r\n\r\n"))
	}))
	defer srv.Close()
	h := newHarness(t, "127.0.0.1:1", "ws"+strings.TrimPrefix(srv.URL, "http"))
	h.start(t)
	recv(t, h.sleeps, "a backoff")
	if down := h.log.waitEvent(t, "relay-down", 1); !strings.Contains(down["why"], "more than one subprotocol") {
		t.Fatalf("%v", down)
	}
}

func TestLogScrubsTokensAndCutsOnRunes(t *testing.T) {
	var buf syncBuffer
	l := &logger{w: &buf}
	l.event("x", "why", "server said token."+testToken+", ok", "long", strings.Repeat("é", 400))
	if s := buf.String(); strings.Contains(s, testToken) || !strings.Contains(s, "mdrbc-REDACTED") {
		t.Fatalf("%s", s)
	}
	ev := buf.events("x")[0]
	if !utf8.ValidString(ev["long"]) || len(ev["long"]) > MaxValue {
		t.Fatalf("cut %d bytes, valid %v", len(ev["long"]), utf8.ValidString(ev["long"]))
	}
	if cut("aé", 2) != "a" || cut("abc", 2) != "ab" || cut("ab", 5) != "ab" {
		t.Fatal("cut")
	}
}

func TestLimitedLog(t *testing.T) {
	var buf syncBuffer
	l := &logger{w: &buf, every: 200 * time.Millisecond}
	for i := 0; i < 5; i++ {
		l.limited("k", "relay-message-ignored", "t", "x")
		l.limited("other", "relay-session-refused", "why", "busy")
	}
	if n := len(buf.events("relay-message-ignored")); n != 1 {
		t.Fatalf("%d lines", n)
	}
	time.Sleep(250 * time.Millisecond)
	l.limited("k", "relay-message-ignored", "t", "y")
	ev := buf.events("relay-message-ignored")
	if len(ev) != 2 || ev[1]["suppressed"] != "4" || len(buf.events("relay-session-refused")) != 1 {
		t.Fatalf("%v\n%s", ev, buf.String())
	}
}

// flush: each key's count of events left out since its last line, on the last one left out;
// nothing for a key with none.
func TestLimitedLogFlush(t *testing.T) {
	var buf syncBuffer
	l := &logger{w: &buf, every: time.Hour}
	l.limited("k", "relay-message-ignored", "t", "a")
	l.limited("k", "relay-message-ignored", "t", "b")
	l.limited("k", "relay-message-ignored", "t", "c")
	l.limited("quiet", "relay-session-refused", "why", "busy")
	l.flush()
	ev := buf.events("relay-message-ignored")
	if len(ev) != 2 || ev[1]["t"] != "c" || ev[1]["suppressed"] != "2" || len(buf.events("relay-session-refused")) != 1 {
		t.Fatalf("%s", buf.String())
	}
	l.flush()
	if n := len(buf.events("relay-message-ignored")); n != 2 {
		t.Fatalf("flushed twice: %s", buf.String())
	}
}

// Failed sessions are limited per relay and status: a 404 isn't hidden by a 410 burst. At the
// stop, the count left out is logged before the stop event.
func TestSessionFailedLimitedPerStatusAndFlushedAtStop(t *testing.T) {
	fr := newFakeRelay(t, false)
	setStatus := func(s int) {
		fr.mu.Lock()
		fr.acceptStatus = s
		fr.mu.Unlock()
	}
	setStatus(http.StatusGone)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	h.log.waitEvent(t, "relay-session-failed", 1)
	recv(t, sshd.closed, "sshd closed")
	setStatus(http.StatusNotFound)
	offer(t, ctl, newID(), "203.0.113.5")
	if ev := h.log.waitEvent(t, "relay-session-failed", 2); !strings.Contains(ev["why"], "404") {
		t.Fatalf("%v", ev)
	}
	recv(t, sshd.closed, "sshd closed")
	setStatus(http.StatusGone)
	offer(t, ctl, newID(), "203.0.113.5")
	recv(t, sshd.closed, "sshd closed")
	if n := len(h.log.events("relay-session-failed")); n != 2 {
		t.Fatalf("the second 410 wasn't limited:\n%s", h.log.String())
	}
	h.stop(t)
	ev := h.log.events("relay-session-failed")
	if len(ev) != 3 || ev[2]["suppressed"] != "1" || !strings.Contains(ev[2]["why"], "410") {
		t.Fatalf("%s", h.log.String())
	}
	lines := strings.Split(strings.TrimSpace(h.log.String()), "\n")
	if !strings.Contains(lines[len(lines)-1], `"event":"stop"`) {
		t.Fatalf("stop isn't last:\n%s", h.log.String())
	}
}

// Fields by their exact names: "T" or "ID" are not t or id.
func TestParseMessageCaseSensitive(t *testing.T) {
	m, ok := parseMessage([]byte(`{"t":"x","T":"session"}`))
	if !ok || m.T != "x" {
		t.Fatalf("%+v %v", m, ok)
	}
	m, ok = parseMessage([]byte(`{"t":"session","ID":"AAAAAAAAAAAAAAAAAAAAAA","id":"BBBBBBBBBBBBBBBBBBBBBB","Client":"1.2.3.4"}`))
	if !ok || m.ID != "BBBBBBBBBBBBBBBBBBBBBB" || m.Client != "" {
		t.Fatalf("%+v %v", m, ok)
	}
	if m, ok := parseMessage([]byte(`{"t":"session","id":7}`)); !ok || !m.bad {
		t.Fatalf("%+v %v", m, ok)
	}
}

// Shutdown: sessions files of sessions still open go too.
func TestRemoveSessionFilesAtShutdown(t *testing.T) {
	r := NewRunner(Config{MaxSessions: 1, SessionsDir: t.TempDir()}, &syncBuffer{})
	r.prepareSessionsDir()
	path := r.writeSessionFile(&net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 40001}, "ws://127.0.0.1:1", "203.0.113.5", "abcdefgh")
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	r.removeSessionFiles()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("left: %v", err)
	}
}

// A sessions directory that can't be written (a read-only root file system): one warning at
// start, sessions files off.
func TestSessionsDirNotWritable(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root writes anyway")
	}
	dir := filepath.Join(t.TempDir(), "ro")
	os.Mkdir(dir, 0o555)
	var buf syncBuffer
	r := NewRunner(Config{MaxSessions: 1, SessionsDir: dir}, &buf)
	r.prepareSessionsDir()
	ev := buf.events("warning")
	if r.sessionsDir != "" || len(ev) != 1 || !strings.Contains(ev[0]["why"], "emptyDir") {
		t.Fatalf("%q %v", r.sessionsDir, ev)
	}
	if r.writeSessionFile(&net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1}, "", "", "") != "" || len(buf.events("warning")) != 1 {
		t.Fatal("a sessions file, or another warning")
	}
}
