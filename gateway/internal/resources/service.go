// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	apimeta "k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	utiljson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/kube"
)

const (
	maxPageSize       = 200
	defaultPageSize   = 100
	maxAccessChecks   = 100
	maxObjectBytes    = 1 << 20 // 1 MiB, below the 1.5 MiB etcd object limit
	requestTimeout    = 30 * time.Second
	fieldManager      = "beskar7-forge"
	watchMinTimeout   = 5 * time.Minute
	watchTimeoutRange = 5 * time.Minute
)

// Clusters resolves a ClusterRef to a management cluster.
type Clusters interface {
	Resolve(ref *forgev1.ClusterRef) (*kube.Cluster, error)
}

// Service implements forgev1alpha1connect.ResourceServiceHandler.
type Service struct {
	clusters Clusters
	policies map[schema.GroupKind]KindPolicy
	order    []KindPolicy
	audit    *audit.Logger

	watchMu        sync.Mutex
	watchesPerUser map[string]int
	maxWatches     int
}

var _ forgev1alpha1connect.ResourceServiceHandler = (*Service)(nil)

// NewService builds a Service over the given allowlist.
func NewService(clusters Clusters, policies []KindPolicy, a *audit.Logger, maxWatchesPerUser int) *Service {
	m := make(map[schema.GroupKind]KindPolicy, len(policies))
	for _, p := range policies {
		m[p.GroupKind] = p
	}
	if maxWatchesPerUser <= 0 {
		maxWatchesPerUser = 32
	}
	return &Service{clusters: clusters, policies: m, order: policies, audit: a,
		watchesPerUser: map[string]int{}, maxWatches: maxWatchesPerUser}
}

func invalid(format string, a ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, a...))
}

// resolved bundles the lookups every call needs.
type resolved struct {
	cluster *kube.Cluster
	policy  KindPolicy
	mapping *kube.Mapping
}

func (s *Service) resolve(ref *forgev1.ClusterRef, k *forgev1.KindRef, verb Verb) (*resolved, error) {
	if k == nil || k.Kind == "" {
		return nil, invalid("kind is required")
	}
	gk := schema.GroupKind{Group: k.Group, Kind: k.Kind}
	p, ok := s.policies[gk]
	if !ok {
		return nil, invalid("kind %s is not available through Forge", gk.String())
	}
	if !p.Allows(verb) {
		return nil, connect.NewError(connect.CodePermissionDenied, fmt.Errorf("the gateway does not permit %s on %s", verb, gk.String()))
	}
	c, err := s.clusters.Resolve(ref)
	if err != nil {
		return nil, err
	}
	m, err := c.Mapping(gk, k.Version)
	if err != nil {
		return nil, mappingError(gk, err)
	}
	return &resolved{cluster: c, policy: p, mapping: m}, nil
}

func (r *resolved) client(ctx context.Context, namespace string) (dynamic.ResourceInterface, error) {
	dc, err := r.cluster.Dynamic(ctx)
	if err != nil {
		return nil, err
	}
	nri := dc.Resource(r.mapping.GVR)
	if r.mapping.Namespaced {
		if namespace == "" {
			return nri, nil // all namespaces, list/watch only
		}
		return nri.Namespace(namespace), nil
	}
	return nri, nil
}

func validateSelectors(label, field string) error {
	if label != "" {
		if _, err := labels.Parse(label); err != nil {
			return invalid("invalid label selector: %v", err)
		}
	}
	if field != "" {
		if _, err := fields.ParseSelector(field); err != nil {
			return invalid("invalid field selector: %v", err)
		}
	}
	return nil
}

func encode(u *unstructured.Unstructured) (*forgev1.Object, error) {
	Redact(u.Object)
	b, err := json.Marshal(u.Object)
	if err != nil {
		return nil, err
	}
	return &forgev1.Object{Json: b}, nil
}

func decode(o *forgev1.Object) (*unstructured.Unstructured, error) {
	if o == nil || len(o.Json) == 0 {
		return nil, invalid("object is required")
	}
	if len(o.Json) > maxObjectBytes {
		return nil, invalid("object exceeds %d bytes", maxObjectBytes)
	}
	if err := checkCost(o.Json); err != nil {
		return nil, err
	}
	m := map[string]any{}
	// utiljson keeps integers as int64, so large values are not rounded
	// through float64.
	if err := utiljson.Unmarshal(o.Json, &m); err != nil {
		return nil, invalid("object is not valid JSON: %v", err)
	}
	if err := checkPaths(m, 0); err != nil {
		return nil, err
	}
	return &unstructured.Unstructured{Object: m}, nil
}

