// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package localaccounts

import (
	"sync"
	"time"
)

// Limiter bounds password guessing (ADR-0011): per username, a lockout after
// repeated failures; per client address, a cap on attempts per window.
//
// An attempt is reserved with Begin before the password is checked and
// finished with Attempt.Done, so attempts in flight count against the
// lockout: a burst of parallel requests gets no more guesses than a
// sequence of them.
type Limiter struct {
	UserFailures int           // failures within UserWindow that lock a username
	UserWindow   time.Duration // window for counting failures, and lockout length
	AddrAttempts int           // attempts per AddrWindow per client address
	AddrWindow   time.Duration
	// MaxEntries bounds tracked addresses and tracked usernames that are not
	// accounts. Existing accounts are always tracked (bounded by the account
	// file), so a flood of made-up usernames cannot switch their lockout off.
	MaxEntries int
	now        func() time.Time

	mu      sync.Mutex
	users   map[string]*userState
	unknown int // entries in users with known == false
	addrs   map[string]*addrState
}

type userState struct {
	known       bool
	failures    []time.Time
	lockedUntil time.Time
	inflight    int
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

// Attempt is a reserved login attempt. Exactly one of Done or Release must
// be called.
type Attempt struct {
	l *Limiter
	u *userState // nil when the username is not tracked
}

// Begin reserves an attempt from addr for username and reports whether it
// may proceed. known says whether username is an existing, enabled account.
// Refused attempts must not be checked against the password.
func (l *Limiter) Begin(username, addr string, known bool) (*Attempt, bool) {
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
		return nil, false
	}

	u := l.users[username]
	if u == nil {
		if !known && l.unknown >= l.MaxEntries {
			// A username that is not an account cannot be guessed into, so
			// under a flood it is simply not tracked.
			return &Attempt{l: l}, true
		}
		u = &userState{known: known}
		l.users[username] = u
		if !known {
			l.unknown++
		}
	} else if known && !u.known {
		u.known = true
		l.unknown--
	}
	if now.Before(u.lockedUntil) {
		return nil, false
	}
	if u.inflight+len(recent(u.failures, now.Add(-l.UserWindow))) >= l.UserFailures {
		return nil, false
	}
	u.inflight++
	return &Attempt{l: l, u: u}, true
}

// Done finishes the attempt with its outcome and reports whether the
// username is now locked.
func (a *Attempt) Done(success bool) bool {
	l := a.l
	l.mu.Lock()
	defer l.mu.Unlock()
	if a.u == nil {
		return false
	}
	u := a.u
	u.inflight--
	now := l.now()
	if success {
		u.failures = nil
		return false
	}
	u.failures = append(recent(u.failures, now.Add(-l.UserWindow)), now)
	if len(u.failures) >= l.UserFailures {
		u.lockedUntil = now.Add(l.UserWindow)
		u.failures = nil
		return true
	}
	return false
}

// Release finishes an attempt whose password was not checked.
func (a *Attempt) Release() {
	l := a.l
	l.mu.Lock()
	defer l.mu.Unlock()
	if a.u != nil {
		a.u.inflight--
	}
}

func recent(ts []time.Time, cutoff time.Time) []time.Time {
	kept := ts[:0]
	for _, t := range ts {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	return kept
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
	if l.unknown >= l.MaxEntries {
		for k, u := range l.users {
			if !u.known && l.idle(u, now) {
				delete(l.users, k)
				l.unknown--
			}
		}
	}
}

// idle reports whether u holds no state worth keeping.
func (l *Limiter) idle(u *userState, now time.Time) bool {
	return u.inflight == 0 && !now.Before(u.lockedUntil) &&
		(len(u.failures) == 0 || now.Sub(u.failures[len(u.failures)-1]) > l.UserWindow)
}
