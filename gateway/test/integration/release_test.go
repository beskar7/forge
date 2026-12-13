//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"connectrpc.com/connect"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/resources"
)

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// afterRead returns a gateway service that runs change once, right after the
// gateway has read the object at path and before it writes.
func afterRead(t *testing.T, path string, change func()) *resources.Service {
	t.Helper()
	cfg := rest.CopyConfig(gwConfig)
	done := false
	cfg.WrapTransport = func(next http.RoundTripper) http.RoundTripper {
		return roundTripper(func(r *http.Request) (*http.Response, error) {
			resp, err := next.RoundTrip(r)
			if !done && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, path) {
				done = true
				change()
			}
			return resp, err
		})
	}
	c, err := kube.New("race", "Race", cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if !done {
			t.Error("the object was never read")
		}
	})
	return resources.NewService(clusters.NewRegistry(c), resources.DefaultPolicies(), audit.New(io.Discard, slog.New(slog.DiscardHandler)), 1)
}

// A claim that lands between the gateway's check and its delete must win.
func TestDeleteHostClaimedDuringTheCheck(t *testing.T) {
	ctx := auth.WithIdentity(context.Background(), &auth.Identity{Username: "forge:olivia", Groups: operator})
	hosts := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA)
	h := newHost(t, nsA, "raced")
	svc := afterRead(t, "/physicalhosts/raced", func() {
		claim := []byte(`{"spec":{"consumerRef":{"kind":"Beskar7Machine","namespace":"` + nsA + `","name":"worker-0"}}}`)
		if _, err := hosts.Patch(ctx, "raced", types.MergePatchType, claim, metav1.PatchOptions{}); err != nil {
			t.Error(err)
		}
	})
	r := ref(nsA, "raced")
	r.Uid = string(h.GetUID())
	_, err := svc.Delete(ctx, connect.NewRequest(&forgev1.DeleteRequest{Ref: r, ResourceVersion: h.GetResourceVersion()}))
	wantCode(t, err, connect.CodeAborted)
	if _, err := hosts.Get(ctx, "raced", metav1.GetOptions{}); err != nil {
		t.Fatalf("the claimed host is gone: %v", err)
	}
}

func TestDeleteClaimedHost(t *testing.T) {
	ctx := context.Background()
	hosts := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA)
	// allow is HostOperationsService.DeleteClaimedHost; without it, the
	// ordinary ResourceService.Delete.
	del := func(h *unstructured.Unstructured, rv string, allow bool) error {
		r := ref(nsA, h.GetName())
		r.Uid = string(h.GetUID())
		var err error
		if allow {
			// A misleading kind is ignored: the call deletes PhysicalHosts only.
			r.Kind = &forgev1.KindRef{Group: "cluster.x-k8s.io", Kind: "Machine"}
			_, err = hostOps.DeleteClaimedHost(ctx, as("forge:olivia", operator,
				&forgev1.DeleteClaimedHostRequest{Ref: r, ResourceVersion: rv}))
		} else {
			_, err = client.Delete(ctx, as("forge:olivia", operator, &forgev1.DeleteRequest{Ref: r, ResourceVersion: rv}))
		}
		return err
	}

	h := newHost(t, nsA, "claimed")
	free := h.GetResourceVersion()
	wantCode(t, del(h, "", false), connect.CodeInvalidArgument)

	// A machine claims the host after the operator loaded it.
	claim := []byte(`{"spec":{"consumerRef":{"kind":"Beskar7Machine","namespace":"` + nsA + `","name":"worker-0"}}}`)
	h, err := hosts.Patch(ctx, h.GetName(), types.MergePatchType, claim, metav1.PatchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	wantCode(t, del(h, free, false), connect.CodeAborted)
	wantCode(t, del(h, free, true), connect.CodeAborted)

	err = del(h, h.GetResourceVersion(), false)
	wantCode(t, err, connect.CodeFailedPrecondition)
	if !strings.Contains(err.Error(), "Beskar7Machine "+nsA+"/worker-0") {
		t.Fatalf("the refusal does not name the machine: %v", err)
	}
	if _, err := hosts.Get(ctx, h.GetName(), metav1.GetOptions{}); err != nil {
		t.Fatalf("a refused delete removed the host: %v", err)
	}
	if err := del(h, h.GetResourceVersion(), true); err != nil {
		t.Fatalf("delete claimed host: %v", err)
	}
	if _, err := hosts.Get(ctx, h.GetName(), metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("host still exists: %v", err)
	}

	// The deprecated allow_claimed is honoured until forge.v1alpha1 is replaced.
	h = newHost(t, nsA, "claimed-old")
	if h, err = hosts.Patch(ctx, h.GetName(), types.MergePatchType, claim, metav1.PatchOptions{}); err != nil {
		t.Fatal(err)
	}
	r := ref(nsA, h.GetName())
	r.Uid = string(h.GetUID())
	if _, err := client.Delete(ctx, as("forge:olivia", operator,
		&forgev1.DeleteRequest{Ref: r, ResourceVersion: h.GetResourceVersion(), AllowClaimed: true})); err != nil { //nolint:staticcheck // the deprecated field is what is tested
		t.Fatalf("delete with allow_claimed: %v", err)
	}
}

