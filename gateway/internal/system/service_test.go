// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package system

import (
	"testing"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

func TestHostPoolsEnabled(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want bool
	}{
		{nil, false},
		{[]string{"--leader-elect", "--enable-webhook=true"}, false},
		{[]string{"--enable-host-pools"}, true},
		{[]string{"-enable-host-pools"}, true},
		{[]string{"--enable-host-pools=true"}, true},
		{[]string{"--enable-host-pools=1"}, true},
		{[]string{"--enable-host-pools=false"}, false},
		{[]string{"--enable-host-pools=nonsense"}, false},
		{[]string{"--enable-host-pools", "--enable-host-pools=false"}, false}, // last wins
		{[]string{"--enable-host-pools=false", "--enable-host-pools"}, true},
		{[]string{"--enable-host-pools-extra=true"}, false},
		{[]string{"enable-host-pools"}, false}, // a positional argument, not a flag
	} {
		if got := hostPoolsEnabled(tc.args); got != tc.want {
			t.Errorf("hostPoolsEnabled(%q) = %v, want %v", tc.args, got, tc.want)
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
