// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package controllerlog

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	// maxRaw is how much of a line is read.
	maxRaw = 64 << 10
	// maxShown is how much of a cleaned line is sent.
	maxShown = 8 << 10
	// Limits on a line in JSON.
	maxDepth  = 8
	maxFields = 200
	// maxNesting is more than any real line has. A deeper one is not taken
	// apart, but cleaned as text.
	maxNesting = 100
	// nearCut is how far before a cut a URL or a key may begin that is only
	// known by what follows.
	nearCut = 256
)

// A cleaner cleans the lines of one answer in their order.
type cleaner struct {
	started bool
	inKey   bool
	failed  int32
}

var (
	klogRE = regexp.MustCompile(`^([IWEF])[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]+ +[0-9]+ [^ \]]+:[0-9]+\]`)
	// crashRE matches how the messages of a Go program that ends begin.
	crashRE = regexp.MustCompile(`^(?:panic: |fatal error: |runtime: |unexpected fault address |SIG[A-Z]+: |goroutine [0-9]+ \[)`)
)

var klogLevels = map[string]string{"I": "info", "W": "warn", "E": "error", "F": "fatal"}

// line cleans one line as the node sent it, with a timestamp in front. cut
// says that the end is missing. It returns nil for a line that could not be
// cleaned.
func (c *cleaner) line(raw []byte, cut bool) (out *forgev1.LogLine) {
	defer func() {
		// Without a word of it: the reason could quote the line.
		if recover() != nil {
			c.failed++
			out = nil
		}
	}()
	stamp, text, ok := timestamp(raw)
	if !ok {
		// The node writes its own errors without one. They name files,
		// containers and addresses.
		return &forgev1.LogLine{Kind: forgev1.LogLine_KIND_NODE}
	}
	first := !c.started
	c.started = true
	if fields, complete, ok := parse(text, cut); ok {
		if first && !complete {
			return &forgev1.LogLine{Kind: forgev1.LogLine_KIND_FRAGMENT, Time: stamp}
		}
		c.inKey = false
		out = fromFields(fields)
		out.Shortened = out.Shortened || cut || !complete
	} else {
		if cut {
			text = beforeCut(text)
		}
		message, inKey := clean(string(text), c.inKey)
		c.inKey = inKey
		if first && !klogRE.MatchString(message) && !crashRE.MatchString(message) {
			return &forgev1.LogLine{Kind: forgev1.LogLine_KIND_FRAGMENT, Time: stamp}
		}
		out = &forgev1.LogLine{Message: message, Shortened: cut}
		if m := klogRE.FindStringSubmatch(message); m != nil {
			out.Level = klogLevels[m[1]]
		}
	}
	out.Kind, out.Time = forgev1.LogLine_KIND_LINE, stamp
	shorten(out)
	return out
}

// timestamp takes the time off a line. It is written anew, so that nothing
// else gets through as one.
func timestamp(raw []byte) (stamp string, text []byte, ok bool) {
	head, text, _ := bytes.Cut(raw, []byte(" "))
	if len(head) > 40 {
		return "", nil, false
	}
	t, err := time.Parse(time.RFC3339Nano, string(head))
	if err != nil {
		return "", nil, false
	}
	return t.UTC().Format("2006-01-02T15:04:05.000000000Z"), text, true
}

// beforeCut drops what a cut could have made unrecognisable: a URL or a key
// that begins shortly before it, and the last word.
func beforeCut(b []byte) []byte {
	from := max(0, len(b)-nearCut)
	for _, mark := range []string{"://", "-----"} {
		if i := bytes.Index(b[from:], []byte(mark)); i >= 0 {
			b = b[:from+i]
		}
	}
	return b[:max(bytes.LastIndexAny(b, " \t"), 0)]
}

type field struct {
	name  string
	value any // string, bool, json.Number, nil, object or []any
}

type object []field

// dropped stands for what was beyond a limit.
type dropped struct{}

