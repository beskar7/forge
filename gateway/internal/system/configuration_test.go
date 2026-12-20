// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

func render(flags []*forgev1.ManagerFlag) string {
	var out []string
	for _, f := range flags {
		s := f.Name + "=" + f.Value
		switch f.State {
		case forgev1.ManagerFlag_STATE_KNOWN:
		case forgev1.ManagerFlag_STATE_REDACTED:
			s += " redacted"
		case forgev1.ManagerFlag_STATE_UNRESOLVED:
			s += " unresolved"
		case forgev1.ManagerFlag_STATE_UNKNOWN_FLAG:
			s += " unknown"
		default:
			s += " ?"
		}
		out = append(out, s)
	}
	return strings.Join(out, "; ")
}

func TestParseFlags(t *testing.T) {
	for name, tc := range map[string]struct {
		args     []string
		want     string
		complete bool
	}{
		"none":                           {nil, "", true},
		"bool forms":                     {[]string{"--leader-elect", "-enable-webhook=1", "--enable-host-pools=F"}, "leader-elect=true; enable-webhook=true; enable-host-pools=false", true},
		"invalid bool":                   {[]string{"--leader-elect=hunter2"}, "leader-elect= redacted", true},
		"duration":                       {[]string{"--onboarding-timeout=15m"}, "onboarding-timeout=15m", true},
		"separate value":                 {[]string{"--watch-namespaces", "a,b", "--leader-elect"}, "watch-namespaces=a,b; leader-elect=true", true},
		"separate value with dash":       {[]string{"--watch-namespaces", "--leader-elect"}, "watch-namespaces= redacted", true},
		"last wins, first position":      {[]string{"--namespace=a", "--leader-elect", "--namespace=b"}, "namespace=b; leader-elect=true", true},
		"bool does not take a value":     {[]string{"--leader-elect", "false", "--namespace=a"}, "leader-elect=true", true},
		"terminator":                     {[]string{"--leader-elect", "--", "--namespace=a"}, "leader-elect=true", true},
		"unresolved value":               {[]string{"--namespace=$(NS)", "--cleaning-timeout", "$(T)"}, "namespace= unresolved; cleaning-timeout= unresolved", true},
		"unresolved argument":            {[]string{"$(EXTRA)", "--leader-elect"}, "leader-elect=true", false},
		"unresolved name":                {[]string{"--$(FLAG)=x"}, "", false},
		"unknown flag":                   {[]string{"--api-token=hunter2", "--leader-elect"}, "api-token= unknown; leader-elect=true", true},
		"unknown flag, separate value":   {[]string{"--api-token", "hunter2", "--leader-elect"}, "api-token= unknown; leader-elect=true", true},
		"proxy without credentials":      {[]string{"--bmc-proxy=http://proxy:3128"}, "bmc-proxy=http://proxy:3128", true},
		"proxy with credentials":         {[]string{"--bmc-proxy=http://u:hunter2@proxy:3128"}, "bmc-proxy=http://proxy:3128 redacted", true},
		"proxy without a scheme":         {[]string{"--bmc-proxy=u:hunter2@proxy:3128"}, "bmc-proxy= redacted", true},
		"unparsable proxy":               {[]string{"--bmc-proxy=http://u:hunter2%zz@proxy"}, "bmc-proxy= redacted", true},
		"signed image URL":               {[]string{"--cleaning-image-url=https://s3.example.com/i?sig=hunter2#hunter2"}, "cleaning-image-url=https://s3.example.com/i redacted", true},
		"name and value in one argument": {[]string{"--bmc-proxy http://u:hunter2@proxy:3128", "--leader-elect"}, "leader-elect=true", false},
		"same, with = in the password":   {[]string{"--bmc-proxy http://u:hunter2=@proxy:3128"}, "", false},
		"newline in a name":              {[]string{"--x\nhunter2: {}"}, "", false},
		"joined to a boolean":            {[]string{"--leader-elect=true --bmc-proxy=http://u:hunter2@p"}, "leader-elect= redacted", true},
		"joined to a text":               {[]string{"--cleaning-timeout=25m --bmc-proxy=http://u:hunter2@p"}, "cleaning-timeout= redacted", true},
		"joined to a list":               {[]string{"--watch-namespaces=a, --bmc-proxy u:hunter2"}, "watch-namespaces= redacted", true},
		"joined to a URL":                {[]string{"--cleaning-image-url=http://img/x --bmc-proxy=http://u:hunter2@p"}, "cleaning-image-url= redacted", true},
		"list with spaces":               {[]string{"--watch-namespaces=a, b"}, "watch-namespaces=a, b", true},
		"slash in the password":          {[]string{"--bmc-proxy=http://u:12/hunter2@proxy:3128"}, "bmc-proxy= redacted", true},
		"slash and encoded at sign":      {[]string{"--bmc-proxy=http://u:1/hunter2%40p:3128"}, "bmc-proxy= redacted", true},
		"proxy with a trailing slash":    {[]string{"--bmc-proxy=http://proxy:3128/"}, "bmc-proxy=http://proxy:3128/", true},
		"flags joined with commas":       {[]string{"--watch-namespaces=a,--bmc-proxy,u:hunter2"}, "watch-namespaces= redacted", true},
		"negative number":                {[]string{"--max-concurrent-reconciles=-1"}, "max-concurrent-reconciles=-1", true},
		"runtime after an unknown flag":  {[]string{"--enable-host-pools=true", "--new-switch", "$(EXTRA)"}, "enable-host-pools= unresolved; new-switch= unknown", false},
		"hash in the password":           {[]string{"--bmc-proxy=http://hunter2:1#x@proxy:3128"}, "bmc-proxy= redacted", true},
		"two at signs":                   {[]string{"--bmc-proxy=http://u@hunter2:1/x@proxy:3128"}, "bmc-proxy= redacted", true},
		"unknown flag, value with dash":  {[]string{"--api-token", "-hunter2", "--leader-elect"}, "api-token= unknown; leader-elect=true", false},
		"unknown flag, terminator":       {[]string{"--new-switch", "--", "--leader-elect"}, "new-switch= unknown", true},
		"overridable at runtime":         {[]string{"--enable-host-pools=true", "$(EXTRA)", "--leader-elect"}, "enable-host-pools= unresolved; leader-elect=true", false},
		"empty URL":                      {[]string{"--bmc-proxy="}, "bmc-proxy=", true},
	} {
		flags, complete := parseFlags(tc.args)
		got := render(flags)
		if got != tc.want || complete != tc.complete {
			t.Errorf("%s: parseFlags(%q) = %q, %v; want %q, %v", name, tc.args, got, complete, tc.want, tc.complete)
		}
		if strings.Contains(got, "hunter2") {
			t.Errorf("%s: secret returned", name)
		}
	}
}

