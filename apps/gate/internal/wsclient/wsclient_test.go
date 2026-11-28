package wsclient

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// frame builds a frame by hand: b0 is FIN/RSV/opcode, then the length as given.
func frame(b0 byte, payload []byte) []byte {
	out, _ := appendFrame(nil, Opcode(b0&0x0f), payload, false)
	out[0] = b0
	return out
}

func maskedFrame(b0 byte, payload []byte) []byte {
	out, _ := appendFrame(nil, Opcode(b0&0x0f), payload, true)
	out[0] = b0
	return out
}

func closePayload(code int, reason string) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(code)), reason...)
}

// rawServer accepts one connection, answers the handshake with answer(key) (nil: a correct 101
// choosing the first offered protocol) and hands the raw connection to the test.
func rawServer(t *testing.T, answer func(key, protocols string) string) (string, <-chan net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	ch := make(chan net.Conn, 1)
	go func() {
		nc, err := ln.Accept()
		if err != nil {
			return
		}
		t.Cleanup(func() { nc.Close() })
		br := bufio.NewReader(nc)
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		key, protos := req.Header.Get("Sec-WebSocket-Key"), req.Header.Get("Sec-WebSocket-Protocol")
		var a string
		if answer != nil {
			a = answer(key, protos)
		} else {
			first := strings.TrimSpace(strings.Split(protos, ",")[0])
			a = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\nSec-WebSocket-Protocol: " + first + "\r\n\r\n"
		}
		nc.Write([]byte(a))
		ch <- &bufConn{Conn: nc, br: br}
	}()
	return "ws://" + ln.Addr().String() + "/v1/connector?name=x", ch
}

type bufConn struct {
	net.Conn
	br *bufio.Reader
}

func (b *bufConn) Read(p []byte) (int, error) { return b.br.Read(p) }

func dialRaw(t *testing.T, max int64) (*Conn, net.Conn) {
	t.Helper()
	url, ch := rawServer(t, nil)
	c, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1", "token.abc"}, MaxMessage: max, HandshakeTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	select {
	case nc := <-ch:
		nc.SetDeadline(time.Now().Add(10 * time.Second))
		return c, nc
	case <-time.After(5 * time.Second):
		t.Fatal("no connection")
	}
	return nil, nil
}

// readClientFrame reads one frame the client sent (masked) from the raw side.
func readClientFrame(t *testing.T, nc net.Conn) (Opcode, []byte) {
	t.Helper()
	br := bufio.NewReader(nc)
	h, err := readHeader(br, true, 1<<20)
	if err != nil {
		t.Fatalf("reading the client's frame: %v", err)
	}
	p, err := readPayload(br, h)
	if err != nil {
		t.Fatal(err)
	}
	return h.op, p
}

func TestHandshakeAndEcho(t *testing.T) {
	var offered []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		offered = OfferedProtocols(r)
		c, err := Upgrade(w, r, "p.v1", 1<<20)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			op, p, err := c.ReadMessage()
			if err != nil {
				return
			}
			c.WriteMessage(op, p)
		}
	}))
	defer srv.Close()
	c, err := Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http")+"/x?y=1", Options{Protocols: []string{"p.v1", "token.secret"}, MaxMessage: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if c.Subprotocol() != "p.v1" || strings.Join(offered, " ") != "p.v1 token.secret" {
		t.Fatalf("protocol %q, offered %q", c.Subprotocol(), offered)
	}
	for _, n := range []int{0, 1, 125, 126, 127, 65535, 65536, 200000} {
		msg := bytes.Repeat([]byte{byte(n)}, n)
		if err := c.WriteMessage(OpBinary, msg); err != nil {
			t.Fatal(err)
		}
		op, got, err := c.ReadMessage()
		if err != nil || op != OpBinary || !bytes.Equal(got, msg) {
			t.Fatalf("%d bytes: op %v, %d bytes back, %v", n, op, len(got), err)
		}
	}
	if err := c.WriteMessage(OpText, []byte("héllo")); err != nil {
		t.Fatal(err)
	}
	if op, got, err := c.ReadMessage(); err != nil || op != OpText || string(got) != "héllo" {
		t.Fatalf("text: %v %q %v", op, got, err)
	}
	if err := c.WriteMessage(OpText, []byte{0xff}); err == nil {
		t.Fatal("sent invalid UTF-8 as text")
	}
	if err := c.WriteMessage(OpPing, nil); err == nil {
		t.Fatal("WriteMessage sent a control frame")
	}
}

