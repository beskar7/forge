// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package provisioning runs guided provisioning flows (ADR-0013): a fixed
// set of objects built on the gateway from validated, structured input and
// written as the signed-in user.
package provisioning

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	// PinLabel pins a PhysicalHost to one provisioning request: its value is
	// the machine name plus a random suffix, and that machine's hostSelector
	// matches it, so the machine can claim that host only.
	PinLabel = "forge.beskar7.io/provision-target"

	// RunAnnotation marks each object a provisioning run creates with that
	// run's pin value, so a create whose answer was lost can be recognised.
	RunAnnotation = "forge.beskar7.io/provision-run"

	// poolLabelPrefix marks pool membership (PhysicalHostPoolLabelPrefix).
	poolLabelPrefix = "pool.beskar7.infrastructure.cluster.x-k8s.io/"

	managedBy      = "app.kubernetes.io/managed-by"
	fieldManager   = "beskar7-forge"
	clusterLabel   = "cluster.x-k8s.io/cluster-name"
	infraGroup     = "infrastructure.cluster.x-k8s.io"
	capiGroup      = "cluster.x-k8s.io"
	apiVersion     = "v1beta2"
	stateAvailable = "Available"

	// Outcomes of a step, as the browser shows them.
	outPlanned  = "planned"
	outDryRun   = "dry-run passed"
	outDone     = "done"
	outFailed   = "failed"
	outUndone   = "undone"
	outUndoFail = "undo failed"

	// dryRunOwnerUID stands in for the Beskar7Machine's UID on the bootstrap
	// Secret's owner reference during a dry run, when no Machine exists.
	dryRunOwnerUID = "00000000-0000-0000-0000-000000000000"
)

var (
	gkHost      = schema.GroupKind{Group: infraGroup, Kind: "PhysicalHost"}
	gkB7Cluster = schema.GroupKind{Group: infraGroup, Kind: "Beskar7Cluster"}
	gkCluster   = schema.GroupKind{Group: capiGroup, Kind: "Cluster"}
	gkB7Machine = schema.GroupKind{Group: infraGroup, Kind: "Beskar7Machine"}
	gkMachine   = schema.GroupKind{Group: capiGroup, Kind: "Machine"}
	gkSecret    = schema.GroupKind{Kind: "Secret"}
)

// Clusters resolves the target cluster of a request.
type Clusters interface {
	Resolve(ref *forgev1.ClusterRef) (*kube.Cluster, error)
}

// Service implements forgev1alpha1connect.ProvisioningServiceHandler.
type Service struct {
	clusters Clusters
	audit    *audit.Logger
}

// NewService returns a provisioning service.
func NewService(c Clusters, a *audit.Logger) *Service {
	return &Service{clusters: c, audit: a}
}

// step is one write of a flow, with its undo.
type step struct {
	action string
	gk     schema.GroupKind
	name   string
	// do performs the write (as a dry run when dry) and returns the UID.
	do   func(ctx context.Context, dry bool) (string, error)
	undo func(ctx context.Context, uid string) error
}

type session struct {
	ns string
	// run is this request's pin value, recorded on every object it creates.
	run    string
	dc     dynamic.Interface
	mapped func(gk schema.GroupKind) (schema.GroupVersionResource, error)
}

func (s *session) client(gk schema.GroupKind) (dynamic.ResourceInterface, error) {
	gvr, err := s.mapped(gk)
	if err != nil {
		return nil, err
	}
	return s.dc.Resource(gvr).Namespace(s.ns), nil
}

func dryRun(dry bool) []string {
	if dry {
		return []string{metav1.DryRunAll}
	}
	return nil
}

