package relayconnect

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/smojon/md-runbook/apps/gate/internal/wsclient"
)

const testToken = "mdrbc-0123456789abcdefghijklmnopqrstuv"

// ---- a relay speaking the pairing protocol (section 1), in httptest ----

type refusal struct {
	status     int
	retryAfter string
}

type accepted struct {
	id string
	c  *wsclient.Conn
}

type fakeRelay struct {
	t     *testing.T
	srv   *httptest.Server
	hello string
	token string // the connector token it takes (default testToken)

	mu           sync.Mutex
	refusals     []refusal
	acceptStatus int

	conns   []*wsclient.Conn
	offered []string // "PATH TOKEN" for each request: which token it heard where

	ctl     chan *wsclient.Conn
	accepts chan accepted
	names   chan string
	gone    chan struct{}
}

func newFakeRelay(t *testing.T, tlsServer bool) *fakeRelay {
	t.Helper()
	fr := &fakeRelay{t: t, hello: `{"t":"hello","relay":"r1","ping":30}`, token: testToken,
		ctl: make(chan *wsclient.Conn, 16), accepts: make(chan accepted, 16), names: make(chan string, 16), gone: make(chan struct{})}
	fr.srv = httptest.NewUnstartedServer(http.HandlerFunc(fr.serve))
	fr.srv.Config.ErrorLog = log.New(io.Discard, "", 0) // TestPrivateCA's refused handshakes
	if tlsServer {
		fr.srv.StartTLS()
	} else {
		fr.srv.Start()
	}
	// Registered before the harness's: runs after the connector stopped.
	t.Cleanup(func() {
		close(fr.gone)
		fr.srv.Close()
		fr.mu.Lock()
		defer fr.mu.Unlock()
		for _, c := range fr.conns {
			c.Close()
		}
	})
	return fr
}

func (fr *fakeRelay) track(c *wsclient.Conn) {
	fr.mu.Lock()
	fr.conns = append(fr.conns, c)
	fr.mu.Unlock()
}

func send[T any](fr *fakeRelay, ch chan T, v T) {
	select {
	case ch <- v:
	case <-fr.gone:
	}
}

func (fr *fakeRelay) url() string {
	if strings.HasPrefix(fr.srv.URL, "https") {
		return "wss" + strings.TrimPrefix(fr.srv.URL, "https")
	}
	return "ws" + strings.TrimPrefix(fr.srv.URL, "http")
}

func (fr *fakeRelay) refuseNext(rs ...refusal) {
	fr.mu.Lock()
	fr.refusals = append(fr.refusals, rs...)
	fr.mu.Unlock()
}

func (fr *fakeRelay) serve(w http.ResponseWriter, r *http.Request) {
	fr.mu.Lock()
	for _, p := range wsclient.OfferedProtocols(r) {
		if tok, ok := strings.CutPrefix(p, "token."); ok {
			fr.offered = append(fr.offered, r.URL.Path+" "+tok)
		}
	}
	fr.mu.Unlock()
	if !wsclient.Offered(r, "token."+fr.token) || !wsclient.Offered(r, Subprotocol) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	switch r.URL.Path {
	case ControlPath:
		fr.mu.Lock()
		var rf *refusal
		if len(fr.refusals) > 0 {
			rf = &fr.refusals[0]
			fr.refusals = fr.refusals[1:]
		}
		fr.mu.Unlock()
		if rf != nil {
			if rf.retryAfter != "" {
				w.Header().Set("Retry-After", rf.retryAfter)
			}
			w.WriteHeader(rf.status)
			return
		}
		c, err := wsclient.Upgrade(w, r, Subprotocol, MaxControl)
		if err != nil {
			return
		}
		fr.track(c)
		if fr.hello != "" {
			c.WriteMessage(wsclient.OpText, []byte(fr.hello))
		}
		send(fr, fr.names, r.URL.Query().Get("name"))
		send(fr, fr.ctl, c)
	case AcceptPath:
		fr.mu.Lock()
		status := fr.acceptStatus
		fr.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		c, err := wsclient.Upgrade(w, r, Subprotocol, 4<<20)
		if err != nil {
			return
		}
		fr.track(c)
		send(fr, fr.accepts, accepted{r.URL.Query().Get("id"), c})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func recv[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(10 * time.Second):
		t.Fatalf("waited 10 s for %s", what)
	}
	var zero T
	return zero
}

func newID() string {
	var b [16]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func offer(t *testing.T, ctl *wsclient.Conn, id, client string) {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"t": "session", "id": id, "client": client})
	if err := ctl.WriteMessage(wsclient.OpText, b); err != nil {
		t.Fatal(err)
	}
}

// ---- sshd stand-ins ----

type fakeSSHD struct {
	ln      net.Listener
	remotes chan net.Addr
	closed  chan struct{} // one per connection that saw EOF from the connector
}

