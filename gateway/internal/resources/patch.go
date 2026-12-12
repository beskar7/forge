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

const (
	maxDepth   = 64
	maxValues  = 10_000
	maxPathLen = 4096
)

// checkCost refuses JSON that would cost far more to handle than its size
// suggests: a MiB can hold half a million values, each of which takes up many
// times its length once decoded, and is then copied and compared. It reads
// the text only, so that nothing is spent on what is refused. Kubernetes
// objects stay well below the limits.
func checkCost(b []byte) error {
	depth, values, quoted := 0, 1, false
	for i := 0; i < len(b); i++ {
		switch c := b[i]; {
		case quoted:
			if c == '\\' {
				i++
			} else if c == '"' {
				quoted = false
			}
		case c == '"':
			quoted = true
		case c == '{', c == '[':
			depth++
			values++
		case c == '}', c == ']':
			depth--
		case c == ',':
			values++
		}
		if depth > maxDepth || values > maxValues {
			return invalid("the object is nested deeper than %d levels or holds more than %d values", maxDepth, maxValues)
		}
	}
	return nil
}

// checkPaths refuses an object in which the names along a path add up to
// more than maxPathLen, since an edit may list as many paths as it changes.
func checkPaths(v any, pathLen int) error {
	if pathLen > maxPathLen {
		return invalid("the object has a path longer than %d characters", maxPathLen)
	}
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			if err := checkPaths(e, pathLen+1+len(k)); err != nil {
				return err
			}
		}
	case []any:
		for _, e := range t {
			if err := checkPaths(e, pathLen+1); err != nil {
				return err
			}
		}
	}
	return nil
}

// lookup returns the value at a JSON pointer within obj.
func lookup(obj map[string]any, pointer string) any {
	v, _ := find(obj, splitPointer(pointer))
	return v
}

// find returns the value at a path below v, and whether there is one.
func find(v any, path []string) (any, bool) {
	for _, seg := range path {
		switch t := v.(type) {
		case map[string]any:
			e, ok := t[seg]
			if !ok {
				return nil, false
			}
			v = e
		case []any:
			i, err := strconv.Atoi(seg)
			if err != nil || i < 0 || i >= len(t) {
				return nil, false
			}
			v = t[i]
		default:
			return nil, false
		}
	}
	return v, true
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
	places := append(slices.Clone(globalProtected), extra...)
	roots := append([]string{"/metadata"}, metaRoots...)
	var bad []string
	for _, op := range ops {
		hit := pathProtected(op.Path, extra, metaRoots...) ||
			len(findProtected(op.Path, op.Value, places, roots, 1)) > 0
		if !hit && op.Op != "add" {
			// remove/replace also touch whatever was there before.
			hit = len(findProtected(op.Path, lookup(live, op.Path), places, roots, 1)) > 0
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
// object sets. Its identity (name, namespace, kind) is naturally present, and
// its own metadata is checked separately.
func protectedInCreate(obj map[string]any, extra []string, metaRoots ...string) []string {
	spec := make(map[string]any, len(obj))
	for k, v := range obj {
		if k != "metadata" {
			spec[k] = v
		}
	}
	bad := findProtected("", spec, extra, metaRoots, maxReported)
	sort.Strings(bad)
	return bad
}

// findProtected returns up to limit protected paths below path, where value v
// is. Places are protected paths, labelRoots the metadata whose labels are
// protected; protected annotations are found in any metadata. It looks at
// each value once and builds a path only to report it, because the paths of
// an object can add up to far more than the object.
func findProtected(path string, v any, places, labelRoots []string, limit int) []string {
	var found []string
	for _, place := range places {
		if rest, ok := strings.CutPrefix(place, path+"/"); ok {
			if _, ok := find(v, splitPointer("/"+rest)); ok {
				found = append(found, place)
			}
		}
	}
	for _, root := range labelRoots {
		at := root + "/labels"
		rest, below := strings.CutPrefix(at, path+"/")
		if !below && at != path {
			continue
		}
		labels := v
		if below {
			labels, _ = find(v, splitPointer("/"+rest))
		}
		if m, ok := labels.(map[string]any); ok {
			for k := range m {
				if protectedLabel(k) {
					found = append(found, at+"/"+escapePointer(k))
				}
			}
		}
	}

	// where counts how much of metadata/annotations the path ends with.
	var scan func(at *step, where int, v any)
	scan = func(at *step, where int, v any) {
		switch t := v.(type) {
		case map[string]any:
			for k, e := range t {
				if len(found) >= limit {
					return
				}
				next := &step{up: at, key: k}
				switch {
				case where == 2 && protectedAnnotation(k):
					found = append(found, path+next.String())
				case where == 1 && k == "annotations":
					scan(next, 2, e)
				case k == "metadata":
					scan(next, 1, e)
				default:
					scan(next, 0, e)
				}
			}
		case []any:
			for i, e := range t {
				scan(&step{up: at, index: i, list: true}, 0, e)
			}
		}
	}
	where := 0
	if strings.HasSuffix(path, "/metadata") {
		where = 1
	} else if strings.HasSuffix(path, "/metadata/annotations") {
		where = 2
	}
	scan(nil, where, v)
	return found[:min(len(found), limit)]
}

// step is one step of a path, linked to the one before.
type step struct {
	up    *step
	key   string
	index int
	list  bool
}

func (s *step) String() string {
	if s == nil {
		return ""
	}
	if s.list {
		return s.up.String() + "/" + strconv.Itoa(s.index)
	}
	return s.up.String() + "/" + escapePointer(s.key)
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
