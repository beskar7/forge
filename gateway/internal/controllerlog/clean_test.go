// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package controllerlog

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const stamp = "2026-12-30T10:11:12.000000009Z "

// all is everything of a line that is sent.
func all(l *forgev1.LogLine) string {
	if l == nil {
		return ""
	}
	return l.String()
}

// cleanLines cleans lines behind one that takes the place of the first.
func cleanLines(lines ...string) []*forgev1.LogLine {
	c := &cleaner{}
	c.line([]byte(stamp+"{}"), false)
	var out []*forgev1.LogLine
	for _, l := range lines {
		out = append(out, c.line([]byte(stamp+l), false))
	}
	return out
}

func jsonLine(t *testing.T, fields ...any) string {
	t.Helper()
	var b strings.Builder
	b.WriteString(`{"level":"info","msg":"x"`)
	for i := 0; i < len(fields); i += 2 {
		k, _ := json.Marshal(fields[i])
		v, err := json.Marshal(fields[i+1])
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&b, ",%s:%s", k, v)
	}
	return b.String() + "}"
}

// Made here, so that no scanner takes them for real ones.
var (
	hexKey = hex.EncodeToString([]byte("no real key, thirty-two bytes ok"))
	jwt    = b64(`{"alg":"RS256"}`) + "." + b64(`{"sub":"secret"}`) + "." + b64("signature-part")
)

const pemEnd = "PRIVATE KEY-----"

func b64(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }

// Texts with a secret in them. Every one must be gone, however it was logged.
var secretTexts = []struct{ text, secret string }{
	{"dial https://root:hunter2@bmc.example/redfish", "hunter2"},
	{"get https://images.example/node.raw?X-Amz-Signature=hunter2abc&x=1 failed", "hunter2abc"},
	{"get https://images.example/node.raw#hunter2abc failed", "hunter2abc"},
	{"Authorization: Bearer hunter2.abc", "hunter2"},
	{"authorization: Basic cm9vdDpodW50ZXIy", "cm9vdDpodW50ZXIy"},
	{"Authorization: Digest username=root, response=hunter2", "hunter2"},
	{"Cookie: a=b; session=hunter2", "hunter2"},
	{"X-Auth-Token: hunter2", "hunter2"},
	{"password=hunter2", "hunter2"},
	{"password = hunter2 next", "hunter2"},
	{"password: hunter2", "hunter2"},
	{"password:\n  hunter2", "hunter2"},
	{"password: |\n  hunter2", "hunter2"},
	{`password="hunt er2"`, "er2"},
	{`password='hunt er2'`, "er2"},
	{`password="hunt\"er2 x"`, "er2"},
	{`password=[ab]hunter2`, "hunter2"},
	{"Password: hunter2", "hunter2"},
	{"passphrase=hunter2", "hunter2"},
	{"user_passwd=hunter2", "hunter2"},
	{"api key: hunter2", "hunter2"},
	{"api_key=hunter2", "hunter2"},
	{"AWS_SECRET_ACCESS_KEY=hunter2", "hunter2"},
	{"clientSecret=hunter2", "hunter2"},
	{"client_secret=hunter2&grant=x", "hunter2"},
	{"boot-nonce=hunter2", "hunter2"},
	{"password%3Dhunter2", "hunter2"},
	{"{Username:root Password:hunter2}", "hunter2"},
	{"map[password:[hunter2 b]]", "hunter2"},
	{"map[password:[104 117] user:x]", "117"},
	{"run --token hunter2 --x", "hunter2"},
	{"run --password=hunter2", "hunter2"},
	{`body {"Password":"hunter2","UserName":"root"}`, "hunter2"},
	{`body {"Password": {"a":"}","b":"hunter2"}}`, "hunter2"},
	{`body {"Credentials": ["a]","hunter2"]}`, "hunter2"},
	{`body {\"Password\":\"hunter2\",\"x\":1}`, "hunter2"},
	{`body {\\\"Password\\\":\\\"hun\\\\\\\"ter2 z\\\"}`, "ter2"},
	{`body {"token":123456,"x":1}`, "123456"},
	{"{Address:x Credentials:&{User:root Pin:hunter2} Z:1}", "hunter2"},
	{"{Credentials:map[user:root pin:hunter2] Z:1}", "hunter2"},
	{`Credentials:main.Creds{User:"root", Pin:"hunter2"} z`, "hunter2"},
	{`Credentials:(*main.Creds){User:a) Pin:hunter2} z`, "hunter2"},
	{"Password:[]byte{0x68, 0x75, 0x6e}", "0x6e"},
	{"Token:[]uint8{0x68, 0x75, 0x6e} z", "0x6e"},
	{`Credentials:map[string]interface {}{"user":"root", "pin":"hunter2"} z`, "hunter2"},
	{`Credentials:[]interface {}{"root", "hunter2"} z`, "hunter2"},
	{`Credentials:struct { Pin string }{Pin:"hunter2"} z`, "hunter2"},
	{`- name: BMC_PASSWORD\n  value: hunter2\n`, "hunter2"},
	{"- name: BMC_PASSWORD\n  value: hunter2\n", "hunter2"},
	{"password[bmc]=hunter2", "hunter2"},
	{"Password[0]: hunter2", "hunter2"},
	{"password='it''s hunter2'", "hunter2"},
	{"pwd=hunter2", "hunter2"},
	{`env {"name":"BMC_PASSWORD","value":"hunter2"}`, "hunter2"},
	{"{Name:BMC_PASSWORD Value:hunter2 ValueFrom:nil}", "hunter2"},
	{"total.password=12345678", "12345678"},
	{"password_time=12345678", "12345678"},
	{"timeToken=12345678", "12345678"},
	{`get "https://images.example/a b.raw?sig=hunter2abc&x=1" failed`, "hunter2abc"},
	{"client-key-data: LS0tLS1CRUdJTiBSU0Ehunter2", "hunter2"},
	{"data LS0tLS1CRUdJTiBSU0Ehunter2", "hunter2"},
	{"jwt " + jwt, "eyJzdWIi"},
	{"joined with abcdef.0123456789abcdef now", "0123456789abcdef"},
	{"a=abcdef.0123456789abcdef,b_ghijkl.0123456789abcdeX_ghijkl.1123456789abcdef", "1123456789abcdef"},
	{"key " + hexKey, hexKey[:40]},
	{"key_" + hexKey + "_x", hexKey[:40]},
	{"binding hmac-sha256:" + hexKey, hexKey[:40]},
	{"-----BEGIN RSA " + pemEnd + "\nMIIhunter2\n-----END RSA " + pemEnd, "hunter2"},
	{"-----BEGIN " + pemEnd + `\nMIIhunter2\n-----END ` + pemEnd, "hunter2"},
	{"-----BEGIN OPENSSH PRIVATE KEY-----\nMIIhunter2", "hunter2"},
}

