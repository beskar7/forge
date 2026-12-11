// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"strings"
	"testing"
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
