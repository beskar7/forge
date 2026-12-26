//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	admissionv1 "k8s.io/api/admissionregistration/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	provisioners = "forge:provisioners"
	pinLabel     = "forge.beskar7.io/provision-target"
	testKey      = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb8ZJfT2RbnM0yBH5yQ0bJcVZbW3Ml6j0Fv8cZq9qXy forge@test"
)

var (
	gvrB7Cluster = schema.GroupVersionResource{Group: "infrastructure.cluster.x-k8s.io", Version: "v1beta2", Resource: "beskar7clusters"}
	gvrB7Machine = schema.GroupVersionResource{Group: "infrastructure.cluster.x-k8s.io", Version: "v1beta2", Resource: "beskar7machines"}
	gvrCluster   = schema.GroupVersionResource{Group: "cluster.x-k8s.io", Version: "v1beta2", Resource: "clusters"}
	gvrMachine   = schema.GroupVersionResource{Group: "cluster.x-k8s.io", Version: "v1beta2", Resource: "machines"}
	gvrSecret    = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
)

// provisionerRole is the chart's provisioner profile plus the namespaced
// Secret verbs an administrator adds (ADR-0013), bound in nsA only.
func provisionerRole(t *testing.T, cs kubernetes.Interface) {
	t.Helper()
	ctx := context.Background()
	write := []string{"get", "list", "create", "delete"}
	_, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-provisioner"},
		Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, Resources: []string{"physicalhosts"}, Verbs: []string{"get", "list", "patch"}},
			{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, Resources: []string{"beskar7clusters", "beskar7machines"}, Verbs: write},
			{APIGroups: []string{"cluster.x-k8s.io"}, Resources: []string{"clusters", "machines"}, Verbs: write},
			{APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"create", "delete"}},
		},
	}, metav1.CreateOptions{})
	if err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatal(err)
	}
	_, err = cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-provisioner"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-provisioner"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: provisioners}},
	}, metav1.CreateOptions{})
	if err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatal(err)
	}
}

// availableHost creates a host and sets its status to Available, as the
// controller would.
func availableHost(t *testing.T, name string) {
	t.Helper()
	h := newHost(t, nsA, name)
	h.Object["status"] = map[string]any{"state": "Available"}
	if _, err := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).
		UpdateStatus(context.Background(), h, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
}

func provisionReq(machine, host string, dry bool) *forgev1.ProvisionNodeRequest {
	return &forgev1.ProvisionNodeRequest{
		Namespace:          nsA,
		ClusterName:        machine + "-cl",
		MachineName:        machine,
		HostName:           host,
		NodeIp:             "192.168.10.21",
		InspectionImageUrl: "https://boot.example.invalid/inspector",
		TargetImageUrl:     "http://images.example.invalid/kairos-k3s.raw",
		TargetImageDigest:  "sha256:" + strings.Repeat("a", 64),
		KubernetesVersion:  "v1.31.0",
		SshAuthorizedKeys:  []string{testKey},
		Hardware:           &forgev1.HardwareMinimums{MinCpuCores: 2},
		DryRun:             dry,
	}
}

func outcomes(steps []*forgev1.ProvisionStep) string {
	var out []string
	for _, s := range steps {
		out = append(out, s.Kind.Kind+":"+s.Outcome)
	}
	return strings.Join(out, " ")
}

func exists(t *testing.T, gvr schema.GroupVersionResource, name string) bool {
	t.Helper()
	_, err := dynamic.NewForConfigOrDie(admin).Resource(gvr).Namespace(nsA).Get(context.Background(), name, metav1.GetOptions{})
	if err != nil && !apierrors.IsNotFound(err) {
		t.Fatal(err)
	}
	return err == nil
}

