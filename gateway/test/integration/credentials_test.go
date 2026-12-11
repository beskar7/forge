//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const registrars = "forge:registrars"

// registrarRole grants create and patch on Secrets in nsA, and no read: the
// credentials workflow must work without one (ADR-0012).
func registrarRole(t *testing.T, cs kubernetes.Interface) {
	t.Helper()
	ctx := context.Background()
	_, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-registrar"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"create", "patch"}}},
	}, metav1.CreateOptions{})
	if err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatal(err)
	}
	_, err = cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-registrar"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-registrar"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: registrars}},
	}, metav1.CreateOptions{})
	if err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatal(err)
	}
}

func TestBMCCredentials(t *testing.T) {
	ctx := context.Background()
	cs := kubernetes.NewForConfigOrDie(admin)
	registrarRole(t, cs)
	registrar := []string{registrars}
	createReq := func(name string, dry bool) *forgev1.CreateBMCCredentialsRequest {
		return &forgev1.CreateBMCCredentialsRequest{
			Namespace:         nsA,
			Name:              name,
			Credentials:       &forgev1.BMCCredentials{Username: "root", Password: "s3cret-initial"},
			BmcAddresses:      []string{"10.0.0.5", "bmc-01.lab.example", "10.1.0.0/24"},
			InsecureTransport: true,
			CaSecretName:      "bmc-ca",
			DryRun:            dry,
		}
	}
	secret := func(name string) *corev1.Secret {
		s, err := cs.CoreV1().Secrets(nsA).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	t.Run("dry run creates nothing", func(t *testing.T) {
		res, err := creds.CreateBMCCredentials(ctx, as("rita", registrar, createReq("cp0-bmc", true)))
		if err != nil {
			t.Fatal(err)
		}
		if !res.Msg.DryRun || res.Msg.Ref.Name != "cp0-bmc" {
			t.Fatalf("response %+v", res.Msg)
		}
		if _, err := cs.CoreV1().Secrets(nsA).Get(ctx, "cp0-bmc", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
			t.Fatalf("dry run persisted: %v", err)
		}
	})

	t.Run("create without read access", func(t *testing.T) {
		res, err := creds.CreateBMCCredentials(ctx, as("rita", registrar, createReq("cp0-bmc", false)))
		if err != nil {
			t.Fatal(err)
		}
		s := secret("cp0-bmc")
		if res.Msg.Ref.Uid != string(s.UID) || res.Msg.Ref.Namespace != nsA {
			t.Fatalf("ref %+v", res.Msg.Ref)
		}
		if string(s.Data["username"]) != "root" || string(s.Data["password"]) != "s3cret-initial" || s.Type != corev1.SecretTypeOpaque {
			t.Fatalf("secret data or type wrong: %v", s.Type)
		}
		want := map[string]string{
			"beskar7.infrastructure.cluster.x-k8s.io/bmc-addresses":          "10.0.0.5,bmc-01.lab.example,10.1.0.0/24",
			"beskar7.infrastructure.cluster.x-k8s.io/bmc-insecure-transport": "true",
			"beskar7.infrastructure.cluster.x-k8s.io/bmc-ca-secret":          "bmc-ca",
		}
		for k, v := range want {
			if s.Annotations[k] != v {
				t.Fatalf("annotation %s = %q", k, s.Annotations[k])
			}
		}
		if s.Labels["forge.beskar7.io/credentials"] != "bmc" {
			t.Fatalf("labels %v", s.Labels)
		}
		// The registrar still cannot read Secrets through Forge.
		_, err = client.Get(ctx, as("rita", registrar, &forgev1.GetRequest{Ref: &forgev1.ObjectRef{
			Kind: &forgev1.KindRef{Kind: "Secret"}, Namespace: nsA, Name: "cp0-bmc"}}))
		if err == nil {
			t.Fatal("Secret served through the resource service")
		}
	})

	t.Run("create never overwrites", func(t *testing.T) {
		_, err := creds.CreateBMCCredentials(ctx, as("rita", registrar, createReq("cp0-bmc", false)))
		wantCode(t, err, connect.CodeAlreadyExists)
	})

	t.Run("RBAC applies", func(t *testing.T) {
		_, err := creds.CreateBMCCredentials(ctx, as("vera", viewer, createReq("cp1-bmc", false)))
		wantCode(t, err, connect.CodePermissionDenied)
		req := createReq("cp1-bmc", false)
		req.Namespace = nsB
		_, err = creds.CreateBMCCredentials(ctx, as("rita", registrar, req))
		wantCode(t, err, connect.CodePermissionDenied)
	})

	t.Run("rotate", func(t *testing.T) {
		rot := &forgev1.RotateBMCCredentialsRequest{Namespace: nsA, Name: "cp0-bmc",
			Credentials: &forgev1.BMCCredentials{Username: "admin", Password: "s3cret-rotated"}}
		res, err := creds.RotateBMCCredentials(ctx, as("rita", registrar, rot))
		if err != nil {
			t.Fatal(err)
		}
		s := secret("cp0-bmc")
		if res.Msg.Ref.Uid != string(s.UID) || string(s.Data["username"]) != "admin" || string(s.Data["password"]) != "s3cret-rotated" {
			t.Fatal("rotation not applied")
		}
		if s.Annotations["beskar7.infrastructure.cluster.x-k8s.io/bmc-addresses"] == "" {
			t.Fatal("rotation dropped annotations")
		}
	})

	t.Run("rotate refuses Secrets Forge did not create", func(t *testing.T) {
		if _, err := cs.CoreV1().Secrets(nsA).Create(ctx, &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "foreign"},
			Data:       map[string][]byte{"token": []byte("keep-me")},
		}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err := creds.RotateBMCCredentials(ctx, as("rita", registrar, &forgev1.RotateBMCCredentialsRequest{
			Namespace: nsA, Name: "foreign", Credentials: &forgev1.BMCCredentials{Username: "x", Password: "y"}}))
		wantCode(t, err, connect.CodeFailedPrecondition)
		s := secret("foreign")
		if string(s.Data["token"]) != "keep-me" || len(s.Data) != 1 {
			t.Fatalf("foreign Secret changed: %v", s.Data)
		}
	})

	t.Run("rotate dry run and missing Secret", func(t *testing.T) {
		rot := &forgev1.RotateBMCCredentialsRequest{Namespace: nsA, Name: "cp0-bmc", DryRun: true,
			Credentials: &forgev1.BMCCredentials{Username: "admin", Password: "never-stored"}}
		if _, err := creds.RotateBMCCredentials(ctx, as("rita", registrar, rot)); err != nil {
			t.Fatal(err)
		}
		if string(secret("cp0-bmc").Data["password"]) != "s3cret-rotated" {
			t.Fatal("dry run changed the Secret")
		}
		rot.DryRun = false
		rot.Name = "absent-bmc"
		_, err := creds.RotateBMCCredentials(ctx, as("rita", registrar, rot))
		wantCode(t, err, connect.CodeNotFound)
	})

	t.Run("rotate reports an immutable Secret as such", func(t *testing.T) {
		yes := true
		if _, err := cs.CoreV1().Secrets(nsA).Create(ctx, &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "frozen-bmc", Labels: map[string]string{"forge.beskar7.io/credentials": "bmc"}},
			Data:       map[string][]byte{"username": []byte("u"), "password": []byte("p")},
			Immutable:  &yes,
		}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err := creds.RotateBMCCredentials(ctx, as("rita", registrar, &forgev1.RotateBMCCredentialsRequest{
			Namespace: nsA, Name: "frozen-bmc", Credentials: &forgev1.BMCCredentials{Username: "x", Password: "leak-check-pw"}}))
		if err == nil || connect.CodeOf(err) == connect.CodeFailedPrecondition {
			t.Fatalf("immutable Secret: %v", err)
		}
		if strings.Contains(err.Error(), "leak-check-pw") || strings.Contains(err.Error(), "bGVhay1jaGVjay1wdw") {
			t.Fatalf("error carries the password: %v", err)
		}
	})

	t.Run("access checks answer Secret writes only", func(t *testing.T) {
		secretKind := &forgev1.KindRef{Kind: "Secret"}
		res, err := client.CheckAccess(ctx, as("rita", registrar, &forgev1.CheckAccessRequest{Checks: []*forgev1.AccessCheck{
			{Kind: secretKind, Namespace: nsA, Verb: "create"},
			{Kind: secretKind, Namespace: nsA, Verb: "patch", Name: "cp0-bmc"},
			{Kind: secretKind, Namespace: nsA, Verb: "get", Name: "cp0-bmc"},
			{Kind: secretKind, Namespace: nsB, Verb: "create"},
		}}))
		if err != nil {
			t.Fatal(err)
		}
		got := []bool{}
		for _, r := range res.Msg.Results {
			got = append(got, r.Allowed)
		}
		if want := []bool{true, true, false, false}; fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("allowed = %v, want %v", got, want)
		}
	})

	t.Run("input validation", func(t *testing.T) {
		for name, mod := range map[string]func(*forgev1.CreateBMCCredentialsRequest){
			"no addresses":     func(r *forgev1.CreateBMCCredentialsRequest) { r.BmcAddresses = nil },
			"bad address":      func(r *forgev1.CreateBMCCredentialsRequest) { r.BmcAddresses = []string{"10.0.0.1, 10.0.0.2"} },
			"tld wildcard":     func(r *forgev1.CreateBMCCredentialsRequest) { r.BmcAddresses = []string{"*.com"} },
			"public suffix":    func(r *forgev1.CreateBMCCredentialsRequest) { r.BmcAddresses = []string{"*.co.uk"} },
			"wide cidr":        func(r *forgev1.CreateBMCCredentialsRequest) { r.BmcAddresses = []string{"10.0.0.5", "10.0.0.0/4"} },
			"bad name":         func(r *forgev1.CreateBMCCredentialsRequest) { r.Name = "Bad_Name" },
			"empty password":   func(r *forgev1.CreateBMCCredentialsRequest) { r.Credentials.Password = "" },
			"control username": func(r *forgev1.CreateBMCCredentialsRequest) { r.Credentials.Username = "ro\not" },
		} {
			req := createReq("cp9-bmc", false)
			mod(req)
			_, err := creds.CreateBMCCredentials(ctx, as("rita", registrar, req))
			if connect.CodeOf(err) != connect.CodeInvalidArgument {
				t.Errorf("%s: %v", name, err)
			}
		}
	})
}
