package wsclient

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// Upgrade is the server side of the handshake (§4.2.2), for tests: a relay in httptest. It
// answers 101 with protocol (which the client must have offered; "" for none) and returns the
// server end, which reads masked frames and writes unmasked ones. Messages up to max bytes.
func Upgrade(w http.ResponseWriter, r *http.Request, protocol string, max int64) (*Conn, error) {
	fail := func(status int, msg string) (*Conn, error) {
		http.Error(w, msg, status)
		return nil, errors.New("websocket upgrade: " + msg)
	}
	if r.Method != http.MethodGet {
		return fail(http.StatusMethodNotAllowed, "not GET")
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || !headerHasToken(r.Header, "Connection", "upgrade") {
		return fail(http.StatusBadRequest, "not an upgrade request")
	}
	if r.Header.Get("Sec-WebSocket-Version") != "13" {
		return fail(http.StatusBadRequest, "Sec-WebSocket-Version is not 13")
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		return fail(http.StatusBadRequest, "no Sec-WebSocket-Key")
	}
	if protocol != "" && !Offered(r, protocol) {
		return fail(http.StatusBadRequest, fmt.Sprintf("subprotocol %s not offered", protocol))
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		return fail(http.StatusInternalServerError, "cannot hijack")
	}
	nc, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	answer := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\n"
	if protocol != "" {
		answer += "Sec-WebSocket-Protocol: " + protocol + "\r\n"
	}
	if _, err := nc.Write([]byte(answer + "\r\n")); err != nil {
		nc.Close()
		return nil, err
	}
	return newConn(nc, rw.Reader, true, protocol, max), nil
}

// OfferedProtocols lists the subprotocols a handshake request offers.
func OfferedProtocols(r *http.Request) []string {
	var out []string
	for _, v := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
	}
	return out
}

// Offered: the request offers subprotocol p.
func Offered(r *http.Request, p string) bool {
	for _, o := range OfferedProtocols(r) {
		if o == p {
			return true
		}
	}
	return false
}
