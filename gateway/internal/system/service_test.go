// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"connectrpc.com/connect"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/rest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/clusters"
	"github.com/beskar7/forge/gateway/internal/kube"
)

// An API server that fails says nothing about what it serves or runs.
func TestCapabilitiesAreUnknownWhenTheClusterFails(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		http.Error(w, "broken", http.StatusInternalServerError)
	}))
	defer srv.Close()
	cluster, err := kube.New("test", "Test", &rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	res, err := New(clusters.NewRegistry(cluster), "oidc", "b7").GetCapabilities(context.Background(), connect.NewRequest(&forgev1.GetCapabilitiesRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	// Not one attempt for each kind.
	if n := requests.Load(); n > 10 {
		t.Errorf("%d requests to a failing API server", n)
	}
	seen := 0
	for _, c := range res.Msg.Capabilities {
		if c.Id != controllerCapabilityID && c.Id != "beskar7.hostpools" && !strings.Contains(c.Id, "inspect") {
			continue
		}
		seen++
		if c.State != forgev1.Capability_STATE_UNSPECIFIED || c.Reason == "" {
			t.Errorf("%s is %v (%q), want unknown with a reason", c.Id, c.State, c.Reason)
		}
	}
	if seen != 4 {
		t.Errorf("got %d of the 4 capabilities", seen)
	}
}

func TestInspectionCapability(t *testing.T) {
	managers := func(images ...string) (out []appsv1.Deployment) {
		for _, image := range images {
			var d appsv1.Deployment
			d.Spec.Template.Spec.Containers = []corev1.Container{
				{Name: "proxy", Image: "proxy:v0.1.0"},
				{Name: managerContainer, Image: image},
			}
			out = append(out, d)
		}
		return out
	}
	const (
		yes     = forgev1.Capability_STATE_AVAILABLE
		no      = forgev1.Capability_STATE_UNAVAILABLE
		unknown = forgev1.Capability_STATE_UNSPECIFIED
	)
	for _, tc := range []struct {
		images []string
		want   forgev1.Capability_State
	}{
		{[]string{"ghcr.io/x/manager:v0.16.0"}, yes},
		{[]string{"ghcr.io/x/manager:0.17.1-rc.1"}, yes},
		{[]string{"ghcr.io/x/manager:v1.0.0"}, yes},
		{[]string{"ghcr.io/x/manager:v0.15.1"}, no},
		{[]string{"ghcr.io/x/manager:v0.16.0", "ghcr.io/x/manager:v0.15.1"}, no},
		{[]string{"ghcr.io/x/manager:v0.16.0", "ghcr.io/x/manager:main"}, unknown},
		{[]string{"ghcr.io/x/manager:main"}, unknown},
		{[]string{"ghcr.io/x/manager:v0.16.0@sha256:abc"}, yes},
		{[]string{"ghcr.io/x/manager:v0.15.1@sha256:abc"}, no},
		{[]string{"ghcr.io/x/manager@sha256:abc"}, unknown},
		{[]string{"registry:5000/manager"}, unknown},
		{nil, unknown},
	} {
		got := inspectionFeatures[0].capability(managers(tc.images...))
		if got.State != tc.want || (got.Reason == "") != (tc.want == yes) {
			t.Errorf("%v: %v (%q), want %v", tc.images, got.State, got.Reason, tc.want)
		}
	}
}

func TestInspectionCapabilityOfSeveralManagers(t *testing.T) {
	manager := func(tag string, args ...string) appsv1.Deployment {
		var d appsv1.Deployment
		d.Spec.Template.Spec.Containers = []corev1.Container{{Name: managerContainer, Image: "x:" + tag, Args: args}}
		return d
	}
	other := manager("v1.9.0")
	other.Labels = map[string]string{providerLabel: "control-plane-kubeadm"}
	for name, tc := range map[string]struct {
		deps []appsv1.Deployment
		want forgev1.Capability_State
	}{
		"another provider":  {[]appsv1.Deployment{other, manager("v0.15.1")}, forgev1.Capability_STATE_UNAVAILABLE},
		"only another":      {[]appsv1.Deployment{other}, forgev1.Capability_STATE_UNSPECIFIED},
		"new callback only": {[]appsv1.Deployment{manager("v0.16.0", "--controllers=none"), manager("v0.15.1")}, forgev1.Capability_STATE_UNAVAILABLE},
		"old callback only": {[]appsv1.Deployment{manager("v0.15.1", "--controllers=none"), manager("v0.16.0")}, forgev1.Capability_STATE_UNSPECIFIED},
		"both new":          {[]appsv1.Deployment{manager("v0.16.0", "--controllers=none"), manager("v0.16.0")}, forgev1.Capability_STATE_AVAILABLE},
	} {
		if got := inspectionFeatures[0].capability(tc.deps); got.State != tc.want {
			t.Errorf("%s: %v (%q), want %v", name, got.State, got.Reason, tc.want)
		}
	}
}

func TestInspectionPolicyCapability(t *testing.T) {
	for tag, want := range map[string]forgev1.Capability_State{
		"v0.17.0-rc.1": forgev1.Capability_STATE_AVAILABLE,
		"v1.0.0":       forgev1.Capability_STATE_AVAILABLE,
		"v0.16.1":      forgev1.Capability_STATE_UNAVAILABLE,
		"main":         forgev1.Capability_STATE_UNSPECIFIED,
	} {
		var d appsv1.Deployment
		d.Spec.Template.Spec.Containers = []corev1.Container{{Name: managerContainer, Image: "x:" + tag}}
		caps := inspectionCapabilities([]appsv1.Deployment{d})
		if len(caps) != 2 || caps[0].Id != "beskar7.reinspect" || caps[1].Id != "beskar7.inspection-policy" {
			t.Fatalf("%s: %v", tag, caps)
		}
		if caps[1].State != want {
			t.Errorf("%s: %v (%q), want %v", tag, caps[1].State, caps[1].Reason, want)
		}
	}
}

func TestHostPoolsFlag(t *testing.T) {
	for _, tc := range []struct {
		args      []string
		on, known bool
	}{
		{nil, false, true},
		{[]string{"--leader-elect", "--enable-webhook=true"}, false, true},
		{[]string{"--enable-host-pools"}, true, true},
		{[]string{"-enable-host-pools"}, true, true},
		{[]string{"--enable-host-pools=true"}, true, true},
		{[]string{"--enable-host-pools=1"}, true, true},
		{[]string{"--enable-host-pools=false"}, false, true},
		{[]string{"--enable-host-pools=nonsense"}, false, false},
		{[]string{"--enable-host-pools", "--enable-host-pools=false"}, false, true}, // last wins
		{[]string{"--enable-host-pools=false", "--enable-host-pools"}, true, true},
		{[]string{"--enable-host-pools-extra=true"}, false, true},
		{[]string{"enable-host-pools"}, false, true},                                     // positional
		{[]string{"---enable-host-pools"}, false, false},                                 // bad syntax
		{[]string{"--", "--enable-host-pools"}, false, true},                             // after the terminator
		{[]string{"--metrics-bind-address", ":8080", "--enable-host-pools"}, true, true}, // flag value is not a terminator
		{[]string{"--enable-host-pools=$(HOST_POOLS)"}, false, false},
		{[]string{"--enable-host-pools=$(HOST_POOLS)", "--enable-host-pools=false"}, false, true},
	} {
		on, known := hostPoolsFlag(tc.args)
		if on != tc.on || known != tc.known {
			t.Errorf("hostPoolsFlag(%q) = %v, %v; want %v, %v", tc.args, on, known, tc.on, tc.known)
		}
	}
}

func deployment(containers ...corev1.Container) appsv1.Deployment {
	var d appsv1.Deployment
	d.Spec.Template.Spec.Containers = containers
	return d
}

func TestHostPoolsOff(t *testing.T) {
	without := corev1.Container{Name: "manager", Args: []string{"--leader-elect"}}
	with := corev1.Container{Name: "manager", Args: []string{"--enable-host-pools"}}
	viaCommand := corev1.Container{Name: "manager", Command: []string{"/manager", "--enable-host-pools"}}
	binaryOnly := corev1.Container{Name: "manager", Command: []string{"--enable-host-pools"}}
	unknown := corev1.Container{Name: "manager", Args: []string{"--enable-host-pools=$(POOLS)"}}
	sidecar := corev1.Container{Name: "kube-rbac-proxy", Args: []string{"--enable-host-pools"}}
	for name, tc := range map[string]struct {
		deps []appsv1.Deployment
		want bool
	}{
		"no deployments":            {nil, false},
		"no manager container":      {[]appsv1.Deployment{deployment(sidecar)}, false},
		"manager without the flag":  {[]appsv1.Deployment{deployment(without, sidecar)}, true},
		"manager with the flag":     {[]appsv1.Deployment{deployment(with)}, false},
		"flag in command":           {[]appsv1.Deployment{deployment(viaCommand)}, false},
		"command[0] is the binary":  {[]appsv1.Deployment{deployment(binaryOnly)}, true},
		"one of two managers":       {[]appsv1.Deployment{deployment(without), deployment(with)}, false},
		"value expanded at runtime": {[]appsv1.Deployment{deployment(unknown)}, false},
	} {
		if got := hostPoolsOff(tc.deps); got != tc.want {
			t.Errorf("%s: hostPoolsOff = %v, want %v", name, got, tc.want)
		}
	}
}

func TestDegradeHostPools(t *testing.T) {
	caps := []*forgev1.Capability{
		{Id: "beskar7.physicalhosts", State: forgev1.Capability_STATE_AVAILABLE},
		{Id: "beskar7.hostpools", State: forgev1.Capability_STATE_AVAILABLE},
	}
	degradeHostPools(caps)
	if caps[0].State != forgev1.Capability_STATE_AVAILABLE {
		t.Error("other capabilities must not change")
	}
	if caps[1].State != forgev1.Capability_STATE_DEGRADED || caps[1].Reason == "" {
		t.Errorf("hostpools = %v %q", caps[1].State, caps[1].Reason)
	}
	// A kind that is not served stays unavailable.
	unserved := []*forgev1.Capability{{Id: "beskar7.hostpools", State: forgev1.Capability_STATE_UNAVAILABLE, Reason: "not served"}}
	degradeHostPools(unserved)
	if unserved[0].State != forgev1.Capability_STATE_UNAVAILABLE || unserved[0].Reason != "not served" {
		t.Errorf("unserved changed: %v %q", unserved[0].State, unserved[0].Reason)
	}
}
