// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/controllerlog"
	"github.com/beskar7/forge/gateway/internal/resources"
)

// GetControllerLog implements SystemService (ADR-0027). It reads as the
// signed-in user, and only the logs of controllers. Its errors are in the
// gateway's own words: those of Kubernetes name the node and its address.
func (s *Service) GetControllerLog(ctx context.Context, req *connect.Request[forgev1.GetControllerLogRequest]) (*connect.Response[forgev1.GetControllerLogResponse], error) {
	m := req.Msg
	what := "pod " + audit.Name(m.Pod)
	if m.Previous {
		what += ", previous container"
	}
	audit.Target(ctx, audit.Record{Group: appsv1.GroupName, Kind: "Deployment",
		Namespace: audit.Name(m.Namespace), Name: audit.Name(m.Deployment), Detail: what})
	recorded := false
	record := func(err error) {
		if recorded {
			return
		}
		recorded = true
		r := audit.Record{Outcome: audit.Success}
		if err != nil {
			r = audit.Record{Outcome: audit.Refused, Code: connect.CodeOf(err).String(), Detail: what}
			var ce *connect.Error
			if errors.As(err, &ce) {
				r.Detail += ": " + ce.Message()
			}
		}
		s.audit.Write(ctx, r)
	}
	resp, err := s.controllerLog(ctx, m, func() { record(nil) })
	if err != nil {
		record(err)
		return nil, err
	}
	return connect.NewResponse(resp), nil
}

func logError(code connect.Code, text string) error { return connect.NewError(code, errors.New(text)) }

// controllerLog calls opened once Kubernetes has agreed to send the log.
func (s *Service) controllerLog(ctx context.Context, m *forgev1.GetControllerLogRequest, opened func()) (*forgev1.GetControllerLogResponse, error) {
	c, err := s.registry.Resolve(m.Cluster)
	if err != nil {
		// Its own error quotes the name, which would reach the audit record.
		return nil, logError(connect.CodeOf(err), "the management cluster is unknown or not configured")
	}
	lines := int(m.Lines)
	switch {
	case lines == 0:
		lines = controllerlog.DefaultLines
	case lines < 0 || lines > controllerlog.MaxLines:
		return nil, logError(connect.CodeInvalidArgument, fmt.Sprintf("lines must be 1 to %d", controllerlog.MaxLines))
	}
	if !slices.Contains(s.controllerNamespaces(), m.Namespace) {
		return nil, logError(connect.CodeInvalidArgument, "Forge reads logs only in the namespaces of the controllers it is configured with")
	}
	for _, name := range []string{m.Deployment, m.Pod} {
		if len(validation.IsDNS1123Subdomain(name)) > 0 {
			return nil, logError(connect.CodeInvalidArgument, "deployment and pod must be names")
		}
	}
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	pod, err := controllerPod(ctx, cs, m.Namespace, m.Deployment, m.Pod)
	if err != nil {
		return nil, err
	}
	ct := mainContainer(pod.Spec.Containers)
	if ct == nil {
		return nil, logError(connect.CodeNotFound, "the Pod has no container")
	}
	state := containerState(pod, ct.Name)
	// Of these the error of Kubernetes would say no more than "bad request".
	if m.Previous && !state.previous {
		return nil, logError(connect.CodeFailedPrecondition, "there is no previous container: it was not restarted, or its log is gone")
	}
	if !m.Previous && !state.started {
		return nil, logError(connect.CodeFailedPrecondition, "the container has not started yet, so it has no log")
	}
	res, err := controllerlog.Read(ctx, lines, func(ctx context.Context, lines int) (io.ReadCloser, error) {
		tail := int64(lines)
		body, err := cs.CoreV1().Pods(m.Namespace).GetLogs(pod.Name, &corev1.PodLogOptions{
			Container: ct.Name, Previous: m.Previous, Timestamps: true, TailLines: &tail,
		}).Stream(ctx)
		if err == nil {
			opened()
		}
		return body, err
	})
	if err != nil {
		return nil, readLogError(ctx, err, m.Previous)
	}
	return &forgev1.GetControllerLogResponse{
		Cluster:      &forgev1.ClusterRef{Name: c.Name},
		Container:    ct.Name,
		Lines:        res.Lines,
		Asked:        int32(res.Asked), //nolint:gosec // at most MaxLines
		OlderLeftOut: res.OlderLeftOut,
		Failed:       res.Failed,
		HasPrevious:  state.previous,
		ReadAt:       time.Now().Unix(),
	}, nil
}

