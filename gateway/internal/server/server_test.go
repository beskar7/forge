// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/beskar7/forge/gateway/internal/auth"
)

func TestHostAllowlist(t *testing.T) {
	h := hostAllowlist([]string{"forge.example.com", "localhost:4200"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	cases := map[string]int{"forge.example.com": 200, "LOCALHOST:4200": 200, "attacker.example": 421, "127.0.0.1:8081": 421}
	for host, want := range cases {
		r := httptest.NewRequest("GET", "/auth/session", nil)
		r.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != want {
			t.Errorf("host %s: %d want %d", host, rec.Code, want)
		}
	}
	r := httptest.NewRequest("GET", "/healthz", nil)
	r.Host = "10.0.0.5:8080"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != 200 {
		t.Errorf("health probe by pod IP refused: %d", rec.Code)
	}
}

func TestStripIdentityHeaders(t *testing.T) {
	var seen http.Header
	h := stripIdentityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen = r.Header.Clone() }))
	r := httptest.NewRequest("POST", "/x", nil)
	for _, k := range []string{"Impersonate-User", "Impersonate-Group", "Impersonate-Extra-Scopes", "Impersonate-Uid", "X-Remote-User", "X-Forwarded-Groups", "Authorization"} {
		r.Header.Set(k, "system:admin")
	}
	r.Header.Set("X-Forge-CSRF", "keep")
	h.ServeHTTP(httptest.NewRecorder(), r)
	if len(seen) != 1 || seen.Get("X-Forge-CSRF") != "keep" {
		t.Fatalf("headers after strip: %v", seen)
	}
}

func TestLimitBody(t *testing.T) {
	h := limitBody(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	r := httptest.NewRequest("POST", "/x", nil)
	r.ContentLength = MaxRequestBytes + 1
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("code %d", rec.Code)
	}
}

// TestRPCRoutes checks that every service is reachable and guarded by the
// session middleware (401 without a session, never 404).
func TestRPCRoutes(t *testing.T) {
	a, err := auth.New(context.Background(), auth.Config{
		Mode: auth.ModeDev, DevUsername: "dev@example.com", SecureCookies: true,
		Mapping:        auth.Mapping{UsernameClaim: "email", UsernamePrefix: "forge:", GroupsClaim: "groups", GroupsPrefix: "forge:"},
		AllowedOrigins: []string{"https://forge.example"},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(Options{Auth: a, AllowedHosts: []string{"forge.example"}})
	for path, want := range map[string]int{
		"/forge.v1alpha1.ResourceService/List":  http.StatusUnauthorized,
		"/forge.v1alpha1.ResourceService/Watch": http.StatusUnauthorized,
		"/forge.v1alpha1.SystemService/GetInfo": http.StatusUnauthorized,
		"/forge.v1alpha1.NoSuchService/Method":  http.StatusNotFound,
		"/forge.v1alpha1.":                      http.StatusNotFound,
	} {
		req := httptest.NewRequest("POST", "https://forge.example"+path, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s: got %d, want %d", path, rec.Code, want)
		}
	}
}
