// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/beskar7/forge/gateway/internal/localaccounts"
)

const (
	// CSRFHeader carries the session's CSRF token on every RPC.
	CSRFHeader = "X-Forge-CSRF"
	// ActivityHeader marks a request that reports user input. Only these
	// restart the idle timer: an open tab polls and reconnects on its own.
	ActivityHeader = "X-Forge-Activity"

	loginTTL = 10 * time.Minute
	loginAAD = "forge-login-v1"
)

// Mode selects how users authenticate.
type Mode string

const (
	ModeOIDC Mode = "oidc"
	// ModeDev authenticates every login as a fixed identity. It exists for
	// local development only and is refused unless the gateway listens on a
	// loopback address.
	ModeDev Mode = "dev"
)

// Config configures the Authenticator.
type Config struct {
	Mode Mode

	IssuerURL    string
	ClientID     string
	ClientSecret string
	// RedirectURL is the absolute callback URL registered with the IdP,
	// for example https://forge.example.com/auth/callback.
	RedirectURL string
	Scopes      []string
	// HTTPClient is used for every request to the IdP (discovery, keys,
	// code exchange, refresh). Nil means a client with a 15 s timeout and
	// the system roots.
	HTTPClient *http.Client
	// TokenAuthMethod is how a confidential client authenticates at the
	// token endpoint: "basic", "post", or "auto"/"" (from discovery).
	// Public clients (no secret) send only client_id in the form.
	TokenAuthMethod string

	// Accounts is the account source for ModeLocal (ADR-0011).
	Accounts LocalAccounts
	// Limiter bounds password guessing in ModeLocal; nil uses the defaults.
	Limiter *localaccounts.Limiter

	Mapping Mapping

	// DevIdentity is the raw identity used in dev mode, before mapping.
	DevUsername string
	DevGroups   []string

	// AllowedOrigins lists origins (scheme://host[:port]) from which
	// state-changing browser requests are accepted. Requests carrying an
	// Origin header outside this list are refused.
	AllowedOrigins []string

	SessionMaxLifetime time.Duration
	SessionIdleTimeout time.Duration
	MaxSessions        int

	// OnEvent is told of refused sign-ins and of session starts and ends, for
	// the audit log. It may be called concurrently.
	OnEvent func(Event)

	// SecureCookies sets the Secure attribute and the __Host- prefix.
	// Disabling it is permitted only in dev mode.
	SecureCookies bool
}

// pendingLogin is sealed (AES-GCM) into the login cookie, so the gateway
// keeps no per-login state that anonymous clients could exhaust.
type pendingLogin struct {
	State    string `json:"s"`
	Nonce    string `json:"n"`
	Verifier string `json:"v"`
	Redirect string `json:"r"`
	Created  int64  `json:"c"`
}

// Authenticator owns sessions and the /auth/* endpoints.
type Authenticator struct {
	cfg       Config
	store     *Store
	log       *slog.Logger
	provider  *oidc.Provider
	verifier  *oidc.IDTokenVerifier
	oauth     *oauth2.Config
	idp       *http.Client
	endSess   string
	loginAEAD cipher.AEAD
	// refreshBackoff maps session ID to the time until which a transient
	// refresh failure is reused, so queued requests do not each retry.
	refreshBackoff sync.Map

	// Local mode.
	limiter   *localaccounts.Limiter
	verifySem chan struct{}

	now func() time.Time
}

// checkIssuer refuses an issuer reached over plain HTTP, which would carry
// the code exchange, the client secret and refresh tokens in the clear. An
// issuer on this machine's loopback interface is allowed, for tests.
func checkIssuer(issuer string) error {
	u, err := url.Parse(issuer)
	if err != nil || u.Host == "" {
		return fmt.Errorf("oidc issuer URL %q is not an absolute URL", issuer)
	}
	if u.Scheme == "https" {
		return nil
	}
	if u.Scheme == "http" {
		if ip := net.ParseIP(u.Hostname()); ip != nil && ip.IsLoopback() {
			return nil
		}
		if u.Hostname() == "localhost" {
			return nil
		}
	}
	return errors.New("oidc issuer URL must use https")
}

