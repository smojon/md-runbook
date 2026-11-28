package relayconnect

import (
	"path/filepath"
	"strings"
	"testing"
)

// A token per relay (threat model of option B, M1): a relay's operator sees the token it checks,
// so with one token for two relays it could register the name at the other one.

const (
	token1 = "mdrbc-relay-one-0123456789abcdefghijklmn"
	token2 = "mdrbc-relay-two-0123456789abcdefghijklmn"
)

func TestLoadTokenFiles(t *testing.T) {
	f1, f2 := tokenFile(t, token1), tokenFile(t, token2)
	same := tokenFile(t, token1)
	two := "wss://r1.example.net,wss://r2.example.net"
	env := func(kv ...string) func(string) string {
		m := map[string]string{EnvURLs: two, EnvName: "prod-eu"}
		for i := 0; i+1 < len(kv); i += 2 {
			m[kv[i]] = kv[i+1]
		}
		return func(k string) string { return m[k] }
	}
	sameWarning := func(ws []string) bool {
		for _, w := range ws {
			if strings.Contains(w, "the same token for 2 relays") && strings.Contains(w, "give each relay its own token") {
				return true
			}
		}
		return false
	}

	cfg, w, err := Load(env(EnvTokenFiles, f1+", "+f2))
	if err != nil || strings.Join(cfg.TokenFiles, " ") != f1+" "+f2 || sameWarning(w) {
		t.Fatalf("per relay: %v %v %v", cfg.TokenFiles, w, err)
	}
	// One file for two relays still works, with a warning.
	cfg, w, err = Load(env(EnvTokenFile, f1))
	if err != nil || strings.Join(cfg.TokenFiles, " ") != f1+" "+f1 || !sameWarning(w) {
		t.Fatalf("one file, two relays: %v %v %v", cfg.TokenFiles, w, err)
	}
	// One file, one relay: no warning.
	cfg, w, err = Load(env(EnvURLs, "wss://r1.example.net", EnvTokenFile, f1))
	if err != nil || strings.Join(cfg.TokenFiles, " ") != f1 || sameWarning(w) {
		t.Fatalf("one file, one relay: %v %v %v", cfg.TokenFiles, w, err)
	}
	cfg, _, err = Load(env(EnvURLs, "wss://r1.example.net", EnvTokenFiles, f1))
	if err != nil || strings.Join(cfg.TokenFiles, " ") != f1 {
		t.Fatalf("one of TOKEN_FILES, one relay: %v %v", cfg.TokenFiles, err)
	}

	for name, tc := range map[string]struct {
		env  func(string) string
		want string
	}{
		"both set":         {env(EnvTokenFile, f1, EnvTokenFiles, f1+","+f2), "both set"},
		"neither":          {env(), EnvTokenFile + " is not set (nor " + EnvTokenFiles + ")"},
		"one for two":      {env(EnvTokenFiles, f1), "names 1 files for 2 relays"},
		"three for two":    {env(EnvTokenFiles, f1+","+f2+","+same), "names 3 files for 2 relays"},
		"empty entry":      {env(EnvTokenFiles, f1+","), "an empty entry"},
		"same token":       {env(EnvTokenFiles, f1+","+same), "relays 1 and 2 hold the same token"},
		"same file":        {env(EnvTokenFiles, f1+","+f1), "relays 1 and 2 hold the same token"},
		"bad second token": {env(EnvTokenFiles, f1+","+tokenFile(t, "not-a-connector-token-0123456789")), "starts with mdrbc-"},
		"missing second":   {env(EnvTokenFiles, f1+","+filepath.Join(t.TempDir(), "none")), EnvTokenFiles},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := Load(tc.env)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("%v, want %q", err, tc.want)
			}
			for _, tok := range []string{token1, token2} {
				if strings.Contains(err.Error(), tok) {
					t.Fatal("a token in the error")
				}
			}
		})
	}
}

// Each relay hears only its own token, on its control socket and on its sessions' data sockets.
func TestTokenPerRelay(t *testing.T) {
	r1, r2 := newFakeRelay(t, false), newFakeRelay(t, false)
	r1.token, r2.token = token1, token2
	r2.hello = `{"t":"hello","relay":"r2","ping":30}`
	sshd := newSSHD(t, nil)
	h := newHarness(t, sshd.ln.Addr().String(), r1.url(), r2.url())
	h.r.cfg.TokenFiles = []string{tokenFile(t, token1), tokenFile(t, token2)}
	h.start(t)
	c1 := recv(t, r1.ctl, "relay 1's control socket")
	c2 := recv(t, r2.ctl, "relay 2's control socket")
	offer(t, c1, newID(), "203.0.113.5")
	recv(t, r1.accepts, "relay 1's data socket")
	offer(t, c2, newID(), "203.0.113.6")
	recv(t, r2.accepts, "relay 2's data socket")
	for _, rc := range []struct {
		fr          *fakeRelay
		own, others string
	}{{r1, token1, token2}, {r2, token2, token1}} {
		rc.fr.mu.Lock()
		heard := append([]string(nil), rc.fr.offered...)
		rc.fr.mu.Unlock()
		paths := map[string]bool{}
		for _, o := range heard {
			path, tok, _ := strings.Cut(o, " ")
			if tok != rc.own {
				t.Fatalf("relay %s heard another relay's token on %s", rc.fr.url(), path)
			}
			paths[path] = true
		}
		if !paths[ControlPath] || !paths[AcceptPath] {
			t.Fatalf("relay %s: %v", rc.fr.url(), paths)
		}
	}
	for _, tok := range []string{token1, token2} {
		if strings.Contains(h.log.String(), tok) {
			t.Fatal("a token in the log")
		}
	}
}
