// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package localaccounts implements Forge's local account mode (ADR-0011):
// accounts from an operator-managed file holding Argon2id password hashes,
// reloaded on change, with limits on password guessing.
package localaccounts

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"sigs.k8s.io/yaml"
)

// Argon2id parameters for new hashes, and the weakest accepted on load.
const (
	hashMemoryKiB  = 64 * 1024
	hashTime       = 3
	hashThreads    = 1
	hashKeyLen     = 32
	minMemoryKiB   = 19 * 1024
	minTime        = 2
	maxMemoryKiB   = 1024 * 1024 // refuse absurd parameters that would exhaust memory
	maxTime        = 20
	MinPasswordLen = 12
)

var nameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._@-]{0,63}$`)

// ValidName reports whether s is an acceptable username or group name. A
// name that fails this cannot exist in an account file.
func ValidName(s string) bool { return nameRE.MatchString(s) }

// Fingerprint identifies the account's current password hash without
// revealing it, so sessions can end when the password changes.
func (a *Account) Fingerprint() string {
	sum := sha256.Sum256([]byte(a.PasswordHash))
	return hex.EncodeToString(sum[:8])
}

// Account is one entry of the account file.
type Account struct {
	Username     string   `json:"username"`
	PasswordHash string   `json:"passwordHash"`
	Groups       []string `json:"groups,omitempty"`
	DisplayName  string   `json:"displayName,omitempty"`
	Email        string   `json:"email,omitempty"`
	Disabled     bool     `json:"disabled,omitempty"`

	hash *phc
}

type file struct {
	Accounts []Account `json:"accounts"`
}

var lineRE = regexp.MustCompile(`\bline [0-9]+\b`)

// syntaxError says where an account file is wrong. The parser's own message
// quotes the file, which can be a password hash in the wrong place.
func syntaxError(err error) error {
	where := ""
	if l := lineRE.FindString(err.Error()); l != "" {
		where = " near " + l
	}
	return errors.New("account file: not valid" + where +
		": it must hold a list \"accounts\" of entries with only username, passwordHash, groups, displayName, email and disabled")
}

// Parse validates an account file. Errors never quote its content, except
// names that are valid account names. It returns the accounts by username.
func Parse(data []byte) (map[string]*Account, error) {
	var f file
	if err := yaml.UnmarshalStrict(data, &f); err != nil {
		return nil, syntaxError(err)
	}
	return validate(f)
}

// ParseList validates an account file like Parse and returns the accounts in
// file order, for editing.
func ParseList(data []byte) ([]Account, error) {
	var f file
	if err := yaml.UnmarshalStrict(data, &f); err != nil {
		return nil, syntaxError(err)
	}
	if _, err := validate(f); err != nil {
		return nil, err
	}
	return f.Accounts, nil
}

// Marshal writes accounts as an account file and checks that it parses.
func Marshal(accounts []Account) ([]byte, error) {
	out, err := yaml.Marshal(file{Accounts: accounts})
	if err != nil {
		return nil, err
	}
	if _, err := Parse(out); err != nil {
		return nil, err
	}
	return out, nil
}

func validate(f file) (map[string]*Account, error) {
	if len(f.Accounts) == 0 {
		return nil, errors.New("account file: no accounts")
	}
	out := make(map[string]*Account, len(f.Accounts))
	enabled := 0
	for i := range f.Accounts {
		a := f.Accounts[i]
		if !nameRE.MatchString(a.Username) {
			return nil, fmt.Errorf("account %d: invalid username", i+1)
		}
		if _, dup := out[a.Username]; dup {
			return nil, fmt.Errorf("account %q: duplicate username", a.Username)
		}
		for j, g := range a.Groups {
			if !nameRE.MatchString(g) {
				return nil, fmt.Errorf("account %q: group %d is not a valid name", a.Username, j+1)
			}
		}
		h, err := parsePHC(a.PasswordHash)
		if err != nil {
			return nil, fmt.Errorf("account %q: %w", a.Username, err)
		}
		a.hash = h
		if !a.Disabled {
			enabled++
		}
		out[a.Username] = &a
	}
	if enabled == 0 {
		return nil, errors.New("account file: every account is disabled")
	}
	return out, nil
}

// HashPassword returns an Argon2id PHC string for password.
func HashPassword(password string) (string, error) {
	if utf8.RuneCountInString(password) < MinPasswordLen {
		return "", fmt.Errorf("password must be at least %d characters", MinPasswordLen)
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, hashTime, hashMemoryKiB, hashThreads, hashKeyLen)
	b64 := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, hashMemoryKiB, hashTime, hashThreads, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

type phc struct {
	memory  uint32
	time    uint32
	threads uint8
	salt    []byte
	key     []byte
}

func parsePHC(s string) (*phc, error) {
	parts := strings.Split(s, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return nil, errors.New("password hash must be an Argon2id PHC string")
	}
	if parts[2] != "v="+strconv.Itoa(argon2.Version) {
		return nil, errors.New("unsupported Argon2 version")
	}
	h := &phc{}
	for _, kv := range strings.Split(parts[3], ",") {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			return nil, errors.New("malformed Argon2 parameters")
		}
		n, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			return nil, errors.New("malformed Argon2 parameters")
		}
		switch k {
		case "m":
			h.memory = uint32(n)
		case "t":
			h.time = uint32(n)
		case "p":
			if n == 0 || n > 16 {
				return nil, errors.New("unsupported Argon2 parallelism")
			}
			h.threads = uint8(n)
		default:
			return nil, errors.New("malformed Argon2 parameters")
		}
	}
	if h.memory < minMemoryKiB || h.time < minTime || h.threads == 0 {
		return nil, fmt.Errorf("password hash too weak (need at least m=%d, t=%d)", minMemoryKiB, minTime)
	}
	if h.memory > maxMemoryKiB || h.time > maxTime {
		return nil, errors.New("password hash parameters too large")
	}
	var err error
	b64 := base64.RawStdEncoding
	if h.salt, err = b64.DecodeString(parts[4]); err != nil || len(h.salt) < 16 {
		return nil, errors.New("malformed password hash salt")
	}
	if h.key, err = b64.DecodeString(parts[5]); err != nil || len(h.key) < 16 || len(h.key) > 64 {
		return nil, errors.New("malformed password hash")
	}
	return h, nil
}

func (h *phc) verify(password string) bool {
	key := argon2.IDKey([]byte(password), h.salt, h.time, h.memory, h.threads, uint32(len(h.key))) //nolint:gosec // len(h.key) is at most 64 (parsePHC)
	return subtle.ConstantTimeCompare(key, h.key) == 1
}

// dummy is verified for unknown or disabled users so that response timing
// does not reveal which usernames exist. It is built on first use, so other
// modes do not pay for it.
var dummy = sync.OnceValue(func() *phc {
	s, err := HashPassword("forge-dummy-password-not-used")
	if err != nil {
		panic(err)
	}
	h, err := parsePHC(s)
	if err != nil {
		panic(err)
	}
	return h
})

// Store holds the current accounts and reloads them from a file.
type Store struct {
	path string

	mu       sync.RWMutex
	accounts map[string]*Account
	raw      []byte
	// superseded are contents that Apply replaced and that the file may still
	// have until then.
	superseded [][]byte
	until      time.Time
	// returned: raw is a content the file had before, so the file having it
	// does not mean that it has caught up.
	returned bool
}

// appliedFor is how long the file may lag behind Apply. The kubelet copies a
// changed Secret within about two minutes.
const appliedFor = 3 * time.Minute

// Apply puts a new content of the account file into force at once, before it
// reaches the file. before is the content it replaces. The file wins again as
// soon as it has anything else than what was replaced, and in any case after
// a few minutes.
func (s *Store) Apply(before, after []byte) error {
	accts, err := Parse(after)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if bytes.Equal(before, after) && bytes.Equal(after, s.raw) {
		return nil // Nothing was replaced.
	}
	if time.Now().After(s.until) {
		s.superseded, s.returned = nil, false
	}
	s.superseded = append(s.superseded, s.raw, bytes.Clone(before))
	s.until = time.Now().Add(appliedFor)
	s.accounts, s.raw = accts, bytes.Clone(after)
	// Changed back to an earlier content: that one is in force again.
	was := len(s.superseded)
	s.superseded = slices.DeleteFunc(s.superseded, func(b []byte) bool { return bytes.Equal(b, s.raw) })
	s.returned = len(s.superseded) < was
	return nil
}

// Open loads the account file. An invalid file is an error (fail closed).
func Open(path string) (*Store, error) {
	data, err := os.ReadFile(path) //nolint:gosec // operator-supplied path
	if err != nil {
		return nil, fmt.Errorf("read account file: %w", err)
	}
	accts, err := Parse(data)
	if err != nil {
		return nil, err
	}
	return &Store{path: path, accounts: accts, raw: data}, nil
}

// Reload re-reads the file. It reports whether the accounts changed. On an
// invalid file the previous accounts stay in force and the error is returned.
func (s *Store) Reload() (bool, error) {
	data, err := os.ReadFile(s.path)
	if err != nil {
		return false, fmt.Errorf("read account file: %w", err)
	}
	// Held throughout, so that a content read before an Apply cannot replace it.
	s.mu.Lock()
	defer s.mu.Unlock()
	if bytes.Equal(data, s.raw) {
		if !s.returned {
			s.superseded = nil // The file has caught up.
		}
		return false, nil
	}
	if time.Now().Before(s.until) && slices.ContainsFunc(s.superseded, func(b []byte) bool { return bytes.Equal(b, data) }) {
		return false, nil
	}
	accts, err := Parse(data)
	if err != nil {
		return false, err
	}
	s.accounts, s.raw, s.superseded = accts, data, nil
	return true, nil
}

// Watch reloads the file every interval until stop is closed, reporting
// errors and changes through the callbacks.
func (s *Store) Watch(stop <-chan struct{}, interval time.Duration, changed func(), failed func(error)) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			ok, err := s.Reload()
			if err != nil {
				failed(err)
			} else if ok {
				changed()
			}
		}
	}
}

// Lookup returns a copy of an enabled account, or nil.
func (s *Store) Lookup(username string) *Account {
	s.mu.RLock()
	defer s.mu.RUnlock()
	a := s.accounts[username]
	if a == nil || a.Disabled {
		return nil
	}
	c := *a
	c.Groups = append([]string(nil), a.Groups...)
	return &c
}

// Authenticate verifies a password. It takes the same time whether or not
// the account exists or is enabled.
func (s *Store) Authenticate(username, password string) *Account {
	s.mu.RLock()
	a := s.accounts[username]
	s.mu.RUnlock()
	if a == nil || a.Disabled {
		dummy().verify(password)
		return nil
	}
	if !a.hash.verify(password) {
		return nil
	}
	// Return the account that was verified, not a reloaded one: its
	// fingerprint then ends the session if the password changed meanwhile.
	c := *a
	c.Groups = append([]string(nil), a.Groups...)
	return &c
}
