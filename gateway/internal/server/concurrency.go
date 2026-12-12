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
const maxConcurrentCalls = 4

// maxTotalCalls is how many calls of all users are worked on at once. A call
// may need some 25 MiB, so it goes with the memory limit in the chart.
const maxTotalCalls = 12

// answerTimeout ends a call whose client does not take the answer, since
// that client holds a place others wait for.
var answerTimeout = 90 * time.Second

// How many calls and watch streams of one user may be open at all, the
// waiting ones included, since each holds a connection and its buffers. The
// console needs about six calls and five streams per tab. ResourceService has a lower limit on streams that
// comes with a better message, but only once it has read the request.
const (
	maxOpenCalls   = 128
	maxOpenWatches = 48
)

type concurrencyLimit struct {
	total chan struct{}
	mu    sync.Mutex
	users map[string]*userSlots
}

func newConcurrencyLimit() *concurrencyLimit {
	return &concurrencyLimit{total: make(chan struct{}, maxTotalCalls), users: map[string]*userSlots{}}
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
		case <-r.Context().Done():
			return
		}
		// Last, so that a user's waiting calls do not take places of others.
		select {
		case l.total <- struct{}{}:
			defer func() { <-l.total }()
			c := http.NewResponseController(w)
			_ = c.SetWriteDeadline(time.Now().Add(answerTimeout))
			// The connection may carry a watch next.
			defer func() { _ = c.SetWriteDeadline(time.Time{}) }()
			// The time spent waiting does not count against the body.
			limitBodyTime(&bodyTimeout, next).ServeHTTP(w, r)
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
