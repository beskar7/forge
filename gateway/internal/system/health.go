// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	controllerLabel        = "control-plane"
	controllerCapabilityID = "beskar7.controller"
	// healthListLimit bounds each list; these namespaces hold a few controllers.
	healthListLimit = 200
)

// GetComponentHealth implements SystemService. It reads as the signed-in
// user (ADR-0017). A namespace that cannot be read reports why, so the
// others are still shown.
func (s *Service) GetComponentHealth(ctx context.Context, req *connect.Request[forgev1.GetComponentHealthRequest]) (*connect.Response[forgev1.GetComponentHealthResponse], error) {
	c, err := s.registry.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	namespaces := s.controllerNamespaces()
	resp := &forgev1.GetComponentHealthResponse{
		Cluster:    &forgev1.ClusterRef{Name: c.Name},
		Namespaces: make([]*forgev1.ComponentNamespace, len(namespaces)),
	}
	var wg sync.WaitGroup
	for i, ns := range namespaces {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp.Namespaces[i] = namespaceHealth(ctx, cs, ns)
		}()
	}
	wg.Wait()
	return connect.NewResponse(resp), nil
}

// controllerNamespaces are the namespaces whose controllers Forge shows.
func (s *Service) controllerNamespaces() []string {
	var out []string
	for _, ns := range append([]string{s.beskar7Namespace}, s.componentNamespaces...) {
		if ns != "" && !slices.Contains(out, ns) {
			out = append(out, ns)
		}
	}
	return out
}

func namespaceHealth(ctx context.Context, cs kubernetes.Interface, ns string) *forgev1.ComponentNamespace {
	out := &forgev1.ComponentNamespace{Namespace: ns}
	deps, err := cs.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{Limit: healthListLimit})
	if err != nil {
		out.Error, out.Forbidden = readError(err), apierrors.IsForbidden(err)
		return out
	}
	if deps.Continue != "" {
		out.Error = fmt.Sprintf("more than %d Deployments; some are not shown", healthListLimit)
	}
	out.LogsForbidden = logsForbidden(ctx, cs, ns)
	pods, err := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{Limit: healthListLimit})
	if err != nil {
		out.PodsError, out.Forbidden = readError(err), apierrors.IsForbidden(err)
		pods = &corev1.PodList{}
	} else if pods.Continue != "" {
		out.PodsError = fmt.Sprintf("more than %d Pods; some are not shown", healthListLimit)
	}
	for i := range deps.Items {
		if isController(&deps.Items[i]) {
			out.Components = append(out.Components, componentHealth(&deps.Items[i], pods.Items))
		}
	}
	return out
}

func readError(err error) string {
	err = resources.ToConnect(err)
	var ce *connect.Error
	if errors.As(err, &ce) {
		return resources.SanitizeText(ce.Message())
	}
	return resources.SanitizeText(err.Error())
}

// isController reports whether the Deployment is a controller manager by the
// labels Cluster API providers carry.
func isController(d *appsv1.Deployment) bool {
	return d.Labels[providerLabel] != "" || d.Labels[controllerLabel] != ""
}

func componentHealth(d *appsv1.Deployment, pods []corev1.Pod) *forgev1.ComponentHealth {
	h := &forgev1.ComponentHealth{
		Deployment:        d.Name,
		Provider:          d.Labels[providerLabel],
		Version:           "unknown",
		DesiredReplicas:   wantedReplicas(d),
		AvailableReplicas: d.Status.AvailableReplicas,
	}
	if ct := mainContainer(d.Spec.Template.Spec.Containers); ct != nil {
		h.Version = imageTag(ct.Image)
	}
	h.State = deploymentState(d)
	if h.State != forgev1.ComponentHealth_STATE_HEALTHY && h.State != forgev1.ComponentHealth_STATE_STOPPED {
		h.Message = deploymentMessage(d)
	}
	if d.Spec.Paused && h.State == forgev1.ComponentHealth_STATE_DEGRADED {
		h.Message = strings.TrimSpace("The rollout is paused. " + h.Message)
	}
	for i := range pods {
		if podOf(&pods[i], d) {
			h.Pods = append(h.Pods, podHealth(&pods[i]))
		}
	}
	return h
}

// mainContainer is the one that runs the controller: "manager", or the first.
func mainContainer(cts []corev1.Container) *corev1.Container {
	for i := range cts {
		if cts[i].Name == managerContainer {
			return &cts[i]
		}
	}
	if len(cts) == 0 {
		return nil
	}
	return &cts[0]
}

func podOf(p *corev1.Pod, d *appsv1.Deployment) bool {
	sel, err := metav1.LabelSelectorAsSelector(d.Spec.Selector)
	return err == nil && !sel.Empty() && sel.Matches(labels.Set(p.Labels)) && ownedBy(p, d.Name)
}

// ownedBy tells a Deployment's Pods from those of another one with an
// overlapping selector: they belong to its ReplicaSet, named after both.
func ownedBy(p *corev1.Pod, deployment string) bool {
	o := metav1.GetControllerOf(p)
	return o != nil && o.Kind == "ReplicaSet" &&
		o.Name == deployment+"-"+p.Labels[appsv1.DefaultDeploymentUniqueLabelKey]
}

func wantedReplicas(d *appsv1.Deployment) int32 {
	if d.Spec.Replicas != nil {
		return *d.Spec.Replicas
	}
	return 1
}