// newSSHD: handle runs per connection (nil: echo).
func newSSHD(t *testing.T, handle func(net.Conn)) *fakeSSHD {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	s := &fakeSSHD{ln: ln, remotes: make(chan net.Addr, 16), closed: make(chan struct{}, 16)}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.remotes <- c.RemoteAddr()
			go func() {
				defer c.Close()
				if handle != nil {
					handle(c)
					return
				}
				io.Copy(c, c)
				s.closed <- struct{}{}
			}()
		}
	}()
	return s
}

// ---- the runner under test ----

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func (s *syncBuffer) events(name string) []map[string]string {
	var out []map[string]string
	for _, line := range strings.Split(strings.TrimSpace(s.String()), "\n") {
		var m map[string]string
		if json.Unmarshal([]byte(line), &m) == nil && m["event"] == name {
			out = append(out, m)
		}
	}
	return out
}

// waitEvent waits for the n-th event called name.
func (s *syncBuffer) waitEvent(t *testing.T, name string, n int) map[string]string {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if ev := s.events(name); len(ev) >= n {
			return ev[n-1]
		}
	}
	t.Fatalf("no event %s #%d in:\n%s", name, n, s.String())
	return nil
}

type harness struct {
	r      *Runner
	log    *syncBuffer
	sleeps chan time.Duration
	clock  atomic.Int64 // ns added to the fake clock
	cancel context.CancelFunc
	done   chan struct{}
}

