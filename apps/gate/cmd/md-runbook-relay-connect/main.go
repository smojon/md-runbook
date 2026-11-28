// md-runbook-relay-connect: runs next to the ops host's sshd, dials out to md-runbook relays and
// splices each session they offer to sshd. See the relayconnect package.
package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"github.com/smojon/md-runbook/apps/gate/internal/relayconnect"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	code := relayconnect.Main(ctx, os.Args, os.Getenv, os.Stderr)
	stop()
	os.Exit(code)
}