func TestForceRelease(t *testing.T) {
	ctx := context.Background()
	const releasers = "forge:releasers"
	cs := kubernetes.NewForConfigOrDie(admin)
	if _, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-releaser"},
		Rules: []rbacv1.PolicyRule{{APIGroups: []string{"infrastructure.cluster.x-k8s.io"},
			Resources: []string{"beskar7machines"}, Verbs: []string{"get", "patch"}}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-releaser"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-releaser"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: releasers}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}

	machines := dynamic.NewForConfigOrDie(admin).Resource(gvrB7Machine).Namespace(nsA)
	const annotation = "infrastructure.cluster.x-k8s.io/force-release"
	create := func(t *testing.T, name string, owned bool, annotations map[string]any) *unstructured.Unstructured {
		t.Helper()
		md := map[string]any{"name": name, "namespace": nsA, "annotations": annotations,
			"finalizers": []any{"beskar7machine.infrastructure.cluster.x-k8s.io"}}
		if owned {
			md["ownerReferences"] = []any{map[string]any{"apiVersion": "cluster.x-k8s.io/v1beta2", "kind": "Machine",
				"name": name, "uid": "11111111-1111-1111-1111-111111111111"}}
		}
		m, err := machines.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2", "kind": "Beskar7Machine", "metadata": md,
			"spec": map[string]any{
				"inspectionImageURL": "https://boot.example.invalid/inspector",
				"targetImageURL":     "http://images.example.invalid/kairos.raw",
				"targetImageDigest":  "sha256:" + strings.Repeat("a", 64),
			},
		}}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = machines.Patch(ctx, name, types.MergePatchType, []byte(`{"metadata":{"finalizers":null}}`), metav1.PatchOptions{})
			_ = machines.Delete(ctx, name, metav1.DeleteOptions{})
		})
		return m
	}
	// The finalizer keeps the deleted machine, as while Beskar7 releases its host.
	startDelete := func(t *testing.T, name string) *unstructured.Unstructured {
		t.Helper()
		if err := machines.Delete(ctx, name, metav1.DeleteOptions{}); err != nil {
			t.Fatal(err)
		}
		m, err := machines.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	buf, rc, _, _, hc := auditRig(t, nil)
	release := func(m *unstructured.Unstructured, groups ...string) error {
		buf.Reset()
		_, err := hc.ForceReleaseHost(ctx, as("forge:olivia", groups, &forgev1.ForceReleaseHostRequest{
			Ref:             &forgev1.ObjectRef{Namespace: nsA, Name: m.GetName(), Uid: string(m.GetUID())},
			ResourceVersion: m.GetResourceVersion()}))
		outcome := strings.Fields(brief(t, buf)[0])
		if (err == nil) != (outcome[3] == "success") || outcome[0] != "force-release-host" || outcome[2] != m.GetName() {
			t.Errorf("error %v, record %v", err, outcome)
		}
		return err
	}
	annotated := func(t *testing.T, name string) bool {
		t.Helper()
		m, err := machines.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return m.GetAnnotations()[annotation] == "true"
	}

	t.Run("only while the machine is being deleted", func(t *testing.T) {
		loaded := create(t, "fr-owned", true, map[string]any{"note": "kept"})
		wantCode(t, release(loaded, releasers), connect.CodeFailedPrecondition)
		if annotated(t, "fr-owned") {
			t.Fatal("a live machine was annotated")
		}
		deleting := startDelete(t, "fr-owned")
		wantCode(t, release(loaded, releasers), connect.CodeAborted)
		wantCode(t, release(deleting, viewers), connect.CodePermissionDenied)
		if err := release(deleting, releasers); err != nil {
			t.Fatalf("force release: %v", err)
		}
		if !annotated(t, "fr-owned") {
			t.Fatal("the annotation was not set")
		}
		m, _ := machines.Get(ctx, "fr-owned", metav1.GetOptions{})
		if m.GetAnnotations()["note"] != "kept" || len(m.GetFinalizers()) != 1 || len(m.GetOwnerReferences()) != 1 {
			t.Fatalf("other metadata changed: %v", m.Object["metadata"])
		}
	})

	t.Run("not when the machine changes during the check", func(t *testing.T) {
		create(t, "fr-raced", true, nil)
		m := startDelete(t, "fr-raced")
		svc := afterRead(t, "/beskar7machines/fr-raced", func() {
			move := []byte(`{"metadata":{"annotations":{"clusterctl.cluster.x-k8s.io/delete-for-move":""}}}`)
			if _, err := machines.Patch(ctx, "fr-raced", types.MergePatchType, move, metav1.PatchOptions{}); err != nil {
				t.Error(err)
			}
		})
		_, err := svc.ForceReleaseHost(auth.WithIdentity(ctx, &auth.Identity{Username: "forge:olivia", Groups: []string{releasers}}),
			connect.NewRequest(&forgev1.ForceReleaseHostRequest{
				Ref:             &forgev1.ObjectRef{Namespace: nsA, Name: m.GetName(), Uid: string(m.GetUID())},
				ResourceVersion: m.GetResourceVersion()}))
		wantCode(t, err, connect.CodeAborted)
		if annotated(t, "fr-raced") {
			t.Fatal("the changed machine was annotated")
		}
	})

	t.Run("not where Beskar7 would not act or must keep the host", func(t *testing.T) {
		create(t, "fr-unowned", false, nil)
		wantCode(t, release(startDelete(t, "fr-unowned"), releasers), connect.CodeFailedPrecondition)
		create(t, "fr-moving", true, map[string]any{"clusterctl.cluster.x-k8s.io/delete-for-move": ""})
		wantCode(t, release(startDelete(t, "fr-moving"), releasers), connect.CodeFailedPrecondition)
		if annotated(t, "fr-unowned") || annotated(t, "fr-moving") {
			t.Fatal("a refused force release set the annotation")
		}
	})

	t.Run("the deprecated ResourceService.ForceRelease still works", func(t *testing.T) {
		create(t, "fr-old", true, nil)
		m := startDelete(t, "fr-old")
		buf.Reset()
		_, err := rc.ForceRelease(ctx, as("forge:olivia", []string{releasers}, &forgev1.ForceReleaseRequest{ //nolint:staticcheck // the deprecated call is what is tested
			Ref:             &forgev1.ObjectRef{Namespace: nsA, Name: m.GetName(), Uid: string(m.GetUID())},
			ResourceVersion: m.GetResourceVersion()}))
		if err != nil {
			t.Fatalf("force release: %v", err)
		}
		if outcome := strings.Fields(brief(t, buf)[0]); outcome[0] != "force-release" || outcome[3] != "success" {
			t.Errorf("record %v", outcome)
		}
		if !annotated(t, "fr-old") {
			t.Fatal("the annotation was not set")
		}
	})
}

