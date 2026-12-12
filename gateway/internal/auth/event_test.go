// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// record collects events; a callback that takes the store's lock would hang
// if it were called while the store is locked.
func record(a *Authenticator) *[]Event {
	var got []Event
	a.cfg.OnEvent = func(e Event) {
		a.store.Len()
		got = append(got, e)
	}
	return &got
}

func TestSessionEvents(t *testing.T) {
	a, accounts, mux := newLocalAuth(t)
	got := record(a)
	now := time.Now()
	a.store.now = func() time.Time { return now }
	signIn := func() *http.Cookie {
		t.Helper()
		c := sessionCookie(localLogin(mux, `{"username":"alice","password":"correct horse battery"}`, nil))
		if c == nil {
			t.Fatal("no session")
		}
		return c
	}
	last := func(action, reason string) Event {
		t.Helper()
		e := (*got)[len(*got)-1]
		if e.Action != action || e.Reason != reason {
			t.Fatalf("last event %+v, want %s %q", e, action, reason)
		}
		return e
	}

	localLogin(mux, `{"username":"alice","password":"wrong"}`, nil)
	if e := last("sign-in", "invalid credentials"); !e.Refused || e.Username != "alice" || e.Client != "10.1.2.3" {
		t.Fatalf("%+v", e)
	}
	c := signIn()
	start := last("session-start", "")
	if start.Username != "forge:alice" || len(start.Groups) != 1 || start.Session == "" ||
		strings.Contains(c.Value, start.Session) {
		t.Fatalf("%+v", start)
	}

	r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/Delete", nil)
	r.AddCookie(c)
	a.Middleware(http.NotFoundHandler()).ServeHTTP(httptest.NewRecorder(), r)
	if e := last("request", "missing or invalid CSRF token"); !e.Refused || e.Session != start.Session {
		t.Fatalf("%+v", e)
	}

	now = now.Add(2 * time.Hour)
	a.store.Sweep()
	if e := last("session-end", "expired"); e.Session != start.Session || e.Username != "forge:alice" {
		t.Fatalf("%+v", e)
	}

	now = time.Now()
	signIn()
	acct := accounts.accts["alice"]
	acct.Groups = []string{"admins"}
	accounts.set("alice", acct)
	a.AccountsChanged()
	last("session-end", accountChanged)
	if a.store.Len() != 0 {
		t.Fatal("session survived")
	}
}

