// Package relayconnect is md-runbook-relay-connect: it keeps a control connection open to each
// md-runbook relay (dialling out over wss), and for each session the relay offers it dials the
// local sshd, then opens the session's data WebSocket and copies bytes both ways. The ops host
// then needs no inbound port (docs/design/relay-pairing.md, "option B").
package relayconnect

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

// The settings, from the environment.
const (
	EnvURLs        = "MDRB_RELAY_URLS"
	EnvName        = "MDRB_RELAY_NAME"
	EnvTokenFile   = "MDRB_RELAY_TOKEN_FILE"
	EnvTokenFiles  = "MDRB_RELAY_TOKEN_FILES"
	EnvSSHD        = "MDRB_RELAY_SSHD"
	EnvMaxSessions = "MDRB_RELAY_MAX_SESSIONS"
	EnvSpread      = "MDRB_RELAY_SPREAD_SOURCES"
	EnvCAFile      = "MDRB_RELAY_CA_FILE"
	EnvSessionsDir = "MDRB_RELAY_SESSIONS_DIR"

	DefaultSSHD        = "127.0.0.1:2222"
	DefaultMaxSessions = 16
	DefaultSessionsDir = "/run/md-runbook-relay"
	// TokenPrefix: every connector token starts with it (the relay refuses others at start).
	TokenPrefix = "mdrbc-"
	// MinRandom: characters a connector token holds after its prefix, at least, as the relay
	// checks at start (apps/relay config.ts CONNECTOR_MIN_RANDOM): 128 bits as hex.
	MinRandom = 32
)

// Config is what Load read.
type Config struct {
	// Relays: base URLs, normalised (wss://host[:port][/path], ws:// only to this machine).
	Relays []string
	Name   string
	// TokenFiles: each relay's token file, in the order of Relays (one file repeated when a
	// single MDRB_RELAY_TOKEN_FILE serves them all).
	TokenFiles  []string
	SSHD        string
	MaxSessions int
	Spread      bool
	// RootCAs: the system's roots plus MDRB_RELAY_CA_FILE's; nil without that file.
	RootCAs     *x509.CertPool
	SessionsDir string
}

func (c Config) tlsConfig() *tls.Config {
	return &tls.Config{RootCAs: c.RootCAs, MinVersion: tls.VersionTLS12}
}

var nameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// Load reads the settings. problems: why it can't run (exit 2); warnings: it runs, but logs them.
func Load(getenv func(string) string) (cfg Config, warnings []string, err error) {
	var problems []string
	add := func(format string, a ...any) { problems = append(problems, fmt.Sprintf(format, a...)) }

	raw := strings.TrimSpace(getenv(EnvURLs))
	if raw == "" {
		add("%s is not set: the relays to dial, such as wss://relay1.example.net,wss://relay2.example.net", EnvURLs)
	}
	seen := map[string]bool{}
	for _, s := range strings.Split(raw, ",") {
		if strings.TrimSpace(s) == "" {
			if raw != "" {
				add("%s: an empty entry", EnvURLs)
			}
			continue
		}
		u, problem := RelayURL(s)
		switch {
		case problem != "":
			add("%s: %s", EnvURLs, problem)
		case seen[u]:
			add("%s: %s is listed twice", EnvURLs, u)
		default:
			seen[u] = true
			cfg.Relays = append(cfg.Relays, u)
		}
	}

	cfg.Name = getenv(EnvName)
	switch {
	case cfg.Name == "":
		add("%s is not set: this ops host's name on the relay (a-z, 0-9 and -, at most 63)", EnvName)
	case !nameRE.MatchString(cfg.Name):
		add("%s %q: a-z, 0-9 and -, at most 63, not starting with -", EnvName, cfg.Name)
	}

	// A token per relay (threat model M1): a relay's operator sees the token it checks, and with
	// one token for all could register the name at the other relay too.
	urls := 0
	for _, s := range strings.Split(raw, ",") {
		if strings.TrimSpace(s) != "" {
			urls++
		}
	}
	one, many := getenv(EnvTokenFile), strings.TrimSpace(getenv(EnvTokenFiles))
	var files []string
	switch {
	case one != "" && many != "":
		add("%s and %s are both set: one file for one relay, or one file per relay, not both", EnvTokenFile, EnvTokenFiles)
	case one == "" && many == "":
		add("%s is not set (nor %s): the file that holds this connector's token (%s...), or one file per relay in the order of %s",
			EnvTokenFile, EnvTokenFiles, TokenPrefix, EnvURLs)
	case one != "":
		files = []string{one}
	default:
		for _, f := range strings.Split(many, ",") {
			if f = strings.TrimSpace(f); f == "" {
				add("%s: an empty entry", EnvTokenFiles)
				files = nil
				break
			}
			files = append(files, f)
		}
		if files != nil && urls > 0 && len(files) != urls {
			add("%s names %d files for %d relays: one per relay, in the order of %s", EnvTokenFiles, len(files), urls, EnvURLs)
			files = nil
		}
	}
	env := EnvTokenFile
	if many != "" {
		env = EnvTokenFiles
	}
	tokens := map[string]int{} // token → 1 + the relay it is for; compared, never shown
	for i, f := range files {
		tok, err := ReadToken(f)
		if err != nil {
			add("%s: %v", env, err)
			continue
		}
		if j, dup := tokens[tok]; dup {
			add("%s: the files for relays %d and %d hold the same token: give each relay its own", env, j, i+1)
		}
		tokens[tok] = i + 1
		if w := tokenFileWarning(f); w != "" {
			warnings = append(warnings, w)
		}
	}
	if len(files) == 1 && one != "" {
		for range max(urls, 1) {
			cfg.TokenFiles = append(cfg.TokenFiles, one)
		}
		if urls > 1 {
			warnings = append(warnings, fmt.Sprintf("%s: the same token for %d relays: a relay's operator could use it at the other; give each relay its own token (%s)",
				EnvTokenFile, urls, EnvTokenFiles))
		}
	} else {
		cfg.TokenFiles = files
	}

	cfg.SSHD = getenv(EnvSSHD)
	if cfg.SSHD == "" {
		cfg.SSHD = DefaultSSHD
	}
	if host, port, err := net.SplitHostPort(cfg.SSHD); err != nil || host == "" || !validPort(port) {
		add("%s %q: host:port, such as %s", EnvSSHD, cfg.SSHD, DefaultSSHD)
	}

	cfg.MaxSessions = DefaultMaxSessions
	if s := getenv(EnvMaxSessions); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > 1024 {
			add("%s %q: a whole number from 1 to 1024", EnvMaxSessions, s)
		}
		cfg.MaxSessions = n
	}

	switch s := strings.ToLower(getenv(EnvSpread)); s {
	case "", "yes":
		cfg.Spread = true
	case "no":
	default:
		add("%s %q: yes or no", EnvSpread, getenv(EnvSpread))
	}
	if cfg.Spread && runtime.GOOS != "linux" {
		cfg.Spread = false
		warnings = append(warnings, EnvSpread+": Linux only, off here (every session comes from 127.0.0.1)")
	}
	if host, _, err := net.SplitHostPort(cfg.SSHD); cfg.Spread && err == nil {
		if ip := net.ParseIP(host); ip == nil || ip.To4() == nil || !ip.IsLoopback() {
			cfg.Spread = false
			warnings = append(warnings, fmt.Sprintf("%s: only for an sshd on 127.0.0.0/8, off for %s", EnvSpread, cfg.SSHD))
		}
	}

	if f := getenv(EnvCAFile); f != "" {
		pool, err := caPool(f)
		if err != nil {
			add("%s: %v", EnvCAFile, err)
		}
		cfg.RootCAs = pool
	}

	cfg.SessionsDir = getenv(EnvSessionsDir)
	if cfg.SessionsDir == "" {
		cfg.SessionsDir = DefaultSessionsDir
	}

	if len(problems) > 0 {
		return cfg, warnings, errors.New(strings.Join(problems, "\n"))
	}
	return cfg, warnings, nil
}

