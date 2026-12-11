// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package credentials

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

func TestValidAddress(t *testing.T) {
	for _, ok := range []string{"10.0.0.5", "fd00::1", "10.1.0.0/24", "10.0.0.0/8", "fd00::/32", "bmc-01.lab.example", "*.bmc.lab.example", "*.example.com", "BMC.Example"} {
		if err := validAddress(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "10.0.0.1,10.0.0.2", "10.0.0.1 10.0.0.2", "*.com", "*.co.uk", "*.github.io", "*.lab", "*", "-bad.example", "a..b",
		"https://10.0.0.1", "10.0.0.1:443", "10.0.0.0/4", "fd00::/16", "::ffff:10.0.0.0/104", "fe80::1%eth0", "10.0.0.1/33"} {
		if err := validAddress(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestErrorsNeverCarryCredentials(t *testing.T) {
	c := &forgev1.BMCCredentials{Username: "admin-user", Password: `p@ss"word\x`}
	b64 := base64.StdEncoding.EncodeToString([]byte(c.Password))
	j, _ := json.Marshal(c.Password)
	msg := fmt.Sprintf("admission webhook denied: data.password=%s raw=%s json=%s user=admin-user", b64, c.Password, j)
	err := toConnect(apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "s", errors.New(msg)), c)
	text := err.Error()
	for _, leak := range []string{c.Password, b64, strings.Trim(string(j), `"`), "admin-user"} {
		if strings.Contains(text, leak) {
			t.Fatalf("error %q contains %q", text, leak)
		}
	}
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("code %v", connect.CodeOf(err))
	}
	if connect.CodeOf(toConnect(errNotMetadata, c)) != connect.CodeInternal {
		t.Fatal("not-metadata should be Internal")
	}
}

func TestIsTestFailedOnlyForTheLabelTest(t *testing.T) {
	gr := schema.GroupResource{Resource: "secrets"}
	label := apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, "s", nil)
	label.ErrStatus.Message = "the server rejected our request due to an error in our request: testing value " + labelTestPath + " failed: test failed"
	if !isTestFailed(label) {
		t.Fatal("label test failure not recognised")
	}
	generic := apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, "s", nil)
	generic.ErrStatus.Message = genericPatchRejection
	generic.ErrStatus.Details = &metav1.StatusDetails{}
	if !isTestFailed(generic) {
		t.Fatal("generic patch rejection not recognised")
	}
	frozen := apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, "s", field.ErrorList{field.Forbidden(field.NewPath("data"), "field is immutable when `immutable` is set")})
	if isTestFailed(frozen) {
		t.Fatal("immutable Secret taken for a label test failure")
	}
	if isTestFailed(apierrors.NewBadRequest("field is immutable when `immutable` is set")) {
		t.Fatal("immutable Secret taken for a label test failure")
	}
	if isTestFailed(apierrors.NewNotFound(gr, "s")) {
		t.Fatal("not found taken for a label test failure")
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
	status := []byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","message":"Secret \"s\" is invalid","reason":"Invalid","code":422}`)
	_, err = metadataRef(status, errors.New("generic"))
	if !apierrors.IsInvalid(err) || err.Error() != `Secret "s" is invalid` {
		t.Fatalf("status body not used: %v", err)
	}
}
