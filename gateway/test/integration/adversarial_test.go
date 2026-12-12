// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"connectrpc.com/connect"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/resources"
)

// A change that lands between the gateway's read and its patch must win.
func TestUpdateChangedDuringTheCheck(t *testing.T) {
	ctx := auth.WithIdentity(context.Background(), &auth.Identity{Username: "forge:olivia", Groups: operator})
	hosts := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA)
	h := newHost(t, nsA, "raced-edit")
	svc := afterRead(t, "/physicalhosts/raced-edit", func() {
		other := []byte(`{"metadata":{"labels":{"who":"other"}}}`)
		if _, err := hosts.Patch(ctx, "raced-edit", types.MergePatchType, other, metav1.PatchOptions{}); err != nil {
			t.Error(err)
		}
	})
	edit := h.DeepCopy()
	resources.Redact(edit.Object) // as a user gets it
	edit.SetLabels(map[string]string{"who": "me"})
	body, _ := json.Marshal(edit)
	_, err := svc.Update(ctx, connect.NewRequest(&forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodeAborted)
	live, err := hosts.Get(ctx, "raced-edit", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := live.GetLabels()["who"]; got != "other" {
		t.Fatalf("the label says %q", got)
	}
}

// A misspelt field must be an error, not silently dropped.
func TestUnknownFieldsAreRefused(t *testing.T) {
	ctx := context.Background()
	h := newHost(t, nsA, "strict")
	edit := h.DeepCopy()
	resources.Redact(edit.Object) // as a user gets it
	edit.Object["spec"].(map[string]any)["bootMod"] = "UEFI"
	body, _ := json.Marshal(edit)
	_, err := client.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	if err == nil || !strings.Contains(err.Error(), "bootMod") {
		t.Errorf("update: %v", err)
	}
	edit.SetName("strict-new")
	edit.SetAnnotations(nil)
	edit.SetUID("")
	edit.SetResourceVersion("")
	body, _ = json.Marshal(edit)
	_, err = client.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{DryRun: true, Object: &forgev1.Object{Json: body}}))
	if err == nil || !strings.Contains(err.Error(), "bootMod") {
		t.Errorf("create: %v", err)
	}
}

// What a new object may not carry, in its own metadata.
func TestCreateRefusesProtectedMetadata(t *testing.T) {
	for name, md := range map[string]map[string]any{
		"annotation": {"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/force-release": "true"}},
		"label":      {"labels": map[string]any{"cluster.x-k8s.io/cluster-name": "c"}},
		"finalizer":  {"finalizers": []any{"example.test/stay"}},
		"owner": {"ownerReferences": []any{map[string]any{"apiVersion": "v1", "kind": "Pod", "name": "p",
			"uid": "00000000-0000-0000-0000-000000000000"}}},
	} {
		md["name"], md["namespace"] = "protected-new", nsA
		body, _ := json.Marshal(map[string]any{
			"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2", "kind": "PhysicalHost", "metadata": md,
			"spec": map[string]any{"redfishConnection": map[string]any{"address": "https://bmc4.example.test", "credentialsSecretRef": "bmc-credentials"}},
		})
		_, err := client.Create(context.Background(), as("forge:olivia", operator, &forgev1.CreateRequest{DryRun: true, Object: &forgev1.Object{Json: body}}))
		if connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Forge never says whether somebody may read Secrets: the question alone
// would suggest that Forge could show them.
func TestNoAccessCheckForReadingSecrets(t *testing.T) {
	secret := &forgev1.KindRef{Kind: "Secret"}
	var checks []*forgev1.AccessCheck
	for _, verb := range []string{"get", "list", "watch", "delete", "*"} {
		checks = append(checks, &forgev1.AccessCheck{Kind: secret, Namespace: nsA, Verb: verb})
	}
	checks = append(checks, &forgev1.AccessCheck{Kind: hostKind, Namespace: nsA, Verb: "get"})
	// Operators may get and list Secrets through Kubernetes.
	res, err := client.CheckAccess(context.Background(), as("forge:olivia", operator, &forgev1.CheckAccessRequest{Checks: checks}))
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range res.Msg.Results {
		if want := r.Check.Kind.Kind == "PhysicalHost"; r.Allowed != want {
			t.Errorf("%s %s: allowed %v", r.Check.Verb, r.Check.Kind.Kind, r.Allowed)
		}
	}
}