func TestProvisionNode(t *testing.T) {
	ctx := context.Background()
	cs := kubernetes.NewForConfigOrDie(admin)
	provisionerRole(t, cs)
	prv := []string{provisioners}
	dc := dynamic.NewForConfigOrDie(admin)
	// Hosts live for the whole test: later subtests rely on earlier pins.
	parent := t

	t.Run("dry run writes nothing", func(t *testing.T) {
		availableHost(parent, "pv-dry")
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("dry-0", "pv-dry", true)))
		if err != nil {
			t.Fatal(err)
		}
		if !res.Msg.Ok || !res.Msg.DryRun || outcomes(res.Msg.Steps) !=
			"Beskar7Cluster:dry-run passed Cluster:dry-run passed Beskar7Machine:dry-run passed PhysicalHost:dry-run passed Secret:dry-run passed Machine:dry-run passed" {
			t.Fatalf("response %v %s", res.Msg.Ok, outcomes(res.Msg.Steps))
		}
		if _, ok := liveHost(t, nsA, "pv-dry").GetLabels()[pinLabel]; ok {
			t.Fatal("dry run pinned the host")
		}
		for _, g := range []schema.GroupVersionResource{gvrB7Cluster, gvrCluster} {
			if exists(t, g, "dry-0-cl") {
				t.Fatalf("dry run created %s", g.Resource)
			}
		}
		if exists(t, gvrMachine, "dry-0") || exists(t, gvrB7Machine, "dry-0") || exists(t, gvrSecret, "dry-0-bootstrap") {
			t.Fatal("dry run created a machine or the Secret")
		}
	})

	t.Run("creates the example's objects", func(t *testing.T) {
		availableHost(parent, "pv-1")
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-0", "pv-1", false)))
		if err != nil {
			t.Fatal(err)
		}
		if !res.Msg.Ok || strings.Count(outcomes(res.Msg.Steps), ":done") != 6 {
			t.Fatalf("response %v %s", res.Msg.Ok, outcomes(res.Msg.Steps))
		}
		pin := liveHost(t, nsA, "pv-1").GetLabels()[pinLabel]
		if !strings.HasPrefix(pin, "edge-0-") || len(pin) != len("edge-0-")+12 {
			t.Fatalf("pin label %q: the machine name and a random suffix", pin)
		}
		get := func(gvr schema.GroupVersionResource, name string) *unstructured.Unstructured {
			u, err := dc.Resource(gvr).Namespace(nsA).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			return u
		}
		b7m := get(gvrB7Machine, "edge-0")
		sel, _, _ := unstructured.NestedString(b7m.Object, "spec", "hostSelector", "matchLabels", pinLabel)
		cores, _, _ := unstructured.NestedInt64(b7m.Object, "spec", "hardwareRequirements", "minCPUCores")
		if sel != pin || cores != 2 {
			t.Fatalf("Beskar7Machine spec %v", b7m.Object["spec"])
		}
		m := get(gvrMachine, "edge-0")
		ds, _, _ := unstructured.NestedString(m.Object, "spec", "bootstrap", "dataSecretName")
		if ds != "edge-0-bootstrap" || m.GetLabels()["cluster.x-k8s.io/cluster-name"] != "edge-0-cl" {
			t.Fatalf("Machine %v", m.Object)
		}
		cl := get(gvrCluster, "edge-0-cl")
		infra, _, _ := unstructured.NestedString(cl.Object, "spec", "infrastructureRef", "kind")
		if infra != "Beskar7Cluster" {
			t.Fatalf("Cluster %v", cl.Object["spec"])
		}
		ep, _, _ := unstructured.NestedString(get(gvrB7Cluster, "edge-0-cl").Object, "spec", "controlPlaneEndpoint", "host")
		if ep != "192.168.10.21" {
			t.Fatalf("endpoint %q", ep)
		}
		s, err := cs.CoreV1().Secrets(nsA).Get(ctx, "edge-0-bootstrap", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if string(s.Data["value"]) != res.Msg.CloudConfig || !strings.Contains(res.Msg.CloudConfig, "provider-id=b7://"+nsA+"/pv-1") {
			t.Fatal("Secret value is not the rendered cloud-config")
		}
		// Owned by the Beskar7Machine: the Secret must exist before the Machine,
		// whose UID is unknown until then.
		if len(s.OwnerReferences) != 1 || s.OwnerReferences[0].Kind != "Beskar7Machine" || s.OwnerReferences[0].UID != b7m.GetUID() {
			t.Fatalf("owner %v, Beskar7Machine uid %s", s.OwnerReferences, b7m.GetUID())
		}
		if s.CreationTimestamp.After(m.GetCreationTimestamp().Time) {
			t.Fatal("the Secret was created after the Machine")
		}
	})

	t.Run("refuses a host that cannot be pinned", func(t *testing.T) {
		// pv-1 is pinned for edge-0, which still exists.
		_, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-1", "pv-1", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		if !strings.Contains(err.Error(), "Beskar7Machine edge-0 selects the pin") {
			t.Fatalf("got %v", err)
		}
		// A claimed host.
		availableHost(parent, "pv-claimed")
		h := liveHost(t, nsA, "pv-claimed")
		h.Object["spec"].(map[string]any)["consumerRef"] = map[string]any{"kind": "Beskar7Machine", "name": "other", "namespace": nsA}
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-3", "pv-claimed", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		// A pool member: a pool could lend it to another namespace first.
		availableHost(parent, "pv-pool")
		h = liveHost(t, nsA, "pv-pool")
		h.SetLabels(map[string]string{"pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a": ""})
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-4", "pv-pool", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		// Names already in use (here the cluster edge-0-cl) fail in the dry
		// run, before any write.
		availableHost(parent, "pv-2")
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-0", "pv-2", false)))
		if err != nil {
			t.Fatal(err)
		}
		if res.Msg.Ok || !strings.Contains(outcomes(res.Msg.Steps), "Beskar7Cluster:failed") {
			t.Fatalf("got %s", outcomes(res.Msg.Steps))
		}
		if _, ok := liveHost(t, nsA, "pv-2").GetLabels()[pinLabel]; ok {
			t.Fatal("a refused dry run pinned the host")
		}
		// A host that is not Available.
		newHost(parent, nsA, "pv-new")
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-2", "pv-new", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		// One that no machine can claim until its inspection has reported.
		availableHost(parent, "pv-auto")
		h = liveHost(t, nsA, "pv-auto")
		if err := unstructured.SetNestedStringMap(h.Object, map[string]string{
			"imageURL": "https://boot.example.invalid/inspector", "policy": "OnRegistration",
		}, "spec", "inspection"); err != nil {
			t.Fatal(err)
		}
		h, err = dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-5", "pv-auto", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		if err := unstructured.SetNestedSlice(h.Object, []any{map[string]any{
			"type": "HardwareInventoried", "status": "True", "reason": "InventoryComplete",
			"message": "", "lastTransitionTime": "2026-01-01T00:00:00Z",
		}}, "status", "conditions"); err != nil {
			t.Fatal(err)
		}
		if _, err := dc.Resource(hostGVR).Namespace(nsA).UpdateStatus(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		if _, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-5", "pv-auto", true))); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("replaces a pin no Beskar7Machine selects", func(t *testing.T) {
		availableHost(parent, "pv-stale")
		h := liveHost(t, nsA, "pv-stale")
		h.SetLabels(map[string]string{pinLabel: "gone-0-0123456789ab", "rack": "r1"})
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("stale-0", "pv-stale", false)))
		if err != nil {
			t.Fatal(err)
		}
		labels := liveHost(t, nsA, "pv-stale").GetLabels()
		if !res.Msg.Ok || !strings.HasPrefix(labels[pinLabel], "stale-0-") || labels["rack"] != "r1" {
			t.Fatalf("got %s, labels %v", outcomes(res.Msg.Steps), labels)
		}
		// A machine whose selector uses the pin label in an expression keeps
		// any pin live.
		availableHost(parent, "pv-expr")
		h = liveHost(t, nsA, "pv-expr")
		h.SetLabels(map[string]string{pinLabel: "other-0-0123456789ab"})
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		expr := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2", "kind": "Beskar7Machine",
			"metadata": map[string]any{"name": "expr-0", "namespace": nsA},
			"spec": map[string]any{
				"inspectionImageURL": "http://192.0.2.1/i", "targetImageURL": "http://192.0.2.1/t.raw",
				"targetImageDigest": "sha256:" + strings.Repeat("b", 64),
				"hostSelector": map[string]any{"matchExpressions": []any{
					map[string]any{"key": pinLabel, "operator": "Exists"},
				}},
			},
		}}
		if _, err := dc.Resource(gvrB7Machine).Namespace(nsA).Create(ctx, expr, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = dc.Resource(gvrB7Machine).Namespace(nsA).Delete(ctx, "expr-0", metav1.DeleteOptions{}) })
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("expr-1", "pv-expr", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		if !strings.Contains(err.Error(), "Beskar7Machine expr-0 selects the pin") {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("a machine being deleted keeps its pin live", func(t *testing.T) {
		availableHost(parent, "pv-going")
		h := liveHost(t, nsA, "pv-going")
		h.SetLabels(map[string]string{pinLabel: "going-0-0123456789ab"})
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		going := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2", "kind": "Beskar7Machine",
			"metadata": map[string]any{"name": "going-0", "namespace": nsA, "finalizers": []any{"forge.test/hold"}},
			"spec": map[string]any{
				"inspectionImageURL": "http://192.0.2.1/i", "targetImageURL": "http://192.0.2.1/t.raw",
				"targetImageDigest": "sha256:" + strings.Repeat("b", 64),
				"hostSelector":      map[string]any{"matchLabels": map[string]any{pinLabel: "going-0-0123456789ab"}},
			},
		}}
		if _, err := dc.Resource(gvrB7Machine).Namespace(nsA).Create(ctx, going, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = dc.Resource(gvrB7Machine).Namespace(nsA).Patch(ctx, "going-0", types.JSONPatchType,
				[]byte(`[{"op":"remove","path":"/metadata/finalizers"}]`), metav1.PatchOptions{})
		})
		if err := dc.Resource(gvrB7Machine).Namespace(nsA).Delete(ctx, "going-0", metav1.DeleteOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("going-1", "pv-going", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		if !strings.Contains(err.Error(), "Beskar7Machine going-0 selects the pin") {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("a pin cannot be judged without listing machines", func(t *testing.T) {
		// A user who can patch hosts but not list Beskar7Machines: a pinned
		// host is refused (fail closed), an unpinned one is checked as before.
		const group = "forge:no-machine-list"
		if _, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-no-machine-list"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, Resources: []string{"physicalhosts"}, Verbs: []string{"get", "list", "patch"}}},
		}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-no-machine-list"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-no-machine-list"},
			Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: group}},
		}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		availableHost(parent, "pv-nolist")
		h := liveHost(t, nsA, "pv-nolist")
		h.SetLabels(map[string]string{pinLabel: "old-0-0123456789ab"})
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		_, err := prov.ProvisionNode(ctx, as("nils", []string{group}, provisionReq("nl-0", "pv-nolist", true)))
		wantCode(t, err, connect.CodePermissionDenied)
		if !strings.Contains(err.Error(), "checking whether a Beskar7Machine still selects the pin") {
			t.Fatalf("got %v", err)
		}
		availableHost(parent, "pv-nolist-free")
		res, err := prov.ProvisionNode(ctx, as("nils", []string{group}, provisionReq("nl-1", "pv-nolist-free", true)))
		if err != nil || res.Msg.Ok || res.Msg.Steps[0].Outcome != "failed" {
			t.Fatalf("unpinned host: %v %v", err, res)
		}
	})

	t.Run("pins a host without labels", func(t *testing.T) {
		availableHost(parent, "pv-bare")
		h := liveHost(t, nsA, "pv-bare")
		h.SetLabels(nil)
		if _, err := dc.Resource(hostGVR).Namespace(nsA).Update(ctx, h, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("bare-0", "pv-bare", false)))
		if err != nil {
			t.Fatal(err)
		}
		if !res.Msg.Ok || !strings.HasPrefix(liveHost(t, nsA, "pv-bare").GetLabels()[pinLabel], "bare-0-") {
			t.Fatalf("got %s", outcomes(res.Msg.Steps))
		}
	})

	t.Run("RBAC decides every write", func(t *testing.T) {
		availableHost(parent, "pv-rbac")
		// Viewers can read the host but write nothing: the dry run stops at
		// the first write.
		res, err := prov.ProvisionNode(ctx, as("vera", viewer, provisionReq("rb-0", "pv-rbac", false)))
		if err != nil {
			t.Fatal(err)
		}
		if res.Msg.Ok || res.Msg.Steps[0].Outcome != "failed" || !strings.Contains(res.Msg.Steps[0].Message, "forbidden") ||
			res.Msg.Steps[1].Outcome != "planned" {
			t.Fatalf("response %s %q", outcomes(res.Msg.Steps), res.Msg.Steps[0].Message)
		}
		if _, ok := liveHost(t, nsA, "pv-rbac").GetLabels()[pinLabel]; ok {
			t.Fatal("host pinned without permission")
		}
		// Provisioners have no rights in nsB.
		req := provisionReq("rb-1", "pv-rbac", true)
		req.Namespace = nsB
		_, err = prov.ProvisionNode(ctx, as("pia", prv, req))
		wantCode(t, err, connect.CodePermissionDenied)
	})

	t.Run("undoes a run that fails after the dry run", func(t *testing.T) {
		// An admission policy that refuses these Machines only on a real
		// write, so the dry run passes and the real run fails at the last
		// step; and that refuses deleting one Beskar7Cluster, so one undo fails.
		policy := &admissionv1.ValidatingAdmissionPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-refuse"},
			Spec: admissionv1.ValidatingAdmissionPolicySpec{
				MatchConstraints: &admissionv1.MatchResources{ResourceRules: []admissionv1.NamedRuleWithOperations{
					{RuleWithOperations: admissionv1.RuleWithOperations{
						Operations: []admissionv1.OperationType{admissionv1.Create},
						Rule:       admissionv1.Rule{APIGroups: []string{"cluster.x-k8s.io"}, APIVersions: []string{"*"}, Resources: []string{"machines"}},
					}},
					{RuleWithOperations: admissionv1.RuleWithOperations{
						Operations: []admissionv1.OperationType{admissionv1.Delete},
						Rule:       admissionv1.Rule{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, APIVersions: []string{"*"}, Resources: []string{"beskar7clusters"}},
					}},
					{RuleWithOperations: admissionv1.RuleWithOperations{
						Operations: []admissionv1.OperationType{admissionv1.Update},
						Rule:       admissionv1.Rule{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, APIVersions: []string{"*"}, Resources: []string{"physicalhosts"}},
					}},
				}},
				Validations: []admissionv1.Validation{
					{
						Expression: `request.resource.resource != "machines" || request.dryRun || !(object.metadata.name in ["rollback-0", "rollback-1"])`,
						Message:    "refused by test policy",
					},
					{
						Expression: `request.resource.resource != "beskar7clusters" || oldObject.metadata.name != "rollback-1-cl"`,
						Message:    "delete refused by test policy",
					},
					{
						Expression: `request.resource.resource != "physicalhosts" || object.metadata.name != "pv-adm"`,
						Message:    "host patch refused by test policy",
					},
				},
			},
		}
		binding := &admissionv1.ValidatingAdmissionPolicyBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-refuse"},
			Spec: admissionv1.ValidatingAdmissionPolicyBindingSpec{
				PolicyName: "forge-it-refuse", ValidationActions: []admissionv1.ValidationAction{admissionv1.Deny},
			},
		}
		// Cleanups run last-registered first: the policy goes before the
		// Beskar7Cluster it protects is removed.
		t.Cleanup(func() {
			_ = dc.Resource(gvrB7Cluster).Namespace(nsA).Delete(ctx, "rollback-1-cl", metav1.DeleteOptions{})
		})
		if _, err := cs.AdmissionregistrationV1().ValidatingAdmissionPolicies().Create(ctx, policy, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		if _, err := cs.AdmissionregistrationV1().ValidatingAdmissionPolicyBindings().Create(ctx, binding, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = cs.AdmissionregistrationV1().ValidatingAdmissionPolicyBindings().Delete(ctx, binding.Name, metav1.DeleteOptions{})
			_ = cs.AdmissionregistrationV1().ValidatingAdmissionPolicies().Delete(ctx, policy.Name, metav1.DeleteOptions{})
		})
		// The policy takes a moment to be enforced: probe it as admin.
		probe := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "cluster.x-k8s.io/v1beta2", "kind": "Machine",
			"metadata": map[string]any{"name": "rollback-0"},
			"spec": map[string]any{
				"clusterName": "probe", "bootstrap": map[string]any{"dataSecretName": "probe"},
				"infrastructureRef": map[string]any{"apiGroup": "infrastructure.cluster.x-k8s.io", "kind": "Beskar7Machine", "name": "probe"},
			},
		}}
		deadline := time.Now().Add(30 * time.Second)
		for {
			_, err := dc.Resource(gvrMachine).Namespace(nsA).Create(ctx, probe, metav1.CreateOptions{})
			if err != nil && strings.Contains(err.Error(), "refused by test policy") {
				break
			}
			if err == nil {
				_ = dc.Resource(gvrMachine).Namespace(nsA).Delete(ctx, "rollback-0", metav1.DeleteOptions{})
			}
			if time.Now().After(deadline) {
				t.Fatalf("policy not enforced: %v", err)
			}
			time.Sleep(200 * time.Millisecond)
		}

		availableHost(parent, "pv-rb")
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("rollback-0", "pv-rb", false)))
		if err != nil {
			t.Fatal(err)
		}
		want := "Beskar7Cluster:undone Cluster:undone Beskar7Machine:undone PhysicalHost:undone Secret:undone Machine:failed"
		if outcomes(res.Msg.Steps) != want || !strings.Contains(res.Msg.Steps[5].Message, "refused by test policy") {
			t.Fatalf("got %s %q", outcomes(res.Msg.Steps), res.Msg.Steps[5].Message)
		}
		if _, ok := liveHost(t, nsA, "pv-rb").GetLabels()[pinLabel]; ok {
			t.Fatal("pin label left behind")
		}
		if exists(t, gvrB7Machine, "rollback-0") || exists(t, gvrSecret, "rollback-0-bootstrap") ||
			exists(t, gvrCluster, "rollback-0-cl") || exists(t, gvrB7Cluster, "rollback-0-cl") {
			t.Fatal("objects left behind after undo")
		}

		// An admission refusal of the pin keeps the API server's message.
		availableHost(parent, "pv-adm")
		res, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("adm-0", "pv-adm", true)))
		if err != nil {
			t.Fatal(err)
		}
		if res.Msg.Steps[3].Outcome != "failed" || !strings.Contains(res.Msg.Steps[3].Message, "host patch refused by test policy") {
			t.Fatalf("got %s %q", outcomes(res.Msg.Steps), res.Msg.Steps[3].Message)
		}

		// An undo that fails is reported, and the undo goes on past it.
		availableHost(parent, "pv-rb1")
		res, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("rollback-1", "pv-rb1", false)))
		if err != nil {
			t.Fatal(err)
		}
		want = "Beskar7Cluster:undo failed Cluster:undone Beskar7Machine:undone PhysicalHost:undone Secret:undone Machine:failed"
		if outcomes(res.Msg.Steps) != want || !strings.Contains(res.Msg.Steps[0].Message, "delete refused by test policy") {
			t.Fatalf("got %s %q", outcomes(res.Msg.Steps), res.Msg.Steps[0].Message)
		}
		if !exists(t, gvrB7Cluster, "rollback-1-cl") || exists(t, gvrCluster, "rollback-1-cl") {
			t.Fatal("undo did not continue past the failed step")
		}
		if _, ok := liveHost(t, nsA, "pv-rb1").GetLabels()[pinLabel]; ok {
			t.Fatal("pin label left behind")
		}
	})
}
