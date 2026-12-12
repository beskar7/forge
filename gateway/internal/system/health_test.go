// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

func controller(want int32, st appsv1.DeploymentStatus, args ...string) appsv1.Deployment {
	return appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name: "capb7-controller-manager", Namespace: "b7", Generation: 2,
			Labels: map[string]string{providerLabel: beskar7Provider, controllerLabel: "controller-manager"},
		},
		Spec: appsv1.DeploymentSpec{
			Replicas: &want,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "b7"}},
			Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{
				{Name: "proxy", Image: "registry.example.com/proxy:v9"},
				{Name: "manager", Image: "registry.example.com/manager:v0.14.0", Args: args},
			}}},
		},
		Status: st,
	}
}

func status(replicas, updated, available int32, conds ...appsv1.DeploymentCondition) appsv1.DeploymentStatus {
	return appsv1.DeploymentStatus{ObservedGeneration: 2, Replicas: replicas, UpdatedReplicas: updated, AvailableReplicas: available, Conditions: conds}
}

func TestDeploymentState(t *testing.T) {
	stuck := appsv1.DeploymentCondition{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Message: "deadline"}
	quota := appsv1.DeploymentCondition{Type: appsv1.DeploymentReplicaFailure, Status: corev1.ConditionTrue, Message: "quota"}
	old := status(1, 1, 1)
	old.ObservedGeneration = 1
	for name, tc := range map[string]struct {
		want int32
		st   appsv1.DeploymentStatus
		is   forgev1.ComponentHealth_State
	}{
		"healthy":                     {2, status(2, 2, 2), forgev1.ComponentHealth_STATE_HEALTHY},
		"scaled to zero":              {0, status(0, 0, 0), forgev1.ComponentHealth_STATE_STOPPED},
		"nothing available":           {1, status(1, 1, 0), forgev1.ComponentHealth_STATE_UNAVAILABLE},
		"first rollout":               {1, status(0, 0, 0), forgev1.ComponentHealth_STATE_UNAVAILABLE},
		"rolling, old Pod still runs": {1, status(2, 1, 1), forgev1.ComponentHealth_STATE_PROGRESSING},
		"change not observed yet":     {1, old, forgev1.ComponentHealth_STATE_PROGRESSING},
		"rollout past its deadline":   {1, status(2, 1, 1, stuck), forgev1.ComponentHealth_STATE_DEGRADED},
		"cannot create Pods":          {2, status(1, 1, 1, quota), forgev1.ComponentHealth_STATE_DEGRADED},
		"paused during a rollout":     {1, status(2, 1, 1), forgev1.ComponentHealth_STATE_DEGRADED},
		"paused, nothing to roll":     {1, status(1, 1, 1), forgev1.ComponentHealth_STATE_HEALTHY},
		"one of two":                  {2, status(2, 2, 1), forgev1.ComponentHealth_STATE_DEGRADED},
	} {
		d := controller(tc.want, tc.st)
		d.Spec.Paused = strings.HasPrefix(name, "paused")
		if got := deploymentState(&d); got != tc.is {
			t.Errorf("%s: got %v, want %v", name, got, tc.is)
		}
	}
}

func TestNamespaceHealth(t *testing.T) {
	ended := metav1.NewTime(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	earlier := metav1.NewTime(ended.Add(-time.Hour))
	terminated := func(at metav1.Time, reason string, code int32) corev1.ContainerState {
		return corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: reason, ExitCode: code, FinishedAt: at, Message: "do-not-leak"}}
	}
	d := controller(1, status(1, 1, 0, appsv1.DeploymentCondition{
		Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, Message: "Deployment does not have minimum availability.",
	}), "--bmc-proxy=http://u:do-not-leak@p:1")
	other := controller(1, status(1, 1, 1))
	other.Name, other.Labels = "something-else", nil
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "b7-1", Namespace: "b7", Labels: map[string]string{"app": "b7"}},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "manager", Env: []corev1.EnvVar{{Name: "X", Value: "do-not-leak"}}}}},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse}},
			ContainerStatuses: []corev1.ContainerStatus{
				{RestartCount: 3, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "do-not-leak"}}, LastTerminationState: terminated(ended, "OOMKilled", 137)},
				{RestartCount: 1, LastTerminationState: terminated(earlier, "Error", 1)},
			},
		},
	}
	isController := true
	pod.Labels[appsv1.DefaultDeploymentUniqueLabelKey] = "abc"
	pod.OwnerReferences = []metav1.OwnerReference{{Kind: "ReplicaSet", Name: d.Name + "-abc", Controller: &isController}}
	// Matches the selector, but belongs to another Deployment.
	overlapping := pod.DeepCopy()
	overlapping.Name = "callback-1"
	overlapping.OwnerReferences[0].Name = "callback-abc"
	foreign := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "b7", Labels: map[string]string{"app": "web"}}}

	got := namespaceHealth(context.Background(), fake.NewClientset(&d, &other, pod, overlapping, foreign), "b7")
	if got.Error != "" || got.PodsError != "" || len(got.Components) != 1 {
		t.Fatalf("unexpected result: %v", got)
	}
	c := got.Components[0]
	if c.Version != "v0.14.0" || c.Provider != beskar7Provider || c.State != forgev1.ComponentHealth_STATE_UNAVAILABLE ||
		!strings.Contains(c.Message, "minimum availability") {
		t.Errorf("unexpected component: %v", c)
	}
	if len(c.Pods) != 1 {
		t.Fatalf("got %d Pods, want the controller's own", len(c.Pods))
	}
	if p := c.Pods[0]; p.Ready || p.Restarts != 4 || p.WaitingReason != "CrashLoopBackOff" ||
		p.LastTermination != "OOMKilled (exit code 137)" || p.LastTerminatedAt != ended.Unix() {
		t.Errorf("unexpected Pod: %v", p)
	}
	if b, err := protojson.Marshal(got); err != nil || strings.Contains(string(b), "do-not-leak") {
		t.Errorf("free text, arguments or environment returned, or marshal failed: %v", err)
	}
}

