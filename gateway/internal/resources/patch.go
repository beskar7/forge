// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// Op is one RFC 6902 JSON Patch operation.
type Op struct {
	Op    string
	Path  string
	Value any
}

// MarshalJSON always emits "value" for add, replace and test, including an
// explicit null, which RFC 6902 requires; remove carries no value.
func (o Op) MarshalJSON() ([]byte, error) {
	if o.Op == "remove" {
		return json.Marshal(struct {
			Op   string `json:"op"`
			Path string `json:"path"`
		}{o.Op, o.Path})
	}
	return json.Marshal(struct {
		Op    string `json:"op"`
		Path  string `json:"path"`
		Value any    `json:"value"`
	}{o.Op, o.Path, o.Value})
}

// diff computes the JSON Patch that turns from into to. Maps are diffed by
// key; lists and scalars are replaced whole when they differ, which keeps the
// patch unambiguous against concurrent list changes (the resourceVersion test
// guards the base anyway).
func diff(from, to map[string]any) []Op {
	var ops []Op
	diffMap("", from, to, &ops)
	return ops
}

func diffMap(prefix string, from, to map[string]any, ops *[]Op) {
	keys := make([]string, 0, len(from)+len(to))
	seen := map[string]bool{}
	for k := range from {
		keys = append(keys, k)
		seen[k] = true
	}
	for k := range to {
		if !seen[k] {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		p := prefix + "/" + escapePointer(k)
		fv, fok := from[k]
		tv, tok := to[k]
		switch {
		case fok && !tok:
			*ops = append(*ops, Op{Op: "remove", Path: p})
		case !fok && tok:
			*ops = append(*ops, Op{Op: "add", Path: p, Value: tv})
		default:
			fm, fIsMap := fv.(map[string]any)
			tm, tIsMap := tv.(map[string]any)
			if fIsMap && tIsMap {
				diffMap(p, fm, tm, ops)
			} else if !jsonEqual(fv, tv) {
				*ops = append(*ops, Op{Op: "replace", Path: p, Value: tv})
			}
		}
	}
}

// jsonEqual compares decoded JSON values, treating numeric types by value.
// Integral floats are compared as int64 so that large integers are never
// rounded into equality.
func jsonEqual(a, b any) bool {
	return reflect.DeepEqual(normalizeNumbers(a), normalizeNumbers(b))
}

func normalizeNumbers(v any) any {
	switch t := v.(type) {
	case int:
		return int64(t)
	case int32:
		return int64(t)
	case float64:
		if t == math.Trunc(t) && t >= -(1<<63) && t < 1<<63 {
			return int64(t)
		}
		return t
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return i
		}
		f, _ := t.Float64()
		return normalizeNumbers(f)
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, e := range t {
			out[k] = normalizeNumbers(e)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = normalizeNumbers(e)
		}
		return out
	}
	return v
}

// walk calls visit with the path of v and of everything below it, in no
// particular order. Where visit returns false, walk does not go deeper.
// Nothing is collected: an object of one MiB can hold a hundred thousand
// fields below a long path.
func walk(path string, v any, visit func(path string) bool) {
	if !visit(path) {
		return
	}
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			walk(path+"/"+escapePointer(k), e, visit)
		}
	case []any:
		for i, e := range t {
			walk(path+"/"+strconv.Itoa(i), e, visit)
		}
	}
}

const (
	maxDepth   = 64
	maxPathLen = 4096
)

// checkShape refuses objects nested so deeply, or with names so long, that
// handling every path in them would cost far more than their size. Kubernetes
// objects stay well below both limits.
func checkShape(v any, depth, pathLen int) error {
	if depth > maxDepth || pathLen > maxPathLen {
		return invalid("the object is nested deeper than %d levels or has a path longer than %d characters", maxDepth, maxPathLen)
	}
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			if err := checkShape(e, depth+1, pathLen+1+len(k)); err != nil {
				return err
			}
		}
	case []any:
		for _, e := range t {
			if err := checkShape(e, depth+1, pathLen+7); err != nil {
				return err
			}
		}
	}
	return nil
}

// lookup returns the value at a JSON pointer within obj.
func lookup(obj map[string]any, pointer string) any {
	if pointer == "" {
		return obj
	}
	var cur any = obj
	for _, seg := range splitPointer(pointer) {
		switch t := cur.(type) {
		case map[string]any:
			cur = t[seg]
		case []any:
			i, err := strconv.Atoi(seg)
			if err != nil || i < 0 || i >= len(t) {
				return nil
			}
			cur = t[i]
		default:
			return nil
		}
	}
	return cur
}

func splitPointer(p string) []string {
	if p == "" {
		return nil
	}
	var out []string
	start := 1
	for i := 1; i <= len(p); i++ {
		if i == len(p) || p[i] == '/' {
			out = append(out, unescapePointer(p[start:i]))
			start = i + 1
		}
	}
	return out
}

// ProtectedChangeError lists the protected paths an edit tried to change.
type ProtectedChangeError struct {
	Paths []string
}

func (e *ProtectedChangeError) Error() string {
	return fmt.Sprintf("the edit changes protected fields: %v", e.Paths)
}

