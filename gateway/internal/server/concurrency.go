// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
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

// Reading a controller's log can take many seconds, so it has places of its
// own (ADR-0027): slow nodes cannot take those of the other calls. One too
// many is refused rather than kept waiting.
const (
	maxLogReads      = 1
	maxTotalLogReads = 3
)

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

// maxTotalWatches bounds the streams of all users. An idle one is cheap, but
// while the cluster is busy each may hold up to half a megabyte.
const maxTotalWatches = 400

// eventTimeout ends a stream whose client does not take an event; the
// console then resumes where it stopped.
var eventTimeout = 30 * time.Second

type concurrencyLimit struct {
	total chan struct{}
	// Of all users.
	watches, logReads int
	mu                sync.Mutex
	users             map[string]*userSlots
}

func newConcurrencyLimit() *concurrencyLimit {
	return &concurrencyLimit{total: make(chan struct{}, maxTotalCalls), users: map[string]*userSlots{}}
}

type userSlots struct {
	slots chan struct{}
	// Running and waiting. The entry goes with the last one.
	calls, watches, logReads int
}

func (u *userSlots) open() int { return u.calls + u.watches + u.logReads }

// callKind says which limits a call counts against.
type callKind int

const (
	ordinaryCall callKind = iota
	watchCall
	logRead
)

func kindOf(path string) callKind {
	switch {
	case strings.HasSuffix(path, "/Watch"):
		return watchCall
	case path == forgev1alpha1connect.SystemServiceGetControllerLogProcedure:
		return logRead
	}
	return ordinaryCall
}

// counters returns where a kind is counted, and the limits. all is nil when
// only the user has one.
func (l *concurrencyLimit) counters(u *userSlots, k callKind) (own *int, ownLimit int, all *int, allLimit int) {
	switch k {
	case watchCall:
		return &u.watches, maxOpenWatches, &l.watches, maxTotalWatches
	case logRead:
		return &u.logReads, maxLogReads, &l.logReads, maxTotalLogReads
	}
	return &u.calls, maxOpenCalls, nil, 0
}

func (l *concurrencyLimit) wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := auth.IdentityFrom(r.Context())
		if id == nil {
			next.ServeHTTP(w, r)
			return
		}
		kind := kindOf(r.URL.Path)
		u := l.enter(id.Username, kind)
		if u == nil {
			w.Header().Set("Connection", "close")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"code":"resource_exhausted","message":"too many open requests"}`)
			return
		}
		defer l.leave(id.Username, u, kind)
		// The time spent waiting does not count against the body.
		serve := func() {
			// net/http lifts it before the next request.
			_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(answerTimeout))
			limitBodyTime(&bodyTimeout, next).ServeHTTP(w, r)
		}
		switch kind {
		case watchCall:
			next.ServeHTTP(&eventWriter{w, http.NewResponseController(w)}, r)
			return
		case logRead:
			serve()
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
			serve()
		case <-r.Context().Done():
		}
	})
}

// enter counts a call in, or returns nil when there are too many.
func (l *concurrencyLimit) enter(user string, kind callKind) *userSlots {
	l.mu.Lock()
	defer l.mu.Unlock()
	u := l.users[user]
	if u == nil {
		u = &userSlots{slots: make(chan struct{}, maxConcurrentCalls)}
		l.users[user] = u
	}
	own, ownLimit, all, allLimit := l.counters(u, kind)
	if *own >= ownLimit || (all != nil && *all >= allLimit) {
		if u.open() == 0 {
			delete(l.users, user)
		}
		return nil
	}
	if all != nil {
		*all++
	}
	*own++
	return u
}

func (l *concurrencyLimit) leave(user string, u *userSlots, kind callKind) {
	l.mu.Lock()
	defer l.mu.Unlock()
	own, _, all, _ := l.counters(u, kind)
	*own--
	if all != nil {
		*all--
	}
	if u.open() == 0 {
		delete(l.users, user)
	}
}

// eventWriter gives every write of a stream its own time limit.
type eventWriter struct {
	http.ResponseWriter
	c *http.ResponseController
}

func (w *eventWriter) Write(p []byte) (int, error) {
	_ = w.c.SetWriteDeadline(time.Now().Add(eventTimeout))
	return w.ResponseWriter.Write(p)
}

// Flush implements http.Flusher, which Connect needs for streams.
func (w *eventWriter) Flush() {
	_ = w.c.SetWriteDeadline(time.Now().Add(eventTimeout))
	_ = w.c.Flush()
}

func (w *eventWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