func deploymentState(d *appsv1.Deployment) forgev1.ComponentHealth_State {
	want, st := wantedReplicas(d), d.Status
	current := st.ObservedGeneration >= d.Generation
	switch {
	case want == 0:
		return forgev1.ComponentHealth_STATE_STOPPED
	case st.AvailableReplicas == 0:
		return forgev1.ComponentHealth_STATE_UNAVAILABLE
	case current && st.UpdatedReplicas == want && st.Replicas == want && st.AvailableReplicas == want:
		return forgev1.ComponentHealth_STATE_HEALTHY
	case (!current || st.UpdatedReplicas < want || st.Replicas > want) && !rolloutFailed(d):
		return forgev1.ComponentHealth_STATE_PROGRESSING
	default:
		return forgev1.ComponentHealth_STATE_DEGRADED
	}
}

// rolloutFailed reports a rollout that is paused, ran into its deadline or
// cannot create Pods: it is not progressing, whatever the replica counts
// suggest.
func rolloutFailed(d *appsv1.Deployment) bool {
	if d.Spec.Paused {
		return true
	}
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentProgressing && c.Status == corev1.ConditionFalse ||
			c.Type == appsv1.DeploymentReplicaFailure && c.Status == corev1.ConditionTrue {
			return true
		}
	}
	return false
}

func deploymentMessage(d *appsv1.Deployment) string {
	var out []string
	for _, c := range d.Status.Conditions {
		bad := corev1.ConditionFalse
		if c.Type == appsv1.DeploymentReplicaFailure {
			bad = corev1.ConditionTrue
		}
		if c.Status == bad && c.Message != "" {
			out = append(out, resources.SanitizeText(c.Message))
		}
	}
	return strings.Join(out, " ")
}

func podHealth(p *corev1.Pod) *forgev1.ComponentPod {
	out := &forgev1.ComponentPod{Name: p.Name, Phase: string(p.Status.Phase), CreatedAt: p.CreationTimestamp.Unix()}
	if p.DeletionTimestamp != nil {
		out.Phase = "Terminating"
	}
	for _, c := range p.Status.Conditions {
		if c.Type == corev1.PodReady {
			out.Ready = c.Status == corev1.ConditionTrue
		}
	}
	var last *corev1.ContainerStateTerminated
	for _, cs := range slices.Concat(p.Status.InitContainerStatuses, p.Status.ContainerStatuses) {
		out.Restarts += cs.RestartCount
		if w := cs.State.Waiting; w != nil && out.WaitingReason == "" {
			out.WaitingReason = w.Reason
		}
		// Only reasons and codes: a termination message is the program's own
		// text and may hold anything.
		if t := cs.LastTerminationState.Terminated; t != nil && (last == nil || last.FinishedAt.Before(&t.FinishedAt)) {
			last = t
		}
	}
	if last != nil {
		out.LastTermination = fmt.Sprintf("%s (exit code %d)", cmp.Or(last.Reason, "Terminated"), last.ExitCode)
		if !last.FinishedAt.IsZero() {
			out.LastTerminatedAt = last.FinishedAt.Unix()
		}
	}
	return out
}

// controllerCapability says whether a Beskar7 manager that reconciles is
// available. Every signed-in user may know: without one nothing Forge
// changes takes effect.
func controllerCapability(namespace string, deps []appsv1.Deployment) *forgev1.Capability {
	out := &forgev1.Capability{Id: controllerCapabilityID, State: forgev1.Capability_STATE_UNAVAILABLE}
	found, stopped, unclear := false, true, false
	for i := range deps {
		m := managerConfiguration(&deps[i])
		if m == nil {
			continue
		}
		reconciles, known := runsControllers(m)
		if known && !reconciles {
			continue
		}
		found = true
		if deps[i].Status.AvailableReplicas > 0 {
			if known {
				out.State = forgev1.Capability_STATE_AVAILABLE
				return out
			}
			unclear = true
		}
		stopped = stopped && m.Replicas == 0
	}
	switch {
	case unclear:
		return controllerUnknown("the arguments of the manager in namespace " + namespace + " do not tell whether it runs controllers")
	case !found:
		out.Reason = "No Beskar7 manager Deployment was found in namespace " + namespace
	case stopped:
		out.Reason = "The Beskar7 manager in namespace " + namespace + " is scaled to zero"
	default:
		out.Reason = "The Beskar7 manager in namespace " + namespace + " has no available replica"
	}
	return out
}

// controllerUnknown reports that the check itself failed, so that nobody takes
// a missing warning for a running controller.
func controllerUnknown(reason string) *forgev1.Capability {
	return &forgev1.Capability{Id: controllerCapabilityID, State: forgev1.Capability_STATE_UNSPECIFIED, Reason: reason}
}

// runsControllers reports whether the manager reconciles, rather than only
// serving callbacks (--controllers=none, which Beskar7 compares without case
// and surrounding space). known is false when the arguments do not say.
func runsControllers(m *forgev1.ManagerConfiguration) (reconciles, known bool) {
	for _, f := range m.Flags {
		if f.Name == "controllers" {
			return !strings.EqualFold(strings.TrimSpace(f.Value), "none"), f.State == forgev1.ManagerFlag_STATE_KNOWN
		}
	}
	return true, !m.Incomplete
}
