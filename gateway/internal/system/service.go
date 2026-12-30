// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package system implements SystemService.
package system

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/metrics"
	"github.com/beskar7/forge/gateway/internal/version"
)

// Service implements forgev1alpha1connect.SystemServiceHandler.
type Service struct {
	registry *clusters.Registry
	authMode string
	// Beskar7Namespace is where the Beskar7 controller Deployment runs; the
	// gateway reads its image tag with its own narrowly scoped Role.
	beskar7Namespace string
	// componentNamespaces are further namespaces whose controllers
	// GetComponentHealth reports, read as the signed-in user.
	componentNamespaces []string
	metrics             *metrics.Client // nil when no Prometheus is configured
	log                 *slog.Logger
	audit               *audit.Logger
}

var _ forgev1alpha1connect.SystemServiceHandler = (*Service)(nil)

// New returns a SystemService.
func New(r *clusters.Registry, authMode, beskar7Namespace string, componentNamespaces ...string) *Service {
	return &Service{registry: r, authMode: authMode, beskar7Namespace: beskar7Namespace, componentNamespaces: componentNamespaces}
}

// WithMetrics sets the Prometheus client GetMetrics reads; nil for none.
func (s *Service) WithMetrics(c *metrics.Client, log *slog.Logger) *Service {
	s.metrics, s.log = c, log
	return s
}

// WithAudit sets where opened logs are recorded.
func (s *Service) WithAudit(a *audit.Logger) *Service {
	s.audit = a
	return s
}

// GetInfo implements SystemService.
func (s *Service) GetInfo(context.Context, *connect.Request[forgev1.GetInfoRequest]) (*connect.Response[forgev1.GetInfoResponse], error) {
	resp := &forgev1.GetInfoResponse{
		GatewayVersion: version.Version,
		GitCommit:      version.Commit,
		ApiVersion:     version.APIVersion,
	}
	for i, c := range s.registry.All() {
		resp.Clusters = append(resp.Clusters, &forgev1.ManagementCluster{Name: c.Name, DisplayName: c.DisplayName, Default: i == 0})
	}
	return connect.NewResponse(resp), nil
}

// GetSession implements SystemService.
func (s *Service) GetSession(ctx context.Context, _ *connect.Request[forgev1.GetSessionRequest]) (*connect.Response[forgev1.GetSessionResponse], error) {
	sess := auth.SessionFrom(ctx)
	if sess == nil {
		return nil, connect.NewError(connect.CodeUnauthenticated, nil)
	}
	return connect.NewResponse(&forgev1.GetSessionResponse{
		Username:    sess.Identity.Username,
		Groups:      sess.Identity.Groups,
		DisplayName: sess.Identity.DisplayName,
		Email:       sess.Identity.Email,
		ExpiresAt:   sess.ExpiresAt.Unix(),
		CsrfToken:   sess.CSRFToken,
		AuthMode:    s.authMode,
	}), nil
}

type capCheck struct {
	id string
	gk schema.GroupKind
}

var kindCapabilities = []capCheck{
	{"beskar7.physicalhosts", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "PhysicalHost"}},
	{"beskar7.machines", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "Beskar7Machine"}},
	{"beskar7.machinetemplates", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "Beskar7MachineTemplate"}},
	{"beskar7.clusters", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "Beskar7Cluster"}},
	{"beskar7.hostpools", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "PhysicalHostPool"}},
	{"beskar7.clustertemplates", schema.GroupKind{Group: "infrastructure.cluster.x-k8s.io", Kind: "Beskar7ClusterTemplate"}},
	{"capi.clusters", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "Cluster"}},
	{"capi.machines", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "Machine"}},
	{"capi.machinedeployments", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "MachineDeployment"}},
	{"capi.machinesets", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "MachineSet"}},
	{"capi.clusterclasses", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "ClusterClass"}},
	{"capi.machinehealthchecks", schema.GroupKind{Group: "cluster.x-k8s.io", Kind: "MachineHealthCheck"}},
	{"capi.kubeadmconfigs", schema.GroupKind{Group: "bootstrap.cluster.x-k8s.io", Kind: "KubeadmConfig"}},
	{"capi.kubeadmconfigtemplates", schema.GroupKind{Group: "bootstrap.cluster.x-k8s.io", Kind: "KubeadmConfigTemplate"}},
	{"capi.kubeadmcontrolplanes", schema.GroupKind{Group: "controlplane.cluster.x-k8s.io", Kind: "KubeadmControlPlane"}},
	{"kairos.controlplanes", schema.GroupKind{Group: "controlplane.cluster.x-k8s.io", Kind: "KairosControlPlane"}},
}