// create returns a step that creates obj and undoes by deleting it,
// pinned to the UID it was created with.
func (s *session) create(gk schema.GroupKind, obj func(dry bool) map[string]any) step {
	name := obj(true)["metadata"].(map[string]any)["name"].(string)
	return step{
		action: "create", gk: gk, name: name,
		do: func(ctx context.Context, dry bool) (string, error) {
			rc, err := s.client(gk)
			if err != nil {
				return "", err
			}
			o := &unstructured.Unstructured{Object: obj(dry)}
			if s.run != "" {
				a := o.GetAnnotations()
				if a == nil {
					a = map[string]string{}
				}
				a[RunAnnotation] = s.run
				o.SetAnnotations(a)
			}
			u, err := rc.Create(ctx, o, metav1.CreateOptions{DryRun: dryRun(dry), FieldManager: fieldManager})
			if err != nil && !dry && s.run != "" && !refusedUnstored(err) {
				// The API server may have stored the object and its answer
				// been lost. If this run's object exists, it was created, and
				// the undo must delete it.
				rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
				defer cancel()
				if live, gerr := rc.Get(rctx, name, metav1.GetOptions{}); gerr == nil &&
					live.GetAnnotations()[RunAnnotation] == s.run {
					return string(live.GetUID()), nil
				}
			}
			if err != nil {
				return "", err
			}
			return string(u.GetUID()), nil
		},
		undo: func(ctx context.Context, uid string) error {
			rc, err := s.client(gk)
			if err != nil {
				return err
			}
			bg := metav1.DeletePropagationBackground
			u := types.UID(uid)
			return rc.Delete(ctx, name, metav1.DeleteOptions{
				Preconditions:     &metav1.Preconditions{UID: &u},
				PropagationPolicy: &bg,
			})
		},
	}
}

// refusedUnstored reports an answer from the API server that means the
// object was not stored, so there is nothing to look for.
func refusedUnstored(err error) bool {
	return apierrors.IsAlreadyExists(err) || apierrors.IsForbidden(err) || apierrors.IsInvalid(err) ||
		apierrors.IsBadRequest(err) || apierrors.IsConflict(err) || apierrors.IsNotFound(err)
}

// pin returns the step that labels the host. The patch tests the
// resourceVersion read in the checks, so a host that changed since (claimed,
// relabelled) is refused rather than pinned.
func (s *session) pin(host *unstructured.Unstructured, value string) step {
	ptr := "/metadata/labels/" + strings.ReplaceAll(PinLabel, "/", "~1")
	ops := []map[string]any{{"op": "test", "path": "/metadata/resourceVersion", "value": host.GetResourceVersion()}}
	if host.GetLabels() == nil {
		ops = append(ops, map[string]any{"op": "add", "path": "/metadata/labels", "value": map[string]string{PinLabel: value}})
	} else {
		ops = append(ops, map[string]any{"op": "add", "path": ptr, "value": value})
	}
	patch, _ := json.Marshal(ops)
	unpin, _ := json.Marshal([]map[string]any{
		{"op": "test", "path": ptr, "value": value},
		{"op": "remove", "path": ptr},
	})
	return step{
		action: "label", gk: gkHost, name: host.GetName(),
		do: func(ctx context.Context, dry bool) (string, error) {
			rc, err := s.client(gkHost)
			if err != nil {
				return "", err
			}
			u, err := rc.Patch(ctx, host.GetName(), types.JSONPatchType, patch,
				metav1.PatchOptions{DryRun: dryRun(dry), FieldManager: fieldManager})
			if err != nil {
				// The resourceVersion test may have failed, or something else (an
				// admission policy) refused the patch. Only the first reads as
				// "changed": re-read to tell them apart.
				// Also when the browser went away, or the pin would stay behind.
				rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
				defer cancel()
				if live, gerr := rc.Get(rctx, host.GetName(), metav1.GetOptions{}); gerr == nil &&
					live.GetResourceVersion() != host.GetResourceVersion() {
					// Only this request knows the value, so the patch was
					// applied and its answer was lost.
					if !dry && live.GetLabels()[PinLabel] == value {
						return string(live.GetUID()), nil
					}
					return "", connect.NewError(connect.CodeAborted, fmt.Errorf(
						"host %s changed since it was checked; review again", host.GetName()))
				}
			}
			if err != nil {
				return "", err
			}
			return string(u.GetUID()), nil
		},
		undo: func(ctx context.Context, _ string) error {
			rc, err := s.client(gkHost)
			if err != nil {
				return err
			}
			_, err = rc.Patch(ctx, host.GetName(), types.JSONPatchType, unpin, metav1.PatchOptions{FieldManager: fieldManager})
			return err
		},
	}
}