// controllerPod looks up a Pod of a controller, as the user, by the rules of
// component health.
func controllerPod(ctx context.Context, cs kubernetes.Interface, ns, deployment, name string) (*corev1.Pod, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	// Listed, not read by name: the profile gives list only.
	deps, err := cs.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{FieldSelector: "metadata.name=" + deployment, Limit: healthListLimit})
	if err != nil {
		return nil, lookupError(ctx, err, "list Deployments in this namespace")
	}
	i := slices.IndexFunc(deps.Items, func(d appsv1.Deployment) bool { return d.Name == deployment && isController(&d) })
	if i < 0 {
		return nil, logError(connect.CodeNotFound, "there is no controller Deployment of this name")
	}
	pods, err := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{FieldSelector: "metadata.name=" + name, Limit: healthListLimit})
	if err != nil {
		return nil, lookupError(ctx, err, "list Pods in this namespace")
	}
	for p := range pods.Items {
		if pods.Items[p].Name == name && podOf(&pods.Items[p], &deps.Items[i]) {
			return &pods.Items[p], nil
		}
	}
	return nil, logError(connect.CodeNotFound, "the Deployment has no Pod of this name; it may have been replaced")
}

func lookupError(ctx context.Context, err error, what string) error {
	if apierrors.IsForbidden(err) {
		return logError(connect.CodePermissionDenied, "you may not "+what)
	}
	return unreachable(ctx, "the management cluster did not answer")
}

func readLogError(ctx context.Context, err error, previous bool) error {
	switch {
	case errors.Is(err, controllerlog.ErrNewest) && ctx.Err() == nil:
		return logError(connect.CodeUnavailable, err.Error())
	case apierrors.IsForbidden(err):
		return logError(connect.CodePermissionDenied, "you may not read the logs of Pods in this namespace (get on pods/log)")
	case apierrors.IsNotFound(err):
		return logError(connect.CodeNotFound, "the Pod or its log is gone")
	case apierrors.IsBadRequest(err) && previous:
		return logError(connect.CodeFailedPrecondition, "there is no previous container: it was not restarted, or its log is gone")
	case apierrors.IsBadRequest(err):
		return logError(connect.CodeFailedPrecondition, "the container has no log yet")
	}
	return unreachable(ctx, "the node of the Pod did not answer")
}

func unreachable(ctx context.Context, text string) error {
	if errors.Is(ctx.Err(), context.Canceled) {
		return logError(connect.CodeCanceled, "request canceled")
	}
	return logError(connect.CodeUnavailable, text)
}

type logState struct{ started, previous bool }

// containerState says which logs of a container there can be. While one waits
// after a crash, Kubernetes serves the log of the run before as the current.
func containerState(p *corev1.Pod, container string) logState {
	for _, cs := range p.Status.ContainerStatuses {
		if cs.Name != container {
			continue
		}
		last := cs.LastTerminationState.Terminated
		return logState{
			started:  cs.State.Running != nil || cs.State.Terminated != nil || last != nil,
			previous: last != nil,
		}
	}
	return logState{}
}

// logsForbidden reports whether Kubernetes says that the user may not read
// logs in a namespace. When it does not answer, trying will tell.
func logsForbidden(ctx context.Context, cs kubernetes.Interface, ns string) bool {
	r, err := cs.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &authorizationv1.ResourceAttributes{
			Namespace: ns, Verb: "get", Resource: "pods", Subresource: "log",
		}},
	}, metav1.CreateOptions{})
	return err == nil && !r.Status.Allowed
}
