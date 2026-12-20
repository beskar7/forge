// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/beskar7/forge/gateway/internal/localaccounts"
)

// ModeLocal authenticates against operator-managed local accounts
// (ADR-0011).
const ModeLocal Mode = "local"

// LoginHeader must be sent with local logins. A cross-site page cannot set
// it without a CORS preflight, which the gateway never grants.
const LoginHeader = "X-Forge-Login"

// localSubjectPrefix marks the Identity.Subject of local sessions.
const localSubjectPrefix = "local:"

// maxConcurrentVerifies bounds Argon2id verifications in flight: each uses
// about 64 MiB, so unbounded concurrent logins could exhaust memory.
const maxConcurrentVerifies = 2

// LocalAccounts is the account source for ModeLocal.
type LocalAccounts interface {
	Authenticate(username, password string) *localaccounts.Account
	Lookup(username string) *localaccounts.Account
}

// localIdentity maps an account to the identity presented to Kubernetes,
// with the same prefixes as OIDC claims.
func (a *Authenticator) localIdentity(acct *localaccounts.Account) Identity {
	m := a.cfg.Mapping
	id := Identity{
		Username:    m.UsernamePrefix + acct.Username,
		Subject:     localSubjectPrefix + acct.Username,
		DisplayName: acct.DisplayName,
		Email:       acct.Email,
		Credential:  acct.Fingerprint(),
	}
	for _, g := range acct.Groups {
		if len(m.AllowedGroups) > 0 && !slices.Contains(m.AllowedGroups, g) {
			continue
		}
		k := m.GroupsPrefix + g
		if !Reserved(k) && !slices.Contains(id.Groups, k) {
			id.Groups = append(id.Groups, k)
		}
	}
	return id
}

// localAccountValid reports whether a local session's account still exists,
// is enabled, has the same password and maps to the same identity. Any
// change ends the session.
func (a *Authenticator) localAccountValid(sess *Session) bool {
	name, ok := strings.CutPrefix(sess.Identity.Subject, localSubjectPrefix)
	if !ok {
		return false
	}
	return a.AccountMatches(&sess.Identity, a.cfg.Accounts.Lookup(name))
}

// AccountMatches reports whether acct is enabled and would sign in as id now:
// same name, password and groups.
func (a *Authenticator) AccountMatches(id *Identity, acct *localaccounts.Account) bool {
	if id == nil || acct == nil || acct.Disabled {
		return false
	}
	want := a.localIdentity(acct)
	// The order of groups means nothing.
	set := func(g []string) []string { return slices.Compact(slices.Sorted(slices.Values(g))) }
	return want.Username == id.Username && want.Credential == id.Credential && slices.Equal(set(want.Groups), set(id.Groups))
}

const accountChanged = "account removed, disabled or changed"

// checkLocal ends a local session whose account changed. It is a no-op in
// other modes.
func (a *Authenticator) checkLocal(sess *Session) error {
	if a.cfg.Mode != ModeLocal || a.localAccountValid(sess) {
		return nil
	}
	a.store.Delete(sess.ID, accountChanged)
	return errSessionEnded
}

// AccountsChanged ends every local session whose account was removed,
// disabled or changed, cancelling its open requests and watch streams.
func (a *Authenticator) AccountsChanged() {
	if a.cfg.Mode != ModeLocal {
		return
	}
	n := a.store.DeleteWhere(func(s *Session) bool { return !a.localAccountValid(s) }, accountChanged)
	a.log.Info("local accounts changed", "sessionsEnded", n)
}

type localLoginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (a *Authenticator) handleLocalLogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	// Login CSRF: an allowed Origin and the custom header are both required.
	if o := r.Header.Get("Origin"); o == "" || !a.originAllowed(o, r) || r.Header.Get(LoginHeader) != "1" {
		a.signInRefused(r, "", "origin or login header not allowed")
		writeConnectError(w, http.StatusForbidden, "permission_denied", "login request not allowed")
		return
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		writeConnectError(w, http.StatusBadRequest, "invalid_argument", "expected application/json")
		return
	}
	var req localLoginRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 4096))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || req.Username == "" || req.Password == "" || len(req.Password) > 1024 {
		writeConnectError(w, http.StatusBadRequest, "invalid_argument", "username and password are required")
		return
	}
	username := strings.ToLower(strings.TrimSpace(req.Username))
	client := clientKey(r)
	logName := username
	if !localaccounts.ValidName(username) {
		logName = "(invalid)"
	}
	refuse := func(reason string) {
		a.log.Warn("local login refused", "user", logName, "reason", reason, "client", client)
		a.signInRefused(r, logName, reason)
		writeConnectError(w, http.StatusUnauthorized, "unauthenticated", "sign-in failed")
	}
	// A name no account can have is refused before any limiter state or
	// password check, which bounds memory and reveals nothing.
	if !localaccounts.ValidName(username) {
		refuse("invalid username")
		return
	}
	attempt, ok := a.limiter.Begin(username, client, a.cfg.Accounts.Lookup(username) != nil)
	if !ok {
		refuse("rate limited or locked")
		return
	}
	acct, err := a.verifyLocal(r.Context(), username, req.Password)
	if err != nil {
		attempt.Release()
		refuse("busy")
		return
	}
	if acct == nil {
		if attempt.Done(false) {
			a.log.Warn("local account locked", "user", logName, "for", a.limiter.UserWindow.String(), "client", client)
			a.signInRefused(r, logName, "too many attempts; account locked for "+a.limiter.UserWindow.String())
		}
		refuse("invalid credentials")
		return
	}
	attempt.Done(true)

	a.endPrevious(r)
	sess, err := a.store.Create(a.localIdentity(acct), nil, a.now().Add(a.cfg.SessionMaxLifetime))
	if err != nil {
		a.signInRefused(r, logName, "session limit reached")
		writeConnectError(w, http.StatusServiceUnavailable, "unavailable", "too many sessions")
		return
	}
	a.sessionEvent("session-start", sess, "", r)
	a.setCookie(w, a.sessionCookieName(), sess.ID, 0)
	w.WriteHeader(http.StatusNoContent)
}

var errBusy = errors.New("too many concurrent logins")

// verifyLocal runs the password check under the concurrency bound.
func (a *Authenticator) verifyLocal(ctx context.Context, username, password string) (*localaccounts.Account, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	select {
	case a.verifySem <- struct{}{}:
	case <-ctx.Done():
		return nil, errBusy
	}
	defer func() { <-a.verifySem }()
	return a.cfg.Accounts.Authenticate(username, password), nil
}

// clientKey identifies the client for the per-address limit. Behind the
// frontend proxy and an ingress, RemoteAddr is a proxy, so the forwarded
// chain is included. It is not trustworthy (a client can prepend entries),
// so the address limit is best-effort; the per-username lockout is the
// control against guessing (ADR-0011).
func clientKey(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	xff := r.Header.Get("X-Forwarded-For")
	if len(xff) > 256 {
		xff = xff[len(xff)-256:]
	}
	if xff == "" {
		return host
	}
	return xff + "|" + host
}