func validPort(s string) bool {
	n, err := strconv.Atoi(s)
	return err == nil && n >= 1 && n <= 65535 && strconv.Itoa(n) == s
}

// RelayURL checks a relay address as the app's relayUrlProblem does: wss:// or https://, ws://
// or http:// only to localhost or 127.0.0.1 (not [::1]), a host, no user, query or fragment. It
// returns the base URL as ws(s)://host[:port][/path] without a trailing slash.
func RelayURL(raw string) (string, string) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, " \t\r\n\\?#") {
		return "", fmt.Sprintf("%q is not a relay address (no spaces, query or fragment)", s)
	}
	u, err := url.Parse(s)
	if err != nil || u.Opaque != "" || u.Host == "" || u.Hostname() == "" {
		return "", fmt.Sprintf("%q is not a relay address, such as wss://relay.example.net", s)
	}
	if u.User != nil {
		return "", fmt.Sprintf("%q: no user name or password in the address", s)
	}
	if p := u.Port(); p != "" && !validPort(p) {
		return "", fmt.Sprintf("%q: port %s", s, p)
	}
	host := strings.ToLower(u.Hostname())
	var scheme string
	switch strings.ToLower(u.Scheme) {
	case "wss", "https":
		scheme = "wss"
	case "ws", "http":
		switch host {
		case "localhost", "127.0.0.1":
			scheme = "ws"
		case "::1":
			return "", fmt.Sprintf("%q: ws:// to [::1] is refused, use ws://127.0.0.1", s)
		default:
			return "", fmt.Sprintf("%q: ws:// sends the token in clear; use wss:// (ws:// only to localhost or 127.0.0.1)", s)
		}
	default:
		return "", fmt.Sprintf("%q: wss:// (or ws:// to this machine)", s)
	}
	return scheme + "://" + u.Host + strings.TrimRight(u.EscapedPath(), "/"), ""
}

// tchar: RFC 7230's token characters (a subprotocol is a token).
func tchar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0
}

// ReadToken reads the token file: one token, blanks and line ends around it trimmed. The error
// never holds the token.
func ReadToken(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	b := make([]byte, 4097)
	n, _ := f.Read(b)
	if n > 4096 {
		return "", fmt.Errorf("%s: over 4 KiB, not a token", path)
	}
	tok := strings.TrimSpace(string(b[:n]))
	switch {
	case tok == "":
		return "", fmt.Errorf("%s is empty", path)
	case !strings.HasPrefix(tok, TokenPrefix):
		return "", fmt.Errorf("%s: a connector token starts with %s (client tokens can't register)", path, TokenPrefix)
	case len(tok)-len(TokenPrefix) < MinRandom:
		return "", fmt.Errorf("%s: a connector token needs at least %d characters after %s (printf '%s%%s\\n' \"$(openssl rand -hex 32)\")", path, MinRandom, TokenPrefix, TokenPrefix)
	}
	for i := 0; i < len(tok); i++ {
		if !tchar(tok[i]) {
			return "", fmt.Errorf("%s: the token has a character a WebSocket subprotocol can't hold (letters, digits and !#$%%&'*+-.^_`|~ only)", path)
		}
	}
	return tok, nil
}

// tokenFileWarning: others than the owner and its group may read or change the token file.
// Group read stays quiet: Kubernetes mounts a Secret 0440 for the pod's fsGroup.
func tokenFileWarning(path string) string {
	if runtime.GOOS == "windows" {
		return ""
	}
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	if m := fi.Mode().Perm(); m&0o027 != 0 {
		return fmt.Sprintf("%s: the token file is mode %04o: others may read or change it (chmod 0600, or 0440 as a Kubernetes Secret)", path, m)
	}
	return ""
}

func caPool(path string) (*x509.CertPool, error) {
	pem, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("%s holds no PEM certificate", path)
	}
	return pool, nil
}
