//go:build integration

// Package integration runs the gateway's Kubernetes-facing services against a
// real API server (envtest: kube-apiserver and etcd, no controllers) with the
// Beskar7 CRDs installed. It checks behaviour that unit tests with fakes
// cannot: RBAC decisions made by the API server under impersonation, the
// gateway's own minimal rights, JSON Patch application and watch streams.
//
// Run with `make gateway-integration` (needs envtest binaries; see the
// Makefile).
package integration

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/envtest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/metrics"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
	"github.com/beskar7/forge/gateway/internal/system"
	"github.com/beskar7/forge/gateway/internal/users"
)

const (
	nsA         = "forge-it-a"
	nsB         = "forge-it-b"
	viewers     = "forge:viewers"
	operators   = "forge:operators"
	bindingAnn  = "infrastructure.cluster.x-k8s.io/claim-binding"
	bindingVal  = "hmac-sha256:0123456789abcdef"
	gatewayUser = "forge-gateway"
)

var (
	hostGVR  = schema.GroupVersionResource{Group: "infrastructure.cluster.x-k8s.io", Version: "v1beta2", Resource: "physicalhosts"}
	hostKind = &forgev1.KindRef{Group: "infrastructure.cluster.x-k8s.io", Kind: "PhysicalHost"}

	admin    *rest.Config // envtest's admin, used only for fixtures
	gwConfig *rest.Config // the gateway's own identity
	client   forgev1alpha1connect.ResourceServiceClient
	hostOps  forgev1alpha1connect.HostOperationsServiceClient
	creds    forgev1alpha1connect.CredentialsServiceClient
	prov     forgev1alpha1connect.ProvisioningServiceClient
	sys      forgev1alpha1connect.SystemServiceClient
	um       forgev1alpha1connect.UserManagementServiceClient

	apiAuditLog string
)

func TestMain(m *testing.M) {
	os.Exit(run(m))
}

