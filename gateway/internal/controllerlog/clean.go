// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package controllerlog reads the log of a controller and removes from each
// line what must not leave the gateway (ADR-0027). It treats every line as
// hostile. The rules for secrets know forms, so they are not complete.
package controllerlog

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/beskar7/forge/gateway/internal/resources"
)

// redacted stands where a secret was.
const redacted = "[redacted]"

// terminalRE matches terminal sequences: control sequences, commands with a
// text such as a window title, and the short ones.
var terminalRE = regexp.MustCompile("(?:\x1b\\[|\u009b)[0-?]*[ -/]*[@-~]" +
	"|(?:\x1b[\\]PX^_]|[\u009d\u0090\u0098\u009e\u009f])[^\x07\x1b\u009c\n]*(?:\x07|\x1b\\\\|\u009c)" +
	"|\x1b[ -/]*[0-~]")

// harmless removes what a terminal or a browser would act on or not show, so
// that nothing can hide a secret from the rules or change how text reads.
func harmless(s string) string {
	if plainASCII(s) {
		return s
	}
	// Joining what stands around a removed part can make a new sequence.
	// What is left of one after a few rounds loses its control characters.
	for range 4 {
		t := terminalRE.ReplaceAllString(s, "")
		if t == s {
			break
		}
		s = t
	}
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\n', r == '\t':
			return r
		case r == '\u2028', r == '\u2029', r == '\u0085':
			return '\n'
		case r == utf8.RuneError, unicode.IsControl(r),
			unicode.In(r, unicode.Cf, unicode.Co, unicode.Variation_Selector, unicode.Noncharacter_Code_Point, unicode.Other_Default_Ignorable_Code_Point):
			return -1
		case unicode.Is(unicode.Zs, r):
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, ""))
}

func plainASCII(s string) bool {
	for i := range len(s) {
		if c := s[i]; c != '\n' && c != '\t' && (c < ' ' || c > '~') {
			return false
		}
	}
	return true
}

// secretWords are the words in a name that say its value is a secret.
const secretWords = `pass[-_. ]?word|passwd|pwd|pass[-_. ]?phrase|credential|token|nonce|(?:api|access|secret|private|certificate|encryption)[-_. ]?key|client[-_. ]?secret|cookie|authorization` //nolint:gosec // words, no credentials

// gap is one space or line break, plain or escaped.
const gap = `(?:\s|\\+[nrt])`

