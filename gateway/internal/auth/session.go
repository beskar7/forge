// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"golang.org/x/oauth2"
)

// Session is a server-side session. OAuth tokens never leave the gateway.
type Session struct {
	ID        string
	CSRFToken string
	Identity  Identity

	CreatedAt time.Time
	LastSeen  time.Time
	// ExpiresAt is the absolute end of the session; it is moved forward only
	// by a successful token refresh, capped at MaxLifetime from creation.
	ExpiresAt time.Time

	token *oauth2.Token
	// done is closed when the session ends, cancelling its open requests.
	done chan struct{}
	// refreshMu serializes token refreshes for the session.
	refreshMu *sync.Mutex
}

// randomToken returns n random bytes encoded as unpadded base64url.
func randomToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand never fails on supported platforms
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// ErrSessionLimit is returned when the store is full.
var ErrSessionLimit = errors.New("session limit reached")

// Store is an in-memory session store. See ADR-0005 for the replica model.
type Store struct {
	mu          sync.Mutex
	sessions    map[string]*Session
	max         int
	maxPerUser  int
	idleTimeout time.Duration
	now         func() time.Time
	// onEnd is told of every session that ends, and why.
	onEnd func(*Session, string)
	ended []endedSession
}

type endedSession struct {
	sess   *Session
	reason string
}

// DefaultMaxSessionsPerUser bounds how many sessions one identity can hold;
// the oldest is evicted when a new one is created.
const DefaultMaxSessionsPerUser = 10

// NewStore returns a store bounded to max sessions.
func NewStore(max int, idleTimeout time.Duration) *Store {
	return &Store{sessions: map[string]*Session{}, max: max, maxPerUser: DefaultMaxSessionsPerUser, idleTimeout: idleTimeout, now: time.Now}
}

// lock locks the store and returns the unlock function, which reports the
// sessions that ended meanwhile after unlocking.
func (s *Store) lock() func() {
	s.mu.Lock()
	return func() {
		ended := s.ended
		s.ended = nil
		s.mu.Unlock()
		if s.onEnd == nil {
			return
		}
		for _, e := range ended {
			s.onEnd(e.sess, e.reason)
		}
	}
}

func (s *Store) removeLocked(id, reason string) {
	if sess, ok := s.sessions[id]; ok {
		close(sess.done)
		delete(s.sessions, id)
		s.ended = append(s.ended, endedSession{sess.copy(), reason})
	}
}

// Create stores a new session for id that ends at expiresAt.
func (s *Store) Create(id Identity, token *oauth2.Token, expiresAt time.Time) (*Session, error) {
	defer s.lock()()
	s.sweepLocked()
	var mine []*Session
	for _, v := range s.sessions {
		if v.Identity.Username == id.Username {
			mine = append(mine, v)
		}
	}
	for len(mine) >= s.maxPerUser {
		oldest := 0
		for i, v := range mine {
			if v.CreatedAt.Before(mine[oldest].CreatedAt) {
				oldest = i
			}
		}
		s.removeLocked(mine[oldest].ID, "too many sessions of this user")
		mine = append(mine[:oldest], mine[oldest+1:]...)
	}
	if len(s.sessions) >= s.max {
		return nil, ErrSessionLimit
	}
	now := s.now()
	sess := &Session{
		ID:        randomToken(32),
		CSRFToken: randomToken(32),
		Identity:  id,
		CreatedAt: now,
		LastSeen:  now,
		ExpiresAt: expiresAt,
		token:     token,
		done:      make(chan struct{}),
		refreshMu: &sync.Mutex{},
	}
	s.sessions[sess.ID] = sess
	return sess.copy(), nil
}

// Get returns a copy of the live session. It does not touch its idle timer.
func (s *Store) Get(id string) (*Session, bool) {
	defer s.lock()()
	sess, ok := s.sessions[id]
	if !ok {
		return nil, false
	}
	now := s.now()
	if reason := s.expiredLocked(sess, now); reason != "" {
		s.removeLocked(id, reason)
		return nil, false
	}
	return sess.copy(), true
}

// Touch restarts the idle timer of a live session.
func (s *Store) Touch(id string) {
	defer s.lock()()
	if sess, ok := s.sessions[id]; ok && s.expiredLocked(sess, s.now()) == "" {
		sess.LastSeen = s.now()
	}
}

// Update replaces the token and expiry of a live session.
func (s *Store) Update(id string, ident Identity, token *oauth2.Token, expiresAt time.Time) bool {
	defer s.lock()()
	sess, ok := s.sessions[id]
	if !ok {
		return false
	}
	sess.Identity = ident
	sess.token = token
	sess.ExpiresAt = expiresAt
	return true
}

// Delete revokes a session; reason is recorded.
func (s *Store) Delete(id, reason string) {
	defer s.lock()()
	s.removeLocked(id, reason)
}

// DeleteUser revokes every session of a Kubernetes username.
func (s *Store) DeleteUser(username string) int {
	defer s.lock()()
	n := 0
	for k, v := range s.sessions {
		if v.Identity.Username == username {
			s.removeLocked(k, "revoked")
			n++
		}
	}
	return n
}

// DeleteWhere revokes every session for which match returns true.
func (s *Store) DeleteWhere(match func(*Session) bool, reason string) int {
	defer s.lock()()
	n := 0
	for k, v := range s.sessions {
		if match(v) {
			s.removeLocked(k, reason)
			n++
		}
	}
	return n
}

// Len returns the number of stored sessions.
func (s *Store) Len() int {
	defer s.lock()()
	return len(s.sessions)
}

// expiredLocked says why a session is over, or returns "".
func (s *Store) expiredLocked(sess *Session, now time.Time) string {
	if !now.Before(sess.ExpiresAt) {
		return "expired"
	}
	if s.idleTimeout > 0 && now.Sub(sess.LastSeen) > s.idleTimeout {
		return "idle"
	}
	return ""
}

func (s *Store) sweepLocked() {
	now := s.now()
	for k, v := range s.sessions {
		if reason := s.expiredLocked(v, now); reason != "" {
			s.removeLocked(k, reason)
		}
	}
}

// Sweep removes expired sessions.
func (s *Store) Sweep() {
	defer s.lock()()
	s.sweepLocked()
}

func (s *Session) copy() *Session {
	c := *s
	c.Identity.Groups = append([]string(nil), s.Identity.Groups...)
	return &c
}

// Ref identifies the session in audit records. The ID itself is a credential;
// it cannot be derived from this.
func (s *Session) Ref() string {
	h := sha256.Sum256([]byte(s.ID))
	return hex.EncodeToString(h[:8])
}

// Token returns the session's OAuth token, which may be nil in dev mode.
func (s *Session) Token() *oauth2.Token { return s.token }
