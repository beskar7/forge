// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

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
	// Passwords as people write them, in the errors they cause.
	for _, password := range []string{"hunter2", "hunter2/x", "hunter2#x", "hunter2?x", "hunter2@x", "hunter2:x", "hunter2 x",
		"12/34hunter2", "hunter2\"x", "hunter2%zz", "@hunter2", "/hunter2", "hunter2@", "#hunter2", "12 34hunter2", "12\"hunter2", "12\thunter2"} {
		u := "https://admin:" + password + "@bmc.example.test/redfish"
		_, err := url.Parse(u)
		texts := map[string]string{"plain": u, "in a list": "https://registry:5000/a," + u, "after an address": "ops@example.test " + u}
		if err != nil {
			texts["Go's error"] = err.Error()
		}
		texts["quoted"] = fmt.Sprintf("Get %q: timed out", u)
		for name, in := range texts {
			got := SanitizeText(in)
			if strings.Contains(got, "hunter2") {
				t.Errorf("%q, %s: %s", password, name, got)
			}
			if name == "plain" && !strings.HasSuffix(got, "bmc.example.test/redfish") {
				t.Errorf("%q: the host is gone too: %s", password, got)
			}
		}
	}
	for in, want := range map[string]string{
		"https://ad min:hunter2@bmc":                                 "https://[redacted]@bmc",
		"https://token@bmc":                                          "https://[redacted]@bmc",
		"https://user@corp:hunter2@bmc":                              "https://[redacted]@bmc",
		"GET: Authorization: Basic YWRtaW46aHVudGVyMg== refused":     "GET: Authorization: Basic [redacted] refused",
		`header map[Authorization:[Basic YWRtaW46aHVudGVyMg==]]`:     `header map[Authorization:[Basic [redacted]]]`,
		`{\"Authorization\":\"Basic YWRtaW46aHVudGVyMg==\"}`:         `{\"Authorization\":\"Basic [redacted]\"}`,
		`"headers":{"Authorization":["Basic YWRtaW46aHVudGVyMg=="]}`: `"headers":{"Authorization":["Basic [redacted]"]}`,
	} {
		if got := SanitizeText(in); got != want {
			t.Errorf("%s\n got %s\nwant %s", in, got, want)
		}
	}
	for _, harmless := range []string{
		"pull https://registry:5000/node@sha256:abc failed",
		"pull https://[fd00::1]:5000/node:v1@sha256:abc failed",
		"see https://example.test/a and mail ops@example.test",
		"https://bmc.example.test:8443: basic authentication failed",
		`Get "https://[fd00::1]/redfish/v1": dial tcp [fd00::1]:443: connect: connection refused`,
		"https://bmc.example.test: no route to host",
		"https://bmc.example.test:8443: refused; ask ops@example.test",
		"https://bmc.example.test is down, ask ops@example.test",
		"oci://registry.example.test/a:v1, https://b.example.test/c?d=e:f#g",
	} {
		if got := SanitizeText(harmless); got != harmless {
			t.Errorf("changed harmless text\nfrom %s\nto   %s", harmless, got)
		}
	}
}