func tokenFile(t *testing.T, token string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(f, []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return f
}

func newHarness(t *testing.T, sshd string, relays ...string) *harness {
	t.Helper()
	tf := tokenFile(t, testToken)
	cfg := Config{Relays: relays, Name: "ci-ops", TokenFiles: slices.Repeat([]string{tf}, len(relays)), SSHD: sshd,
		MaxSessions: 4, SessionsDir: filepath.Join(t.TempDir(), "sessions")}
	h := &harness{log: &syncBuffer{}, sleeps: make(chan time.Duration, 100), done: make(chan struct{})}
	h.r = NewRunner(cfg, h.log)
	base := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	h.r.now = func() time.Time { return base.Add(time.Duration(h.clock.Load())) }
	h.r.sleep = h.fakeSleep
	h.r.rand = func() float64 { return 1 }
	h.r.closeGrace = 2 * time.Second
	return h
}

// fakeSleep records the wait and sleeps 20 ms instead (a loop that keeps failing doesn't spin).
func (h *harness) fakeSleep(ctx context.Context, d time.Duration) bool {
	select {
	case h.sleeps <- d:
	default:
	}
	return sleepCtx(ctx, 20*time.Millisecond)
}

func (h *harness) start(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	go func() { h.r.Run(ctx); close(h.done) }()
	t.Cleanup(func() {
		h.stop(t)
		if strings.Contains(h.log.String(), testToken) {
			t.Errorf("a token in the log:\n%s", h.log.String())
		}
	})
}

func (h *harness) stop(t *testing.T) {
	h.cancel()
	select {
	case <-h.done:
	case <-time.After(10 * time.Second):
		t.Error("Run didn't stop")
	}
}

// ---- tests ----

func TestRelayURL(t *testing.T) {
	for in, want := range map[string]string{
		"wss://relay.example.net":        "wss://relay.example.net",
		" wss://relay.example.net/ ":     "wss://relay.example.net",
		"https://relay.example.net:8443": "wss://relay.example.net:8443",
		"wss://relay.example.net/r1/":    "wss://relay.example.net/r1",
		"ws://127.0.0.1:8022":            "ws://127.0.0.1:8022",
		"ws://localhost:8022":            "ws://localhost:8022",
		"http://localhost":               "ws://localhost",
		"WSS://[2001:db8::1]:443":        "wss://[2001:db8::1]:443",
	} {
		if got, problem := RelayURL(in); got != want || problem != "" {
			t.Errorf("%q: %q %q, want %q", in, got, problem, want)
		}
	}
	for _, in := range []string{"", "relay.example.net", "ws://relay.example.net", "ws://10.0.0.1:80", "ws://[::1]:8022",
		"wss://user:pw@relay.example.net", "wss://relay.example.net/?token=x", "wss://relay.example.net#x", "ftp://relay.example.net",
		"wss://", "wss://relay.example.net:0", "wss://relay.example.net:99999", "wss://relay .example.net", `wss://relay\example`} {
		if got, problem := RelayURL(in); problem == "" {
			t.Errorf("%q accepted as %q", in, got)
		}
	}
}

func TestLoad(t *testing.T) {
	good := tokenFile(t, testToken)
	env := func(kv ...string) func(string) string {
		m := map[string]string{EnvURLs: "wss://r1.example.net,wss://r2.example.net", EnvName: "prod-eu", EnvTokenFile: good}
		for i := 0; i+1 < len(kv); i += 2 {
			m[kv[i]] = kv[i+1]
		}
		return func(k string) string { return m[k] }
	}
	cfg, _, err := Load(env())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(cfg.Relays, " ") != "wss://r1.example.net wss://r2.example.net" || cfg.SSHD != DefaultSSHD ||
		cfg.MaxSessions != 16 || cfg.SessionsDir != DefaultSessionsDir || cfg.Spread != (runtime.GOOS == "linux") {
		t.Fatalf("%+v", cfg)
	}
	cfg, _, err = Load(env(EnvSpread, "no", EnvMaxSessions, "3", EnvSSHD, "127.0.0.1:22", EnvSessionsDir, "/tmp/s"))
	if err != nil || cfg.Spread || cfg.MaxSessions != 3 || cfg.SSHD != "127.0.0.1:22" || cfg.SessionsDir != "/tmp/s" {
		t.Fatalf("%+v %v", cfg, err)
	}
	if runtime.GOOS == "linux" {
		if cfg, w, _ := Load(env(EnvSSHD, "sshd.internal:22")); cfg.Spread || len(w) == 0 {
			t.Fatalf("spreading for a non-loopback sshd: %+v %v", cfg, w)
		}
	}

	for name, tc := range map[string]struct {
		env  func(string) string
		want string
	}{
		"nothing":       {func(string) string { return "" }, EnvURLs + " is not set"},
		"no name":       {env(EnvName, ""), EnvName + " is not set"},
		"bad name":      {env(EnvName, "Prod_EU"), EnvName},
		"no token file": {env(EnvTokenFile, ""), EnvTokenFile + " is not set"},
		"missing file":  {env(EnvTokenFile, filepath.Join(t.TempDir(), "none")), EnvTokenFile},
		"client token":  {env(EnvTokenFile, tokenFile(t, "0123456789abcdefghijklmnopqrstuvwxyz")), "starts with mdrbc-"},
		"short token":   {env(EnvTokenFile, tokenFile(t, "mdrbc-short")), "at least 32 characters after mdrbc-"},
		// The relay's floor (apps/relay config.ts): 31 after the prefix is one short.
		"31 after prefix": {env(EnvTokenFile, tokenFile(t, "mdrbc-0123456789abcdefghijklmnopqrstu")), `"$(openssl rand -hex 32)"`},
		"token chars":     {env(EnvTokenFile, tokenFile(t, "mdrbc-0123456789abcdef ghijklmnopqrstuvwxyz")), "character"},
		"ws:// remote":    {env(EnvURLs, "ws://r1.example.net"), "use wss://"},
		"twice":           {env(EnvURLs, "wss://r1.example.net,wss://r1.example.net/"), "listed twice"},
		"empty entry":     {env(EnvURLs, "wss://r1.example.net,"), "empty entry"},
		"sshd":            {env(EnvSSHD, "2222"), EnvSSHD},
		"max sessions":    {env(EnvMaxSessions, "0"), EnvMaxSessions},
		"max sessions 2":  {env(EnvMaxSessions, "many"), EnvMaxSessions},
		"spread":          {env(EnvSpread, "maybe"), EnvSpread},
		"ca file":         {env(EnvCAFile, good), EnvCAFile},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := Load(tc.env)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("%v, want %q", err, tc.want)
			}
			if strings.Contains(err.Error(), testToken) {
				t.Fatal("the token in an error")
			}
		})
	}

	var stderr bytes.Buffer
	if code := Main(context.Background(), []string{"md-runbook-relay-connect"}, func(string) string { return "" }, &stderr); code != 2 ||
		!strings.Contains(stderr.String(), "md-runbook-relay-connect: "+EnvURLs+" is not set") ||
		!strings.Contains(stderr.String(), EnvName+" is not set") || !strings.Contains(stderr.String(), EnvTokenFile+" is not set") {
		t.Fatalf("exit %d:\n%s", code, stderr.String())
	}
	if code := Main(context.Background(), []string{"x", "--token", "t"}, env(), &stderr); code != 2 {
		t.Fatalf("arguments: exit %d", code)
	}
}

func TestTokenFileWarning(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no POSIX modes")
	}
	f := tokenFile(t, testToken)
	for mode, warn := range map[os.FileMode]bool{0o600: false, 0o440: false, 0o400: false, 0o644: true, 0o460: true, 0o604: true} {
		os.Chmod(f, mode)
		if got := tokenFileWarning(f); (got != "") != warn {
			t.Errorf("%04o: %q", mode, got)
		}
	}
}

