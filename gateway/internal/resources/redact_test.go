// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"strings"
	"testing"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

func TestSanitizeText(t *testing.T) {
	in := "dial https://admin:hunter2@10.0.0.1/redfish failed; Authorization: Bearer abc.def-ghi"
	out := SanitizeText(in)
	if strings.Contains(out, "hunter2") || strings.Contains(out, "admin:") || strings.Contains(out, "abc.def") {
		t.Fatalf("not sanitized: %s", out)
	}
	if !strings.Contains(out, "https://[redacted]@10.0.0.1") {
		t.Fatalf("unexpected: %s", out)
	}
}

func TestSanitizeTextUnescapedPasswords(t *testing.T) {
	for in, want := range map[string]string{
		`parse "https://admin:pa/ss@10.0.0.1/redfish": invalid port ":pa" after host`: `parse "https://[redacted]@10.0.0.1/redfish": invalid port ":pa" after host`,
		"https://admin:p@ss@bmc/redfish":                                              "https://[redacted]@bmc/redfish",
		"https://admin:a:b@bmc":                                                       "https://[redacted]@bmc",
		"https://token@bmc":                                                           "https://[redacted]@bmc",
		"GET: Authorization: Basic YWRtaW46aHVudGVyMg== refused":                      "GET: Authorization: Basic [redacted] refused",
		`header map[Authorization:[Basic YWRtaW46aHVudGVyMg==]]`:                      `header map[Authorization:[Basic [redacted]]]`,
		"pull https://registry:5000/node@sha256:abc failed":                           "pull https://registry:5000/node@sha256:abc failed",
		"see https://example.test/a and mail ops@example.test":                        "see https://example.test/a and mail ops@example.test",
		"basic authentication failed for https://bmc.example.test:8443":               "basic authentication failed for https://bmc.example.test:8443",
	} {
		if got := SanitizeText(in); got != want {
			t.Errorf("%s\n got %s\nwant %s", in, got, want)
		}
	}
}

func TestRedact(t *testing.T) {
	o := map[string]any{
		"kind": "Secret",
		"data": map[string]any{"password": "eA=="},
		"metadata": map[string]any{
			"managedFields": []any{1},
			"annotations": map[string]any{
				"infrastructure.cluster.x-k8s.io/inspection-request-binding": "hmac",
				"note": "keep",
			},
		},
		"status": map[string]any{"conditions": []any{map[string]any{"message": "user:pw@ https://u:p@h"}}},
	}
	Redact(o)
	if _, ok := o["data"]; ok {
		t.Fatal("secret data leaked")
	}
	md := o["metadata"].(map[string]any)
	if _, ok := md["managedFields"]; ok {
		t.Fatal("managedFields kept")
	}
	ann := md["annotations"].(map[string]any)
	if ann["infrastructure.cluster.x-k8s.io/inspection-request-binding"] != RedactedValue || ann["note"] != "keep" {
		t.Fatalf("annotations %v", ann)
	}
	msg := o["status"].(map[string]any)["conditions"].([]any)[0].(map[string]any)["message"].(string)
	if strings.Contains(msg, "u:p@") {
		t.Fatalf("condition not sanitized: %s", msg)
	}
}

func TestRedactInlineBootstrapSecrets(t *testing.T) {
	o := map[string]any{
		"kind": "KubeadmControlPlane",
		"spec": map[string]any{"kubeadmConfigSpec": map[string]any{
			"files": []any{
				map[string]any{"path": "/etc/x", "content": "secret-key"},
				map[string]any{"path": "/etc/y", "contentFrom": map[string]any{"secret": map[string]any{"name": "s"}}},
			},
			"users": []any{map[string]any{"name": "ops", "passwd": "$6$hash"}},
		}},
	}
	Redact(o)
	spec := o["spec"].(map[string]any)["kubeadmConfigSpec"].(map[string]any)
	f := spec["files"].([]any)
	if f[0].(map[string]any)["content"] != RedactedValue {
		t.Fatal("inline file content kept")
	}
	if _, ok := f[1].(map[string]any)["content"]; ok {
		t.Fatal("contentFrom entry modified")
	}
	if spec["users"].([]any)[0].(map[string]any)["passwd"] != RedactedValue {
		t.Fatal("passwd kept")
	}
}

func TestDecodeKeepsIntegerPrecision(t *testing.T) {
	u, err := decode(&forgev1.Object{Json: []byte(`{"apiVersion":"v1","kind":"X","spec":{"n":9007199254740995}}`)})
	if err != nil {
		t.Fatal(err)
	}
	if v := u.Object["spec"].(map[string]any)["n"]; v != int64(9007199254740995) {
		t.Fatalf("decoded %v (%T)", v, v)
	}
}
