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
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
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

// provisionerRole is the chart's provisioner profile, bound in nsA only.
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
			"PhysicalHost:dry-run passed Beskar7Cluster:dry-run passed Cluster:dry-run passed Beskar7Machine:dry-run passed Machine:dry-run passed Secret:dry-run passed" {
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
		if v := liveHost(t, nsA, "pv-1").GetLabels()[pinLabel]; v != "edge-0" {
			t.Fatalf("pin label %q", v)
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
		if sel != "edge-0" || cores != 2 {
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
		if len(s.OwnerReferences) != 1 || s.OwnerReferences[0].Kind != "Machine" || s.OwnerReferences[0].UID != m.GetUID() {
			t.Fatalf("owner %v, machine uid %s", s.OwnerReferences, m.GetUID())
		}
	})

	t.Run("refuses a host that cannot be pinned", func(t *testing.T) {
		// pv-1 is pinned to edge-0 now.
		_, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-1", "pv-1", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		// The machine name edge-0 is pinned on pv-1 already.
		availableHost(parent, "pv-2")
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-0", "pv-2", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
		// A host that is not Available.
		newHost(parent, nsA, "pv-new")
		_, err = prov.ProvisionNode(ctx, as("pia", prv, provisionReq("edge-2", "pv-new", true)))
		wantCode(t, err, connect.CodeFailedPrecondition)
	})

	t.Run("RBAC decides every write", func(t *testing.T) {
		availableHost(parent, "pv-rbac")
		// Viewers can read the host but not pin it: the dry run stops there.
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
		// An admission policy that refuses this Secret only on a real write,
		// so the dry run passes and the real run fails at the last step.
		policy := &admissionv1.ValidatingAdmissionPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-refuse-bootstrap"},
			Spec: admissionv1.ValidatingAdmissionPolicySpec{
				MatchConstraints: &admissionv1.MatchResources{ResourceRules: []admissionv1.NamedRuleWithOperations{{
					RuleWithOperations: admissionv1.RuleWithOperations{
						Operations: []admissionv1.OperationType{admissionv1.Create},
						Rule:       admissionv1.Rule{APIGroups: []string{""}, APIVersions: []string{"v1"}, Resources: []string{"secrets"}},
					},
				}}},
				Validations: []admissionv1.Validation{{
					Expression: `request.dryRun || object.metadata.name != "rollback-0-bootstrap"`,
					Message:    "refused by test policy",
				}},
			},
		}
		deny := admissionv1.Deny
		binding := &admissionv1.ValidatingAdmissionPolicyBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "forge-it-refuse-bootstrap"},
			Spec: admissionv1.ValidatingAdmissionPolicyBindingSpec{
				PolicyName: "forge-it-refuse-bootstrap", ValidationActions: []admissionv1.ValidationAction{deny},
			},
		}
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
		availableHost(parent, "pv-rb")
		// The policy takes a moment to be enforced: probe it as admin.
		probe := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "rollback-0-bootstrap"}}
		deadline := time.Now().Add(30 * time.Second)
		for {
			_, err := cs.CoreV1().Secrets(nsA).Create(ctx, probe, metav1.CreateOptions{})
			if err != nil && strings.Contains(err.Error(), "refused by test policy") {
				break
			}
			if err == nil {
				_ = cs.CoreV1().Secrets(nsA).Delete(ctx, probe.Name, metav1.DeleteOptions{})
			}
			if time.Now().After(deadline) {
				t.Fatalf("policy not enforced: %v", err)
			}
			time.Sleep(200 * time.Millisecond)
		}
		res, err := prov.ProvisionNode(ctx, as("pia", prv, provisionReq("rollback-0", "pv-rb", false)))
		if err != nil {
			t.Fatal(err)
		}
		want := "PhysicalHost:undone Beskar7Cluster:undone Cluster:undone Beskar7Machine:undone Machine:undone Secret:failed"
		if outcomes(res.Msg.Steps) != want || !strings.Contains(res.Msg.Steps[5].Message, "refused by test policy") {
			t.Fatalf("got %s %q", outcomes(res.Msg.Steps), res.Msg.Steps[5].Message)
		}
		if _, ok := liveHost(t, nsA, "pv-rb").GetLabels()[pinLabel]; ok {
			t.Fatal("pin label left behind")
		}
		if exists(t, gvrMachine, "rollback-0") || exists(t, gvrB7Machine, "rollback-0") ||
			exists(t, gvrCluster, "rollback-0-cl") || exists(t, gvrB7Cluster, "rollback-0-cl") {
			t.Fatal("objects left behind after undo")
		}
	})
}