func TestBackoffPolicy(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	b := backoff{rand: func() float64 { return 1 }}
	var got []time.Duration
	for i := 0; i < 9; i++ {
		got = append(got, b.next(ending{why: "x"}, now))
	}
	want := []time.Duration{1, 2, 4, 8, 16, 32, 60, 60, 60}
	for i := range want {
		if got[i] != want[i]*time.Second {
			t.Fatalf("doubling: %v", got)
		}
	}
	if d := b.next(ending{connected: 61 * time.Second}, now); d != time.Second {
		t.Fatalf("after 61 s connected: %v, want the first step again", d)
	}
	if d := b.next(ending{connected: 59 * time.Second}, now); d != 2*time.Second {
		t.Fatalf("after 59 s connected: %v", d)
	}
	for _, s := range []int{401, 403, 404} {
		if d := b.next(ending{status: s}, now); d != 5*time.Minute {
			t.Fatalf("%d: %v", s, d)
		}
	}
	for ra, want := range map[string]time.Duration{"7": 7 * time.Second, "": 60 * time.Second, "0": time.Second, "86400": 5 * time.Minute,
		now.Add(90 * time.Second).Format(http.TimeFormat): 90 * time.Second, "soon": 60 * time.Second} {
		if d := b.next(ending{status: 429, retryAfter: ra}, now); d != want {
			t.Fatalf("429 Retry-After %q: %v, want %v", ra, d, want)
		}
	}
	for r, want := range map[float64]time.Duration{0: time.Second, 0.5: 3 * time.Second, 1: 5 * time.Second} {
		b := backoff{rand: func() float64 { return r }}
		if d := b.next(ending{closeCode: 1001}, now); d != want {
			t.Fatalf("1001 with rand %v: %v", r, d)
		}
	}
	b = backoff{rand: func() float64 { return 0.25 }}
	if d := b.next(ending{}, now); d != 250*time.Millisecond {
		t.Fatalf("full jitter: %v", d)
	}
}

func TestRegisterAndBackoff(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.refuseNext(refusal{status: 401}, refusal{status: 503}, refusal{status: 503}, refusal{status: 429, retryAfter: "7"}, refusal{status: 502})
	h := newHarness(t, "127.0.0.1:1", fr.url())
	h.start(t)
	var got []time.Duration
	for i := 0; i < 5; i++ {
		got = append(got, recv(t, h.sleeps, "a backoff"))
	}
	// 401: 5 minutes; 503, 503: 1 s, 2 s; 429: Retry-After; 502: 4 s (rand = 1: the ceilings).
	want := []time.Duration{5 * time.Minute, time.Second, 2 * time.Second, 7 * time.Second, 4 * time.Second}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("waits %v, want %v", got, want)
		}
	}
	if name := recv(t, fr.names, "a registration"); name != "ci-ops" {
		t.Fatalf("registered as %q", name)
	}
	recv(t, fr.ctl, "the control socket")
	up := h.log.waitEvent(t, "relay-up", 1)
	if up["relay"] != fr.url() || up["relay_name"] != "r1" || up["ping_s"] != "30" {
		t.Fatalf("%v", up)
	}
	refused := h.log.events("relay-refused")
	if len(refused) != 1 || refused[0]["status"] != "401" || refused[0]["retry_in"] != "5m0s" || refused[0]["token_file"] != h.r.cfg.TokenFiles[0] {
		t.Fatalf("%v", refused)
	}
}

func TestBackoffResetsAfterAMinute(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.refuseNext(refusal{status: 503}, refusal{status: 503}, refusal{status: 503})
	h := newHarness(t, "127.0.0.1:1", fr.url())
	h.start(t)
	for _, want := range []time.Duration{1, 2, 4} {
		if d := recv(t, h.sleeps, "a backoff"); d != want*time.Second {
			t.Fatalf("%v", d)
		}
	}
	ctl := recv(t, fr.ctl, "the control socket")
	h.log.waitEvent(t, "relay-up", 1)
	h.clock.Add(int64(61 * time.Second))
	ctl.WriteClose(wsclient.CloseInternalError, "relay trouble")
	if d := recv(t, h.sleeps, "a backoff"); d != time.Second {
		t.Fatalf("after a minute connected: %v, want 1 s", d)
	}
	ctl = recv(t, fr.ctl, "the control socket again")
	ctl.WriteClose(wsclient.CloseInternalError, "")
	if d := recv(t, h.sleeps, "a backoff"); d != 2*time.Second {
		t.Fatalf("right after: %v, want 2 s", d)
	}
	ctl = recv(t, fr.ctl, "the control socket a third time")
	ctl.WriteClose(wsclient.CloseGoingAway, "restarting")
	if d := recv(t, h.sleeps, "a backoff"); d != 5*time.Second {
		t.Fatalf("1001: %v, want 1-5 s (5 s with rand 1)", d)
	}
	down := h.log.events("relay-down")
	if len(down) < 3 || down[len(down)-1]["why"] != "relay closed 1001 restarting" {
		t.Fatalf("%v", down)
	}
}

