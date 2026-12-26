// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"errors"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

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
		GitopsTool:           gitopsTool(d),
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

// managerFlags are the flags of the Beskar7 v0.14 to v0.17 managers. Values of flags that
// are not listed are never returned.
var managerFlags = map[string]flagKind{
	"bmc-proxy":                       kindURL,
	"bootstrap-url-base":              kindURL,
	"cleaning-image-url":              kindURL,
	"cleaning-timeout":                kindText,
	"controllers":                     kindText,
	"deployment-timeout":              kindText,
	"enable-host-pools":               kindBool,
	"enable-node-provider-id":         kindBool,
	"enable-webhook":                  kindBool,
	"health-probe-bind-address":       kindText,
	"inspection-cert-dir":             kindText,
	"inspection-port":                 kindText,
	"inspection-timeout":              kindText,
	"kubeconfig":                      kindText,
	"leader-elect":                    kindBool,
	"leader-elect-lease-duration":     kindText,
	"leader-elect-renew-deadline":     kindText,
	"leader-elect-retry-period":       kindText,
	"max-concurrent-host-inspections": kindText,
	"max-concurrent-reconciles":       kindText,
	"metrics-bind-address":            kindText,
	"namespace":                       kindText,
	"onboarding-timeout":              kindText,
	"secure-metrics":                  kindBool,
	"trusted-proxies":                 kindText,
	"watch-namespaces":                kindText,
	"webhook-cert-dir":                kindText,
	"webhook-port":                    kindText,
	"zap-devel":                       kindBool,
	"zap-encoder":                     kindText,
	"zap-log-level":                   kindText,
	"zap-stacktrace-level":            kindText,
	"zap-time-encoding":               kindText,
}

// flagName is what a flag name may look like. Anything else is a malformed
// argument, such as "--bmc-proxy http://user:password@host" in one string,
// and is never repeated.
var flagName = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

// parseFlags reads args as Go's flag package does: -flag or --flag, with
// =value or, except for booleans, the next argument; the last one wins, and
// parsing stops at "--" or the first positional argument. Whether an unknown
// flag takes the next argument cannot be known, so one that is not itself a
// known flag is taken as its value and dropped.
//
// complete is false when an argument is malformed or is itself decided at
// runtime by a $(VAR) reference. The Deployment of a manager that refuses its
// arguments still exists, so malformed ones do occur here; nothing of them is
// returned, as any part can be a password.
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
	// An argument decided at runtime may turn out to be any flag, and the last
	// one wins.
	runtimeArg := func() {
		complete = false
		for _, f := range flags {
			if f.State != forgev1.ManagerFlag_STATE_UNKNOWN_FLAG {
				f.State, f.Value = forgev1.ManagerFlag_STATE_UNRESOLVED, ""
			}
		}
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		name, value, hasValue := strings.Cut(a, "=")
		if strings.Contains(name, "$(") {
			runtimeArg()
			continue
		}
		if a == "--" || len(a) < 2 || a[0] != '-' {
			break
		}
		name = strings.TrimPrefix(name[1:], "-")
		if !flagName.MatchString(name) {
			complete = false
			continue
		}
		kind, known := managerFlags[name]
		next := i+1 < len(args)
		switch {
		case !known:
			if !hasValue && next && args[i+1] != "--" && !isKnownFlag(args[i+1]) {
				i++
				if strings.Contains(args[i], "$(") {
					runtimeArg()
				} else if strings.HasPrefix(args[i], "-") {
					complete = false // another flag, or a value that starts with a dash
				}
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

func isKnownFlag(arg string) bool {
	name, _, _ := strings.Cut(arg, "=")
	trimmed := strings.TrimPrefix(strings.TrimPrefix(name, "-"), "-")
	_, known := managerFlags[trimmed]
	return known && trimmed != name
}

func knownFlag(name, value string, kind flagKind) *forgev1.ManagerFlag {
	f := &forgev1.ManagerFlag{Name: name, State: forgev1.ManagerFlag_STATE_KNOWN, Value: value}
	if strings.Contains(value, "$(") {
		f.State, f.Value = forgev1.ManagerFlag_STATE_UNRESOLVED, ""
		return f
	}
	ok := true
	switch kind {
	case kindBool:
		b, err := strconv.ParseBool(value)
		f.Value, ok = strconv.FormatBool(b), err == nil
		if !ok {
			f.Value = ""
		}
	case kindURL:
		f.Value, ok = publicURL(value)
		// The manager allows no path here, so one is a sign of a password
		// with an unescaped "/".
		if u, err := url.Parse(f.Value); name == "bmc-proxy" && (err != nil || strings.Trim(u.Path, "/") != "") {
			f.Value, ok = "", false
		}
	case kindText:
		if !plainText(value) {
			f.Value, ok = "", false
		}
	}
	if !ok {
		f.State = forgev1.ManagerFlag_STATE_REDACTED
	}
	return f
}

var looksLikeFlag = regexp.MustCompile(`^--?[A-Za-z]`)

// plainText reports whether value can be a duration, number, address, path or
// comma-separated list, and not also hold another argument or a URL that was
// joined to it by mistake. Spaces are allowed only around commas.
func plainText(value string) bool {
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if strings.ContainsAny(part, "@=") || strings.Contains(part, "://") || looksLikeFlag.MatchString(part) ||
			strings.ContainsFunc(part, func(r rune) bool { return unicode.IsSpace(r) || !unicode.IsPrint(r) }) {
			return false
		}
	}
	return true
}

// publicURL removes the parts of a URL that can hold a secret: user info,
// query and fragment. ok is true when there was nothing to remove. A value
// that is not a plain URL is withheld whole, since any part of a mistyped one
// can be a password: an unescaped "/", "?" or "#" in it ends the host part
// early and leaves the "@" somewhere else.
func publicURL(raw string) (clean string, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", true
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") ||
		strings.ContainsFunc(raw, unicode.IsSpace) {
		return "", false
	}
	if n := strings.Count(raw, "@"); n > 1 || (n == 1 && u.User == nil) {
		return "", false
	}
	if u.User == nil && !strings.ContainsAny(raw, "?#") {
		return raw, true
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path, RawPath: u.RawPath}).String(), false
}

// gitopsTool names the tool whose labels or annotations d carries.
func gitopsTool(d *appsv1.Deployment) string {
	for _, l := range []string{"helm.toolkit.fluxcd.io/name", "kustomize.toolkit.fluxcd.io/name"} {
		if d.Labels[l] != "" {
			return "Flux"
		}
	}
	if d.Annotations["argocd.argoproj.io/tracking-id"] != "" || d.Labels["argocd.argoproj.io/instance"] != "" {
		return "Argo CD"
	}
	return ""
}