// ProvisionNode implements the single-node Kairos k3s flow.
func (s *Service) ProvisionNode(ctx context.Context, req *connect.Request[forgev1.ProvisionNodeRequest]) (*connect.Response[forgev1.ProvisionNodeResponse], error) {
	m := req.Msg
	audit.Target(ctx, audit.Record{Group: gkMachine.Group, Kind: gkMachine.Kind, Namespace: audit.Name(m.Namespace),
		Name: audit.Name(m.MachineName), DryRun: m.DryRun,
		Detail: "host " + audit.Name(m.HostName) + ", cluster " + audit.Name(m.ClusterName)})
	in, err := validate(m)
	if err != nil {
		return nil, err
	}
	cloud, err := in.cloudConfig()
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	c, err := s.clusters.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	dc, err := c.Dynamic(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	pin, err := pinValue(in.machineName)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("no randomness for the pin label"))
	}
	ss := &session{ns: in.namespace, run: pin, dc: dc, mapped: func(gk schema.GroupKind) (schema.GroupVersionResource, error) {
		v := apiVersion
		if gk.Group == "" {
			v = "v1"
		}
		m, err := c.Mapping(gk, v)
		if err != nil {
			return schema.GroupVersionResource{}, connect.NewError(connect.CodeFailedPrecondition,
				fmt.Errorf("%s %s is not served by this cluster", gk.Kind, v))
		}
		return m.GVR, nil
	}}

	host, err := s.checkHost(ctx, ss, in)
	if err != nil {
		return nil, err
	}
	steps := s.plan(ss, in, host, cloud, pin)
	res := &forgev1.ProvisionNodeResponse{DryRun: req.Msg.DryRun, CloudConfig: cloud}
	for _, st := range steps {
		res.Steps = append(res.Steps, &forgev1.ProvisionStep{
			Action: st.action, Kind: &forgev1.KindRef{Group: st.gk.Group, Kind: st.gk.Kind}, Name: st.name, Outcome: outPlanned,
		})
	}

	// Every run starts with a dry run of every step, so a real run does not
	// stop half way for a reason the API server could have told up front.
	for i, st := range steps {
		_, err := st.do(ctx, true)
		s.record(ctx, "provision-node", st, in.namespace, "", true, err)
		if err != nil {
			res.Steps[i].Outcome, res.Steps[i].Message = outFailed, message(err)
			if !m.DryRun {
				s.audit.Write(ctx, audit.Record{Outcome: audit.Refused, Code: connect.CodeOf(resources.ToConnect(err)).String()})
			}
			return connect.NewResponse(res), nil
		}
		res.Steps[i].Outcome = outDryRun
	}
	if req.Msg.DryRun {
		res.Ok = true
		return connect.NewResponse(res), nil
	}

	uids := make([]string, len(steps))
	for i, st := range steps {
		uid, err := st.do(ctx, false)
		s.record(ctx, "provision-node", st, in.namespace, uid, false, err)
		if err != nil {
			res.Steps[i].Outcome, res.Steps[i].Message = outFailed, message(err)
			for j := range steps[i+1:] {
				res.Steps[i+1+j].Outcome = outPlanned
			}
			// Undo what was done, newest first. The undo must not be cut short
			// by the browser going away.
			uctx := context.WithoutCancel(ctx)
			for j := i - 1; j >= 0; j-- {
				err := steps[j].undo(uctx, uids[j])
				s.record(uctx, "provision-node-undo", steps[j], in.namespace, uids[j], false, err)
				if err != nil {
					res.Steps[j].Outcome, res.Steps[j].Message = outUndoFail, message(err)
				} else {
					res.Steps[j].Outcome = outUndone
				}
			}
			return connect.NewResponse(res), nil
		}
		uids[i] = uid
		res.Steps[i].Outcome = outDone
	}
	res.Ok = true
	return connect.NewResponse(res), nil
}

