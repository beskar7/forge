// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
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
