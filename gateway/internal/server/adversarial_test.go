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
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"

	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/system"
	"github.com/beskar7/forge/gateway/internal/users"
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
		Users:        users.NewService(reg, al, users.Config{}),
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

// TestSlowBody: a client that stops sending loses its connection, whatever the
// gateway thinks of its request; one that has sent everything keeps a response that takes longer.
func TestSlowBody(t *testing.T) {
	old := bodyTimeout
	bodyTimeout = 300 * time.Millisecond
	defer func() { bodyTimeout = old }()

	gw, sess := testGateway(t)
	front := httptest.NewServer(gw)
	defer front.Close()
	signedIn := fmt.Sprintf("Origin: %s\r\n%s: %s\r\nCookie: __Host-forge-session=%s\r\n", origin, auth.CSRFHeader, sess.CSRFToken, sess.ID)
	for name, head := range map[string]string{
		"signed in":    "Host: forge.example\r\n" + signedIn,
		"no session":   "Host: forge.example\r\n",
		"another host": "Host: evil.example\r\n",
		"foreign":      "Host: forge.example\r\n" + strings.Replace(signedIn, origin, "https://evil.example", 1),
	} {
		for framing, body := range map[string]string{
			"length":  "Content-Length: 1000\r\n\r\n{",
			"chunked": "Transfer-Encoding: chunked\r\n\r\n5\r\n{",
		} {
			c, err := net.Dial("tcp", front.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			_, _ = fmt.Fprintf(c, "POST /forge.v1alpha1.ResourceService/List HTTP/1.1\r\nContent-Type: application/json\r\n%s%s", head, body)
			_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
			if _, err := io.ReadAll(c); err != nil { // until the server closes
				t.Errorf("%s, %s: the connection is still open: %v", name, framing, err)
			}
			_ = c.Close()
		}
	}

	done := make(chan error, 1)
	srv := httptest.NewServer(limitBody(limitBodyTime(&bodyTimeout, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

// TestConcurrentCalls: one user's calls wait for each other beyond a limit,
// watches and other users do not.
func TestConcurrentCalls(t *testing.T) {
	release := make(chan struct{})
	var running atomic.Int32
	l := newConcurrencyLimit()
	h := l.wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		running.Add(1)
		<-release
		running.Add(-1)
	}))
	var all sync.WaitGroup
	call := func(ctx context.Context, user, method string) {
		all.Add(1)
		go func() {
			defer all.Done()
			r := httptest.NewRequest(http.MethodPost, "/forge.v1alpha1.ResourceService/"+method, nil)
			h.ServeHTTP(httptest.NewRecorder(), r.WithContext(auth.WithIdentity(ctx, &auth.Identity{Username: user})))
		}()
	}
	reach := func(want int32, what string) {
		t.Helper()
		for range 200 {
			if running.Load() == want {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		time.Sleep(30 * time.Millisecond) // for one too many
		if n := running.Load(); n != want {
			t.Fatalf("%s: %d calls run, want %d", what, n, want)
		}
	}
	gone, leave := context.WithCancel(context.Background())
	for range maxConcurrentCalls {
		call(context.Background(), "forge:alice", "List")
	}
	reach(maxConcurrentCalls, "up to the limit")
	for range 5 {
		call(gone, "forge:alice", "List")
	}
	reach(maxConcurrentCalls, "over the limit")
	call(context.Background(), "forge:alice", "Watch")
	call(context.Background(), "forge:bob", "List")
	reach(maxConcurrentCalls+2, "a watch and another user")
	leave() // the waiting ones give up and free nothing they never had
	reach(maxConcurrentCalls+2, "after the waiting calls left")
	for i := range maxTotalCalls {
		call(context.Background(), fmt.Sprintf("forge:user-%d", i), "List")
	}
	reach(maxTotalCalls+1, "all places taken, and the watch")
	call(context.Background(), "forge:carol", "Watch")
	reach(maxTotalCalls+2, "another watch")
	for i := range maxTotalWatches - 1 { // two are open
		call(context.Background(), fmt.Sprintf("forge:watcher-%d", i), "Watch")
	}
	reach(maxTotalCalls+maxTotalWatches, "all streams taken")
	close(release)
	all.Wait()
	if len(l.users) != 0 || len(l.total) != 0 || l.watches != 0 {
		t.Errorf("%d users, %d places and %d streams kept", len(l.users), len(l.total), l.watches)
	}
}

// TestLogReadLimit: log reads have their own places, one too many is refused
// at once, and they take none from other calls.
func TestLogReadLimit(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{}, 100)
	l := newConcurrencyLimit()
	h := l.wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		entered <- struct{}{}
		<-release
	}))
	var all sync.WaitGroup
	call := func(user, path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, path, nil)
		h.ServeHTTP(w, r.WithContext(auth.WithIdentity(t.Context(), &auth.Identity{Username: user})))
		return w
	}
	open := func(user, path string) {
		all.Add(1)
		go func() { defer all.Done(); call(user, path) }()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s of %s does not run", path, user)
		}
	}
	const logPath = "/forge.v1alpha1.SystemService/GetControllerLog"
	open("forge:alice", logPath)
	if w := call("forge:alice", logPath); w.Code != http.StatusTooManyRequests {
		t.Errorf("a second read of one user: %d", w.Code)
	}
	for i := range maxTotalLogReads - 1 {
		open(fmt.Sprintf("forge:user-%d", i), logPath)
	}
	if w := call("forge:bob", logPath); w.Code != http.StatusTooManyRequests {
		t.Errorf("one read too many: %d", w.Code)
	}
	for i := range maxTotalCalls {
		open(fmt.Sprintf("forge:user-%d", i), "/forge.v1alpha1.ResourceService/List")
	}
	open("forge:alice", "/forge.v1alpha1.ResourceService/Watch")
	close(release)
	all.Wait()
	if len(l.users) != 0 || len(l.total) != 0 || l.watches != 0 || l.logReads != 0 {
		t.Errorf("%d users, %d places, %d streams and %d log reads kept", len(l.users), len(l.total), l.watches, l.logReads)
	}
}

