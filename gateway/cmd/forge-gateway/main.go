// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Command forge-gateway serves the Beskar7 Forge API.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/netutil"

	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/localaccounts"
	"github.com/beskar7/forge/gateway/internal/metrics"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/server"
	"github.com/beskar7/forge/gateway/internal/system"
	"github.com/beskar7/forge/gateway/internal/users"
	"github.com/beskar7/forge/gateway/internal/version"
)

type options struct {
	listen        string
	healthListen  string
	shutdownDelay time.Duration
	kubeconfig    string
	kubeContext   string
	clusterName   string
	clusterTitle  string
	beskar7NS     string
	componentNS   string

	authMode       string
	issuer         string
	oidcCAFile     string
	oidcTokenAuth  string
	accountsFile   string
	accountsSecret string
	accountsKey    string
	profilePrefix  string
	clientID       string
	redirectURL    string
	scopes         string
	allowedOrigins string
	allowedHosts   string
	insecureCookie bool

	usernameClaim  string
	usernamePrefix string
	groupsClaim    string
	groupsPrefix   string
	allowedGroups  string

	promURL      string
	promSelector string
	promCAFile   string

	devUser   string
	devGroups string

	sessionMax  time.Duration
	sessionIdle time.Duration
	maxSessions int
	maxWatches  int
	logLevel    string

	showVersion bool
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return def
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// registerFlags defines the flags. docs/operations/settings.md lists them, and
// a test compares the two.
func registerFlags(fs *flag.FlagSet, o *options) {
	fs.StringVar(&o.listen, "listen", env("FORGE_LISTEN", ":8080"), "HTTP listen address")
	fs.StringVar(&o.healthListen, "health-listen", env("FORGE_HEALTH_LISTEN", ""), "second listen address that serves only /healthz and /readyz, so that probes get through when all connections are taken; empty for none")
	fs.DurationVar(&o.shutdownDelay, "shutdown-delay", 0, "keep serving this long after SIGTERM before shutting down, so load balancers stop routing to the pod first (the Helm chart sets 5s)")
	fs.StringVar(&o.kubeconfig, "kubeconfig", env("KUBECONFIG", ""), "kubeconfig path; empty uses the in-cluster service account")
	fs.StringVar(&o.kubeContext, "kube-context", env("FORGE_KUBE_CONTEXT", ""), "kubeconfig context")
	fs.StringVar(&o.clusterName, "cluster-name", env("FORGE_CLUSTER_NAME", "default"), "management cluster name")
	fs.StringVar(&o.clusterTitle, "cluster-display-name", env("FORGE_CLUSTER_DISPLAY_NAME", "Management cluster"), "management cluster display name")
	fs.StringVar(&o.beskar7NS, "beskar7-namespace", env("FORGE_BESKAR7_NAMESPACE", "capb7-system"), "namespace of the Beskar7 controller, for version reporting")
	fs.StringVar(&o.componentNS, "component-namespaces", env("FORGE_COMPONENT_NAMESPACES", "capi-system,capi-kubeadm-bootstrap-system,capi-kubeadm-control-plane-system"), "comma-separated namespaces of further controllers shown in component health, read as the signed-in user")

	fs.StringVar(&o.promURL, "prometheus-url", env("FORGE_PROMETHEUS_URL", ""), "base URL of a Prometheus server that collects the Beskar7 metrics; empty shows none. A bearer token is read from FORGE_PROMETHEUS_TOKEN")
	fs.StringVar(&o.promSelector, "prometheus-selector", env("FORGE_PROMETHEUS_SELECTOR", ""), `label matchers for this management cluster on a Prometheus server that collects several, such as cluster="prod"`)
	fs.StringVar(&o.promCAFile, "prometheus-ca-file", env("FORGE_PROMETHEUS_CA_FILE", ""), "PEM file of additional CAs trusted for Prometheus only")

	fs.StringVar(&o.authMode, "auth-mode", env("FORGE_AUTH_MODE", "oidc"), "oidc, local or dev")
	fs.StringVar(&o.issuer, "oidc-issuer-url", env("FORGE_OIDC_ISSUER_URL", ""), "OIDC issuer URL")
	fs.StringVar(&o.clientID, "oidc-client-id", env("FORGE_OIDC_CLIENT_ID", ""), "OIDC client ID")
	fs.StringVar(&o.redirectURL, "oidc-redirect-url", env("FORGE_OIDC_REDIRECT_URL", ""), "absolute OIDC callback URL ending in /auth/callback")
	fs.StringVar(&o.oidcTokenAuth, "oidc-token-auth-method", env("FORGE_OIDC_TOKEN_AUTH_METHOD", "auto"), "token endpoint authentication for confidential clients: auto (from discovery), basic or post")
	fs.StringVar(&o.oidcCAFile, "oidc-ca-file", env("FORGE_OIDC_CA_FILE", ""), "PEM file of additional CAs trusted for the IdP only (for example a private CA)")
	fs.StringVar(&o.scopes, "oidc-scopes", env("FORGE_OIDC_SCOPES", ""), "comma-separated scopes (default openid,profile,email,offline_access)")
	fs.StringVar(&o.allowedOrigins, "allowed-origins", env("FORGE_ALLOWED_ORIGINS", ""), "comma-separated browser origins; defaults to the redirect URL origin")
	fs.StringVar(&o.allowedHosts, "allowed-hosts", env("FORGE_ALLOWED_HOSTS", ""), "comma-separated additional Host header values accepted (the allowed origins' hosts are always accepted)")
	fs.BoolVar(&o.insecureCookie, "dev-insecure-cookies", false, "omit the Secure cookie attribute (dev mode only)")

	fs.StringVar(&o.usernameClaim, "oidc-username-claim", env("FORGE_OIDC_USERNAME_CLAIM", "email"), "claim mapped to the Kubernetes username")
	fs.StringVar(&o.usernamePrefix, "oidc-username-prefix", env("FORGE_OIDC_USERNAME_PREFIX", "forge:"), "prefix for impersonated usernames")
	fs.StringVar(&o.groupsClaim, "oidc-groups-claim", env("FORGE_OIDC_GROUPS_CLAIM", "groups"), "claim mapped to Kubernetes groups")
	fs.StringVar(&o.groupsPrefix, "oidc-groups-prefix", env("FORGE_OIDC_GROUPS_PREFIX", "forge:"), "prefix for impersonated groups")
	fs.StringVar(&o.allowedGroups, "oidc-allowed-groups", env("FORGE_OIDC_ALLOWED_GROUPS", ""), "comma-separated IdP groups passed through; empty passes all")

	fs.StringVar(&o.accountsFile, "local-accounts-file", env("FORGE_LOCAL_ACCOUNTS_FILE", ""), "account file for local auth mode (ADR-0011)")
	fs.StringVar(&o.accountsSecret, "local-accounts-secret", env("FORGE_LOCAL_ACCOUNTS_SECRET", ""), "namespace/name of the Secret holding the account file, so the Users page can manage accounts as the signed-in user (ADR-0024); empty turns that off")
	fs.StringVar(&o.accountsKey, "local-accounts-key", env("FORGE_LOCAL_ACCOUNTS_KEY", "accounts.yaml"), "key of the account file in that Secret")
	fs.StringVar(&o.profilePrefix, "rbac-profile-prefix", env("FORGE_RBAC_PROFILE_PREFIX", ""), "name prefix of the chart's RBAC profiles, so the Users page can grant them (ADR-0024); empty turns that off")
	fs.StringVar(&o.devUser, "dev-user", env("FORGE_DEV_USER", ""), "dev mode username (before prefix)")
	fs.StringVar(&o.devGroups, "dev-groups", env("FORGE_DEV_GROUPS", ""), "dev mode groups (before prefix)")

	fs.DurationVar(&o.sessionMax, "session-max-lifetime", 12*time.Hour, "absolute session lifetime")
	fs.DurationVar(&o.sessionIdle, "session-idle-timeout", time.Hour, "idle session timeout")
	fs.IntVar(&o.maxSessions, "max-sessions", 10000, "maximum concurrent sessions")
	fs.IntVar(&o.maxWatches, "max-watches-per-user", 32, "maximum concurrent watch streams per user")
	fs.StringVar(&o.logLevel, "log-level", env("FORGE_LOG_LEVEL", "info"), "debug, info, warn or error")
	fs.BoolVar(&o.showVersion, "version", false, "print the version and exit")
}

func main() {
	var o options
	registerFlags(flag.CommandLine, &o)
	if len(os.Args) > 1 && os.Args[1] == "hash-password" {
		if err := hashPasswordCommand(os.Stdin, os.Stdout, os.Stderr); err != nil {
			fmt.Fprintln(os.Stderr, "hash-password:", err)
			os.Exit(1)
		}
		return
	}
	flag.Parse()

	if o.showVersion {
		fmt.Printf("forge-gateway %s (%s)\n", version.Version, version.Commit)
		return
	}

	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(o.logLevel)); err != nil {
		lvl = slog.LevelInfo
	}
	log := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: lvl}))
	if err := run(o, log); err != nil {
		log.Error("gateway failed", "error", err)
		os.Exit(1)
	}
}