func run(m *testing.M) int {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		slog.Error("KUBEBUILDER_ASSETS is not set; run `make gateway-integration`")
		return 1
	}
	// Set explicitly: unset, envtest follows USE_EXISTING_CLUSTER to whatever
	// cluster the user's kubeconfig names.
	existing := false
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{filepath.Join("testdata", "crds")},
		ErrorIfCRDPathMissing: true,
		UseExistingCluster:    &existing,
	}
	// The API server's own audit log, with the rule the install guide gives.
	auditDir, err := os.MkdirTemp("", "forge-audit")
	if err != nil {
		slog.Error("audit directory", "err", err)
		return 1
	}
	defer func() { _ = os.RemoveAll(auditDir) }()
	apiAuditLog = filepath.Join(auditDir, "audit.log")
	policy := filepath.Join(auditDir, "policy.yaml")
	if err := os.WriteFile(policy, []byte(`apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: [RequestReceived]
rules:
  - level: None
    users: ["`+gatewayUser+`"]
    resources: [{group: authorization.k8s.io}]
  - level: Metadata
    users: ["`+gatewayUser+`"]
    verbs: [create, update, patch, delete]
`), 0o600); err != nil {
		slog.Error("audit policy", "err", err)
		return 1
	}
	env.ControlPlane.GetAPIServer().Configure().Set("audit-policy-file", policy).Set("audit-log-path", apiAuditLog)
	cfg, err := env.Start()
	if err != nil {
		slog.Error("start envtest", "err", err)
		return 1
	}
	defer func() { _ = env.Stop() }()
	admin = cfg

	// The gateway authenticates as its own user holding exactly the chart's
	// impersonator ClusterRole and nothing else.
	gw, err := env.AddUser(envtest.User{Name: gatewayUser}, nil)
	if err != nil {
		slog.Error("add gateway user", "err", err)
		return 1
	}
	gwConfig = gw.Config()

	if err := fixtures(context.Background()); err != nil {
		slog.Error("fixtures", "err", err)
		return 1
	}

	cluster, err := kube.New("test", "Test", gwConfig)
	if err != nil {
		slog.Error("cluster", "err", err)
		return 1
	}
	svc := resources.NewService(clusters.NewRegistry(cluster), resources.DefaultPolicies(),
		audit.New(io.Discard, slog.New(slog.DiscardHandler)), 8)
	path, h := forgev1alpha1connect.NewResourceServiceHandler(svc)
	mux := http.NewServeMux()
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewHostOperationsServiceHandler(svc)
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewCredentialsServiceHandler(credentials.NewService(clusters.NewRegistry(cluster),
		audit.New(io.Discard, slog.New(slog.DiscardHandler))))
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewProvisioningServiceHandler(provisioning.NewService(clusters.NewRegistry(cluster),
		audit.New(io.Discard, slog.New(slog.DiscardHandler))))
	mux.Handle(path, identityFromHeaders(h))
	promSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		promQueries.Add(1)
		_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
	}))
	defer promSrv.Close()
	prom, err := metrics.New(metrics.Config{URL: promSrv.URL})
	if err != nil {
		slog.Error("prometheus", "err", err)
		return 1
	}
	path, h = forgev1alpha1connect.NewSystemServiceHandler(system.New(clusters.NewRegistry(cluster), "oidc", nsB, nsA).WithMetrics(prom, slog.Default()))
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewUserManagementServiceHandler(users.NewService(clusters.NewRegistry(cluster),
		audit.New(io.Discard, slog.New(slog.DiscardHandler)), usersConfig))
	mux.Handle(path, identityFromHeaders(h))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	client = forgev1alpha1connect.NewResourceServiceClient(srv.Client(), srv.URL)
	hostOps = forgev1alpha1connect.NewHostOperationsServiceClient(srv.Client(), srv.URL)
	creds = forgev1alpha1connect.NewCredentialsServiceClient(srv.Client(), srv.URL)
	prov = forgev1alpha1connect.NewProvisioningServiceClient(srv.Client(), srv.URL)
	sys = forgev1alpha1connect.NewSystemServiceClient(srv.Client(), srv.URL)
	um = forgev1alpha1connect.NewUserManagementServiceClient(srv.Client(), srv.URL)

	return m.Run()
}

// promQueries counts what reached the stand-in for Prometheus.
var promQueries atomic.Int32

// identityFromHeaders stands in for the session middleware: the identity a
// session would carry comes from test headers. Authentication itself is
// covered by the auth package tests and the OIDC end-to-end test.
func identityFromHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user := r.Header.Get("X-Test-User")
		if user == "" {
			http.Error(w, "no identity", http.StatusUnauthorized)
			return
		}
		var groups []string
		if g := r.Header.Get("X-Test-Groups"); g != "" {
			groups = strings.Split(g, ",")
		}
		next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{Username: user, Groups: groups})))
	})
}

func as[T any](user string, groups []string, msg *T) *connect.Request[T] {
	req := connect.NewRequest(msg)
	req.Header().Set("X-Test-User", user)
	if len(groups) > 0 {
		req.Header().Set("X-Test-Groups", strings.Join(groups, ","))
	}
	return req
}

var (
	viewer   = []string{viewers}
	operator = []string{operators}
)

