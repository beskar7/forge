// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package credentials

import (
	"errors"
	"testing"
)

func TestValidAddress(t *testing.T) {
	for _, ok := range []string{"10.0.0.5", "fd00::1", "10.1.0.0/24", "bmc-01.lab.example", "*.bmc.lab.example", "BMC.Example"} {
		if !validAddress(ok) {
			t.Errorf("%q refused", ok)
		}
	}
	for _, bad := range []string{"", "10.0.0.1,10.0.0.2", "10.0.0.1 10.0.0.2", "*.com", "*", "-bad.example", "a..b", "https://10.0.0.1", "10.0.0.1:443"} {
		if validAddress(bad) {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestMetadataRefOnlyAcceptsMetadata(t *testing.T) {
	ok := []byte(`{"kind":"PartialObjectMetadata","apiVersion":"meta.k8s.io/v1","metadata":{"name":"s","namespace":"n","uid":"u"}}`)
	ref, err := metadataRef(ok, nil)
	if err != nil || ref.Name != "s" || ref.Namespace != "n" || ref.Uid != "u" || ref.Kind.Kind != "Secret" {
		t.Fatalf("ref %+v, err %v", ref, err)
	}
	// A full Secret (the server ignored the Accept header) is refused, and
	// the buffer is cleared.
	full := []byte(`{"kind":"Secret","apiVersion":"v1","metadata":{"name":"s"},"data":{"password":"cGFzcw=="}}`)
	if _, err := metadataRef(full, nil); err == nil {
		t.Fatal("full Secret accepted")
	}
	for _, b := range full {
		if b != 0 {
			t.Fatal("response buffer not cleared")
		}
	}
	if _, err := metadataRef(nil, errors.New("boom")); err == nil {
		t.Fatal("error swallowed")
	}
}
