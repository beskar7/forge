// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"

	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/system"
)

const origin = "https://forge.example"

// testGateway is the whole handler with one signed-in user and no cluster.
func testGateway(t *testing.T) (http.Handler, *auth.Session) {
	t.Helper()
	log := slog.New(slog.DiscardHandler)
	al := audit.New(io.Discard, log)
	a, err := auth.New(context.Background(), auth.Config{
		Mode: auth.ModeDev, DevUsername: "dev@example.com", SecureCookies: true,
		Mapping:            auth.Mapping{UsernameClaim: "email", UsernamePrefix: "forge:", GroupsClaim: "groups", GroupsPrefix: "forge:"},
		AllowedOrigins:     []string{origin},
		SessionIdleTimeout: time.Hour, MaxSessions: 10,
	}, log)
	if err != nil {
		t.Fatal(err)
	}
	reg := clusters.NewRegistry()
	h := Handler(Options{
		Auth: a, AllowedHosts: []string{"forge.example"}, Audit: al, Registry: reg,
		Resources:    resources.NewService(reg, resources.DefaultPolicies(), al, 1),
		System:       system.New(reg, "dev", "beskar7-system"),
		Credentials:  credentials.NewService(reg, al),
		Provisioning: provisioning.NewService(reg, al),
	})
	sess, err := a.Store().Create(auth.Identity{Username: "forge:dev"}, nil, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	return h, sess
}

func rpc(path string, sess *auth.Session, body io.Reader) *http.Request {
	r := httptest.NewRequest(http.MethodPost, origin+path, body)
	r.Header.Set("Content-Type", "application/json")
	if sess != nil {
		r.Header.Set("Origin", origin)
		r.Header.Set(auth.CSRFHeader, sess.CSRFToken)
		r.AddCookie(&http.Cookie{Name: "__Host-forge-session", Value: sess.ID})
	}
	return r
}

// TestEveryRPCIsGuarded takes the RPCs from the API definition, so that a new
// one cannot be forgotten.
func TestEveryRPCIsGuarded(t *testing.T) {
	h, sess := testGateway(t)
	n := 0
	protoregistry.GlobalFiles.RangeFilesByPackage("forge.v1alpha1", func(f protoreflect.FileDescriptor) bool {
		for i := range f.Services().Len() {
			svc := f.Services().Get(i)
			for j := range svc.Methods().Len() {
				n++
				path := fmt.Sprintf("/%s/%s", svc.FullName(), svc.Methods().Get(j).Name())
				for name, tc := range map[string]struct {
					change func(*http.Request)
					want   int
					why    string
				}{
					"no session":            {func(r *http.Request) { r.Header.Del("Cookie") }, http.StatusUnauthorized, ""},
					"unknown session":       {func(r *http.Request) { r.Header.Set("Cookie", "__Host-forge-session=x") }, http.StatusUnauthorized, ""},
					"cookie without name":   {func(r *http.Request) { r.Header.Set("Cookie", "forge-session="+sess.ID) }, http.StatusUnauthorized, ""},
					"no CSRF token":         {func(r *http.Request) { r.Header.Del(auth.CSRFHeader) }, http.StatusForbidden, "CSRF"},
					"wrong CSRF token":      {func(r *http.Request) { r.Header.Set(auth.CSRFHeader, sess.CSRFToken+"x") }, http.StatusForbidden, "CSRF"},
					"foreign origin":        {func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }, http.StatusForbidden, "origin"},
					"null origin":           {func(r *http.Request) { r.Header.Set("Origin", "null") }, http.StatusForbidden, "origin"},
					"origin as a prefix":    {func(r *http.Request) { r.Header.Set("Origin", origin+".evil.example") }, http.StatusForbidden, "origin"},
					"origin, plain http":    {func(r *http.Request) { r.Header.Set("Origin", "http://forge.example") }, http.StatusForbidden, "origin"},
					"another host (rebind)": {func(r *http.Request) { r.Host = "evil.example" }, http.StatusMisdirectedRequest, "host"},
				} {
					r := rpc(path, sess, strings.NewReader("{}"))
					tc.change(r)
					w := httptest.NewRecorder()
					h.ServeHTTP(w, r)
					if w.Code != tc.want || !strings.Contains(w.Body.String(), tc.why) {
						t.Errorf("%s, %s: %d %s, want %d", path, name, w.Code, strings.TrimSpace(w.Body.String()), tc.want)
					}
				}
				// Without the flaw the call gets past all of these.
				r := rpc(path, sess, strings.NewReader("{}"))
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if b := w.Body.String(); w.Code == http.StatusUnauthorized || w.Code == http.StatusMisdirectedRequest ||
					w.Code == http.StatusNotFound || strings.Contains(b, "CSRF") || strings.Contains(b, "origin not") {
					t.Errorf("%s: a proper call got %d %s", path, w.Code, b)
				}
			}
		}
		return true
	})
	if n < 15 {
		t.Fatalf("only %d RPCs found", n)
	}
}

