package relayconnect

import (
	"io"
	"strings"
	"sync"
	"time"

	"github.com/smojon/md-runbook/apps/gate/internal/textutil"
)

// logger writes events as the gate does (internal/logx): one JSON line each, time first, string
// values. To stderr: the container's log. Never a token, never session data.
type logger struct {
	mu sync.Mutex
	w  io.Writer
}

// MaxValue: a value from the network (an error, a relay's word) is cut to this many bytes.
const MaxValue = 512

func (l *logger) event(name string, kv ...string) {
	var b strings.Builder
	b.WriteString(`{"time":"` + time.Now().UTC().Format("2006-01-02T15:04:05Z") + `"`)
	b.WriteString(`,"event":` + textutil.JSON(name))
	for i := 0; i+1 < len(kv); i += 2 {
		b.WriteString(`,"` + kv[i] + `":` + textutil.JSON(textutil.Cut(kv[i+1], MaxValue)))
	}
	b.WriteString("}\n")
	l.mu.Lock()
	defer l.mu.Unlock()
	io.WriteString(l.w, b.String())
}