func TestNamespaceHealthReportsWhatItCannotRead(t *testing.T) {
	d := controller(1, status(1, 1, 1))
	for i, resource := range []string{"deployments", "pods", "deployments", "pods"} {
		timeout := i > 1
		cs := fake.NewClientset(&d)
		cs.PrependReactor("list", resource, func(ktesting.Action) (bool, runtime.Object, error) {
			if timeout {
				return true, nil, context.DeadlineExceeded
			}
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", nil)
		})
		got := namespaceHealth(context.Background(), cs, "b7")
		if got.Forbidden == timeout {
			t.Errorf("%s, timeout %v: forbidden is %v", resource, timeout, got.Forbidden)
		}
		if resource == "deployments" && (got.Error == "" || len(got.Components) != 0) {
			t.Errorf("refused Deployments look like none: %v", got)
		}
		if resource == "pods" && (got.PodsError == "" || len(got.Components) != 1) {
			t.Errorf("refused Pods must leave the component: %v", got)
		}
	}
}

func TestControllerCapability(t *testing.T) {
	other := controller(1, status(1, 1, 1))
	other.Labels = map[string]string{providerLabel: "cluster-api"}
	for name, tc := range map[string]struct {
		deps   []appsv1.Deployment
		state  forgev1.Capability_State
		reason string
	}{
		"running":                {[]appsv1.Deployment{controller(1, status(1, 1, 1))}, forgev1.Capability_STATE_AVAILABLE, ""},
		"rolling, one available": {[]appsv1.Deployment{controller(1, status(2, 1, 1))}, forgev1.Capability_STATE_AVAILABLE, ""},
		"scaled to zero":         {[]appsv1.Deployment{controller(0, status(0, 0, 0))}, forgev1.Capability_STATE_UNAVAILABLE, "scaled to zero"},
		"crashing":               {[]appsv1.Deployment{controller(1, status(1, 1, 0))}, forgev1.Capability_STATE_UNAVAILABLE, "no available replica"},
		"none":                   {[]appsv1.Deployment{other}, forgev1.Capability_STATE_UNAVAILABLE, "No Beskar7 manager"},
		"only a callback server": {[]appsv1.Deployment{controller(1, status(1, 1, 1), "--controllers=none")}, forgev1.Capability_STATE_UNAVAILABLE, "No Beskar7 manager"},
		"callback, other case":   {[]appsv1.Deployment{controller(1, status(1, 1, 1), "--controllers= None")}, forgev1.Capability_STATE_UNAVAILABLE, "No Beskar7 manager"},
		"unresolved":             {[]appsv1.Deployment{controller(1, status(1, 1, 1), "--controllers=$(C)")}, forgev1.Capability_STATE_UNSPECIFIED, "do not tell"},
		"unresolved and stopped": {[]appsv1.Deployment{controller(0, status(0, 0, 0), "$(ARGS)")}, forgev1.Capability_STATE_UNAVAILABLE, "scaled to zero"},
		"callback and stopped":   {[]appsv1.Deployment{controller(1, status(1, 1, 1), "--controllers=none"), controller(0, status(0, 0, 0))}, forgev1.Capability_STATE_UNAVAILABLE, "scaled to zero"},
	} {
		got := controllerCapability("b7", tc.deps)
		if got.Id != "beskar7.controller" || got.State != tc.state || !strings.Contains(got.Reason, tc.reason) {
			t.Errorf("%s: got %v", name, got)
		}
	}
}
