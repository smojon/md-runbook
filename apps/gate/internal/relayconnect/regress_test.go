package relayconnect

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/smojon/md-runbook/apps/gate/internal/wsclient"
)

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