func TestWSS(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Upgrade(w, r, "p.v1", 1024)
		if err != nil {
			return
		}
		defer c.Close()
		c.WriteMessage(OpText, []byte("over TLS"))
		c.ReadMessage()
	}))
	defer srv.Close()
	url := "wss" + strings.TrimPrefix(srv.URL, "https")
	if _, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1"}}); err == nil {
		t.Fatal("trusted httptest's certificate without its CA")
	}
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	c, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1"}, TLS: &tls.Config{RootCAs: pool}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, got, err := c.ReadMessage(); err != nil || string(got) != "over TLS" {
		t.Fatalf("%q %v", got, err)
	}
}

func TestHandshakeRefused(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	_, err := Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), Options{Protocols: []string{"p.v1"}})
	var he *HandshakeError
	if !errors.As(err, &he) || he.Status != 429 || he.RetryAfter != "7" {
		t.Fatalf("%v", err)
	}
}

func TestHandshakeChecks(t *testing.T) {
	ok := func(key string) string {
		return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\n"
	}
	for name, answer := range map[string]func(key, protos string) string{
		"wrong accept": func(key, _ string) string { return ok("x") + "Sec-WebSocket-Protocol: p.v1\r\n\r\n" },
		"no upgrade": func(key, _ string) string {
			return strings.Replace(ok(key), "Upgrade: websocket\r\n", "", 1) + "Sec-WebSocket-Protocol: p.v1\r\n\r\n"
		},
		"no connection": func(key, _ string) string {
			return strings.Replace(ok(key), "Connection: Upgrade\r\n", "", 1) + "Sec-WebSocket-Protocol: p.v1\r\n\r\n"
		},
		"extension": func(key, _ string) string {
			return ok(key) + "Sec-WebSocket-Protocol: p.v1\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n"
		},
		"other protocol": func(key, _ string) string { return ok(key) + "Sec-WebSocket-Protocol: token.abc\r\n\r\n" },
		"no protocol":    func(key, _ string) string { return ok(key) + "\r\n" },
		"two protocols": func(key, _ string) string {
			return ok(key) + "Sec-WebSocket-Protocol: p.v1\r\nSec-WebSocket-Protocol: p.v1\r\n\r\n"
		},
		"200": func(key, _ string) string { return "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n" },
		"endless headers": func(key, _ string) string {
			return ok(key) + strings.Repeat("X-A: "+strings.Repeat("a", 1000)+"\r\n", 40) + "\r\n"
		},
	} {
		t.Run(name, func(t *testing.T) {
			url, _ := rawServer(t, answer)
			c, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1", "token.abc"}, HandshakeTimeout: 5 * time.Second})
			if err == nil {
				c.Close()
				t.Fatal("accepted")
			}
		})
	}
}

func TestHandshakeTimeout(t *testing.T) {
	url, _ := rawServer(t, func(string, string) string { time.Sleep(2 * time.Second); return "" })
	start := time.Now()
	_, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1"}, HandshakeTimeout: 200 * time.Millisecond})
	if err == nil || time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("%v after %v", err, time.Since(start))
	}
}

func TestClientMasks(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	if err := c.WriteMessage(OpBinary, []byte("abcdef")); err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, 2+4+6)
	if _, err := io.ReadFull(nc, raw); err != nil {
		t.Fatal(err)
	}
	if raw[0] != 0x82 || raw[1] != 0x80|6 {
		t.Fatalf("header % x: want FIN binary, masked, 6 bytes", raw[:2])
	}
	var key [4]byte
	copy(key[:], raw[2:6])
	p := append([]byte(nil), raw[6:]...)
	maskBytes(key, p)
	if string(p) != "abcdef" {
		t.Fatalf("unmasked %q", p)
	}
}