var (
	secretNameRE = regexp.MustCompile(`(?i)` + secretWords)
	// secretPairRE matches a name with one of these words, up to its value:
	// name=value, name: value, "name":"value" however often it was quoted,
	// name[index]=value, --name value, and a name and its value as fields of
	// their own, as Kubernetes writes environment variables. Between them may
	// be line breaks, also written as \n.
	secretPairRE = regexp.MustCompile(`(?i)(?:--[a-z0-9_.-]*(?:` + secretWords + `)[a-z0-9_.-]*(?:` + gap + `*=` + gap + `*|` + gap + `+)` +
		`|\bname[\\"']*\s*[:=]\s*[\\"']*[a-z0-9_.-]*(?:` + secretWords + `)[a-z0-9_.-]*[\\"']*(?:[,;]|` + gap + `)` + gap + `*[\\"']*value[\\"']*\s*[:=]\s*` +
		`|[a-z0-9_.-]*(?:` + secretWords + `)[a-z0-9_.-]*(?:\[[^\[\]\s]{0,64}\])?[\\"'` + "`" + `\])}]*\s*(?::=|=>|[:=]|%3a|%3d)` + gap + `*(?:[|>][-+0-9]*` + gap + `+)?)`)
	// wholeLineRE is for names whose value has several words.
	wholeLineRE = regexp.MustCompile(`(?i)cookie|authorization`)
	numberRE    = regexp.MustCompile(`^-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?$`)

	urlRE = regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"<>?#]*([?#][^\s"<>]*)`)
	// quotedURLRE is for a URL in quotes, which can have spaces in it.
	quotedURLRE = regexp.MustCompile(`"[a-zA-Z][a-zA-Z0-9+.-]*://[^"?#\n]*[?#][^"\n]*`)
	jwtRE       = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)*`)
	// pemRE matches PEM that was encoded in base64, as in a kubeconfig.
	pemRE    = regexp.MustCompile(`LS0tLS1CRUdJTi[A-Za-z0-9+/_-]*={0,2}`)
	hexKeyRE = regexp.MustCompile(`(?i)(?:hmac-)?(?:sha(?:256|512)[:-])?[0-9a-f]{64,}`)

	keyBeginRE = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----`)
	keyEndRE   = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----`)
	// base64RE matches a line that is only a long run of base64.
	base64RE = regexp.MustCompile(`^\s*[A-Za-z0-9+/_-]{40,}={0,2}\s*$`)
	// keyPartRE matches a line that can stand within a key.
	keyPartRE = regexp.MustCompile(`^\s*(?:[A-Za-z0-9+/_-]*={0,2}|=[A-Za-z0-9+/]{4}|(?:Proc-Type|DEK-Info|Version|Comment): .*)\s*$`)
)

// secretName reports whether a field of this name holds a secret.
func secretName(name string) bool {
	return hasAny(strings.ToLower(name), wordParts...) && secretNameRE.MatchString(name)
}

// wordParts are in every match of secretWords, in small letters.
var wordParts = []string{"pass", "pwd", "credential", "token", "nonce", "key", "secret", "cookie", "authorization"}

func hasAny(s string, parts ...string) bool {
	for _, p := range parts {
		if strings.Contains(s, p) {
			return true
		}
	}
	return false
}

// clean makes a text harmless and removes the secrets it knows. inKey and the
// result say whether a private key goes on from the line before, and into the
// next one.
func clean(s string, inKey bool) (string, bool) {
	s, inKey = withoutKeys(harmless(s), inKey)
	return withoutSecrets(s), inKey
}

// withoutKeys removes private keys and lines of base64. A key that begins
// hides what follows as long as that looks like part of a key: a begin that
// somebody made up must not hide other lines.
func withoutKeys(s string, inKey bool) (string, bool) {
	if !inKey && !strings.Contains(s, "-----BEGIN ") && len(s) < 40 {
		return s, false
	}
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		var out strings.Builder
		if inKey {
			switch end := keyEndRE.FindStringIndex(l); {
			case end != nil && onlyKey(l[:end[0]]):
				out.WriteString(redacted)
				l, inKey = l[end[1]:], false
			case keyPartRE.MatchString(l):
				lines[i] = redacted
				continue
			default:
				inKey = false
			}
		}
		for {
			begin := keyBeginRE.FindStringIndex(l)
			if begin == nil {
				break
			}
			out.WriteString(l[:begin[0]] + redacted)
			l = l[begin[1]:]
			end := keyEndRE.FindStringIndex(l)
			if end == nil {
				// What follows in the line goes, whatever it is: line breaks
				// may be written in many ways.
				l, inKey = "", true
				break
			}
			l = l[end[1]:]
		}
		if base64RE.MatchString(l) && looksEncoded(l) {
			l, inKey = redacted, true
		}
		out.WriteString(l)
		lines[i] = out.String()
	}
	return strings.Join(lines, "\n"), inKey
}

// looksEncoded tells base64 from a name, a path, a line of dashes or one long
// word. So long a run of base64 has all kinds of characters, few slashes, and
// the signs of one alphabet only: "+" and "/", or "-" and "_".
func looksEncoded(s string) bool {
	s = strings.TrimSpace(s)
	if strings.ContainsAny(s, "+/") && strings.ContainsAny(s, "-_") {
		return false
	}
	if s[0] == '/' && strings.Count(s, "/")*16 >= len(s) {
		return false
	}
	kinds := 0
	for _, set := range []string{"ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789"} {
		if strings.ContainsAny(s, set) {
			kinds++
		}
	}
	return kinds == 3
}

func onlyKey(s string) bool { return keyPartRE.MatchString(s) }

// Each pattern runs only on a text that has what it cannot match without:
// most have nothing, and the patterns are slow.
func withoutSecrets(s string) string {
	lower := strings.ToLower(s)
	// "\\" for URLs with escaped slashes, "invalid" for the errors of Go's URL
	// parser.
	if hasAny(lower, "://", "\\", "bearer", "basic", "invalid") {
		s = resources.SanitizeText(s)
	}
	if strings.Contains(s, "://") {
		s = quotedURLRE.ReplaceAllStringFunc(s, withoutQuery)
		s = urlRE.ReplaceAllStringFunc(s, withoutQuery)
	}
	if hasAny(lower, wordParts...) {
		s = withoutPairs(s)
	}
	if strings.Contains(s, "LS0t") {
		s = pemRE.ReplaceAllString(s, redacted)
	}
	if strings.Contains(s, "eyJ") {
		s = jwtRE.ReplaceAllString(s, redacted)
	}
	s = withoutBootstrapTokens(s)
	if !longHex(s) {
		return s
	}
	return hexKeyRE.ReplaceAllStringFunc(s, func(h string) string {
		if l := strings.ToLower(h); strings.HasPrefix(l, "sha") {
			return h // The digest of an image.
		}
		return redacted
	})
}

func withoutQuery(url string) string {
	escapes := len(url) - len(strings.TrimRight(url, `\`)) // of a quote behind it
	return url[:strings.IndexAny(url, "?#")+1] + redacted + url[len(url)-escapes:]
}

func longHex(s string) bool {
	run := 0
	for i := range len(s) {
		if c := s[i]; c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' {
			if run++; run == 64 {
				return true
			}
		} else {
			run = 0
		}
	}
	return false
}

// withoutBootstrapTokens removes kubeadm's bootstrap tokens: six characters,
// a dot and sixteen, of small letters and digits.
func withoutBootstrapTokens(s string) string {
	var out strings.Builder
	from := 0
	for at := 0; ; {
		i := strings.IndexByte(s[at:], '.')
		if i < 0 {
			break
		}
		dot := at + i
		at = dot + 1
		start, end := dot-6, dot+17
		if start < from || end > len(s) || !lowerWord(s[start:dot]) || !lowerWord(s[dot+1:end]) ||
			(start > 0 && letterOrDigit(s[start-1])) || (end < len(s) && letterOrDigit(s[end])) {
			continue
		}
		out.WriteString(s[from:start] + redacted)
		from, at = end, end
	}
	if from == 0 {
		return s
	}
	return out.String() + s[from:]
}

func lowerWord(s string) bool {
	for i := range len(s) {
		if c := s[i]; (c < 'a' || c > 'z') && (c < '0' || c > '9') {
			return false
		}
	}
	return true
}

func letterOrDigit(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

// withoutPairs removes the values of names that say they are secret.
func withoutPairs(s string) string {
	var out strings.Builder
	for {
		m := secretPairRE.FindStringIndex(s)
		if m == nil {
			out.WriteString(s)
			return out.String()
		}
		name := s[m[0]:m[1]]
		out.WriteString(s[:m[1]])
		s = s[m[1]:]
		n := valueEnd(s)
		if wholeLineRE.MatchString(name) {
			if e := strings.IndexByte(s, '\n'); e >= 0 {
				n = max(n, e)
			} else {
				n = len(s)
			}
		}
		if n == 0 {
			continue
		}
		v := strings.TrimRight(s[:n], `,;)]}\"'`)
		if v == "true" || v == "false" || (numberRE.MatchString(v) && measured(name)) {
			out.WriteString(s[:n])
		} else {
			out.WriteString(redacted)
		}
		s = s[n:]
	}
}