// New creates an Authenticator. In OIDC mode it performs provider discovery.
func New(ctx context.Context, cfg Config, log *slog.Logger) (*Authenticator, error) {
	if err := cfg.Mapping.Validate(); err != nil {
		return nil, err
	}
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 10000
	}
	if cfg.SessionMaxLifetime <= 0 {
		cfg.SessionMaxLifetime = 12 * time.Hour
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	a := &Authenticator{
		cfg:       cfg,
		store:     NewStore(cfg.MaxSessions, cfg.SessionIdleTimeout),
		log:       log,
		loginAEAD: aead,
		now:       time.Now,
	}
	a.store.onEnd = func(s *Session, reason string) { a.sessionEvent("session-end", s, reason, nil) }
	switch cfg.Mode {
	case ModeOIDC:
		if cfg.IssuerURL == "" || cfg.ClientID == "" || cfg.RedirectURL == "" {
			return nil, errors.New("oidc mode requires issuer URL, client ID and redirect URL")
		}
		if !cfg.SecureCookies {
			return nil, errors.New("oidc mode requires secure cookies")
		}
		if err := checkIssuer(cfg.IssuerURL); err != nil {
			return nil, err
		}
		a.idp = cfg.HTTPClient
		if a.idp == nil {
			a.idp = &http.Client{Timeout: 15 * time.Second}
		}
		p, err := oidc.NewProvider(oidc.ClientContext(ctx, a.idp), cfg.IssuerURL)
		if err != nil {
			return nil, fmt.Errorf("oidc discovery: %w", err)
		}
		a.provider = p
		a.verifier = p.Verifier(&oidc.Config{ClientID: cfg.ClientID})
		scopes := cfg.Scopes
		if len(scopes) == 0 {
			scopes = []string{oidc.ScopeOpenID, "profile", "email", oidc.ScopeOfflineAccess}
		}
		var meta struct {
			EndSession  string   `json:"end_session_endpoint"`
			AuthMethods []string `json:"token_endpoint_auth_methods_supported"`
		}
		if err := p.Claims(&meta); err == nil {
			a.endSess = meta.EndSession
		}
		endpoint := p.Endpoint()
		style, err := tokenAuthStyle(cfg.TokenAuthMethod, cfg.ClientSecret, meta.AuthMethods)
		if err != nil {
			return nil, err
		}
		endpoint.AuthStyle = style
		a.oauth = &oauth2.Config{
			ClientID:     cfg.ClientID,
			ClientSecret: cfg.ClientSecret,
			Endpoint:     endpoint,
			RedirectURL:  cfg.RedirectURL,
			Scopes:       scopes,
		}
	case ModeLocal:
		if cfg.Accounts == nil {
			return nil, errors.New("local mode requires an account file")
		}
		if !cfg.SecureCookies {
			return nil, errors.New("local mode requires secure cookies")
		}
		a.limiter = cfg.Limiter
		if a.limiter == nil {
			a.limiter = localaccounts.NewLimiter()
		}
		a.verifySem = make(chan struct{}, maxConcurrentVerifies)
	case ModeDev:
		if cfg.DevUsername == "" {
			return nil, errors.New("dev mode requires a dev username")
		}
		if _, err := cfg.Mapping.Map(a.devClaims()); err != nil {
			return nil, err
		}
	default:
		return nil, fmt.Errorf("unknown auth mode %q", cfg.Mode)
	}
	return a, nil
}

// Store exposes the session store for revocation tooling and tests.
func (a *Authenticator) Store() *Store { return a.store }

// Mode returns the configured auth mode.
func (a *Authenticator) Mode() Mode { return a.cfg.Mode }