func TestIdleAndEvictedSessionsAreReported(t *testing.T) {
	a := newDevAuth(t)
	got := record(a)
	now := time.Unix(1000, 0)
	a.store.now, a.store.idleTimeout, a.store.maxPerUser = func() time.Time { return now }, time.Minute, 1
	for range 2 {
		if _, err := a.store.Create(Identity{Username: "u"}, nil, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(2 * time.Minute)
	a.store.Sweep()
	var reasons []string
	for _, e := range *got {
		reasons = append(reasons, e.Reason)
	}
	if s := strings.Join(reasons, ","); s != "too many sessions of this user,idle" {
		t.Fatalf("reasons %s", s)
	}
}

func TestRefusedRefreshIsReported(t *testing.T) {
	a, sess := oidcRefreshAuth(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
	})
	got := record(a)
	if _, err := a.refresh(context.Background(), sess); err == nil {
		t.Fatal("refresh succeeded")
	}
	if len(*got) != 1 || (*got)[0].Reason != "identity provider refused the refresh" {
		t.Fatalf("%+v", *got)
	}
}

func TestRefusedRequestsAreReported(t *testing.T) {
	a, _, mux := newLocalAuth(t)
	got := record(a)
	localLogin(mux, aliceBody, func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") })
	localLogin(mux, aliceBody, func(r *http.Request) { r.Header.Del(LoginHeader) })
	c := sessionCookie(localLogin(mux, aliceBody, nil))
	sess, _ := a.store.Get(c.Value)
	logout := func(csrf string) {
		r := httptest.NewRequest("POST", "/auth/logout", nil)
		r.AddCookie(c)
		r.Header.Set(CSRFHeader, csrf)
		mux.ServeHTTP(httptest.NewRecorder(), r)
	}
	logout("wrong")
	logout(sess.CSRFToken)
	if s := summary(*got); s != "sign-in refused: origin or login header not allowed; "+
		"sign-in refused: origin or login header not allowed; session-start: ; "+
		"request refused: missing or invalid CSRF token; session-end: signed out" {
		t.Fatal(s)
	}
}

func summary(events []Event) string {
	var out []string
	for _, e := range events {
		s := e.Action
		if e.Refused {
			s += " refused"
		}
		out = append(out, s+": "+e.Reason)
	}
	return strings.Join(out, "; ")
}

// idp is an identity provider that signs whatever claims it is given.
type idp struct {
	*httptest.Server
	claims   map[string]any
	tamper   func(token string) string // changes the signed token, when set
	verifier string                    // the PKCE verifier of the last exchange
}

func newIDP(t *testing.T) *idp {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	b64 := base64.RawURLEncoding.EncodeToString
	p := &idp{}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var out any
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			out = map[string]any{"issuer": p.URL, "authorization_endpoint": p.URL + "/auth", "token_endpoint": p.URL + "/token",
				"jwks_uri": p.URL + "/keys", "id_token_signing_alg_values_supported": []string{"RS256"}}
		case "/keys":
			out = map[string]any{"keys": []any{map[string]any{"kty": "RSA", "alg": "RS256", "use": "sig", "kid": "k",
				"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes())}}}
		case "/token":
			claims := map[string]any{"iss": p.URL, "aud": "forge", "exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix()}
			maps.Copy(claims, p.claims)
			body, _ := json.Marshal(claims)
			signed := b64([]byte(`{"alg":"RS256","kid":"k"}`)) + "." + b64(body)
			sum := sha256.Sum256([]byte(signed))
			sig, _ := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
			idToken := signed + "." + b64(sig)
			if p.tamper != nil {
				idToken = p.tamper(idToken)
			}
			p.verifier = r.FormValue("code_verifier")
			out = map[string]any{"access_token": "a", "token_type": "Bearer", "refresh_token": "r", "expires_in": 1,
				"id_token": idToken}
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(p.Close)
	return p
}

func TestOIDCEvents(t *testing.T) {
	p := newIDP(t)
	a, err := New(t.Context(), Config{
		Mode: ModeOIDC, IssuerURL: p.URL, ClientID: "forge", RedirectURL: "https://forge.example/auth/callback",
		Mapping: testMapping(), AllowedOrigins: []string{"https://forge.example"}, SecureCookies: true,
		SessionMaxLifetime: time.Hour, SessionIdleTimeout: time.Hour, MaxSessions: 10,
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	got := record(a)
	mux := http.NewServeMux()
	a.Routes(mux)
	callback := func(query string, c *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/auth/callback?"+query, nil)
		if c != nil {
			r.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, r)
		return rec
	}
	begin := func() (url.Values, *http.Cookie) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login", nil))
		u, _ := url.Parse(rec.Header().Get("Location"))
		return u.Query(), rec.Result().Cookies()[0]
	}
	signIn := func(claims map[string]any) *httptest.ResponseRecorder {
		q, c := begin()
		p.claims = maps.Clone(claims)
		p.claims["nonce"] = q.Get("nonce")
		return callback("code=x&state="+q.Get("state"), c)
	}
	expect := func(want string) []Event {
		t.Helper()
		events := *got
		*got = nil
		if s := summary(events); s != want {
			t.Fatalf("events %q, want %q", s, want)
		}
		return events
	}

	callback("code=x&state=s", nil)
	expect("sign-in refused: login state missing")
	q, c := begin()
	callback("code=x&state=forged", c)
	expect("sign-in refused: login state mismatch")
	a.now = func() time.Time { return time.Now().Add(loginTTL + time.Minute) }
	callback("code=x&state="+q.Get("state"), c)
	expect("sign-in refused: login expired")
	a.now = time.Now
	q, c = begin()
	callback("error=access_denied&state="+q.Get("state"), c)
	expect("sign-in refused: identity provider returned an error")

	signIn(map[string]any{"sub": "s1"}) // verified, but without a user name
	if e := expect("sign-in refused: identity not accepted"); e[0].Subject != "s1" {
		t.Fatalf("%+v", e)
	}
	user := map[string]any{"sub": "s2", "email": "olivia@example.test", "email_verified": true, "groups": []string{"b", "a"}}
	rec := signIn(user)
	start := expect("session-start: ")
	sess, ok := a.store.Get(sessionCookie(rec).Value)
	if !ok || start[0].Username != sess.Identity.Username || start[0].Subject != "s2" || len(start[0].Groups) != 2 {
		t.Fatalf("%+v", start)
	}

	refresh := func(change string, v any) {
		t.Helper()
		p.claims = maps.Clone(user)
		p.claims[change] = v
		sess, _ = a.store.Get(sess.ID)
		_, _ = a.refresh(context.Background(), sess)
	}
	refresh("groups", []string{"a", "b"})
	expect("") // the same groups in another order
	refresh("groups", []string{"a"})
	if e := expect("session-change: groups changed at the identity provider"); len(e[0].Groups) != 1 {
		t.Fatalf("%+v", e)
	}
	refresh("iss", "https://other.example")
	expect("session-end: identity not accepted at refresh")
	sess, _ = a.store.Get(sessionCookie(signIn(user)).Value)
	expect("session-start: ")
	refresh("email", "eve@example.test")
	expect("session-end: identity changed at refresh")
}