// parse takes a line apart that is a JSON object. A field that occurs twice
// is kept twice, because which of them a reader sees is up to the reader. ok
// is false for any other line. complete is false when only its first fields
// could be read, which is acceptable only when it was cut.
func parse(text []byte, cut bool) (o object, complete, ok bool) {
	text = bytes.TrimLeft(text, " \t")
	if len(text) == 0 || text[0] != '{' {
		return nil, false, false
	}
	p := parser{d: json.NewDecoder(bytes.NewReader(text))}
	p.d.UseNumber()
	_, _ = p.d.Token() // the brace
	o, err := p.object(1)
	if err == nil {
		// Nothing but one object.
		if rest := text[p.d.InputOffset():]; len(bytes.TrimSpace(rest)) == 0 {
			return o, true, true
		}
		return nil, false, false
	}
	if !cut || !errors.Is(err, errEnd) || len(o) == 0 {
		return nil, false, false
	}
	return o, false, true
}

// errEnd: the text ended within the object.
var errEnd = errors.New("end")

type parser struct {
	d      *json.Decoder
	fields int
}

func (p *parser) token() (json.Token, error) {
	t, err := p.d.Token()
	if err != nil {
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) && !strings.Contains(syntax.Error(), "unexpected end") {
			return nil, err
		}
		return nil, errEnd
	}
	return t, nil
}

// object reads the fields of an object whose brace was read. With an error it
// returns those that are certainly complete.
func (p *parser) object(depth int) (object, error) {
	var out object
	for {
		t, err := p.token()
		if err != nil {
			// The last value may be the beginning of a longer number.
			return out[:max(len(out)-1, 0)], err
		}
		if t == json.Delim('}') {
			return out, nil
		}
		name, ok := t.(string)
		if !ok {
			return nil, errors.New("not a name")
		}
		v, err := p.value(depth)
		if err != nil {
			return out, err
		}
		p.fields++
		switch {
		case p.fields < maxFields:
			out = append(out, field{name, v})
		case p.fields == maxFields:
			out = append(out, field{"", dropped{}})
		}
	}
}

func (p *parser) value(depth int) (any, error) {
	if depth > maxNesting {
		return nil, errors.New("too deep")
	}
	t, err := p.token()
	if err != nil {
		return nil, err
	}
	switch t {
	case json.Delim('{'):
		o, err := p.object(depth + 1)
		if depth >= maxDepth {
			return dropped{}, err
		}
		return o, err
	case json.Delim('['):
		var list []any
		for {
			if !p.d.More() {
				if t, err := p.token(); err != nil || t != json.Delim(']') {
					return nil, errEnd
				}
				break
			}
			v, err := p.value(depth + 1)
			if err != nil {
				return nil, err
			}
			p.fields++
			switch {
			case p.fields < maxFields:
				list = append(list, v)
			case p.fields == maxFields:
				list = append(list, dropped{})
			}
		}
		if depth >= maxDepth {
			return dropped{}, nil
		}
		return list, nil
	}
	return t, nil
}

// levels are written as they are; anything else could be text in disguise.
var levelRE = regexp.MustCompile(`^[A-Za-z]{1,12}(?:\([-0-9]{1,4}\))?$`)

func fromFields(o object) *forgev1.LogLine {
	out := &forgev1.LogLine{}
	var level, message, ts bool
	for _, f := range withoutNamedValue(o) {
		if _, ok := f.value.(dropped); ok && f.name == "" {
			out.Shortened = true
			continue
		}
		s, isText := f.value.(string)
		switch {
		case !level && f.name == "level" && isText && levelRE.MatchString(s):
			out.Level, level = strings.ToLower(s), true
			continue
		case !message && (f.name == "msg" || f.name == "message") && isText:
			out.Message, _ = clean(s, false)
			message = true
			continue
		case !ts && f.name == "ts" && isTime(f.value):
			ts = true // The line has the time of the container runtime.
			continue
		}
		name, value, whole := cleanField(f)
		out.Shortened = out.Shortened || !whole
		if s, ok := value.(string); ok {
			out.Fields = append(out.Fields, &forgev1.LogField{Name: name, Value: s})
			continue
		}
		var b bytes.Buffer
		write(&b, value)
		out.Fields = append(out.Fields, &forgev1.LogField{Name: name, Value: b.String()})
	}
	return out
}

