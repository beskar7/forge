// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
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

// updateOps mirrors Service.Update: the client edits the redacted view, the
// gateway diffs against the redacted live object and restores secrets.
func updateOps(t *testing.T, live string, edit func(m map[string]any)) ([]Op, error) {
	t.Helper()
	l := obj(t, live)
	view := obj(t, live)
	Redact(view)
	want := obj(t, live)
	Redact(want)
	edit(want)
	ops := diff(view, want)
	return ops, restoreRedacted(ops, view, l)
}

const clusterWithFiles = `{"spec":{"topology":{"variables":[
 {"name":"files","value":{"files":[{"path":"/etc/x","content":"REAL-SECRET"}]}},
 {"name":"replicas","value":1}]}}}`

func TestUpdateRestoresRedactedListElements(t *testing.T) {
	ops, err := updateOps(t, clusterWithFiles, func(m map[string]any) {
		vars := m["spec"].(map[string]any)["topology"].(map[string]any)["variables"].([]any)
		vars[1].(map[string]any)["value"] = float64(2)
	})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(ops)
	s := string(b)
	if strings.Contains(s, RedactedValue) || !strings.Contains(s, "REAL-SECRET") || !strings.Contains(s, `"value":2`) {
		t.Fatalf("patch: %s", s)
	}
}

func TestUpdateRejectsChangedRedactedElement(t *testing.T) {
	_, err := updateOps(t, clusterWithFiles, func(m map[string]any) {
		vars := m["spec"].(map[string]any)["topology"].(map[string]any)["variables"].([]any)
		f := vars[0].(map[string]any)["value"].(map[string]any)["files"].([]any)[0].(map[string]any)
		f["path"] = "/etc/y" // same element, different identity: secret must not follow it
	})
	if err == nil {
		t.Fatal("changed element holding a redacted value was accepted")
	}
}

func TestUpdateRejectsReorderedRedactedElements(t *testing.T) {
	live := `{"spec":{"files":[{"path":"/a","content":"A"},{"path":"/b","content":"B"}]}}`
	_, err := updateOps(t, live, func(m map[string]any) {
		f := m["spec"].(map[string]any)["files"].([]any)
		f[0], f[1] = f[1], f[0]
	})
	if err == nil {
		t.Fatal("reordered redacted elements were accepted")
	}
}

func TestUpdateRejectsPlaceholderAsValue(t *testing.T) {
	_, err := updateOps(t, `{"spec":{"note":"x"}}`, func(m map[string]any) {
		m["spec"].(map[string]any)["note"] = RedactedValue
	})
	if err == nil {
		t.Fatal("redaction placeholder written as a value")
	}
}

func TestPatchKeepsExplicitNull(t *testing.T) {
	ops := diff(obj(t, `{"a":1}`), obj(t, `{"a":null,"b":null}`))
	b, _ := json.Marshal(ops)
	if string(b) != `[{"op":"replace","path":"/a","value":null},{"op":"add","path":"/b","value":null}]` {
		t.Fatalf("patch: %s", b)
	}
	b, _ = json.Marshal([]Op{{Op: "remove", Path: "/a"}})
	if string(b) != `[{"op":"remove","path":"/a"}]` {
		t.Fatalf("remove: %s", b)
	}
}

func TestMinInt64ComparesEqual(t *testing.T) {
	if !jsonEqual(int64(math.MinInt64), float64(math.MinInt64)) {
		t.Fatal("-2^63 compared unequal")
	}
}

func TestCheckStatusUnchanged(t *testing.T) {
	live := map[string]any{"status": map[string]any{"state": "Available", "count": int64(2)}}
	for name, tc := range map[string]struct {
		desired map[string]any
		ok      bool
	}{
		"omitted":   {map[string]any{}, true},
		"same":      {map[string]any{"status": map[string]any{"count": float64(2), "state": "Available"}}, true},
		"changed":   {map[string]any{"status": map[string]any{"state": "Provisioned", "count": int64(2)}}, false},
		"added key": {map[string]any{"status": map[string]any{"state": "Available", "count": int64(2), "x": true}}, false},
		"null":      {map[string]any{"status": nil}, false},
	} {
		t.Run(name, func(t *testing.T) {
			err := checkStatusUnchanged(tc.desired, live)
			if (err == nil) != tc.ok {
				t.Fatalf("err = %v, want ok=%v", err, tc.ok)
			}
		})
	}
	for _, want := range []any{nil, map[string]any{}} {
		if err := checkStatusUnchanged(map[string]any{"status": want}, map[string]any{}); err != nil {
			t.Fatalf("status %v against no status: %v", want, err)
		}
	}
	if err := checkStatusUnchanged(map[string]any{"status": map[string]any{"state": "x"}}, map[string]any{}); err == nil {
		t.Fatal("a status added to an object without one was accepted")
	}
	if err := checkStatusUnchanged(map[string]any{"status": map[string]any{}}, live); err == nil {
		t.Fatal("clearing a live status was accepted")
	}
}

