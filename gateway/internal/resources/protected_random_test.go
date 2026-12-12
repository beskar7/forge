// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"maps"
	"math/rand/v2"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// TestRandomEditsNeverChangeProtectedFields compares random objects before
// and after random edits. Whatever shape an edit takes (a whole map, a list,
// null, another type), an accepted one leaves every protected value as it
// was. The values are found here without the code under test.
func TestRandomEditsNeverChangeProtectedFields(t *testing.T) {
	rnd := rand.New(rand.NewPCG(7, 15)) //nolint:gosec // reproducible on purpose
	extra := []string{"/spec/consumerRef"}
	accepted, refused := 0, 0
	for range 40_000 {
		before := randomObject(rnd)
		after := clone(t, before)
		for range 1 + rnd.IntN(3) {
			mutate(rnd, after)
		}
		err := checkOps(diff(before, after), before, extra)
		was, is := protectedValues(before), protectedValues(after)
		same := reflect.DeepEqual(was, is)
		if err == nil {
			accepted++
			if !same {
				t.Fatalf("accepted a change of protected values\nbefore %s\nafter  %s", text(before), text(after))
			}
		} else {
			refused++
		}
	}
	// Neither all nor nothing may be refused, or this test shows nothing.
	if accepted < 4_000 || refused < 4_000 {
		t.Fatalf("accepted %d, refused %d", accepted, refused)
	}
}

const forceRelease = "infrastructure.cluster.x-k8s.io/force-release"

var keys = []string{"metadata", "annotations", "labels", "spec", "template", "finalizers", "consumerRef", "name",
	forceRelease, "cluster.x-k8s.io/cluster-name", "team", "a/b~c", "list"}

func randomValue(r *rand.Rand, depth int) any {
	switch n := r.IntN(8); {
	case n < 4 && depth > 0:
		m := map[string]any{}
		for range r.IntN(4) {
			m[keys[r.IntN(len(keys))]] = randomValue(r, depth-1)
		}
		return m
	case n == 4 && depth > 0:
		l := []any{}
		for range r.IntN(3) {
			l = append(l, randomValue(r, depth-1))
		}
		return l
	case n == 5:
		return nil
	default:
		return strconv.Itoa(r.IntN(3))
	}
}

func randomObject(r *rand.Rand) map[string]any {
	o := map[string]any{"kind": "K", "metadata": map[string]any{"name": "n"}, "spec": randomValue(r, 4)}
	md := o["metadata"].(map[string]any)
	for _, k := range []string{"annotations", "labels", "finalizers"} {
		if r.IntN(2) == 0 {
			md[k] = randomValue(r, 2)
		}
	}
	return o
}

// mutate sets, replaces or removes something at a random place.
func mutate(r *rand.Rand, m map[string]any) {
	for {
		var inner []map[string]any
		for _, k := range keys { // a fixed order keeps the run reproducible
			switch v := m[k].(type) {
			case map[string]any:
				inner = append(inner, v)
			case []any:
				for _, e := range v {
					if em, ok := e.(map[string]any); ok {
						inner = append(inner, em)
					}
				}
			}
		}
		if len(inner) == 0 || r.IntN(4) == 0 {
			break
		}
		m = inner[r.IntN(len(inner))]
	}
	k := keys[r.IntN(len(keys))]
	if r.IntN(3) == 0 {
		delete(m, k)
		return
	}
	m[k] = randomValue(r, 2)
}

// protectedValues collects what must not change, by place.
func protectedValues(o map[string]any) map[string]any {
	out := map[string]any{}
	if v, ok := o["kind"]; ok {
		out["kind"] = v
	}
	if md, ok := o["metadata"].(map[string]any); ok {
		for _, k := range []string{"name", "finalizers"} {
			if v, ok := md[k]; ok {
				out["metadata."+k] = v
			}
		}
		if l, ok := md["labels"].(map[string]any); ok {
			if v, ok := l["cluster.x-k8s.io/cluster-name"]; ok {
				out["label"] = v
			}
		}
	}
	if s, ok := o["spec"].(map[string]any); ok {
		if v, ok := s["consumerRef"]; ok {
			out["consumerRef"] = v
		}
	}
	var walk func(at string, v any)
	walk = func(at string, v any) {
		switch t := v.(type) {
		case map[string]any:
			if md, ok := t["metadata"].(map[string]any); ok {
				if a, ok := md["annotations"].(map[string]any); ok {
					if v, ok := a[forceRelease]; ok {
						out[at+" annotation"] = v
					}
				}
			}
			for k, e := range maps.All(t) {
				walk(at+"."+strconv.Quote(k), e)
			}
		case []any:
			for i, e := range t {
				walk(at+"."+strconv.Itoa(i), e)
			}
		}
	}
	walk("", o)
	return out
}

func clone(t *testing.T, o map[string]any) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(text(o)), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func text(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestObjectSizeLimit(t *testing.T) {
	object := func(size int) []byte {
		const frame = `{"a":""}`
		return []byte(`{"a":"` + strings.Repeat("x", size-len(frame)) + `"}`)
	}
	if _, err := decode(&forgev1.Object{Json: object(maxObjectBytes)}); err != nil {
		t.Fatal(err)
	}
	if _, err := decode(&forgev1.Object{Json: object(maxObjectBytes + 1)}); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("an object over the limit: %v", err)
	}
	if _, err := decode(&forgev1.Object{Json: []byte(strings.Repeat(`{"a":`, 100_000) + "1" + strings.Repeat("}", 100_000))}); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("a deeply nested object: %v", err)
	}
}
