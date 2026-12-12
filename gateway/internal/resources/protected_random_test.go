// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"maps"
	"math/rand/v2"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// TestRandomEditsNeverChangeProtectedFields compares random objects before
// and after random edits. Whatever shape an edit takes (a whole map, a list,
// null, another type), an accepted one leaves these values as they were:
// kind, name, finalizers, the cluster label, the claim, and the force-release
// annotation in any metadata, also inside lists. The values are found here
// without the code under test. TestProtectedList has the complete list of
// what is protected.
func TestRandomEditsNeverChangeProtectedFields(t *testing.T) {
	rnd := rand.New(rand.NewPCG(7, 15)) //nolint:gosec // reproducible on purpose
	extra := []string{"/spec/consumerRef"}
	accepted, refused, inLists := 0, 0, 0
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
			if protectedInList(before) != protectedInList(after) {
				inLists++
			}
		}
	}
	// Neither all nor nothing may be refused, or this test shows nothing.
	if accepted < 4_000 || refused < 4_000 || inLists < 100 {
		t.Fatalf("accepted %d, refused %d, of these %d for an annotation in a list", accepted, refused, inLists)
	}
}

const forceRelease = "infrastructure.cluster.x-k8s.io/force-release"

var keys = []string{"kind", "metadata", "metadata", "annotations", "annotations", "labels", "spec", "template", "finalizers", "consumerRef", "name",
	forceRelease, "cluster.x-k8s.io/cluster-name", "team", "a/b~c", "list", "list"}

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
			if r.IntN(2) == 0 {
				l = append(l, map[string]any{"metadata": map[string]any{"annotations": map[string]any{forceRelease: strconv.Itoa(r.IntN(3))}}})
				continue
			}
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

// protectedInList describes the force-release annotations of list elements.
func protectedInList(o map[string]any) string {
	var found []string
	for at, v := range protectedValues(o) {
		if strings.Contains(at, ".#") {
			found = append(found, at+text(v))
		}
	}
	slices.Sort(found)
	return strings.Join(found, ",")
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
				walk(at+".#"+strconv.Itoa(i), e)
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

// TestProtectedList writes out what an edit may not change and a new object
// may not set, so that dropping an entry from the policy fails a test.
func TestProtectedList(t *testing.T) {
	annotations := []string{
		"inspection-request", "inspection-result-ref", "provisioned-request", "provision-failed-request", "cleaned-request",
		"clean-failed-request", "bootstrap-url", "bootstrap-token", "boot-nonce", "release-power-off-requested-at", "force-release",
		"anything-binding",
	}
	for i := range annotations {
		annotations[i] = "infrastructure.cluster.x-k8s.io/" + annotations[i]
	}
	annotations = append(annotations, "kubectl.kubernetes.io/last-applied-configuration",
		"beskar7.infrastructure.cluster.x-k8s.io/set-node-provider-id", "clusterctl.cluster.x-k8s.io/delete-for-move")
	var labels []string
	for _, l := range []string{"cluster-name", "control-plane", "set-name", "deployment-name", "machine-name"} {
		labels = append(labels, "cluster.x-k8s.io/"+l)
	}
	identity := []string{"/apiVersion", "/kind"}
	for _, f := range []string{"name", "namespace", "uid", "resourceVersion", "generation", "creationTimestamp", "deletionTimestamp",
		"deletionGracePeriodSeconds", "managedFields", "selfLink", "finalizers", "ownerReferences", "generateName"} {
		identity = append(identity, "/metadata/"+f)
	}
	own := map[string][]string{
		"PhysicalHost":           {"/spec/consumerRef", "/spec/consumerPool"},
		"Beskar7Machine":         {"/spec/providerID"},
		"Beskar7MachineTemplate": {"/spec/template/spec/providerID"},
	}
	writable := 0
	for _, p := range DefaultPolicies() {
		if !p.Allows(VerbUpdate) {
			continue
		}
		writable++
		kind := p.GroupKind.Kind
		refused := append(append([]string{}, identity...), own[kind]...)
		var meta []string
		for _, a := range annotations {
			meta = append(meta, "/metadata/annotations/"+escapePointer(a), "/spec/any/0/metadata/annotations/"+escapePointer(a))
		}
		for _, l := range labels {
			meta = append(meta, "/metadata/labels/"+escapePointer(l))
			if strings.HasSuffix(kind, "Template") {
				meta = append(meta, "/spec/template/metadata/labels/"+escapePointer(l))
			}
		}
		for _, path := range append(refused, meta...) {
			before, after := map[string]any{}, at(path, "changed")
			for name, change := range map[string][2]map[string]any{
				"add": {before, after}, "change": {at(path, "old"), after}, "remove": {after, before},
			} {
				if checkOps(diff(change[0], change[1]), change[0], p.ProtectedPaths, p.MetadataRoots...) == nil {
					t.Errorf("%s: %s %s is accepted", kind, name, path)
				}
			}
		}
		for _, path := range append(append([]string{}, own[kind]...), meta...) {
			if len(protectedInCreate(at(path, "new"), p.ProtectedPaths, p.MetadataRoots...)) == 0 &&
				!strings.HasPrefix(path, "/metadata/") { // Create itself checks the object's own metadata
				t.Errorf("%s: a new object may set %s", kind, path)
			}
		}
		if err := checkOps(diff(at("/spec/ok", "a"), at("/spec/ok", "b")), at("/spec/ok", "a"), p.ProtectedPaths, p.MetadataRoots...); err != nil {
			t.Errorf("%s: an ordinary edit is refused: %v", kind, err)
		}
	}
	if writable < 8 {
		t.Fatalf("%d writable kinds", writable)
	}
}

// at builds an object with one value at a JSON pointer.
func at(pointer string, v any) map[string]any {
	parts := splitPointer(pointer)
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] == "0" {
			v = []any{v}
		} else {
			v = map[string]any{parts[i]: v}
		}
	}
	return v.(map[string]any)
}