func isLoopback(listen string) bool {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return host == "localhost" || (ip != nil && ip.IsLoopback())
}

// After the drain delay, open requests get shutdownGrace before their
// contexts are cancelled, and the server shutdownTimeout in all. The Helm
// chart's grace period check assumes shutdownTimeout.
const (
	shutdownGrace   = 5 * time.Second
	shutdownTimeout = 15 * time.Second
)

// limitMemory tells the Go runtime to collect garbage harder from four fifths
// of the container's limit on. At the limit itself that comes too late, and
// the kernel ends the process. GOMEMLIMIT, if set, is followed as it is.
func limitMemory(container, goMemLimit string) error {
	if container == "" || goMemLimit != "" {
		return nil
	}
	n, err := strconv.ParseInt(container, 10, 64)
	if err != nil || n <= 0 {
		return errors.New("FORGE_MEMORY_LIMIT must be a number of bytes")
	}
	debug.SetMemoryLimit(n / 5 * 4)
	return nil
}

// maxConnections bounds the connections open at once; more wait to be
// accepted. Each can hold some 90 KiB, most of it a body in the kernel's
// buffers that nobody has read yet, which counts as the container's memory.
// An open page needs about five.
const maxConnections = 1000

// smallSendBuffers bounds what the kernel keeps of an answer for a client that
// does not read it, which counts as the container's memory. The client is the
// frontend in the same cluster, so larger buffers would not be faster.
type smallSendBuffers struct{ net.Listener }

