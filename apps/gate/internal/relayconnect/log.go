package relayconnect

import (
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/smojon/md-runbook/apps/gate/internal/textutil"
)

// logger writes events as the gate does (internal/logx): one JSON line each, time first, string
// values. To stderr: the container's log. Never a token, never session data.
type logger struct {
	mu sync.Mutex
	w  io.Writer

	// every: what limited logs at most once per key (default a minute).
	every time.Duration
	seen  map[string]*limit
}

type limit struct {
	last       time.Time
	suppressed int
	name       string   // the event's name
	kv         []string // the fields of the last one left out
}

// MaxValue: a value from the network (an error, a relay's word) is cut to this many bytes.
const MaxValue = 512

// tokenRE: a connector token, wherever it turns up in a value (a server that echoes our
// handshake in an error, say). The errors are built not to hold one; this is the second line.
var tokenRE = regexp.MustCompile("mdrbc-[!#$%&'*+.^_`|~0-9A-Za-z-]+")

// cut shortens s to at most n bytes without splitting a UTF-8 sequence.
func cut(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func (l *logger) event(name string, kv ...string) {
	var b strings.Builder
	b.WriteString(`{"time":"` + time.Now().UTC().Format("2006-01-02T15:04:05Z") + `"`)
	b.WriteString(`,"event":` + textutil.JSON(name))
	for i := 0; i+1 < len(kv); i += 2 {
		v := tokenRE.ReplaceAllString(kv[i+1], "mdrbc-REDACTED")
		b.WriteString(`,"` + kv[i] + `":` + textutil.JSON(cut(v, MaxValue)))
	}
	b.WriteString("}\n")
	l.mu.Lock()
	defer l.mu.Unlock()
	io.WriteString(l.w, b.String())
}

// limited logs an event the relay can cause at any rate (ignored messages, refused offers) at
// most once per key and interval. The next one logged says how many were left out.
func (l *logger) limited(key, name string, kv ...string) {
	every := l.every
	if every == 0 {
		every = time.Minute
	}
	now := time.Now()
	l.mu.Lock()
	if l.seen == nil {
		l.seen = map[string]*limit{}
	}
	e := l.seen[key]
	if e == nil {
		e = &limit{}
		l.seen[key] = e
	}
	if !e.last.IsZero() && now.Sub(e.last) < every {
		e.suppressed++
		e.name, e.kv = name, kv
		l.mu.Unlock()
		return
	}
	n := e.suppressed
	e.last, e.suppressed, e.kv = now, 0, nil
	l.mu.Unlock()
	if n > 0 {
		kv = append(kv, "suppressed", strconv.Itoa(n))
	}
	l.event(name, kv...)
}

// flush logs, for each key with events left out since its last line, the last one left out, its
// suppressed the number left out (that one among them). Run calls it before the stop event: the
// counts would be lost otherwise.
func (l *logger) flush() {
	l.mu.Lock()
	var pending []*limit
	for _, e := range l.seen {
		if e.suppressed > 0 {
			c := *e
			pending = append(pending, &c)
			e.suppressed, e.kv = 0, nil
		}
	}
	l.mu.Unlock()
	for _, e := range pending {
		l.event(e.name, append(append([]string(nil), e.kv...), "suppressed", strconv.Itoa(e.suppressed))...)
	}
}
