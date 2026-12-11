// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package clusters resolves management cluster references.
package clusters

import (
	"fmt"

	"connectrpc.com/connect"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/kube"
)

// Registry holds the configured management clusters. The initial release
// serves exactly one; the type exists so that contracts stay stable when
// more are added.
type Registry struct {
	def  *kube.Cluster
	byID map[string]*kube.Cluster
	list []*kube.Cluster
}

// NewRegistry builds a registry whose first cluster is the default.
func NewRegistry(cs ...*kube.Cluster) *Registry {
	r := &Registry{byID: map[string]*kube.Cluster{}}
	for i, c := range cs {
		if i == 0 {
			r.def = c
		}
		r.byID[c.Name] = c
		r.list = append(r.list, c)
	}
	return r
}

// Resolve implements resources.Clusters.
func (r *Registry) Resolve(ref *forgev1.ClusterRef) (*kube.Cluster, error) {
	if ref == nil || ref.Name == "" {
		if r.def == nil {
			return nil, connect.NewError(connect.CodeUnavailable, fmt.Errorf("no management cluster configured"))
		}
		return r.def, nil
	}
	c, ok := r.byID[ref.Name]
	if !ok {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("unknown management cluster %q", ref.Name))
	}
	return c, nil
}

// All returns every cluster, default first.
func (r *Registry) All() []*kube.Cluster { return r.list }
