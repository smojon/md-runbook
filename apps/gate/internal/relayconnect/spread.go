package relayconnect

import (
	"crypto/sha256"
	"fmt"
	"net"
	"strings"
)

// ParseClient reads the client address the relay claims for a session: an IP address (in
// brackets or not), nothing else. "" when it isn't one: the claim is dropped, never logged. It is
// a claim (the relay could say anything): only logged, and only spreads sources (D8).
func ParseClient(s string) net.IP {
	if len(s) > 64 {
		return nil
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		s = s[1 : len(s)-1]
	}
	return net.ParseIP(s) // no zones, no ports, no leading zeros
}

// ClientKey is what the relay's limits count a client by (apps/relay/src/relay.ts clientKey):
// an IPv4 address as such, also when IPv6 embeds it (IPv4-mapped ::ffff:0:0/96, IPv4-translated
// ::ffff:0:0:0/96, IPv4-compatible ::/96 but not :: or ::1, NAT64 64:ff9b::/96); any other IPv6
// address by its /64, as "a:b:c:d::/64".
func ClientKey(ip net.IP) string {
	if v4 := ip.To4(); v4 != nil && len(ip) == net.IPv4len {
		return v4.String()
	}
	b := ip.To16()
	if b == nil {
		return ""
	}
	zero := func(from, to int) bool {
		for _, x := range b[from:to] {
			if x != 0 {
				return false
			}
		}
		return true
	}
	v4 := net.IP(b[12:16]).String()
	switch {
	case zero(0, 10) && b[10] == 0xff && b[11] == 0xff,
		zero(0, 8) && b[8] == 0xff && b[9] == 0xff && zero(10, 12),
		zero(0, 12) && v4 != "0.0.0.0" && v4 != "0.0.0.1",
		b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && zero(4, 12):
		return v4
	}
	return fmt.Sprintf("%x:%x:%x:%x::/64", uint16(b[0])<<8|uint16(b[1]), uint16(b[2])<<8|uint16(b[3]), uint16(b[4])<<8|uint16(b[5]), uint16(b[6])<<8|uint16(b[7]))
}

// SpreadSource is the loopback address a client's sessions come from (D6): 127 and the first 24
// bits of the SHA-256 of its ClientKey, so sshd's PerSourcePenalties and PerSourceMaxStartups
// count each client on its own, not all relay sessions as one. The network and broadcast
// addresses of 127/8 (2 in 16.7 million) become 127.0.0.1.
func SpreadSource(key string) net.IP {
	h := sha256.Sum256([]byte(key))
	if h[0] == h[1] && h[1] == h[2] && (h[0] == 0 || h[0] == 0xff) {
		return net.IPv4(127, 0, 0, 1).To4()
	}
	return net.IPv4(127, h[0], h[1], h[2]).To4()
}