func fixtures(ctx context.Context) error {
	cs, err := kubernetes.NewForConfig(admin)
	if err != nil {
		return err
	}
	for _, ns := range []string{nsA, nsB} {
		if _, err := cs.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}, metav1.CreateOptions{}); err != nil {
			return err
		}
	}
	rules := func(verbs ...string) []rbacv1.PolicyRule {
		return []rbacv1.PolicyRule{
			{APIGroups: []string{"infrastructure.cluster.x-k8s.io"}, Resources: []string{"physicalhosts"}, Verbs: verbs},
			// Operators can read Secrets through Kubernetes; Forge must still refuse.
			{APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"get", "list"}},
		}
	}
	roles := []*rbacv1.ClusterRole{
		{ObjectMeta: metav1.ObjectMeta{Name: "forge-it-impersonator"},
			Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"users", "groups"}, Verbs: []string{"impersonate"}}}},
		{ObjectMeta: metav1.ObjectMeta{Name: "forge-it-viewer"}, Rules: rules("get", "list", "watch")[:1]},
		{ObjectMeta: metav1.ObjectMeta{Name: "forge-it-operator"}, Rules: rules("get", "list", "watch", "create", "update", "patch", "delete")},
	}
	for _, r := range roles {
		if _, err := cs.RbacV1().ClusterRoles().Create(ctx, r, metav1.CreateOptions{}); err != nil {
			return err
		}
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-impersonator"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "forge-it-impersonator"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: gatewayUser}},
	}, metav1.CreateOptions{}); err != nil {
		return err
	}
	// Both groups get access in namespace A only.
	for role, group := range map[string]string{"forge-it-viewer": viewers, "forge-it-operator": operators} {
		if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: role},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: role},
			Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: group}},
		}, metav1.CreateOptions{}); err != nil {
			return err
		}
	}
	if _, err := cs.CoreV1().Secrets(nsA).Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "bmc-credentials"},
		StringData: map[string]string{"password": "do-not-leak"},
	}, metav1.CreateOptions{}); err != nil {
		return err
	}
	return nil
}

// newHost creates a PhysicalHost as admin, with a redacted annotation set.
func newHost(t *testing.T, ns, name string) *unstructured.Unstructured {
	t.Helper()
	dc := dynamic.NewForConfigOrDie(admin)
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2",
		"kind":       "PhysicalHost",
		"metadata": map[string]any{
			"name": name, "namespace": ns,
			"labels":      map[string]any{"rack": "r1"},
			"annotations": map[string]any{bindingAnn: bindingVal},
		},
		"spec": map[string]any{
			"redfishConnection": map[string]any{"address": "https://bmc.example.test", "credentialsSecretRef": "bmc-credentials"},
		},
	}}
	out, err := dc.Resource(hostGVR).Namespace(ns).Create(context.Background(), u, metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create host: %v", err)
	}
	t.Cleanup(func() {
		_ = dc.Resource(hostGVR).Namespace(ns).Delete(context.Background(), name, metav1.DeleteOptions{})
	})
	return out
}

func liveHost(t *testing.T, ns, name string) *unstructured.Unstructured {
	t.Helper()
	u, err := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(ns).Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get host: %v", err)
	}
	return u
}

