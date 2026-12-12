// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package kube

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// TestRedirectsAreNotFollowed: the gateway's token may impersonate users, so
// no answer of the API server may send it elsewhere.
func TestRedirectsAreNotFollowed(t *testing.T) {
	var reached, asked atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		t.Errorf("the redirect target got %s, Authorization %q", r.URL.Path, r.Header.Get("Authorization"))
	}))
	defer other.Close()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		http.Redirect(w, r, other.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	defer api.Close()

	c, err := New("test", "Test", &rest.Config{Host: api.URL, BearerToken: "gateway-token"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := auth.WithIdentity(context.Background(), &auth.Identity{Username: "forge:alice"})
	dyn, err := c.Dynamic(ctx)
	if err != nil {
		t.Fatal(err)
	}
	typed, err := c.Typed(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for name, call := range map[string]func() error{
		"dynamic": func() error {
			_, err := dyn.Resource(schema.GroupVersionResource{Version: "v1", Resource: "events"}).List(ctx, metav1.ListOptions{})
			return err
		},
		"typed": func() error {
			_, err := typed.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
			return err
		},
		"gateway": func() error {
			_, err := c.GatewayClient().CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
			return err
		},
		"watch": func() error {
			_, err := dyn.Resource(schema.GroupVersionResource{Version: "v1", Resource: "events"}).Watch(ctx, metav1.ListOptions{})
			return err
		},
		"patch": func() error {
			_, err := dyn.Resource(schema.GroupVersionResource{Version: "v1", Resource: "events"}).
				Patch(ctx, "a", types.MergePatchType, []byte("{}"), metav1.PatchOptions{})
			return err
		},
		"discovery": func() error { _, err := c.Discovery().ServerVersion(); return err },
	} {
		before := asked.Load()
		if err := call(); err == nil {
			t.Errorf("%s: a redirect counted as success", name)
		}
		if asked.Load() == before {
			t.Errorf("%s: the API server was not asked", name)
		}
	}
	if reached.Load() != 0 {
		t.Errorf("%d requests followed the redirect", reached.Load())
	}
}

// TestOwnRequestsTimeOut: discovery takes no context, so nothing else would
// free a request the API server never answers.
func TestOwnRequestsTimeOut(t *testing.T) {
	old := ownTimeout
	ownTimeout = 200 * time.Millisecond
	defer func() { ownTimeout = old }()
	stuck := make(chan struct{})
	api := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-stuck }))
	defer api.Close()
	defer close(stuck)
	c, err := New("test", "Test", &rest.Config{Host: api.URL})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 2)
	go func() { _, err := c.Discovery().ServerVersion(); done <- err }()
	go func() { _, err := c.GatewayClient().Discovery().ServerVersion(); done <- err }()
	for range 2 {
		select {
		case err := <-done:
			if err == nil {
				t.Error("no answer counted as success")
			}
		case <-time.After(10 * time.Second):
			t.Fatal("still waiting")
		}
	}
}

// TestRequestLimitIsPerUser: clients are made per request, the allowance is
// not.
func TestRequestLimitIsPerUser(t *testing.T) {
	var asked atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"NamespaceList","apiVersion":"v1","items":[]}`))
	}))
	defer api.Close()
	c, err := New("test", "Test", &rest.Config{Host: api.URL, QPS: 1, Burst: 5})
	if err != nil {
		t.Fatal(err)
	}
	list := func(user string) error {
		ctx, cancel := context.WithTimeout(auth.WithIdentity(context.Background(), &auth.Identity{Username: user}), 100*time.Millisecond)
		defer cancel()
		cs, err := c.Typed(ctx)
		if err != nil {
			return err
		}
		_, err = cs.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
		return err
	}
	refused := 0
	for range 20 {
		if list("forge:alice") != nil {
			refused++
		}
	}
	if n := asked.Load(); refused == 0 || n > 10 {
		t.Errorf("%d of 20 requests reached the API server", n)
	}
	if err := list("forge:bob"); err != nil {
		t.Errorf("another user was held up: %v", err)
	}
	// Idle users are forgotten.
	c.limits.get("forge:carol", time.Now().Add(2*limitIdle))
	if n := len(c.limits.users); n != 1 {
		t.Errorf("%d users kept", n)
	}
}

func TestSystemIdentitiesGetNoClient(t *testing.T) {
	c, err := New("test", "Test", &rest.Config{Host: "http://127.0.0.1:1"})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []auth.Identity{
		{}, {Username: "system:admin"}, {Username: " system:admin"},
		{Username: "forge:a", Groups: []string{"system:masters"}}, {Username: "forge:a", Groups: []string{" system:masters"}},
	} {
		if _, err := c.Dynamic(auth.WithIdentity(context.Background(), &id)); !errors.Is(err, ErrNoIdentity) {
			t.Errorf("%q: %v", id, err)
		}
	}
}

// TestSlowWatchIsNotBuffered: what a watch does not read stays with the API
// server, not in the gateway's memory.
func TestSlowWatchIsNotBuffered(t *testing.T) {
	var sent atomic.Int64
	event := []byte(`{"type":"ADDED","object":{"apiVersion":"v1","kind":"Event","metadata":{"name":"x","annotations":{"a":"` + strings.Repeat("x", 4000) + `"}}}}`)
	api := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			t.Errorf("the API server was asked over %s", r.Proto)
		}
		w.Header().Set("Content-Type", "application/json")
		for range 2000 {
			n, err := w.Write(event)
			if err != nil {
				return
			}
			w.(http.Flusher).Flush()
			sent.Add(int64(n))
		}
	}))
	api.EnableHTTP2 = true
	api.StartTLS()
	defer api.Close()

	c, err := New("test", "Test", &rest.Config{Host: api.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(auth.WithIdentity(context.Background(), &auth.Identity{Username: "forge:alice"}))
	defer cancel()
	dyn, err := c.Dynamic(ctx)
	if err != nil {
		t.Fatal(err)
	}
	w, err := dyn.Resource(schema.GroupVersionResource{Version: "v1", Resource: "events"}).Watch(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Stop()
	time.Sleep(time.Second)
	if n := sent.Load(); n == 0 || n > 3*streamBuffer {
		t.Errorf("%d KiB were sent to a watch that nobody reads", n>>10)
	}
}
