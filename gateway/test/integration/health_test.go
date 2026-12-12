//go:build integration

// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package integration

import (
	"context"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// Health is read with the caller's rights, namespace by namespace.
func TestComponentHealthUsesTheCallersRights(t *testing.T) {
	ctx := context.Background()
	cs := kubernetes.NewForConfigOrDie(admin)
	labels := map[string]string{"control-plane": "health-it"}
	if _, err := cs.AppsV1().Deployments(nsA).Create(ctx, &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "health-it", Labels: labels},
		Spec: appsv1.DeploymentSpec{
			Selector: &metav1.LabelSelector{MatchLabels: labels},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "manager", Image: "registry.example.com/manager:v1"}}},
			},
		},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().Roles(nsA).Create(ctx, &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-components"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().RoleBindings(nsA).Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "forge-it-components"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "forge-it-components"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "forge:components"}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cs.AppsV1().Deployments(nsA).Delete(ctx, "health-it", metav1.DeleteOptions{})
		_ = cs.RbacV1().RoleBindings(nsA).Delete(ctx, "forge-it-components", metav1.DeleteOptions{})
		_ = cs.RbacV1().Roles(nsA).Delete(ctx, "forge-it-components", metav1.DeleteOptions{})
	})

	res, err := sys.GetComponentHealth(ctx, as("forge:carol", []string{"forge:components"}, &forgev1.GetComponentHealthRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Msg.Namespaces) != 2 {
		t.Fatalf("got %d namespaces, want both configured ones", len(res.Msg.Namespaces))
	}
	b, a := res.Msg.Namespaces[0], res.Msg.Namespaces[1]
	if b.Namespace != nsB || b.Error == "" || len(b.Components) != 0 {
		t.Errorf("namespace without rights: %v", b)
	}
	if a.Namespace != nsA || a.Error != "" || a.PodsError == "" || len(a.Components) != 1 {
		t.Errorf("namespace with rights on Deployments only: %v", a)
	}

	res, err = sys.GetComponentHealth(ctx, as("forge:mallory", []string{"forge:nobody"}, &forgev1.GetComponentHealthRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range res.Msg.Namespaces {
		if n.Error == "" || len(n.Components) != 0 {
			t.Errorf("a user without rights sees %v", n)
		}
	}
}