func TestTemplateMetadataProtectedKeys(t *testing.T) {
	roots := []string{"/spec/template/metadata"}
	o := obj(t, `{"metadata":{"name":"t"},"spec":{"template":{"metadata":{"annotations":{"infrastructure.cluster.x-k8s.io/force-release":"true","note":"ok"},"labels":{"cluster.x-k8s.io/cluster-name":"x","tier":"w"}},"spec":{}}}}`)
	got := protectedInCreate(o, nil, roots...)
	want := []string{
		"/spec/template/metadata/annotations/infrastructure.cluster.x-k8s.io~1force-release",
		"/spec/template/metadata/labels/cluster.x-k8s.io~1cluster-name",
	}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("got %v, want %v", got, want)
	}
	if got := protectedInCreate(o, nil); len(got) != 1 || got[0] != want[0] {
		t.Fatalf("without roots only the annotation is protected: %v", got)
	}
	ok := obj(t, `{"metadata":{"name":"t"},"spec":{"template":{"metadata":{"annotations":{"note":"ok"},"labels":{"tier":"w"}},"spec":{}}}}`)
	if got := protectedInCreate(ok, nil, roots...); len(got) != 0 {
		t.Fatalf("false positive %v", got)
	}
	// Updates: adding a protected key under the template metadata is refused.
	var pe *ProtectedChangeError
	if err := checkOps(diff(ok, o), ok, nil, roots...); !errors.As(err, &pe) {
		t.Fatalf("update not refused: %v", err)
	}
}

// Cluster API copies these annotations onto existing machines in place.
func TestEmbeddedAnnotationsAreProtected(t *testing.T) {
	const ann = `{"metadata":{"annotations":{"infrastructure.cluster.x-k8s.io/force-release":"true"}}`
	for name, tc := range map[string]struct{ before, after string }{
		"MachineDeployment": {
			`{"spec":{"template":{"metadata":{"labels":{"cluster.x-k8s.io/cluster-name":"c"}},"spec":{}}}}`,
			`{"spec":{"template":` + ann + `,"spec":{}}}}`},
		"whole template": {`{"spec":{}}`, `{"spec":{"template":` + ann + `}}}`},
		"topology control plane": {
			`{"spec":{"topology":{"controlPlane":{}}}}`, `{"spec":{"topology":{"controlPlane":` + ann + `}}}}`},
		"topology machine deployment, in a list": {
			`{"spec":{"topology":{"workers":{"machineDeployments":[{"name":"w"}]}}}}`,
			`{"spec":{"topology":{"workers":{"machineDeployments":[` + ann + `,"name":"w"}]}}}}`},
		"move": {`{"spec":{"template":{"metadata":{}}}}`,
			`{"spec":{"template":{"metadata":{"annotations":{"clusterctl.cluster.x-k8s.io/delete-for-move":""}}}}}`},
	} {
		before, after := obj(t, tc.before), obj(t, tc.after)
		var pe *ProtectedChangeError
		if err := checkOps(diff(before, after), before, nil); !errors.As(err, &pe) {
			t.Errorf("%s: update accepted: %v", name, err)
		}
		if len(protectedInCreate(after, nil)) == 0 {
			t.Errorf("%s: create accepted", name)
		}
	}
	// What a MachineDeployment normally carries stays editable.
	a := obj(t, `{"spec":{"replicas":1,"template":{"metadata":{"labels":{"cluster.x-k8s.io/cluster-name":"c"},"annotations":{"team":"a"}}}}}`)
	b := obj(t, `{"spec":{"replicas":2,"template":{"metadata":{"labels":{"cluster.x-k8s.io/cluster-name":"c"},"annotations":{"team":"b"}}}}}`)
	if err := checkOps(diff(a, b), a, nil); err != nil {
		t.Errorf("ordinary edit refused: %v", err)
	}
	if got := protectedInCreate(b, nil); len(got) != 0 {
		t.Errorf("ordinary create refused: %v", got)
	}
}

func TestTemplateKindsDeclareMetadataRoots(t *testing.T) {
	for _, p := range DefaultPolicies() {
		if p.GroupKind.Group == infraGroup && strings.HasSuffix(p.GroupKind.Kind, "Template") {
			if len(p.MetadataRoots) != 1 || p.MetadataRoots[0] != "/spec/template/metadata" {
				t.Fatalf("%s: MetadataRoots %v", p.GroupKind.Kind, p.MetadataRoots)
			}
		}
	}
}

// KairosControlPlane is read-only. The Kairos bootstrap kinds are not
// allowlisted: they can carry join tokens and passwords inline.
func TestKairosKindsReadOnly(t *testing.T) {
	want := map[string]bool{"KairosControlPlane": false}
	for _, p := range DefaultPolicies() {
		if p.GroupKind.Kind == "KairosConfig" || p.GroupKind.Kind == "KairosConfigTemplate" {
			t.Fatalf("%s must not be allowlisted: inline credentials", p.GroupKind)
		}
		if _, ok := want[p.GroupKind.Kind]; !ok {
			continue
		}
		want[p.GroupKind.Kind] = true
		if !p.Allows(VerbList) || !p.Allows(VerbWatch) || !p.Allows(VerbGet) {
			t.Fatalf("%s must be readable", p.GroupKind)
		}
		for _, v := range []Verb{VerbCreate, VerbUpdate, VerbDelete} {
			if p.Allows(v) {
				t.Fatalf("%s must not allow %s", p.GroupKind, v)
			}
		}
	}
	for k, found := range want {
		if !found {
			t.Fatalf("%s not allowlisted", k)
		}
	}
}
