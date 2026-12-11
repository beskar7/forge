// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"errors"
	"testing"
)

func obj(t *testing.T, s string) map[string]any {
	t.Helper()
	m := map[string]any{}
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

const liveHost = `{
 "apiVersion":"infrastructure.cluster.x-k8s.io/v1beta2","kind":"PhysicalHost",
 "metadata":{"name":"h1","namespace":"ns","finalizers":["f"],"labels":{"zone":"a","cluster.x-k8s.io/cluster-name":"c"},
   "annotations":{"note":"x","infrastructure.cluster.x-k8s.io/inspection-request":"1"}},
 "spec":{"redfishConnection":{"address":"https://bmc","credentialsSecretRef":"s"},"unknownFuture":{"keep":true}},
 "status":{"state":"Available"}}`

func TestDiffPreservesUnknownFields(t *testing.T) {
	live := obj(t, liveHost)
	want := obj(t, liveHost)
	want["spec"].(map[string]any)["redfishConnection"].(map[string]any)["address"] = "https://bmc2"
	ops := diff(live, want)
	if len(ops) != 1 || ops[0].Op != "replace" || ops[0].Path != "/spec/redfishConnection/address" {
		t.Fatalf("ops %+v", ops)
	}
	if err := checkOps(ops, live, nil); err != nil {
		t.Fatal(err)
	}
}

func TestProtectedChanges(t *testing.T) {
	cases := map[string]func(m map[string]any){
		"status":            func(m map[string]any) { m["status"].(map[string]any)["state"] = "InUse" },
		"finalizers":        func(m map[string]any) { m["metadata"].(map[string]any)["finalizers"] = []any{} },
		"remove finalizers": func(m map[string]any) { delete(m["metadata"].(map[string]any), "finalizers") },
		"name":              func(m map[string]any) { m["metadata"].(map[string]any)["name"] = "h2" },
		"ownerRefs": func(m map[string]any) {
			m["metadata"].(map[string]any)["ownerReferences"] = []any{map[string]any{"name": "x"}}
		},
		"signed annotation": func(m map[string]any) {
			m["metadata"].(map[string]any)["annotations"].(map[string]any)["infrastructure.cluster.x-k8s.io/inspection-request"] = "2"
		},
		"binding annotation": func(m map[string]any) {
			m["metadata"].(map[string]any)["annotations"].(map[string]any)["infrastructure.cluster.x-k8s.io/provisioned-request-binding"] = "x"
		},
		"force release": func(m map[string]any) {
			m["metadata"].(map[string]any)["annotations"].(map[string]any)["infrastructure.cluster.x-k8s.io/force-release"] = "true"
		},
		"remove all annotations": func(m map[string]any) { delete(m["metadata"].(map[string]any), "annotations") },
		"capi label": func(m map[string]any) {
			delete(m["metadata"].(map[string]any)["labels"].(map[string]any), "cluster.x-k8s.io/cluster-name")
		},
		"kind": func(m map[string]any) { m["kind"] = "Secret" },
	}
	for name, mut := range cases {
		live := obj(t, liveHost)
		want := obj(t, liveHost)
		mut(want)
		ops := diff(live, want)
		var pe *ProtectedChangeError
		if err := checkOps(ops, live, nil); !errors.As(err, &pe) {
			t.Errorf("%s: expected protected change error, ops %+v", name, ops)
		}
	}
}

func TestAddingWholeAnnotationMapChecksKeys(t *testing.T) {
	live := obj(t, `{"metadata":{"name":"a"}}`)
	want := obj(t, `{"metadata":{"name":"a","annotations":{"ok":"1","clusterctl.cluster.x-k8s.io/move":"x"}}}`)
	if err := checkOps(diff(live, want), live, nil); err == nil {
		t.Fatal("protected key inside added map must be rejected")
	}
	want = obj(t, `{"metadata":{"name":"a","annotations":{"ok":"1"}}}`)
	if err := checkOps(diff(live, want), live, nil); err != nil {
		t.Fatal(err)
	}
}

func TestKindProtectedPaths(t *testing.T) {
	live := obj(t, `{"spec":{"providerID":"b7://a/b"}}`)
	want := obj(t, `{"spec":{"providerID":"b7://a/c"}}`)
	if err := checkOps(diff(live, want), live, []string{"/spec/providerID"}); err == nil {
		t.Fatal("kind protected path must be rejected")
	}
}

func TestPointerEscaping(t *testing.T) {
	live := obj(t, `{"metadata":{"labels":{}}}`)
	want := obj(t, `{"metadata":{"labels":{"a/b~c":"1"}}}`)
	ops := diff(live, want)
	if ops[0].Path != "/metadata/labels/a~1b~0c" {
		t.Fatalf("path %s", ops[0].Path)
	}
	if got := splitPointer(ops[0].Path); got[2] != "a/b~c" {
		t.Fatalf("split %v", got)
	}
}

func TestNumbersCompareByValue(t *testing.T) {
	if !jsonEqual(int64(3), float64(3)) {
		t.Fatal("numeric equality")
	}
}

func TestPolicyAllowlist(t *testing.T) {
	for _, p := range DefaultPolicies() {
		if p.GroupKind.Kind == "Secret" || p.GroupKind.Kind == "ConfigMap" {
			t.Fatalf("%s must not be allowlisted", p.GroupKind)
		}
	}
}

func TestCreateRejectsKindProtectedPaths(t *testing.T) {
	o := obj(t, `{"metadata":{"name":"h"},"spec":{"consumerRef":{"name":"victim"},"redfishConnection":{"address":"x"}}}`)
	if got := protectedInCreate(o, []string{"/spec/consumerRef", "/spec/consumerPool"}); len(got) != 1 || got[0] != "/spec/consumerRef" {
		t.Fatalf("got %v", got)
	}
	o = obj(t, `{"metadata":{"name":"h"},"spec":{"redfishConnection":{"address":"x"}}}`)
	if got := protectedInCreate(o, []string{"/spec/consumerRef"}); len(got) != 0 {
		t.Fatalf("false positive %v", got)
	}
}

func TestLargeIntegersCompareExactly(t *testing.T) {
	if jsonEqual(int64(9007199254740995), int64(9007199254740996)) {
		t.Fatal("distinct large integers compared equal")
	}
	if !jsonEqual(int64(3), float64(3)) {
		t.Fatal("integral float should equal int")
	}
	live := map[string]any{"spec": map[string]any{"n": int64(9007199254740995)}}
	want := map[string]any{"spec": map[string]any{"n": int64(9007199254740996)}}
	if ops := diff(live, want); len(ops) != 1 {
		t.Fatalf("ops %+v", ops)
	}
}
