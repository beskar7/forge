// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import "testing"

func TestClaimedBy(t *testing.T) {
	for name, tc := range map[string]struct{ host, want string }{
		"free":            {`{"spec":{}}`, ""},
		"no spec":         {`{}`, ""},
		"null":            {`{"spec":{"consumerRef":null}}`, ""},
		"named":           {`{"spec":{"consumerRef":{"kind":"Beskar7Machine","namespace":"a","name":"m"}}}`, "Beskar7Machine a/m"},
		"no namespace":    {`{"spec":{"consumerRef":{"kind":"Beskar7Machine","name":"m"}}}`, "Beskar7Machine m"},
		"empty reference": {`{"spec":{"consumerRef":{}}}`, "consumer (unnamed)"},
	} {
		if got := claimedBy(obj(t, tc.host)); got != tc.want {
			t.Errorf("%s: %q, want %q", name, got, tc.want)
		}
	}
}