func (s *Service) kindFromObject(u *unstructured.Unstructured) *forgev1.KindRef {
	gvk := u.GroupVersionKind()
	return &forgev1.KindRef{Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind}
}

// ListKinds implements ResourceService.
func (s *Service) ListKinds(ctx context.Context, req *connect.Request[forgev1.ListKindsRequest]) (*connect.Response[forgev1.ListKindsResponse], error) {
	c, err := s.clusters.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	resp := &forgev1.ListKindsResponse{}
	for _, p := range s.order {
		m, err := c.Mapping(p.GroupKind, "")
		if err != nil {
			resp.Unavailable = append(resp.Unavailable, &forgev1.KindRef{Group: p.GroupKind.Group, Kind: p.GroupKind.Kind})
			continue
		}
		verbs := make([]string, 0, len(p.Verbs))
		for _, v := range p.Verbs {
			verbs = append(verbs, string(v))
		}
		resp.Kinds = append(resp.Kinds, &forgev1.KindInfo{
			Kind:           &forgev1.KindRef{Group: m.GVK.Group, Version: m.GVK.Version, Kind: m.GVK.Kind},
			Resource:       m.GVR.Resource,
			Namespaced:     m.Namespaced,
			ServedVersions: []string{m.GVK.Version},
			GatewayVerbs:   verbs,
		})
	}
	return connect.NewResponse(resp), nil
}

// GetSchema implements ResourceService.
func (s *Service) GetSchema(ctx context.Context, req *connect.Request[forgev1.GetSchemaRequest]) (*connect.Response[forgev1.GetSchemaResponse], error) {
	r, err := s.resolve(req.Msg.Cluster, req.Msg.Kind, VerbGet)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	doc, err := r.cluster.OpenAPIV3(ctx, r.mapping.GVK.GroupVersion())
	if err != nil {
		return nil, ToConnect(err)
	}
	schemaJSON, err := extractSchema(doc, r.mapping.GVK)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, err)
	}
	return connect.NewResponse(&forgev1.GetSchemaResponse{
		Kind:          &forgev1.KindRef{Group: r.mapping.GVK.Group, Version: r.mapping.GVK.Version, Kind: r.mapping.GVK.Kind},
		OpenapiV3Json: schemaJSON,
	}), nil
}

// List implements ResourceService.
func (s *Service) List(ctx context.Context, req *connect.Request[forgev1.ListRequest]) (*connect.Response[forgev1.ListResponse], error) {
	m := req.Msg
	r, err := s.resolve(m.Cluster, m.Kind, VerbList)
	if err != nil {
		return nil, err
	}
	if err := validateSelectors(m.LabelSelector, m.FieldSelector); err != nil {
		return nil, err
	}
	limit := m.Limit
	if limit <= 0 {
		limit = defaultPageSize
	}
	if limit > maxPageSize {
		limit = maxPageSize
	}
	ri, err := r.client(ctx, m.Namespace)
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	list, err := ri.List(ctx, metav1.ListOptions{
		LabelSelector: m.LabelSelector,
		FieldSelector: m.FieldSelector,
		Limit:         limit,
		Continue:      m.Continue,
	})
	if err != nil {
		return nil, ToConnect(err)
	}
	resp := &forgev1.ListResponse{ResourceVersion: list.GetResourceVersion(), Continue: list.GetContinue()}
	if rc := list.GetRemainingItemCount(); rc != nil {
		v := *rc
		resp.RemainingItemCount = &v
	}
	for i := range list.Items {
		o, err := encode(&list.Items[i])
		if err != nil {
			return nil, ToConnect(err)
		}
		resp.Items = append(resp.Items, o)
		list.Items[i].Object = nil // a page of them takes far more memory than the answer
	}
	return connect.NewResponse(resp), nil
}