// measures are the words that say a number is a count, a time or a duration.
var measures = map[string]bool{
	"count": true, "total": true, "time": true, "timestamp": true, "duration": true, "seconds": true, "millis": true,
	"expires": true, "expiry": true, "expiration": true, "ttl": true, "age": true,
}

var wordRE = regexp.MustCompile(`[A-Z]?[a-z]+|[A-Z]+|[0-9]+`)

// measured reports whether a name says that its value is a number of
// something, as in tokenTTL or token_expires_at. The word must follow the one
// for the secret: a timeToken is a token. A password is never a measure.
func measured(name string) bool {
	secrets := secretNameRE.FindAllStringIndex(name, -1)
	if len(secrets) == 0 {
		return false
	}
	for _, m := range secrets {
		if name[m[0]] == 'p' && !strings.HasPrefix(name[m[0]:], "private") || name[m[0]] == 'P' {
			return false
		}
	}
	for _, w := range wordRE.FindAllString(name[secrets[len(secrets)-1][1]:], -1) {
		if measures[strings.ToLower(w)] {
			return true
		}
	}
	return false
}

// valueEnd returns where the value at the start of s ends. In doubt it takes
// too much.
func valueEnd(s string) int {
	if s == "" {
		return 0
	}
	n := 0
	for n < len(s) && s[n] == '\\' {
		n++
	}
	switch {
	case n < len(s) && strings.IndexByte("\"'`", s[n]) >= 0:
		// Ends at the same quote behind as many backslashes: quotes within
		// the value have more.
		quote := s[n]
		end := closing(s[n+1:], quote, n)
		if end < 0 {
			return len(s)
		}
		n += 1 + end
	default:
		if n = bracketsEnd(s); n < 0 {
			return len(s)
		}
	}
	// The rest of the word belongs to it, unless something closes here.
	if n > 0 && n < len(s) && strings.IndexByte(",;)]}\\\"'&", s[n]) >= 0 {
		return n
	}
	if i := strings.IndexAny(s[n:], " \t\n"); i >= 0 {
		return n + i
	}
	return len(s)
}

