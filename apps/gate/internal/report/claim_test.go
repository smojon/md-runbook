//go:build unix

package report

import (
	"reflect"
	"testing"
)

// A batch's claim reaches the report events with the gate's own keys only.
func TestClaimFields(t *testing.T) {
	in := []string{"via", "relay", "event", "forged", "relay_client", "203.0.113.5", "relay", "wss://r1", "time", "x", "relay_session", "Ab3dEf9h", "odd"}
	want := []string{"via", "relay", "relay_client", "203.0.113.5", "relay", "wss://r1", "relay_session", "Ab3dEf9h"}
	if got := claimFields(in); !reflect.DeepEqual(got, want) {
		t.Errorf("%q", got)
	}
	if claimFields(nil) != nil {
		t.Error("nil")
	}
}