// maxReported bounds the list of refused paths in an error.
const maxReported = 20

// checkOps rejects operations touching protected paths. An operation that
// writes a whole map or list counts for everything in it, before and after.
func checkOps(ops []Op, live map[string]any, extra []string, metaRoots ...string) error {
	var bad []string
	for _, op := range ops {
		hit := false
		visit := func(p string) bool {
			hit = hit || pathProtected(p, extra, metaRoots...)
			return !hit
		}
		walk(op.Path, op.Value, visit)
		if op.Op != "add" {
			// remove/replace also touch whatever was there before.
			walk(op.Path, lookup(live, op.Path), visit)
		}
		if hit && len(bad) < maxReported {
			bad = append(bad, op.Path)
		}
	}
	if len(bad) > 0 {
		sort.Strings(bad)
		return &ProtectedChangeError{Paths: bad}
	}
	return nil
}

// protectedInCreate returns the kind-specific protected paths that a new
// object sets. Global identity paths (name, namespace, kind) are naturally
// present on create and are validated separately.
func protectedInCreate(obj map[string]any, extra []string, metaRoots ...string) []string {
	var bad []string
	walk("", obj, func(p string) bool {
		if len(bad) >= maxReported {
			return false
		}
		if slices.Contains(extra, p) || protectedMetaKey(p, metaRoots) {
			bad = append(bad, p)
			return false
		}
		return true
	})
	sort.Strings(bad)
	return bad
}

// checkStatusUnchanged refuses an edit whose status differs from the live
// (redacted) status. Omitting status is allowed, and an empty or null status
// matches an object that has none.
func checkStatusUnchanged(desired, live map[string]any) error {
	want, ok := desired["status"]
	if !ok {
		return nil
	}
	if emptyStatus(want) && emptyStatus(live["status"]) {
		return nil
	}
	have := live["status"]
	a, err1 := json.Marshal(want)
	b, err2 := json.Marshal(have)
	if err1 != nil || err2 != nil || !bytes.Equal(a, b) {
		return &ProtectedChangeError{Paths: []string{"/status"}}
	}
	return nil
}

// stripServerFields removes fields that never participate in an edit diff.
// status is removed because the main resource endpoint ignores it; protected
// metadata is kept so that changes to it are detected and rejected.
func stripServerFields(obj map[string]any) {
	delete(obj, "status")
	if md, ok := obj["metadata"].(map[string]any); ok {
		delete(md, "managedFields")
		delete(md, "resourceVersion")
		delete(md, "generation")
		delete(md, "creationTimestamp")
		delete(md, "selfLink")
		delete(md, "deletionTimestamp")
		delete(md, "deletionGracePeriodSeconds")
		delete(md, "uid")
	}
}

// restoreRedacted puts live values back where an operation would otherwise
// write the redaction marker. The diff runs against a redacted view of the
// live object, and lists are replaced whole, so an edit elsewhere in a list
// carries the marker for unchanged elements. A marker is restored only when
// the enclosing object is otherwise identical to the live one (same element,
// same position); any other marker is rejected so redacted text never
// reaches the cluster.
func restoreRedacted(ops []Op, redacted, live map[string]any) error {
	for i := range ops {
		if ops[i].Op == "remove" {
			continue
		}
		v, err := restoreValue(ops[i].Path, ops[i].Value, redacted, live)
		if err != nil {
			return err
		}
		ops[i].Value = v
	}
	return nil
}

func restoreValue(path string, v any, redacted, live map[string]any) (any, error) {
	switch t := v.(type) {
	case string:
		if t != RedactedValue {
			return t, nil
		}
		parent := path[:strings.LastIndex(path, "/")]
		if lookup(redacted, path) != RedactedValue {
			return nil, invalid("%s contains the redaction placeholder; set a real value", path)
		}
		return nil, invalid("%s is redacted and cannot be changed with this edit", parent)
	case map[string]any:
		out := make(map[string]any, len(t))
		var markers []string
		for k, e := range t {
			if e == RedactedValue {
				markers = append(markers, k)
				continue
			}
			r, err := restoreValue(path+"/"+escapePointer(k), e, redacted, live)
			if err != nil {
				return nil, err
			}
			out[k] = r
		}
		if len(markers) > 0 {
			if !jsonEqual(t, lookup(redacted, path)) {
				return nil, invalid("%s holds redacted values and was changed; edit it with direct cluster access or source it from a Secret", path)
			}
			lm, ok := lookup(live, path).(map[string]any)
			if !ok {
				return nil, invalid("%s holds redacted values that cannot be restored", path)
			}
			for _, k := range markers {
				lv, ok := lm[k]
				if !ok {
					return nil, invalid("%s holds redacted values that cannot be restored", path)
				}
				out[k] = lv
			}
		}
		return out, nil
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			r, err := restoreValue(path+"/"+strconv.Itoa(i), e, redacted, live)
			if err != nil {
				return nil, err
			}
			out[i] = r
		}
		return out, nil
	}
	return v, nil
}

// emptyStatus reports whether a status value is missing, null or {}.
func emptyStatus(v any) bool {
	if v == nil {
		return true
	}
	m, ok := v.(map[string]any)
	return ok && len(m) == 0
}