// checkHost reads the host as the user and refuses one that cannot be
// pinned: being deleted, claimed, not Available, waiting for the inspection its
// policy asks for, in a host pool, or pinned for a Beskar7Machine that could still select it.
func (s *Service) checkHost(ctx context.Context, ss *session, in *input) (*unstructured.Unstructured, error) {
	rc, err := ss.client(gkHost)
	if err != nil {
		return nil, err
	}
	host, err := rc.Get(ctx, in.hostName, metav1.GetOptions{})
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	state, _, _ := unstructured.NestedString(host.Object, "status", "state")
	consumer, _, _ := unstructured.NestedMap(host.Object, "spec", "consumerRef")
	pool, _, _ := unstructured.NestedString(host.Object, "spec", "consumerPool")
	switch {
	case host.GetDeletionTimestamp() != nil:
		return nil, precondition("host %s is being deleted", in.hostName)
	case len(consumer) > 0 || pool != "":
		return nil, precondition("host %s is already claimed", in.hostName)
	case state != stateAvailable:
		return nil, precondition("host %s is %s, not Available", in.hostName, orNone(state))
	case awaitsReport(host):
		return nil, precondition("host %s has the inspection policy OnRegistration and no inspection has reported yet, so no machine can claim it", in.hostName)
	}
	if v, ok := host.GetLabels()[PinLabel]; ok {
		// A pin outlives its run: after the cluster is deleted and the host
		// released, the label stays. It is stale once no Beskar7Machine in the
		// namespace selects it, and the pin step then replaces it (still under
		// the resourceVersion test).
		owner, err := pinSelectedBy(ctx, ss, v)
		if err != nil {
			return nil, err
		}
		if owner != "" {
			return nil, precondition("host %s is pinned, and Beskar7Machine %s selects the pin", in.hostName, owner)
		}
	}
	for k := range host.GetLabels() {
		// A pool may lend the host to machines of other namespaces, which
		// could claim it before this machine does.
		if strings.HasPrefix(k, poolLabelPrefix) {
			return nil, precondition("host %s is a member of host pool %s; choose a host outside pools",
				in.hostName, strings.TrimPrefix(k, poolLabelPrefix))
		}
	}
	return host, nil
}

// awaitsReport reports whether Beskar7 (v0.17 or later) keeps machines from
// claiming the host until an inspection has reported.
func awaitsReport(host *unstructured.Unstructured) bool {
	if policy, _, _ := unstructured.NestedString(host.Object, "spec", "inspection", "policy"); policy != "OnRegistration" {
		return false
	}
	conditions, _, _ := unstructured.NestedSlice(host.Object, "status", "conditions")
	for _, c := range conditions {
		if m, ok := c.(map[string]any); ok && m["type"] == "HardwareInventoried" {
			return m["status"] != "True"
		}
	}
	return true
}

// pinSelectedBy names a Beskar7Machine in the session's namespace whose
// hostSelector could select a host by its pin label value, or "" when none
// does. A machine being deleted still counts; so does any matchExpressions
// entry on the pin label, whatever its operator.
func pinSelectedBy(ctx context.Context, ss *session, value string) (string, error) {
	rc, err := ss.client(gkB7Machine)
	if err != nil {
		return "", err
	}
	list, err := rc.List(ctx, metav1.ListOptions{})
	if err != nil {
		ce := resources.ToConnect(err)
		return "", connect.NewError(connect.CodeOf(ce), fmt.Errorf(
			"the host is pinned; checking whether a Beskar7Machine still selects the pin: %s", resources.SanitizeText(connect.NewError(connect.CodeOf(ce), err).Message())))
	}
	for _, m := range list.Items {
		if selectsPin(m.Object, value) {
			return m.GetName(), nil
		}
	}
	return "", nil
}

func selectsPin(obj map[string]any, value string) bool {
	if v, ok, _ := unstructured.NestedString(obj, "spec", "hostSelector", "matchLabels", PinLabel); ok && v == value {
		return true
	}
	exprs, _, _ := unstructured.NestedSlice(obj, "spec", "hostSelector", "matchExpressions")
	for _, e := range exprs {
		if m, ok := e.(map[string]any); ok && m["key"] == PinLabel {
			return true
		}
	}
	return false
}

func orNone(s string) string {
	if s == "" {
		return "without a state"
	}
	return s
}

func precondition(format string, args ...any) error {
	return connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf(format, args...))
}

func meta(name, ns string, labels map[string]string) map[string]any {
	l := map[string]any{managedBy: fieldManager}
	for k, v := range labels {
		l[k] = v
	}
	return map[string]any{"name": name, "namespace": ns, "labels": l}
}

// pinValue is the pin label's value for one request: the machine name and
// a random suffix, so two requests for the same machine name never pin hosts
// that one machine's selector would both match.
func pinValue(machine string) (string, error) {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return fmt.Sprintf("%.50s-%s", machine, hex.EncodeToString(b)), nil
}