// waitAllowed waits until the API server acts on a new binding: it learns of
// it a moment after it was created.
func waitAllowed(t *testing.T, group, ns, verb, apiGroup, resource, sub, name string) {
	t.Helper()
	cs := kubernetes.NewForConfigOrDie(admin)
	for range 100 {
		r, err := cs.AuthorizationV1().SubjectAccessReviews().Create(t.Context(), &authorizationv1.SubjectAccessReview{
			Spec: authorizationv1.SubjectAccessReviewSpec{User: "forge:wait", Groups: []string{group}, ResourceAttributes: &authorizationv1.ResourceAttributes{
				Namespace: ns, Verb: verb, Group: apiGroup, Resource: resource, Subresource: sub, Name: name}},
		}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if r.Status.Allowed {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("%s never got %s on %s", group, verb, resource)
}

func ref(ns, name string) *forgev1.ObjectRef {
	return &forgev1.ObjectRef{Kind: hostKind, Namespace: ns, Name: name}
}

func wantCode(t *testing.T, err error, code connect.Code) {
	t.Helper()
	if err == nil {
		t.Fatalf("want %v, got success", code)
	}
	if got := connect.CodeOf(err); got != code {
		t.Fatalf("want %v, got %v: %v", code, got, err)
	}
}

func getObject(t *testing.T, groups []string, ns, name string) map[string]any {
	t.Helper()
	resp, err := client.Get(context.Background(), as("forge:alice", groups, &forgev1.GetRequest{Ref: ref(ns, name)}))
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(resp.Msg.Object.Json, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestGatewayHasNoDirectAccess(t *testing.T) {
	// Without impersonation the gateway's identity can read nothing: every
	// read below must be decided by the user's own RBAC.
	newHost(t, nsA, "direct")
	_, err := dynamic.NewForConfigOrDie(gwConfig).Resource(hostGVR).Namespace(nsA).List(context.Background(), metav1.ListOptions{})
	if !apierrors.IsForbidden(err) {
		t.Fatalf("gateway identity listed hosts directly: %v", err)
	}
	_, err = kubernetes.NewForConfigOrDie(gwConfig).CoreV1().Secrets(nsA).Get(context.Background(), "bmc-credentials", metav1.GetOptions{})
	if !apierrors.IsForbidden(err) {
		t.Fatalf("gateway identity read a Secret directly: %v", err)
	}
}

func TestImpersonatedRBAC(t *testing.T) {
	newHost(t, nsA, "rbac-a")
	newHost(t, nsB, "rbac-b")
	ctx := context.Background()

	resp, err := client.List(ctx, as("forge:alice", viewer, &forgev1.ListRequest{Kind: hostKind, Namespace: nsA}))
	if err != nil {
		t.Fatalf("viewer list in bound namespace: %v", err)
	}
	if len(resp.Msg.Items) != 1 {
		t.Fatalf("want 1 host, got %d", len(resp.Msg.Items))
	}
	if strings.Contains(string(resp.Msg.Items[0].Json), "managedFields") {
		t.Fatal("managedFields not stripped")
	}

	_, err = client.List(ctx, as("forge:alice", viewer, &forgev1.ListRequest{Kind: hostKind, Namespace: nsB}))
	wantCode(t, err, connect.CodePermissionDenied)
	_, err = client.List(ctx, as("forge:alice", viewer, &forgev1.ListRequest{Kind: hostKind}))
	wantCode(t, err, connect.CodePermissionDenied)
	_, err = client.List(ctx, as("forge:mallory", nil, &forgev1.ListRequest{Kind: hostKind, Namespace: nsA}))
	wantCode(t, err, connect.CodePermissionDenied)

	// CheckAccess reports the API server's decisions for the impersonated
	// identity: list in the bound namespace only, no update.
	access, err := client.CheckAccess(ctx, as("forge:alice", viewer, &forgev1.CheckAccessRequest{Checks: []*forgev1.AccessCheck{
		{Kind: hostKind, Namespace: nsA, Verb: "list"},
		{Kind: hostKind, Namespace: nsA, Verb: "update"},
		{Kind: hostKind, Namespace: nsB, Verb: "list"},
	}}))
	if err != nil {
		t.Fatalf("check access: %v", err)
	}
	got := []bool{}
	for _, r := range access.Msg.Results {
		got = append(got, r.Allowed)
	}
	if len(got) != 3 || !got[0] || got[1] || got[2] {
		t.Fatalf("access results = %v, want [true false false]", got)
	}
}

func TestSystemIdentitiesRefused(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		user   string
		groups []string
	}{
		{"system:admin", nil},
		{"forge:alice", []string{"system:masters"}},
	} {
		// Refused by the gateway before impersonation (Unauthenticated); an
		// API server 403 would surface as PermissionDenied and fail here.
		_, err := client.List(ctx, as(tc.user, tc.groups, &forgev1.ListRequest{Kind: hostKind, Namespace: nsA}))
		wantCode(t, err, connect.CodeUnauthenticated)
	}
}

func TestSecretsNeverServed(t *testing.T) {
	// The operator group may read Secrets through Kubernetes; Forge refuses
	// the kind before any request reaches the API server.
	ctx := context.Background()
	secretKind := &forgev1.KindRef{Kind: "Secret", Version: "v1"}
	_, err := client.Get(ctx, as("forge:olivia", operator, &forgev1.GetRequest{
		Ref: &forgev1.ObjectRef{Kind: secretKind, Namespace: nsA, Name: "bmc-credentials"}}))
	wantCode(t, err, connect.CodeInvalidArgument)
	_, err = client.List(ctx, as("forge:olivia", operator, &forgev1.ListRequest{Kind: secretKind, Namespace: nsA}))
	wantCode(t, err, connect.CodeInvalidArgument)
	ws, err := client.Watch(ctx, as("forge:olivia", operator, &forgev1.WatchRequest{Kind: secretKind, Namespace: nsA}))
	if err != nil {
		t.Fatal(err)
	}
	for ws.Receive() {
		t.Fatal("received a Secret watch event")
	}
	wantCode(t, ws.Err(), connect.CodeInvalidArgument)
}

func TestRedactionAndRestore(t *testing.T) {
	newHost(t, nsA, "redact")
	obj := getObject(t, operator, nsA, "redact")
	raw, _ := json.Marshal(obj)
	if strings.Contains(string(raw), bindingVal) {
		t.Fatal("binding annotation value left the gateway")
	}
	ann := obj["metadata"].(map[string]any)["annotations"].(map[string]any)
	if ann[bindingAnn] != resources.RedactedValue {
		t.Fatalf("annotation = %v, want the redaction marker", ann[bindingAnn])
	}

	// An unrelated edit that sends the marker back keeps the real value.
	obj["metadata"].(map[string]any)["labels"].(map[string]any)["rack"] = "r2"
	body, _ := json.Marshal(obj)
	if _, err := client.Update(context.Background(), as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}})); err != nil {
		t.Fatalf("update: %v", err)
	}
	live := liveHost(t, nsA, "redact")
	if live.GetAnnotations()[bindingAnn] != bindingVal {
		t.Fatalf("binding annotation changed to %q", live.GetAnnotations()[bindingAnn])
	}
	if live.GetLabels()["rack"] != "r2" {
		t.Fatalf("label not updated: %v", live.GetLabels())
	}

	// Editing the redacted value itself is refused.
	obj = getObject(t, operator, nsA, "redact")
	obj["metadata"].(map[string]any)["annotations"].(map[string]any)[bindingAnn] = "forged"
	body, _ = json.Marshal(obj)
	_, err := client.Update(context.Background(), as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	if err == nil {
		t.Fatal("edit of a redacted annotation succeeded")
	}
	if liveHost(t, nsA, "redact").GetAnnotations()[bindingAnn] != bindingVal {
		t.Fatal("binding annotation changed")
	}
}

func TestStatusRoundTrip(t *testing.T) {
	// A client that sends back the status it loaded (sanitized messages,
	// numbers decoded as float64 like JavaScript does) must be accepted.
	ctx := context.Background()
	created := newHost(t, nsA, "status")
	// Every field below is in the PhysicalHost v1beta2 status schema (the API
	// server prunes unknown fields).
	if err := unstructured.SetNestedField(created.Object, map[string]any{
		"state":        "Available",
		"errorMessage": "fetch https://user:secret@images.example.test/os.img failed",
		"conditions": []any{map[string]any{
			"type": "Ready", "status": "True", "reason": "Inspected",
			"observedGeneration": int64(9007199254740000),
			"message":            "authorized with Bearer abc.def.ghi",
			"lastTransitionTime": "2026-12-01T10:00:00Z",
		}},
	}, "status"); err != nil {
		t.Fatal(err)
	}
	if _, err := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).UpdateStatus(ctx, created, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("set status: %v", err)
	}
	obj := getObject(t, operator, nsA, "status")
	st, _ := obj["status"].(map[string]any)
	if st == nil {
		t.Fatal("no status returned")
	}
	raw, _ := json.Marshal(st)
	if strings.Contains(string(raw), "secret@") || strings.Contains(string(raw), "abc.def.ghi") ||
		strings.Count(string(raw), "[redacted]") < 2 {
		t.Fatalf("status not sanitized as expected: %s", raw)
	}
	if !strings.Contains(string(raw), "9007199254740000") {
		t.Fatalf("large integer missing from status: %s", raw)
	}
	obj["metadata"].(map[string]any)["labels"].(map[string]any)["rack"] = "r7"
	body, _ := json.Marshal(obj)
	if _, err := client.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}})); err != nil {
		t.Fatalf("update with the loaded status: %v", err)
	}
	if liveHost(t, nsA, "status").GetLabels()["rack"] != "r7" {
		t.Fatal("label not updated")
	}
}