// Get implements ResourceService.
func (s *Service) Get(ctx context.Context, req *connect.Request[forgev1.GetRequest]) (*connect.Response[forgev1.GetResponse], error) {
	ref := req.Msg.Ref
	if ref == nil || ref.Name == "" {
		return nil, invalid("ref with name is required")
	}
	r, err := s.resolve(req.Msg.Cluster, ref.Kind, VerbGet)
	if err != nil {
		return nil, err
	}
	if r.mapping.Namespaced && ref.Namespace == "" {
		return nil, invalid("namespace is required for %s", r.mapping.GVK.Kind)
	}
	ri, err := r.client(ctx, ref.Namespace)
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	u, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, ToConnect(err)
	}
	if ref.Uid != "" && string(u.GetUID()) != ref.Uid {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the object was replaced (UID changed)"))
	}
	o, err := encode(u)
	if err != nil {
		return nil, ToConnect(err)
	}
	return connect.NewResponse(&forgev1.GetResponse{Object: o}), nil
}

func (s *Service) acquireWatch(user string) bool {
	s.watchMu.Lock()
	defer s.watchMu.Unlock()
	if s.watchesPerUser[user] >= s.maxWatches {
		return false
	}
	s.watchesPerUser[user]++
	return true
}

func (s *Service) releaseWatch(user string) {
	s.watchMu.Lock()
	defer s.watchMu.Unlock()
	s.watchesPerUser[user]--
	if s.watchesPerUser[user] <= 0 {
		delete(s.watchesPerUser, user)
	}
}

// Watch implements ResourceService. Each stream is one impersonated watch on
// the API server; there is no shared privileged cache.
func (s *Service) Watch(ctx context.Context, req *connect.Request[forgev1.WatchRequest], stream *connect.ServerStream[forgev1.WatchResponse]) error {
	m := req.Msg
	r, err := s.resolve(m.Cluster, m.Kind, VerbWatch)
	if err != nil {
		return err
	}
	if err := validateSelectors(m.LabelSelector, m.FieldSelector); err != nil {
		return err
	}
	// Without a version, or with 0, the API server first sends every object
	// there is, which costs far more than a page of a list.
	if m.ResourceVersion == "" || m.ResourceVersion == "0" {
		return invalid("resource_version is required: list first, and watch from the version of the list")
	}
	id := auth.IdentityFrom(ctx)
	if id == nil {
		return ToConnect(kube.ErrNoIdentity)
	}
	if !s.acquireWatch(id.Username) {
		return connect.NewError(connect.CodeResourceExhausted, errors.New("too many concurrent watches for this user"))
	}
	defer s.releaseWatch(id.Username)

	ri, err := r.client(ctx, m.Namespace)
	if err != nil {
		return ToConnect(err)
	}
	timeout := int64((watchMinTimeout + time.Duration(rand.Int64N(int64(watchTimeoutRange)))).Seconds()) //nolint:gosec // jitter, not security relevant
	w, err := ri.Watch(ctx, metav1.ListOptions{
		LabelSelector:       m.LabelSelector,
		FieldSelector:       m.FieldSelector,
		ResourceVersion:     m.ResourceVersion,
		AllowWatchBookmarks: true,
		TimeoutSeconds:      &timeout,
	})
	if err != nil {
		return ToConnect(err)
	}
	defer w.Stop()
	// Send the response headers now, so the client knows the watch is open
	// even when no event arrives for a while.
	if err := stream.Send(nil); err != nil {
		return nil
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case ev, ok := <-w.ResultChan():
			if !ok {
				return nil // server timeout; the client resumes from its last version
			}
			out, err := convertEvent(ev)
			if err != nil {
				return err
			}
			if out == nil {
				continue
			}
			if err := stream.Send(out); err != nil {
				return nil
			}
		}
	}
}

func convertEvent(ev watch.Event) (*forgev1.WatchResponse, error) {
	if ev.Type == watch.Error {
		st, ok := ev.Object.(*metav1.Status)
		if ok && (st.Code == 410 || st.Reason == metav1.StatusReasonExpired || st.Reason == metav1.StatusReasonGone) {
			return nil, connect.NewError(connect.CodeOutOfRange, errors.New("resource version expired; relist"))
		}
		msg := "watch failed"
		if ok {
			msg = SanitizeText(st.Message)
		}
		return nil, connect.NewError(connect.CodeUnavailable, errors.New(msg))
	}
	u, ok := ev.Object.(*unstructured.Unstructured)
	if !ok {
		return nil, nil
	}
	var t forgev1.WatchResponse_Type
	switch ev.Type {
	case watch.Added:
		t = forgev1.WatchResponse_TYPE_ADDED
	case watch.Modified:
		t = forgev1.WatchResponse_TYPE_MODIFIED
	case watch.Deleted:
		t = forgev1.WatchResponse_TYPE_DELETED
	case watch.Bookmark:
		return &forgev1.WatchResponse{Type: forgev1.WatchResponse_TYPE_BOOKMARK, ResourceVersion: u.GetResourceVersion()}, nil
	default:
		return nil, nil
	}
	rv := u.GetResourceVersion()
	o, err := encode(u)
	if err != nil {
		return nil, ToConnect(err)
	}
	return &forgev1.WatchResponse{Type: t, Object: o, ResourceVersion: rv}, nil
}