func (l smallSendBuffers) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if t, ok := c.(*net.TCPConn); ok {
		_ = t.SetWriteBuffer(64 << 10)
	}
	return c, err
}

func run(o options, log *slog.Logger) error {
	if err := limitMemory(os.Getenv("FORGE_MEMORY_LIMIT"), os.Getenv("GOMEMLIMIT")); err != nil {
		return err
	}
	// sig ends on the first signal; ctx, which the gateway's own work runs
	// under, ends only once draining is over.
	sig, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	mode := auth.Mode(o.authMode)
	if mode == auth.ModeDev && !isLoopback(o.listen) {
		return errors.New("dev auth mode is refused unless --listen is a loopback address")
	}
	if o.kubeContext != "" && o.kubeconfig == "" {
		return errors.New("--kube-context requires --kubeconfig (an empty kubeconfig selects the in-cluster service account)")
	}
	if o.insecureCookie && mode != auth.ModeDev {
		return errors.New("--dev-insecure-cookies is only permitted in dev auth mode")
	}

	origins := splitList(o.allowedOrigins)
	if len(origins) == 0 && o.redirectURL != "" {
		u, err := url.Parse(o.redirectURL)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return fmt.Errorf("invalid --oidc-redirect-url")
		}
		origins = []string{u.Scheme + "://" + u.Host}
	}
	if len(origins) == 0 {
		return errors.New("--allowed-origins is required")
	}
	hosts := splitList(o.allowedHosts)
	for _, origin := range origins {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" {
			return fmt.Errorf("invalid allowed origin %q", origin)
		}
		hosts = append(hosts, u.Host)
	}
	if mode == auth.ModeDev {
		// The dev server proxy forwards the browser's Host; the gateway's own
		// loopback address is accepted for direct local calls.
		hosts = append(hosts, o.listen)
	}

	var idpClient *http.Client
	if mode == auth.ModeOIDC {
		var err error
		if idpClient, err = idpHTTPClient(o.oidcCAFile); err != nil {
			return err
		}
	}
	var accounts *localaccounts.Store
	if mode == auth.ModeLocal {
		var err error
		if accounts, err = localaccounts.Open(o.accountsFile); err != nil {
			return fmt.Errorf("local accounts: %w", err)
		}
		if o.accountsSecret != "" {
			ns, name, ok := strings.Cut(o.accountsSecret, "/")
			if !ok || ns == "" || name == "" || strings.Contains(name, "/") || o.accountsKey == "" {
				return errors.New("--local-accounts-secret must be namespace/name, with --local-accounts-key set")
			}
		}
	} else if o.accountsFile != "" {
		return errors.New("--local-accounts-file is only used in local auth mode")
	}
	// Records go to stdout, apart from the log on stderr, and have no level.
	al := audit.New(os.Stdout, log)
	a, err := auth.New(ctx, auth.Config{
		OnEvent:         al.Session,
		Mode:            mode,
		IssuerURL:       o.issuer,
		ClientID:        o.clientID,
		ClientSecret:    os.Getenv("FORGE_OIDC_CLIENT_SECRET"),
		RedirectURL:     o.redirectURL,
		Scopes:          splitList(o.scopes),
		HTTPClient:      idpClient,
		TokenAuthMethod: o.oidcTokenAuth,
		Accounts:        localAccounts(accounts),
		Mapping: auth.Mapping{
			UsernameClaim:        o.usernameClaim,
			UsernamePrefix:       o.usernamePrefix,
			GroupsClaim:          o.groupsClaim,
			GroupsPrefix:         o.groupsPrefix,
			AllowedGroups:        splitList(o.allowedGroups),
			RequireVerifiedEmail: true,
		},
		DevUsername:        o.devUser,
		DevGroups:          splitList(o.devGroups),
		AllowedOrigins:     origins,
		SessionMaxLifetime: o.sessionMax,
		SessionIdleTimeout: o.sessionIdle,
		MaxSessions:        o.maxSessions,
		SecureCookies:      !o.insecureCookie,
	}, log)
	if err != nil {
		return fmt.Errorf("authentication setup: %w", err)
	}
	if accounts != nil {
		go accounts.Watch(ctx.Done(), 10*time.Second, a.AccountsChanged, func(err error) {
			log.Error("local account file rejected; previous accounts stay in force", "error", err)
		})
	}
	userMgmt := usersConfig(o, mode)
	if accounts != nil {
		userMgmt.AccountMatches = a.AccountMatches
		userMgmt.Apply = func(before, after []byte) {
			if err := accounts.Apply(before, after); err != nil {
				log.Error("changed accounts not applied; they take effect once the account file is updated", "error", err)
			}
		}
		userMgmt.Applied = a.AccountsChanged
	}
	if mode == auth.ModeDev {
		log.Warn("DEV AUTH MODE: every login is the fixed development identity; never use this outside local development", "user", o.devUser)
	}

	prom, err := metrics.New(metrics.Config{
		URL: o.promURL, Selector: o.promSelector, CAFile: o.promCAFile,
		Token: strings.TrimSpace(os.Getenv("FORGE_PROMETHEUS_TOKEN")),
	})
	if err != nil {
		return fmt.Errorf("metrics: %w", err)
	}

	c, err := kube.Load(o.clusterName, o.clusterTitle, o.kubeconfig, o.kubeContext)
	if err != nil {
		return err
	}
	reg := clusters.NewRegistry(c)

	h := server.Handler(server.Options{
		Auth:         a,
		Registry:     reg,
		Resources:    resources.NewService(reg, resources.DefaultPolicies(), al, o.maxWatches),
		System:       system.New(reg, string(mode), o.beskar7NS, splitList(o.componentNS)...).WithMetrics(prom, log).WithAudit(al),
		Credentials:  credentials.NewService(reg, al),
		Provisioning: provisioning.NewService(reg, al),
		Users:        users.NewService(reg, al, userMgmt),
		Log:          log,
		Audit:        al,
		AllowedHosts: hosts,
	})

	// Requests run under reqCtx, which shutdown cancels after a short grace
	// so long-lived watch streams end and their clients reconnect to the
	// new pod instead of holding this one for the whole shutdown timeout.
	reqCtx, endRequests := context.WithCancel(context.Background())
	defer endRequests()
	srv := &http.Server{
		Addr:              o.listen,
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		BaseContext:       func(net.Listener) context.Context { return reqCtx },
	}

	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				a.Store().Sweep()
			}
		}
	}()

	// Bind first so a port conflict fails before anything claims to listen.
	ln, err := net.Listen("tcp", o.listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", o.listen, err)
	}
	if o.healthListen != "" {
		hl, err := net.Listen("tcp", o.healthListen)
		if err != nil {
			return fmt.Errorf("listen %s: %w", o.healthListen, err)
		}
		hs := &http.Server{Handler: server.HealthHandler(reg), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second}
		defer func() { _ = hs.Close() }()
		go func() {
			if err := hs.Serve(hl); !errors.Is(err, http.ErrServerClosed) {
				log.Error("health endpoints ended", "error", err)
			}
		}()
	}
	errCh := make(chan error, 1)
	go func() {
		log.Info("gateway listening", "addr", ln.Addr().String(), "version", version.Version, "authMode", mode)
		errCh <- srv.Serve(netutil.LimitListener(smallSendBuffers{ln}, maxConnections))
	}()
	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-sig.Done():
		// A second signal now ends the process at once.
		stop()
		if o.shutdownDelay > 0 {
			// Endpoint removal reaches kube-proxy and proxies some time after
			// SIGTERM; until then new requests still arrive and are served.
			log.Info("draining before shutdown", "delay", o.shutdownDelay.String())
			select {
			case <-time.After(o.shutdownDelay):
			case err := <-errCh:
				if !errors.Is(err, http.ErrServerClosed) {
					return err
				}
				return nil
			}
		}
		log.Info("shutting down")
		// Ordinary requests get shutdownGrace to finish; whatever is still
		// open then (watch streams) is cancelled.
		streams := time.AfterFunc(shutdownGrace, endRequests)
		defer streams.Stop()
		sctx, cancelShutdown := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancelShutdown()
		err := srv.Shutdown(sctx)
		cancel()
		if errors.Is(err, context.DeadlineExceeded) {
			log.Warn("shutdown timed out with requests still open", "timeout", shutdownTimeout.String())
			return nil
		}
		return err
	}
	return nil
}