// TestRedactReachesEveryPlace puts a credential wherever Redact promises to
// look for one.
func TestRedactReachesEveryPlace(t *testing.T) {
	const leak = "hunter2"
	const message = "dial https://admin:" + leak + "@bmc failed"
	conditions := []any{map[string]any{"type": "Ready", "message": message}}
	for name, o := range map[string]map[string]any{
		"data":                {"kind": "Secret", "data": map[string]any{"a": leak}},
		"stringData":          {"kind": "Secret", "stringData": map[string]any{"a": leak}},
		"event message":       {"message": message},
		"event note":          {"note": message},
		"conditions":          {"status": map[string]any{"conditions": conditions}},
		"v1beta1 conditions":  {"status": map[string]any{"v1beta1": map[string]any{"conditions": conditions}}},
		"v1beta2 conditions":  {"status": map[string]any{"v1beta2": map[string]any{"conditions": conditions}}},
		"install failure":     {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/provision-failed-request": message}}},
		"cleaning failure":    {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/clean-failed-request": message}}},
		"old conditions":      {"status": map[string]any{"deprecated": map[string]any{"v1beta1": map[string]any{"conditions": conditions}}}},
		"failureMessage":      {"status": map[string]any{"failureMessage": message}},
		"old failureMessage":  {"status": map[string]any{"deprecated": map[string]any{"v1beta1": map[string]any{"failureMessage": message}}}},
		"inspection message":  {"status": map[string]any{"inspection": map[string]any{"message": message}}},
		"cleaning message":    {"status": map[string]any{"cleaning": map[string]any{"message": message}}},
		"PCI devices error":   {"status": map[string]any{"inspectionReport": map[string]any{"pciDevicesError": message}}},
		"errorMessage":        {"status": map[string]any{"errorMessage": message}},
		"last applied":        {"metadata": map[string]any{"annotations": map[string]any{"kubectl.kubernetes.io/last-applied-configuration": leak}}},
		"bootstrap token":     {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/bootstrap-token": leak}}},
		"boot nonce":          {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/boot-nonce": leak}}},
		"bootstrap URL":       {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/bootstrap-url": leak}}},
		"binding":             {"metadata": map[string]any{"annotations": map[string]any{"infrastructure.cluster.x-k8s.io/x-binding": leak}}},
		"file content":        {"spec": map[string]any{"files": []any{map[string]any{"content": leak}}}},
		"user password":       {"spec": map[string]any{"template": map[string]any{"spec": map[string]any{"users": []any{map[string]any{"passwd": leak}}}}}},
		"join token":          {"spec": map[string]any{"joinConfiguration": map[string]any{"discovery": map[string]any{"bootstrapToken": map[string]any{"token": leak}}}}},
		"TLS bootstrap token": {"spec": map[string]any{"joinConfiguration": map[string]any{"discovery": map[string]any{"tlsBootstrapToken": leak}}}},
		"init tokens": {"spec": map[string]any{"kubeadmConfigSpec": map[string]any{"initConfiguration": map[string]any{
			"bootstrapTokens": []any{map[string]any{"token": leak}}}}}},
		"certificate key": {"spec": map[string]any{"joinConfiguration": map[string]any{"controlPlane": map[string]any{"certificateKey": leak}}}},
		"discovery kubeconfig": {"spec": map[string]any{"joinConfiguration": map[string]any{"discovery": map[string]any{"file": map[string]any{
			"kubeConfig": map[string]any{"user": map[string]any{"exec": map[string]any{"env": []any{map[string]any{"value": leak}}}}}}}}}},
	} {
		Redact(o)
		if b, _ := json.Marshal(o); strings.Contains(string(b), leak) {
			t.Errorf("%s: %s", name, b)
		}
	}
}

func TestLongErrorsAreCut(t *testing.T) {
	for _, at := range []int{0, maxErrorText - 30, maxErrorText - 5, maxErrorText, maxErrorText + 1000} {
		s := strings.Repeat("é", at/2) + " https://admin:hunter2@bmc " + strings.Repeat("x", 1<<20)
		got := ToConnect(apierrors.NewBadRequest(s)).Error()
		if strings.Contains(got, "hunter2") || len(got) > maxErrorText+100 || !utf8.ValidString(got) || !strings.HasSuffix(got, "(shortened)") {
			t.Errorf("at %d: %d bytes, ending %q", at, len(got), got[len(got)-60:])
		}
	}
	// Redactions before the cut must not bring a half password back into view.
	many := strings.Repeat("https://user:"+strings.Repeat("p", 100)+"@bmc ", 60)
	for pad := range 400 {
		s := many + strings.Repeat("x", maxErrorText-len(many)-200+pad) + " https://admin:83726152@bmc " + strings.Repeat("y ", 5000)
		if got := errorText(s); strings.Contains(got, "8372") || strings.Contains(got, "pp") {
			t.Fatalf("pad %d: %q", pad, got[len(got)-80:])
		}
	}
	for pad := range 40 {
		s := strings.Repeat("x ", 4000) + strings.Repeat("z", 170+pad) + " https://admin:12 34hunter2@bmc " + strings.Repeat("y ", 500)
		got := errorText(s)
		if strings.Contains(got, "admin") || strings.HasSuffix(got, "https… (shortened)") {
			t.Fatalf("pad %d: %q", pad, got[len(got)-60:])
		}
	}
	if got := errorText("short"); got != "short" {
		t.Error(got)
	}
}

func TestErrorsAreSanitized(t *testing.T) {
	const message = `admission webhook refused https://admin:hunter2@bmc`
	gr := schema.GroupResource{Resource: "physicalhosts"}
	for name, err := range map[string]error{
		"bad request": apierrors.NewBadRequest(message),
		"forbidden":   apierrors.NewForbidden(gr, "a", errors.New(message)),
		"conflict":    apierrors.NewConflict(gr, "a", errors.New(message)),
	} {
		if got := ToConnect(err).Error(); strings.Contains(got, "hunter2") || !strings.Contains(got, "[redacted]") {
			t.Errorf("%s: %s", name, got)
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

func TestRedactRunMessages(t *testing.T) {
	const msg = "get http://u:secretpw@img/x failed"
	o := map[string]any{"kind": "PhysicalHost", "status": map[string]any{
		"errorMessage": msg,
		"inspection":   map[string]any{"message": msg, "phase": "Failed"},
		"cleaning":     map[string]any{"message": msg},
	}}
	Redact(o)
	if s := fmt.Sprint(o); strings.Contains(s, "secretpw") || !strings.Contains(s, "phase:Failed") {
		t.Fatal(s)
	}
}