func dryRunOpt(dry bool) []string {
	if dry {
		return []string{metav1.DryRunAll}
	}
	return nil
}

// wrote records the answer to a write sent to the API server. The interceptor
// records requests that end before one (audit.Logger.Interceptor). An API
// server message can quote the object, so only its code is recorded.
func (s *Service) wrote(ctx context.Context, dryRun bool, err error, detail string) {
	outcome, code := audit.Result(err, ToConnect(err), dryRun)
	s.audit.Write(ctx, audit.Record{Outcome: outcome, Code: code, Detail: detail})
}

func auditObject(ctx context.Context, u *unstructured.Unstructured, dryRun bool) {
	gvk := u.GroupVersionKind()
	audit.Target(ctx, audit.Record{Group: gvk.Group, Kind: gvk.Kind, Namespace: u.GetNamespace(),
		Name: cmp.Or(u.GetName(), u.GetGenerateName()), UID: string(u.GetUID()), DryRun: dryRun})
}

func auditRef(ctx context.Context, k *forgev1.KindRef, ref *forgev1.ObjectRef, dryRun bool) {
	audit.Target(ctx, audit.Record{Group: k.GetGroup(), Kind: k.GetKind(), Namespace: ref.GetNamespace(),
		Name: ref.GetName(), UID: ref.GetUid(), DryRun: dryRun})
}

// paths lists what an update changes, without the values. A list too long for
// a record is reduced to the parts of the object that change, each with its
// number of changes, so that long keys cannot push a change out of it.
func paths(ops []Op) string {
	out := make([]string, len(ops))
	parts := map[string]int{}
	for i, op := range ops {
		out[i] = op.Op + " " + op.Path
		seg := strings.SplitN(op.Path, "/", 4)
		parts[strings.Join(seg[:min(3, len(seg))], "/")]++
	}
	if s := strings.Join(out, ", "); len(s) <= audit.MaxDetail {
		return s
	}
	out = out[:0]
	for _, p := range slices.Sorted(maps.Keys(parts)) {
		out = append(out, fmt.Sprintf("%s (%d)", p, parts[p]))
	}
	return fmt.Sprintf("%d changes: %s", len(ops), strings.Join(out, ", "))
}

// Create implements ResourceService.
func (s *Service) Create(ctx context.Context, req *connect.Request[forgev1.CreateRequest]) (*connect.Response[forgev1.CreateResponse], error) {
	u, err := decode(req.Msg.Object)
	if err != nil {
		return nil, err
	}
	auditObject(ctx, u, req.Msg.DryRun)
	r, err := s.resolve(req.Msg.Cluster, s.kindFromObject(u), VerbCreate)
	if err != nil {
		return nil, err
	}
	if u.GetName() == "" && u.GetGenerateName() == "" {
		return nil, invalid("metadata.name is required")
	}
	if r.mapping.Namespaced && u.GetNamespace() == "" {
		return nil, invalid("metadata.namespace is required for %s", r.mapping.GVK.Kind)
	}
	if len(u.GetFinalizers()) > 0 || len(u.GetOwnerReferences()) > 0 {
		return nil, invalid("finalizers and ownerReferences cannot be set through Forge")
	}
	for k := range u.GetAnnotations() {
		if protectedAnnotation(k) {
			return nil, invalid("annotation %q cannot be set through Forge", k)
		}
	}
	for k := range u.GetLabels() {
		if protectedLabel(k) {
			return nil, invalid("label %q is managed by Cluster API", k)
		}
	}
	if paths := protectedInCreate(u.Object, r.policy.ProtectedPaths, r.policy.MetadataRoots...); len(paths) > 0 {
		return nil, ToConnect(&ProtectedChangeError{Paths: paths})
	}
	delete(u.Object, "status")
	if md, ok := u.Object["metadata"].(map[string]any); ok {
		for _, k := range []string{"resourceVersion", "uid", "creationTimestamp", "managedFields", "generation", "selfLink", "deletionTimestamp"} {
			delete(md, k)
		}
	}
	ri, err := r.client(ctx, u.GetNamespace())
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	out, err := ri.Create(ctx, u, metav1.CreateOptions{DryRun: dryRunOpt(req.Msg.DryRun), FieldManager: fieldManager, FieldValidation: "Strict"})
	if err == nil {
		auditObject(ctx, out, req.Msg.DryRun) // with its UID, and its name if that was generated
	}
	s.wrote(ctx, req.Msg.DryRun, err, "")
	if err != nil {
		return nil, ToConnect(err)
	}
	o, err := encode(out)
	if err != nil {
		return nil, ToConnect(err)
	}
	return connect.NewResponse(&forgev1.CreateResponse{Result: &forgev1.MutationResult{Object: o, DryRun: req.Msg.DryRun}}), nil
}

