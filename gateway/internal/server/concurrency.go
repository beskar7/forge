// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"net/http"
	"strings"
	"sync"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// maxConcurrentCalls is how many calls of one user are worked on at once.
// More wait for their turn before their body is read, so that a single user
// cannot fill the gateway's memory with large requests and answers. Watch
// streams are long-lived and have a limit of their own.
const maxConcurrentCalls = 8

type concurrencyLimit struct {
	mu    sync.Mutex
	users map[string]*userSlots
}

type userSlots struct {
	slots chan struct{}
	calls int // running and waiting; the entry goes with the last one
}

func (l *concurrencyLimit) wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := auth.IdentityFrom(r.Context())
		if id == nil || strings.HasSuffix(r.URL.Path, "/Watch") {
			next.ServeHTTP(w, r)
			return
		}
		u := l.enter(id.Username)
		defer l.leave(id.Username, u)
		select {
		case u.slots <- struct{}{}:
			defer func() { <-u.slots }()
			// The time spent waiting does not count against the body.
			limitBodyTime(next).ServeHTTP(w, r)
		case <-r.Context().Done():
		}
	})
}

func (l *concurrencyLimit) enter(user string) *userSlots {
	l.mu.Lock()
	defer l.mu.Unlock()
	u := l.users[user]
	if u == nil {
		u = &userSlots{slots: make(chan struct{}, maxConcurrentCalls)}
		l.users[user] = u
	}
	u.calls++
	return u
}

func (l *concurrencyLimit) leave(user string, u *userSlots) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if u.calls--; u.calls == 0 {
		delete(l.users, user)
	}
}