// bracketsEnd returns where a list or an object at the start of s ends, also
// as Go prints them: &{…}, map[…], main.T{…}, []uint8{…}, where
// JSON may have written the "&" as an escape. It returns 0 if s
// begins with neither, and -1 if the end is missing.
func bracketsEnd(s string) int {
	end := 0
	for n := 0; ; {
		for n < len(s) && (letterOrDigit(s[n]) || strings.IndexByte(`_.*&/\`, s[n]) >= 0) {
			n++
		}
		// The two types with a space in them: interface {} and struct { … }.
		if strings.HasPrefix(s[n:], " {") && (strings.HasSuffix(s[:n], "interface") || strings.HasSuffix(s[:n], "struct")) {
			n++
		}
		if n == len(s) || strings.IndexByte("{[(", s[n]) < 0 {
			return end
		}
		// The brackets still to come. Others within do not close anything.
		var open []byte
		for {
			if n == len(s) {
				return -1
			}
			switch c := s[n]; c {
			case '{', '[':
				open = append(open, c+2)
			case '(':
				open = append(open, ')')
			case '}', ']', ')':
				if open[len(open)-1] == c {
					open = open[:len(open)-1]
				}
			case '"':
				escapes := 0
				for n-escapes > 0 && s[n-escapes-1] == '\\' {
					escapes++
				}
				q := closing(s[n+1:], '"', escapes)
				if q < 0 {
					return -1
				}
				n += q
			}
			n++
			if len(open) == 0 {
				break
			}
		}
		end = n
	}
}

// closing finds the quote that ends a value opened behind escapes
// backslashes, and returns the position after it, or -1.
func closing(s string, quote byte, escapes int) int {
	back := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			back++
			continue
		case quote:
			if quote == '\'' && back == 0 && i+1 < len(s) && s[i+1] == quote {
				i++ // Two of them stand for one, as in YAML.
			} else if back == escapes {
				return i + 1
			}
		}
		back = 0
	}
	return -1
}