// idpHTTPClient returns the client used for all IdP requests: a timeout, and
// the system roots plus caFile when set. The extra CAs apply to the IdP only,
// never to the Kubernetes API connection.
func idpHTTPClient(caFile string) (*http.Client, error) {
	tr, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, errors.New("unexpected default transport")
	}
	tr = tr.Clone()
	if caFile != "" {
		pem, err := os.ReadFile(caFile) //nolint:gosec // operator-supplied path
		if err != nil {
			return nil, fmt.Errorf("read OIDC CA file: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("OIDC CA file %s contains no PEM certificates", caFile)
		}
		tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &http.Client{Transport: tr, Timeout: 15 * time.Second, CheckRedirect: idpRedirectPolicy}, nil
}

// idpRedirectPolicy follows only GET redirects on the same host. A redirected
// token request would otherwise re-send the code, refresh token or client
// secret in the body to wherever the redirect points.
func idpRedirectPolicy(req *http.Request, via []*http.Request) error {
	if len(via) >= 5 {
		return errors.New("too many IdP redirects")
	}
	first := via[0]
	if req.Method != http.MethodGet || first.Method != http.MethodGet ||
		req.URL.Scheme != first.URL.Scheme || req.URL.Host != first.URL.Host {
		return http.ErrUseLastResponse
	}
	return nil
}

// localAccounts avoids a typed-nil interface when no store is configured.
func localAccounts(s *localaccounts.Store) auth.LocalAccounts {
	if s == nil {
		return nil
	}
	return s
}

// usersConfig is the user management configuration (ADR-0024).
func usersConfig(o options, mode auth.Mode) users.Config {
	c := users.Config{
		LocalAccounts:       mode == auth.ModeLocal,
		AccountsKey:         o.accountsKey,
		ProfilePrefix:       o.profilePrefix,
		Beskar7Namespace:    o.beskar7NS,
		ComponentNamespaces: splitList(o.componentNS),
		UsernamePrefix:      o.usernamePrefix,
		GroupsPrefix:        o.groupsPrefix,
	}
	if ns, name, ok := strings.Cut(o.accountsSecret, "/"); ok {
		c.AccountsNamespace, c.AccountsSecret = ns, name
	}
	return c
}