// TestUnreadAnswer: a client that does not take its answer loses its place,
// and a connection that did is not cut off later, when it may carry a watch.
func TestUnreadAnswer(t *testing.T) {
	defer func(a, e time.Duration) { answerTimeout, eventTimeout = a, e }(answerTimeout, eventTimeout)
	answerTimeout, eventTimeout = 300*time.Millisecond, 300*time.Millisecond
	ended := make(chan error, 1)
	l := newConcurrencyLimit()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/Huge"):
				_, err := w.Write(make([]byte, 64<<20))
				ended <- err
			case strings.HasSuffix(r.URL.Path, "/Watch"):
				// An event, then silence past its deadline, then another.
				_, _ = io.WriteString(w, "still ")
				w.(http.Flusher).Flush()
				time.Sleep(2 * eventTimeout)
				_, _ = io.WriteString(w, "here")
			}
		}))
		h.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{Username: "forge:alice"})))
	}))
	defer srv.Close()

	for _, path := range []string{"/Huge", "/Huge/Watch"} {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		_, _ = fmt.Fprintf(c, "GET %s HTTP/1.1\r\nHost: x\r\n\r\n", path)
		select {
		case err := <-ended:
			if err == nil {
				t.Errorf("%s: all was written to a client that reads nothing", path)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s still holds its place", path)
		}
	}

	for _, path := range []string{"/List", "/Watch"} { // on one connection
		resp, err := srv.Client().Get(srv.URL + path)
		if err != nil {
			t.Fatal(path, err)
		}
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || (path == "/Watch" && string(body) != "still here") {
			t.Errorf("%s: %q, %v", path, body, err)
		}
	}
}

func TestSessionInfoChecksTheOrigin(t *testing.T) {
	h, sess := testGateway(t)
	for o, want := range map[string]int{origin: http.StatusOK, "https://evil.example": http.StatusForbidden, "null": http.StatusForbidden} {
		r := rpc("/auth/session", sess, nil)
		r.Method = http.MethodGet
		r.Header.Set("Origin", o)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want || (want != http.StatusOK && strings.Contains(w.Body.String(), sess.CSRFToken)) {
			t.Errorf("%s: %d %s", o, w.Code, w.Body.String())
		}
	}
}