func TestKeepalive(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.hello = `{"t":"hello","relay":"r1","ping":1}`
	h := newHarness(t, "127.0.0.1:1", fr.url())
	h.r.pingEvery = 100 * time.Millisecond
	h.r.idleSlack = 0
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	// The relay reads: the connector's pings arrive (and are answered).
	go ctl.ReadMessage()
	for end := time.Now().Add(5 * time.Second); ctl.LastRead().IsZero(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no ping from the connector")
		}
	}
	// The second connection: the relay neither reads nor pings. 2 × 1 s + 0 later, the
	// connector gives up on it.
	ctl.Close()
	recv(t, h.sleeps, "a backoff")
	recv(t, fr.ctl, "the control socket again")
	start := time.Now()
	recv(t, h.sleeps, "a backoff after silence")
	if d := time.Since(start); d < 1500*time.Millisecond || d > 5*time.Second {
		t.Fatalf("gave up after %v, want about 2 s", d)
	}
	if down := h.log.events("relay-down"); !strings.HasPrefix(down[len(down)-1]["why"], "nothing heard for 2s") {
		t.Fatalf("%v", down)
	}
}

// A full session: sshd first, then the data socket; bytes both ways in frames of at most 32 KiB
// from sshd; the sessions file while it runs; the relay closing closes sshd.
func TestSessionSplice(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	id := newID()
	offer(t, ctl, id, "203.0.113.5")
	a := recv(t, fr.accepts, "the data socket")
	if a.id != id {
		t.Fatalf("accept for %q, offered %q", a.id, id)
	}
	remote := recv(t, sshd.remotes, "the sshd connection").(*net.TCPAddr)

	ev := h.log.waitEvent(t, "relay-session", 1)
	if ev["client"] != "203.0.113.5" || ev["session"] != id[:8] || ev["local"] != remote.String() || ev["relay"] != fr.url() {
		t.Fatalf("%v (sshd saw %v)", ev, remote)
	}
	file := filepath.Join(h.r.sessionsDir, SessionFileName(remote.IP, remote.Port))
	var sf SessionFile
	if b, err := os.ReadFile(file); err != nil || json.Unmarshal(b, &sf) != nil || sf.Client != "203.0.113.5" || sf.Relay != fr.url() || sf.Session != id[:8] {
		t.Fatalf("sessions file %s: %+v %v", file, sf, err)
	}

	sent := make([]byte, 600<<10)
	rand.Read(sent)
	go func() {
		for i := 0; i < len(sent); i += 200 << 10 {
			a.c.WriteMessage(wsclient.OpBinary, sent[i:i+200<<10])
		}
	}()
	var back []byte
	for len(back) < len(sent) {
		op, p, err := a.c.ReadMessage()
		if err != nil || op != wsclient.OpBinary {
			t.Fatalf("after %d bytes: %v %v", len(back), op, err)
		}
		if len(p) > SSHDChunk {
			t.Fatalf("a frame of %d bytes from sshd", len(p))
		}
		back = append(back, p...)
	}
	if !bytes.Equal(back, sent) {
		t.Fatal("the bytes came back changed")
	}

	a.c.WriteClose(wsclient.CloseNormal, "")
	recv(t, sshd.closed, "sshd's EOF")
	end := h.log.waitEvent(t, "relay-session-end", 1)
	if end["why"] != "relay closed 1000" || end["up"] != fmt.Sprint(len(sent)) || end["down"] != fmt.Sprint(len(sent)) {
		t.Fatalf("%v", end)
	}
	if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sessions file left: %v", err)
	}
}

// sshd ending: its last bytes, then a graceful close (1000).
func TestSSHDCloses(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, func(c net.Conn) { c.Write([]byte("SSH-2.0-fake\r\nbye")) })
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "2001:db8::7")
	a := recv(t, fr.accepts, "the data socket")
	var got []byte
	for {
		_, p, err := a.c.ReadMessage()
		var ce *wsclient.CloseError
		if errors.As(err, &ce) {
			if ce.Code != wsclient.CloseNormal {
				t.Fatalf("closed with %d", ce.Code)
			}
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, p...)
	}
	if string(got) != "SSH-2.0-fake\r\nbye" {
		t.Fatalf("%q", got)
	}
	if end := h.log.waitEvent(t, "relay-session-end", 1); end["why"] != "sshd closed" {
		t.Fatalf("%v", end)
	}
}

func TestTextFrameOnDataSocket(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	a := recv(t, fr.accepts, "the data socket")
	a.c.WriteMessage(wsclient.OpText, []byte("not SSH"))
	_, _, err := a.c.ReadMessage()
	var ce *wsclient.CloseError
	if !errors.As(err, &ce) || ce.Code != wsclient.ClosePolicyViolation {
		t.Fatalf("%v", err)
	}
	recv(t, sshd.closed, "sshd closed")
}

