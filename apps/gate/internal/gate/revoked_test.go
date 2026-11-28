//go:build unix

package gate

import (
	"strings"
	"testing"
)

// The revoked list as md-runbook verify prints a hash, and as people paste it: the same lines
// count on the gate as in clients (src/cli/signedRun.ts isRevoked).
func TestRevokedList(t *testing.T) {
	hash := strings.Repeat("ab12", 16)
	upper := strings.ToUpper(hash)
	for _, line := range []string{hash, "sha256:" + hash, "SHA256:" + upper, " Sha256: " + upper + "\r", "\t" + upper + "\t"} {
		if !revoked("# withdrawn\n"+line+"\n", hash) {
			t.Errorf("%q: not seen as revoked", line)
		}
	}
	for _, line := range []string{hash[1:], "sha1:" + hash, "sha256:" + hash + "0", ""} {
		if revoked(line+"\n", hash) {
			t.Errorf("%q: seen as revoked", line)
		}
	}
}