// TestCallLimitIsInPlace fills a user's places with requests that never end
// and sees the next one wait, for every service.
func TestCallLimitIsInPlace(t *testing.T) {
	h, sess := testGateway(t)
	srv := httptest.NewServer(h)
	defer srv.Close()
	for _, path := range []string{"ResourceService/List", "SystemService/GetInfo", "CredentialsService/CreateBMCCredentials", "ProvisioningService/ProvisionNode"} {
		send := func(length int) net.Conn {
			c, err := net.Dial("tcp", srv.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			_, _ = fmt.Fprintf(c, "POST /forge.v1alpha1.%s HTTP/1.1\r\nHost: forge.example\r\nContent-Type: application/json\r\nOrigin: %s\r\n%s: %s\r\nCookie: __Host-forge-session=%s\r\nContent-Length: %d\r\n\r\n{}",
				path, origin, auth.CSRFHeader, sess.CSRFToken, sess.ID, length)
			return c
		}
		var held []net.Conn
		for range maxConcurrentCalls {
			held = append(held, send(100))
		}
		time.Sleep(100 * time.Millisecond)
		next := send(2)
		_ = next.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		if n, _ := next.Read(make([]byte, 1)); n != 0 {
			t.Errorf("%s: a call over the limit was answered", path)
		}
		for _, c := range held {
			_ = c.Close()
		}
		_ = next.SetReadDeadline(time.Now().Add(10 * time.Second))
		if n, err := next.Read(make([]byte, 1)); n != 1 {
			t.Errorf("%s: the waiting call was never answered: %v", path, err)
		}
		_ = next.Close()
	}
}

// TestMessageLimits: a message of many empty parts takes far more memory
// decoded than sent, so only calls that carry an object may be large.
func TestMessageLimits(t *testing.T) {
	h, sess := testGateway(t)
	send := func(path string, body []byte) (int, uint64) {
		r := rpc(path, sess, bytes.NewReader(body))
		r.Header.Set("Content-Type", "application/proto")
		w := httptest.NewRecorder()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		h.ServeHTTP(w, r)
		runtime.ReadMemStats(&after)
		return w.Code, (after.TotalAlloc - before.TotalAlloc) >> 20
	}
	parts := bytes.Repeat([]byte{0x12, 0x00}, 1<<19)
	if code, used := send("/forge.v1alpha1.ResourceService/CheckAccess", parts); code != http.StatusTooManyRequests || used > 8 {
		t.Errorf("many empty checks: %d, %d MiB", code, used)
	}
	if code, used := send("/forge.v1alpha1.ResourceService/CheckAccess", parts[:64<<10]); code == http.StatusTooManyRequests || used > 16 {
		t.Errorf("the most that is let through: %d, %d MiB", code, used)
	}
	long := fmt.Appendf(nil, `{"labelSelector":%q}`, strings.Repeat("a", 8<<10))
	r := rpc("/forge.v1alpha1.ResourceService/Watch", sess, bytes.NewReader(append([]byte{0, 0, 0, byte(len(long) >> 8), byte(len(long))}, long...)))
	r.Header.Set("Content-Type", "application/connect+json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if !strings.Contains(w.Body.String(), "larger than configured max 8192") {
		t.Errorf("a watch request above 8 KiB: %s", w.Body.String())
	}
	large := 0
	protoregistry.GlobalFiles.RangeFilesByPackage("forge.v1alpha1", func(f protoreflect.FileDescriptor) bool {
		for i := range f.Services().Len() {
			svc := f.Services().Get(i)
			for j := range svc.Methods().Len() {
				if m := svc.Methods().Get(j); !m.IsStreamingServer() {
					path := fmt.Sprintf("/%s/%s", svc.FullName(), m.Name())
					// An unknown field is ignored, so only the size matters.
					body := append([]byte{0xfa, 0x7f, 0x81, 0x80, 0x04}, make([]byte, 64<<10+1)...)
					if code, _ := send(path, body); code != http.StatusTooManyRequests {
						large++
						if n := string(m.Name()); n != "Create" && n != "Update" && n != "ProvisionNode" {
							t.Errorf("%s takes a large message: %d", path, code)
						}
					}
				}
			}
		}
		return true
	})
	if large != 3 {
		t.Errorf("%d calls take a large message", large)
	}
}

// openCall sends a request with the body {}, short of the given length.
func openCall(t *testing.T, addr, path string, sess *auth.Session, length int) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	kind := "json"
	if path == "Watch" {
		kind = "connect+json"
	}
	_, _ = fmt.Fprintf(c, "POST /forge.v1alpha1.ResourceService/%s HTTP/1.1\r\nHost: forge.example\r\nContent-Type: application/%s\r\nOrigin: %s\r\n%s: %s\r\nCookie: __Host-forge-session=%s\r\nContent-Length: %d\r\n\r\n{}",
		path, kind, origin, auth.CSRFHeader, sess.CSRFToken, sess.ID, length)
	return c
}

