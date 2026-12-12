// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package kube

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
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
