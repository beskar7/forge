// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package server assembles the gateway's HTTP surface.
package server

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"connectrpc.com/connect"

	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/system"
)

// MaxRequestBytes bounds every request body, compressed or not. Connect
// would otherwise decompress a body before the handler runs.
const MaxRequestBytes = 4 << 20

// Options configures the handler.
type Options struct {
	Auth      *auth.Authenticator
	Registry  *clusters.Registry
	Resources *resources.Service
	System    *system.Service
	Log       *slog.Logger
}

// Handler returns the gateway's root handler.
func Handler(o Options) http.Handler {
	mux := http.NewServeMux()

	connectOpts := []connect.HandlerOption{
		connect.WithReadMaxBytes(MaxRequestBytes),
		connect.WithSendMaxBytes(32 << 20),
	}
	rpc := http.NewServeMux()
	path, h := forgev1alpha1connect.NewResourceServiceHandler(o.Resources, connectOpts...)
	rpc.Handle(path, h)
	path, h = forgev1alpha1connect.NewSystemServiceHandler(o.System, connectOpts...)
	rpc.Handle(path, h)
	mux.Handle("/forge.v1alpha1.", o.Auth.Middleware(rpc))

	o.Auth.Routes(mux)
	mux.Handle("GET /auth/session", o.Auth.SessionInfoHandler())

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		for _, c := range o.Registry.All() {
			if err := c.Ready(ctx); err != nil {
				http.Error(w, "management cluster unreachable", http.StatusServiceUnavailable)
				return
			}
		}
		_, _ = w.Write([]byte("ok"))
	})

	return securityHeaders(limitBody(stripIdentityHeaders(mux)))
}

func limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength > MaxRequestBytes {
			http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBytes)
		next.ServeHTTP(w, r)
	})
}

// stripIdentityHeaders removes identity-bearing headers a client or proxy may
// have set. The gateway never reads them, and removing them keeps them out of
// any downstream code path.
func stripIdentityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for k := range r.Header {
			switch {
			case len(k) >= 12 && http.CanonicalHeaderKey(k[:12]) == "Impersonate-",
				k == "X-Remote-User", k == "X-Remote-Group", k == "X-Forwarded-User",
				k == "X-Forwarded-Groups", k == "X-Forwarded-Email", k == "Authorization":
				r.Header.Del(k)
			}
		}
		next.ServeHTTP(w, r)
	})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}