// TestOpenCallLimit: beyond a number of open requests a user is refused at
// once, without waiting for the body.
func TestOpenCallLimit(t *testing.T) {
	for path, limit := range map[string]int{"List": maxOpenCalls, "Watch": maxOpenWatches} {
		h, sess := testGateway(t)
		srv := httptest.NewServer(h)
		var held []net.Conn
		for range limit {
			held = append(held, openCall(t, srv.Listener.Addr().String(), path, sess, 100))
		}
		time.Sleep(300 * time.Millisecond)
		c := openCall(t, srv.Listener.Addr().String(), path, sess, 100)
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		answer, err := io.ReadAll(c) // to the end: the connection is closed
		if err != nil || !strings.HasPrefix(string(answer), "HTTP/1.1 429") || !strings.Contains(string(answer), "resource_exhausted") {
			t.Errorf("%s over the limit: %q, %v", path, answer, err)
		}
		_ = held[0].SetReadDeadline(time.Now().Add(100 * time.Millisecond))
		if n, _ := held[0].Read(make([]byte, 1)); n != 0 {
			t.Errorf("%s: a call within the limit was answered", path)
		}
		for _, c := range held {
			_ = c.Close()
		}
		srv.CloseClientConnections()
		srv.Close()
	}
}

// TestWaitingDoesNotCountAgainstTheBody: a call that waited longer than a
// body may take is still read.
func TestWaitingDoesNotCountAgainstTheBody(t *testing.T) {
	defer func(d time.Duration) { bodyTimeout = d }(bodyTimeout)
	bodyTimeout = time.Second
	h, sess := testGateway(t)
	srv := httptest.NewServer(h)
	defer srv.Close()
	addr := srv.Listener.Addr().String()
	// Two rounds of calls that each hold their place until their time is up.
	for range 2 * maxConcurrentCalls {
		openCall(t, addr, "List", sess, 100)
	}
	time.Sleep(200 * time.Millisecond)
	c := openCall(t, addr, "List", sess, 4)
	time.Sleep(1500 * time.Millisecond) // past the first deadline, still waiting
	_, _ = io.WriteString(c, "  ")
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	buf := make([]byte, 4096)
	n, err := c.Read(buf)
	if err != nil || !strings.HasPrefix(string(buf[:n]), "HTTP/1.1 ") || strings.Contains(string(buf[:n]), "timeout") || strings.Contains(string(buf[:n]), "deadline") {
		t.Errorf("%q, %v", buf[:n], err)
	}
}

func TestBodyLimitFitsTheLargestMessage(t *testing.T) {
	if want := maxMessage(forgev1alpha1connect.ResourceServiceCreateProcedure); MaxRequestBytes != want {
		t.Errorf("bodies up to %d, messages up to %d", MaxRequestBytes, want)
	}
}

// TestUnfinishedRequests: a request that was answered, or whose sender is
// not known yet, must not hold its connection until its body arrives.
func TestUnfinishedRequests(t *testing.T) {
	defer func(d time.Duration) { firstBodyTimeout = d }(firstBodyTimeout)
	firstBodyTimeout = time.Second
	h, sess := testGateway(t)
	srv := httptest.NewServer(h)
	defer srv.Close()
	signedIn := fmt.Sprintf("Origin: %s\r\n%s: %s\r\nCookie: __Host-forge-session=%s\r\n", origin, auth.CSRFHeader, sess.CSRFToken, sess.ID)
	const rpcs = "/forge.v1alpha1.ResourceService/"
	for name, tc := range map[string]struct{ path, host, kind, head string }{
		"no session":         {rpcs + "List", "forge.example", "application/json", ""},
		"another host":       {rpcs + "List", "evil.example", "application/json", ""},
		"wrong content type": {rpcs + "Watch", "forge.example", "application/json", signedIn},
		"unknown method":     {rpcs + "Nothing", "forge.example", "application/json", signedIn},
		"unfinished watch":   {rpcs + "Watch", "forge.example", "application/connect+json", signedIn},
	} {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fmt.Fprintf(c, "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: %s\r\n%sContent-Length: 1000\r\n\r\n{}", tc.path, tc.host, tc.kind, tc.head)
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		if answer, err := io.ReadAll(c); err != nil || !strings.HasPrefix(string(answer), "HTTP/1.1 ") {
			t.Errorf("%s: the connection is still open: %.60q, %v", name, answer, err)
		}
		_ = c.Close()
	}

	// What a client has sent is no reason to close its connection.
	var conns atomic.Int32
	keep := httptest.NewUnstartedServer(h)
	keep.Config.ConnState = func(_ net.Conn, st http.ConnState) {
		if st == http.StateNew {
			conns.Add(1)
		}
	}
	keep.Start()
	defer keep.Close()
	for range 3 {
		resp, err := keep.Client().Post(keep.URL+rpcs+"List", "application/json", strings.NewReader("{}"))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		time.Sleep(2 * unreadGrace)
	}
	if n := conns.Load(); n > 1 {
		t.Errorf("%d connections for three calls", n)
	}
}
