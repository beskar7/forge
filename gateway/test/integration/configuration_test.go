//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// The gateway may list the manager's Deployment itself, for version
// reporting. The configuration must still need the caller's own right.
func TestComponentConfigurationUsesTheCallersRights(t *testing.T) {
	ctx := context.Background()
	cs := kubernetes.NewForConfigOrDie(admin)
	labels := map[string]string{"control-plane": "controller-manager"}
	_, err := cs.AppsV1().Deployments(nsB).Create(ctx, &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "capb7-controller-manager", Labels: labels},
		Spec: appsv1.DeploymentSpec{
			Selector: &metav1.LabelSelector{MatchLabels: labels},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec: corev1.PodSpec{Containers: []corev1.Container{{
					Name: "manager", Image: "registry.example.com/manager:v0.14.0",
					Args: []string{"--enable-host-pools", "--bmc-proxy=http://u:do-not-leak@proxy.example.com:3128"},
				}}},
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().Roles(nsB).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-configuration"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().RoleBindings(nsB).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-configuration"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-configuration"},
		Subjects: []rbacv1.Subject{
			{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: gatewayUser},
			{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "forge:configuration"},
		},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cs.AppsV1().Deployments(nsB).Delete(ctx, "capb7-controller-manager", metav1.DeleteOptions{})
		_ = cs.RbacV1().RoleBindings(nsB).Delete(ctx, "forge-it-configuration", metav1.DeleteOptions{})
		_ = cs.RbacV1().Roles(nsB).Delete(ctx, "forge-it-configuration", metav1.DeleteOptions{})
	})

	_, err = sys.GetComponentConfiguration(ctx, as("forge:alice", viewer, &forgev1.GetComponentConfigurationRequest{}))
	wantCode(t, err, connect.CodePermissionDenied)

	res, err := sys.GetComponentConfiguration(ctx, as("forge:carol", []string{"forge:configuration"}, &forgev1.GetComponentConfigurationRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Msg.Managers) != 1 || res.Msg.Namespace != nsB {
		t.Fatalf("unexpected response: %v", res.Msg)
	}
	if b, err := protojson.Marshal(res.Msg); err != nil || strings.Contains(string(b), "do-not-leak") {
		t.Errorf("credentials returned, or marshal failed: %v", err)
	}
}
