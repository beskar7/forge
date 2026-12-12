// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// TestForgedIDTokens signs in with ID tokens that are wrong in one way each.
func TestForgedIDTokens(t *testing.T) {
	p := newIDP(t)
	a, err := New(t.Context(), Config{
		Mode: ModeOIDC, IssuerURL: p.URL, ClientID: "forge", RedirectURL: "https://forge.example/auth/callback",
		Mapping: testMapping(), AllowedOrigins: []string{"https://forge.example"}, SecureCookies: true,
		SessionMaxLifetime: time.Hour, SessionIdleTimeout: time.Hour, MaxSessions: 10,
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	a.Routes(mux)

	b64 := base64.RawURLEncoding.EncodeToString
	// signIn reports whether the browser got a session.
	signIn := func(claims map[string]any, tamper func(string) string) bool {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login", nil))
		u, _ := url.Parse(rec.Header().Get("Location"))
		p.claims = map[string]any{"sub": "s", "email": "a@example.com", "email_verified": true, "nonce": u.Query().Get("nonce")}
		maps.Copy(p.claims, claims)
		p.tamper = tamper
		r := httptest.NewRequest("GET", "/auth/callback?code=x&state="+u.Query().Get("state"), nil)
		r.AddCookie(rec.Result().Cookies()[0])
		rec2 := httptest.NewRecorder()
		mux.ServeHTTP(rec2, r)

		sum := sha256.Sum256([]byte(p.verifier))
		if u.Query().Get("code_challenge_method") != "S256" || u.Query().Get("code_challenge") != b64(sum[:]) {
			t.Error("the verifier does not match the PKCE challenge")
		}
		for _, c := range rec2.Result().Cookies() {
			if c.Name == a.sessionCookieName() && c.Value != "" {
				return true
			}
		}
		if rec2.Code != http.StatusUnauthorized {
			t.Errorf("refused with %d", rec2.Code)
		}
		return false
	}
	if !signIn(nil, nil) {
		t.Fatal("a proper token was refused, so the refusals below show nothing")
	}
	for name, claims := range map[string]map[string]any{
		"nonce of another login": {"nonce": "other"},
		"no nonce":               {"nonce": ""},
		"another audience":       {"aud": "other-app"},
		"another issuer":         {"iss": "https://evil.example"},
		"expired":                {"exp": time.Now().Add(-time.Hour).Unix()},
	} {
		if signIn(claims, nil) {
			t.Errorf("%s: accepted", name)
		}
	}
	for name, tamper := range map[string]func([]string) string{
		"changed claims": func(s []string) string {
			raw, _ := base64.RawURLEncoding.DecodeString(s[1])
			return s[0] + "." + b64([]byte(strings.Replace(string(raw), "a@example.com", "b@example.com", 1))) + "." + s[2]
		},
		"no signature":   func(s []string) string { return s[0] + "." + s[1] + "." },
		"algorithm none": func(s []string) string { return b64([]byte(`{"alg":"none"}`)) + "." + s[1] + "." },
		"algorithm HMAC": func(s []string) string { return b64([]byte(`{"alg":"HS256","kid":"k"}`)) + "." + s[1] + "." + s[2] },
	} {
		if signIn(nil, func(tok string) string { return tamper(strings.Split(tok, ".")) }) {
			t.Errorf("%s: accepted", name)
		}
	}
}