// Update implements ResourceService.
func (s *Service) Update(ctx context.Context, req *connect.Request[forgev1.UpdateRequest]) (*connect.Response[forgev1.UpdateResponse], error) {
	desired, err := decode(req.Msg.Object)
	if err != nil {
		return nil, err
	}
	auditObject(ctx, desired, req.Msg.DryRun)
	r, err := s.resolve(req.Msg.Cluster, s.kindFromObject(desired), VerbUpdate)
	if err != nil {
		return nil, err
	}
	baseRV := desired.GetResourceVersion()
	if baseRV == "" {
		return nil, invalid("metadata.resourceVersion is required so that concurrent changes are detected")
	}
	if desired.GetName() == "" {
		return nil, invalid("metadata.name is required")
	}
	ri, err := r.client(ctx, desired.GetNamespace())
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	live, err := ri.Get(ctx, desired.GetName(), metav1.GetOptions{})
	if err != nil {
		return nil, ToConnect(err)
	}
	uid := desired.GetUID()
	if uid == "" {
		auditObject(ctx, live, req.Msg.DryRun) // for its UID
	}
	if uid != "" && uid != live.GetUID() {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the object was deleted and recreated since it was loaded"))
	}
	if live.GetResourceVersion() != baseRV {
		return nil, connect.NewError(connect.CodeAborted, errors.New("the object changed since it was loaded; reload it and reapply your edit"))
	}
	if live.GetDeletionTimestamp() != nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the object is being deleted"))
	}

	liveView := live.DeepCopy()
	Redact(liveView.Object)
	// Status belongs to the controller and is dropped from the diff below;
	// an edited status is refused rather than silently ignored.
	if err := checkStatusUnchanged(desired.Object, liveView.Object); err != nil {
		return nil, ToConnect(err)
	}
	stripServerFields(liveView.Object)
	want := desired.DeepCopy()
	stripServerFields(want.Object)

	ops := diff(liveView.Object, want.Object)
	if err := checkOps(ops, liveView.Object, r.policy.ProtectedPaths, r.policy.MetadataRoots...); err != nil {
		return nil, ToConnect(err)
	}
	if err := restoreRedacted(ops, liveView.Object, live.Object); err != nil {
		return nil, err
	}
	resp := &forgev1.UpdateResponse{Result: &forgev1.MutationResult{DryRun: req.Msg.DryRun}}
	for _, op := range ops {
		resp.Result.Operations = append(resp.Result.Operations, &forgev1.PatchOperation{Op: op.Op, Path: op.Path})
	}
	if len(ops) == 0 {
		o, err := encode(live)
		if err != nil {
			return nil, ToConnect(err)
		}
		resp.Result.Object = o
		return connect.NewResponse(resp), nil
	}
	patch := append([]Op{{Op: "test", Path: "/metadata/resourceVersion", Value: baseRV}}, ops...)
	body, err := json.Marshal(patch)
	if err != nil {
		return nil, ToConnect(err)
	}
	out, err := ri.Patch(ctx, live.GetName(), types.JSONPatchType, body, metav1.PatchOptions{
		DryRun: dryRunOpt(req.Msg.DryRun), FieldManager: fieldManager, FieldValidation: "Strict",
	})
	s.wrote(ctx, req.Msg.DryRun, err, paths(ops))
	if err != nil {
		// A failed JSON Patch test means the object moved between our read and
		// the patch.
		if se := ToConnect(err); connect.CodeOf(se) == connect.CodeUnknown || connect.CodeOf(se) == connect.CodeInvalidArgument {
			if live2, gerr := ri.Get(ctx, live.GetName(), metav1.GetOptions{}); gerr == nil && live2.GetResourceVersion() != baseRV {
				return nil, connect.NewError(connect.CodeAborted, errors.New("the object changed since it was loaded; reload it and reapply your edit"))
			}
		}
		return nil, ToConnect(err)
	}
	o, err := encode(out)
	if err != nil {
		return nil, ToConnect(err)
	}
	resp.Result.Object = o
	return connect.NewResponse(resp), nil
}