func (a *Authenticator) devClaims() map[string]any {
	groups := make([]any, 0, len(a.cfg.DevGroups))
	for _, g := range a.cfg.DevGroups {
		groups = append(groups, g)
	}
	return map[string]any{
		a.cfg.Mapping.UsernameClaim: a.cfg.DevUsername,
		a.cfg.Mapping.GroupsClaim:   groups,
		"sub":                       "dev:" + a.cfg.DevUsername,
		"name":                      a.cfg.DevUsername,
		"email_verified":            true,
	}
}

func (a *Authenticator) sessionCookieName() string {
	if a.cfg.SecureCookies {
		return "__Host-forge-session"
	}
	return "forge-session"
}

func (a *Authenticator) loginCookieName() string {
	if a.cfg.SecureCookies {
		return "__Host-forge-login"
	}
	return "forge-login"
}

func (a *Authenticator) setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	// Secure is false only in loopback dev mode (enforced in main and New).
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // see comment above
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   a.cfg.SecureCookies,
		SameSite: http.SameSiteLaxMode,
	})
}

// Routes registers /auth/login, /auth/callback and /auth/logout.
func (a *Authenticator) Routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /auth/logout", a.handleLogout)
	if a.cfg.Mode == ModeLocal {
		mux.HandleFunc("POST /auth/local/login", a.handleLocalLogin)
		return
	}
	mux.HandleFunc("GET /auth/login", a.handleLogin)
	mux.HandleFunc("GET /auth/callback", a.handleCallback)
}

// SafeRedirect returns a cleaned same-origin relative path for target, or
// "/". The result is validated after path cleaning, because a browser
// resolves "/\\x" and "//x" as another host.
func SafeRedirect(target string) string {
	if target == "" || len(target) > 2048 || strings.ContainsAny(target, "\\\r\n\t") ||
		strings.Contains(strings.ToLower(target), "%5c") {
		return "/"
	}
	u, err := url.Parse(target)
	if err != nil || u.IsAbs() || u.Host != "" || u.User != nil || u.Opaque != "" || !strings.HasPrefix(u.Path, "/") {
		return "/"
	}
	u.Path = path.Clean(u.Path)
	u.RawPath = ""
	out := u.String()
	if !strings.HasPrefix(out, "/") || strings.HasPrefix(out, "//") {
		return "/"
	}
	return out
}

// redirect writes a 302 without http.Redirect's path cleaning, so that the
// validated location is exactly what the browser receives.
func redirect(w http.ResponseWriter, location string) {
	w.Header().Set("Location", location)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusFound)
}

func (a *Authenticator) seal(p pendingLogin) (string, error) {
	b, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, a.loginAEAD.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(a.loginAEAD.Seal(nonce, nonce, b, []byte(loginAAD))), nil
}