func TestSecretsAreRemoved(t *testing.T) {
	for _, tc := range secretTexts {
		quoted, _ := json.Marshal(tc.text)
		twice, _ := json.Marshal(string(quoted))
		noise := func(sep string) string {
			i := strings.Index(tc.text, tc.secret) + len(tc.secret)/2
			// Also inside the word that marks it.
			return tc.text[:2] + sep + tc.text[2:i] + sep + tc.text[i:]
		}
		forms := map[string]string{
			"message":           `{"msg":` + string(quoted) + `}`,
			"field":             `{"msg":"x","error":` + string(quoted) + `}`,
			"nested":            `{"msg":"x","a":[{"b":` + string(quoted) + `}]}`,
			"JSON in JSON":      `{"msg":` + string(twice) + `}`,
			"name of a field":   `{"msg":"x",` + string(quoted) + `:1}`,
			"JSON with a tail":  `{"msg":` + string(quoted) + `} tail`,
			"colour inside":     `{"msg":` + mustJSON(noise("\x1b[31m")) + `}`,
			"zero width inside": `{"msg":` + mustJSON(noise("\u200b")) + `}`,
			"control inside":    `{"msg":` + mustJSON(noise("\x00")) + `}`,
			"filler inside":     `{"msg":` + mustJSON(noise("\u3164")) + `}`,
			"noncharacter":      `{"msg":` + mustJSON(noise("\uffff")) + `}`,
			"bidi inside":       `{"msg":` + mustJSON(noise("\u202e")) + `}`,
		}
		if !strings.Contains(tc.text, "\n") {
			forms["plain"] = tc.text
			forms["klog"] = "E1230 10:11:12.900000       1 main.go:12] " + tc.text
			forms["plain, colour inside"] = noise("\x1b[1;31m")
			forms["plain, title inside"] = noise("\x1b]0;x\x07")
			forms["plain, bad UTF-8 inside"] = noise("\xff")
		}
		for name, line := range forms {
			if name == "JSON in JSON" && strings.Contains(tc.text, "\n") {
				continue // "\n" is then two characters, covered by the PEM case.
			}
			got := all(cleanLines(line)[0])
			if strings.Contains(got, tc.secret) || !strings.Contains(got, "redacted") {
				t.Errorf("%s of %q: %s", name, tc.text, got)
			}
		}
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestSecretFields(t *testing.T) {
	for _, name := range []string{"password", "Password", "bmcPassword", "x-auth-token", "passphrase", "credentials", "nonce", "apiKey",
		"access_key", "clientSecret", "privateKey", "Set-Cookie", "authorization", "pass\u200bword", "\x1b[1mtoken"} {
		for _, v := range []any{"hunter2", 1234567, []string{"hunter2"}, map[string]any{"a": "hunter2", "b": 1234567}, nil} {
			got := all(cleanLines(jsonLine(t, name, v))[0])
			if strings.Contains(got, "hunter2") || strings.Contains(got, "1234567") || !strings.Contains(got, redacted) {
				t.Errorf("%q with %v: %s", name, v, got)
			}
		}
		if got := all(cleanLines(jsonLine(t, name, true))[0]); !strings.Contains(got, "true") {
			t.Errorf("%q with true: %s", name, got)
		}
		// One level down, and twice.
		line := `{"msg":"x","a":{` + mustJSON(name) + `:"hunter2"},` + mustJSON(name) + `:"ok",` + mustJSON(name) + `:"hunter2"}`
		if got := all(cleanLines(line)[0]); strings.Contains(got, "hunter2") || strings.Contains(got, `"ok"`) {
			t.Errorf("%q nested or repeated: %s", name, got)
		}
	}
}

// Only the secret goes; what stands before and after it is what the reader
// came for. A comma right after a value without quotes may be part of it.
func TestOnlyTheSecretGoes(t *testing.T) {
	for in, want := range map[string]string{
		`connect to https://root:hunter2@bmc.example.test/redfish/v1: 401 {"Password":"hunter2"} (try 3)`: `connect to https://[redacted]@bmc.example.test/redfish/v1: 401 {"Password":[redacted]} (try 3)`,
		`host a: password=hunter2, host b: token=hunter2; giving up`:                                      `host a: password=[redacted] host b: token=[redacted] giving up`,
		`{Address:x Credentials:&{User:root Pin:hunter2} Z:1}`:                                            `{Address:x Credentials:[redacted] Z:1}`,
		`get "https://images.example/a b.raw?sig=hunter2" failed`:                                         `get "https://images.example/a b.raw?[redacted]" failed`,
		`{\"url\":\"https://images.example/a?sig=hunter2\",\"x\":1}`:                                      `{\"url\":\"https://images.example/a?[redacted]\",\"x\":1}`,
		`env [{Name:BMC_PASSWORD Value:hunter2} {Name:A Value:b}]`:                                        `env [{Name:BMC_PASSWORD Value:[redacted] {Name:A Value:b}]`,
		`starting with --bmc-password hunter2 --v=4`:                                                      `starting with --bmc-password [redacted] --v=4`,
	} {
		if got := withoutSecrets(in); got != want {
			t.Errorf("%s\ngot  %s\nwant %s", in, got, want)
		}
	}
}

// What an operator needs must stay.
func TestHarmlessTextStays(t *testing.T) {
	for _, s := range []string{
		"Reconciling PhysicalHost metal/worker-01",
		`secret "worker-01-bmc" not found`,
		`clusterroles.rbac.authorization.k8s.io "x" is forbidden`,
		"image registry.example/node@sha256:" + hexKey,
		"image https://registry.example/node@sha256:" + hexKey + " pulled",
		"power state is Off, want On, took 3.2s",
		"dial tcp 192.0.2.7:443: connect: connection refused",
		"----------------------------------------------------------------",
		"tokenTTL: 3600",
		"token_expires_at=1767089472",
		"capi-kubeadm-bootstrap-controller-manager-7d9f8b6c5d-x2x9z",
		"metal/worker-cluster-berlin-01-md-0-7d9f8-x7k2p",
		"Beskar7Machine/metal/worker-cluster-berlin-01-md-0",
		"/redfish/v1/Systems/1/VirtualMedia/CD1/Actions",
		"WaitingForControlPlaneAvailableBecauseNotReady",
		`Get "https://192.0.2.7/redfish/v1/": EOF`,
		"leader election lost",
		"café 日本語",
	} {
		if got, _ := clean(s, false); got != s {
			t.Errorf("%q became %q", s, got)
		}
	}
	l := cleanLines(`{"level":"error","ts":1767089472.1,"logger":"physicalhost","msg":"failed","secret":"metal/worker-01-bmc",` +
		`"PhysicalHost":{"name":"worker-01","namespace":"metal"},"attempt":3,"ready":false,"tokenExpirySeconds":60}`)[0]
	if l.Level != "error" || l.Message != "failed" || l.Shortened || l.Time != strings.TrimSpace(stamp) {
		t.Errorf("got %v", l)
	}
	var fields []string
	for _, f := range l.Fields {
		fields = append(fields, f.Name+"="+f.Value)
	}
	want := `logger=physicalhost secret=metal/worker-01-bmc PhysicalHost={"name":"worker-01","namespace":"metal"} attempt=3 ready=false tokenExpirySeconds=60`
	if got := strings.Join(fields, " "); got != want {
		t.Errorf("fields %s", got)
	}
}

func TestNamedValues(t *testing.T) {
	top := cleanLines(`{"msg":"x","name":"BMC_PASSWORD","value":"hunter2"}`, `{"msg":"x","name":"worker-01","value":"on"}`)
	if a, b := all(top[0]), all(top[1]); strings.Contains(a, "hunter2") || !strings.Contains(a, "BMC_PASSWORD") || strings.Contains(b, redacted) {
		t.Errorf("fields of the line: %s, %s", a, b)
	}
	l := cleanLines(`{"msg":"x","env":[{"name":"BMC_PASSWORD","value":"hunter2"},{"Value":"hunter2","Name":"API_TOKEN"},{"name":"MODE","value":"on"}]}`)[0]
	if s := l.Fields[0].Value; strings.Contains(s, "hunter2") || !strings.Contains(s, `"BMC_PASSWORD"`) || !strings.Contains(s, `"on"`) {
		t.Errorf("got %s", s)
	}
}

func TestLinesCannotBeForged(t *testing.T) {
	l := cleanLines(`{"msg":"a\n2026-12-30T10:11:12Z ERROR forged\r\nb\u2028c","x":"\u001b[2Jd\u202ee"}`)[0]
	if s := l.Message + l.Fields[0].Value; strings.ContainsAny(s, "\n\r\u2028\x1b\u202e") || !strings.Contains(l.Message, `a\n2026`) || l.Fields[0].Value != "de" {
		t.Errorf("got %q", s)
	}
	if l := cleanLines("a\x1b\x1b[0m[31mb")[0]; strings.Contains(l.Message, "\x1b") {
		t.Errorf("a sequence made by removing one: %q", l.Message)
	}
	if l := cleanLines(`{"level":"<b>x","msg":"m"}`)[0]; l.Level != "" || l.Fields[0].Value != "<b>x" {
		t.Errorf("odd level: %v", l)
	}
}

// A private key over many lines goes, and a made-up begin hides nothing else.
func TestKeysOverLines(t *testing.T) {
	body := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("private key material ", 12)))
	key := []string{"-----BEGIN RSA PRIVATE KEY-----", "Proc-Type: 4,ENCRYPTED", ""}
	for i := 0; i < len(body); i += 64 {
		key = append(key, body[i:min(i+64, len(body))])
	}
	got := cleanLines(append(append(key, "-----END RSA PRIVATE KEY-----"), "after")...)
	for _, l := range got[:len(got)-1] {
		if l.Message != redacted {
			t.Errorf("a line of the key: %q", l.Message)
		}
	}
	if got[len(got)-1].Message != "after" {
		t.Errorf("the line after the key: %q", got[len(got)-1].Message)
	}
	// The beginning was not read: the last line is short.
	got = cleanLines(key[len(key)-2:]...)
	if got[0].Message != redacted || got[1].Message != redacted {
		t.Errorf("the end of a key: %v", got)
	}
	got = cleanLines("-----BEGIN PRIVATE KEY-----", "Reconciler error: no route", "word", `{"msg":"y"}`)
	for i, want := range []string{redacted, "Reconciler error: no route", "word", "y"} {
		if got[i].Message != want {
			t.Errorf("after a made-up key, line %d: %q", i, got[i].Message)
		}
	}
}

