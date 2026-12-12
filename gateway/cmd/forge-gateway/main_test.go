// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"encoding/pem"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"testing"
)

func TestIDPHTTPClient(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	dir := t.TempDir()
	caFile := filepath.Join(dir, "ca.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}

	plain, err := idpHTTPClient("")
	if err != nil {
		t.Fatal(err)
	}
	if resp, err := plain.Get(srv.URL); err == nil {
		_ = resp.Body.Close()
		t.Fatal("system roots trusted the test server's private CA")
	}
	if plain.Timeout == 0 {
		t.Fatal("IdP client has no timeout")
	}

	trusted, err := idpHTTPClient(caFile)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := trusted.Get(srv.URL)
	if err != nil {
		t.Fatalf("request with the CA file: %v", err)
	}
	_ = resp.Body.Close()

	junk := filepath.Join(dir, "junk.pem")
	if err := os.WriteFile(junk, []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := idpHTTPClient(junk); err == nil {
		t.Fatal("a CA file without certificates was accepted")
	}
	if _, err := idpHTTPClient(filepath.Join(dir, "missing.pem")); err == nil {
		t.Fatal("a missing CA file was accepted")
	}
}

func TestIDPRedirectPolicy(t *testing.T) {
	var hits []string
	other := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.Method+" other"+r.URL.Path)
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()
	var srv *httptest.Server
	srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.Method+" self"+r.URL.Path)
		switch r.URL.Path {
		case "/token":
			http.Redirect(w, r, other.URL+"/steal", http.StatusTemporaryRedirect)
		case "/away":
			http.Redirect(w, r, other.URL+"/away", http.StatusFound)
		case "/moved":
			http.Redirect(w, r, srv.URL+"/here", http.StatusFound)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	made, err := idpHTTPClient("")
	if err != nil {
		t.Fatal(err)
	}
	c := srv.Client()
	c.CheckRedirect = made.CheckRedirect // as the gateway uses it
	c.Transport.(*http.Transport).TLSClientConfig.RootCAs.AddCert(other.Certificate())

	resp, err := c.Post(srv.URL+"/token", "application/x-www-form-urlencoded", strings.NewReader("client_secret=s"))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("token POST followed a redirect: %d", resp.StatusCode)
	}
	resp, err = c.Get(srv.URL + "/away")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("cross-host GET redirect followed: %d", resp.StatusCode)
	}
	resp, err = c.Get(srv.URL + "/moved")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("same-host GET redirect not followed: %d", resp.StatusCode)
	}
	for _, h := range hits {
		if strings.Contains(h, "other") {
			t.Fatalf("request reached the other host: %v", hits)
		}
	}
}

// TestUnsafeStartIsRefused: a mode meant for development must not start
// where others can reach it.
func TestUnsafeStartIsRefused(t *testing.T) {
	for name, tc := range map[string]struct {
		o    options
		want string
	}{
		"dev mode on all interfaces":  {options{authMode: "dev", listen: ":8080"}, "loopback"},
		"dev mode on any IPv4":        {options{authMode: "dev", listen: "0.0.0.0:8080"}, "loopback"},
		"dev mode on any IPv6":        {options{authMode: "dev", listen: "[::]:8080"}, "loopback"},
		"dev mode on a private IP":    {options{authMode: "dev", listen: "192.0.2.1:8080"}, "loopback"},
		"dev mode on a name":          {options{authMode: "dev", listen: "localhost.example:8080"}, "loopback"},
		"insecure cookies with OIDC":  {options{authMode: "oidc", listen: "127.0.0.1:0", insecureCookie: true}, "dev-insecure-cookies"},
		"insecure cookies, local":     {options{authMode: "local", listen: "127.0.0.1:0", insecureCookie: true}, "dev-insecure-cookies"},
		"no origins":                  {options{authMode: "oidc", listen: "127.0.0.1:0"}, "allowed-origins"},
		"local mode without accounts": {options{authMode: "local", listen: "127.0.0.1:0", allowedOrigins: "https://forge.example"}, "local accounts"},
	} {
		if err := run(tc.o, slog.New(slog.DiscardHandler)); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, l := range []string{"127.0.0.1:8080", "[::1]:8080", "localhost:8080"} {
		if !isLoopback(l) {
			t.Errorf("%s is not taken for loopback", l)
		}
	}
}

func TestLimitMemory(t *testing.T) {
	before := debug.SetMemoryLimit(-1)
	defer debug.SetMemoryLimit(before)
	if err := limitMemory("1000000", "900000"); err != nil || debug.SetMemoryLimit(-1) != before {
		t.Error("GOMEMLIMIT was not left alone", err)
	}
	if err := limitMemory("1000000000", ""); err != nil || debug.SetMemoryLimit(-1) != 800000000 {
		t.Error(debug.SetMemoryLimit(-1), err)
	}
	for _, bad := range []string{"256Mi", "-1", "0"} {
		if limitMemory(bad, "") == nil {
			t.Error(bad, "accepted")
		}
	}
}

func TestRunFollowsTheMemoryLimit(t *testing.T) {
	t.Setenv("FORGE_MEMORY_LIMIT", "a lot")
	if err := run(options{authMode: "oidc", listen: "127.0.0.1:0"}, slog.New(slog.DiscardHandler)); err == nil || !strings.Contains(err.Error(), "FORGE_MEMORY_LIMIT") {
		t.Error(err)
	}
}
