// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/beskar7/forge/gateway/internal/localaccounts"
)

// fakeAccounts is an in-memory account source with plain passwords, so the
// handler tests do not pay for Argon2id.
type fakeAccounts struct {
	mu    sync.Mutex
	pw    map[string]string
	accts map[string]localaccounts.Account
	calls int
}

func (f *fakeAccounts) Authenticate(u, p string) *localaccounts.Account {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	a, ok := f.accts[u]
	if !ok || a.Disabled || f.pw[u] != p {
		return nil
	}
	return &a
}

func (f *fakeAccounts) Lookup(u string) *localaccounts.Account {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.accts[u]
	if !ok || a.Disabled {
		return nil
	}
	return &a
}

func (f *fakeAccounts) set(u string, a localaccounts.Account) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.accts[u] = a
}

func newLocalAuth(t *testing.T) (*Authenticator, *fakeAccounts, *http.ServeMux) {
	t.Helper()
	f := &fakeAccounts{
		pw:    map[string]string{"alice": "correct horse battery"},
		accts: map[string]localaccounts.Account{"alice": {Username: "alice", PasswordHash: "h1", Groups: []string{"viewers"}, Email: "alice@example.test"}},
	}
	a, err := New(context.Background(), Config{
		Mode: ModeLocal, Mapping: testMapping(), Accounts: f,
		AllowedOrigins: []string{"https://forge.example"}, SecureCookies: true,
		SessionMaxLifetime: time.Hour, SessionIdleTimeout: time.Hour, MaxSessions: 100,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	a.Routes(mux)
	mux.Handle("GET /auth/session", a.SessionInfoHandler())
	return a, f, mux
}

func localLogin(mux *http.ServeMux, body string, mod func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/auth/local/login", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "https://forge.example")
	r.Header.Set(LoginHeader, "1")
	r.RemoteAddr = "10.1.2.3:4567"
	if mod != nil {
		mod(r)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, r)
	return rec
}

func sessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == "__Host-forge-session" && c.Value != "" {
			return c
		}
	}
	return nil
}

const aliceBody = `{"username":"alice","password":"correct horse battery"}`

func TestLocalLoginSuccess(t *testing.T) {
	a, _, mux := newLocalAuth(t)
	rec := localLogin(mux, aliceBody, nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	c := sessionCookie(rec)
	if c == nil || !c.HttpOnly || !c.Secure {
		t.Fatalf("cookie %+v", c)
	}
	sess, ok := a.Store().Get(c.Value)
	if !ok || sess.Identity.Username != "forge:alice" || strings.Join(sess.Identity.Groups, ",") != "forge:viewers" ||
		sess.Identity.Subject != "local:alice" {
		t.Fatalf("session identity %+v", sess.Identity)
	}
	if sess.token != nil {
		t.Fatal("local session carries a token")
	}
	// Usernames are matched case-insensitively and trimmed.
	if rec := localLogin(mux, `{"username":"  Alice ","password":"correct horse battery"}`, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("normalized username: %d", rec.Code)
	}
}

func TestLocalLoginRefusalsLookTheSame(t *testing.T) {
	_, f, mux := newLocalAuth(t)
	f.set("bob", localaccounts.Account{Username: "bob", Disabled: true})
	f.pw["bob"] = "correct horse battery"
	var bodies []string
	for _, body := range []string{
		`{"username":"alice","password":"wrong password here"}`,
		`{"username":"nobody","password":"correct horse battery"}`,
		`{"username":"bob","password":"correct horse battery"}`,
	} {
		rec := localLogin(mux, body, nil)
		if rec.Code != http.StatusUnauthorized || sessionCookie(rec) != nil {
			t.Fatalf("%s: %d", body, rec.Code)
		}
		bodies = append(bodies, rec.Body.String())
	}
	if bodies[0] != bodies[1] || bodies[1] != bodies[2] {
		t.Fatalf("refusals differ: %q", bodies)
	}
}

func TestLocalLoginCSRFAndInput(t *testing.T) {
	_, f, mux := newLocalAuth(t)
	for name, tc := range map[string]struct {
		body string
		mod  func(*http.Request)
		want int
	}{
		"no origin":      {aliceBody, func(r *http.Request) { r.Header.Del("Origin") }, 403},
		"foreign origin": {aliceBody, func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }, 403},
		"no header":      {aliceBody, func(r *http.Request) { r.Header.Del(LoginHeader) }, 403},
		"form post":      {"username=alice&password=x", func(r *http.Request) { r.Header.Set("Content-Type", "application/x-www-form-urlencoded") }, 400},
		"text/plain":     {aliceBody, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }, 400},
		"unknown field":  {`{"username":"alice","password":"correct horse battery","admin":true}`, nil, 400},
		"empty password": {`{"username":"alice","password":""}`, nil, 400},
		"huge body":      {`{"username":"alice","password":"` + strings.Repeat("x", 5000) + `"}`, nil, 400},
		"invalid name":   {`{"username":"system:admin","password":"correct horse battery"}`, nil, 401},
		"long name":      {`{"username":"` + strings.Repeat("a", 65) + `","password":"correct horse battery"}`, nil, 401},
	} {
		t.Run(name, func(t *testing.T) {
			before := f.calls
			rec := localLogin(mux, tc.body, tc.mod)
			if rec.Code != tc.want || sessionCookie(rec) != nil {
				t.Fatalf("status %d, want %d", rec.Code, tc.want)
			}
			if f.calls != before {
				t.Fatal("password checked for a refused request")
			}
		})
	}
}