func TestFirstLine(t *testing.T) {
	for line, shown := range map[string]bool{
		`{"msg":"x"}`: true,
		"I1230 10:11:12.123456       1 main.go:12] hello": true,
		"panic: runtime error":                            true,
		"goroutine 1 [running]:":                          true,
		"hunter2":                                         false,
		`hunter2","x":1}`:                                 false,
		`{"msg":"x"} hunter2`:                             false,
		"":                                                false,
	} {
		l := (&cleaner{}).line([]byte(stamp+line), false)
		if (l.Kind == forgev1.LogLine_KIND_LINE) != shown || (!shown && strings.Contains(all(l), "hunter2")) || l.Time == "" {
			t.Errorf("%q: %v", line, l)
		}
	}
	c := &cleaner{}
	if l := c.line([]byte(stamp+`{"msg":"x","password":"hunt`), true); l.Kind != forgev1.LogLine_KIND_FRAGMENT {
		t.Errorf("a cut first line: %v", l)
	}
}

func TestNodeError(t *testing.T) {
	for _, line := range []string{"unable to retrieve container logs for containerd://" + hexKey, "", "failed to open /var/log/pods/x on 192.0.2.7",
		strings.Repeat("9", 5000)} {
		l := (&cleaner{}).line([]byte(line), false)
		if l.Kind != forgev1.LogLine_KIND_NODE || l.Message != "" || l.Time != "" {
			t.Errorf("%q: %v", line, l)
		}
	}
}

