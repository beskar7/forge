// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package audit

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/auth"
)

// The calls Forge does not audit are those the API declares free of side
// effects. A new call that is wrongly declared so must not go unnoticed.
func TestOnlyReadsAreExempt(t *testing.T) {
	var changing []string
	for _, f := range []protoreflect.FileDescriptor{
		forgev1.File_forge_v1alpha1_resource_proto, forgev1.File_forge_v1alpha1_system_proto,
		forgev1.File_forge_v1alpha1_credentials_proto, forgev1.File_forge_v1alpha1_provisioning_proto,
		forgev1.File_forge_v1alpha1_host_proto,
	} {
		for i := range f.Services().Len() {
			methods := f.Services().Get(i).Methods()
			for j := range methods.Len() {
				m := methods.Get(j)
				o, _ := m.Options().(*descriptorpb.MethodOptions)
				if o.GetIdempotencyLevel() != descriptorpb.MethodOptions_NO_SIDE_EFFECTS {
					changing = append(changing, string(m.Name()))
				} else if n := string(m.Name()); !strings.HasPrefix(n, "Get") && !strings.HasPrefix(n, "List") && n != "CheckAccess" {
					t.Errorf("%s is declared free of side effects", n)
				}
			}
		}
	}
	slices.Sort(changing)
	// Watch streams, and the interceptor covers unary calls only.
	// GetControllerLog changes nothing, but each opened log is recorded.
	want := []string{"Create", "CreateBMCCredentials", "Delete", "DeleteClaimedHost", "ForceReleaseHost", "GetControllerLog", "ProvisionNode", "RotateBMCCredentials", "Update", "Watch"}
	if !slices.Equal(changing, want) {
		t.Errorf("calls that are audited: %v", changing)
	}
}

func TestAction(t *testing.T) {
	for proc, want := range map[string]string{
		"/forge.v1alpha1.ResourceService/Update":                  "update",
		"/forge.v1alpha1.HostOperationsService/ForceReleaseHost":  "force-release-host",
		"/forge.v1alpha1.HostOperationsService/DeleteClaimedHost": "delete-claimed-host",
		"/forge.v1alpha1.CredentialsService/RotateBMCCredentials": "rotate-bmc-credentials",
	} {
		if got := action(proc); got != want {
			t.Errorf("%s: %s", proc, got)
		}
	}
}

type fake struct {
	forgev1alpha1connect.UnimplementedResourceServiceHandler
	log *Logger
	ids []string

	auditIDs []string
	handle   func(context.Context) error
}

func (f *fake) Update(ctx context.Context, _ *connect.Request[forgev1.UpdateRequest]) (*connect.Response[forgev1.UpdateResponse], error) {
	return connect.NewResponse(&forgev1.UpdateResponse{}), f.handle(ctx)
}

// send passes a request through Transport to a server that gives each answer
// in turn; 0 is a lost connection.
func (f *fake) send(ctx context.Context, method, url string, answers ...int) {
	for _, code := range answers {
		req, _ := http.NewRequestWithContext(ctx, method, "https://api.invalid"+url, nil)
		res, err := Transport(roundTrip(func(r *http.Request) (*http.Response, error) {
			f.auditIDs = append(f.auditIDs, r.Header.Get("Audit-ID"))
			if code == 0 {
				return nil, errors.New("connection reset")
			}
			return &http.Response{StatusCode: code, Body: http.NoBody}, nil
		})).RoundTrip(req)
		if err == nil {
			_ = res.Body.Close()
		}
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (f *fake) Delete(ctx context.Context, req *connect.Request[forgev1.DeleteRequest]) (*connect.Response[forgev1.DeleteResponse], error) {
	f.ids = append(f.ids, RequestID(ctx))
	Target(ctx, Record{Group: "g", Kind: "Widget", Namespace: "ns", Name: req.Msg.Ref.Name})
	switch req.Msg.Ref.Name {
	case "written":
		f.send(ctx, "DELETE", "/apis/g/v1/widgets/written", http.StatusConflict)
		f.log.Write(ctx, Record{Outcome: Failed, Code: "aborted"})
		return nil, connect.NewError(connect.CodeAborted, errors.New("conflict"))
	case "same":
		return connect.NewResponse(&forgev1.DeleteResponse{}), nil
	}
	return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the reason"))
}

func (f *fake) Get(ctx context.Context, _ *connect.Request[forgev1.GetRequest]) (*connect.Response[forgev1.GetResponse], error) {
	f.ids = append(f.ids, RequestID(ctx))
	return nil, connect.NewError(connect.CodeNotFound, errors.New("gone"))
}

func lines(t *testing.T, b *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(b.String()), "\n") {
		if l == "" {
			continue
		}
		m := map[string]any{}
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatal(err)
		}
		out = append(out, m)
	}
	return out
}

