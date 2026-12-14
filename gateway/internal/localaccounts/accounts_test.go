// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package localaccounts

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func hash(t *testing.T, pw string) string {
	t.Helper()
	h, err := HashPassword(pw)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func accountFile(entries ...string) string {
	return "accounts:\n" + strings.Join(entries, "")
}

func entry(user, h string, extra string) string {
	return fmt.Sprintf("  - username: %s\n    passwordHash: %q\n%s", user, h, extra)
}

func TestHashAndVerify(t *testing.T) {
	if _, err := HashPassword("short"); err == nil {
		t.Fatal("short password accepted")
	}
	h := hash(t, "correct horse battery")
	if !strings.HasPrefix(h, "$argon2id$v=19$m=65536,t=3,p=1$") {
		t.Fatalf("hash = %s", h)
	}
	p, err := parsePHC(h)
	if err != nil {
		t.Fatal(err)
	}
	if !p.verify("correct horse battery") || p.verify("correct horse batterY") {
		t.Fatal("verify mismatch")
	}
	if h2 := hash(t, "correct horse battery"); h2 == h {
		t.Fatal("salt not random")
	}
}

func TestParseRejects(t *testing.T) {
	good := hash(t, "correct horse battery")
	weak := "$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHRzYWx0c2FsdA$" + strings.Repeat("A", 43)
	huge := "$argon2id$v=19$m=4194304,t=3,p=1$c2FsdHNhbHRzYWx0c2FsdA$" + strings.Repeat("A", 43)
	for name, data := range map[string]string{
		"empty":         "accounts: []\n",
		"unknown field": accountFile(entry("alice", good, "    admin: true\n")),
		"system user":   accountFile(entry("system:admin", good, "")),
		"colon":         accountFile(entry("a:b", good, "")),
		"upper":         accountFile(entry("Alice", good, "")),
		"bad group":     accountFile(entry("alice", good, "    groups: [\"system:masters\"]\n")),
		"duplicate":     accountFile(entry("alice", good, ""), entry("alice", good, "")),
		"bcrypt":        accountFile(entry("alice", "$2y$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyzABCDE", "")),
		"plaintext":     accountFile(entry("alice", "hunter2hunter2", "")),
		"weak":          accountFile(entry("alice", weak, "")),
		"huge":          accountFile(entry("alice", huge, "")),
		"all disabled":  accountFile(entry("alice", good, "    disabled: true\n")),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Parse([]byte(data)); err == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func TestStoreAuthenticateAndReload(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "accounts.yaml")
	pw := "correct horse battery"
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h := hash(t, pw)
	write(accountFile(
		entry("alice", h, "    groups: [viewers]\n    email: alice@example.test\n"),
		entry("bob", h, "    disabled: true\n"),
	))
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if a := s.Authenticate("alice", pw); a == nil || a.Groups[0] != "viewers" || a.Email != "alice@example.test" {
		t.Fatalf("alice = %+v", a)
	}
	for _, tc := range [][2]string{{"alice", "wrong password!"}, {"bob", pw}, {"nobody", pw}} {
		if s.Authenticate(tc[0], tc[1]) != nil {
			t.Fatalf("%s authenticated", tc[0])
		}
	}

	// Disabling alice takes effect on reload.
	write(accountFile(entry("alice", h, "    disabled: true\n"), entry("carol", h, "")))
	if changed, err := s.Reload(); err != nil || !changed {
		t.Fatalf("reload: %v %v", changed, err)
	}
	if s.Lookup("alice") != nil || s.Authenticate("alice", pw) != nil {
		t.Fatal("disabled account still usable")
	}
	if changed, err := s.Reload(); err != nil || changed {
		t.Fatalf("unchanged reload: %v %v", changed, err)
	}

	// An invalid file keeps the previous accounts.
	write("accounts: [\n")
	if _, err := s.Reload(); err == nil {
		t.Fatal("invalid file accepted")
	}
	if s.Lookup("carol") == nil {
		t.Fatal("previous accounts lost after an invalid reload")
	}

	// Lookup returns a copy.
	a := s.Lookup("carol")
	a.Groups = append(a.Groups, "admins")
	if len(s.Lookup("carol").Groups) != 0 {
		t.Fatal("Lookup exposed internal state")
	}
}

func TestOpenFailsClosed(t *testing.T) {
	if _, err := Open(filepath.Join(t.TempDir(), "missing.yaml")); err == nil {
		t.Fatal("missing file accepted")
	}
}

func TestDummyTiming(t *testing.T) {
	// Unknown users cost a full verification; a fast path would reveal
	// which usernames exist.
	dir := t.TempDir()
	path := filepath.Join(dir, "a.yaml")
	if err := os.WriteFile(path, []byte(accountFile(entry("alice", hash(t, "correct horse battery"), ""))), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	s.Authenticate("nobody", "whatever whatever")
	unknown := time.Since(start)
	start = time.Now()
	s.Authenticate("alice", "whatever whatever")
	known := time.Since(start)
	if unknown < known/3 {
		t.Fatalf("unknown user %v vs known %v: timing reveals existence", unknown, known)
	}
}

// try runs one complete attempt and reports whether it was allowed.
func try(l *Limiter, user, addr string, known, success bool) (allowed, locked bool) {
	a, ok := l.Begin(user, addr, known)
	if !ok {
		return false, false
	}
	return true, a.Done(success)
}

func TestLimiter(t *testing.T) {
	l := NewLimiter()
	now := time.Unix(1_800_000_000, 0)
	l.now = func() time.Time { return now }

	for i := 0; i < 4; i++ {
		ok, locked := try(l, "alice", "10.0.0.1", true, false)
		if !ok || locked {
			t.Fatalf("attempt %d: allowed %v locked %v", i, ok, locked)
		}
	}
	if ok, locked := try(l, "alice", "10.0.0.2", true, false); !ok || !locked {
		t.Fatal("fifth failure did not lock")
	}
	if ok, _ := try(l, "alice", "10.0.0.3", true, true); ok {
		t.Fatal("locked username allowed")
	}
	if ok, _ := try(l, "bob", "10.0.0.3", true, true); !ok {
		t.Fatal("lock affected another username")
	}
	now = now.Add(15*time.Minute + time.Second)
	if ok, _ := try(l, "alice", "10.0.0.4", true, true); !ok {
		t.Fatal("lock did not expire")
	}

	// Success clears failures; old failures fall out of the window.
	for i := 0; i < 4; i++ {
		try(l, "alice", "10.0.0.5", true, false)
	}
	now = now.Add(16 * time.Minute)
	if _, locked := try(l, "alice", "10.0.0.6", true, false); locked {
		t.Fatal("failures outside the window counted")
	}

	// Per-address cap.
	addr := "10.9.9.9"
	for i := 0; i < 20; i++ {
		if ok, _ := try(l, fmt.Sprintf("u%d", i), addr, false, false); !ok {
			t.Fatalf("address attempt %d refused", i)
		}
	}
	if ok, _ := try(l, "u99", addr, false, false); ok {
		t.Fatal("address cap not enforced")
	}
	now = now.Add(time.Minute)
	if ok, _ := try(l, "u99", addr, false, false); !ok {
		t.Fatal("address window did not reset")
	}
}

// Attempts in flight count against the lockout: a burst of parallel
// requests gets no more guesses than a sequence.
func TestLimiterBurst(t *testing.T) {
	l := NewLimiter()
	var held []*Attempt
	for i := 0; i < 50; i++ {
		if a, ok := l.Begin("alice", fmt.Sprintf("10.0.%d.1", i), true); ok {
			held = append(held, a)
		}
	}
	if len(held) != l.UserFailures {
		t.Fatalf("%d concurrent attempts allowed, want %d", len(held), l.UserFailures)
	}
	for _, a := range held {
		a.Done(false)
	}
	if _, ok := l.Begin("alice", "10.1.0.1", true); ok {
		t.Fatal("not locked after the burst")
	}
	// Released attempts (password never checked) free their slot.
	a, ok := l.Begin("bob", "10.2.0.1", true)
	if !ok {
		t.Fatal("bob refused")
	}
	a.Release()
	for i := 0; i < l.UserFailures; i++ {
		if ok, _ := try(l, "bob", fmt.Sprintf("10.3.%d.1", i), true, false); !ok {
			t.Fatalf("bob attempt %d refused after release", i)
		}
	}
}

// A flood of made-up usernames neither grows memory nor switches off the
// lockout of real accounts.
func TestLimiterFlood(t *testing.T) {
	l := NewLimiter()
	l.MaxEntries = 100
	for i := 0; i < 1000; i++ {
		try(l, fmt.Sprintf("user%d", i), fmt.Sprintf("addr%d", i), false, false)
	}
	if l.unknown > 100 || len(l.users) > 100 || len(l.addrs) > 101 {
		t.Fatalf("limiter grew: %d users (%d unknown), %d addrs", len(l.users), l.unknown, len(l.addrs))
	}
	for i := 0; i < l.UserFailures; i++ {
		try(l, "alice", fmt.Sprintf("x%d", i), true, false)
	}
	if ok, _ := try(l, "alice", "y", true, true); ok {
		t.Fatal("real account not locked while the table is full")
	}
}

func TestParseListAndMarshal(t *testing.T) {
	hash, err := HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	in := []Account{{Username: "zed", PasswordHash: hash}, {Username: "amy", PasswordHash: hash, Groups: []string{"ops"}, Disabled: true}}
	data, err := Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	out, err := ParseList(data)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 || out[0].Username != "zed" || !out[1].Disabled || out[1].Groups[0] != "ops" {
		t.Fatalf("round trip: %+v", out)
	}
	// Marshal refuses what Parse would: no enabled account, or duplicates.
	if _, err := Marshal([]Account{{Username: "amy", PasswordHash: hash, Disabled: true}}); err == nil {
		t.Fatal("no enabled account accepted")
	}
	if _, err := Marshal([]Account{{Username: "amy", PasswordHash: hash}, {Username: "amy", PasswordHash: hash}}); err == nil {
		t.Fatal("duplicate accepted")
	}
}
