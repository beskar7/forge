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

func TestLimiter(t *testing.T) {
	l := NewLimiter()
	now := time.Unix(1_800_000_000, 0)
	l.now = func() time.Time { return now }

	for i := 0; i < 4; i++ {
		if !l.Allow("alice", "10.0.0.1") {
			t.Fatalf("attempt %d refused", i)
		}
		if l.Failure("alice") {
			t.Fatalf("locked after %d failures", i+1)
		}
	}
	if !l.Allow("alice", "10.0.0.2") || !l.Failure("alice") {
		t.Fatal("fifth failure did not lock")
	}
	if l.Allow("alice", "10.0.0.3") {
		t.Fatal("locked username allowed")
	}
	if !l.Allow("bob", "10.0.0.3") {
		t.Fatal("lock affected another username")
	}
	now = now.Add(15*time.Minute + time.Second)
	if !l.Allow("alice", "10.0.0.4") {
		t.Fatal("lock did not expire")
	}

	// Old failures fall out of the window.
	l.Success("alice")
	for i := 0; i < 4; i++ {
		l.Failure("alice")
	}
	now = now.Add(16 * time.Minute)
	if l.Failure("alice") {
		t.Fatal("failures outside the window counted")
	}

	// Per-address cap.
	addr := "10.9.9.9"
	for i := 0; i < 20; i++ {
		if !l.Allow(fmt.Sprintf("u%d", i), addr) {
			t.Fatalf("address attempt %d refused", i)
		}
	}
	if l.Allow("u99", addr) {
		t.Fatal("address cap not enforced")
	}
	now = now.Add(time.Minute)
	if !l.Allow("u99", addr) {
		t.Fatal("address window did not reset")
	}
}

func TestLimiterBounded(t *testing.T) {
	l := NewLimiter()
	l.MaxEntries = 100
	for i := 0; i < 1000; i++ {
		l.Allow(fmt.Sprintf("user%d", i), fmt.Sprintf("addr%d", i))
		l.Failure(fmt.Sprintf("user%d", i))
	}
	if len(l.users) > 100 || len(l.addrs) > 101 {
		t.Fatalf("limiter grew: %d users, %d addrs", len(l.users), len(l.addrs))
	}
}
