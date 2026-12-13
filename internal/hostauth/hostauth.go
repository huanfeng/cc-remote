// Package hostauth lets a local client check that the host answering a URL
// knows the access token before sending it: while the host is down, another
// local user could listen on its port to collect the token.
package hostauth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"cc-remote/internal/hostlock"
)

// Path is the host's proof endpoint; it needs no token.
const Path = "/api/hello"

// Marker is the file a host that answers Path writes in its data directory
// when it starts: from then on, nothing in its place is trusted without the proof.
const Marker = "host-proof"

// MarkHost records that a host answering Path runs from dataDir.
func MarkHost(dataDir string) error {
	return os.WriteFile(filepath.Join(dataDir, Marker), []byte("1\n"), 0o600)
}

// Allowed reports whether the token may go to base: this machine (where Check
// proves the host) or an HTTPS host, never plain HTTP across the network.
func Allowed(base string) bool {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || u.User != nil {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" && Local(base)
}

var nonceRE = regexp.MustCompile(`^[0-9a-f]{32,128}$`)

// ValidNonce reports whether a request's nonce has the form clients send.
func ValidNonce(nonce string) bool { return nonceRE.MatchString(nonce) }

// Proof is what a host holding token answers for nonce on a connection to
// addr, the address it accepted the connection on. Binding the address keeps a
// proof from being relayed: a service on another port could otherwise ask the
// real host for one and pass it off as its own.
func Proof(token, nonce, addr string) string {
	mac := hmac.New(sha256.New, []byte(token))
	mac.Write([]byte("cc-remote host proof\x00" + nonce + "\x00" + addr))
	return hex.EncodeToString(mac.Sum(nil))
}

// NetworkScope is the value of ?scope= that asks for a proof a client on another
// machine can check. Proof names the address the host accepted the connection
// on, which such a client cannot know (behind a reverse proxy or NAT it is
// not the address it dialled); this one names only the nonce. It stops a
// device that merely sits at the same address on another network from being
// taken for the host; it does not stop one that relays the challenge to the
// real host, which only TLS does. Hosts before it answer Proof under the same
// path and leave "scope" out of the reply, so a client can tell them apart.
const NetworkScope = "network"

// NetworkProof is what a host holding token answers for nonce when asked for
// NetworkScope. Its own prefix keeps it from ever equalling a Proof.
func NetworkProof(token, nonce string) string {
	mac := hmac.New(sha256.New, []byte(token))
	mac.Write([]byte("cc-remote network proof\x00" + nonce))
	return hex.EncodeToString(mac.Sum(nil))
}

var (
	// ErrWrongToken: a CC Remote host answers but holds another token.
	ErrWrongToken = errors.New("the host does not hold this access token")
	// ErrNotHost: whatever answers cannot show it is this data directory's host.
	ErrNotHost = errors.New("the service answering is not this data directory's host")
)

// Local reports whether base names this machine (localhost or a loopback IP).
func Local(base string) bool {
	u, err := url.Parse(base)
	if err != nil {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Hostname() == "localhost" || ip != nil && ip.IsLoopback()
}

// Verify is Check for a host on this machine, where another user can take the
// port; an HTTPS host elsewhere is vouched for by its certificate.
func Verify(client *http.Client, base, token, dataDir string) error {
	if !Local(base) && strings.HasPrefix(strings.ToLower(base), "https://") {
		return nil
	}
	return Check(client, base, token, dataDir)
}

// Check returns nil when the host at base proves it holds token. A host too
// old to prove it is accepted while it holds dataDir's lock (it is the one
// running), and only until a newer host has run there (Marker): the lock does
// not say where that host listens. Other errors mean nothing answered.
func Check(client *http.Client, base, token, dataDir string) error {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return err
	}
	nonce := hex.EncodeToString(b)
	req, err := http.NewRequest(http.MethodGet, base+Path+"?nonce="+nonce, nil)
	if err != nil {
		return err
	}
	var addr string // where the request really went: the first connection only
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
		if addr == "" {
			addr = info.Conn.RemoteAddr().String()
		}
	}}))
	// A redirect would let the service at base fetch the real host's proof.
	once := *client
	once.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := once.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
		var v struct {
			Proof string `json:"proof"`
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&v) != nil {
			return ErrNotHost
		}
		if token == "" || addr == "" || !hmac.Equal([]byte(v.Proof), []byte(Proof(token, nonce, addr))) {
			return ErrWrongToken
		}
		return nil
	case http.StatusUnauthorized, http.StatusNotFound: // a host before /api/hello
		if _, err := os.Stat(filepath.Join(dataDir, Marker)); dataDir != "" && errors.Is(err, os.ErrNotExist) && hostlock.Held(dataDir) {
			return nil
		}
	}
	return ErrNotHost
}
