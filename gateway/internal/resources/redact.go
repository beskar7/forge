// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"regexp"
	"strings"
)

// escapedURLRE finds a URL whose slashes some JSON encoders wrote as "\/", or
// with more backslashes if the JSON was quoted again. slashRE matches one.
var (
	escapedURLRE = regexp.MustCompile(`:(\\+/\\*|/\\+)/`)
	slashRE      = regexp.MustCompile(`\\+/`)
)

// schemeRE finds where a URL starts.
var schemeRE = regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://`)

// imageRefRE matches a URL whose "@" introduces an image digest rather than
// ending credentials: https://registry:5000/node@sha256:...
var imageRefRE = regexp.MustCompile(`^(\[[0-9a-fA-F:.%]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?/[^@\s]*@sha(256|512):[0-9a-fA-F]+`)

// badPortRE matches an authority whose "port" is none: the start of a
// password with a character that ends the authority, such as "/" or " ".
var badPortRE = regexp.MustCompile(`^[^/?#\[\]:@\s"]*:[^/?#\s"]*[^0-9/?#\s"][^/?#\s"]*`)

// urlErrorRE matches the part of a URL Go's parser quotes in its errors,
// which for a password it cannot parse is the password.
var urlErrorRE = regexp.MustCompile(`(invalid port |invalid URL escape |invalid character )"(?:[^"\\]|\\.)*"`)

// bearerRE matches bearer tokens in free text, also with escaped slashes.
var bearerRE = regexp.MustCompile(`(?i)(bearer\s+)(?:[A-Za-z0-9\-._~+/]|\\+/)+=*`)

// basicRE matches an HTTP basic authorization header, in which the password
// is only encoded.
var basicRE = regexp.MustCompile(`(?i)(authorization[\\"']*\s*[:=]\s*[\\"'\[]*basic\s+)(?:[A-Za-z0-9+/]|\\+/)+=*`)

// authorityRE matches an authority without a path, and splitRE the word after
// it when that looks like the rest of credentials that contain white space or
// a quote.
var (
	authorityRE = regexp.MustCompile(`^[^/?#\s"]+$`)
	splitRE     = regexp.MustCompile(`^["\s]+[^\s"]*@`)
)

// maxPassword bounds the search for the "@" after a password that contains
// white space or quotes.
const maxPassword = 128

// SanitizeText removes URL userinfo and authorization values from free text
// such as event messages, condition messages and error strings. Passwords
// are often written into URLs without escaping, so it removes too much
// rather than too little.
func SanitizeText(s string) string {
	if s == "" {
		return s
	}
	s = sanitizeURLs(plainSlashes(s))
	s = urlErrorRE.ReplaceAllString(s, `${1}"[redacted]"`)
	s = bearerRE.ReplaceAllString(s, "${1}[redacted]")
	s = basicRE.ReplaceAllString(s, "${1}[redacted]")
	return s
}

// plainSlashes writes the slashes of a text without backslashes if it has a
// URL that they would hide.
func plainSlashes(s string) string {
	if !escapedURLRE.MatchString(s) {
		return s
	}
	return slashRE.ReplaceAllString(s, "/")
}

func sanitizeURLs(s string) string {
	starts := schemeRE.FindAllStringIndex(s, -1)
	if starts == nil {
		return s
	}
	var out strings.Builder
	out.WriteString(s[:starts[0][1]])
	for i, at := range starts {
		rest := s[at[1]:]
		if i+1 < len(starts) {
			rest = s[at[1]:starts[i+1][1]]
		}
		out.WriteString(sanitizeURL(rest))
	}
	return out.String()
}

// sanitizeURL gets the text after "://", up to and including the next one.
func sanitizeURL(s string) string {
	const marker = "[redacted]@"
	end := strings.IndexAny(s, " \t\r\n\"")
	if end < 0 {
		end = len(s)
	}
	if i := strings.LastIndexByte(s[:end], '@'); i >= 0 {
		if imageRefRE.MatchString(s[:end]) {
			return s
		}
		return marker + s[i+1:]
	}
	// Punctuation after a URL is not part of it.
	if bad := badPortRE.FindString(strings.TrimRight(s[:end], ":;,.)'")); bad != "" {
		near := s[:min(len(s), end+maxPassword)]
		if i := strings.LastIndexByte(near, '@'); i >= 0 {
			return marker + s[i+1:]
		}
		return "[redacted]" + s[len(bad):]
	}
	// https://admin:12 34@bmc: what looks like a port is half a password. A
	// colon is needed, or any address after a URL would count.
	if rest := splitRE.FindString(s[end:]); rest != "" && authorityRE.MatchString(s[:end]) &&
		(strings.Contains(strings.TrimRight(s[:end], ":"), ":") || strings.Contains(rest, ":")) {
		return marker + s[end+len(rest):]
	}
	return s
}

