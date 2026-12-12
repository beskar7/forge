// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package audit records who changed what through the gateway, and sessions
// (ADR-0021). Records never contain object bodies, credentials or tokens.
package audit

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// Outcomes of an audited action.
const (
	Success = "success"
	// Refused: Forge did not send the write.
	Refused = "refused"
	// Failed: the API server refused the write.
	Failed = "failed"
	// Unknown: no clear answer; the write may have taken effect.
	Unknown = "unknown"
)

// Field limits, in bytes. Names come from the request.
const (
	maxField  = 256
	maxDetail = 1024
)

// Logger writes audit records. A nil Logger writes none.
type Logger struct {
	log *slog.Logger
}

// New returns an audit logger that writes JSON lines to w. It has no level:
// the gateway's log level must not be able to silence it.
func New(w io.Writer) *Logger {
	return &Logger{log: slog.New(slog.NewJSONHandler(w, nil)).With("audit", true)}
}

// Record describes one audited action.
type Record struct {
	Action    string
	Group     string
	Kind      string
	Namespace string
	Name      string
	UID       string
	DryRun    bool
	Outcome   string
	// Code is the Connect code of an action that did not succeed.
	Code   string
	Detail string
}

// scope is what the records of one request share.
type scope struct {
	id string

	mu      sync.Mutex
	target  Record
	written bool
}

type scopeKey struct{}

func scopeFrom(ctx context.Context) *scope {
	s, _ := ctx.Value(scopeKey{}).(*scope)
	return s
}

// RequestID returns the ID of the audited request ctx belongs to, or "".
func RequestID(ctx context.Context) string {
	if s := scopeFrom(ctx); s != nil {
		return s.id
	}
	return ""
}

// Target names what the request acts on. Records written later in the
// request use it unless they name a kind themselves.
func Target(ctx context.Context, r Record) {
	s := scopeFrom(ctx)
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r.Action = s.target.Action
	s.target = r
}

// Result maps the answer to a write sent to the API server to an outcome and
// code. answer is the API client's error, mapped the Connect error for it.
func Result(answer, mapped error, dryRun bool) (outcome, code string) {
	if answer == nil {
		return Success, ""
	}
	c := connect.CodeOf(mapped)
	var status apierrors.APIStatus
	refused := errors.As(answer, &status) && status.Status().Code >= 400 && status.Status().Code < 500 &&
		status.Status().Code != http.StatusRequestTimeout
	if !dryRun && !refused {
		switch c {
		case connect.CodeCanceled, connect.CodeDeadlineExceeded, connect.CodeUnavailable, connect.CodeInternal, connect.CodeUnknown:
			return Unknown, c.String()
		}
	}
	return Failed, c.String()
}

func short(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "") + "..."
}

// Write logs r with the identity, session and request in ctx.
func (l *Logger) Write(ctx context.Context, r Record) {
	if s := scopeFrom(ctx); s != nil {
		s.mu.Lock()
		s.written = true
		t := s.target
		s.mu.Unlock()
		if r.Action == "" {
			r.Action = t.Action
		}
		if r.Kind == "" {
			r.Group, r.Kind, r.Namespace, r.Name, r.UID, r.DryRun = t.Group, t.Kind, t.Namespace, t.Name, t.UID, t.DryRun
		}
	}
	if l == nil {
		return
	}
	user, subject, session := "", "", ""
	if id := auth.IdentityFrom(ctx); id != nil {
		user, subject = id.Username, id.Subject
	}
	if sess := auth.SessionFrom(ctx); sess != nil {
		session = sess.Ref()
	}
	l.log.LogAttrs(ctx, slog.LevelInfo, "audit",
		slog.String("user", user),
		slog.String("subject", subject),
		slog.String("session", session),
		slog.String("request", RequestID(ctx)),
		slog.String("action", r.Action),
		slog.String("group", short(r.Group, maxField)),
		slog.String("kind", short(r.Kind, maxField)),
		slog.String("namespace", short(r.Namespace, maxField)),
		slog.String("name", short(r.Name, maxField)),
		slog.String("uid", short(r.UID, maxField)),
		slog.Bool("dryRun", r.DryRun),
		slog.String("outcome", r.Outcome),
		slog.String("code", r.Code),
		slog.String("detail", short(r.Detail, maxDetail)),
	)
}

// Session logs a sign-in or session event.
func (l *Logger) Session(e auth.Event) {
	if l == nil {
		return
	}
	l.log.LogAttrs(context.Background(), slog.LevelInfo, "audit",
		slog.String("user", short(e.Username, maxField)),
		slog.String("subject", short(e.Subject, maxField)),
		slog.String("session", e.Session),
		slog.String("action", e.Action),
		slog.String("outcome", map[bool]string{true: Refused, false: Success}[e.Refused]),
		slog.String("detail", short(e.Reason, maxDetail)),
		slog.Any("groups", e.Groups),
		slog.String("client", short(e.Client, 2*maxField)),
	)
}

var wordStart = regexp.MustCompile(`([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])`)

// action derives "force-release" from "/pkg.Service/ForceRelease".
func action(procedure string) string {
	name := procedure[strings.LastIndexByte(procedure, '/')+1:]
	return strings.ToLower(wordStart.ReplaceAllString(name, "$1$3-$2$4"))
}

// Interceptor gives every call that can change something a request ID, and
// writes a record for it when its handler wrote none: a request that was
// refused before a write, or one that had nothing to change. Calls count as
// changing unless the API declares them free of side effects, so a new one is
// covered without being listed here.
//
// messages says whether a refusal's message is recorded. It must be false for
// services whose messages can quote credentials or cloud-config.
func (l *Logger) Interceptor(messages bool) connect.Interceptor {
	return connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			if req.Spec().IdempotencyLevel == connect.IdempotencyNoSideEffects {
				return next(ctx, req)
			}
			id := make([]byte, 16)
			if _, err := rand.Read(id); err != nil {
				return nil, connect.NewError(connect.CodeInternal, errors.New("no randomness for the request ID"))
			}
			s := &scope{id: hex.EncodeToString(id), target: Record{Action: action(req.Spec().Procedure)}}
			ctx = context.WithValue(ctx, scopeKey{}, s)
			res, err := next(ctx, req)
			s.mu.Lock()
			written := s.written
			s.mu.Unlock()
			if written {
				return res, err
			}
			r := Record{Outcome: Success, Detail: "nothing to change"}
			if err != nil {
				r = Record{Outcome: Refused, Code: connect.CodeOf(err).String()}
				var ce *connect.Error
				if messages && errors.As(err, &ce) {
					r.Detail = ce.Message()
				}
			}
			l.Write(ctx, r)
			return res, err
		}
	})
}
