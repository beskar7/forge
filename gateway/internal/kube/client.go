// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package kube builds Kubernetes clients that act as the signed-in user via
// impersonation. The gateway's own credentials are used only for discovery
// and OpenAPI schema reads, which carry no tenant data, for the readiness
// check, and by the system service to list the Beskar7 controller
// Deployment (ADR-0004).
package kube

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/transport"

	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
)

// Cluster is a management cluster connection.
type Cluster struct {
	Name        string
	DisplayName string

	base       *rest.Config
	baseRT     http.RoundTripper
	discovery  discovery.CachedDiscoveryInterface
	mapper     *restmapper.DeferredDiscoveryRESTMapper
	gatewayCS  kubernetes.Interface
	lastReset  time.Time
	resetMu    sync.Mutex
	serverVers string
	limits     *userLimits
}

// Load builds a Cluster from a kubeconfig path and context, or from the
// in-cluster service account when kubeconfig is empty.
func Load(name, displayName, kubeconfig, kubeContext string) (*Cluster, error) {
	var cfg *rest.Config
	var err error
	if kubeconfig == "" {
		cfg, err = rest.InClusterConfig()
	} else {
		rules := &clientcmd.ClientConfigLoadingRules{ExplicitPath: kubeconfig}
		overrides := &clientcmd.ConfigOverrides{CurrentContext: kubeContext}
		cfg, err = clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, overrides).ClientConfig()
	}
	if err != nil {
		return nil, fmt.Errorf("load kubernetes config: %w", err)
	}
	return New(name, displayName, cfg)
}

// New builds a Cluster from a rest.Config.
func New(name, displayName string, cfg *rest.Config) (*Cluster, error) {
	if cfg.Impersonate.UserName != "" || len(cfg.Impersonate.Groups) > 0 {
		return nil, errors.New("the gateway's base kubernetes config must not impersonate")
	}
	cfg = rest.CopyConfig(cfg)
	cfg.UserAgent = "beskar7-forge-gateway"
	if cfg.QPS == 0 {
		cfg.QPS = 50
		cfg.Burst = 100
	}
	cfg.Wrap(smallStreamBuffers)
	rt, err := rest.TransportFor(cfg)
	if err != nil {
		return nil, err
	}
	// For discovery, versions and schemas only, which take no context: without
	// a timeout, an API server that does not answer would block them for good.
	own := &http.Client{Transport: rt, Timeout: ownTimeout, CheckRedirect: noRedirect}
	dc, err := discovery.NewDiscoveryClientForConfigAndClient(cfg, own)
	if err != nil {
		return nil, err
	}
	cached := memory.NewMemCacheClient(dc)
	cs, err := kubernetes.NewForConfigAndClient(cfg, own)
	if err != nil {
		return nil, err
	}
	return &Cluster{
		Name:        name,
		DisplayName: displayName,
		base:        cfg,
		baseRT:      rt,
		discovery:   cached,
		mapper:      restmapper.NewDeferredDiscoveryRESTMapper(cached),
		gatewayCS:   cs,
		limits:      &userLimits{qps: cfg.QPS, burst: cfg.Burst, users: map[string]*userLimit{}},
	}, nil
}

// streamBuffer is what may arrive from the API server for one request before
// it is read. The default of 4 MiB would let a few hundred watch streams
// whose clients are slow fill the gateway's memory.
const streamBuffer = 128 << 10

func smallStreamBuffers(rt http.RoundTripper) http.RoundTripper {
	if t, ok := rt.(*http.Transport); ok {
		if t.HTTP2 == nil {
			t.HTTP2 = &http.HTTP2Config{}
		}
		t.HTTP2.MaxReceiveBufferPerStream = streamBuffer
	}
	return rt
}

// ownTimeout is client-go's own default for discovery. A variable for tests.
var ownTimeout = 32 * time.Second

// noRedirect keeps requests on the configured API server. The transport adds
// the gateway's token to whatever it sends, so following a redirect, for
// example from an aggregated API server, would hand the token to its target.
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// ErrNoIdentity is returned when a user client is requested without an
// authenticated identity in the context.
var ErrNoIdentity = errors.New("no authenticated identity")

