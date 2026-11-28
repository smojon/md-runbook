package wsclient

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// CloseError: the peer sent a close frame (Code CloseNoStatus when it held no code).
type CloseError struct {
	Code   int
	Reason string
}

func (e *CloseError) Error() string {
	if e.Reason == "" {
		return fmt.Sprintf("websocket: closed by the peer (%d)", e.Code)
	}
	return fmt.Sprintf("websocket: closed by the peer (%d %s)", e.Code, e.Reason)
}

// ErrCloseSent: a data frame after our close frame (§5.5.1: none may follow it).
var ErrCloseSent = errors.New("websocket: close already sent")

// controlWriteTimeout bounds a close frame's write when the connection has no write timeout: a
// peer that has stopped reading must not hold the reader (which answers closes) for ever.
const controlWriteTimeout = time.Second

// Conn is one WebSocket connection. One goroutine reads (ReadMessage); any goroutine may write.
// Pings are answered from ReadMessage.
type Conn struct {
	nc       net.Conn
	br       *bufio.Reader
	server   bool // this end is the server (tests): frames in are masked, frames out not
	protocol string
	max      int64

	readIdle     atomic.Int64 // ns; 0: no read deadline
	writeTimeout time.Duration

	// The write lock is a channel so that a writer can give up waiting (lock with a timeout).
	wsem      chan struct{}
	wbuf      []byte
	werr      error
	broken    atomic.Bool // werr is set: the reader stops too
	deadline  bool        // a write deadline is set
	closeSent bool

	pmu     sync.Mutex
	pong    []byte
	pongDue bool

	// The reader's state.
	rerr     error
	fragging bool
	fragOp   Opcode
	frag     []byte
	lastRead atomic.Int64 // unix ns of the last frame read
}

func newConn(nc net.Conn, br *bufio.Reader, server bool, protocol string, max int64) *Conn {
	if max <= 0 {
		max = 64 << 10
	}
	if br == nil {
		br = bufio.NewReader(nc)
	}
	return &Conn{nc: nc, br: br, server: server, protocol: protocol, max: max, wsem: make(chan struct{}, 1)}
}

// Subprotocol is the subprotocol the handshake agreed on.
func (c *Conn) Subprotocol() string { return c.protocol }

// LocalAddr and RemoteAddr are the TCP connection's.
func (c *Conn) LocalAddr() net.Addr  { return c.nc.LocalAddr() }
func (c *Conn) RemoteAddr() net.Addr { return c.nc.RemoteAddr() }

// SetReadIdle: ReadMessage fails with a timeout when no frame (data or control) arrives for d.
// 0: wait for ever.
func (c *Conn) SetReadIdle(d time.Duration) {
	c.readIdle.Store(int64(d))
	if d == 0 {
		c.nc.SetReadDeadline(time.Time{})
	}
}

// SetWriteTimeout: each write fails after d. 0: writes block until the peer reads (back-pressure).
// Call it before the connection is shared between goroutines.
func (c *Conn) SetWriteTimeout(d time.Duration) { c.writeTimeout = d }

// LastRead is when the last frame arrived (zero before the first).
func (c *Conn) LastRead() time.Time {
	if n := c.lastRead.Load(); n != 0 {
		return time.Unix(0, n)
	}
	return time.Time{}
}

// Close closes the TCP connection at once (after WriteClose, the closing handshake).
func (c *Conn) Close() error { return c.nc.Close() }

func (c *Conn) setReadDeadline() {
	if d := c.readIdle.Load(); d > 0 {
		c.nc.SetReadDeadline(time.Now().Add(time.Duration(d)))
	}
}

// ReadMessage returns the next text or binary message. It answers pings, notes pongs, and
// answers a close frame with one of its own before it returns *CloseError. A *ProtocolError is
// answered with a close frame of its code. After an error every call returns it again.
func (c *Conn) ReadMessage() (Opcode, []byte, error) {
	if c.rerr != nil {
		return 0, nil, c.rerr
	}
	op, p, err := c.readMessage()
	if err != nil {
		var pe *ProtocolError
		if errors.As(err, &pe) {
			c.sendClose(pe.Code, pe.Msg, controlWriteTimeout)
		}
		c.rerr = err
	}
	return op, p, err
}