// redactedAnnotations hold HMAC bindings or retired secret-bearing values.
// They are replaced with a marker so their presence stays visible.
func redactAnnotation(key string) bool {
	if strings.HasPrefix(key, "infrastructure.cluster.x-k8s.io/") && strings.HasSuffix(key, "-binding") {
		return true
	}
	switch key {
	case "infrastructure.cluster.x-k8s.io/bootstrap-token",
		"infrastructure.cluster.x-k8s.io/boot-nonce",
		"infrastructure.cluster.x-k8s.io/bootstrap-url",
		"kubectl.kubernetes.io/last-applied-configuration":
		return true
	}
	return false
}

// reasonAnnotation reports whether an annotation holds the reason of a failure
// as the inspector sent it.
func reasonAnnotation(key string) bool {
	return key == "infrastructure.cluster.x-k8s.io/provision-failed-request" ||
		key == "infrastructure.cluster.x-k8s.io/clean-failed-request"
}

// RedactedValue replaces redacted annotation values.
const RedactedValue = "[redacted by forge]"

// Redact sanitizes an object before it leaves the gateway. It never returns
// Secret data: Secrets are not allowlisted, and any object of kind Secret
// that reaches this function has its data removed as defence in depth.
func Redact(obj map[string]any) {
	if obj["kind"] == "Secret" {
		delete(obj, "data")
		delete(obj, "stringData")
	}
	if md, ok := obj["metadata"].(map[string]any); ok {
		if ann, ok := md["annotations"].(map[string]any); ok {
			for k, v := range ann {
				if redactAnnotation(k) {
					ann[k] = RedactedValue
				} else if s, ok := v.(string); ok && reasonAnnotation(k) {
					ann[k] = SanitizeText(s)
				}
			}
		}
		delete(md, "managedFields")
	}
	// Events and conditions carry free text from controllers and webhooks.
	for _, k := range []string{"message", "note"} {
		if s, ok := obj[k].(string); ok {
			obj[k] = SanitizeText(s)
		}
	}
	if spec, ok := obj["spec"].(map[string]any); ok {
		redactInlineSecrets(spec)
	}
	if st, ok := obj["status"].(map[string]any); ok {
		sanitizeConditions(st)
		for _, k := range []string{"v1beta1", "v1beta2"} {
			if m, ok := st[k].(map[string]any); ok {
				sanitizeConditions(m)
			}
		}
		texts := []map[string]any{st}
		if dep, ok := st["deprecated"].(map[string]any); ok {
			for _, v := range dep {
				if m, ok := v.(map[string]any); ok {
					sanitizeConditions(m)
					texts = append(texts, m)
				}
			}
		}
		for _, k := range []string{"inspection", "cleaning", "inspectionReport"} { // Of a PhysicalHost.
			if m, ok := st[k].(map[string]any); ok {
				texts = append(texts, m)
			}
		}
		for _, m := range texts {
			for _, k := range []string{"failureMessage", "errorMessage", "message", "pciDevicesError"} {
				if s, ok := m[k].(string); ok {
					m[k] = SanitizeText(s)
				}
			}
		}
	}
}

// redactInlineSecrets hides inline credentials that bootstrap and control
// plane kinds may carry: KubeadmConfig-style files[].content (when not
// sourced from a Secret), users[].passwd, and the tokens and keys a node
// joins with. It walks nested specs so that templates and control plane specs
// are covered.
func redactInlineSecrets(v any) {
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			switch k {
			case "files":
				redactListField(e, "content")
			case "users":
				redactListField(e, "passwd")
			case "bootstrapTokens":
				redactListField(e, "token")
			case "bootstrapToken":
				redactListField([]any{e}, "token")
			case "tlsBootstrapToken", "certificateKey":
				if _, ok := e.(string); ok {
					t[k] = RedactedValue
				}
			case "kubeConfig":
				// Of a kubeconfig used for discovery; holds credentials or
				// the command that gets them.
				if m, ok := e.(map[string]any); ok && m["user"] != nil {
					m["user"] = RedactedValue
				}
			}
			redactInlineSecrets(e)
		}
	case []any:
		for _, e := range t {
			redactInlineSecrets(e)
		}
	}
}

func redactListField(v any, field string) {
	list, ok := v.([]any)
	if !ok {
		return
	}
	for _, e := range list {
		if m, ok := e.(map[string]any); ok {
			if _, ok := m[field].(string); ok {
				m[field] = RedactedValue
			}
		}
	}
}

func sanitizeConditions(st map[string]any) {
	conds, ok := st["conditions"].([]any)
	if !ok {
		return
	}
	for _, c := range conds {
		if m, ok := c.(map[string]any); ok {
			if s, ok := m["message"].(string); ok {
				m["message"] = SanitizeText(s)
			}
		}
	}
}