// Deleting a Machine releases its host; one that a control plane manages is refused.
func TestDeleteMachine(t *testing.T) {
	ctx := context.Background()
	const releasers = "forge:machine-deleters"
	cs := kubernetes.NewForConfigOrDie(admin)
	if _, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-machine-deleter"},
		Rules: []rbacv1.PolicyRule{{APIGroups: []string{"cluster.x-k8s.io"},
			Resources: []string{"machines"}, Verbs: []string{"get", "delete"}}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-machine-deleter"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-machine-deleter"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: releasers}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	machines := dynamic.NewForConfigOrDie(admin).Resource(
		schema.GroupVersionResource{Group: "cluster.x-k8s.io", Version: "v1beta2", Resource: "machines"}).Namespace(nsA)
	create := func(name string, owner map[string]any) *unstructured.Unstructured {
		md := map[string]any{"name": name, "namespace": nsA}
		if owner != nil {
			owner["name"], owner["uid"] = "owner", "11111111-1111-1111-1111-111111111111"
			md["ownerReferences"] = []any{owner}
		}
		m, err := machines.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "cluster.x-k8s.io/v1beta2", "kind": "Machine", "metadata": md,
			"spec": map[string]any{
				"clusterName":       "c",
				"bootstrap":         map[string]any{"dataSecretName": "s"},
				"infrastructureRef": map[string]any{"apiGroup": "infrastructure.cluster.x-k8s.io", "kind": "Beskar7Machine", "name": name},
			},
		}}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = machines.Delete(ctx, name, metav1.DeleteOptions{}) })
		return m
	}
	del := func(m *unstructured.Unstructured, groups ...string) error {
		_, err := client.Delete(ctx, as("forge:olivia", groups, &forgev1.DeleteRequest{
			Ref: &forgev1.ObjectRef{Kind: &forgev1.KindRef{Group: "cluster.x-k8s.io", Kind: "Machine"},
				Namespace: nsA, Name: m.GetName(), Uid: string(m.GetUID())},
			ResourceVersion: m.GetResourceVersion()}))
		return err
	}
	cp := create("del-cp", map[string]any{"apiVersion": "controlplane.cluster.x-k8s.io/v1beta2", "kind": "KubeadmControlPlane"})
	wantCode(t, del(cp, releasers), connect.CodeFailedPrecondition)
	worker := create("del-worker", map[string]any{"apiVersion": "cluster.x-k8s.io/v1beta2", "kind": "MachineSet"})
	wantCode(t, del(worker, viewers), connect.CodePermissionDenied)
	stale := worker.DeepCopy()
	stale.SetResourceVersion("1")
	wantCode(t, del(stale, releasers), connect.CodeAborted)
	if err := del(worker, releasers); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := machines.Get(ctx, "del-worker", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("machine still exists: %v", err)
	}
	// Creating and editing Machines stays outside the generic service.
	body, _ := json.Marshal(cp.Object)
	_, err := client.Update(ctx, as("forge:olivia", []string{releasers}, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodePermissionDenied)
}
