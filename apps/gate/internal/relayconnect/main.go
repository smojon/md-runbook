package relayconnect

import (
	"context"
	"fmt"
	"io"
	"strings"
)

const usage = `md-runbook-relay-connect: dials out to md-runbook relays and brings their sessions to the
local sshd, so the ops host needs no inbound port. Settings (environment):
  MDRB_RELAY_URLS            wss://relay1.example.net[,wss://relay2.example.net]  (required)
  MDRB_RELAY_NAME            this host's name on the relays                       (required)
  MDRB_RELAY_TOKEN_FILES     one token file per relay, in the order of MDRB_RELAY_URLS:
                             /etc/md-runbook-relay/token-1,/etc/md-runbook-relay/token-2
                             (each relay its own mdrbc-... token: a relay's operator sees it)
  MDRB_RELAY_TOKEN_FILE      or: one file with the token, for a single relay  (one of the two)
  MDRB_RELAY_SSHD            sshd's address                        (default 127.0.0.1:2222)
  MDRB_RELAY_MAX_SESSIONS    sessions at once, more are refused    (default 16)
  MDRB_RELAY_SPREAD_SOURCES  yes or no: one 127.x source per client (Linux; default yes)
  MDRB_RELAY_CA_FILE         a PEM CA to trust besides the system's (optional)
  MDRB_RELAY_SESSIONS_DIR    where the gate learns relay clients   (default /run/md-runbook-relay)
                             The connector's own directory: its old files are removed at start.
`

// Main runs the connector until ctx ends: 0 then, 2 for wrong settings or arguments.
func Main(ctx context.Context, args []string, getenv func(string) string, stderr io.Writer) int {
	if len(args) > 1 {
		io.WriteString(stderr, usage)
		if args[1] == "-h" || args[1] == "--help" {
			return 0
		}
		return 2
	}
	cfg, warnings, err := Load(getenv)
	if err != nil {
		for _, line := range strings.Split(err.Error(), "\n") {
			fmt.Fprintf(stderr, "md-runbook-relay-connect: %s\n", line)
		}
		fmt.Fprintf(stderr, "md-runbook-relay-connect: --help lists the settings\n")
		return 2
	}
	r := NewRunner(cfg, stderr)
	for _, w := range warnings {
		r.log.event("warning", "why", w)
	}
	r.Run(ctx)
	return 0
}
