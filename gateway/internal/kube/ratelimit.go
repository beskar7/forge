// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package kube

import (
	"sync"
	"time"

	"k8s.io/client-go/util/flowcontrol"
)

// userLimits holds one rate limiter per user for requests to the API server.
// Clients are built per request, and would otherwise each start with a fresh
// allowance, which is no limit at all.
type userLimits struct {
	qps   float32
	burst int

	mu    sync.Mutex
	users map[string]*userLimit
	swept time.Time
}

type userLimit struct {
	flowcontrol.RateLimiter
	used time.Time
}

// limitIdle is far longer than an allowance takes to refill, so forgetting an
// idle user gives nothing away.
const limitIdle = 10 * time.Minute

func (l *userLimits) get(user string, now time.Time) flowcontrol.RateLimiter {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.swept) > time.Minute {
		l.swept = now
		for k, u := range l.users {
			if now.Sub(u.used) > limitIdle {
				delete(l.users, k)
			}
		}
	}
	u := l.users[user]
	if u == nil {
		u = &userLimit{RateLimiter: flowcontrol.NewTokenBucketRateLimiter(l.qps, l.burst)}
		l.users[user] = u
	}
	u.used = now
	return u.RateLimiter
}
