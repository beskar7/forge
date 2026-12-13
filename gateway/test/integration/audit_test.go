//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/provisioning"
	"github.com/beskar7/forge/gateway/internal/resources"
)

type auditEvent struct {
	AuditID, Verb          string
	User, ImpersonatedUser struct{ Username string }
}

func apiLog() string {
	raw, _ := os.ReadFile(apiAuditLog)
	return string(raw)
}

// apiEvent finds the event with the given ID in the API server's audit log.
func apiEvent(t *testing.T, id string) auditEvent {
	t.Helper()
	for range 50 {
		raw, _ := os.ReadFile(apiAuditLog)
		for _, l := range bytes.Split(raw, []byte("\n")) {
			var ev auditEvent
			if json.Unmarshal(l, &ev) == nil && id != "" && ev.AuditID == id {
				return ev
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("the API server has no event %q", id)
	return auditEvent{}
}

// auditRig serves the services with their records going to the buffer. fault,
// if set, stands between the gateway and the API server.
func auditRig(t *testing.T, fault func(next http.RoundTripper, r *http.Request) (*http.Response, error)) (*bytes.Buffer,
	forgev1alpha1connect.ResourceServiceClient, forgev1alpha1connect.CredentialsServiceClient, forgev1alpha1connect.ProvisioningServiceClient,
	forgev1alpha1connect.HostOperationsServiceClient) {
	t.Helper()
	cfg := rest.CopyConfig(gwConfig)
	if fault != nil {
		cfg.WrapTransport = func(next http.RoundTripper) http.RoundTripper {
			return roundTripper(func(r *http.Request) (*http.Response, error) { return fault(next, r) })
		}
	}
	c, err := kube.New("audit", "Audit", cfg)
	if err != nil {
		t.Fatal(err)
	}
	buf := &bytes.Buffer{}
	log := audit.New(buf, slog.New(slog.DiscardHandler))
	reg := clusters.NewRegistry(c)
	loud, quiet := connect.WithInterceptors(log.Interceptor(true)), connect.WithInterceptors(log.Interceptor(false))
	mux := http.NewServeMux()
	rs := resources.NewService(reg, resources.DefaultPolicies(), log, 1)
	path, h := forgev1alpha1connect.NewResourceServiceHandler(rs, loud)
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewHostOperationsServiceHandler(rs, loud)
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewCredentialsServiceHandler(credentials.NewService(reg, log), quiet)
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewProvisioningServiceHandler(provisioning.NewService(reg, log), quiet)
	mux.Handle(path, identityFromHeaders(h))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return buf, forgev1alpha1connect.NewResourceServiceClient(srv.Client(), srv.URL),
		forgev1alpha1connect.NewCredentialsServiceClient(srv.Client(), srv.URL),
		forgev1alpha1connect.NewProvisioningServiceClient(srv.Client(), srv.URL),
		forgev1alpha1connect.NewHostOperationsServiceClient(srv.Client(), srv.URL)
}

// Every change leaves a record, refused ones too; the records carry no values,
// and the API server knows the request by the same ID.
func TestAuditRecords(t *testing.T) {
	buf, rc, cc, _, _ := auditRig(t, nil)

	one := func() map[string]any {
		t.Helper()
		out := map[string]any{}
		if n := strings.Count(buf.String(), "\n"); n != 1 {
			t.Fatalf("%d records: %s", n, buf.String())
		}
		if err := json.Unmarshal(buf.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		buf.Reset()
		return out
	}
	check := func(want map[string]any) map[string]any {
		t.Helper()
		got := one()
		for k, v := range want {
			if got[k] != v {
				t.Errorf("%s: %v, want %v (%v)", k, got[k], v, got)
			}
		}
		return got
	}
	ctx := t.Context()
	host := newHost(t, nsA, "audited")
	res, err := rc.Get(ctx, as("forge:olivia", operator, &forgev1.GetRequest{Ref: ref(nsA, "audited")}))
	if err != nil {
		t.Fatal(err)
	}
	shown := res.Msg.Object.Json
	update := func(groups []string, change func(map[string]any)) {
		// As the console does: edit what the gateway shows, which is redacted.
		o := map[string]any{}
		if err := json.Unmarshal(shown, &o); err != nil {
			t.Fatal(err)
		}
		change(o)
		body, _ := json.Marshal(o)
		_, _ = rc.Update(ctx, as("forge:olivia", groups, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
	}

	secret, _ := json.Marshal(map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": map[string]any{"name": "s", "namespace": nsA}})
	_, _ = rc.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{Object: &forgev1.Object{Json: secret}}))
	check(map[string]any{"action": "create", "kind": "Secret", "name": "s", "namespace": nsA, "outcome": "refused", "user": "forge:olivia"})

	update(operator, func(o map[string]any) { o["spec"].(map[string]any)["consumerRef"] = map[string]any{"name": "x"} })
	check(map[string]any{"action": "update", "name": "audited", "outcome": "refused", "code": "invalid_argument"})

	annotate := func(o map[string]any) {
		md := o["metadata"].(map[string]any)
		ann, _ := md["annotations"].(map[string]any)
		if ann == nil {
			ann = map[string]any{}
		}
		ann["example.com/note"] = "value-not-to-record"
		md["annotations"] = ann
	}
	update(viewer, annotate)
	check(map[string]any{"outcome": "failed", "code": "permission_denied"})
	update(operator, annotate)
	got := check(map[string]any{"outcome": "success", "uid": string(host.GetUID())})
	detail, _ := got["detail"].(string)
	if !strings.Contains(detail, "/metadata/annotations") || strings.Contains(detail, "value-not-to-record") {
		t.Errorf("detail %q", detail)
	}
	id, _ := got["request"].(string)
	if ev := apiEvent(t, id); ev.User.Username != gatewayUser || ev.ImpersonatedUser.Username != "forge:olivia" || ev.Verb != "patch" {
		t.Errorf("the API server's event: %+v", ev)
	}

	if strings.Contains(apiLog(), "selfsubjectaccessreviews") {
		t.Error("the API server's log has access checks")
	}

	update(operator, annotate) // the version is stale now
	check(map[string]any{"outcome": "refused", "code": "aborted"})

	_, _ = cc.CreateBMCCredentials(ctx, as("forge:alice", viewer, &forgev1.CreateBMCCredentialsRequest{
		Namespace: nsA, Name: "audited-bmc", BmcAddresses: []string{"192.0.2.1"},
		Credentials: &forgev1.BMCCredentials{Username: "bmc-user-x", Password: "bmc-pass-x"},
	}))
	if s := buf.String(); strings.Contains(s, "bmc-user-x") || strings.Contains(s, "bmc-pass-x") {
		t.Errorf("credentials in a record: %s", s)
	}
	check(map[string]any{"action": "create-bmc-credentials", "kind": "Secret", "name": "audited-bmc", "outcome": "failed"})
}

// brief reduces records to "action kind name outcome", with "dry" for dry
// runs, and empties the buffer.
func brief(t *testing.T, buf *bytes.Buffer) []string {
	t.Helper()
	var out []string
	for _, l := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		m := map[string]any{}
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("%v: %q", err, l)
		}
		s := fmt.Sprintf("%v %v %v %v", m["action"], m["kind"], m["name"], m["outcome"])
		if m["dryRun"] == true {
			s = "dry " + s
		}
		out = append(out, s)
	}
	buf.Reset()
	return out
}

func same(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("%s:\n%s\nwant\n%s", what, strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// Each write that succeeds leaves exactly one record that says so.
func TestAuditOfEveryWrite(t *testing.T) {
	ctx := t.Context()
	lose := false
	buf, rc, _, _, _ := auditRig(t, func(next http.RoundTripper, r *http.Request) (*http.Response, error) {
		res, err := next.RoundTrip(r)
		if lose && err == nil && r.Method != http.MethodGet {
			lose = false
			_ = res.Body.Close()
			return &http.Response{StatusCode: 503, Header: http.Header{"Retry-After": {"1"}}, Body: http.NoBody, Request: r}, nil
		}
		return res, err
	})
	object := func(name string) *forgev1.Object {
		body, _ := json.Marshal(map[string]any{
			"apiVersion": "infrastructure.cluster.x-k8s.io/v1beta2", "kind": "PhysicalHost",
			"metadata": map[string]any{"name": name, "namespace": nsA},
			"spec": map[string]any{"redfishConnection": map[string]any{
				"address": "https://192.0.2.7", "credentialsSecretRef": "bmc"}},
		})
		return &forgev1.Object{Json: body}
	}
	created, err := rc.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{Object: object("aud-w")}))
	if err != nil {
		t.Fatal(err)
	}
	same(t, "create", brief(t, buf), "create PhysicalHost aud-w success")
	t.Cleanup(func() {
		_ = dynamic.NewForConfigOrDie(admin).Resource(hostGVR).Namespace(nsA).Delete(context.Background(), "aud-lost", metav1.DeleteOptions{})
	})

	// The API server created it, a proxy lost the answer and asked for another
	// try, and that one finds the object there.
	lose = true
	if _, err := rc.Create(ctx, as("forge:olivia", operator, &forgev1.CreateRequest{Object: object("aud-lost")})); err == nil {
		t.Error("the second try succeeded")
	}
	same(t, "create, answer lost", brief(t, buf), "create PhysicalHost aud-lost unknown")

	var o map[string]any
	if err := json.Unmarshal(created.Msg.Result.Object.Json, &o); err != nil {
		t.Fatal(err)
	}
	md := o["metadata"].(map[string]any)
	uid := md["uid"]
	delete(md, "uid")
	md["annotations"] = map[string]any{"example.com/a": "b"}
	body, _ := json.Marshal(o)
	if _, err := rc.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}, DryRun: true})); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), fmt.Sprintf(`"uid":%q`, uid)) {
		t.Errorf("no uid: %s", buf.String())
	}
	same(t, "update dry run", brief(t, buf), "dry update PhysicalHost aud-w success")
	md["uid"] = uid
	body, _ = json.Marshal(o)
	if _, err := rc.Update(ctx, as("forge:olivia", operator, &forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}, DryRun: true})); err != nil {
		t.Fatal(err)
	}
	same(t, "update dry run with uid", brief(t, buf), "dry update PhysicalHost aud-w success")

	r := ref(nsA, "aud-w")
	r.Uid = uid.(string)
	live, err := rc.Get(ctx, as("forge:olivia", operator, &forgev1.GetRequest{Ref: ref(nsA, "aud-w")}))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(live.Msg.Object.Json, &o); err != nil {
		t.Fatal(err)
	}
	remove := func(groups []string, dry bool) {
		_, _ = rc.Delete(ctx, as("forge:olivia", groups, &forgev1.DeleteRequest{
			Ref: r, ResourceVersion: o["metadata"].(map[string]any)["resourceVersion"].(string), DryRun: dry}))
	}
	remove(operator, true)
	same(t, "delete dry run", brief(t, buf), "dry delete PhysicalHost aud-w success")
	remove(viewer, true)
	same(t, "forbidden delete dry run", brief(t, buf), "dry delete PhysicalHost aud-w failed")
	remove(operator, false)
	same(t, "delete", brief(t, buf), "delete PhysicalHost aud-w success")
}

