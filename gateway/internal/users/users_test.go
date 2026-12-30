// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package users

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/auth"
)

func testService(accounts bool) *Service {
	cfg := Config{
		ProfilePrefix:       "forge",
		Beskar7Namespace:    "capb7-system",
		ComponentNamespaces: []string{"capi-system", "capb7-system"},
		UsernamePrefix:      "forge:",
		GroupsPrefix:        "oidc:",
	}
	if accounts {
		cfg.LocalAccounts, cfg.AccountsNamespace, cfg.AccountsSecret, cfg.AccountsKey = true, "forge", "forge-accounts", "accounts.yaml"
	}
	return NewService(nil, nil, cfg)
}

func TestProfiles(t *testing.T) {
	s := testService(false)
	names := map[string]profile{}
	for _, p := range s.profiles() {
		names[p.name] = p
	}
	if _, ok := names["accounts"]; ok {
		t.Fatal("accounts offered without local accounts")
	}
	if c := names["components"].fixed; strings.Join(c, ",") != "capb7-system,capi-system" {
		t.Fatalf("components namespaces: %v", c)
	}
	if _, ok := testService(true).match(rbacv1.RoleRef{Kind: "Role", Name: "forge-accounts"}); !ok {
		t.Fatal("accounts binding not matched")
	}
}

// The logs profile is shown with who has it, but only the chart gives it.
func TestLogsProfileIsNotGranted(t *testing.T) {
	s := testService(true)
	p, ok := s.match(rbacv1.RoleRef{Kind: "Role", Name: "forge-logs"})
	if !ok || !s.protoProfile(p).ChartOnly || strings.Join(p.fixed, ",") != "capb7-system,capi-system" {
		t.Fatalf("profile: %+v, %v", p, ok)
	}
	for _, dry := range []bool{false, true} {
		_, err := s.GrantAccess(t.Context(), connect.NewRequest(&forgev1.GrantAccessRequest{Profile: "logs", DryRun: dry,
			Subject: &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_USER, Name: "x"}}))
		if connect.CodeOf(err) != connect.CodeInvalidArgument || !strings.Contains(err.Error(), "rbacProfiles.bindings.logs") {
			t.Errorf("dry run %v: %v", dry, err)
		}
	}
}

func TestMatch(t *testing.T) {
	s := testService(true)
	for _, c := range []struct {
		kind, name, ns string
		want           string
	}{
		{"ClusterRole", "forge-viewer", "", "viewer"},
		{"ClusterRole", "forge-viewer", "team-a", "viewer"},
		{"ClusterRole", "forge-metrics", "", "metrics"},
		{"ClusterRole", "forge-metrics", "team-a", ""},
		{"Role", "forge-configuration", "capb7-system", "configuration"},
		{"Role", "forge-configuration", "team-a", ""},
		{"ClusterRole", "forge-components", "capi-system", "components"},
		// Cluster-wide would give more than the profile means.
		{"ClusterRole", "forge-components", "", ""},
		{"Role", "forge-viewer", "team-a", ""},
		{"ClusterRole", "other-viewer", "", ""},
	} {
		p, ok := s.match(rbacv1.RoleRef{Kind: c.kind, Name: c.name})
		got := ""
		if ok && p.inScope(c.ns) {
			got = p.name
		}
		if got != c.want {
			t.Errorf("%s %s in %q: got %q, want %q", c.kind, c.name, c.ns, got, c.want)
		}
	}
}

func TestGrantOf(t *testing.T) {
	s := testService(true)
	user := rbacv1.Subject{Kind: rbacv1.UserKind, Name: "forge:alice"}
	viewer := rbacv1.RoleRef{Kind: "ClusterRole", Name: "forge-viewer"}
	id := grantID("viewer", rbacv1.UserKind, "forge:alice", "team-a")
	meta := func(name, ns, label string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: name, Namespace: ns, Labels: map[string]string{GrantLabel: label}}
	}
	if got, ok := s.grantOf(meta("forge-viewer-"+id, "team-a", id), viewer, []rbacv1.Subject{user}); !ok || got != id {
		t.Fatalf("a real grant: %q %v", got, ok)
	}
	cfgID := grantID("components", rbacv1.UserKind, "forge:alice", "")
	if _, ok := s.grantOf(meta("forge-components-"+cfgID, "capi-system", cfgID), rbacv1.RoleRef{Kind: "ClusterRole", Name: "forge-components"}, []rbacv1.Subject{user}); !ok {
		t.Fatal("a grant in a fixed namespace")
	}
	for name, c := range map[string]struct {
		m    metav1.ObjectMeta
		ref  rbacv1.RoleRef
		subs []rbacv1.Subject
	}{
		// A label copied onto another binding.
		"other subject":    {meta("forge-viewer-"+id, "team-a", id), viewer, []rbacv1.Subject{{Kind: rbacv1.UserKind, Name: "forge:mallory"}}},
		"other role":       {meta("forge-viewer-"+id, "team-a", id), rbacv1.RoleRef{Kind: "ClusterRole", Name: "forge-operator"}, []rbacv1.Subject{user}},
		"other namespace":  {meta("forge-viewer-"+id, "team-b", id), viewer, []rbacv1.Subject{user}},
		"other name":       {meta("x", "team-a", id), viewer, []rbacv1.Subject{user}},
		"two subjects":     {meta("forge-viewer-"+id, "team-a", id), viewer, []rbacv1.Subject{user, {Kind: rbacv1.GroupKind, Name: "forge:ops"}}},
		"not an ID":        {meta("forge-viewer-../x", "team-a", "../x"), viewer, []rbacv1.Subject{user}},
		"service account":  {meta("forge-viewer-"+id, "team-a", id), viewer, []rbacv1.Subject{{Kind: rbacv1.ServiceAccountKind, Name: "forge:alice"}}},
		"not a Forge role": {meta("forge-viewer-"+id, "team-a", id), rbacv1.RoleRef{Kind: "ClusterRole", Name: "admin"}, []rbacv1.Subject{user}},
	} {
		if _, ok := s.grantOf(c.m, c.ref, c.subs); ok {
			t.Errorf("%s: taken for a Forge grant", name)
		}
	}
	if managedBy(metav1.ObjectMeta{Labels: map[string]string{"app.kubernetes.io/managed-by": "Helm"}}, false) != "helm" ||
		managedBy(metav1.ObjectMeta{}, false) != "other" || managedBy(metav1.ObjectMeta{}, true) != "forge" {
		t.Fatal("managedBy")
	}
}