func TestBadServerFrames(t *testing.T) {
	big16 := []byte{0x82, 126, 0, 125}                 // 125 in the 16-bit form
	big64 := []byte{0x82, 127, 0, 0, 0, 0, 0, 0, 1, 0} // 256 in the 64-bit form
	msb := []byte{0x82, 127, 0x80, 0, 0, 0, 0, 0, 0, 0}
	for name, tc := range map[string]struct {
		in   []byte
		code int
	}{
		"masked":                   {maskedFrame(0x82, []byte("x")), CloseProtocolError},
		"rsv1":                     {frame(0xC2, []byte("x")), CloseProtocolError},
		"rsv3":                     {frame(0x92, []byte("x")), CloseProtocolError},
		"opcode 3":                 {frame(0x83, nil), CloseProtocolError},
		"opcode 0xB":               {frame(0x8B, nil), CloseProtocolError},
		"ping of 126":              {frame(0x89, make([]byte, 126)), CloseProtocolError},
		"fragmented ping":          {frame(0x09, nil), CloseProtocolError},
		"16-bit length not short":  {append(big16, make([]byte, 125)...), CloseProtocolError},
		"64-bit length not short":  {append(big64, make([]byte, 256)...), CloseProtocolError},
		"64-bit length MSB":        {msb, CloseProtocolError},
		"too big":                  {frame(0x82, make([]byte, 1025)), CloseMessageTooBig},
		"too big joined":           {append(frame(0x02, make([]byte, 600)), frame(0x80, make([]byte, 600))...), CloseMessageTooBig},
		"continuation first":       {frame(0x80, []byte("x")), CloseProtocolError},
		"text inside fragmented":   {append(frame(0x01, []byte("a")), frame(0x81, []byte("b"))...), CloseProtocolError},
		"text not UTF-8":           {frame(0x81, []byte{0xc3, 0x28}), CloseInvalidData},
		"joined text not UTF-8":    {append(frame(0x01, []byte{0xc3}), frame(0x80, []byte{0x28})...), CloseInvalidData},
		"close of 1 byte":          {frame(0x88, []byte{3}), CloseProtocolError},
		"close 1005":               {frame(0x88, closePayload(1005, "")), CloseProtocolError},
		"close 999":                {frame(0x88, closePayload(999, "")), CloseProtocolError},
		"close 2000":               {frame(0x88, closePayload(2000, "")), CloseProtocolError},
		"close reason not UTF-8":   {frame(0x88, closePayload(1000, "\xff")), CloseInvalidData},
		"close of 126 bytes total": {frame(0x88, append(closePayload(1000, ""), make([]byte, 124)...)), CloseProtocolError},
	} {
		t.Run(name, func(t *testing.T) {
			c, nc := dialRaw(t, 1024)
			nc.Write(tc.in)
			_, _, err := c.ReadMessage()
			var pe *ProtocolError
			if !errors.As(err, &pe) || pe.Code != tc.code {
				t.Fatalf("got %v, want close %d", err, tc.code)
			}
			if _, _, again := c.ReadMessage(); again != err {
				t.Fatalf("second read: %v", again)
			}
			op, p := readClientFrame(t, nc)
			if op != OpClose || len(p) < 2 || int(binary.BigEndian.Uint16(p)) != tc.code {
				t.Fatalf("client answered %v % x", op, p)
			}
		})
	}
}