// Provisioning records every step, what it undoes, and the request when it
// stops before a step.
func TestAuditOfProvisioning(t *testing.T) {
	ctx := t.Context()
	provisionerRole(t, kubernetes.NewForConfigOrDie(admin))
	dc := dynamic.NewForConfigOrDie(admin)
	fault := ""
	buf, _, _, pc, _ := auditRig(t, func(next http.RoundTripper, r *http.Request) (*http.Response, error) {
		dry := r.URL.Query().Has("dryRun")
		switch {
		case fault == "pin answer" && r.Method == http.MethodPatch && !dry:
			fault = ""
			if res, err := next.RoundTrip(r); err == nil {
				_ = res.Body.Close()
			}
			return nil, errors.New("connection reset by peer")
		case fault == "dry run" && dry && strings.HasSuffix(r.URL.Path, "/machines"),
			fault == "machine" && !dry && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/machines"):
			return nil, errors.New("connection refused")
		}
		return next.RoundTrip(r)
	})
	run := func(machine, host string, dry bool) []string {
		t.Helper()
		_, _ = pc.ProvisionNode(ctx, as("pia", []string{provisioners}, provisionReq(machine, host, dry)))
		if strings.Contains(buf.String(), "ssh-ed25519") {
			t.Error("cloud-config in a record")
		}
		return brief(t, buf)
	}
	steps := func(m, host, prefix, outcome string) []string {
		var out []string
		for _, s := range []string{"create Beskar7Cluster " + m + "-cl", "create Cluster " + m + "-cl", "create Beskar7Machine " + m,
			"label PhysicalHost " + host, "create Secret " + m + "-bootstrap", "create Machine " + m} {
			out = append(out, prefix+s+" "+outcome)
		}
		return out
	}
	real, dryRun, undo := "provision-node-", "dry provision-node-", "provision-node-undo-"

	_, _ = pc.ProvisionNode(ctx, as("pia", []string{provisioners}, provisionReq("aud-0", "no-such-host", true)))
	if !strings.Contains(buf.String(), "host no-such-host, cluster aud-0-cl") {
		t.Errorf("no host or cluster: %s", buf.String())
	}
	same(t, "refused dry run", brief(t, buf), "dry provision-node Machine aud-0 refused")

	availableHost(t, "aud-h1")
	same(t, "dry run", run("aud-1", "aud-h1", true), steps("aud-1", "aud-h1", dryRun, "success")...)
	fault = "dry run"
	got := run("aud-1", "aud-h1", false)
	want := append(steps("aud-1", "aud-h1", dryRun, "success")[:5],
		"dry provision-node-create Machine aud-1 failed", "provision-node Machine aud-1 refused")
	same(t, "stopped by the dry run", got, want...)

	fault = "machine"
	got = run("aud-1", "aud-h1", false)
	want = append(steps("aud-1", "aud-h1", dryRun, "success"), steps("aud-1", "aud-h1", real, "success")[:5]...)
	want = append(want, "provision-node-create Machine aud-1 unknown")
	undone := steps("aud-1", "aud-h1", undo, "success")[:5]
	slices.Reverse(undone)
	same(t, "undone", got, append(want, undone...)...)

	// The pin was applied and only its answer was lost: the run goes on.
	availableHost(t, "aud-h2")
	fault = "pin answer"
	same(t, "lost answer", run("aud-2", "aud-h2", false),
		append(steps("aud-2", "aud-h2", dryRun, "success"), steps("aud-2", "aud-h2", real, "success")...)...)
	t.Cleanup(func() {
		for gvr, name := range map[schema.GroupVersionResource]string{gvrMachine: "aud-2", gvrB7Machine: "aud-2",
			gvrSecret: "aud-2-bootstrap", gvrCluster: "aud-2-cl", gvrB7Cluster: "aud-2-cl"} {
			_ = dc.Resource(gvr).Namespace(nsA).Delete(context.Background(), name, metav1.DeleteOptions{})
		}
	})
}