func TestSubjectPrefixes(t *testing.T) {
	s := testService(false)
	u, _ := s.subject(rbacv1.Subject{Kind: rbacv1.UserKind, Name: "forge:alice"})
	g, _ := s.subject(rbacv1.Subject{Kind: rbacv1.GroupKind, Name: "oidc:ops"})
	if u.Name != "alice" || u.KubernetesName != "forge:alice" || g.Name != "ops" {
		t.Fatalf("got %v %v", u, g)
	}
	sa, _ := s.subject(rbacv1.Subject{Kind: rbacv1.ServiceAccountKind, Namespace: "ns", Name: "x"})
	if sa.KubernetesName != "system:serviceaccount:ns:x" {
		t.Fatalf("service account: %v", sa)
	}
}

func TestValidation(t *testing.T) {
	ok := &forgev1.LocalAccount{Username: "alice", Groups: []string{"ops"}, Email: "a@example.com"}
	if err := validAccount(ok); err != nil {
		t.Fatal(err)
	}
	for _, a := range []*forgev1.LocalAccount{
		nil,
		{Username: "Alice"},
		{Username: "alice", Groups: []string{"has space"}},
		{Username: "alice", DisplayName: "line\nbreak"},
		{Username: "alice", Email: strings.Repeat("x", maxText+1)},
	} {
		if err := validAccount(a); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Errorf("%v: %v", a, err)
		}
	}
	if validPassword("short") == nil || validPassword(strings.Repeat("x", maxPassword+1)) == nil || validPassword("twelve chars") != nil {
		t.Fatal("password limits")
	}
	for _, n := range []string{"", "a b", "tab\t", strings.Repeat("x", maxSubject+1)} {
		if validSubjectName(n) == nil {
			t.Errorf("subject %q accepted", n)
		}
	}
	if validSubjectName("alice@example.com") != nil {
		t.Fatal("email subject refused")
	}
}

func TestSelf(t *testing.T) {
	s := testService(true)
	ctx := auth.WithIdentity(context.Background(), &auth.Identity{Username: "forge:alice"})
	if got := s.self(ctx); got != "alice" {
		t.Fatalf("self = %q", got)
	}
	ctx = auth.WithIdentity(context.Background(), &auth.Identity{Username: "other:alice"})
	if got := s.self(ctx); got != "" {
		t.Fatalf("self with another prefix = %q", got)
	}
}

func TestSecretErrorHidesMessages(t *testing.T) {
	gr := schema.GroupResource{Resource: "secrets"}
	err := secretError(apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, "x", nil))
	if connect.CodeOf(err) != connect.CodeInvalidArgument || strings.Contains(err.Error(), "x") && strings.Contains(err.Error(), "Secret \"x\"") {
		t.Fatalf("invalid: %v", err)
	}
	if connect.CodeOf(secretError(apierrors.NewConflict(gr, "x", nil))) != connect.CodeAborted {
		t.Fatal("conflict")
	}
	if connect.CodeOf(secretError(apierrors.NewForbidden(gr, "x", nil))) != connect.CodePermissionDenied {
		t.Fatal("forbidden")
	}
	if connect.CodeOf(secretError(apierrors.NewNotFound(gr, "x"))) != connect.CodeFailedPrecondition {
		t.Fatal("not found")
	}
}

func TestNotConfigured(t *testing.T) {
	s := NewService(nil, nil, Config{})
	if _, err := s.readAccounts(context.Background(), nil); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("accounts: %v", err)
	}
	if _, err := s.ListAccess(context.Background(), connect.NewRequest(&forgev1.ListAccessRequest{})); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("access: %v", err)
	}
}
