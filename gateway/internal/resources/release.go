// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"connectrpc.com/connect"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	forceReleaseAnnotation  = infraGroup + "/force-release"
	deleteForMoveAnnotation = "clusterctl.cluster.x-k8s.io/delete-for-move"
	machineFinalizer        = "beskar7machine." + infraGroup
)

var (
	physicalHostKind   = schema.GroupKind{Group: infraGroup, Kind: "PhysicalHost"}
	machineKind        = schema.GroupKind{Group: capiGroup, Kind: "Machine"}
	beskar7MachineKind = schema.GroupKind{Group: infraGroup, Kind: "Beskar7Machine"}
)

// claimedBy names the consumer of a PhysicalHost, or returns "" when none is
// recorded. Beskar7 takes any consumerRef as a claim, whatever it holds.
func claimedBy(host map[string]any) string {
	ref, found, _ := unstructured.NestedFieldNoCopy(host, "spec", "consumerRef")
	if !found || ref == nil {
		return ""
	}
	m, _ := ref.(map[string]any)
	kind, _ := m["kind"].(string)
	name, _ := m["name"].(string)
	if kind == "" {
		kind = "consumer"
	}
	if name == "" {
		name = "(unnamed)"
	}
	if ns, _ := m["namespace"].(string); ns != "" {
		name = ns + "/" + name
	}
	return kind + " " + name
}

// controlPlaneOwner names the control plane object that manages a Machine, or
// returns "". Deleting such a machine by hand can cost etcd its majority.
func controlPlaneOwner(m *unstructured.Unstructured) string {
	for _, o := range m.GetOwnerReferences() {
		if group, _, _ := strings.Cut(o.APIVersion, "/"); group == "controlplane."+capiGroup {
			return o.Kind + " " + o.Name
		}
	}
	return ""
}

// forceReleaseProblem reports why force-release would not do what the
// operator expects on m, or "".
func forceReleaseProblem(m *unstructured.Unstructured) string {
	if m.GetDeletionTimestamp() == nil {
		// Set on a live machine, the annotation would make some later release skip
		// the power-off without anybody deciding it then.
		return "the machine is not being deleted"
	}
	held := false
	for _, f := range m.GetFinalizers() {
		held = held || f == machineFinalizer
	}
	if !held {
		return "Beskar7 has already released the machine's host"
	}
	owned := false
	for _, o := range m.GetOwnerReferences() {
		group, _, _ := strings.Cut(o.APIVersion, "/")
		owned = owned || (o.Kind == "Machine" && group == capiGroup)
	}
	if !owned {
		return "no Cluster API Machine owns the machine, so Beskar7 does not act on it"
	}
	if _, moving := m.GetAnnotations()[deleteForMoveAnnotation]; moving {
		return "the machine is being moved to another management cluster and keeps its host"
	}
	return ""
}

// ForceRelease implements ResourceService. It is deprecated in favour of
// ForceReleaseHost, and served until the package version that leaves it out
// (ADR-0022).
func (s *Service) ForceRelease(ctx context.Context, req *connect.Request[forgev1.ForceReleaseRequest]) (*connect.Response[forgev1.ForceReleaseResponse], error) {
	if err := s.forceRelease(ctx, req.Msg.Cluster, req.Msg.Ref, req.Msg.ResourceVersion); err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.ForceReleaseResponse{}), nil
}

// ForceReleaseHost implements HostOperationsService.
func (s *Service) ForceReleaseHost(ctx context.Context, req *connect.Request[forgev1.ForceReleaseHostRequest]) (*connect.Response[forgev1.ForceReleaseHostResponse], error) {
	if err := s.forceRelease(ctx, req.Msg.Cluster, req.Msg.Ref, req.Msg.ResourceVersion); err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.ForceReleaseHostResponse{}), nil
}

func (s *Service) forceRelease(ctx context.Context, cluster *forgev1.ClusterRef, ref *forgev1.ObjectRef, rv string) error {
	auditRef(ctx, &forgev1.KindRef{Group: beskar7MachineKind.Group, Kind: beskar7MachineKind.Kind}, ref, false)
	if ref == nil || ref.Namespace == "" || ref.Name == "" || ref.Uid == "" || rv == "" {
		return invalid("force release requires namespace, name, uid and resource_version")
	}
	r, err := s.resolve(cluster, &forgev1.KindRef{Group: beskar7MachineKind.Group, Kind: beskar7MachineKind.Kind}, VerbUpdate)
	if err != nil {
		return err
	}
	ri, err := r.client(ctx, ref.Namespace)
	if err != nil {
		return ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	changed := connect.NewError(connect.CodeAborted, errors.New("the machine changed since it was loaded; review it and confirm again"))
	live, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return ToConnect(err)
	}
	if string(live.GetUID()) != ref.Uid || live.GetResourceVersion() != rv {
		return changed
	}
	if problem := forceReleaseProblem(live); problem != "" {
		return connect.NewError(connect.CodeFailedPrecondition, errors.New(problem))
	}
	// A merge patch that carries the resourceVersion is refused when it is stale.
	body, err := json.Marshal(map[string]any{"metadata": map[string]any{
		"uid": ref.Uid, "resourceVersion": rv,
		"annotations": map[string]any{forceReleaseAnnotation: "true"},
	}})
	if err != nil {
		return ToConnect(err)
	}
	_, err = ri.Patch(ctx, ref.Name, types.MergePatchType, body, metav1.PatchOptions{FieldManager: fieldManager})
	s.wrote(ctx, false, err, "")
	if err != nil {
		return ToConnect(err)
	}
	return nil
}
