// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import "net/http"

// Event is a sign-in or session event for the audit log.
type Event struct {
	// Action is sign-in (only when refused), session-start, session-change,
	// session-end or request (one refused by the origin or CSRF check).
	Action  string
	Refused bool
	// Reason says why, for refusals and session ends.
	Reason   string
	Username string
	Subject  string
	Groups   []string
	// Session is the session's Ref, never its ID.
	Session string
	// Client is the forwarded address chain. A client can prepend to it.
	Client string
}

func (a *Authenticator) event(e Event) {
	if a.cfg.OnEvent != nil {
		a.cfg.OnEvent(e)
	}
}

func (a *Authenticator) sessionEvent(action string, sess *Session, reason string, r *http.Request) {
	e := Event{Action: action, Reason: reason, Username: sess.Identity.Username, Subject: sess.Identity.Subject,
		Session: sess.Ref()}
	if action != "session-end" {
		e.Groups = sess.Identity.Groups
	}
	if r != nil {
		e.Client = clientKey(r)
	}
	a.event(e)
}

func (a *Authenticator) requestRefused(r *http.Request, sess *Session, reason string) {
	a.event(Event{Action: "request", Refused: true, Reason: reason, Username: sess.Identity.Username,
		Subject: sess.Identity.Subject, Session: sess.Ref(), Client: clientKey(r)})
}

func (a *Authenticator) signInRefused(r *http.Request, username, reason string) {
	a.event(Event{Action: "sign-in", Refused: true, Reason: reason, Username: username, Client: clientKey(r)})
}
