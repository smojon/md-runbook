package wsclient

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
	"time"
	"unicode/utf8"
)

// streamConn reads a fixed byte stream and discards what is written.
type streamConn struct{ r io.Reader }

func (s streamConn) Read(p []byte) (int, error)       { return s.r.Read(p) }
func (s streamConn) Write(p []byte) (int, error)      { return len(p), nil }
func (s streamConn) Close() error                     { return nil }
func (s streamConn) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (s streamConn) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (s streamConn) SetDeadline(time.Time) error      { return nil }
func (s streamConn) SetReadDeadline(time.Time) error  { return nil }
func (s streamConn) SetWriteDeadline(time.Time) error { return nil }

const fuzzMax = 1024

// FuzzReadFrame feeds any bytes to the frame reader, as a client (frames unmasked) and as a
// server (masked). It must never panic, never return a message over the cap, never return a
// text message that isn't UTF-8, and end with an error once the bytes run out. `go test` runs the
// seeds only; `go test -fuzz FuzzReadFrame ./internal/wsclient` explores.
func FuzzReadFrame(f *testing.F) {
	seeds := [][]byte{
		{},
		frame(0x81, []byte("hello")),
		frame(0x82, make([]byte, 200)),
		frame(0x82, make([]byte, 70000)),
		frame(0x89, []byte("ping")),
		frame(0x8A, nil),
		frame(0x88, closePayload(1000, "bye")),
		frame(0x88, []byte{1}),
		append(frame(0x01, []byte("he")), append(frame(0x89, nil), frame(0x80, []byte("llo"))...)...),
		frame(0x80, []byte("lonely continuation")),
		frame(0xC1, []byte("rsv1")),
		frame(0x83, nil),
		frame(0x09, nil),
		{0x82, 126, 0, 5, 1, 2, 3, 4, 5},
		{0x82, 127, 0x80, 0, 0, 0, 0, 0, 0, 0},
		{0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0},
		{0x82, 127, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
		maskedFrame(0x82, []byte("masked")),
		maskedFrame(0x81, []byte{0xff, 0xfe}),
		frame(0x81, []byte{0xe2, 0x82}),
		{0x82, 10, 'x'},
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		for _, server := range []bool{false, true} {
			c := newConn(streamConn{bytes.NewReader(data)}, nil, server, "", fuzzMax)
			var err error
			for i := 0; i <= len(data); i++ {
				var op Opcode
				var p []byte
				op, p, err = c.ReadMessage()
				if err != nil {
					break
				}
				if op != OpText && op != OpBinary {
					t.Fatalf("returned a %v message", op)
				}
				if len(p) > fuzzMax {
					t.Fatalf("message of %d bytes over the cap %d", len(p), fuzzMax)
				}
				if op == OpText && !utf8.Valid(p) {
					t.Fatal("text message not UTF-8")
				}
			}
			if err == nil {
				t.Fatal("more messages than bytes")
			}
			var pe *ProtocolError
			if errors.As(err, &pe) && pe.Code != CloseProtocolError && pe.Code != CloseMessageTooBig && pe.Code != CloseInvalidData {
				t.Fatalf("close code %d", pe.Code)
			}
		}
	})
}
