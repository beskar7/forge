// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"errors"
	"time"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/metrics"
	"github.com/beskar7/forge/gateway/internal/resources"
)

// GetMetrics implements SystemService. Prometheus does not know the user, so
// the gateway asks Kubernetes first whether they may read metrics: the same
// right the Beskar7 manager itself asks for (ADR-0018).
func (s *Service) GetMetrics(ctx context.Context, req *connect.Request[forgev1.GetMetricsRequest]) (*connect.Response[forgev1.GetMetricsResponse], error) {
	c, err := s.registry.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	ref := &forgev1.ClusterRef{Name: c.Name}
	if s.metrics == nil {
		return connect.NewResponse(&forgev1.GetMetricsResponse{Cluster: ref}), nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	if err := mayReadMetrics(ctx, cs); err != nil {
		return nil, err
	}
	resp, err := s.metrics.Read(ctx, req.Msg.Window)
	if err != nil {
		// The detail can name internal addresses: it is for the log.
		s.log.Warn("metrics could not be read", "error", err)
		msg := "Prometheus could not be read; the gateway log has the reason"
		var status *metrics.StatusError
		if errors.As(err, &status) {
			msg = status.Error()
		}
		return nil, connect.NewError(connect.CodeUnavailable, errors.New(msg))
	}
	resp.Cluster = ref
	return connect.NewResponse(resp), nil
}

func mayReadMetrics(ctx context.Context, cs kubernetes.Interface) error {
	review, err := cs.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			NonResourceAttributes: &authorizationv1.NonResourceAttributes{Path: "/metrics", Verb: "get"},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		return resources.ToConnect(err)
	}
	if !review.Status.Allowed {
		return connect.NewError(connect.CodePermissionDenied, errors.New("reading metrics needs get on the URL /metrics"))
	}
	return nil
}
