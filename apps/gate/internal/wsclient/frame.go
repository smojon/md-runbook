// Package wsclient is a minimal WebSocket client (RFC 6455) for md-runbook-relay-connect: one
// connection to one relay, no extensions, no compression, nothing the relay protocol doesn't use.
// The gate's module has no dependencies and keeps none (design D3).
//
// What it does: the opening handshake (§4.1), masked client frames (§5.3), unmasked server
// frames only, ping/pong/close (§5.5), messages up to a size cap, read and write deadlines. What
// it sends is never fragmented; fragmented messages it receives are joined, within the cap.
// Upgrade, the server side, exists for tests (a relay in httptest).
package wsclient

import (
	"bufio"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"
)

// Opcode is a frame's opcode (§5.2).
type Opcode byte

const (
	OpContinuation Opcode = 0x0
	OpText         Opcode = 0x1
	OpBinary       Opcode = 0x2
	OpClose        Opcode = 0x8
	OpPing         Opcode = 0x9
	OpPong         Opcode = 0xA
)

func (op Opcode) control() bool { return op&0x8 != 0 }

func (op Opcode) String() string {
	switch op {
	case OpContinuation:
		return "continuation"
	case OpText:
		return "text"
	case OpBinary:
		return "binary"
	case OpClose:
		return "close"
	case OpPing:
		return "ping"
	case OpPong:
		return "pong"
	}
	return fmt.Sprintf("opcode %#x", byte(op))
}

// Close codes (§7.4.1). 4000-4999 are for private use (§7.4.2).
const (
	CloseNormal          = 1000
	CloseGoingAway       = 1001
	CloseProtocolError   = 1002
	CloseUnsupportedData = 1003
	CloseNoStatus        = 1005 // never sent: no code in the close frame
	CloseAbnormal        = 1006 // never sent: the connection ended without a close frame
	CloseInvalidData     = 1007
	ClosePolicyViolation = 1008
	CloseMessageTooBig   = 1009
	CloseInternalError   = 1011
)

// MaxControl is the largest payload of a control frame (§5.5).
const MaxControl = 125

// validCloseCode: a code a peer may send. As the ws library: 1000-1014 except 1004 (reserved),
// 1005 and 1006 (§7.4.1: never in a frame); 3000-4999 (registered and private use, §7.4.2).
func validCloseCode(code int) bool {
	return (code >= 1000 && code <= 1014 && code != 1004 && code != CloseNoStatus && code != CloseAbnormal) ||
		(code >= 3000 && code <= 4999)
}

// ProtocolError: the peer broke RFC 6455 (or our caps). Code is the close code sent for it.
type ProtocolError struct {
	Code int
	Msg  string
}

func (e *ProtocolError) Error() string { return fmt.Sprintf("websocket: %s (close %d)", e.Msg, e.Code) }

func protocolErr(code int, format string, a ...any) error {
	return &ProtocolError{Code: code, Msg: fmt.Sprintf(format, a...)}
}

type header struct {
	fin    bool
	op     Opcode
	masked bool
	mask   [4]byte
	length int64
}

// readHeader reads one frame header (§5.2) and checks what can be checked from it: no reserved
// bits (no extension was agreed, §5.2 RSV1-3), a known opcode, masking by role (§5.1: a client
// refuses masked frames, a server unmasked ones), the minimal length encoding and a 63-bit length
// (§5.2), control frames whole and at most 125 bytes (§5.5), and the size cap (close 1009).
func readHeader(r *bufio.Reader, wantMasked bool, max int64) (header, error) {
	var h header
	var b [8]byte
	if _, err := io.ReadFull(r, b[:2]); err != nil {
		return h, err
	}
	h.fin = b[0]&0x80 != 0
	if b[0]&0x70 != 0 {
		return h, protocolErr(CloseProtocolError, "reserved bits set (no extension was agreed)")
	}
	h.op = Opcode(b[0] & 0x0f)
	switch h.op {
	case OpContinuation, OpText, OpBinary, OpClose, OpPing, OpPong:
	default:
		return h, protocolErr(CloseProtocolError, "reserved opcode %#x", byte(h.op))
	}
	h.masked = b[1]&0x80 != 0
	if h.masked != wantMasked {
		if wantMasked {
			return h, protocolErr(CloseProtocolError, "unmasked frame from a client")
		}
		return h, protocolErr(CloseProtocolError, "masked frame from the server")
	}
	n := int64(b[1] & 0x7f)
	switch n {
	case 126:
		if _, err := io.ReadFull(r, b[:2]); err != nil {
			return h, unexpected(err)
		}
		n = int64(binary.BigEndian.Uint16(b[:2]))
		if n < 126 {
			return h, protocolErr(CloseProtocolError, "length %d not in its shortest form", n)
		}
	case 127:
		if _, err := io.ReadFull(r, b[:8]); err != nil {
			return h, unexpected(err)
		}
		v := binary.BigEndian.Uint64(b[:8])
		if v>>63 != 0 {
			return h, protocolErr(CloseProtocolError, "length with its most significant bit set")
		}
		if v <= 0xffff {
			return h, protocolErr(CloseProtocolError, "length %d not in its shortest form", v)
		}
		n = int64(v)
	}
	if h.op.control() {
		if !h.fin {
			return h, protocolErr(CloseProtocolError, "fragmented %s frame", h.op)
		}
		if n > MaxControl {
			return h, protocolErr(CloseProtocolError, "%s frame of %d bytes (at most %d)", h.op, n, MaxControl)
		}
	} else if n > max {
		return h, protocolErr(CloseMessageTooBig, "frame of %d bytes (at most %d)", n, max)
	}
	if h.masked {
		if _, err := io.ReadFull(r, h.mask[:]); err != nil {
			return h, unexpected(err)
		}
	}
	h.length = n
	return h, nil
}

// unexpected: an EOF inside a frame is not a clean end.
func unexpected(err error) error {
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

func readPayload(r *bufio.Reader, h header) ([]byte, error) {
	p := make([]byte, h.length)
	if _, err := io.ReadFull(r, p); err != nil {
		return nil, unexpected(err)
	}
	if h.masked {
		maskBytes(h.mask, p)
	}
	return p, nil
}

func maskBytes(key [4]byte, p []byte) {
	for i := range p {
		p[i] ^= key[i&3]
	}
}

// appendFrame appends one whole frame (FIN set) to dst. A client masks it with a new key from
// crypto/rand (§5.3: unpredictable); the payload is copied, never changed in place.
func appendFrame(dst []byte, op Opcode, payload []byte, mask bool) ([]byte, error) {
	b0 := 0x80 | byte(op)
	var m byte
	if mask {
		m = 0x80
	}
	n := len(payload)
	switch {
	case n < 126:
		dst = append(dst, b0, m|byte(n))
	case n <= 0xffff:
		dst = append(dst, b0, m|126, byte(n>>8), byte(n))
	default:
		dst = append(dst, b0, m|127)
		dst = binary.BigEndian.AppendUint64(dst, uint64(n))
	}
	if !mask {
		return append(dst, payload...), nil
	}
	var key [4]byte
	if _, err := rand.Read(key[:]); err != nil {
		return dst, err
	}
	dst = append(dst, key[:]...)
	start := len(dst)
	dst = append(dst, payload...)
	maskBytes(key, dst[start:])
	return dst, nil
}