func (a *Authenticator) open(v string) (*pendingLogin, error) {
	raw, err := base64.RawURLEncoding.DecodeString(v)
	if err != nil || len(raw) < a.loginAEAD.NonceSize() {
		return nil, errors.New("malformed login cookie")
	}
	n := a.loginAEAD.NonceSize()
	b, err := a.loginAEAD.Open(nil, raw[:n], raw[n:], []byte(loginAAD))
	if err != nil {
		return nil, errors.New("invalid login cookie")
	}
	var p pendingLogin
	if err := json.Unmarshal(b, &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func (a *Authenticator) handleLogin(w http.ResponseWriter, r *http.Request) {
	target := SafeRedirect(r.URL.Query().Get("redirect"))
	if a.cfg.Mode == ModeDev {
		id, err := a.cfg.Mapping.Map(a.devClaims())
		if err != nil {
			http.Error(w, "dev identity rejected", http.StatusInternalServerError)
			return
		}
		a.endPrevious(r)
		sess, err := a.store.Create(*id, nil, a.now().Add(a.cfg.SessionMaxLifetime))
		if err != nil {
			a.signInRefused(r, id.Username, "session limit reached")
			http.Error(w, "too many sessions", http.StatusServiceUnavailable)
			return
		}
		a.sessionEvent("session-start", sess, "", r)
		a.setCookie(w, a.sessionCookieName(), sess.ID, 0)
		redirect(w, target)
		return
	}

	p := pendingLogin{
		State:    randomToken(32),
		Nonce:    randomToken(32),
		Verifier: oauth2.GenerateVerifier(),
		Redirect: target,
		Created:  a.now().Unix(),
	}
	sealed, err := a.seal(p)
	if err != nil {
		http.Error(w, "login failed", http.StatusInternalServerError)
		return
	}
	a.setCookie(w, a.loginCookieName(), sealed, int(loginTTL.Seconds()))
	redirect(w, a.oauth.AuthCodeURL(p.State, oidc.Nonce(p.Nonce), oauth2.S256ChallengeOption(p.Verifier)))
}

// endPrevious ends the session named by the request's cookie, if any, so a
// fresh login never leaves an older session usable.
func (a *Authenticator) endPrevious(r *http.Request) {
	if old, ok := a.sessionFrom(r); ok {
		a.store.Delete(old.ID, "signed in again")
	}
}

func (a *Authenticator) handleCallback(w http.ResponseWriter, r *http.Request) {
	if a.cfg.Mode != ModeOIDC {
		http.NotFound(w, r)
		return
	}
	q := r.URL.Query()
	state := q.Get("state")
	c, err := r.Cookie(a.loginCookieName())
	if state == "" || err != nil {
		a.signInRefused(r, "", "login state missing")
		http.Error(w, "login state missing; start the login again", http.StatusBadRequest)
		return
	}
	a.setCookie(w, a.loginCookieName(), "", -1)
	p, err := a.open(c.Value)
	if err != nil || subtle.ConstantTimeCompare([]byte(p.State), []byte(state)) != 1 {
		a.signInRefused(r, "", "login state mismatch")
		http.Error(w, "login state mismatch; start the login again", http.StatusBadRequest)
		return
	}
	if a.now().Sub(time.Unix(p.Created, 0)) > loginTTL {
		a.signInRefused(r, "", "login expired")
		http.Error(w, "login expired; start the login again", http.StatusBadRequest)
		return
	}
	if e := q.Get("error"); e != "" {
		a.log.Warn("identity provider returned an error", "error", e)
		a.signInRefused(r, "", "identity provider returned an error")
		http.Error(w, "the identity provider refused the login", http.StatusUnauthorized)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	tok, err := a.oauth.Exchange(a.idpContext(ctx), q.Get("code"), oauth2.VerifierOption(p.Verifier))
	if err != nil {
		a.log.Warn("code exchange failed", "error", err)
		a.signInRefused(r, "", "code exchange failed")
		http.Error(w, "login failed", http.StatusUnauthorized)
		return
	}
	id, idTokExp, err := a.verify(ctx, tok, p.Nonce)
	if err != nil {
		a.log.Warn("id token rejected", "error", err)
		e := Event{Action: "sign-in", Refused: true, Reason: "identity not accepted", Client: clientKey(r)}
		if id != nil {
			e.Subject = id.Subject
		}
		a.event(e)
		http.Error(w, "login failed", http.StatusUnauthorized)
		return
	}
	expires := a.now().Add(a.cfg.SessionMaxLifetime)
	if tok.RefreshToken == "" && idTokExp.Before(expires) {
		expires = idTokExp
	}
	a.endPrevious(r)
	sess, err := a.store.Create(*id, tok, expires)
	if err != nil {
		a.signInRefused(r, id.Username, "session limit reached")
		http.Error(w, "too many sessions", http.StatusServiceUnavailable)
		return
	}
	a.sessionEvent("session-start", sess, "", r)
	a.setCookie(w, a.sessionCookieName(), sess.ID, 0)
	redirect(w, SafeRedirect(p.Redirect))
}

// verify validates the ID token in tok. nonce is checked when non-empty
// (refresh responses carry no nonce). When only the mapping refuses a
// verified token, the identity returned with the error has just a subject.
func (a *Authenticator) verify(ctx context.Context, tok *oauth2.Token, nonce string) (*Identity, time.Time, error) {
	raw, ok := tok.Extra("id_token").(string)
	if !ok || raw == "" {
		return nil, time.Time{}, errors.New("no id_token in token response")
	}
	idt, err := a.verifier.Verify(ctx, raw)
	if err != nil {
		return nil, time.Time{}, err
	}
	if nonce != "" && subtle.ConstantTimeCompare([]byte(idt.Nonce), []byte(nonce)) != 1 {
		return nil, time.Time{}, errors.New("nonce mismatch")
	}
	claims := map[string]any{}
	if err := idt.Claims(&claims); err != nil {
		return nil, time.Time{}, err
	}
	id, err := a.cfg.Mapping.Map(claims)
	if err != nil {
		return &Identity{Subject: idt.Subject}, time.Time{}, err
	}
	return id, idt.Expiry, nil
}

func (a *Authenticator) handleLogout(w http.ResponseWriter, r *http.Request) {
	sess, ok := a.sessionFrom(r)
	if ok {
		if err := a.checkRequest(r, sess); err != nil {
			a.requestRefused(r, sess, err.Error())
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		a.store.Delete(sess.ID, "signed out")
	}
	a.setCookie(w, a.sessionCookieName(), "", -1)
	w.Header().Set("Content-Type", "application/json")
	resp := map[string]string{}
	if a.endSess != "" {
		u, err := url.Parse(a.endSess)
		if err == nil {
			v := u.Query()
			v.Set("client_id", a.cfg.ClientID)
			u.RawQuery = v.Encode()
			resp["endSessionUrl"] = u.String()
		}
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (a *Authenticator) sessionFrom(r *http.Request) (*Session, bool) {
	c, err := r.Cookie(a.sessionCookieName())
	if err != nil || c.Value == "" {
		return nil, false
	}
	return a.store.Get(c.Value)
}

// checkRequest enforces origin and CSRF rules for state-changing requests.
func (a *Authenticator) checkRequest(r *http.Request, sess *Session) error {
	if o := r.Header.Get("Origin"); o != "" && !a.originAllowed(o, r) {
		return errors.New("origin not allowed")
	}
	got := r.Header.Get(CSRFHeader)
	if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(sess.CSRFToken)) != 1 {
		return errors.New("missing or invalid CSRF token")
	}
	return nil
}

func (a *Authenticator) originAllowed(origin string, r *http.Request) bool {
	for _, o := range a.cfg.AllowedOrigins {
		if origin == o {
			return true
		}
	}
	return false
}

// refreshBackoff is how long a transient refresh failure is reused.
const refreshBackoff = 5 * time.Second

var (
	errSessionEnded       = errors.New("session ended")
	errRefreshUnavailable = errors.New("identity provider unavailable")
)

// refreshRejected reports whether the IdP definitively refused the refresh
// token (RFC 6749 section 5.2), as opposed to a transient failure.
func refreshRejected(err error) bool {
	var re *oauth2.RetrieveError
	if !errors.As(err, &re) {
		return false
	}
	switch re.ErrorCode {
	case "invalid_grant", "invalid_client", "unauthorized_client":
		return true
	}
	if re.ErrorCode == "" && re.Response != nil {
		return re.Response.StatusCode == http.StatusBadRequest || re.Response.StatusCode == http.StatusUnauthorized
	}
	return false
}

// refresh renews the session's tokens when the access token is close to
// expiry. A failed refresh ends the session, so revoking the user at the IdP
// revokes their Forge session.
func (a *Authenticator) refresh(ctx context.Context, sess *Session) (*Session, error) {
	tok := sess.Token()
	if a.cfg.Mode != ModeOIDC || tok == nil || tok.RefreshToken == "" {
		return sess, nil
	}
	if tok.Expiry.IsZero() || a.now().Add(30*time.Second).Before(tok.Expiry) {
		return sess, nil
	}
	sess.refreshMu.Lock()
	defer sess.refreshMu.Unlock()
	// Another request may have refreshed while this one waited.
	cur, ok := a.store.Get(sess.ID)
	if !ok {
		return nil, errSessionEnded
	}
	ct := cur.Token()
	if ct == nil || ct.RefreshToken == "" {
		return cur, nil
	}
	if !ct.Expiry.IsZero() && a.now().Add(30*time.Second).Before(ct.Expiry) {
		return cur, nil
	}
	transient := func() (*Session, error) {
		if a.now().Before(ct.Expiry) {
			return cur, nil
		}
		return nil, errRefreshUnavailable
	}
	if until, ok := a.refreshBackoff.Load(sess.ID); ok && a.now().Before(until.(time.Time)) {
		return transient()
	}
	// The refresh is detached from the request: a client aborting one RPC
	// must not end the session for every tab.
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	nt, err := a.oauth.TokenSource(a.idpContext(rctx), &oauth2.Token{RefreshToken: ct.RefreshToken}).Token()
	if err != nil {
		if refreshRejected(err) {
			a.store.Delete(sess.ID, "identity provider refused the refresh")
			return nil, errSessionEnded
		}
		// Transient failure (network, IdP 5xx): keep the session. Continue
		// while the access token is still valid, otherwise ask the client to
		// retry.
		a.log.Warn("token refresh failed; will retry", "user", sess.Identity.Username, "error", err)
		now := a.now()
		a.refreshBackoff.Range(func(k, v any) bool { // drop stale entries
			if now.After(v.(time.Time)) {
				a.refreshBackoff.Delete(k)
			}
			return true
		})
		a.refreshBackoff.Store(sess.ID, now.Add(refreshBackoff))
		return transient()
	}
	a.refreshBackoff.Delete(sess.ID)
	ident := cur.Identity
	if _, ok := nt.Extra("id_token").(string); ok {
		id, _, err := a.verify(rctx, nt, "")
		if err != nil {
			a.log.Warn("id token rejected at refresh", "user", cur.Identity.Username, "error", err)
			a.store.Delete(sess.ID, "identity not accepted at refresh")
			return nil, errSessionEnded
		}
		if id.Username != cur.Identity.Username {
			a.store.Delete(sess.ID, "identity changed at refresh")
			return nil, errSessionEnded
		}
		ident = *id
	}
	if nt.RefreshToken == "" {
		nt.RefreshToken = ct.RefreshToken
	}
	expires := cur.CreatedAt.Add(a.cfg.SessionMaxLifetime)
	a.store.Update(sess.ID, ident, nt, expires)
	out, ok := a.store.Get(sess.ID)
	if !ok {
		return nil, errSessionEnded
	}
	if !slices.Equal(slices.Sorted(slices.Values(out.Identity.Groups)), slices.Sorted(slices.Values(cur.Identity.Groups))) {
		a.sessionEvent("session-change", out, "groups changed at the identity provider", nil)
	}
	return out, nil
}

type sessionKey struct{}

// SessionFrom returns the session attached by Middleware.
func SessionFrom(ctx context.Context) *Session {
	s, _ := ctx.Value(sessionKey{}).(*Session)
	return s
}

// Middleware authenticates RPC requests. Requests without a valid session
// receive 401; requests failing origin or CSRF checks receive 403. Identity
// headers supplied by the client are never consulted.
func (a *Authenticator) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sess, ok := a.sessionFrom(r)
		if !ok {
			writeConnectError(w, http.StatusUnauthorized, "unauthenticated", "no valid session")
			return
		}
		if err := a.checkRequest(r, sess); err != nil {
			a.requestRefused(r, sess, err.Error())
			writeConnectError(w, http.StatusForbidden, "permission_denied", err.Error())
			return
		}
		if err := a.checkLocal(sess); err != nil {
			writeConnectError(w, http.StatusUnauthorized, "unauthenticated", "session ended")
			return
		}
		sess, err := a.refresh(r.Context(), sess)
		if errors.Is(err, errRefreshUnavailable) {
			writeConnectError(w, http.StatusServiceUnavailable, "unavailable", err.Error())
			return
		}
		if err != nil {
			writeConnectError(w, http.StatusUnauthorized, "unauthenticated", "session ended")
			return
		}
		if r.Header.Get(ActivityHeader) != "" {
			a.store.Touch(sess.ID)
		}
		// Long-lived requests (watch streams) end when the session ends.
		reqCtx, cancel := context.WithCancel(r.Context())
		defer cancel()
		done := sess.done
		go func() {
			select {
			case <-done:
				cancel()
			case <-reqCtx.Done():
			}
		}()
		ctx := WithIdentity(reqCtx, &sess.Identity)
		ctx = context.WithValue(ctx, sessionKey{}, sess)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// SessionInfo returns a session's identity and CSRF token without requiring
// the CSRF header, so a freshly loaded page can bootstrap. It still applies
// the origin check.
func (a *Authenticator) SessionInfoHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if o := r.Header.Get("Origin"); o != "" && !a.originAllowed(o, r) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		sess, ok := a.sessionFrom(r)
		if ok && a.checkLocal(sess) != nil {
			ok = false
		}
		if ok {
			var err error
			sess, err = a.refresh(r.Context(), sess)
			if errors.Is(err, errRefreshUnavailable) {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
			ok = err == nil
		}
		if ok {
			a.store.Touch(sess.ID) // loading the page is user activity
		}
		w.Header().Set("Content-Type", "application/json")
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"authenticated": false, "mode": a.cfg.Mode})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"authenticated": true,
			"mode":          a.cfg.Mode,
			"username":      sess.Identity.Username,
			"groups":        sess.Identity.Groups,
			"displayName":   sess.Identity.DisplayName,
			"email":         sess.Identity.Email,
			"expiresAt":     sess.ExpiresAt.Unix(),
			"csrfToken":     sess.CSRFToken,
		})
	})
}

