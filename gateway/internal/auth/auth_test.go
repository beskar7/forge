// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testMapping() Mapping {
	return Mapping{UsernameClaim: "email", UsernamePrefix: "forge:", GroupsClaim: "groups", GroupsPrefix: "forge:", RequireVerifiedEmail: true}
}

func TestMapIdentity(t *testing.T) {
	m := testMapping()
	id, err := m.Map(map[string]any{"email": "a@example.com", "email_verified": true, "groups": []any{"ops", "ops", "system:masters"}, "sub": "s1"})
	if err != nil {
		t.Fatal(err)
	}
	if id.Username != "forge:a@example.com" {
		t.Fatalf("username %q", id.Username)
	}
	if len(id.Groups) != 2 || id.Groups[0] != "forge:ops" || id.Groups[1] != "forge:system:masters" {
		t.Fatalf("groups %v", id.Groups)
	}
}

func TestMapIdentityRejects(t *testing.T) {
	m := testMapping()
	cases := []map[string]any{
		{"email": "a@example.com"},                    // unverified
		{"email": "", "email_verified": true},         // empty
		{"email_verified": true},                      // missing
		{"email": []any{"x"}, "email_verified": true}, // wrong type
	}
	for i, c := range cases {
		if _, err := m.Map(c); err == nil {
			t.Errorf("case %d: expected rejection", i)
		}
	}
	unprefixed := Mapping{UsernameClaim: "sub", GroupsClaim: "groups"}
	if _, err := unprefixed.Map(map[string]any{"sub": "system:admin"}); err == nil {
		t.Error("system: username must be rejected")
	}
	id, err := unprefixed.Map(map[string]any{"sub": "bob", "groups": []any{"system:masters", "dev"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(id.Groups) != 1 || id.Groups[0] != "dev" {
		t.Fatalf("reserved groups must be dropped: %v", id.Groups)
	}
}

func TestMappingAllowedGroups(t *testing.T) {
	m := testMapping()
	m.AllowedGroups = []string{"ops"}
	id, err := m.Map(map[string]any{"email": "a@x", "email_verified": true, "groups": []any{"ops", "finance"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(id.Groups) != 1 || id.Groups[0] != "forge:ops" {
		t.Fatalf("groups %v", id.Groups)
	}
}

func TestMappingValidate(t *testing.T) {
	if (Mapping{UsernameClaim: "sub", UsernamePrefix: "system:x"}).Validate() == nil {
		t.Error("system: prefix must be refused")
	}
	if (Mapping{}).Validate() == nil {
		t.Error("empty username claim must be refused")
	}
}

func TestSafeRedirect(t *testing.T) {
	ok := map[string]string{
		"/hosts":                "/hosts",
		"/hosts?ns=a#x":         "/hosts?ns=a#x",
		"":                      "/",
		"//evil.example":        "/",
		"/\\evil.example":       "/",
		"https://evil.example/": "/",
		"javascript:alert(1)":   "/",
		"/a\r\nSet-Cookie: x":   "/",
	}
	for in, want := range ok {
		if got := SafeRedirect(in); got != want {
			t.Errorf("SafeRedirect(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStoreLifecycle(t *testing.T) {
	s := NewStore(2, time.Minute)
	now := time.Unix(1000, 0)
	s.now = func() time.Time { return now }
	a, err := s.Create(Identity{Username: "forge:a"}, nil, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Create(Identity{Username: "forge:b"}, nil, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Create(Identity{Username: "forge:c"}, nil, now.Add(time.Hour)); !errors.Is(err, ErrSessionLimit) {
		t.Fatalf("expected limit, got %v", err)
	}
	if a.ID == a.CSRFToken || len(a.ID) < 40 {
		t.Fatal("weak session identifiers")
	}
	now = now.Add(2 * time.Minute) // idle timeout exceeded
	if _, ok := s.Get(a.ID); ok {
		t.Fatal("idle session must expire")
	}
	c, _ := s.Create(Identity{Username: "forge:c"}, nil, now.Add(time.Second))
	now = now.Add(2 * time.Second)
	if _, ok := s.Get(c.ID); ok {
		t.Fatal("absolute expiry must end the session")
	}
	d, _ := s.Create(Identity{Username: "forge:d"}, nil, now.Add(time.Hour))
	if n := s.DeleteUser("forge:d"); n != 1 {
		t.Fatalf("revoked %d", n)
	}
	if _, ok := s.Get(d.ID); ok {
		t.Fatal("revoked session still valid")
	}
}

func newDevAuth(t *testing.T) *Authenticator {
	t.Helper()
	a, err := New(context.Background(), Config{
		Mode: ModeDev, Mapping: testMapping(), DevUsername: "dev@example.com",
		AllowedOrigins: []string{"https://forge.example"}, SecureCookies: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func login(t *testing.T, a *Authenticator) (*http.Cookie, string) {
	t.Helper()
	mux := http.NewServeMux()
	a.Routes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login?redirect=//evil", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("login: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	var c *http.Cookie
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == "__Host-forge-session" {
			c = ck
		}
	}
	if c == nil || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie attributes: %+v", c)
	}
	sess, _ := a.Store().Get(c.Value)
	return c, sess.CSRFToken
}

func TestMiddleware(t *testing.T) {
	a := newDevAuth(t)
	cookie, csrf := login(t, a)
	var seen *Identity
	h := a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = IdentityFrom(r.Context())
	}))
	do := func(mod func(*http.Request)) int {
		r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/List", strings.NewReader("{}"))
		mod(r)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	if c := do(func(r *http.Request) {}); c != 401 {
		t.Errorf("no cookie: %d", c)
	}
	if c := do(func(r *http.Request) { r.AddCookie(cookie) }); c != 403 {
		t.Errorf("no csrf: %d", c)
	}
	if c := do(func(r *http.Request) { r.AddCookie(cookie); r.Header.Set(CSRFHeader, "wrong") }); c != 403 {
		t.Errorf("bad csrf: %d", c)
	}
	if c := do(func(r *http.Request) {
		r.AddCookie(cookie)
		r.Header.Set(CSRFHeader, csrf)
		r.Header.Set("Origin", "https://evil.example")
	}); c != 403 {
		t.Errorf("foreign origin: %d", c)
	}
	if c := do(func(r *http.Request) {
		r.AddCookie(cookie)
		r.Header.Set(CSRFHeader, csrf)
		r.Header.Set("Origin", "https://forge.example")
		r.Header.Set("Impersonate-User", "system:admin")
	}); c != 200 {
		t.Errorf("valid request: %d", c)
	}
	if seen == nil || seen.Username != "forge:dev@example.com" {
		t.Fatalf("identity %+v", seen)
	}
}

func TestLogoutRequiresCSRF(t *testing.T) {
	a := newDevAuth(t)
	cookie, csrf := login(t, a)
	mux := http.NewServeMux()
	a.Routes(mux)
	r := httptest.NewRequest("POST", "/auth/logout", nil)
	r.AddCookie(cookie)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, r)
	if rec.Code != 403 {
		t.Fatalf("logout without csrf: %d", rec.Code)
	}
	r = httptest.NewRequest("POST", "/auth/logout", nil)
	r.AddCookie(cookie)
	r.Header.Set(CSRFHeader, csrf)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, r)
	if rec.Code != 200 {
		t.Fatalf("logout: %d", rec.Code)
	}
	if _, ok := a.Store().Get(cookie.Value); ok {
		t.Fatal("session survived logout")
	}
}

func TestOIDCModeRequiresSecureCookies(t *testing.T) {
	_, err := New(context.Background(), Config{Mode: ModeOIDC, IssuerURL: "https://idp", ClientID: "c", RedirectURL: "https://f/auth/callback", Mapping: testMapping()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err == nil || !strings.Contains(err.Error(), "secure cookies") {
		t.Fatalf("expected secure cookie refusal, got %v", err)
	}
}

func TestSafeRedirectAfterCleaning(t *testing.T) {
	for _, in := range []string{"/a/../\\evil.com", "/a/..//evil.com", "/%5cevil.com", "/%5Cevil.com", "/./\\evil", "/..//evil"} {
		got := SafeRedirect(in)
		if strings.HasPrefix(got, "//") || strings.Contains(got, "\\") || strings.Contains(strings.ToLower(got), "%5c") {
			t.Errorf("SafeRedirect(%q) = %q escapes the origin", in, got)
		}
	}
	if got := SafeRedirect("/hosts/../machines?x=1"); got != "/machines?x=1" {
		t.Errorf("cleaning: %q", got)
	}
}

func TestLoginRedirectHeaderIsExact(t *testing.T) {
	a := newDevAuth(t)
	mux := http.NewServeMux()
	a.Routes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login?redirect=/a/../%5Cevil.com", nil))
	if loc := rec.Header().Get("Location"); loc != "/" {
		t.Fatalf("Location %q", loc)
	}
}

func TestSealedLoginCookie(t *testing.T) {
	a := newDevAuth(t)
	p := pendingLogin{State: "s", Nonce: "n", Verifier: "v", Redirect: "/x", Created: 1}
	v, err := a.seal(p)
	if err != nil {
		t.Fatal(err)
	}
	got, err := a.open(v)
	if err != nil || *got != p {
		t.Fatalf("round trip: %+v %v", got, err)
	}
	tampered := []byte(v)
	tampered[len(tampered)-2] ^= 1
	if _, err := a.open(string(tampered)); err == nil {
		t.Fatal("tampered cookie accepted")
	}
	other := newDevAuth(t)
	if _, err := other.open(v); err == nil {
		t.Fatal("cookie sealed by another key accepted")
	}
}

func TestPerUserSessionCap(t *testing.T) {
	s := NewStore(1000, time.Hour)
	now := time.Unix(1000, 0)
	s.now = func() time.Time { return now }
	var first *Session
	for i := 0; i < DefaultMaxSessionsPerUser+5; i++ {
		now = now.Add(time.Second)
		sess, err := s.Create(Identity{Username: "forge:flood"}, nil, now.Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = sess
		}
	}
	if s.Len() != DefaultMaxSessionsPerUser {
		t.Fatalf("sessions %d", s.Len())
	}
	if _, ok := s.Get(first.ID); ok {
		t.Fatal("oldest session not evicted")
	}
	if _, err := s.Create(Identity{Username: "forge:other"}, nil, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
}

func TestRevocationCancelsRequests(t *testing.T) {
	a := newDevAuth(t)
	cookie, csrf := login(t, a)
	started := make(chan struct{})
	ended := make(chan struct{})
	h := a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(ended)
	}))
	r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/Watch", nil)
	r.AddCookie(cookie)
	r.Header.Set(CSRFHeader, csrf)
	go h.ServeHTTP(httptest.NewRecorder(), r)
	<-started
	a.Store().Delete(cookie.Value)
	select {
	case <-ended:
	case <-time.After(2 * time.Second):
		t.Fatal("request survived session revocation")
	}
}