// An annotation below something that itself looks like annotations.
func TestNestedAnnotationPaths(t *testing.T) {
	p := "/metadata/annotations/metadata/annotations/" + escapePointer(forceRelease)
	if !pathProtected(p, nil) {
		t.Error(p)
	}
	if pathProtected("/metadata/annotations/metadata/annotations/team", nil) {
		t.Error("an ordinary annotation is protected")
	}
}

// TestHostileShapes: the paths in an object can add up to far more than the
// object itself.
func TestHostileShapes(t *testing.T) {
	nest := func(depth int, key, inner string) []byte {
		return []byte(strings.Repeat(`{"`+key+`":`, depth) + inner + strings.Repeat("}", depth))
	}
	many := `{"x":1` + strings.Repeat(`,"y":1`, 10) + `}`
	var wide strings.Builder
	wide.WriteString(`{"a":0`)
	for i := range 60_000 {
		wide.WriteString(`,"` + strconv.Itoa(i) + `":0`)
	}
	wide.WriteString("}")
	for name, body := range map[string][]byte{
		"deep":                  nest(9_900, "a", many),
		"just too deep":         nest(maxDepth+1, "a", "1"),
		"long names, many ends": nest(50, strings.Repeat("k", 8_000), wide.String()),
		"one long name":         nest(1, strings.Repeat("k", maxPathLen), "1"),
		"many values":           []byte(`{"a":[0` + strings.Repeat(",0", maxValues) + "]}"),
		"many maps":             []byte(`{"a":[0` + strings.Repeat(",{}", maxValues/2) + "]}"),
		"deep lists":            []byte(`{"a":` + strings.Repeat("[", 5_000) + strings.Repeat("]", 5_000) + "}"),
	} {
		if len(body) > maxObjectBytes {
			t.Fatalf("%s is refused for its size", name)
		}
		if _, err := decode(&forgev1.Object{Json: body}); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The worst that is let through stays cheap.
	var ends strings.Builder
	ends.WriteString(`{"a":[0`)
	ends.WriteString(strings.Repeat(",{}", maxValues/2-50))
	ends.WriteString("]}")
	worst := nest(7, strings.Repeat("k", 550), ends.String())
	o, err := decode(&forgev1.Object{Json: worst})
	if err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	protectedInCreate(o.Object, nil, "/metadata")
	if err := checkOps(diff(map[string]any{}, o.Object), map[string]any{}, nil); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > time.Second {
		t.Errorf("took %s", d)
	}
	runtime.ReadMemStats(&after)
	if used := (after.TotalAlloc - before.TotalAlloc) >> 20; used > 16 {
		t.Errorf("used %d MiB", used)
	}
	// Protected entries are not all listed.
	var b strings.Builder
	b.WriteString(`{"spec":{"l":[0`)
	for range 1_000 {
		b.WriteString(`,{"metadata":{"annotations":{"` + forceRelease + `":""}}}`)
	}
	b.WriteString("]}}")
	o, err = decode(&forgev1.Object{Json: []byte(b.String())})
	if err != nil {
		t.Fatal(err)
	}
	if got := protectedInCreate(o.Object, nil); len(got) != maxReported {
		t.Errorf("%d paths reported", len(got))
	}
}

// Text that only looks like structure does not count.
func TestCostIgnoresStrings(t *testing.T) {
	long := strings.Repeat(`[{,\\\"`, 20_000)
	if _, err := decode(&forgev1.Object{Json: []byte(`{"a":"` + long + `"}`)}); err != nil {
		t.Error(err)
	}
	if err := checkCost([]byte(`{"a":"x\\","b":` + strings.Repeat("[", maxDepth+1))); err == nil {
		t.Error("a string that ends in a backslash hid what follows")
	}
}