func TestProtectedPathsRejected(t *testing.T) {
	newHost(t, nsA, "protected")
	before := liveHost(t, nsA, "protected").GetResourceVersion()
	for name, mutate := range map[string]func(map[string]any){
		"consumerRef": func(o map[string]any) {
			o["spec"].(map[string]any)["consumerRef"] = map[string]any{"kind": "Beskar7Machine", "name": "stolen", "namespace": nsA}
		},
		"finalizers": func(o map[string]any) {
			o["metadata"].(map[string]any)["finalizers"] = []any{"example.test/hold"}
		},
		"status": func(o map[string]any) { o["status"] = map[string]any{"state": "Available"} },
		"protected annotation": func(o map[string]any) {
			o["metadata"].(map[string]any)["annotations"].(map[string]any)["infrastructure.cluster.x-k8s.io/force-release"] = "true"
		},
		"protected label": func(o map[string]any) {
			o["metadata"].(map[string]any)["labels"].(map[string]any)["cluster.x-k8s.io/cluster-name"] = "other"
		},
	} {
		t.Run(name, func(t *testing.T) {
			obj := getObject(t, operator, nsA, "protected")
			mutate(obj)
			body, _ := json.Marshal(obj)
			_, err := client.Update(context.Background(), as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
			wantCode(t, err, connect.CodeInvalidArgument)
		})
	}
	if after := liveHost(t, nsA, "protected").GetResourceVersion(); after != before {
		t.Fatalf("object changed (%s -> %s) although every edit was refused", before, after)
	}
}

func TestUpdateConflictsAndRBAC(t *testing.T) {
	newHost(t, nsA, "conflict")
	ctx := context.Background()
	stale := getObject(t, operator, nsA, "conflict")

	// Someone else changes the object first.
	dc := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA)
	live := liveHost(t, nsA, "conflict")
	live.SetLabels(map[string]string{"rack": "r9"})
	if _, err := dc.Update(ctx, live, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}

	stale["metadata"].(map[string]any)["labels"].(map[string]any)["rack"] = "r3"
	body, _ := json.Marshal(stale)
	_, err := client.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodeAborted)

	// A viewer's edit is refused by the API server's RBAC under impersonation.
	fresh := getObject(t, viewer, nsA, "conflict")
	fresh["metadata"].(map[string]any)["labels"].(map[string]any)["rack"] = "r4"
	body, _ = json.Marshal(fresh)
	_, err = client.Update(ctx, as("forge:alice", viewer, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodePermissionDenied)

	// Dry run validates without persisting.
	resp, err := client.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}, DryRun: true}))
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if !resp.Msg.Result.DryRun || len(resp.Msg.Result.Operations) != 1 {
		t.Fatalf("dry run result = %+v", resp.Msg.Result)
	}
	if liveHost(t, nsA, "conflict").GetLabels()["rack"] != "r9" {
		t.Fatal("dry run persisted")
	}
}

