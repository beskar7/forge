// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package provisioning

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
)

var hostGVR = schema.GroupVersionResource{Group: infraGroup, Version: apiVersion, Resource: "physicalhosts"}

func fakeHost(rv string, labels map[string]string) *unstructured.Unstructured {
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": infraGroup + "/" + apiVersion, "kind": "PhysicalHost",
		"metadata": map[string]any{"name": "node-1", "namespace": "lab", "resourceVersion": rv},
	}}
	if labels != nil {
		u.SetLabels(labels)
	}
	return u
}

func fakeSession(live *unstructured.Unstructured) (*session, *dynamicfake.FakeDynamicClient) {
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{hostGVR: "PhysicalHostList"}, live)
	return &session{ns: "lab", dc: dc, mapped: func(schema.GroupKind) (schema.GroupVersionResource, error) {
		return hostGVR, nil
	}}, dc
}

func TestPinRefusesAHostThatChanged(t *testing.T) {
	// Checked at resourceVersion 4; the host has moved on to 5.
	ss, dc := fakeSession(fakeHost("5", map[string]string{"rack": "a"}))
	st := ss.pin(fakeHost("4", map[string]string{"rack": "a"}), "edge-0-abc")
	_, err := st.do(context.Background(), false)
	if connect.CodeOf(err) != connect.CodeAborted || !strings.Contains(err.Error(), "changed since it was checked") {
		t.Fatalf("got %v", err)
	}
	live, _ := dc.Resource(hostGVR).Namespace("lab").Get(context.Background(), "node-1", metaGet)
	if _, ok := live.GetLabels()[PinLabel]; ok {
		t.Fatal("label written despite the failed test")
	}
}

func TestPinAndUnpin(t *testing.T) {
	for name, labels := range map[string]map[string]string{"with labels": {"rack": "a"}, "without labels": nil} {
		t.Run(name, func(t *testing.T) {
			ss, dc := fakeSession(fakeHost("4", labels))
			st := ss.pin(fakeHost("4", labels), "edge-0-abc")
			if _, err := st.do(context.Background(), false); err != nil {
				t.Fatal(err)
			}
			live, _ := dc.Resource(hostGVR).Namespace("lab").Get(context.Background(), "node-1", metaGet)
			if live.GetLabels()[PinLabel] != "edge-0-abc" || (labels != nil && live.GetLabels()["rack"] != "a") {
				t.Fatalf("labels %v", live.GetLabels())
			}
			if err := st.undo(context.Background(), ""); err != nil {
				t.Fatal(err)
			}
			live, _ = dc.Resource(hostGVR).Namespace("lab").Get(context.Background(), "node-1", metaGet)
			if _, ok := live.GetLabels()[PinLabel]; ok {
				t.Fatal("undo left the label")
			}
		})
	}
}

func TestUnpinLeavesAnotherPinAlone(t *testing.T) {
	// The undo removes the label only while it still holds this request's value.
	ss, dc := fakeSession(fakeHost("4", map[string]string{PinLabel: "someone-else"}))
	st := ss.pin(fakeHost("4", nil), "edge-0-abc")
	if err := st.undo(context.Background(), ""); err == nil {
		t.Fatal("undo removed a pin it did not write")
	}
	live, _ := dc.Resource(hostGVR).Namespace("lab").Get(context.Background(), "node-1", metaGet)
	if live.GetLabels()[PinLabel] != "someone-else" {
		t.Fatalf("labels %v", live.GetLabels())
	}
}

func TestPinValue(t *testing.T) {
	a, _ := pinValue("edge-0")
	b, _ := pinValue("edge-0")
	if a == b || !strings.HasPrefix(a, "edge-0-") {
		t.Fatalf("%q %q", a, b)
	}
	long, _ := pinValue(strings.Repeat("m", 63))
	if len(long) > 63 {
		t.Fatalf("label value %d characters", len(long))
	}
}

var metaGet = metav1.GetOptions{}

func TestSelectsPin(t *testing.T) {
	sel := func(s map[string]any) map[string]any {
		return map[string]any{"spec": map[string]any{"hostSelector": s}}
	}
	for name, tc := range map[string]struct {
		obj  map[string]any
		want bool
	}{
		"matching label":   {sel(map[string]any{"matchLabels": map[string]any{PinLabel: "v"}}), true},
		"other value":      {sel(map[string]any{"matchLabels": map[string]any{PinLabel: "w"}}), false},
		"other key":        {sel(map[string]any{"matchLabels": map[string]any{"rack": "v"}}), false},
		"expression":       {sel(map[string]any{"matchExpressions": []any{map[string]any{"key": PinLabel, "operator": "NotIn"}}}), true},
		"other expression": {sel(map[string]any{"matchExpressions": []any{map[string]any{"key": "rack", "operator": "Exists"}}}), false},
		"no selector":      {map[string]any{"spec": map[string]any{}}, false},
	} {
		if got := selectsPin(tc.obj, "v"); got != tc.want {
			t.Errorf("%s: got %v", name, got)
		}
	}
}