func TestPingPongClose(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	br := bufio.NewReader(nc)
	nc.Write(frame(0x89, []byte("abc")))
	nc.Write(frame(0x8A, []byte("unasked pong")))
	nc.Write(frame(0x81, []byte("hi")))
	op, p, err := c.ReadMessage()
	if err != nil || op != OpText || string(p) != "hi" {
		t.Fatalf("%v %q %v", op, p, err)
	}
	h, _ := readHeader(br, true, 1024)
	pong, _ := readPayload(br, h)
	if h.op != OpPong || string(pong) != "abc" {
		t.Fatalf("answered the ping with %v %q", h.op, pong)
	}
	if err := c.Ping([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if err := c.Ping(make([]byte, 126)); err == nil {
		t.Fatal("ping of 126 bytes sent")
	}
	h, _ = readHeader(br, true, 1024)
	readPayload(br, h)
	if h.op != OpPing {
		t.Fatalf("%v", h.op)
	}
	nc.Write(frame(0x88, closePayload(1001, "bye")))
	_, _, err = c.ReadMessage()
	var ce *CloseError
	if !errors.As(err, &ce) || ce.Code != 1001 || ce.Reason != "bye" {
		t.Fatalf("%v", err)
	}
	h, _ = readHeader(br, true, 1024)
	p, _ = readPayload(br, h)
	if h.op != OpClose || binary.BigEndian.Uint16(p) != 1001 {
		t.Fatalf("answered close with %v % x", h.op, p)
	}
	if err := c.WriteMessage(OpBinary, []byte("late")); err != ErrCloseSent {
		t.Fatalf("data after close: %v", err)
	}
}

func TestCloseWithoutCode(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	nc.Write(frame(0x88, nil))
	_, _, err := c.ReadMessage()
	var ce *CloseError
	if !errors.As(err, &ce) || ce.Code != CloseNoStatus {
		t.Fatalf("%v", err)
	}
	op, p := readClientFrame(t, nc)
	if op != OpClose || len(p) != 0 {
		t.Fatalf("answered with %v % x", op, p)
	}
}

func TestWriteCloseThenPeerAnswers(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	if err := c.WriteClose(CloseNormal, "done"); err != nil {
		t.Fatal(err)
	}
	if err := c.WriteClose(CloseGoingAway, "again"); err != nil {
		t.Fatal(err)
	}
	op, p := readClientFrame(t, nc)
	if op != OpClose || string(p) != string(closePayload(1000, "done")) {
		t.Fatalf("%v % x", op, p)
	}
	nc.Write(frame(0x82, []byte("still in flight")))
	nc.Write(frame(0x88, closePayload(1000, "")))
	if _, p, err := c.ReadMessage(); err != nil || string(p) != "still in flight" {
		t.Fatalf("%q %v", p, err)
	}
	_, _, err := c.ReadMessage()
	var ce *CloseError
	if !errors.As(err, &ce) || ce.Code != 1000 {
		t.Fatalf("%v", err)
	}
}

func TestFragmentsJoined(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	nc.Write(frame(0x01, []byte("he")))
	nc.Write(frame(0x89, nil)) // a control frame between fragments (§5.4)
	nc.Write(frame(0x00, []byte("l")))
	nc.Write(frame(0x80, []byte("lo")))
	nc.Write(frame(0x82, []byte("next")))
	if op, p, err := c.ReadMessage(); err != nil || op != OpText || string(p) != "hello" {
		t.Fatalf("%v %q %v", op, p, err)
	}
	if op, p, err := c.ReadMessage(); err != nil || op != OpBinary || string(p) != "next" {
		t.Fatalf("%v %q %v", op, p, err)
	}
}

func TestReadIdle(t *testing.T) {
	c, _ := dialRaw(t, 1024)
	c.SetReadIdle(150 * time.Millisecond)
	start := time.Now()
	_, _, err := c.ReadMessage()
	var ne net.Error
	if !errors.As(err, &ne) || !ne.Timeout() || time.Since(start) > 2*time.Second {
		t.Fatalf("%v after %v", err, time.Since(start))
	}
}

func TestEOFWithoutClose(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	nc.Write([]byte{0x82, 5, 'a'})
	nc.Close()
	if _, _, err := c.ReadMessage(); err == nil || errors.As(err, new(*CloseError)) {
		t.Fatalf("%v", err)
	}
}

// A pong for a ping that arrives while a write holds the lock goes out after that write.
func TestPongWaitsForWriter(t *testing.T) {
	c, nc := dialRaw(t, 1024)
	c.lock(-1)
	c.queuePong([]byte("p1"))
	c.queuePong([]byte("p2")) // only the latest needs an answer
	c.unlock()
	c.flushPong()
	op, p := readClientFrame(t, nc)
	if op != OpPong || string(p) != "p2" {
		t.Fatalf("%v %q", op, p)
	}
}

func TestServerRefusesUnmasked(t *testing.T) {
	got := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Upgrade(w, r, "", 1024)
		if err != nil {
			got <- err
			return
		}
		defer c.Close()
		_, _, err = c.ReadMessage()
		got <- err
	}))
	defer srv.Close()
	nc, err := net.Dial("tcp", strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	nc.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"))
	resp, err := http.ReadResponse(bufio.NewReader(nc), nil)
	if err != nil || resp.StatusCode != 101 || resp.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("%v %v", resp, err) // the RFC's own example key and answer (§1.3)
	}
	nc.Write(frame(0x82, []byte("x")))
	var pe *ProtocolError
	if err := <-got; !errors.As(err, &pe) || pe.Code != CloseProtocolError {
		t.Fatalf("%v", err)
	}
}
