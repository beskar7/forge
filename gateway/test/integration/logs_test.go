//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/system"
	"github.com/beskar7/forge/gateway/test/integration/fakekubelet"
)

// The logs of the controllers, through a real API server that asks a
// stand-in for the kubelet (ADR-0027).
func TestControllerLog(t *testing.T) {
	ctx := t.Context()
	cs := kubernetes.NewForConfigOrDie(admin)
	var kubeletCalls atomic.Int32
	if err := fakekubelet.Start(ctx, cs, "log-node", func(w http.ResponseWriter, r fakekubelet.Request) {
		kubeletCalls.Add(1)
		if !r.Timestamps || r.Tail <= 0 || r.URL.Query().Get("follow") == "true" {
			http.Error(w, "unexpected options", http.StatusTeapot)
			return
		}
		switch r.Pod {
		case "ctl-1":
			run := "current"
			if r.Previous {
				run = "previous"
			}
			lines := make([]string, 600)
			for i := range lines {
				lines[i] = fmt.Sprintf(`{"level":"info","msg":"%s %s %d","password":"hunter2","PhysicalHost":{"name":"h","namespace":"elsewhere"}}`, r.Container, run, i)
			}
			fakekubelet.Lines(w, r, lines)
		case "ctl-broken":
			http.Error(w, "kubelet at 192.0.2.7 says hunter2", http.StatusInternalServerError)
		case "ctl-late":
			_, _ = w.Write([]byte("unable to retrieve container logs for containerd://hunter2\n"))
		default:
			http.Error(w, "not asked for: "+r.Pod, http.StatusTeapot)
		}
	}); err != nil {
		t.Fatal(err)
	}

	deploy := func(ns, name string, labels map[string]string) {
		sel := map[string]string{"app": "logs-it"} // The same for all: owners decide.
		all := map[string]string{"app": "logs-it"}
		if _, err := cs.AppsV1().Deployments(ns).Create(ctx, &appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels},
			Spec: appsv1.DeploymentSpec{Selector: &metav1.LabelSelector{MatchLabels: sel}, Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: all},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "manager", Image: "x:v1"}}},
			}},
		}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cs.AppsV1().Deployments(ns).Delete(context.Background(), name, metav1.DeleteOptions{}) })
	}
	running := corev1.ContainerStatus{Name: "manager", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}
	pod := func(ns, name, deployment string, st corev1.ContainerStatus) {
		yes := true
		p, err := cs.CoreV1().Pods(ns).Create(ctx, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{"app": "logs-it", "pod-template-hash": "abc"},
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: deployment + "-abc", UID: "u", Controller: &yes}}},
			Spec: corev1.PodSpec{NodeName: "log-node", Containers: []corev1.Container{{Name: "proxy", Image: "y:v1"}, {Name: "manager", Image: "x:v1"}}},
		}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		p.Status.Phase, p.Status.ContainerStatuses = corev1.PodRunning, []corev1.ContainerStatus{st}
		if _, err := cs.CoreV1().Pods(ns).UpdateStatus(ctx, p, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			zero := int64(0)
			_ = cs.CoreV1().Pods(ns).Delete(context.Background(), name, metav1.DeleteOptions{GracePeriodSeconds: &zero})
		})
	}
	controller := map[string]string{"control-plane": "logs-it"}
	deploy(nsA, "ctl", controller)
	deploy(nsA, "app", map[string]string{"app": "x"})
	deploy(nsB, "ctl", controller)
	restarted := running
	restarted.LastTerminationState.Terminated = &corev1.ContainerStateTerminated{ContainerID: "containerd://x"}
	pod(nsA, "ctl-1", "ctl", restarted)
	pod(nsA, "ctl-broken", "ctl", running)
	pod(nsA, "ctl-late", "ctl", running)
	pod(nsA, "ctl-new", "ctl", corev1.ContainerStatus{Name: "manager", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}}})
	pod(nsA, "app-1", "app", running)

	role := func(name string, rules ...rbacv1.PolicyRule) {
		if _, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: name}, Rules: rules}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: name},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: name},
			Subjects: []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "forge:" + name}}}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = cs.RbacV1().Roles(nsA).Delete(context.Background(), name, metav1.DeleteOptions{})
			_ = cs.RbacV1().RoleBindings(nsA).Delete(context.Background(), name, metav1.DeleteOptions{})
		})
	}
	list := []rbacv1.PolicyRule{
		{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}},
		{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"list"}},
	}
	// As the chart gives them.
	role("it-components", list...)
	role("it-logs", append(list, rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"pods/log"}, Verbs: []string{"get"}})...)

	waitAllowed(t, "forge:it-components", nsA, "list", "", "pods", "", "")
	waitAllowed(t, "forge:it-logs", nsA, "get", "", "pods", "log", "")

	cluster, err := kube.New("logs", "Logs", gwConfig)
	if err != nil {
		t.Fatal(err)
	}
	records, own := &bytes.Buffer{}, &bytes.Buffer{}
	ownLog := slog.New(slog.NewTextHandler(own, &slog.HandlerOptions{Level: slog.LevelDebug}))
	al := audit.New(records, ownLog)
	mux := http.NewServeMux()
	path, h := forgev1alpha1connect.NewSystemServiceHandler(system.New(clusters.NewRegistry(cluster), "oidc", nsA).WithMetrics(nil, ownLog).WithAudit(al),
		connect.WithInterceptors(al.Interceptor(true)))
	mux.Handle(path, identityFromHeaders(h))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	sc := forgev1alpha1connect.NewSystemServiceClient(srv.Client(), srv.URL)

	holder := []string{"forge:it-logs"}
	read := func(groups []string, req *forgev1.GetControllerLogRequest) (*forgev1.GetControllerLogResponse, map[string]any, error) {
		t.Helper()
		records.Reset()
		res, err := sc.GetControllerLog(ctx, as("forge:lena", groups, req))
		if n := strings.Count(records.String(), "\n"); n != 1 {
			t.Fatalf("%d audit records: %s", n, records)
		}
		if s := records.String() + own.String(); strings.Contains(s, "hunter2") || strings.Contains(s, "manager current") {
			t.Errorf("log text in the gateway's own logs: %s", s)
		}
		rec := map[string]any{}
		if err := json.Unmarshal(records.Bytes(), &rec); err != nil {
			t.Fatal(err)
		}
		if err != nil {
			return nil, rec, err
		}
		if strings.Contains(res.Msg.String(), "hunter2") {
			t.Error("a secret in the answer")
		}
		return res.Msg, rec, nil
	}
	req := func(pod string) *forgev1.GetControllerLogRequest {
		return &forgev1.GetControllerLogRequest{Namespace: nsA, Deployment: "ctl", Pod: pod}
	}

	res, rec, err := read(holder, req("ctl-1"))
	if err != nil {
		t.Fatal(err)
	}
	if n := len(res.Lines); n != 500 || res.Lines[n-1].Message != "manager current 599" || res.Container != "manager" || !res.HasPrevious || res.Asked != 500 {
		t.Errorf("%d lines, last %v, %q", n, res.Lines[n-1], res.Container)
	}
	for k, want := range map[string]any{"user": "forge:lena", "action": "get-controller-log", "kind": "Deployment", "namespace": nsA, "name": "ctl",
		"outcome": "success", "detail": "pod ctl-1"} {
		if rec[k] != want {
			t.Errorf("record %s: %v, want %v", k, rec[k], want)
		}
	}
	prev := req("ctl-1")
	prev.Previous, prev.Lines = true, 10
	if res, rec, err = read(holder, prev); err != nil || len(res.Lines) != 10 || res.Lines[9].Message != "manager previous 599" || rec["detail"] != "pod ctl-1, previous container" {
		t.Errorf("previous: %v, %v, %v", res, rec, err)
	}
	if res, _, err = read(holder, req("ctl-late")); err != nil || len(res.Lines) != 1 || res.Lines[0].Kind != forgev1.LogLine_KIND_NODE {
		t.Errorf("an error of the node: %v, %v", res, err)
	}

	calls := kubeletCalls.Load()
	for name, tc := range map[string]struct {
		groups []string
		change func(*forgev1.GetControllerLogRequest)
		code   connect.Code
		text   string
	}{
		"no rights":          {nil, func(*forgev1.GetControllerLogRequest) {}, connect.CodePermissionDenied, "list Deployments"},
		"components only":    {[]string{"forge:it-components"}, func(*forgev1.GetControllerLogRequest) {}, connect.CodePermissionDenied, "pods/log"},
		"another namespace":  {holder, func(r *forgev1.GetControllerLogRequest) { r.Namespace = nsB }, connect.CodeInvalidArgument, "configured"},
		"no namespace":       {holder, func(r *forgev1.GetControllerLogRequest) { r.Namespace = "" }, connect.CodeInvalidArgument, "configured"},
		"not a controller":   {holder, func(r *forgev1.GetControllerLogRequest) { r.Deployment, r.Pod = "app", "app-1" }, connect.CodeNotFound, "no controller"},
		"Pod of another":     {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "app-1" }, connect.CodeNotFound, "no Pod"},
		"unknown Pod":        {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "nope" }, connect.CodeNotFound, "no Pod"},
		"a selector as name": {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "ctl-1,metadata.namespace=x" }, connect.CodeInvalidArgument, "names"},
		"a path as name":     {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "../ctl-1" }, connect.CodeInvalidArgument, "names"},
		"no Pod named":       {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "" }, connect.CodeInvalidArgument, "names"},
		"too many lines":     {holder, func(r *forgev1.GetControllerLogRequest) { r.Lines = 2001 }, connect.CodeInvalidArgument, "2000"},
		"negative lines":     {holder, func(r *forgev1.GetControllerLogRequest) { r.Lines = -1 }, connect.CodeInvalidArgument, "2000"},
		"never restarted":    {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod, r.Previous = "ctl-late", true }, connect.CodeFailedPrecondition, "no previous"},
		"not started":        {holder, func(r *forgev1.GetControllerLogRequest) { r.Pod = "ctl-new" }, connect.CodeFailedPrecondition, "not started"},
		"another unknown cluster": {holder, func(r *forgev1.GetControllerLogRequest) {
			r.Cluster = &forgev1.ClusterRef{Name: "my password is hunter2"}
		}, connect.CodeNotFound, "unknown or not configured"},
	} {
		r := req("ctl-1")
		tc.change(r)
		_, rec, err := read(tc.groups, r)
		if connect.CodeOf(err) != tc.code || !strings.Contains(err.Error(), tc.text) || rec["outcome"] != "refused" {
			t.Errorf("%s: %v (%v)", name, err, rec)
		}
		if strings.Contains(fmt.Sprint(rec), "hunter2") {
			t.Errorf("%s: the record quotes the request: %v", name, rec)
		}
	}
	if n := kubeletCalls.Load(); n != calls {
		t.Errorf("%d refused requests reached the node", n-calls)
	}
	if _, rec, err := read(holder, req("ctl-broken")); connect.CodeOf(err) != connect.CodeUnavailable || strings.Contains(err.Error(), "192.0.2.7") || rec["outcome"] != "refused" {
		t.Errorf("a broken node: %v (%v)", err, rec)
	}

	// Component health says who may read them.
	for group, want := range map[string]bool{"forge:it-logs": false, "forge:it-components": true} {
		h, err := sc.GetComponentHealth(ctx, as("forge:lena", []string{group}, &forgev1.GetComponentHealthRequest{}))
		if err != nil || h.Msg.Namespaces[0].LogsForbidden != want {
			t.Errorf("%s: %v, %v", group, h, err)
		}
	}
}
