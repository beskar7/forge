// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

//go:build integration

package integration

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/localaccounts"
	"github.com/beskar7/forge/gateway/internal/users"
)

const (
	accountsSecret = "forge-um-accounts"
	profilePrefix  = "forge-um"
	userAdmins     = "forge:user-admins"
	// The user admin signs in as the local account "alice".
	alice = "forge:alice"
)

var usersConfig = users.Config{
	LocalAccounts:     true,
	AccountsNamespace: nsA,
	AccountsSecret:    accountsSecret,
	AccountsKey:       "accounts.yaml",
	ProfilePrefix:     profilePrefix,
	Beskar7Namespace:  nsB,
	// components is bound in both.
	ComponentNamespaces: []string{nsA},
	UsernamePrefix:      "forge:",
	GroupsPrefix:        "forge:",
	// Sessions are the auth package's; here a caller needs an enabled account.
	AccountMatches: func(_ *auth.Identity, a *localaccounts.Account) bool { return !a.Disabled },
}

var (
	userAdmin = []string{userAdmins}
	// fixtureHash is the password hash the fixture accounts start with.
	fixtureHash string
)

// usersFixtures installs the account Secret and stand-ins for the chart's
// profiles: viewer and operator ClusterRoles, the configuration Role, and
// the accounts and access profiles bound to the user admins. The access
// profile may bind viewer and configuration but not operator.
func usersFixtures(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	cs, err := kubernetes.NewForConfig(admin)
	if err != nil {
		t.Fatal(err)
	}
	hash, err := localaccounts.HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	fixtureHash = hash
	file := "accounts:\n" +
		"  - username: alice\n    passwordHash: " + hash + "\n    groups: [user-admins]\n" +
		"  - username: bob\n    passwordHash: " + hash + "\n    groups: [viewers]\n"
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = cs.CoreV1().Secrets(nsA).Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: accountsSecret},
		Data:       map[string][]byte{"accounts.yaml": []byte(file), "other": []byte("kept")},
	}, metav1.CreateOptions{})
	must(err)
	read := []rbacv1.PolicyRule{{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, Resources: []string{"physicalhosts"}, Verbs: []string{"get", "list"}}}
	for _, name := range []string{"viewer", "operator"} {
		_, err = cs.RbacV1().ClusterRoles().Create(ctx, &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: profilePrefix + "-" + name}, Rules: read}, metav1.CreateOptions{})
		must(err)
	}
	_, err = cs.RbacV1().ClusterRoles().Create(ctx, &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: profilePrefix + "-components"},
		Rules: []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}}}}, metav1.CreateOptions{})
	must(err)
	_, err = cs.RbacV1().Roles(nsB).Create(ctx, &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: profilePrefix + "-configuration"},
		Rules: []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}}}}, metav1.CreateOptions{})
	must(err)
	_, err = cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: profilePrefix + "-accounts"},
		Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{accountsSecret}, Verbs: []string{"get", "update"}}}}, metav1.CreateOptions{})
	must(err)
	_, err = cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "forge-um-user-admins-accounts"},
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: profilePrefix + "-accounts"},
		Subjects: []rbacv1.Subject{{APIGroup: rbacv1.GroupName, Kind: rbacv1.GroupKind, Name: userAdmins}}}, metav1.CreateOptions{})
	must(err)
	_, err = cs.RbacV1().ClusterRoles().Create(ctx, &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: profilePrefix + "-access"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{rbacv1.GroupName}, Resources: []string{"clusterrolebindings", "rolebindings"}, Verbs: []string{"get", "list", "watch", "create", "delete"}},
			{APIGroups: []string{rbacv1.GroupName}, Resources: []string{"clusterroles", "roles"}, Verbs: []string{"bind"},
				ResourceNames: []string{profilePrefix + "-viewer", profilePrefix + "-configuration", profilePrefix + "-components"}},
		}}, metav1.CreateOptions{})
	must(err)
	_, err = cs.RbacV1().ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "forge-um-user-admins-access"},
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: profilePrefix + "-access"},
		Subjects: []rbacv1.Subject{{APIGroup: rbacv1.GroupName, Kind: rbacv1.GroupKind, Name: userAdmins}}}, metav1.CreateOptions{})
	must(err)
	waitAllowed(t, userAdmins, nsA, "update", "", "secrets", "", accountsSecret)
	waitAllowed(t, userAdmins, "", "create", rbacv1.GroupName, "clusterrolebindings", "", "")
}