func TestInterceptor(t *testing.T) {
	for _, messages := range []bool{true, false} {
		var buf bytes.Buffer
		l := New(&buf, slog.New(slog.DiscardHandler))
		f := &fake{log: l}
		_, h := forgev1alpha1connect.NewResourceServiceHandler(f, connect.WithInterceptors(l.Interceptor(messages)))
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{Username: "forge:olivia", Subject: "s1"})))
		}))
		defer srv.Close()
		c := forgev1alpha1connect.NewResourceServiceClient(srv.Client(), srv.URL)
		long := strings.Repeat("n", 2000)
		for _, n := range []string{"refused", "written", "same", long} {
			_, _ = c.Delete(t.Context(), connect.NewRequest(&forgev1.DeleteRequest{Ref: &forgev1.ObjectRef{Name: n}}))
		}
		_, _ = c.Get(t.Context(), connect.NewRequest(&forgev1.GetRequest{}))

		got := lines(t, &buf)
		if len(got) != 4 {
			t.Fatalf("%d records, want one per change and none for the read", len(got))
		}
		detail := ""
		if messages {
			detail = "the reason"
		}
		for i, want := range []map[string]any{
			{"name": "refused", "outcome": Refused, "code": "failed_precondition", "detail": detail},
			{"name": "written", "outcome": Failed, "code": "aborted", "detail": ""},
			{"name": "same", "outcome": Success, "code": "", "detail": "nothing to change"},
			{"name": long[:maxField] + "..."},
		} {
			want["audit"], want["action"], want["kind"], want["user"], want["request"] = true, "delete", "Widget", "forge:olivia", f.ids[i]
			for k, v := range want {
				if got[i][k] != v {
					t.Errorf("record %d %s: %v, want %v", i, k, got[i][k], v)
				}
			}
		}
		if f.ids[0] == "" || f.ids[0] == f.ids[1] || f.ids[4] != "" {
			t.Errorf("request IDs %v", f.ids)
		}
	}
}

func TestResult(t *testing.T) {
	conflict := apierrors.NewConflict(schema.GroupResource{Resource: "w"}, "n", errors.New("changed"))
	for _, c := range []struct {
		err    error
		code   connect.Code
		dryRun bool
		want   string
	}{
		{conflict, connect.CodeAborted, false, Failed},
		{apierrors.NewUnauthorized("no"), connect.CodeUnavailable, false, Failed},
		{apierrors.NewInternalError(errors.New("etcd")), connect.CodeUnavailable, false, Unknown},
		{context.DeadlineExceeded, connect.CodeDeadlineExceeded, false, Unknown},
		{context.DeadlineExceeded, connect.CodeDeadlineExceeded, true, Failed},
	} {
		if got, code := Result(c.err, connect.NewError(c.code, c.err), c.dryRun); got != c.want || code != c.code.String() {
			t.Errorf("%v: %s %s, want %s", c.err, got, code, c.want)
		}
	}
	if got, code := Result(nil, nil, false); got != Success || code != "" {
		t.Errorf("no error: %s %s", got, code)
	}
}

func TestSessionRecord(t *testing.T) {
	var buf bytes.Buffer
	New(&buf, slog.New(slog.DiscardHandler)).Session(auth.Event{Action: "sign-in", Refused: true, Reason: "locked", Username: "eve", Client: "192.0.2.1"})
	got := lines(t, &buf)[0]
	if got["outcome"] != Refused || got["detail"] != "locked" || got["client"] != "192.0.2.1" || got["audit"] != true {
		t.Errorf("%v", got)
	}
}

