package relayconnect

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/smojon/md-runbook/apps/gate/internal/wsclient"
)

// The relay protocol (pairing mode, docs/design/relay-pairing.md section 1).
const (
	Subprotocol  = "mdrb-connector.v1"
	ControlPath  = "/v1/connector"
	AcceptPath   = "/v1/connector/accept"
	MaxControl   = 4 << 10            // a control frame's limit, both ways
	MaxFrame     = (256 << 10) + 1024 // the relay's MAX_FRAME: one SSH packet and its framing
	SSHDChunk    = 32 << 10           // sshd is read in chunks of this size
	DefaultPing  = 30                 // seconds, until the relay's hello says otherwise
	UserAgent    = "md-runbook-relay-connect"
	refusedWait  = 5 * time.Minute
	backoffBase  = time.Second
	backoffCap   = 60 * time.Second
	backoffReset = 60 * time.Second
)

// Runner runs the connector. Its unexported fields are for tests.
type Runner struct {
	cfg Config
	log *logger
	tls *tls.Config

	now   func() time.Time
	sleep func(ctx context.Context, d time.Duration) bool
	rand  func() float64

	pingEvery     time.Duration // the connector's own pings on the control socket
	idleSlack     time.Duration // nothing heard for 2 × the relay's ping + this: reconnect
	handshake     time.Duration // the control socket's handshake
	acceptTimeout time.Duration // the data socket's handshake (the relay waits 10 s)
	sshdTimeout   time.Duration
	closeGrace    time.Duration // how long a closing data socket waits for the relay's close

	slots       chan struct{}
	spread      bool
	sessionsDir string
	sessions    sync.WaitGroup

	filesMu sync.Mutex
	files   map[string]bool // the sessions files written and not yet removed
}