func TestCutLines(t *testing.T) {
	c := &cleaner{started: true}
	cut := func(s string) *forgev1.LogLine { return c.line([]byte(stamp+s), true) }
	l := cut(`{"level":"info","msg":"x","a":"kept","n":12345`)
	if l.Message != "x" || len(l.Fields) != 1 || l.Fields[0].Value != "kept" || !l.Shortened {
		t.Errorf("JSON: %v", l)
	}
	for _, s := range []string{
		`{"msg":"x","password":"hunter2`,
		`{"msg":"x","a":{"b":"hunter2`,
		`{"msg":"hunter2`,
		"kept text https://root:hunter2",
		"kept text https://root:hun ter hunter2",
		"kept text hunter2",
		"kept text -----BEGIN RSA PRIVATE KEY hunter2 x",
		strings.Repeat("hunter2", 100),
	} {
		if l := cut(s); strings.Contains(all(l), "hunter2") || !l.Shortened {
			t.Errorf("%q: %v", s, l)
		}
	}
	if l := cut("kept text hunter2"); l.Message != "kept text" {
		t.Errorf("text: %v", l)
	}
}

func TestLongLines(t *testing.T) {
	l := cleanLines(jsonLine(t, "a", strings.Repeat("ä b", 9000), "b", "c"))[0]
	if size(l) > maxShown+200 || !l.Shortened || strings.Contains(all(l), "\ufffd") || len(l.Fields) != 1 {
		t.Errorf("%d bytes, %d fields, shortened %v", size(l), len(l.Fields), l.Shortened)
	}
	var many strings.Builder
	for i := range 5000 {
		fmt.Fprintf(&many, `,"f%d":%d`, i, i)
	}
	l = cleanLines(`{"msg":"x"` + many.String() + `}`)[0]
	if len(l.Fields) >= maxFields || !l.Shortened {
		t.Errorf("%d fields, shortened %v", len(l.Fields), l.Shortened)
	}
	for _, s := range []string{strings.Repeat("[", 30000), strings.Repeat(`{"a":`, 10000)} {
		l = cleanLines(`{"msg":"x","password":"hunter2","a":` + s)[0]
		if strings.Contains(all(l), "hunter2") {
			t.Errorf("deep line: %.200s", all(l))
		}
	}
	deep := strings.Repeat(`{"a":`, 20) + `"deep"` + strings.Repeat("}", 20)
	if l = cleanLines(`{"msg":"x","a":` + deep + `}`)[0]; strings.Contains(all(l), "deep") || !l.Shortened {
		t.Errorf("nested line: %v", l)
	}
}