func TestManagerConfiguration(t *testing.T) {
	d := deployment(
		corev1.Container{Name: "sidecar", Image: "x:1"},
		corev1.Container{
			Name: "manager", Image: "ghcr.io/beskar7/manager:v0.14.0",
			Command: []string{"/manager"},
			Args:    []string{"--bmc-proxy=http://u:hunter2@proxy:3128"},
			Env:     []corev1.EnvVar{{Name: "HTTPS_PROXY", Value: "http://u:hunter2@other"}},
		})
	d.Name = "capb7-controller-manager"
	d.Generation = 3
	d.Labels = map[string]string{"helm.sh/chart": "beskar7-0.14.0", providerLabel: beskar7Provider}
	d.Annotations = map[string]string{"meta.helm.sh/release-name": "beskar7", "meta.helm.sh/release-namespace": "capb7-system"}
	d.Status = appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 1, UpdatedReplicas: 1, AvailableReplicas: 1}

	m := managerConfiguration(&d)
	if m == nil {
		t.Fatal("no configuration")
	}
	if m.Version != "v0.14.0" || m.Replicas != 1 || !m.RolledOut || m.Incomplete ||
		m.HelmRelease != "beskar7" || m.HelmReleaseNamespace != "capb7-system" || m.HelmChart != "beskar7-0.14.0" ||
		len(m.EnvNames) != 1 || m.EnvNames[0] != "HTTPS_PROXY" {
		t.Errorf("unexpected configuration: %v", m)
	}
	if b, err := protojson.Marshal(m); err != nil || strings.Contains(string(b), "hunter2") {
		t.Errorf("secret returned or marshal failed (%v): %s", err, b)
	}

	if m.GitopsTool != "" {
		t.Errorf("GitopsTool = %q for a plain Helm release", m.GitopsTool)
	}
	d.Labels["helm.toolkit.fluxcd.io/name"] = "beskar7"
	if got := managerConfiguration(&d).GitopsTool; got != "Flux" {
		t.Errorf("GitopsTool = %q, want Flux", got)
	}

	d.Generation = 4
	if managerConfiguration(&d).RolledOut {
		t.Error("an unobserved generation is reported as rolled out")
	}
	d.Spec.Template.Spec.Containers[1].Command = []string{"/bin/sh", "-c", "exec /manager"}
	if !managerConfiguration(&d).Incomplete {
		t.Error("a shell wrapper is reported as completely read")
	}
	d.Labels[providerLabel] = "control-plane-kubeadm"
	if managerConfiguration(&d) != nil {
		t.Error("another provider's manager is reported")
	}
	other := deployment(corev1.Container{Name: "web"})
	if managerConfiguration(&other) != nil {
		t.Error("a Deployment without a manager container is reported")
	}
}