func TestLocalLoginLockout(t *testing.T) {
	_, f, mux := newLocalAuth(t)
	for i := 0; i < 5; i++ {
		localLogin(mux, `{"username":"alice","password":"wrong password here"}`, func(r *http.Request) {
			r.RemoteAddr = "10.0.0." + string(rune('1'+i)) + ":1"
		})
	}
	before := f.calls
	rec := localLogin(mux, aliceBody, nil)
	if rec.Code != http.StatusUnauthorized || sessionCookie(rec) != nil {
		t.Fatalf("locked account signed in: %d", rec.Code)
	}
	if f.calls != before {
		t.Fatal("password checked while locked")
	}
}

func TestLocalSessionEndsWhenAccountChanges(t *testing.T) {
	a, f, mux := newLocalAuth(t)
	c := sessionCookie(localLogin(mux, aliceBody, nil))
	sess, _ := a.Store().Get(c.Value)
	h := a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	call := func() int {
		r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/List", strings.NewReader("{}"))
		r.AddCookie(c)
		r.Header.Set(CSRFHeader, sess.CSRFToken)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	if got := call(); got != 200 {
		t.Fatalf("valid session: %d", got)
	}
	// A group change ends the session on the next request.
	f.set("alice", localaccounts.Account{Username: "alice", PasswordHash: "h1", Groups: []string{"operators"}})
	if got := call(); got != 401 {
		t.Fatalf("after group change: %d", got)
	}
	if _, ok := a.Store().Get(c.Value); ok {
		t.Fatal("session survived the change")
	}
	rec := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/auth/session", nil)
	r.AddCookie(c)
	mux.ServeHTTP(rec, r)
	if rec.Code != 401 {
		t.Fatalf("session info after change: %d", rec.Code)
	}
}

func TestAccountsChangedCancelsOpenRequests(t *testing.T) {
	a, f, mux := newLocalAuth(t)
	c := sessionCookie(localLogin(mux, aliceBody, nil))
	sess, _ := a.Store().Get(c.Value)
	started := make(chan struct{})
	ended := make(chan struct{})
	h := a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(ended)
	}))
	go func() {
		r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/Watch", strings.NewReader("{}"))
		r.AddCookie(c)
		r.Header.Set(CSRFHeader, sess.CSRFToken)
		h.ServeHTTP(httptest.NewRecorder(), r)
	}()
	<-started
	f.set("alice", localaccounts.Account{Username: "alice", Groups: []string{"viewers"}, Disabled: true})
	a.AccountsChanged()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("open request survived disabling the account")
	}
}

func TestLocalModeRoutes(t *testing.T) {
	_, _, mux := newLocalAuth(t)
	for _, p := range []string{"/auth/login", "/auth/callback"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", p, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s served in local mode: %d", p, rec.Code)
		}
	}
	if _, err := New(context.Background(), Config{Mode: ModeLocal, Mapping: testMapping(), SecureCookies: true,
		AllowedOrigins: []string{"https://f"}}, slog.New(slog.NewTextHandler(io.Discard, nil))); err == nil {
		t.Fatal("local mode without accounts accepted")
	}
	if _, err := New(context.Background(), Config{Mode: ModeLocal, Mapping: testMapping(), Accounts: &fakeAccounts{},
		AllowedOrigins: []string{"https://f"}}, slog.New(slog.NewTextHandler(io.Discard, nil))); err == nil {
		t.Fatal("local mode without secure cookies accepted")
	}
}

func TestLocalLoginWithRealStore(t *testing.T) {
	h, err := localaccounts.HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "accounts.yaml")
	if err := os.WriteFile(path, []byte("accounts:\n  - username: alice\n    passwordHash: \""+h+"\"\n    groups: [viewers]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := localaccounts.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	a, err := New(context.Background(), Config{
		Mode: ModeLocal, Mapping: testMapping(), Accounts: store,
		AllowedOrigins: []string{"https://forge.example"}, SecureCookies: true,
		SessionMaxLifetime: time.Hour, SessionIdleTimeout: time.Hour, MaxSessions: 10,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	a.Routes(mux)
	if rec := localLogin(mux, aliceBody, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("real store login: %d", rec.Code)
	}
	if rec := localLogin(mux, `{"username":"alice","password":"correct horse batterz"}`, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", rec.Code)
	}
}

func TestLocalSessionEndsWhenPasswordChanges(t *testing.T) {
	a, f, mux := newLocalAuth(t)
	c := sessionCookie(localLogin(mux, aliceBody, nil))
	sess, _ := a.Store().Get(c.Value)
	if sess.Identity.Credential == "" {
		t.Fatal("no credential fingerprint in the session")
	}
	f.set("alice", localaccounts.Account{Username: "alice", PasswordHash: "h2", Groups: []string{"viewers"}, Email: "alice@example.test"})
	a.AccountsChanged()
	if _, ok := a.Store().Get(c.Value); ok {
		t.Fatal("session survived a password change")
	}
}

func TestLocalSessionIgnoresGroupOrder(t *testing.T) {
	a, f, mux := newLocalAuth(t)
	f.set("alice", localaccounts.Account{Username: "alice", PasswordHash: "h", Groups: []string{"viewers", "admins"}, Email: "alice@example.test"})
	c := sessionCookie(localLogin(mux, aliceBody, nil))
	f.set("alice", localaccounts.Account{Username: "alice", PasswordHash: "h", Groups: []string{"admins", "viewers"}, Email: "alice@example.test"})
	a.AccountsChanged()
	if _, ok := a.Store().Get(c.Value); !ok {
		t.Fatal("the session ended because groups were reordered")
	}
	f.set("alice", localaccounts.Account{Username: "alice", PasswordHash: "h", Groups: []string{"admins"}, Email: "alice@example.test"})
	a.AccountsChanged()
	if _, ok := a.Store().Get(c.Value); ok {
		t.Fatal("the session survived the loss of a group")
	}
}
