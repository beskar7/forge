// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"regexp"
	"strings"
)

// userinfoRE matches credentials embedded in URLs (scheme://user:pass@host).
var userinfoRE = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s@:]+(:[^/\s@]*)?@`)

// looseUserinfoRE also finds passwords written into a URL without escaping,
// which may contain "/", "@" or ":". It takes everything up to the last "@".
var looseUserinfoRE = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s@:"]*:([^\s"]*)@`)

// portPathRE matches what follows host: in an ordinary URL with a port, as in
// https://registry:5000/image@sha256:..., which is not a password.
var portPathRE = regexp.MustCompile(`^[0-9]{1,5}/`)

// bearerRE matches bearer tokens in free text.
var bearerRE = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9\-._~+/]+=*`)

// basicRE matches an HTTP basic authorization header, in which the password
// is only encoded.
var basicRE = regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["'\[]*basic\s+)[A-Za-z0-9+/]+=*`)

// SanitizeText removes URL userinfo and authorization values from free text such as
// event messages, condition messages and error strings.
func SanitizeText(s string) string {
	if s == "" {
		return s
	}
	s = looseUserinfoRE.ReplaceAllStringFunc(s, func(m string) string {
		g := looseUserinfoRE.FindStringSubmatch(m)
		if portPathRE.MatchString(g[2]) {
			return m
		}
		return g[1] + "[redacted]@"
	})
	s = userinfoRE.ReplaceAllString(s, "${1}[redacted]@")
	s = bearerRE.ReplaceAllString(s, "${1}[redacted]")
	s = basicRE.ReplaceAllString(s, "${1}[redacted]")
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
			for k := range ann {
				if redactAnnotation(k) {
					ann[k] = RedactedValue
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
		if v1, ok := st["v1beta1"].(map[string]any); ok {
			sanitizeConditions(v1)
		}
		if dep, ok := st["deprecated"].(map[string]any); ok {
			for _, v := range dep {
				if m, ok := v.(map[string]any); ok {
					sanitizeConditions(m)
				}
			}
		}
		for _, k := range []string{"failureMessage", "errorMessage", "message"} {
			if s, ok := st[k].(string); ok {
				st[k] = SanitizeText(s)
			}
		}
	}
}

// redactInlineSecrets hides inline credentials that bootstrap and control
// plane kinds may carry: KubeadmConfig-style files[].content (when not
// sourced from a Secret) and users[].passwd. It walks nested specs so that
// templates and control plane specs are covered.
func redactInlineSecrets(v any) {
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			switch k {
			case "files":
				redactListField(e, "content")
			case "users":
				redactListField(e, "passwd")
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