// GetCapabilities implements SystemService. Capabilities that Beskar7 does
// not provide are reported as unavailable with the reason, never simulated.
func (s *Service) GetCapabilities(ctx context.Context, req *connect.Request[forgev1.GetCapabilitiesRequest]) (*connect.Response[forgev1.GetCapabilitiesResponse], error) {
	c, err := s.registry.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	resp := &forgev1.GetCapabilitiesResponse{
		Cluster:           &forgev1.ClusterRef{Name: c.Name},
		KubernetesVersion: c.ServerVersion(),
	}
	// One failed discovery is enough: each further attempt would wait as long.
	failed := false
	for _, k := range kindCapabilities {
		capb := &forgev1.Capability{Id: k.id, State: forgev1.Capability_STATE_AVAILABLE}
		if failed || ctx.Err() != nil {
			capb.State = forgev1.Capability_STATE_UNSPECIFIED
			capb.Reason = "the API discovery failed"
		} else if m, err := c.Mapping(k.gk, ""); err != nil && !meta.IsNoMatchError(err) {
			// Discovery failed: that says nothing about the kind.
			failed = true
			capb.State = forgev1.Capability_STATE_UNSPECIFIED
			capb.Reason = "the API discovery failed"
		} else if err != nil {
			capb.State = forgev1.Capability_STATE_UNAVAILABLE
			capb.Reason = "the management cluster does not serve " + k.gk.String()
		} else {
			resp.Components = appendCRDVersion(resp.Components, k, m.GVK.Version)
		}
		resp.Capabilities = append(resp.Capabilities, capb)
	}
	resp.Capabilities = append(resp.Capabilities, staticUnavailable...)

	if s.beskar7Namespace == "" {
		resp.Capabilities = append(resp.Capabilities, inspectionUnknown("the gateway is not told the namespace of Beskar7")...)
	} else {
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		deps, err := c.GatewayClient().AppsV1().Deployments(s.beskar7Namespace).List(cctx, metav1.ListOptions{
			LabelSelector: managerSelector,
		})
		if err != nil {
			resp.Capabilities = append(resp.Capabilities, controllerUnknown(readError(err)))
			resp.Capabilities = append(resp.Capabilities, inspectionUnknown(readError(err))...)
		} else {
			for _, d := range deps.Items {
				for _, ct := range d.Spec.Template.Spec.Containers {
					if ct.Name == managerContainer {
						resp.Components = append(resp.Components, &forgev1.ComponentVersion{
							Name: "beskar7-controller-manager", Version: imageTag(ct.Image), Source: "Deployment " + s.beskar7Namespace + "/" + d.Name,
						})
					}
				}
			}
			resp.Capabilities = append(resp.Capabilities, controllerCapability(s.beskar7Namespace, deps.Items))
			resp.Capabilities = append(resp.Capabilities, inspectionCapabilities(deps.Items)...)
			if hostPoolsOff(deps.Items) {
				degradeHostPools(resp.Capabilities)
			}
		}
	}
	return connect.NewResponse(resp), nil
}

// An inspectionFeature is something Beskar7 does with spec.inspection of an
// unclaimed host from a minor version of v0 on. The CRD does not tell: v0.15
// serves the request and ignores it, and a CRD can be newer than the manager.
type inspectionFeature struct {
	id    string
	minor int
	what  string
}

var inspectionFeatures = []inspectionFeature{
	{id: "beskar7.reinspect", minor: 16, what: "inspects hosts before a claim"},
	{id: "beskar7.inspection-policy", minor: 17, what: "inspects hosts by itself"},
}

func (f inspectionFeature) unknown(reason string) *forgev1.Capability {
	return &forgev1.Capability{Id: f.id, State: forgev1.Capability_STATE_UNSPECIFIED, Reason: reason}
}

func inspectionUnknown(reason string) []*forgev1.Capability {
	var out []*forgev1.Capability
	for _, f := range inspectionFeatures {
		out = append(out, f.unknown(reason))
	}
	return out
}

func inspectionCapabilities(deps []appsv1.Deployment) []*forgev1.Capability {
	var out []*forgev1.Capability
	for _, f := range inspectionFeatures {
		out = append(out, f.capability(deps))
	}
	return out
}