// plan builds the steps of examples/kairos-k3s-node.yaml in an order that
// keeps every intermediate state safe:
//   - The Beskar7Machine comes before the pin. It does nothing until its
//     owner Machine exists, and once the host carries this request's pin a
//     machine selecting it already exists, so a concurrent request's
//     checkHost sees the pin as live, never as left over.
//   - The pin comes before the Machine, so no machine can claim the host
//     before it is pinned.
//   - The bootstrap Secret exists before the Machine, because a
//     Beskar7Machine that finds it missing fails terminally. It is owned by
//     the Beskar7Machine, so it goes when Cluster API deletes that.
func (s *Service) plan(ss *session, in *input, host *unstructured.Unstructured, cloud, pin string) []step {
	ns, cl, mn := in.namespace, in.clusterName, in.machineName
	withCluster := map[string]string{clusterLabel: cl}
	secretName := mn + "-bootstrap"
	var b7mUID string

	b7m := map[string]any{
		"inspectionImageURL": in.inspectionURL,
		"targetImageURL":     in.targetURL,
		"hostSelector":       map[string]any{"matchLabels": map[string]any{PinLabel: pin}},
	}
	if in.digest != "" {
		b7m["targetImageDigest"] = in.digest
	} else {
		b7m["targetImageDigestURL"] = in.digestURL
	}
	if in.disk != "" {
		b7m["targetDisk"] = in.disk
	}
	if in.hardware != nil {
		b7m["hardwareRequirements"] = in.hardware
	}

	b7machine := ss.create(gkB7Machine, func(bool) map[string]any {
		return map[string]any{
			"apiVersion": infraGroup + "/" + apiVersion, "kind": "Beskar7Machine",
			"metadata": meta(mn, ns, withCluster),
			"spec":     b7m,
		}
	})
	do := b7machine.do
	b7machine.do = func(ctx context.Context, dry bool) (string, error) {
		uid, err := do(ctx, dry)
		if !dry {
			b7mUID = uid
		}
		return uid, err
	}

	return []step{
		ss.create(gkB7Cluster, func(bool) map[string]any {
			return map[string]any{
				"apiVersion": infraGroup + "/" + apiVersion, "kind": "Beskar7Cluster",
				"metadata": meta(cl, ns, nil),
				"spec": map[string]any{
					"controlPlaneEndpoint": map[string]any{"host": in.nodeIP.String(), "port": apiServerPort},
				},
			}
		}),
		ss.create(gkCluster, func(bool) map[string]any {
			return map[string]any{
				"apiVersion": capiGroup + "/" + apiVersion, "kind": "Cluster",
				"metadata": meta(cl, ns, nil),
				"spec": map[string]any{
					"clusterNetwork": map[string]any{
						"pods":     map[string]any{"cidrBlocks": []any{in.podCIDR}},
						"services": map[string]any{"cidrBlocks": []any{in.serviceCIDR}},
					},
					"infrastructureRef": map[string]any{
						"apiGroup": infraGroup, "kind": "Beskar7Cluster", "name": cl,
					},
				},
			}
		}),
		b7machine,
		ss.pin(host, pin),
		ss.create(gkSecret, func(dry bool) map[string]any {
			uid := b7mUID
			if dry || uid == "" {
				uid = dryRunOwnerUID
			}
			m := meta(secretName, ns, withCluster)
			m["ownerReferences"] = []any{map[string]any{
				"apiVersion": infraGroup + "/" + apiVersion, "kind": "Beskar7Machine", "name": mn, "uid": uid,
			}}
			return map[string]any{
				"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
				"metadata":   m,
				"stringData": map[string]any{"value": cloud},
			}
		}),
		ss.create(gkMachine, func(bool) map[string]any {
			return map[string]any{
				"apiVersion": capiGroup + "/" + apiVersion, "kind": "Machine",
				"metadata": meta(mn, ns, withCluster),
				"spec": map[string]any{
					"clusterName": cl,
					"version":     in.version,
					"bootstrap":   map[string]any{"dataSecretName": secretName},
					"infrastructureRef": map[string]any{
						"apiGroup": infraGroup, "kind": "Beskar7Machine", "name": mn,
					},
				},
			}
		}),
	}
}

// message is the API server's text for a failed write, as the resource
// service maps it.
func message(err error) string {
	ce := new(connect.Error)
	if errors.As(resources.ToConnect(err), &ce) {
		return ce.Message()
	}
	return "the write failed"
}

func (s *Service) record(ctx context.Context, action string, st step, ns, uid string, dry bool, err error) {
	out, code := audit.Result(err, resources.ToConnect(err), dry)
	s.audit.Write(ctx, audit.Record{
		Action: action + "-" + st.action, Group: st.gk.Group, Kind: st.gk.Kind,
		Namespace: ns, Name: st.name, UID: uid, DryRun: dry, Outcome: out, Code: code,
	})
}