// A browser that goes away after the API server stored an object, before its
// answer arrived, leaves nothing: the gateway finds the object by its run
// annotation and the undo deletes it.
func TestCreateIsUndoneWhenItsAnswerIsLost(t *testing.T) {
	provisionerRole(t, kubernetes.NewForConfigOrDie(admin))
	availableHost(t, "aud-lost")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stored := make(chan bool, 1)
	_, _, _, pc, _ := auditRig(t, func(next http.RoundTripper, r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodPost || r.URL.Query().Has("dryRun") || ctx.Err() != nil ||
			!strings.HasSuffix(r.URL.Path, "/beskar7clusters") {
			return next.RoundTrip(r)
		}
		res, err := next.RoundTrip(r)
		if err == nil {
			_ = res.Body.Close()
		}
		stored <- err == nil && res.StatusCode == http.StatusCreated
		cancel()
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	_, _ = pc.ProvisionNode(ctx, as("pia", []string{provisioners}, provisionReq("aud-l", "aud-lost", false)))
	select {
	case ok := <-stored:
		if !ok {
			t.Fatal("the Beskar7Cluster was not stored")
		}
	default:
		t.Fatal("the run did not reach the Beskar7Cluster")
	}
	for range 50 {
		if !exists(t, gvrB7Cluster, "aud-l-cl") {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Error("the Beskar7Cluster whose answer was lost was left behind")
}

// A browser that goes away while the host is being pinned leaves no pin.
func TestPinIsUndoneWhenTheRequestIsCancelled(t *testing.T) {
	provisionerRole(t, kubernetes.NewForConfigOrDie(admin))
	availableHost(t, "aud-gone")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	applied := make(chan bool, 1)
	_, _, _, pc, _ := auditRig(t, func(next http.RoundTripper, r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodPatch || r.URL.Query().Has("dryRun") || ctx.Err() != nil {
			return next.RoundTrip(r)
		}
		res, err := next.RoundTrip(r)
		if err == nil {
			_ = res.Body.Close()
		}
		applied <- err == nil && res.StatusCode == http.StatusOK
		cancel()
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	_, _ = pc.ProvisionNode(ctx, as("pia", []string{provisioners}, provisionReq("aud-g", "aud-gone", false)))
	select {
	case ok := <-applied:
		if !ok {
			t.Fatal("the pin was not applied")
		}
	default:
		t.Fatal("the run did not reach the pin")
	}
	for range 50 {
		if _, pinned := liveHost(t, nsA, "aud-gone").GetLabels()[pinLabel]; !pinned && !exists(t, gvrB7Cluster, "aud-g-cl") {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Error("the pin or an object was left behind")
}