// TestWatchLimit checks that one user cannot hold unlimited streams, that the
// limit is per user, and that closing a stream frees its place. The service
// under test allows 8.
func TestWatchLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	before, err := client.List(ctx, as("forge:alice", viewer, &forgev1.ListRequest{Kind: hostKind, Namespace: nsA}))
	if err != nil {
		t.Fatal(err)
	}
	version := before.Msg.ResourceVersion // the host below is the first event
	open := func(user string) (*connect.ServerStreamForClient[forgev1.WatchResponse], context.CancelFunc, error) {
		sctx, stop := context.WithCancel(ctx)
		st, err := client.Watch(sctx, as(user, viewer, &forgev1.WatchRequest{Kind: hostKind, Namespace: nsA, ResourceVersion: version}))
		if err != nil {
			stop()
			return nil, nil, err
		}
		if !st.Receive() { // the first message, or the refusal
			stop()
			return nil, nil, st.Err()
		}
		return st, stop, nil
	}
	hosts := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA)
	if _, err := hosts.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2",
		"kind":       "PhysicalHost",
		"metadata":   map[string]any{"name": "watch-limit", "namespace": nsA},
		"spec": map[string]any{
			"redfishConnection": map[string]any{"address": "https://bmc3.example.test", "credentialsSecretRef": "bmc-credentials"},
		},
	}}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = hosts.Delete(context.Background(), "watch-limit", metav1.DeleteOptions{}) })
	var stops []context.CancelFunc
	defer func() {
		for _, s := range stops {
			s()
		}
	}()
	for i := range 8 {
		_, stop, err := open("forge:alice")
		if err != nil {
			t.Fatalf("stream %d: %v", i+1, err)
		}
		stops = append(stops, stop)
	}
	_, _, err = open("forge:alice")
	wantCode(t, err, connect.CodeResourceExhausted)
	_, stop, err := open("forge:bob")
	if err != nil {
		t.Fatalf("another user was refused too: %v", err)
	}
	stop()
	stops[0]()
	for {
		_, stop, err := open("forge:alice")
		if err == nil {
			stop()
			return
		}
		if connect.CodeOf(err) != connect.CodeResourceExhausted {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestWatch(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	denied, err := client.Watch(ctx, as("forge:alice", viewer, &forgev1.WatchRequest{Kind: hostKind, Namespace: nsB, ResourceVersion: "1"}))
	if err != nil {
		t.Fatal(err)
	}
	for denied.Receive() {
		t.Fatal("received an event from a namespace the viewer cannot read")
	}
	wantCode(t, denied.Err(), connect.CodePermissionDenied)

	// These would replay the whole inventory into the stream.
	for _, v := range []string{"", "0"} {
		replay, err := client.Watch(ctx, as("forge:alice", viewer, &forgev1.WatchRequest{Kind: hostKind, Namespace: nsA, ResourceVersion: v}))
		if err != nil {
			t.Fatal(err)
		}
		if replay.Receive() {
			t.Errorf("a watch from version %q was opened", v)
		}
		wantCode(t, replay.Err(), connect.CodeInvalidArgument)
	}

	list, err := client.List(ctx, as("forge:alice", viewer, &forgev1.ListRequest{Kind: hostKind, Namespace: nsA}))
	if err != nil {
		t.Fatal(err)
	}
	stream, err := client.Watch(ctx, as("forge:alice", viewer, &forgev1.WatchRequest{
		Kind: hostKind, Namespace: nsA, ResourceVersion: list.Msg.ResourceVersion}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stream.Close() }()

	newHost(t, nsA, "watched")
	next := func(want forgev1.WatchResponse_Type) map[string]any {
		t.Helper()
		for stream.Receive() {
			ev := stream.Msg()
			if ev.Type == forgev1.WatchResponse_TYPE_BOOKMARK {
				continue
			}
			var m map[string]any
			if err := json.Unmarshal(ev.Object.Json, &m); err != nil {
				t.Fatal(err)
			}
			if m["metadata"].(map[string]any)["name"] != "watched" {
				continue
			}
			if ev.Type != want {
				t.Fatalf("event type = %v, want %v", ev.Type, want)
			}
			return m
		}
		t.Fatalf("stream ended: %v", stream.Err())
		return nil
	}
	added := next(forgev1.WatchResponse_TYPE_ADDED)
	raw, _ := json.Marshal(added)
	if strings.Contains(string(raw), bindingVal) {
		t.Fatal("watch event carried the binding annotation value")
	}

	live := liveHost(t, nsA, "watched")
	live.SetLabels(map[string]string{"rack": "r5"})
	if _, err := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).Update(ctx, live, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	modified := next(forgev1.WatchResponse_TYPE_MODIFIED)
	if modified["metadata"].(map[string]any)["labels"].(map[string]any)["rack"] != "r5" {
		t.Fatalf("modified event = %v", modified["metadata"])
	}

	if err := dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).Delete(ctx, "watched", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	next(forgev1.WatchResponse_TYPE_DELETED)
}

func TestCreateAndDelete(t *testing.T) {
	ctx := context.Background()
	host := map[string]any{
		"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2",
		"kind":       "PhysicalHost",
		"metadata":   map[string]any{"name": "created", "namespace": nsA},
		"spec": map[string]any{
			"redfishConnection": map[string]any{"address": "https://bmc2.example.test", "credentialsSecretRef": "bmc-credentials"},
		},
	}
	t.Cleanup(func() {
		_ = dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).Delete(ctx, "created", metav1.DeleteOptions{})
	})

	// A claim set at creation would bypass the machine controller.
	claimed := deepCopy(host)
	claimed["spec"].(map[string]any)["consumerRef"] = map[string]any{"kind": "Beskar7Machine", "name": "m", "namespace": nsA}
	body, _ := json.Marshal(claimed)
	_, err := client.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodeInvalidArgument)

	body, _ = json.Marshal(host)
	_, err = client.Create(ctx, as("forge:alice", viewer, &forgev1.CreateRequest{Object: &forgev1.Object{Json: body}}))
	wantCode(t, err, connect.CodePermissionDenied)

	resp, err := client.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{Object: &forgev1.Object{Json: body}}))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	var created map[string]any
	_ = json.Unmarshal(resp.Msg.Result.Object.Json, &created)
	md := created["metadata"].(map[string]any)
	rv, uid := md["resourceVersion"].(string), md["uid"].(string)
	target := ref(nsA, "created")
	target.Uid = uid

	_, err = client.Delete(ctx, as("forge:alice", viewer, &forgev1.DeleteRequest{Ref: target, ResourceVersion: rv}))
	wantCode(t, err, connect.CodePermissionDenied)
	stale := ref(nsA, "created")
	stale.Uid = "00000000-0000-0000-0000-000000000000"
	if _, err = client.Delete(ctx, as("forge:olivia", operator, &forgev1.DeleteRequest{Ref: stale, ResourceVersion: rv})); err == nil {
		t.Fatal("delete with a wrong uid succeeded")
	}
	if _, err = client.Delete(ctx, as("forge:olivia", operator, &forgev1.DeleteRequest{Ref: target, ResourceVersion: "1"})); err == nil {
		t.Fatal("delete with a stale resourceVersion succeeded")
	}
	if _, err := client.Delete(ctx, as("forge:olivia", operator, &forgev1.DeleteRequest{Ref: target, ResourceVersion: rv})); err != nil {
		t.Fatalf("delete: %v", err)
	}
	_, err = dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).Get(ctx, "created", metav1.GetOptions{})
	if !apierrors.IsNotFound(err) {
		t.Fatalf("host still exists: %v", err)
	}
}

func deepCopy(m map[string]any) map[string]any {
	b, _ := json.Marshal(m)
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		panic(errors.Join(errors.New("deep copy"), err))
	}
	return out
}