// What the transport saw decides between refused, failed and unknown.
func TestOutcomeFollowsTheTransport(t *testing.T) {
	const url = "/apis/g/v1/widgets/w"
	var buf bytes.Buffer
	l := New(&buf, slog.New(slog.DiscardHandler))
	f := &fake{log: l}
	_, h := forgev1alpha1connect.NewResourceServiceHandler(f, connect.WithInterceptors(l.Interceptor(true)))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if recover() != nil {
				w.WriteHeader(http.StatusInternalServerError)
			}
		}()
		h.ServeHTTP(w, r)
	}))
	defer srv.Close()
	c := forgev1alpha1connect.NewResourceServiceClient(srv.Client(), srv.URL)
	failed := Record{Outcome: Failed, Code: "aborted"}
	for name, tc := range map[string]struct {
		handle func(context.Context) error
		want   []string
	}{
		"refused by the API server": {func(ctx context.Context) error {
			f.send(ctx, "PATCH", url, 409)
			l.Write(ctx, failed)
			return nil
		}, []string{Failed}},
		"applied, answer lost, then tried again": {func(ctx context.Context) error {
			f.send(ctx, "PATCH", url, 0, 409)
			l.Write(ctx, failed)
			return nil
		}, []string{Unknown}},
		"server error, then tried again": {func(ctx context.Context) error {
			f.send(ctx, "POST", url, 500, 409)
			l.Write(ctx, failed)
			return nil
		}, []string{Unknown}},
		"each write on its own": {func(ctx context.Context) error {
			f.send(ctx, "POST", url, 0)
			l.Write(ctx, Record{Outcome: Unknown})
			f.send(ctx, "POST", url, 409)
			l.Write(ctx, failed)
			l.Write(ctx, failed)
			return nil
		}, []string{Unknown, Failed, Refused}},
		"a read, a dry run and an access check send nothing": {func(ctx context.Context) error {
			f.send(ctx, "GET", url, 0)
			f.send(ctx, "POST", url+"?dryRun=All", 0)
			f.send(ctx, "POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", 0)
			return connect.NewError(connect.CodeUnavailable, errors.New("down"))
		}, []string{Refused}},
		"a dry run by its target": {func(ctx context.Context) error {
			Target(ctx, Record{Kind: "Widget", DryRun: true})
			f.send(ctx, "DELETE", url, 403)
			l.Write(ctx, failed)
			return nil
		}, []string{Failed}},
		"sent and not recorded": {func(ctx context.Context) error {
			f.send(ctx, "PATCH", url, 200)
			return nil
		}, []string{Unknown}},
		"panic after a write": {func(ctx context.Context) error {
			f.send(ctx, "PATCH", url, 200)
			panic("boom")
		}, []string{Unknown}},
		"panic before a write": {func(context.Context) error { panic("boom") }, []string{Refused}},
		"dry run without an answer": {func(ctx context.Context) error {
			l.Write(ctx, Record{Outcome: Failed, DryRun: true, Kind: "Widget"})
			return nil
		}, []string{Failed}},
	} {
		buf.Reset()
		f.handle, f.auditIDs = tc.handle, nil
		_, _ = c.Update(t.Context(), connect.NewRequest(&forgev1.UpdateRequest{}))
		var got []string
		for _, r := range lines(t, &buf) {
			got = append(got, r["outcome"].(string))
			for _, id := range f.auditIDs {
				if id != r["request"] || id == "" {
					t.Errorf("%s: Audit-ID %q, request %q", name, id, r["request"])
				}
			}
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("disk full") }

func TestLostRecordIsReported(t *testing.T) {
	var buf bytes.Buffer
	New(brokenWriter{}, slog.New(slog.NewTextHandler(&buf, nil))).Write(t.Context(), Record{Outcome: Success})
	if !strings.Contains(buf.String(), "disk full") {
		t.Errorf("log: %q", buf.String())
	}
}

func TestName(t *testing.T) {
	for in, want := range map[string]string{"": "", "host-1": "host-1", "S3cret!": "(invalid)"} {
		if got := Name(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}