func isTime(v any) bool {
	switch t := v.(type) {
	case json.Number:
		return true
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.000Z0700"} {
			if _, err := time.Parse(layout, t); err == nil {
				return true
			}
		}
	}
	return false
}

// cleanField cleans the name of a field and its value. whole is false when
// something was dropped.
func cleanField(f field) (name string, value any, whole bool) {
	plain := harmless(f.name)
	name, _ = clean(f.name, false)
	if secretName(plain) {
		switch v := f.value.(type) {
		case bool:
			return name, v, true
		case json.Number:
			if measured(plain) {
				return name, v, true
			}
		}
		return name, redacted, true
	}
	value, whole = cleanValue(f.value)
	return name, value, whole
}

// withoutNamedValue removes the value from an object that has a name and a
// value as fields, as an environment variable, if the name is a secret's.
func withoutNamedValue(o object) object {
	secret := false
	for _, f := range o {
		s, ok := f.value.(string)
		secret = secret || ok && strings.EqualFold(harmless(f.name), "name") && secretName(harmless(s))
	}
	if !secret {
		return o
	}
	out := append(object(nil), o...)
	for i := range out {
		if strings.EqualFold(harmless(out[i].name), "value") {
			out[i].value = redacted
		}
	}
	return out
}

func cleanValue(v any) (any, bool) {
	whole := true
	switch t := v.(type) {
	case string:
		s, _ := clean(t, false)
		return s, true
	case json.Number:
		// A long one can be a key in disguise.
		s, _ := clean(t.String(), false)
		if s != t.String() {
			return s, true
		}
		return t, true
	case object:
		out := make(object, 0, len(t))
		t = withoutNamedValue(t)
		for _, f := range t {
			if _, ok := f.value.(dropped); ok && f.name == "" {
				whole = false
				continue
			}
			name, value, w := cleanField(f)
			whole = whole && w
			out = append(out, field{name, value})
		}
		return out, whole
	case []any:
		out := make([]any, 0, len(t))
		for _, e := range t {
			value, w := cleanValue(e)
			whole = whole && w
			out = append(out, value)
		}
		return out, whole
	case dropped:
		return "…", false
	}
	return v, true
}

// write writes a cleaned value as JSON, without the escapes that
// encoding/json adds for HTML.
func write(b *bytes.Buffer, v any) {
	switch t := v.(type) {
	case object:
		b.WriteByte('{')
		for i, f := range t {
			if i > 0 {
				b.WriteByte(',')
			}
			write(b, f.name)
			b.WriteByte(':')
			write(b, f.value)
		}
		b.WriteByte('}')
	case []any:
		b.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				b.WriteByte(',')
			}
			write(b, e)
		}
		b.WriteByte(']')
	case json.Number:
		b.WriteString(t.String())
	default:
		e := json.NewEncoder(b)
		e.SetEscapeHTML(false)
		if e.Encode(t) == nil {
			b.Truncate(b.Len() - 1) // the line break
		}
	}
}

// shorten writes line breaks as \n, so that a value cannot pretend to be a
// line of its own, and brings the line to maxShown.
func shorten(l *forgev1.LogLine) {
	left := maxShown
	take := func(s string) string {
		s = strings.ReplaceAll(s, "\n", `\n`)
		if len(s) > left {
			s = cutText(s, left) + "…"
			l.Shortened = true
			left = 0
			return s
		}
		left -= len(s)
		return s
	}
	l.Message = take(l.Message)
	for i, f := range l.Fields {
		if left == 0 {
			l.Fields, l.Shortened = l.Fields[:i], true
			return
		}
		f.Name, f.Value = take(f.Name), take(f.Value)
	}
}

func cutText(s string, n int) string {
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// size is what a line counts against the limit of an answer.
func size(l *forgev1.LogLine) int {
	n := len(l.Time) + len(l.Level) + len(l.Message) + 16
	for _, f := range l.Fields {
		n += len(f.Name) + len(f.Value) + 8
	}
	return n
}