func (c *Conn) readMessage() (Opcode, []byte, error) {
	for {
		c.setReadDeadline()
		h, err := readHeader(c.br, c.server, c.max)
		if err != nil {
			return 0, nil, err
		}
		if !h.op.control() {
			switch {
			case h.op == OpContinuation && !c.fragging:
				return 0, nil, protocolErr(CloseProtocolError, "continuation frame with no message to continue")
			case h.op != OpContinuation && c.fragging:
				return 0, nil, protocolErr(CloseProtocolError, "new message inside a fragmented one")
			case int64(len(c.frag))+h.length > c.max:
				return 0, nil, protocolErr(CloseMessageTooBig, "message of over %d bytes", c.max)
			}
		}
		c.setReadDeadline()
		p, err := readPayload(c.br, h)
		if err != nil {
			return 0, nil, err
		}
		c.lastRead.Store(time.Now().UnixNano())
		switch h.op {
		case OpPing:
			c.queuePong(p)
			if c.broken.Load() {
				// The pong (or another write) failed: the connection can't go on.
				return 0, nil, fmt.Errorf("websocket: write failed: %w", c.writeErr())
			}
			continue
		case OpPong:
			continue
		case OpClose:
			code, reason := CloseNoStatus, ""
			switch {
			case len(p) == 1:
				return 0, nil, protocolErr(CloseProtocolError, "close frame of 1 byte")
			case len(p) >= 2:
				code = int(binary.BigEndian.Uint16(p))
				if !validCloseCode(code) {
					return 0, nil, protocolErr(CloseProtocolError, "close code %d", code)
				}
				if !utf8.Valid(p[2:]) {
					return 0, nil, protocolErr(CloseInvalidData, "close reason not UTF-8")
				}
				reason = string(p[2:])
			}
			// §5.5.1: answer with a close frame, usually the code received.
			if code == CloseNoStatus {
				c.sendClose(0, "", controlWriteTimeout)
			} else {
				c.sendClose(code, "", controlWriteTimeout)
			}
			return 0, nil, &CloseError{Code: code, Reason: reason}
		}
		if !h.fin {
			if !c.fragging {
				c.fragging, c.fragOp = true, h.op
			}
			c.frag = append(c.frag, p...)
			continue
		}
		op := h.op
		if c.fragging {
			op, p = c.fragOp, append(c.frag, p...)
			c.fragging, c.frag = false, nil
		}
		if op == OpText && !utf8.Valid(p) {
			return 0, nil, protocolErr(CloseInvalidData, "text message not UTF-8") // §8.1
		}
		return op, p, nil
	}
}

func (c *Conn) lock(timeout time.Duration) bool {
	select {
	case c.wsem <- struct{}{}:
		return true
	default:
	}
	switch {
	case timeout < 0:
		c.wsem <- struct{}{}
		return true
	case timeout == 0:
		return false
	}
	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case c.wsem <- struct{}{}:
		return true
	case <-t.C:
		return false
	}
}

func (c *Conn) unlock() { <-c.wsem }

// writeLocked writes one frame; the write lock is held. timeout 0: no deadline.
func (c *Conn) writeLocked(op Opcode, p []byte, timeout time.Duration) error {
	if c.werr != nil {
		return c.werr
	}
	buf, err := appendFrame(c.wbuf[:0], op, p, !c.server)
	if err != nil {
		return err
	}
	if cap(buf) <= 64<<10 {
		c.wbuf = buf
	}
	if timeout > 0 {
		c.nc.SetWriteDeadline(time.Now().Add(timeout))
		c.deadline = true
	} else if c.deadline {
		c.nc.SetWriteDeadline(time.Time{})
		c.deadline = false
	}
	if _, err := c.nc.Write(buf); err != nil {
		// A write cut short leaves half a frame on the wire: nothing more can follow it.
		c.werr = err
		c.broken.Store(true)
		return err
	}
	return nil
}