func code(err error) connect.Code { return connect.CodeOf(err) }

func TestUserManagement(t *testing.T) {
	usersFixtures(t)
	ctx := context.Background()

	t.Run("status follows the user's RBAC", func(t *testing.T) {
		res, err := um.GetUserManagementStatus(ctx, as(alice, userAdmin, &forgev1.GetUserManagementStatusRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		if !res.Msg.Accounts.Allowed || !res.Msg.Access.Allowed {
			t.Fatalf("user admin: %v", res.Msg)
		}
		res, err = um.GetUserManagementStatus(ctx, as("forge:bob", viewer, &forgev1.GetUserManagementStatusRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		if res.Msg.Accounts.Allowed || res.Msg.Access.Allowed || !res.Msg.Accounts.Available || res.Msg.Accounts.Reason == "" {
			t.Fatalf("viewer: %v", res.Msg)
		}
	})

	t.Run("a viewer cannot read the accounts", func(t *testing.T) {
		_, err := um.ListLocalAccounts(ctx, as("forge:bob", viewer, &forgev1.ListLocalAccountsRequest{}))
		if code(err) != connect.CodePermissionDenied {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("accounts", func(t *testing.T) {
		list := func() *forgev1.ListLocalAccountsResponse {
			t.Helper()
			res, err := um.ListLocalAccounts(ctx, as(alice, userAdmin, &forgev1.ListLocalAccountsRequest{}))
			if err != nil {
				t.Fatal(err)
			}
			return res.Msg
		}
		l := list()
		if len(l.Accounts) != 2 || l.Accounts[0].Username != "alice" || l.ResourceVersion == "" {
			t.Fatalf("list: %v", l)
		}
		if strings.Contains(l.String(), "argon2") {
			t.Fatal("the list carries a password hash")
		}
		stale := l.ResourceVersion

		created, err := um.CreateLocalAccount(ctx, as(alice, userAdmin, &forgev1.CreateLocalAccountRequest{
			Account:  &forgev1.LocalAccount{Username: "carol", DisplayName: "Carol", Groups: []string{"viewers", "viewers"}},
			Password: "another long password", ResourceVersion: stale,
		}))
		if err != nil {
			t.Fatal(err)
		}
		// A change based on what was read before is refused.
		_, err = um.DeleteLocalAccount(ctx, as(alice, userAdmin, &forgev1.DeleteLocalAccountRequest{Username: "bob", ResourceVersion: stale}))
		if code(err) != connect.CodeAborted {
			t.Fatalf("stale delete: %v", err)
		}
		rv := created.Msg.ResourceVersion
		_, err = um.CreateLocalAccount(ctx, as(alice, userAdmin, &forgev1.CreateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: "carol"}, Password: "another long password", ResourceVersion: rv}))
		if code(err) != connect.CodeAlreadyExists {
			t.Fatalf("duplicate: %v", err)
		}
		_, err = um.CreateLocalAccount(ctx, as(alice, userAdmin, &forgev1.CreateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: "dave"}, Password: "short", ResourceVersion: rv}))
		if code(err) != connect.CodeInvalidArgument {
			t.Fatalf("short password: %v", err)
		}

		// The signed-in account cannot be disabled or deleted.
		_, err = um.UpdateLocalAccount(ctx, as(alice, userAdmin, &forgev1.UpdateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: "alice", Groups: []string{"user-admins"}, Disabled: true}, ResourceVersion: rv}))
		if code(err) != connect.CodeFailedPrecondition {
			t.Fatalf("disable self: %v", err)
		}
		_, err = um.DeleteLocalAccount(ctx, as(alice, userAdmin, &forgev1.DeleteLocalAccountRequest{Username: "alice", ResourceVersion: rv}))
		if code(err) != connect.CodeFailedPrecondition {
			t.Fatalf("delete self: %v", err)
		}

		up, err := um.UpdateLocalAccount(ctx, as(alice, userAdmin, &forgev1.UpdateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: "bob", Email: "bob@example.com", Groups: []string{"operators"}, Disabled: true}, ResourceVersion: rv}))
		if err != nil {
			t.Fatal(err)
		}
		pw, err := um.SetLocalAccountPassword(ctx, as(alice, userAdmin, &forgev1.SetLocalAccountPasswordRequest{
			Username: "carol", Password: "a fresh long password", ResourceVersion: up.Msg.ResourceVersion}))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := um.DeleteLocalAccount(ctx, as(alice, userAdmin, &forgev1.DeleteLocalAccountRequest{Username: "carol", ResourceVersion: pw.Msg.ResourceVersion})); err != nil {
			t.Fatal(err)
		}

		l = list()
		if len(l.Accounts) != 2 || !l.Accounts[1].Disabled || l.Accounts[1].Groups[0] != "operators" {
			t.Fatalf("after changes: %v", l)
		}
		// What was written parses, and the hashes not changed are kept as they were.
		cs, err := kubernetes.NewForConfig(admin)
		if err != nil {
			t.Fatal(err)
		}
		sec, err := cs.CoreV1().Secrets(nsA).Get(ctx, accountsSecret, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		accts, err := localaccounts.Parse(sec.Data["accounts.yaml"])
		if err != nil {
			t.Fatal(err)
		}
		if accts["alice"].PasswordHash != fixtureHash || accts["bob"].PasswordHash != fixtureHash {
			t.Fatal("an unchanged password hash was rewritten")
		}
		if string(sec.Data["other"]) != "kept" {
			t.Fatal("another key of the Secret was lost")
		}
	})

	t.Run("access", func(t *testing.T) {
		grant := func(profile, ns string, dry bool) (*forgev1.AccessGrant, error) {
			res, err := um.GrantAccess(ctx, as(alice, userAdmin, &forgev1.GrantAccessRequest{
				Profile: profile, Namespace: ns, DryRun: dry,
				Subject: &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_GROUP, Name: "auditors"},
			}))
			if err != nil {
				return nil, err
			}
			return res.Msg.Grant, nil
		}
		// The API server refuses a binding of a role the user may not bind.
		if _, err := grant("operator", "", false); code(err) != connect.CodePermissionDenied {
			t.Fatalf("operator: %v", err)
		}
		if _, err := grant("viewer", nsA, true); err != nil {
			t.Fatalf("dry run: %v", err)
		}
		g, err := grant("viewer", nsA, false)
		if err != nil {
			t.Fatal(err)
		}
		if g.Id == "" || len(g.Bindings) != 1 || g.Subject.KubernetesName != "forge:auditors" {
			t.Fatalf("grant: %v", g)
		}
		cfg, err := grant("configuration", "", false)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Bindings[0].Namespace != nsB {
			t.Fatalf("configuration is bound in %q", cfg.Bindings[0].Namespace)
		}
		if _, err := grant("configuration", nsA, false); code(err) != connect.CodeInvalidArgument {
			t.Fatalf("configuration in a namespace: %v", err)
		}
		comp, err := grant("components", "", false)
		if err != nil {
			t.Fatal(err)
		}
		if len(comp.Bindings) != 2 {
			t.Fatalf("components: %v", comp.Bindings)
		}

		// The group can now read hosts in nsA, and only there.
		cs, err := kubernetes.NewForConfig(admin)
		if err != nil {
			t.Fatal(err)
		}
		can := func(ns string) bool {
			r, err := cs.AuthorizationV1().SubjectAccessReviews().Create(ctx, &authorizationv1.SubjectAccessReview{Spec: authorizationv1.SubjectAccessReviewSpec{
				User: "forge:someone", Groups: []string{"forge:auditors"},
				ResourceAttributes: &authorizationv1.ResourceAttributes{Group: "infrastructure.cluster.x-k8s.io", Resource: "physicalhosts", Verb: "list", Namespace: ns},
			}}, metav1.CreateOptions{})
			if err != nil {
				t.Fatal(err)
			}
			return r.Status.Allowed
		}
		if !can(nsA) || can(nsB) {
			t.Fatalf("grant effect: nsA %v nsB %v", can(nsA), can(nsB))
		}

		// A binding with a copied grant label is not taken for the grant.
		spoof, err := cs.RbacV1().ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-um-spoof", Labels: map[string]string{users.GrantLabel: g.Id}},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: profilePrefix + "-operator"},
			Subjects:   []rbacv1.Subject{{APIGroup: rbacv1.GroupName, Kind: rbacv1.UserKind, Name: "forge:mallory"}},
		}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}

		res, err := um.ListAccess(ctx, as(alice, userAdmin, &forgev1.ListAccessRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		var forge, other int
		for _, x := range res.Msg.Grants {
			switch {
			case x.ManagedBy == "forge" && x.Subject.Name == "auditors":
				forge++
				if x.Profile == "components" && len(x.Bindings) != 2 {
					t.Errorf("components grant: %v", x.Bindings)
				}
				if x.Id == g.Id && len(x.Bindings) != 1 {
					t.Errorf("the copied label joined the grant: %v", x.Bindings)
				}
			case x.Subject.Name == "mallory":
				if x.ManagedBy != "other" || x.Id != "" {
					t.Errorf("copied label: %v", x)
				}
			case x.Profile == "accounts" || x.Profile == "access":
				other++
			}
		}
		if forge != 3 || other != 2 {
			t.Fatalf("list: forge %d, others %d: %v", forge, other, res.Msg.Grants)
		}

		// A viewer cannot see or revoke grants.
		if _, err := um.ListAccess(ctx, as("forge:bob", viewer, &forgev1.ListAccessRequest{})); code(err) != connect.CodePermissionDenied {
			t.Fatalf("viewer list: %v", err)
		}
		if _, err := um.RevokeAccess(ctx, as("forge:bob", viewer, &forgev1.RevokeAccessRequest{Id: g.Id})); code(err) != connect.CodePermissionDenied {
			t.Fatalf("viewer revoke: %v", err)
		}
		if _, err := um.RevokeAccess(ctx, as(alice, userAdmin, &forgev1.RevokeAccessRequest{Id: g.Id, DryRun: true})); err != nil {
			t.Fatal(err)
		}
		if !can(nsA) {
			t.Fatal("a dry run revoked the grant")
		}
		if _, err := um.RevokeAccess(ctx, as(alice, userAdmin, &forgev1.RevokeAccessRequest{Id: g.Id})); err != nil {
			t.Fatal(err)
		}
		if can(nsA) {
			t.Fatal("the grant is still in effect")
		}
		if _, err := um.RevokeAccess(ctx, as(alice, userAdmin, &forgev1.RevokeAccessRequest{Id: g.Id})); code(err) != connect.CodeNotFound {
			t.Fatalf("second revoke: %v", err)
		}
		if _, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, spoof.Name, metav1.GetOptions{}); err != nil {
			t.Fatalf("the revoke deleted a binding that only carried the label: %v", err)
		}
		for _, id := range []string{cfg.Id, comp.Id} {
			if _, err := um.RevokeAccess(ctx, as(alice, userAdmin, &forgev1.RevokeAccessRequest{Id: id})); err != nil {
				t.Fatal(err)
			}
		}
		left, err := cs.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{LabelSelector: users.GrantLabel})
		if err != nil {
			t.Fatal(err)
		}
		if len(left.Items) != 0 {
			t.Fatalf("bindings left after revoking: %d", len(left.Items))
		}
	})
}