func TestSecurityHeadersOnEveryAnswer(t *testing.T) {
	h, sess := testGateway(t)
	foreign := rpc("/forge.v1alpha1.ResourceService/List", sess, strings.NewReader("{}"))
	foreign.Host = "evil.example"
	for want, r := range map[int]*http.Request{
		http.StatusUnauthorized:       rpc("/forge.v1alpha1.ResourceService/List", nil, strings.NewReader("{}")),
		http.StatusNotFound:           rpc("/nothing/here", sess, nil),
		http.StatusMisdirectedRequest: foreign,
		http.StatusOK:                 httptest.NewRequest(http.MethodGet, origin+"/healthz", nil),
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("%s: %d, want %d", r.URL.Path, w.Code, want)
		}
		for k, v := range map[string]string{"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
			"Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"} {
			if got := w.Header().Get(k); got != v {
				t.Errorf("%d: %s is %q", want, k, got)
			}
		}
	}
}

// TestCompressedBomb: a small request may not unpack into a large one.
func TestCompressedBomb(t *testing.T) {
	h, sess := testGateway(t)
	var buf bytes.Buffer
	z := gzip.NewWriter(&buf)
	_, _ = z.Write([]byte(`{"namespace":"`))
	_, _ = z.Write(bytes.Repeat([]byte("a"), 256<<20))
	_, _ = z.Write([]byte(`"}`))
	_ = z.Close()
	if buf.Len() > MaxRequestBytes {
		t.Fatalf("the bomb has %d bytes and would be refused for its size", buf.Len())
	}
	r := rpc("/forge.v1alpha1.ResourceService/List", sess, &buf)
	r.Header.Set("Content-Encoding", "gzip")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusTooManyRequests || !strings.Contains(w.Body.String(), "resource_exhausted") {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

// TestSlowBody: a client that stops sending loses its connection; one that
// has sent everything keeps a response that takes longer.
func TestSlowBody(t *testing.T) {
	old := bodyTimeout
	bodyTimeout = 300 * time.Millisecond
	defer func() { bodyTimeout = old }()

	done := make(chan error, 1)
	srv := httptest.NewServer(limitBody(limitBodyTime(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.ReadAll(r.Body); err != nil {
			done <- err
			return
		}
		select {
		case <-r.Context().Done():
			done <- r.Context().Err()
		case <-time.After(4 * bodyTimeout):
			done <- nil
		}
	}))))
	defer srv.Close()

	send := func(body string) net.Conn {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fmt.Fprintf(c, "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n%s", body)
		return c
	}
	wait := func() error {
		select {
		case err := <-done:
			return err
		case <-time.After(10 * time.Second):
			t.Fatal("the handler is still waiting")
			return nil
		}
	}
	slow := send("12345")
	defer func() { _ = slow.Close() }()
	if err := wait(); err == nil {
		t.Error("half a body was accepted")
	}
	whole := send("1234567890")
	defer func() { _ = whole.Close() }()
	if err := wait(); err != nil {
		t.Errorf("a long response was cut off: %v", err)
	}
}
