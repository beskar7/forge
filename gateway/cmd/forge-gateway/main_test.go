// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

	c := srv.Client()
	c.CheckRedirect = idpRedirectPolicy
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
