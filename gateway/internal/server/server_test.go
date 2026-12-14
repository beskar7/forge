// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/users"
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

// TestChangesAreAudited checks the wiring: a call that a service refuses
// leaves a record, with the session that made it.
func TestChangesAreAudited(t *testing.T) {
	var buf bytes.Buffer
	al := audit.New(&buf, slog.New(slog.DiscardHandler))
	a, err := auth.New(context.Background(), auth.Config{
		Mode: auth.ModeDev, DevUsername: "dev@example.com", SecureCookies: true, OnEvent: al.Session,
		Mapping:            auth.Mapping{UsernameClaim: "email", UsernamePrefix: "forge:", GroupsClaim: "groups", GroupsPrefix: "forge:"},
		AllowedOrigins:     []string{"https://forge.example"},
		SessionIdleTimeout: time.Hour, MaxSessions: 10,
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	reg := clusters.NewRegistry()
	h := Handler(Options{
		Auth: a, AllowedHosts: []string{"forge.example"}, Audit: al, Registry: reg,
		Resources:    resources.NewService(reg, resources.DefaultPolicies(), al, 1),
		Credentials:  credentials.NewService(reg, al),
		Provisioning: provisioning.NewService(reg, al),
		Users:        users.NewService(reg, al, users.Config{}),
	})
	sess, err := a.Store().Create(auth.Identity{Username: "forge:dev"}, nil, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for path, action := range map[string]string{
		"ResourceService/Create":                  "create",
		"ResourceService/Update":                  "update",
		"ResourceService/Delete":                  "delete",
		"HostOperationsService/DeleteClaimedHost": "delete-claimed-host",
		"HostOperationsService/ForceReleaseHost":  "force-release-host",
		"CredentialsService/CreateBMCCredentials": "create-bmc-credentials",
		"CredentialsService/RotateBMCCredentials": "rotate-bmc-credentials",
		"ProvisioningService/ProvisionNode":       "provision-node",
	} {
		buf.Reset()
		req := httptest.NewRequest("POST", "https://forge.example/forge.v1alpha1."+path, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(auth.CSRFHeader, sess.CSRFToken)
		req.AddCookie(&http.Cookie{Name: "__Host-forge-session", Value: sess.ID})
		h.ServeHTTP(httptest.NewRecorder(), req)
		out := buf.String()
		for _, want := range []string{`"action":"` + action + `"`, `"outcome":"refused"`, `"user":"forge:dev"`, `"session":"` + sess.Ref() + `"`} {
			if strings.Count(out, "\n") != 1 || !strings.Contains(out, want) {
				t.Errorf("%s: no %s in %s", path, want, out)
			}
		}
		// Refusals of these can quote credentials or cloud-config, so the
		// record leaves their message out.
		want := `"detail":""`
		if action == "provision-node" {
			want = `"detail":"host , cluster "`
		}
		quiet := strings.HasPrefix(path, "CredentialsService/") || strings.HasPrefix(path, "ProvisioningService/")
		if quiet != strings.Contains(out, want) {
			t.Errorf("%s: detail in %s", path, out)
		}
		if strings.Contains(out, sess.ID) {
			t.Errorf("%s: session ID in the record", path)
		}
	}
}
