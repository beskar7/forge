// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package localaccounts

import (
	"sync"
	"time"
)

// Limiter bounds password guessing (ADR-0011): per username, a lockout after
// repeated failures; per client address, a cap on attempts per window.
type Limiter struct {
	UserFailures int           // failures within UserWindow that lock a username
	UserWindow   time.Duration // window for counting failures, and lockout length
	AddrAttempts int           // attempts per AddrWindow per client address
	AddrWindow   time.Duration
	MaxEntries   int // bound on tracked usernames and addresses
	now          func() time.Time

	mu    sync.Mutex
	users map[string]*userState
	addrs map[string]*addrState
}

type userState struct {
	failures    []time.Time
	lockedUntil time.Time
}

type addrState struct {
	start time.Time
	count int
}

// NewLimiter returns a limiter with the ADR-0011 defaults.
func NewLimiter() *Limiter {
	return &Limiter{
		UserFailures: 5, UserWindow: 15 * time.Minute,
		AddrAttempts: 20, AddrWindow: time.Minute,
		MaxEntries: 10000, now: time.Now,
		users: map[string]*userState{}, addrs: map[string]*addrState{},
	}
}

// Allow records an attempt from addr for username and reports whether it
// may proceed. Refused attempts are not checked against the password.
func (l *Limiter) Allow(username, addr string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.prune(now)

	a := l.addrs[addr]
	if a == nil || now.Sub(a.start) >= l.AddrWindow {
		a = &addrState{start: now}
		l.addrs[addr] = a
	}
	a.count++
	if a.count > l.AddrAttempts {
		return false
	}
	if u := l.users[username]; u != nil && now.Before(u.lockedUntil) {
		return false
	}
	return true
}

// Failure records a failed password for username. It reports whether the
// username is now locked.
func (l *Limiter) Failure(username string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	u := l.users[username]
	if u == nil {
		if len(l.users) >= l.MaxEntries {
			// Bounded memory: under a flood of distinct usernames, stop
			// tracking new ones; the per-address limit still applies.
			return false
		}
		u = &userState{}
		l.users[username] = u
	}
	cutoff := now.Add(-l.UserWindow)
	kept := u.failures[:0]
	for _, t := range u.failures {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	u.failures = append(kept, now)
	if len(u.failures) >= l.UserFailures {
		u.lockedUntil = now.Add(l.UserWindow)
		u.failures = nil
		return true
	}
	return false
}

// Success clears the failure count for username.
func (l *Limiter) Success(username string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.users, username)
}

func (l *Limiter) prune(now time.Time) {
	if len(l.addrs) > l.MaxEntries {
		for k, a := range l.addrs {
			if now.Sub(a.start) >= l.AddrWindow {
				delete(l.addrs, k)
			}
		}
		if len(l.addrs) > l.MaxEntries {
			// Still full of active entries: start over rather than grow.
			l.addrs = map[string]*addrState{}
		}
	}
	if len(l.users) >= l.MaxEntries {
		for k, u := range l.users {
			if now.After(u.lockedUntil) && (len(u.failures) == 0 || now.Sub(u.failures[len(u.failures)-1]) > l.UserWindow) {
				delete(l.users, k)
			}
		}
	}
}
