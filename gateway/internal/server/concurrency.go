// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// maxConcurrentCalls is how many calls of one user are worked on at once.
// More wait for their turn before their body is read, so that a single user
// cannot fill the gateway's memory with large requests and answers. Watch
// streams are long-lived and have a limit of their own.
const maxConcurrentCalls = 8

// How many calls and watch streams of one user may be open at all, the
// waiting ones included, since each holds a connection and its buffers. The
// console needs far fewer. ResourceService has a lower limit on streams that
// comes with a better message, but only once it has read the request.
const (
	maxOpenCalls   = 64
	maxOpenWatches = 48
)

type concurrencyLimit struct {
	mu    sync.Mutex
	users map[string]*userSlots
}

type userSlots struct {
	slots chan struct{}
	// Running and waiting. The entry goes with the last one.
	calls, watches int
}

func (l *concurrencyLimit) wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := auth.IdentityFrom(r.Context())
		if id == nil {
			next.ServeHTTP(w, r)
			return
		}
		watch := strings.HasSuffix(r.URL.Path, "/Watch")
		u := l.enter(id.Username, watch)
		if u == nil {
			// Do not wait for the rest of the body either.
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
			w.Header().Set("Connection", "close")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"code":"resource_exhausted","message":"too many open requests for this user"}`)
			return
		}
		defer l.leave(id.Username, u, watch)
		if watch {
			next.ServeHTTP(w, r)
			return
		}
		select {
		case u.slots <- struct{}{}:
			defer func() { <-u.slots }()
			// The time spent waiting does not count against the body.
			limitBodyTime(next).ServeHTTP(w, r)
		case <-r.Context().Done():
		}
	})
}

// enter counts a call in, or returns nil when the user has too many.
func (l *concurrencyLimit) enter(user string, watch bool) *userSlots {
	l.mu.Lock()
	defer l.mu.Unlock()
	u := l.users[user]
	if u == nil {
		u = &userSlots{slots: make(chan struct{}, maxConcurrentCalls)}
		l.users[user] = u
	}
	open, limit := &u.calls, maxOpenCalls
	if watch {
		open, limit = &u.watches, maxOpenWatches
	}
	if *open >= limit {
		return nil
	}
	*open++
	return u
}

func (l *concurrencyLimit) leave(user string, u *userSlots, watch bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if watch {
		u.watches--
	} else {
		u.calls--
	}
	if u.calls+u.watches == 0 {
		delete(l.users, user)
	}
}