// No input may take long: a log holds whatever somebody sends a controller.
func TestHostileLinesAreFast(t *testing.T) {
	for _, part := range []string{"password=", "token:", `"token":"`, `\"token\":\"`, "https://", "https://a:b@", "[", "{", `{"a":`, "\x1b[", "\x1b]", "eyJ",
		"-----BEGIN PRIVATE KEY-----", "a", "a.", "\\", `"`, "bearer ", "authorization: basic ", "password=[", `password="\`, "token=true ", "\u200b", "\n",
		"token=[]", "://x:y ", "invalid port \"", "token=a{}", "token=({[", "name:token ", `"https://a ?`, "password=''"} {
		t.Run(part, func(t *testing.T) {
			t.Parallel()
			s := strings.Repeat(part, maxRaw/len(part))
			start := time.Now()
			for _, l := range []string{s, `{"msg":` + mustJSON(s) + `}`, `{"msg":"x",` + mustJSON(s) + `:[` + mustJSON(s) + `]}`} {
				cleanLines(l)
			}
			// Far more than it takes, also with the race detector.
			if d := time.Since(start); d > 10*time.Second {
				t.Errorf("took %v", d)
			}
		})
	}
}

func FuzzLine(f *testing.F) {
	for _, tc := range secretTexts {
		f.Add(tc.text, false)
		f.Add(`{"msg":`+mustJSON(tc.text)+`}`, true)
	}
	f.Fuzz(func(t *testing.T, s string, cut bool) {
		c := &cleaner{started: true}
		l := c.line([]byte(stamp+s), cut)
		if c.failed != 0 || l == nil {
			t.Fatalf("failed on %q", s)
		}
		for _, f := range append([]*forgev1.LogField{{Name: l.Level, Value: l.Message}}, l.Fields...) {
			for _, v := range []string{f.Name, f.Value} {
				if strings.ContainsAny(v, "\n\x1b\r\x00\u200b\u202e") || strings.ToValidUTF8(v, "") != v {
					t.Fatalf("%q in %q", v, s)
				}
			}
		}
		if size(l) > maxShown+400 {
			t.Fatalf("%d bytes from %q", size(l), s)
		}
	})
}