func writeConnectError(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": msg})
}

// idpContext makes the oauth2 package use the IdP client.
func (a *Authenticator) idpContext(ctx context.Context) context.Context {
	if a.idp == nil {
		return ctx
	}
	return context.WithValue(ctx, oauth2.HTTPClient, a.idp)
}

// tokenAuthStyle picks how the client authenticates at the token endpoint.
// The oauth2 default (auto-detect) retries a failed request with the other
// style, which sends a single-use authorization code, and the client secret,
// twice; the style is therefore fixed up front. A public client (no secret)
// sends client_id in the form, never an Authorization header. In "auto" mode
// a confidential client follows the provider's discovery document; operators
// whose client is registered for a specific method set it explicitly.
func tokenAuthStyle(method, secret string, supported []string) (oauth2.AuthStyle, error) {
	switch method {
	case "", "auto":
	case "basic":
		if secret == "" {
			return 0, errors.New("token auth method basic requires a client secret")
		}
		return oauth2.AuthStyleInHeader, nil
	case "post":
		return oauth2.AuthStyleInParams, nil
	default:
		return 0, fmt.Errorf("unknown token auth method %q (want auto, basic or post)", method)
	}
	if secret == "" {
		return oauth2.AuthStyleInParams, nil
	}
	post := false
	for _, m := range supported {
		switch m {
		case "client_secret_basic":
			return oauth2.AuthStyleInHeader, nil
		case "client_secret_post":
			post = true
		}
	}
	if post {
		return oauth2.AuthStyleInParams, nil
	}
	// OpenID Connect Discovery: the default is client_secret_basic.
	return oauth2.AuthStyleInHeader, nil
}