// userConfig returns a rest.Config and HTTP client acting as the identity in
// ctx. Client-supplied Impersonate-* headers cannot reach the API server:
// the gateway builds outbound requests itself and the impersonating round
// tripper overwrites those headers.
func (c *Cluster) userConfig(ctx context.Context) (*rest.Config, *http.Client, error) {
	id := auth.IdentityFrom(ctx)
	if id == nil || auth.Reserved(id.Username) {
		return nil, nil, ErrNoIdentity
	}
	for _, g := range id.Groups {
		if auth.Reserved(g) {
			return nil, nil, ErrNoIdentity
		}
	}
	cfg := rest.CopyConfig(c.base)
	cfg.RateLimiter = c.limits.get(id.Username, time.Now())
	imp := transport.ImpersonationConfig{UserName: id.Username, Groups: append([]string(nil), id.Groups...)}
	hc := &http.Client{Transport: transport.NewImpersonatingRoundTripper(imp, audit.Transport(c.baseRT)), CheckRedirect: noRedirect}
	return cfg, hc, nil
}

// Dynamic returns a dynamic client acting as the identity in ctx.
func (c *Cluster) Dynamic(ctx context.Context) (dynamic.Interface, error) {
	cfg, hc, err := c.userConfig(ctx)
	if err != nil {
		return nil, err
	}
	return dynamic.NewForConfigAndClient(cfg, hc)
}

// Typed returns a typed clientset acting as the identity in ctx.
func (c *Cluster) Typed(ctx context.Context) (kubernetes.Interface, error) {
	cfg, hc, err := c.userConfig(ctx)
	if err != nil {
		return nil, err
	}
	return kubernetes.NewForConfigAndClient(cfg, hc)
}

// GatewayClient returns the gateway's own typed client. It must only be used
// for non-tenant data: discovery, version and OpenAPI schemas.
func (c *Cluster) GatewayClient() kubernetes.Interface { return c.gatewayCS }

// Discovery returns the cached discovery client.
func (c *Cluster) Discovery() discovery.CachedDiscoveryInterface { return c.discovery }

// Mapping resolves a group/kind (and optional version) to a REST mapping,
// refreshing discovery at most once a minute on a miss.
func (c *Cluster) Mapping(gk schema.GroupKind, version string) (*meta, error) {
	versions := []string{}
	if version != "" {
		versions = append(versions, version)
	}
	m, err := c.mapper.RESTMapping(gk, versions...)
	if err != nil {
		c.resetMu.Lock()
		if time.Since(c.lastReset) > time.Minute {
			c.mapper.Reset()
			c.lastReset = time.Now()
		}
		c.resetMu.Unlock()
		m, err = c.mapper.RESTMapping(gk, versions...)
		if err != nil {
			return nil, err
		}
	}
	return &meta{
		GVR:        m.Resource,
		GVK:        m.GroupVersionKind,
		Namespaced: m.Scope.Name() == "namespace",
	}, nil
}

type meta struct {
	GVR        schema.GroupVersionResource
	GVK        schema.GroupVersionKind
	Namespaced bool
}

// Mapping is the exported view of a REST mapping.
type Mapping = meta

// ServerVersion returns the API server's git version, cached.
func (c *Cluster) ServerVersion() string {
	c.resetMu.Lock()
	defer c.resetMu.Unlock()
	if c.serverVers == "" {
		if v, err := c.discovery.ServerVersion(); err == nil {
			c.serverVers = v.GitVersion
		}
	}
	return c.serverVers
}

// Ready reports whether the API server answers discovery.
func (c *Cluster) Ready(ctx context.Context) error {
	_, err := c.gatewayCS.Discovery().RESTClient().Get().AbsPath("/readyz").DoRaw(ctx)
	if err != nil {
		// Some distributions restrict /readyz; fall back to /version.
		_, err = c.gatewayCS.Discovery().ServerVersion()
	}
	return err
}

// OpenAPIV3 returns the raw OpenAPI v3 document for a group version.
func (c *Cluster) OpenAPIV3(ctx context.Context, gv schema.GroupVersion) ([]byte, error) {
	path := "/openapi/v3/apis/" + gv.Group + "/" + gv.Version
	if gv.Group == "" {
		path = "/openapi/v3/api/" + gv.Version
	}
	return c.gatewayCS.Discovery().RESTClient().Get().AbsPath(path).DoRaw(ctx)
}
