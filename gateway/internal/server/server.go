// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package server assembles the gateway's HTTP surface.
package server

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"connectrpc.com/connect"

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

// MaxRequestBytes bounds every request body, compressed or not. Connect
// would otherwise decompress a body before the handler runs.
const MaxRequestBytes = 2 << 20

// maxMessage is how large the message of a procedure may be once unpacked.
// Decoding can take a hundred times the memory of a message made of many
// empty parts, so each gets only what it can need.
func maxMessage(procedure string) int {
	switch procedure {
	case forgev1alpha1connect.ResourceServiceCreateProcedure, forgev1alpha1connect.ResourceServiceUpdateProcedure:
		return 2 << 20 // one object of 1 MiB, in base64 within JSON
	case forgev1alpha1connect.ProvisioningServiceProvisionNodeProcedure:
		return 256 << 10 // 16 SSH keys of up to 8 KiB
	case forgev1alpha1connect.ResourceServiceWatchProcedure:
		return 8 << 10
	}
	return 64 << 10
}

// bodyTimeout bounds how long a client may take to send a request body, so
// that slow senders cannot hold connections. It does not limit the response:
// watch streams stay open far longer. A variable for tests.
var bodyTimeout = time.Minute

// firstBodyTimeout is how long a body may take until it is known who sends
// it, sign-in requests included. unreadGrace is how long the rest of a body
// may take once the answer no longer depends on it. Without these, requests
// that never finish could hold all connections the gateway accepts.
var (
	firstBodyTimeout = 10 * time.Second
	unreadGrace      = 250 * time.Millisecond
)

// Options configures the handler.
type Options struct {
	Auth      *auth.Authenticator
	Registry  *clusters.Registry
	Resources *resources.Service
	System    *system.Service
	// Credentials writes BMC credential Secrets (ADR-0012); optional.
	Credentials *credentials.Service
	// Provisioning runs guided provisioning flows (ADR-0013); optional.
	Provisioning *provisioning.Service
	// Users manages local accounts and access (ADR-0024); optional.
	Users *users.Service
	Log   *slog.Logger
	// Audit records every call that can change something (ADR-0021).
	Audit *audit.Logger
	// AllowedHosts lists acceptable Host header values (host[:port]).
	// Requests for other hosts are refused, which defeats DNS rebinding.
	// Health endpoints are exempt so kubelet probes by pod IP work.
	AllowedHosts []string
}

// Handler returns the gateway's root handler.
func Handler(o Options) http.Handler {
	mux := http.NewServeMux()

	connectOpts := []connect.HandlerOption{
		connect.WithConditionalHandlerOptions(func(s connect.Spec) []connect.HandlerOption {
			return []connect.HandlerOption{connect.WithReadMaxBytes(maxMessage(s.Procedure))}
		}),
		connect.WithSendMaxBytes(64 << 20),
		connect.WithInterceptors(o.Audit.Interceptor(true)),
	}
	// Refusals of these can quote credentials or cloud-config.
	quietOpts := append(slices.Clone(connectOpts[:2]), connect.WithInterceptors(o.Audit.Interceptor(false)))
	calls := newConcurrencyLimit()
	// Each service is mounted at its own "/<package>.<Service>/" prefix; every
	// RPC goes through the session middleware.
	path, h := forgev1alpha1connect.NewResourceServiceHandler(o.Resources, connectOpts...)
	mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	path, h = forgev1alpha1connect.NewHostOperationsServiceHandler(o.Resources, connectOpts...)
	mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	path, h = forgev1alpha1connect.NewSystemServiceHandler(o.System, connectOpts...)
	mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	if o.Credentials != nil {
		path, h = forgev1alpha1connect.NewCredentialsServiceHandler(o.Credentials, quietOpts...)
		mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	}
	if o.Provisioning != nil {
		path, h = forgev1alpha1connect.NewProvisioningServiceHandler(o.Provisioning, quietOpts...)
		mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	}

	if o.Users != nil {
		path, h = forgev1alpha1connect.NewUserManagementServiceHandler(o.Users, quietOpts...)
		mux.Handle(path, o.Auth.Middleware(calls.wrap(h)))
	}

	o.Auth.Routes(mux)
	mux.Handle("GET /auth/session", o.Auth.SessionInfoHandler())

	health(mux, o.Registry)

	return securityHeaders(dropUnreadBody(limitBodyTime(&firstBodyTimeout, hostAllowlist(o.AllowedHosts, limitBody(stripIdentityHeaders(mux))))))
}

// HealthHandler serves only the health endpoints, for a listener of their
// own: probes must not fail because all connections are taken.
func HealthHandler(reg *clusters.Registry) http.Handler {
	mux := http.NewServeMux()
	health(mux, reg)
	return mux
}

func health(mux *http.ServeMux, reg *clusters.Registry) {
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	// Readiness does not change while the gateway drains after SIGTERM: pod
	// deletion already marks its endpoints terminating, and failing here
	// would not take effect sooner within the drain.
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		for _, c := range reg.All() {
			if err := c.Ready(ctx); err != nil {
				http.Error(w, "management cluster unreachable", http.StatusServiceUnavailable)
				return
			}
		}
		_, _ = w.Write([]byte("ok"))
	})
}

func hostAllowlist(hosts []string, next http.Handler) http.Handler {
	allowed := make(map[string]bool, len(hosts))
	for _, h := range hosts {
		allowed[strings.ToLower(h)] = true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" || allowed[strings.ToLower(r.Host)] {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, "host not allowed", http.StatusMisdirectedRequest)
	})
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

func limitBodyTime(timeout *time.Duration, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength != 0 {
			// net/http lifts this deadline itself once the body has arrived.
			_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(*timeout))
		}
		next.ServeHTTP(w, r)
	})
}

// dropUnreadBody ends the wait for what the handler did not read of a body.
// net/http otherwise reads on before it closes or reuses the connection, for
// as long as the deadline allows. It sets a new one for the next request.
func dropUnreadBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r)
		if r.ContentLength != 0 {
			_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(unreadGrace))
		}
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
