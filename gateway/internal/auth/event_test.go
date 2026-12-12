// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// record collects events; a callback that takes the store's lock would hang
// if it were called while the store is locked.
func record(a *Authenticator) *[]Event {
	var got []Event
	a.cfg.OnEvent = func(e Event) {
		a.store.Len()
		got = append(got, e)
	}
	return &got
}

func TestSessionEvents(t *testing.T) {
	a, accounts, mux := newLocalAuth(t)
	got := record(a)
	now := time.Now()
	a.store.now = func() time.Time { return now }
	signIn := func() *http.Cookie {
		t.Helper()
		c := sessionCookie(localLogin(mux, `{"username":"alice","password":"correct horse battery"}`, nil))
		if c == nil {
			t.Fatal("no session")
		}
		return c
	}
	last := func(action, reason string) Event {
		t.Helper()
		e := (*got)[len(*got)-1]
		if e.Action != action || e.Reason != reason {
			t.Fatalf("last event %+v, want %s %q", e, action, reason)
		}
		return e
	}

	localLogin(mux, `{"username":"alice","password":"wrong"}`, nil)
	if e := last("sign-in", "invalid credentials"); !e.Refused || e.Username != "alice" || e.Client != "10.1.2.3" {
		t.Fatalf("%+v", e)
	}
	c := signIn()
	start := last("session-start", "")
	if start.Username != "forge:alice" || len(start.Groups) != 1 || start.Session == "" ||
		strings.Contains(c.Value, start.Session) {
		t.Fatalf("%+v", start)
	}

	r := httptest.NewRequest("POST", "/forge.v1alpha1.ResourceService/Delete", nil)
	r.AddCookie(c)
	a.Middleware(http.NotFoundHandler()).ServeHTTP(httptest.NewRecorder(), r)
	if e := last("request", "missing or invalid CSRF token"); !e.Refused || e.Session != start.Session {
		t.Fatalf("%+v", e)
	}

	now = now.Add(2 * time.Hour)
	a.store.Sweep()
	if e := last("session-end", "expired"); e.Session != start.Session || e.Username != "forge:alice" {
		t.Fatalf("%+v", e)
	}

	now = time.Now()
	signIn()
	acct := accounts.accts["alice"]
	acct.Groups = []string{"admins"}
	accounts.set("alice", acct)
	a.AccountsChanged()
	last("session-end", accountChanged)
	if a.store.Len() != 0 {
		t.Fatal("session survived")
	}
}

func TestIdleAndEvictedSessionsAreReported(t *testing.T) {
	a := newDevAuth(t)
	got := record(a)
	now := time.Unix(1000, 0)
	a.store.now, a.store.idleTimeout, a.store.maxPerUser = func() time.Time { return now }, time.Minute, 1
	for range 2 {
		if _, err := a.store.Create(Identity{Username: "u"}, nil, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(2 * time.Minute)
	a.store.Sweep()
	var reasons []string
	for _, e := range *got {
		reasons = append(reasons, e.Reason)
	}
	if s := strings.Join(reasons, ","); s != "too many sessions of this user,idle" {
		t.Fatalf("reasons %s", s)
	}
}

func TestRefusedRefreshIsReported(t *testing.T) {
	a, sess := oidcRefreshAuth(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
	})
	got := record(a)
	if _, err := a.refresh(context.Background(), sess); err == nil {
		t.Fatal("refresh succeeded")
	}
	if len(*got) != 1 || (*got)[0].Reason != "identity provider refused the refresh" {
		t.Fatalf("%+v", *got)
	}
}