// capability reads the versions of the Beskar7 managers. One that runs the
// controllers and is too old decides; an answer of "available" needs every
// manager to be new enough, because one that only serves callbacks
// (--controllers=none) answers the booting host.
func (f inspectionFeature) capability(deps []appsv1.Deployment) *forgev1.Capability {
	found, unnamed, old := false, false, false
	for i := range deps {
		m := managerConfiguration(&deps[i])
		if m == nil {
			continue
		}
		reconciles, known := runsControllers(m)
		image, _, _ := strings.Cut(m.Image, "@")
		major, minor, ok := release(imageTag(image))
		switch {
		case !ok:
			unnamed = true
		case major > 0 || minor >= f.minor:
			found = found || reconciles
		case reconciles && known:
			return &forgev1.Capability{Id: f.id, State: forgev1.Capability_STATE_UNAVAILABLE, Reason: fmt.Sprintf("Beskar7 %s from v0.%d", f.what, f.minor)}
		default:
			old = true
		}
	}
	switch {
	case unnamed:
		return f.unknown("the image of a Beskar7 manager does not name a release")
	case old:
		return f.unknown(fmt.Sprintf("a Beskar7 manager older than v0.%d runs beside the controllers", f.minor))
	case !found:
		return f.unknown("no Beskar7 manager that runs controllers was found")
	}
	return &forgev1.Capability{Id: f.id, State: forgev1.Capability_STATE_AVAILABLE}
}

var releaseTag = regexp.MustCompile(`^v?(\d{1,4})\.(\d{1,4})\.\d{1,4}(?:[-+][0-9A-Za-z.+-]+)?$`)

// release reads the major and minor version of an image tag.
func release(tag string) (major, minor int, ok bool) {
	m := releaseTag.FindStringSubmatch(tag)
	if m == nil {
		return 0, 0, false
	}
	major, _ = strconv.Atoi(m[1])
	minor, _ = strconv.Atoi(m[2])
	return major, minor, true
}

// hostPoolsReason explains a served PhysicalHostPool kind that no controller
// acts on.
const hostPoolsReason = "PhysicalHostPool is served, but the Beskar7 controller runs without --enable-host-pools: pools are not reconciled and machines with poolRef wait with PoolNotAvailable"

// degradeHostPools marks an available beskar7.hostpools capability degraded.
func degradeHostPools(caps []*forgev1.Capability) {
	for _, c := range caps {
		if c.Id == "beskar7.hostpools" && c.State == forgev1.Capability_STATE_AVAILABLE {
			c.State = forgev1.Capability_STATE_DEGRADED
			c.Reason = hostPoolsReason
		}
	}
}

// hostPoolsOff reports whether Beskar7 manager containers were found and
// none of them turns host pools on. It errs towards "not off": a value it
// cannot read (an unexpanded $(VAR)) counts as on, so the console never
// claims pools are disabled when they may not be.
func hostPoolsOff(deps []appsv1.Deployment) bool {
	managers := 0
	for _, d := range deps {
		for _, ct := range d.Spec.Template.Spec.Containers {
			if ct.Name != managerContainer {
				continue
			}
			managers++
			if on, known := hostPoolsFlag(managerArgs(ct)); on || !known {
				return false
			}
		}
	}
	return managers > 0
}

// managerArgs returns the flags a container passes: command after the binary,
// then args (Kubernetes accepts flags in either).
func managerArgs(ct corev1.Container) []string {
	var out []string
	if len(ct.Command) > 1 {
		out = append(out, ct.Command[1:]...)
	}
	return append(out, ct.Args...)
}

// hostPoolsFlag reads --enable-host-pools. known is false when the value is
// decided at runtime or the arguments could not be read completely.
func hostPoolsFlag(args []string) (on, known bool) {
	flags, complete := parseFlags(args)
	for _, f := range flags {
		if f.Name == "enable-host-pools" {
			return f.Value == "true", f.State == forgev1.ManagerFlag_STATE_KNOWN
		}
	}
	return false, complete
}

func appendCRDVersion(cs []*forgev1.ComponentVersion, k capCheck, v string) []*forgev1.ComponentVersion {
	return append(cs, &forgev1.ComponentVersion{Name: k.gk.String(), Version: v, Source: "API discovery"})
}

func imageTag(image string) string {
	if i := strings.Index(image, "@"); i >= 0 {
		return image[i+1:]
	}
	if i := strings.LastIndex(image, ":"); i > strings.LastIndex(image, "/") {
		return image[i+1:]
	}
	return "unknown"
}

// staticUnavailable records capabilities Beskar7 does not expose at the
// analysed revision. See docs/feature-coverage.md.
var staticUnavailable = []*forgev1.Capability{
	{Id: "console.serial", State: forgev1.Capability_STATE_UNAVAILABLE, Reason: "Beskar7 provides no serial-over-LAN or Redfish console API"},
	{Id: "console.graphical", State: forgev1.Capability_STATE_UNAVAILABLE, Reason: "Beskar7 provides no graphical console integration"},
	{Id: "beskar7.power", State: forgev1.Capability_STATE_UNAVAILABLE, Reason: "Beskar7 exposes no operator power action; power is controller-owned"},
	{Id: "beskar7.secure-erase", State: forgev1.Capability_STATE_UNAVAILABLE, Reason: "Beskar7 cleaning mode Metadata wipes disk metadata only; no secure erase"},
}
