package wsclient

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

// Review of pair-go (2026-11-28): the reader's own pong write had no deadline on a data socket
// (no write timeout), so a peer that stops reading held the reader in it, past its read idle.

// net.Pipe is synchronous: the pong can never be written. One ping, then silence.
func TestPongWriteBoundedByReadIdlePipe(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	c := newConn(a, nil, false, "", 1<<16)
	c.SetReadIdle(300 * time.Millisecond)
	go b.Write(frame(0x89, []byte("x")))
	done := make(chan error, 1)
	start := time.Now()
	go func() {
		_, _, err := c.ReadMessage()
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || time.Since(start) > 1500*time.Millisecond {
			t.Fatalf("%v after %v", err, time.Since(start))
		}
	case <-time.After(3 * time.Second):
		a.Close()
		<-done
		t.Fatal("ReadMessage still blocked 3 s after a 300 ms read idle")
	}
}

// Over TCP: a peer that sends pings and never reads fills our send buffer.
func TestPongWriteBoundedByReadIdleTCP(t *testing.T) {
	c, nc := dialRaw(t, 1<<16)
	c.SetReadIdle(500 * time.Millisecond)
	ping := frame(0x89, make([]byte, 125))
	go func() {
		buf := make([]byte, 0, len(ping)*1000)
		for i := 0; i < 1000; i++ {
			buf = append(buf, ping...)
		}
		nc.SetDeadline(time.Time{})
		for i := 0; i < 200; i++ {
			if _, err := nc.Write(buf); err != nil {
				return
			}
		}
	}()
	done := make(chan error, 1)
	go func() {
		_, _, err := c.ReadMessage()
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("no error")
		}
	case <-time.After(8 * time.Second):
		c.Close()
		<-done
		t.Fatal("ReadMessage still blocked 8 s after a 500 ms read idle: stuck in a pong write")
	}
	if err := c.WriteMessage(OpBinary, []byte("x")); err == nil {
		t.Fatal("a write after the failed pong")
	}
}

// A server that echoes the offered subprotocols must not get the token into the error (logged).
func TestNoTokenInHandshakeErrors(t *testing.T) {
	for name, answer := range map[string]func(key, protos string) string{
		"echoed list": func(key, protos string) string {
			return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\nSec-WebSocket-Protocol: " + protos + "\r\n\r\n"
		},
		"token chosen": func(key, protos string) string {
			return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\nSec-WebSocket-Protocol: " + strings.TrimSpace(strings.Split(protos, ",")[1]) + "\r\n\r\n"
		},
		"malformed header echo": func(key, protos string) string {
			return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" + protos + "\r\n\r\n"
		},
		"malformed status echo": func(key, protos string) string { return "HTTP/1.1 " + protos + "\r\n\r\n" },
	} {
		t.Run(name, func(t *testing.T) {
			url, _ := rawServer(t, answer)
			_, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1", "token.mdrbc-SECRETSECRETSECRET"}, HandshakeTimeout: 5 * time.Second})
			if err == nil {
				t.Fatal("no error")
			}
			if strings.Contains(err.Error(), "SECRET") {
				t.Fatalf("the token is in the error: %v", err)
			}
		})
	}
}

// A 3xx is not followed.
func TestRedirectNotFollowed(t *testing.T) {
	url, _ := rawServer(t, func(key, protos string) string {
		return "HTTP/1.1 302 Found\r\nLocation: ws://evil.example/\r\nContent-Length: 0\r\n\r\n"
	})
	_, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1"}, HandshakeTimeout: 5 * time.Second})
	var he *HandshakeError
	if !errors.As(err, &he) || he.Status != 302 {
		t.Fatalf("want HandshakeError 302, got %v", err)
	}
}

// A 101 with body framing headers: the bytes after it are still frames (1xx has no body).
func Test101WithContentLength(t *testing.T) {
	url, ch := rawServer(t, func(key, protos string) string {
		first := strings.TrimSpace(strings.Split(protos, ",")[0])
		return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\nSec-WebSocket-Accept: " + AcceptKey(key) + "\r\nSec-WebSocket-Protocol: " + first + "\r\n\r\n" + string(frame(0x82, []byte("hello")))
	})
	c, err := Dial(context.Background(), url, Options{Protocols: []string{"p.v1"}, HandshakeTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	<-ch
	c.SetReadIdle(2 * time.Second)
	if op, p, err := c.ReadMessage(); err != nil || op != OpBinary || string(p) != "hello" {
		t.Fatalf("%v %q %v", op, p, err)
	}
}

// Endless empty fragments cost CPU, not memory; the message still ends right.
func TestEmptyFragmentFlood(t *testing.T) {
	c, nc := dialRaw(t, 1<<10)
	go func() {
		nc.Write(frame(0x01, nil))
		f := frame(0x00, nil)
		buf := make([]byte, 0, len(f)*10000)
		for i := 0; i < 10000; i++ {
			buf = append(buf, f...)
		}
		for i := 0; i < 20; i++ {
			nc.Write(buf)
		}
		nc.Write(frame(0x80, []byte("end")))
	}()
	c.SetReadIdle(5 * time.Second)
	if op, p, err := c.ReadMessage(); err != nil || op != OpText || string(p) != "end" {
		t.Fatalf("got %v %q %v", op, p, err)
	}
}