// NewRunner makes a runner that logs to w.
func NewRunner(cfg Config, w io.Writer) *Runner {
	return &Runner{
		cfg:           cfg,
		log:           &logger{w: w},
		tls:           cfg.tlsConfig(),
		now:           time.Now,
		sleep:         sleepCtx,
		rand:          rand.Float64,
		pingEvery:     30 * time.Second,
		idleSlack:     10 * time.Second,
		handshake:     15 * time.Second,
		acceptTimeout: 10 * time.Second,
		sshdTimeout:   3 * time.Second,
		closeGrace:    5 * time.Second,
		slots:         make(chan struct{}, cfg.MaxSessions),
		spread:        cfg.Spread,
		sessionsDir:   cfg.SessionsDir,
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// Run keeps a control loop per relay until ctx ends, then closes the sessions (1001) and waits
// for them a moment.
func (r *Runner) Run(ctx context.Context) {
	r.prepareSessionsDir()
	r.log.event("start", "name", r.cfg.Name, "relays", fmt.Sprint(r.cfg.Relays), "sshd", r.cfg.SSHD,
		"max_sessions", strconv.Itoa(r.cfg.MaxSessions), "spread_sources", yesNo(r.spread), "sessions_dir", r.sessionsDir)
	var loops sync.WaitGroup
	for i, base := range r.cfg.Relays {
		loops.Add(1)
		go func() {
			defer loops.Done()
			r.loop(ctx, base, r.cfg.TokenFiles[i])
		}()
	}
	loops.Wait()
	done := make(chan struct{})
	go func() { r.sessions.Wait(); close(done) }()
	// A session's close takes up to about 2 s (1 s for its close frame, 1 s of grace); Kubernetes
	// gives 30 s. Whatever is still open then is cut by the exit: its sessions files go here.
	select {
	case <-done:
	case <-time.After(shutdownWait):
	}
	r.removeSessionFiles()
	r.log.flush()
	r.log.event("stop", "name", r.cfg.Name)
}

// shutdownWait: how long Run waits for its sessions to close after ctx ended.
const shutdownWait = 5 * time.Second

func yesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

// ending is how one control connection ended.
type ending struct {
	status     int    // the HTTP status of a refused handshake
	retryAfter string // its Retry-After
	closeCode  int    // the close code the relay sent
	connected  time.Duration
	why        string
}

// backoff: section 1.6. 1 s doubling to 60 s with full jitter, reset after 60 s connected;
// 401/403/404 wait 5 minutes (the relay locks an address out after 10 failures in 10 minutes:
// that would hit everyone behind the cluster's NAT); 429 waits its Retry-After (1 s to 5 min) or
// 60 s; a relay going away (1001) is back in 1-5 s.
type backoff struct {
	attempt int
	rand    func() float64
}

func (b *backoff) next(e ending, now time.Time) time.Duration {
	if e.connected >= backoffReset {
		b.attempt = 0
	}
	switch {
	case e.status == http.StatusUnauthorized || e.status == http.StatusForbidden || e.status == http.StatusNotFound:
		return refusedWait
	case e.status == http.StatusTooManyRequests:
		if d, ok := retryAfter(e.retryAfter, now); ok {
			return min(max(d, time.Second), refusedWait)
		}
		return backoffCap
	case e.closeCode == wsclient.CloseGoingAway:
		return time.Second + time.Duration(b.rand()*float64(4*time.Second))
	}
	ceiling := backoffCap
	if b.attempt < 6 {
		ceiling = min(backoffBase<<b.attempt, backoffCap)
	}
	b.attempt++
	return time.Duration(b.rand() * float64(ceiling))
}

func retryAfter(s string, now time.Time) (time.Duration, bool) {
	if s == "" {
		return 0, false
	}
	if n, err := strconv.Atoi(s); err == nil && n >= 0 {
		// Clamped before the multiplication: a huge n would wrap round to a short wait.
		return time.Duration(min(n, 86400)) * time.Second, true
	}
	if t, err := http.ParseTime(s); err == nil {
		return t.Sub(now), true
	}
	return 0, false
}

// loop runs a relay's control sockets, each with that relay's own token (tokenFile).
func (r *Runner) loop(ctx context.Context, base, tokenFile string) {
	b := backoff{rand: r.rand}
	for {
		e := r.control(ctx, base, tokenFile)
		if ctx.Err() != nil {
			return
		}
		wait := b.next(e, r.now())
		kv := []string{"relay", base, "why", e.why, "retry_in", wait.Round(time.Millisecond).String()}
		if e.connected > 0 {
			kv = append(kv, "connected_s", strconv.Itoa(int(e.connected.Seconds())))
		}
		switch e.status {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound:
			// Loud: nothing works until someone fixes the token, the name or the relay's files.
			r.log.event("relay-refused", append(kv, "status", strconv.Itoa(e.status), "token_file", tokenFile,
				"fix", "check this relay's token file and "+EnvName+" against the relay's RELAY_CONNECTORS_FILE (and its source ranges), and that the relay runs pairing mode")...)
		default:
			r.log.event("relay-down", kv...)
		}
		if !r.sleep(ctx, wait) {
			return
		}
	}
}

// hello and session: relay → connector. refuse: connector → relay.
type message struct {
	T      string  `json:"t"`
	Relay  string  `json:"relay,omitempty"`
	Ping   float64 `json:"ping,omitempty"`
	ID     string  `json:"id,omitempty"`
	Client string  `json:"client,omitempty"`
	Why    string  `json:"why,omitempty"`

	bad bool // a known t whose other fields don't fit
}

// parseMessage: a JSON object with a string t, or not a message (the relay closes with 1008
// for that, and so do we). Unknown t values are the caller's to ignore. Fields are read by
// their exact names (encoding/json's struct decoding would also take "T" or "ID").
func parseMessage(data []byte) (message, bool) {
	var raw map[string]json.RawMessage
	if json.Unmarshal(data, &raw) != nil || raw == nil {
		return message{}, false
	}
	m := message{}
	if rt := raw["t"]; len(rt) == 0 || rt[0] != '"' || json.Unmarshal(rt, &m.T) != nil {
		return message{}, false
	}
	field := func(name string, dst any) {
		if v, ok := raw[name]; ok && json.Unmarshal(v, dst) != nil {
			m.bad = true
		}
	}
	field("relay", &m.Relay)
	field("ping", &m.Ping)
	field("id", &m.ID)
	field("client", &m.Client)
	field("why", &m.Why)
	if m.bad {
		return message{T: m.T, bad: true}, true
	}
	return m, true
}

// idRE: a session id, 16 random bytes in base64url: 22 characters.
var idRE = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// dial opens a socket with the connector's token. Sessions use the token of the control socket
// that offered them (the relay accepts no other), so a rotated token file is read only for the
// next control socket.
func (r *Runner) dial(ctx context.Context, rawURL, tok string, max int64, timeout time.Duration) (*wsclient.Conn, error) {
	return wsclient.Dial(ctx, rawURL, wsclient.Options{
		Protocols:        []string{Subprotocol, "token." + tok},
		TLS:              r.tls,
		HandshakeTimeout: timeout,
		MaxMessage:       max,
		UserAgent:        UserAgent,
	})
}

// control runs one control connection: register, then take session offers until it ends. The
// relay's token file is read for each control socket (a rotated Secret is picked up), and its
// sessions' data sockets use the same token.
func (r *Runner) control(ctx context.Context, base, tokenFile string) ending {
	tok, err := ReadToken(tokenFile)
	if err != nil {
		return ending{why: err.Error()}
	}
	c, err := r.dial(ctx, base+ControlPath+"?name="+url.QueryEscape(r.cfg.Name), tok, MaxControl, r.handshake)
	if err != nil {
		var he *wsclient.HandshakeError
		if errors.As(err, &he) {
			return ending{status: he.Status, retryAfter: he.RetryAfter, why: fmt.Sprintf("refused %d", he.Status)}
		}
		return ending{why: err.Error()}
	}
	defer c.Close()
	c.SetWriteTimeout(10 * time.Second)
	started := r.now()
	ping := time.Duration(DefaultPing) * time.Second
	c.SetReadIdle(2*ping + r.idleSlack)

	// Shutdown: the relay hears 1001 (going away), then the socket closes.
	stop := context.AfterFunc(ctx, func() {
		c.WriteClose(wsclient.CloseGoingAway, "connector stopping")
		time.AfterFunc(time.Second, func() { c.Close() })
	})
	defer stop()
	pctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(r.pingEvery)
		defer t.Stop()
		for {
			select {
			case <-pctx.Done():
				return
			case <-t.C:
				if c.Ping(nil) != nil {
					return
				}
			}
		}
	}()

	hello := false
	end := func(why string, code int) ending {
		return ending{closeCode: code, connected: r.now().Sub(started), why: why}
	}
	for {
		op, data, err := c.ReadMessage()
		if err != nil {
			var ce *wsclient.CloseError
			var ne net.Error
			switch {
			case errors.As(err, &ce):
				return end(fmt.Sprintf("relay closed %d %s", ce.Code, ce.Reason), ce.Code)
			case errors.As(err, &ne) && ne.Timeout():
				return end("nothing heard for "+(2*ping+r.idleSlack).String(), 0)
			}
			return end(err.Error(), 0)
		}
		if op != wsclient.OpText {
			c.WriteClose(wsclient.ClosePolicyViolation, "text only")
			return end("binary frame on the control socket", 0)
		}
		m, ok := parseMessage(data)
		if !ok {
			c.WriteClose(wsclient.ClosePolicyViolation, "a JSON object with a string t")
			return end("not a message on the control socket", 0)
		}
		if m.bad {
			r.log.limited("ignored", "relay-message-ignored", "relay", base, "t", m.T, "why", "fields of the wrong type")
			continue
		}
		switch m.T {
		case "hello":
			if m.Ping >= 1 && m.Ping <= 3600 {
				ping = time.Duration(m.Ping * float64(time.Second))
			}
			c.SetReadIdle(2*ping + r.idleSlack)
			if !hello {
				r.log.event("relay-up", "relay", base, "relay_name", m.Relay, "name", r.cfg.Name, "ping_s", strconv.Itoa(int(ping.Seconds())))
			}
			hello = true
		case "session":
			r.offer(ctx, base, c, tok, m.ID, m.Client, ping)
		default:
			r.log.limited("ignored", "relay-message-ignored", "relay", base, "t", m.T)
		}
	}
}

// offer takes or refuses a session the relay offers.
func (r *Runner) offer(ctx context.Context, base string, ctl *wsclient.Conn, tok, id, client string, ping time.Duration) {
	if !idRE.MatchString(id) {
		r.log.limited("bad-id", "relay-session-refused", "relay", base, "why", "bad session id")
		return
	}
	select {
	case r.slots <- struct{}{}:
	default:
		r.refuse(ctl, base, id, "busy", fmt.Sprintf("%d sessions open (%s)", r.cfg.MaxSessions, EnvMaxSessions))
		return
	}
	r.sessions.Add(1)
	go func() {
		defer r.sessions.Done()
		defer func() { <-r.slots }()
		r.session(ctx, base, ctl, tok, id, client, ping)
	}()
}

func (r *Runner) refuse(ctl *wsclient.Conn, base, id, why, detail string) {
	b, _ := json.Marshal(message{T: "refuse", ID: id, Why: why})
	ctl.WriteMessage(wsclient.OpText, b)
	r.log.limited("refuse-"+why, "relay-session-refused", "relay", base, "session", id[:8], "why", why, "detail", detail)
}
