//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"testing"

	"connectrpc.com/connect"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// Prometheus knows no Kubernetes user: the gateway must ask Kubernetes.
func TestMetricsNeedTheCallersRight(t *testing.T) {
	ctx := context.Background()
	cs := kubernetes.NewForConfigOrDie(admin)
	if _, err := cs.RbacV1().ClusterRoles().Create(ctx, &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-metrics"},
		Rules:      []rbacv1.PolicyRule{{NonResourceURLs: []string{"/metrics"}, Verbs: []string{"get"}}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-metrics"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "forge-it-metrics"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "forge:metrics"}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cs.RbacV1().ClusterRoleBindings().Delete(ctx, "forge-it-metrics", metav1.DeleteOptions{})
		_ = cs.RbacV1().ClusterRoles().Delete(ctx, "forge-it-metrics", metav1.DeleteOptions{})
	})

	before := promQueries.Load()
	_, err := sys.GetMetrics(ctx, as("forge:mallory", []string{"forge:nobody"}, &forgev1.GetMetricsRequest{}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("without the right: %v", err)
	}
	if promQueries.Load() != before {
		t.Error("Prometheus was asked for a user without the right")
	}
	res, err := sys.GetMetrics(ctx, as("forge:carol", []string{"forge:metrics"}, &forgev1.GetMetricsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !res.Msg.Configured || res.Msg.Collecting || len(res.Msg.Samples) != 0 {
		t.Errorf("got %v", res.Msg)
	}
}