func readRefusal(t *testing.T, ctl *wsclient.Conn) message {
	t.Helper()
	op, p, err := ctl.ReadMessage()
	var m message
	if err != nil || op != wsclient.OpText || json.Unmarshal(p, &m) != nil || m.T != "refuse" {
		t.Fatalf("%v %q %v", op, p, err)
	}
	return m
}

func TestMaxSessions(t *testing.T) {
	fr := newFakeRelay(t, false)
	hold := make(chan struct{})
	t.Cleanup(func() { close(hold) })
	sshd := newSSHD(t, func(c net.Conn) { <-hold })
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.r.cfg.MaxSessions = 1
	h.r.slots = make(chan struct{}, 1)
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	recv(t, fr.accepts, "the first data socket")
	second := newID()
	offer(t, ctl, second, "203.0.113.6")
	if m := readRefusal(t, ctl); m.ID != second || m.Why != "busy" {
		t.Fatalf("%+v", m)
	}
	select {
	case a := <-fr.accepts:
		t.Fatalf("a data socket for %s past the limit", a.id)
	default:
	}
}

func TestSSHDDown(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	dead := ln.Addr().String()
	ln.Close()
	fr := newFakeRelay(t, false)
	h := newHarness(t, dead, fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	id := newID()
	offer(t, ctl, id, "203.0.113.5")
	if m := readRefusal(t, ctl); m.ID != id || m.Why != "sshd" {
		t.Fatalf("%+v", m)
	}
	if ev := h.log.waitEvent(t, "relay-session-refused", 1); ev["why"] != "sshd" || ev["session"] != id[:8] {
		t.Fatalf("%v", ev)
	}
}

func TestBadOffers(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, "short", "203.0.113.5")
	offer(t, ctl, "../../v1/connect?name=x&y", "203.0.113.5")
	offer(t, ctl, newID()+"A", "203.0.113.5") // 23 characters
	ctl.WriteMessage(wsclient.OpText, []byte(`{"t":"future-thing","more":[1]}`))
	ctl.WriteMessage(wsclient.OpText, []byte(`{"t":"hello","ping":"soon"}`))
	h.log.waitEvent(t, "relay-message-ignored", 1)
	// One line per kind and minute (the relay chooses how many it sends).
	if ev := h.log.events("relay-session-refused"); len(ev) != 1 || ev[0]["why"] != "bad session id" {
		t.Fatalf("%v", ev)
	}
	if ev := h.log.events("relay-message-ignored"); len(ev) != 1 {
		t.Fatalf("%v", ev)
	}
	// Not a message (no JSON object with a string t), or binary: close 1008, then reconnect.
	for i, bad := range []string{"{", `{"x":1}`, `{"t":null}`, `{"t":7}`, `[1]`, "null", ""} {
		if bad == "" {
			ctl.WriteMessage(wsclient.OpBinary, []byte(`{"t":"hello"}`))
		} else {
			ctl.WriteMessage(wsclient.OpText, []byte(bad))
		}
		_, _, err := ctl.ReadMessage()
		var ce *wsclient.CloseError
		if !errors.As(err, &ce) || ce.Code != wsclient.ClosePolicyViolation {
			t.Fatalf("%q: %v", bad, err)
		}
		ctl = recv(t, fr.ctl, "a new control socket")
		want := "not a message on the control socket"
		if bad == "" {
			want = "binary frame on the control socket"
		}
		if down := h.log.waitEvent(t, "relay-down", i+1); down["why"] != want {
			t.Fatalf("%q: %v", bad, down)
		}
	}
}

