// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"strings"
	"testing"

	"github.com/beskar7/forge/gateway/internal/audit"
)

// Long keys must not push what else changed out of the audit record.
func TestPathsNameEveryPart(t *testing.T) {
	ops := []Op{{Op: "replace", Path: "/spec/redfishConnection/address", Value: "v"}}
	if got := paths(ops); got != "replace /spec/redfishConnection/address" {
		t.Errorf("%q", got)
	}
	for range 5 {
		ops = append([]Op{{Op: "add", Path: "/metadata/annotations/" + strings.Repeat("x", 300)}}, ops...)
	}
	if got := paths(ops); got != "6 changes: /metadata/annotations (5), /spec/redfishConnection (1)" || len(got) > audit.MaxDetail {
		t.Errorf("%q", got)
	}
}