// writeErr is the failed write's error (once broken is set).
func (c *Conn) writeErr() error {
	if !c.lock(time.Second) {
		return errors.New("a write is blocked")
	}
	defer c.unlock()
	return c.werr
}

// WriteMessage sends a text or binary message as one frame. It blocks until the frame is
// written (or the write timeout passes): the peer's reading paces the writer.
func (c *Conn) WriteMessage(op Opcode, p []byte) error {
	if op != OpText && op != OpBinary {
		return fmt.Errorf("websocket: WriteMessage with %s", op)
	}
	if op == OpText && !utf8.Valid(p) {
		return errors.New("websocket: text message not UTF-8")
	}
	c.lock(-1)
	var err error
	if c.closeSent {
		err = ErrCloseSent
	} else {
		err = c.writeLocked(op, p, c.writeTimeout)
	}
	c.unlock()
	c.flushPong()
	return err
}

// Ping sends a ping (at most 125 bytes).
func (c *Conn) Ping(p []byte) error {
	if len(p) > MaxControl {
		return fmt.Errorf("websocket: ping of %d bytes", len(p))
	}
	c.lock(-1)
	err := c.writeLocked(OpPing, p, c.writeTimeout)
	c.unlock()
	c.flushPong()
	return err
}

// queuePong answers a ping. When another write holds the lock, the pong waits for it and goes
// after it (only the latest ping needs an answer, §5.5.3): the reader never waits on a writer.
func (c *Conn) queuePong(p []byte) {
	c.pmu.Lock()
	c.pong, c.pongDue = p, true
	c.pmu.Unlock()
	c.flushPong()
}

// flushPong sends a due pong if the write lock is free. Every writer calls it after it unlocks,
// so a pong queued while the lock was held is sent by the holder.
func (c *Conn) flushPong() {
	for {
		c.pmu.Lock()
		due := c.pongDue
		c.pmu.Unlock()
		if !due || !c.lock(0) {
			return
		}
		c.pmu.Lock()
		p, due := c.pong, c.pongDue
		c.pong, c.pongDue = nil, false
		c.pmu.Unlock()
		if due && !c.closeSent {
			c.writeLocked(OpPong, p, c.pongTimeout())
		}
		c.unlock()
	}
}

// pongTimeout bounds a pong's write, which the reader may be the one doing. Without a write
// timeout (a data socket: writes wait for the peer), the read idle bounds it: a peer that can't
// take 131 bytes in that time is gone by the same rule, and the reader must get back to its
// read deadline (else a vanished relay keeps the session until TCP gives up, or for ever).
func (c *Conn) pongTimeout() time.Duration {
	if c.writeTimeout > 0 {
		return c.writeTimeout
	}
	return time.Duration(c.readIdle.Load())
}

// WriteClose starts (or answers) the closing handshake (§7.1.2): a close frame with code (0: no
// code) and a reason of at most 123 bytes. Once only. It waits at most a second for another
// writer; the caller then waits for the peer's close (ReadMessage returns *CloseError) or closes.
func (c *Conn) WriteClose(code int, reason string) error {
	return c.sendClose(code, reason, controlWriteTimeout)
}

func (c *Conn) sendClose(code int, reason string, wait time.Duration) error {
	if !c.lock(wait) {
		return errors.New("websocket: close not sent: a write is blocked")
	}
	defer c.unlock()
	if c.closeSent {
		return nil
	}
	c.closeSent = true
	var p []byte
	if code != 0 {
		if len(reason) > MaxControl-2 {
			reason = reason[:MaxControl-2]
		}
		for !utf8.ValidString(reason) {
			reason = reason[:len(reason)-1]
		}
		p = binary.BigEndian.AppendUint16(nil, uint16(code))
		p = append(p, reason...)
	}
	timeout := c.writeTimeout
	if timeout <= 0 || timeout > controlWriteTimeout {
		timeout = controlWriteTimeout
	}
	return c.writeLocked(OpClose, p, timeout)
}