// The data socket carries the token of the control socket that got the session, even when the
// token file changed since (the relay answers another token with 404).
func TestAcceptUsesTheControlSocketsToken(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	if err := os.WriteFile(h.r.cfg.TokenFiles[0], []byte("mdrbc-rotated-0123456789abcdefghijklmnop\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	id := newID()
	offer(t, ctl, id, "203.0.113.5")
	if a := recv(t, fr.accepts, "the data socket"); a.id != id {
		t.Fatalf("%q", a.id)
	}
	// The next control socket reads the new token (which this relay refuses).
	ctl.WriteClose(wsclient.CloseInternalError, "")
	if ev := h.log.waitEvent(t, "relay-refused", 1); ev["status"] != "401" {
		t.Fatalf("%v", ev)
	}
}

func TestClientLeft(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.acceptStatus = http.StatusGone
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	if ev := h.log.waitEvent(t, "relay-session-failed", 1); !strings.HasPrefix(ev["why"], "the session ended before it paired (410") {
		t.Fatalf("%v", ev)
	}
	recv(t, sshd.closed, "sshd closed")
	// Only that session: the control socket stays, and the next offer pairs.
	fr.mu.Lock()
	fr.acceptStatus = 0
	fr.mu.Unlock()
	offer(t, ctl, newID(), "203.0.113.5")
	recv(t, fr.accepts, "the next data socket")
	if down := h.log.events("relay-down"); len(down) != 0 {
		t.Fatalf("the control socket went down: %v", down)
	}
}

// A third connector for a name gets 429 with Retry-After 2 × ping; 403 (name or source range)
// waits like 401.
func TestRelayStatuses(t *testing.T) {
	fr := newFakeRelay(t, false)
	fr.refuseNext(refusal{status: 429, retryAfter: "60"}, refusal{status: 403}, refusal{status: 404}, refusal{status: 400})
	h := newHarness(t, "127.0.0.1:1", fr.url())
	h.start(t)
	for _, want := range []time.Duration{60 * time.Second, 5 * time.Minute, 5 * time.Minute, time.Second} {
		if d := recv(t, h.sleeps, "a backoff"); d != want {
			t.Fatalf("%v, want %v", d, want)
		}
	}
	if ev := h.log.events("relay-refused"); len(ev) != 2 || ev[0]["status"] != "403" || ev[1]["status"] != "404" {
		t.Fatalf("%v", ev)
	}
}

// The relay's client address is a claim: only an IP address is kept (and logged).
func TestClientClaimFiltered(t *testing.T) {
	for _, s := range []string{"203.0.113.5", "[2001:db8::1]", "::ffff:192.0.2.1"} {
		if ParseClient(s) == nil {
			t.Errorf("%q dropped", s)
		}
	}
	for _, s := range []string{"", "?", "relay.example.net", "203.0.113.5:4000", "fe80::1%eth0", "203.0.113.05", "1.2.3.4\n{\"x\":1}", strings.Repeat("1", 100)} {
		if ip := ParseClient(s); ip != nil {
			t.Errorf("%q kept as %v", s, ip)
		}
	}
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), `evil","via":"forged`)
	a := recv(t, fr.accepts, "the data socket")
	ev := h.log.waitEvent(t, "relay-session", 1)
	if ev["client"] != "" || ev["client_dropped"] == "" || strings.Contains(h.log.String(), "forged") {
		t.Fatalf("%v\n%s", ev, h.log.String())
	}
	a.c.WriteMessage(wsclient.OpBinary, []byte("still works"))
	if _, p, err := a.c.ReadMessage(); err != nil || string(p) != "still works" {
		t.Fatalf("%q %v", p, err)
	}
}

func TestClientKey(t *testing.T) {
	// The relay's own cases (apps/relay/test/relay.test.ts, "groups client addresses").
	for a, want := range map[string]string{
		"192.0.2.1":        "192.0.2.1",
		"::ffff:192.0.2.1": "192.0.2.1",
		"::FFFF:c000:201":  "192.0.2.1",
		"2001:db8:1:2::1":  "2001:db8:1:2::/64",
		"2001:0DB8:0001:0002:ffff:ffff:ffff:ffff": "2001:db8:1:2::/64",
		"[2001:db8::1]":       "2001:db8:0:0::/64",
		"::1":                 "0:0:0:0::/64",
		"::":                  "0:0:0:0::/64",
		"::ffff:0:192.0.2.1":  "192.0.2.1",
		"::ffff:0:c000:201":   "192.0.2.1",
		"::192.0.2.1":         "192.0.2.1",
		"::c000:201":          "192.0.2.1",
		"64:ff9b::192.0.2.1":  "192.0.2.1",
		"64:ff9b::c000:201":   "192.0.2.1",
		"64:ff9b:1::c000:201": "64:ff9b:1:0::/64",
	} {
		if got := ClientKey(ParseClient(a)); got != want {
			t.Errorf("%s: %q, want %q", a, got, want)
		}
	}
}

func TestSpreadSource(t *testing.T) {
	// 127 and the first 3 bytes of SHA-256("203.0.113.5"): `printf 203.0.113.5 | sha256sum` = 440a62...
	if got := SpreadSource("203.0.113.5").String(); got != "127.68.10.98" {
		t.Fatalf("%s", got)
	}
	seen := map[string]bool{}
	for i := 0; i < 1000; i++ {
		ip := SpreadSource(fmt.Sprintf("198.51.100.%d", i))
		if ip[0] != 127 || !ip.IsLoopback() {
			t.Fatalf("%v", ip)
		}
		seen[ip.String()] = true
	}
	if len(seen) < 990 {
		t.Fatalf("only %d sources for 1000 clients", len(seen))
	}
	// Same /64, same source.
	if SpreadSource(ClientKey(ParseClient("2001:db8:1:2::1"))).String() != SpreadSource(ClientKey(ParseClient("2001:db8:1:2:ffff::9"))).String() {
		t.Fatal("one /64, two sources")
	}
}

