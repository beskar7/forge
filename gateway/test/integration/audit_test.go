//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/credentials"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/resources"
)

type auditEvent struct {
	AuditID, Verb          string
	User, ImpersonatedUser struct{ Username string }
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

// Every change leaves a record, refused ones too; the records carry no values,
// and the API server knows the request by the same ID.
func TestAuditRecords(t *testing.T) {
	c, err := kube.New("audit", "Audit", gwConfig)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	log := audit.New(&buf)
	reg := clusters.NewRegistry(c)
	mux := http.NewServeMux()
	path, h := forgev1alpha1connect.NewResourceServiceHandler(resources.NewService(reg, resources.DefaultPolicies(), log, 1),
		connect.WithInterceptors(log.Interceptor(true)))
	mux.Handle(path, identityFromHeaders(h))
	path, h = forgev1alpha1connect.NewCredentialsServiceHandler(credentials.NewService(reg, log),
		connect.WithInterceptors(log.Interceptor(false)))
	mux.Handle(path, identityFromHeaders(h))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	rc := forgev1alpha1connect.NewResourceServiceClient(srv.Client(), srv.URL)
	cc := forgev1alpha1connect.NewCredentialsServiceClient(srv.Client(), srv.URL)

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