// Delete implements ResourceService.
func (s *Service) Delete(ctx context.Context, req *connect.Request[forgev1.DeleteRequest]) (*connect.Response[forgev1.DeleteResponse], error) {
	m := req.Msg
	// allow_claimed is deprecated in favour of DeleteClaimedHost, and honoured
	// until the package version that leaves it out (ADR-0022).
	res, err := s.deleteObject(ctx, m.Cluster, m.Ref.GetKind(), m.Ref, m.ResourceVersion, m.DryRun, m.AllowClaimed) //nolint:staticcheck // see above
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.DeleteResponse{Result: res}), nil
}

// DeleteClaimedHost implements HostOperationsService.
func (s *Service) DeleteClaimedHost(ctx context.Context, req *connect.Request[forgev1.DeleteClaimedHostRequest]) (*connect.Response[forgev1.DeleteClaimedHostResponse], error) {
	m := req.Msg
	// The kind in the request is ignored: this call deletes hosts only.
	kind := &forgev1.KindRef{Group: physicalHostKind.Group, Kind: physicalHostKind.Kind}
	res, err := s.deleteObject(ctx, m.Cluster, kind, m.Ref, m.ResourceVersion, m.DryRun, true)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.DeleteClaimedHostResponse{Result: res}), nil
}

// deleteObject deletes ref, of the given kind. allowClaimed lets a claimed
// PhysicalHost be deleted.
func (s *Service) deleteObject(ctx context.Context, cluster *forgev1.ClusterRef, kind *forgev1.KindRef, ref *forgev1.ObjectRef, rv string, dryRun, allowClaimed bool) (*forgev1.MutationResult, error) {
	auditRef(ctx, kind, ref, dryRun)
	if ref == nil || ref.Name == "" || ref.Uid == "" {
		return nil, invalid("delete requires name and uid")
	}
	if rv == "" {
		return nil, invalid("delete requires the resource_version that was confirmed")
	}
	r, err := s.resolve(cluster, kind, VerbDelete)
	if err != nil {
		return nil, err
	}
	if r.mapping.Namespaced && ref.Namespace == "" {
		return nil, invalid("namespace is required for %s", r.mapping.GVK.Kind)
	}
	ri, err := r.client(ctx, ref.Namespace)
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	uid := types.UID(ref.Uid)
	detail := ""
	if r.policy.GroupKind == physicalHostKind || r.policy.GroupKind == machineKind {
		// The resourceVersion precondition ties the delete to the state seen here.
		live, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
		if err != nil {
			return nil, ToConnect(err)
		}
		if live.GetResourceVersion() != rv || live.GetUID() != uid {
			return nil, connect.NewError(connect.CodeAborted, errors.New("the object changed since it was loaded; review it and confirm again"))
		}
		if r.policy.GroupKind == machineKind {
			if owner := controlPlaneOwner(live); owner != "" {
				return nil, connect.NewError(connect.CodeFailedPrecondition,
					fmt.Errorf("the machine is managed by %s; change the control plane instead", owner))
			}
		} else if consumer := claimedBy(live.Object); consumer != "" {
			// Deleted all the same, if the request says so.
			detail = "claimed by " + consumer
			if !allowClaimed {
				return nil, connect.NewError(connect.CodeFailedPrecondition,
					fmt.Errorf("the host is claimed by %s; release it by deleting that machine first", consumer))
			}
		}
	}
	pre := &metav1.Preconditions{UID: &uid, ResourceVersion: &rv}
	policy := metav1.DeletePropagationBackground
	err = ri.Delete(ctx, ref.Name, metav1.DeleteOptions{Preconditions: pre, DryRun: dryRunOpt(dryRun), PropagationPolicy: &policy})
	s.wrote(ctx, dryRun, err, detail)
	if err != nil {
		return nil, ToConnect(err)
	}
	return &forgev1.MutationResult{DryRun: dryRun}, nil
}