// On Linux all of 127/8 is local: sshd sees each client's own 127.x source.
func TestSpreadBinding(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("127.x sources are Linux only")
	}
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.r.spread = true
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	for _, client := range []string{"203.0.113.5", "::ffff:203.0.113.5", "2001:db8:1:2::1"} {
		offer(t, ctl, newID(), client)
		remote := recv(t, sshd.remotes, "the sshd connection").(*net.TCPAddr)
		want := SpreadSource(ClientKey(ParseClient(client)))
		if !remote.IP.Equal(want) {
			t.Fatalf("%s: sshd saw %v, want %v", client, remote.IP, want)
		}
		recv(t, fr.accepts, "the data socket")
		file := filepath.Join(h.r.sessionsDir, SessionFileName(remote.IP, remote.Port))
		for end := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Stat(file); err == nil {
				break
			} else if time.Now().After(end) {
				t.Fatalf("no sessions file %s", file)
			}
		}
	}
}

func TestNoSpreadUses127001(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.r.spread = false
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	if remote := recv(t, sshd.remotes, "the sshd connection").(*net.TCPAddr); !remote.IP.Equal(net.IPv4(127, 0, 0, 1)) {
		t.Fatalf("%v", remote)
	}
}

func TestTwoRelays(t *testing.T) {
	r1, r2 := newFakeRelay(t, false), newFakeRelay(t, false)
	r2.hello = `{"t":"hello","relay":"r2","ping":30}`
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), r1.url(), r2.url())
	h.start(t)
	c1 := recv(t, r1.ctl, "relay 1's control socket")
	c2 := recv(t, r2.ctl, "relay 2's control socket")
	offer(t, c2, newID(), "203.0.113.5")
	a := recv(t, r2.accepts, "relay 2's data socket")
	a.c.WriteMessage(wsclient.OpBinary, []byte("via r2"))
	if _, p, err := a.c.ReadMessage(); err != nil || string(p) != "via r2" {
		t.Fatalf("%q %v", p, err)
	}
	// Relay 1 going away doesn't touch relay 2 or its session.
	c1.WriteClose(wsclient.CloseGoingAway, "")
	recv(t, r1.ctl, "relay 1's control socket again")
	a.c.WriteMessage(wsclient.OpBinary, []byte("still"))
	if _, p, err := a.c.ReadMessage(); err != nil || string(p) != "still" {
		t.Fatalf("%q %v", p, err)
	}
	// Relay 1, relay 2, relay 1 again (the connector logs it once it read the hello).
	if up := h.log.waitEvent(t, "relay-up", 3); up["relay"] != r1.url() {
		t.Fatalf("%v", up)
	}
}

// Shutdown: the relay hears 1001 on the control socket and on each session's.
func TestShutdown(t *testing.T) {
	fr := newFakeRelay(t, false)
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), fr.url())
	h.start(t)
	ctl := recv(t, fr.ctl, "the control socket")
	offer(t, ctl, newID(), "203.0.113.5")
	a := recv(t, fr.accepts, "the data socket")
	h.log.waitEvent(t, "relay-session", 1)
	h.cancel()
	for _, c := range []*wsclient.Conn{ctl, a.c} {
		_, _, err := c.ReadMessage()
		var ce *wsclient.CloseError
		if !errors.As(err, &ce) || ce.Code != wsclient.CloseGoingAway {
			t.Fatalf("%v", err)
		}
	}
	h.stop(t)
	h.log.waitEvent(t, "stop", 1)
}

// wss:// with a private CA (MDRB_RELAY_CA_FILE).
func TestPrivateCA(t *testing.T) {
	fr := newFakeRelay(t, true)
	ca := filepath.Join(t.TempDir(), "ca.pem")
	os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: fr.srv.Certificate().Raw}), 0o644)
	tok := tokenFile(t, testToken)
	env := map[string]string{EnvURLs: fr.url(), EnvName: "ci-ops", EnvTokenFile: tok, EnvCAFile: ca, EnvSpread: "no",
		EnvSessionsDir: t.TempDir()}
	cfg, _, err := Load(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, "127.0.0.1:1", fr.url())
	h.r = NewRunner(cfg, h.log)
	h.r.sleep = h.fakeSleep
	h.start(t)
	recv(t, fr.ctl, "the control socket over TLS")

	// Without the CA: the certificate is refused, and the loop backs off.
	h2 := newHarness(t, "127.0.0.1:1", fr.url())
	h2.start(t)
	recv(t, h2.sleeps, "a backoff")
	if down := h2.log.waitEvent(t, "relay-down", 1); !strings.Contains(down["why"], "certificate") {
		t.Fatalf("%v", down)
	}
}

func TestStaleSessionFilesRemoved(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"127.1.2.3_40000", ".tmp-123", "::1_2222", "keep.txt"} {
		os.WriteFile(filepath.Join(dir, n), []byte("{}"), 0o644)
	}
	r := NewRunner(Config{MaxSessions: 1, SessionsDir: dir}, io.Discard)
	r.prepareSessionsDir()
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 || entries[0].Name() != "keep.txt" {
		t.Fatalf("%v", entries)
	}
}
