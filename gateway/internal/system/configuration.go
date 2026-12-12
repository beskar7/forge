// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"errors"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	managerSelector  = "control-plane=controller-manager"
	managerContainer = "manager"
	providerLabel    = "cluster.x-k8s.io/provider"
	beskar7Provider  = "infrastructure-beskar7"
)

// GetComponentConfiguration implements SystemService. It reads the
// Deployments as the signed-in user, not with the gateway's own Role: manager
// arguments can hold credentials, so Kubernetes RBAC decides who may ask
// (ADR-0016).
func (s *Service) GetComponentConfiguration(ctx context.Context, req *connect.Request[forgev1.GetComponentConfigurationRequest]) (*connect.Response[forgev1.GetComponentConfigurationResponse], error) {
	c, err := s.registry.Resolve(req.Msg.Cluster)
	if err != nil {
		return nil, err
	}
	if s.beskar7Namespace == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the gateway has no Beskar7 namespace configured"))
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	deps, err := cs.AppsV1().Deployments(s.beskar7Namespace).List(ctx, metav1.ListOptions{LabelSelector: managerSelector})
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	resp := &forgev1.GetComponentConfigurationResponse{
		Cluster:   &forgev1.ClusterRef{Name: c.Name},
		Namespace: s.beskar7Namespace,
	}
	for i := range deps.Items {
		if m := managerConfiguration(&deps.Items[i]); m != nil {
			resp.Managers = append(resp.Managers, m)
		}
	}
	return connect.NewResponse(resp), nil
}

// managerConfiguration describes a Beskar7 manager Deployment, or returns nil
// for anything else: other Cluster API providers use the same selector label
// and container name.
func managerConfiguration(d *appsv1.Deployment) *forgev1.ManagerConfiguration {
	if p, ok := d.Labels[providerLabel]; ok && p != beskar7Provider {
		return nil
	}
	var ct *corev1.Container
	for i := range d.Spec.Template.Spec.Containers {
		if d.Spec.Template.Spec.Containers[i].Name == managerContainer {
			ct = &d.Spec.Template.Spec.Containers[i]
		}
	}
	if ct == nil {
		return nil
	}
	replicas := int32(1)
	if d.Spec.Replicas != nil {
		replicas = *d.Spec.Replicas
	}
	flags, complete := parseFlags(managerArgs(*ct))
	// A wrapper such as a shell decides itself what the manager receives.
	if len(ct.Command) > 0 && path.Base(ct.Command[0]) != "manager" {
		complete = false
	}
	m := &forgev1.ManagerConfiguration{
		Deployment: d.Name,
		Image:      ct.Image,
		Version:    imageTag(ct.Image),
		Replicas:   replicas,
		RolledOut: d.Status.ObservedGeneration >= d.Generation &&
			d.Status.UpdatedReplicas == replicas && d.Status.Replicas == replicas && d.Status.AvailableReplicas == replicas,
		HelmRelease:          d.Annotations["meta.helm.sh/release-name"],
		HelmReleaseNamespace: d.Annotations["meta.helm.sh/release-namespace"],
		HelmChart:            d.Labels["helm.sh/chart"],
		Flags:                flags,
		Incomplete:           !complete,
	}
	for _, e := range ct.Env {
		m.EnvNames = append(m.EnvNames, e.Name)
	}
	return m
}

type flagKind int

const (
	kindText flagKind = iota
	kindBool
	// kindURL values may embed credentials.
	kindURL
)

// managerFlags are the Beskar7 v0.14 manager's flags. Values of flags that
// are not listed are never returned.
var managerFlags = map[string]flagKind{
	"bmc-proxy":                   kindURL,
	"bootstrap-url-base":          kindURL,
	"cleaning-image-url":          kindURL,
	"cleaning-timeout":            kindText,
	"controllers":                 kindText,
	"deployment-timeout":          kindText,
	"enable-host-pools":           kindBool,
	"enable-node-provider-id":     kindBool,
	"enable-webhook":              kindBool,
	"health-probe-bind-address":   kindText,
	"inspection-cert-dir":         kindText,
	"inspection-port":             kindText,
	"inspection-timeout":          kindText,
	"kubeconfig":                  kindText,
	"leader-elect":                kindBool,
	"leader-elect-lease-duration": kindText,
	"leader-elect-renew-deadline": kindText,
	"leader-elect-retry-period":   kindText,
	"max-concurrent-reconciles":   kindText,
	"metrics-bind-address":        kindText,
	"namespace":                   kindText,
	"secure-metrics":              kindBool,
	"trusted-proxies":             kindText,
	"watch-namespaces":            kindText,
	"webhook-cert-dir":            kindText,
	"webhook-port":                kindText,
	"zap-devel":                   kindBool,
	"zap-encoder":                 kindText,
	"zap-log-level":               kindText,
	"zap-stacktrace-level":        kindText,
	"zap-time-encoding":           kindText,
}

// parseFlags reads args as Go's flag package does: -flag or --flag, with
// =value or, except for booleans, the next argument; the last one wins, and
// parsing stops at "--" or the first positional argument. Whether an unknown
// flag takes the next argument cannot be known, so a following non-flag is
// taken as its value and dropped. complete is false when an argument is
// itself decided at runtime by a $(VAR) reference.
func parseFlags(args []string) (flags []*forgev1.ManagerFlag, complete bool) {
	complete = true
	set := func(f *forgev1.ManagerFlag) {
		for i := range flags {
			if flags[i].Name == f.Name {
				flags[i] = f
				return
			}
		}
		flags = append(flags, f)
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		name, value, hasValue := strings.Cut(a, "=")
		if strings.Contains(name, "$(") {
			complete = false
			continue
		}
		if a == "--" || len(a) < 2 || a[0] != '-' {
			break
		}
		name = strings.TrimPrefix(name[1:], "-")
		if name == "" || name[0] == '-' {
			continue // bad syntax the manager rejects
		}
		kind, known := managerFlags[name]
		next := i+1 < len(args)
		switch {
		case !known:
			if !hasValue && next && !strings.HasPrefix(args[i+1], "-") {
				i++
			}
			set(&forgev1.ManagerFlag{Name: name, State: forgev1.ManagerFlag_STATE_UNKNOWN_FLAG})
			continue
		case hasValue:
		case kind == kindBool:
			value = "true"
		case next:
			i++
			value = args[i]
		}
		set(knownFlag(name, value, kind))
	}
	return flags, complete
}

func knownFlag(name, value string, kind flagKind) *forgev1.ManagerFlag {
	f := &forgev1.ManagerFlag{Name: name, State: forgev1.ManagerFlag_STATE_KNOWN, Value: value}
	if strings.Contains(value, "$(") {
		f.State, f.Value = forgev1.ManagerFlag_STATE_UNRESOLVED, ""
		return f
	}
	switch kind {
	case kindBool:
		if b, err := strconv.ParseBool(value); err == nil {
			f.Value = strconv.FormatBool(b)
		}
	case kindURL:
		if clean, ok := publicURL(value); !ok {
			f.State, f.Value = forgev1.ManagerFlag_STATE_REDACTED, clean
		}
	case kindText:
	}
	return f
}

// publicURL removes the parts of a URL that can hold a secret: user info,
// query and fragment. ok is true when there was nothing to remove. A value
// that is not a plain URL is withheld whole, since any part of a mistyped one
// can be a password.
func publicURL(raw string) (clean string, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", true
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", false
	}
	if u.User == nil && !strings.ContainsAny(raw, "?#") {
		return raw, true
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path, RawPath: u.RawPath}).String(), false
}
