// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package auth implements the gateway's backend-for-frontend session layer:
// OIDC authorization code flow with PKCE, server-side sessions, CSRF and
// origin enforcement, and the mapping from verified identity claims to the
// Kubernetes identity the gateway impersonates.
package auth

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode"
)

// Identity is the Kubernetes identity a session acts as. It is derived only
// from verified ID token claims (or the explicit development identity) and
// the gateway's mapping configuration, never from request data.
type Identity struct {
	// Username as presented to Kubernetes, prefix included.
	Username string
	// Groups as presented to Kubernetes, prefix included.
	Groups []string
	// Display attributes, never used for authorization.
	DisplayName string
	Email       string
	// Subject is the IdP subject, used for audit records.
	Subject string
	// Credential fingerprints a local account's password hash (ADR-0011),
	// so a password change ends the session. Empty for OIDC. Never sent to
	// the browser.
	Credential string
}

type identityKey struct{}

// WithIdentity returns a context carrying id.
func WithIdentity(ctx context.Context, id *Identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

// IdentityFrom returns the identity in ctx, or nil.
func IdentityFrom(ctx context.Context) *Identity {
	id, _ := ctx.Value(identityKey{}).(*Identity)
	return id
}

// Mapping converts IdP claims into a Kubernetes identity.
type Mapping struct {
	UsernameClaim  string
	UsernamePrefix string
	GroupsClaim    string
	GroupsPrefix   string
	// AllowedGroups, when non-empty, restricts which IdP groups are passed
	// through (compared before prefixing). Other groups are dropped.
	AllowedGroups []string
	// RequireVerifiedEmail rejects tokens whose email_verified claim is not
	// true when the username claim is "email".
	RequireVerifiedEmail bool
}

// ErrIdentityRejected is returned when claims cannot be mapped to an
// acceptable Kubernetes identity.
var ErrIdentityRejected = errors.New("identity rejected")

// Reserved reports whether a Kubernetes user or group name must never be
// impersonated through Forge: names of the system, and names that would not
// arrive as they are. HTTP drops white space around a header value, which
// would turn " system:masters" into the real thing.
func Reserved(name string) bool {
	return name == "" || strings.HasPrefix(name, "system:") ||
		strings.TrimSpace(name) != name || strings.ContainsFunc(name, unicode.IsControl)
}

// Validate checks the mapping configuration.
func (m Mapping) Validate() error {
	if m.UsernameClaim == "" {
		return errors.New("username claim must be set")
	}
	// Without a prefix, IdP names become real Kubernetes subjects, such as
	// kubeadm:cluster-admins, which the gateway may impersonate.
	if m.UsernamePrefix == "" || m.GroupsPrefix == "" {
		return errors.New("username and groups prefixes must be set")
	}
	if strings.HasPrefix(m.UsernamePrefix, "system:") || strings.HasPrefix(m.GroupsPrefix, "system:") {
		return errors.New("username and groups prefixes must not start with system")
	}
	return nil
}

// Map derives an Identity from verified claims.
func (m Mapping) Map(claims map[string]any) (*Identity, error) {
	raw, ok := claims[m.UsernameClaim].(string)
	if !ok || strings.TrimSpace(raw) == "" {
		return nil, fmt.Errorf("%w: claim %q missing or not a string", ErrIdentityRejected, m.UsernameClaim)
	}
	if m.UsernameClaim == "email" && m.RequireVerifiedEmail {
		if v, _ := claims["email_verified"].(bool); !v {
			return nil, fmt.Errorf("%w: email not verified", ErrIdentityRejected)
		}
	}
	username := m.UsernamePrefix + raw
	if Reserved(username) {
		return nil, fmt.Errorf("%w: reserved username", ErrIdentityRejected)
	}

	id := &Identity{Username: username}
	id.Subject, _ = claims["sub"].(string)
	id.Email, _ = claims["email"].(string)
	if n, ok := claims["name"].(string); ok {
		id.DisplayName = n
	} else if n, ok := claims["preferred_username"].(string); ok {
		id.DisplayName = n
	}

	allowed := map[string]bool{}
	for _, g := range m.AllowedGroups {
		allowed[g] = true
	}
	seen := map[string]bool{}
	for _, g := range claimStrings(claims[m.GroupsClaim]) {
		if len(allowed) > 0 && !allowed[g] {
			continue
		}
		k := m.GroupsPrefix + g
		if Reserved(k) || seen[k] {
			continue
		}
		seen[k] = true
		id.Groups = append(id.Groups, k)
	}
	return id, nil
}

func claimStrings(v any) []string {
	switch t := v.(type) {
	case []any:
		out := make([]string, 0, len(t))
		for _, e := range t {
			if s, ok := e.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	case []string:
		return t
	case string:
		if t == "" {
			return nil
		}
		return []string{t}
	}
	return nil
}
