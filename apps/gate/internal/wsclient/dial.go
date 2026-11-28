package wsclient

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// acceptGUID is §1.3's GUID for Sec-WebSocket-Accept.
const acceptGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// maxHandshake caps the server's handshake answer (status line and headers).
const maxHandshake = 16 << 10

// Options for Dial.
type Options struct {
	// Protocols offered in Sec-WebSocket-Protocol. The server must choose the first.
	Protocols []string
	// TLS for wss://: its RootCAs (nil: the system's). ServerName is the URL's host when empty.
	TLS *tls.Config
	// HandshakeTimeout bounds the TCP connect, TLS and the HTTP exchange (default 15 s).
	HandshakeTimeout time.Duration
	// MaxMessage is the largest message accepted, joined fragments included (default 64 KiB).
	MaxMessage int64
	// UserAgent for the handshake request.
	UserAgent string
	// NetDial replaces the TCP dial (tests).
	NetDial func(ctx context.Context, network, addr string) (net.Conn, error)
}

// HandshakeError: the server answered the upgrade request with another status than 101.
type HandshakeError struct {
	Status     int
	RetryAfter string // the Retry-After header, as sent
}

func (e *HandshakeError) Error() string {
	return fmt.Sprintf("websocket: the server answered %d %s", e.Status, http.StatusText(e.Status))
}

// AcceptKey is Sec-WebSocket-Accept for a Sec-WebSocket-Key (§4.2.2 item 5.4).
func AcceptKey(key string) string {
	h := sha1.Sum([]byte(key + acceptGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

var errTooLong = errors.New("websocket: handshake answer too long")

// capReader stops a slow or endless handshake answer: at most left bytes until lifted.
type capReader struct {
	r      io.Reader
	left   int64
	lifted bool
}

func (c *capReader) Read(p []byte) (int, error) {
	if c.lifted {
		return c.r.Read(p)
	}
	if c.left <= 0 {
		return 0, errTooLong
	}
	if int64(len(p)) > c.left {
		p = p[:c.left]
	}
	n, err := c.r.Read(p)
	c.left -= int64(n)
	return n, err
}

// Dial opens a WebSocket to a ws:// or wss:// URL (§4.1). A refusal is a *HandshakeError.
func Dial(ctx context.Context, rawURL string, o Options) (*Conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	var secure bool
	switch u.Scheme {
	case "ws":
	case "wss":
		secure = true
	default:
		return nil, fmt.Errorf("websocket: scheme %q (ws or wss)", u.Scheme)
	}
	if u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil, errors.New("websocket: the URL needs a host, and no user or fragment")
	}
	port := u.Port()
	if port == "" {
		port = map[bool]string{false: "80", true: "443"}[secure]
	}
	addr := net.JoinHostPort(u.Hostname(), port)
	timeout := o.HandshakeTimeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	hctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	dial := o.NetDial
	if dial == nil {
		d := &net.Dialer{KeepAlive: 15 * time.Second}
		dial = d.DialContext
	}
	nc, err := dial(hctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			nc.Close()
		}
	}()
	// The deadline bounds every step; a cancelled context ends a blocked one at once.
	nc.SetDeadline(time.Now().Add(timeout))
	stop := context.AfterFunc(hctx, func() { nc.SetDeadline(time.Unix(1, 0)) })
	defer stop()

	conn := nc
	if secure {
		cfg := &tls.Config{}
		if o.TLS != nil {
			cfg = o.TLS.Clone()
		}
		if cfg.ServerName == "" {
			cfg.ServerName = u.Hostname()
		}
		if cfg.MinVersion == 0 {
			cfg.MinVersion = tls.VersionTLS12
		}
		cfg.NextProtos = []string{"http/1.1"}
		tc := tls.Client(nc, cfg)
		if err := tc.HandshakeContext(hctx); err != nil {
			return nil, err
		}
		conn = tc
	}

	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(raw[:])
	req, err := http.NewRequest(http.MethodGet, (&url.URL{Scheme: "http", Host: u.Host, Path: u.Path, RawPath: u.RawPath, RawQuery: u.RawQuery}).String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Sec-WebSocket-Key", key)
	req.Header.Set("Sec-WebSocket-Version", "13")
	if len(o.Protocols) > 0 {
		req.Header.Set("Sec-WebSocket-Protocol", strings.Join(o.Protocols, ", "))
	}
	ua := o.UserAgent
	if ua == "" {
		ua = "md-runbook-wsclient"
	}
	req.Header.Set("User-Agent", ua)
	if err := req.Write(conn); err != nil {
		return nil, err
	}
	cr := &capReader{r: conn, left: maxHandshake}
	br := bufio.NewReaderSize(cr, 4096)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		// net/http quotes the line it can't read: that could be our own header (a token)
		// echoed back. Only errors of our own or of the network are passed on.
		var ne net.Error
		if errors.Is(err, errTooLong) || errors.As(err, &ne) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, err
		}
		return nil, errors.New("websocket: the handshake answer is not HTTP that can be read")
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		return nil, &HandshakeError{Status: resp.StatusCode, RetryAfter: resp.Header.Get("Retry-After")}
	}
	// §4.1, the client's checks of the server's answer (items 1-6).
	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") {
		return nil, errors.New("websocket: the answer has no Upgrade: websocket")
	}
	if !headerHasToken(resp.Header, "Connection", "upgrade") {
		return nil, errors.New("websocket: the answer has no Connection: Upgrade")
	}
	if resp.Header.Get("Sec-WebSocket-Accept") != AcceptKey(key) {
		return nil, errors.New("websocket: wrong Sec-WebSocket-Accept")
	}
	if len(resp.Header.Values("Sec-WebSocket-Extensions")) > 0 {
		return nil, errors.New("websocket: the server chose an extension; none was offered")
	}
	// The server's value is never quoted in an error: one that echoes the offered list would put
	// the token (a subprotocol) in the log.
	chosen := resp.Header.Values("Sec-WebSocket-Protocol")
	if len(o.Protocols) > 0 {
		switch {
		case len(chosen) == 0:
			return nil, fmt.Errorf("websocket: the server chose no subprotocol, not %s", o.Protocols[0])
		case len(chosen) > 1 || strings.Contains(chosen[0], ","):
			return nil, fmt.Errorf("websocket: the server chose more than one subprotocol, not just %s", o.Protocols[0])
		case chosen[0] != o.Protocols[0]:
			return nil, fmt.Errorf("websocket: the server chose another subprotocol than %s", o.Protocols[0])
		}
	}
	if len(o.Protocols) == 0 && len(chosen) > 0 {
		return nil, errors.New("websocket: the server chose a subprotocol; none was offered")
	}
	if !stop() {
		return nil, hctx.Err()
	}
	nc.SetDeadline(time.Time{})
	cr.lifted = true
	ok = true
	protocol := ""
	if len(chosen) == 1 {
		protocol = chosen[0]
	}
	return newConn(conn, br, false, protocol, o.MaxMessage), nil
}

// headerHasToken: a comma-separated header (such as Connection) holds token, in any case.
func headerHasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for _, t := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}