// ListEvents implements ResourceService.
func (s *Service) ListEvents(ctx context.Context, req *connect.Request[forgev1.ListEventsRequest]) (*connect.Response[forgev1.ListEventsResponse], error) {
	m := req.Msg
	r, err := s.resolve(m.Cluster, &forgev1.KindRef{Kind: "Event"}, VerbList)
	if err != nil {
		return nil, err
	}
	opts := metav1.ListOptions{Limit: maxPageSize, Continue: m.Continue}
	if m.Limit > 0 && m.Limit < maxPageSize {
		opts.Limit = m.Limit
	}
	ns := m.Namespace
	if io := m.InvolvedObject; io != nil {
		if io.Name == "" || io.Kind == nil {
			return nil, invalid("involved object requires kind and name")
		}
		sel := fields.Set{"involvedObject.name": io.Name, "involvedObject.kind": io.Kind.Kind}
		if io.Namespace != "" {
			sel["involvedObject.namespace"] = io.Namespace
			ns = io.Namespace
		}
		if io.Uid != "" {
			sel["involvedObject.uid"] = io.Uid
		}
		opts.FieldSelector = fields.SelectorFromSet(sel).String()
	}
	ri, err := r.client(ctx, ns)
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	list, err := ri.List(ctx, opts)
	if err != nil {
		return nil, ToConnect(err)
	}
	resp := &forgev1.ListEventsResponse{Continue: list.GetContinue(), ResourceVersion: list.GetResourceVersion()}
	for i := range list.Items {
		o, err := encode(&list.Items[i])
		if err != nil {
			return nil, ToConnect(err)
		}
		resp.Items = append(resp.Items, o)
	}
	return connect.NewResponse(resp), nil
}

// CheckAccess implements ResourceService.
func (s *Service) CheckAccess(ctx context.Context, req *connect.Request[forgev1.CheckAccessRequest]) (*connect.Response[forgev1.CheckAccessResponse], error) {
	if len(req.Msg.Checks) > maxAccessChecks {
		return nil, invalid("at most %d checks per request", maxAccessChecks)
	}
	c, err := s.clusters.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, ToConnect(err)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	resp := &forgev1.CheckAccessResponse{}
	for _, chk := range req.Msg.Checks {
		res := &forgev1.AccessResult{Check: chk}
		resp.Results = append(resp.Results, res)
		if chk.Kind == nil {
			continue
		}
		gk := schema.GroupKind{Group: chk.Kind.Group, Kind: chk.Kind.Kind}
		var gvr schema.GroupVersionResource
		if writableSecretCheck(gk, chk) {
			// The write-only credentials workflow (ADR-0012) may ask whether
			// the user can create or patch Secrets; never whether they can
			// read them.
			gvr = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
		} else {
			if _, ok := s.policies[gk]; !ok {
				continue
			}
			m, err := c.Mapping(gk, chk.Kind.Version)
			if err != nil {
				continue
			}
			gvr = m.GVR
		}
		ssar := &authorizationv1.SelfSubjectAccessReview{Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Namespace: chk.Namespace, Verb: chk.Verb, Group: gvr.Group, Version: gvr.Version,
				Resource: gvr.Resource, Subresource: chk.Subresource, Name: chk.Name,
			},
		}}
		out, err := cs.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, ssar, metav1.CreateOptions{})
		if err != nil {
			return nil, ToConnect(err)
		}
		res.Allowed = out.Status.Allowed
	}
	return connect.NewResponse(resp), nil
}

// writableSecretCheck reports an access check about writing Secrets, the
// only Secret checks answered.
func writableSecretCheck(gk schema.GroupKind, chk *forgev1.AccessCheck) bool {
	return gk == schema.GroupKind{Kind: "Secret"} && chk.Subresource == "" && (chk.Verb == "create" || chk.Verb == "patch")
}

// mappingError reports a kind the management cluster does not serve as
// Unimplemented, which clients may read as "no objects of this kind can
// exist". Any other failure to resolve it (discovery unreachable or
// partial) is Unavailable, so a client never mistakes an outage for absence.
func mappingError(gk schema.GroupKind, err error) error {
	if apimeta.IsNoMatchError(err) {
		return connect.NewError(connect.CodeUnimplemented, fmt.Errorf("the management cluster does not serve %s", gk.String()))
	}
	return connect.NewError(connect.CodeUnavailable, fmt.Errorf("could not resolve %s on the management cluster: discovery failed", gk.String()))
}
