// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package audit records who changed what through the gateway, and sessions
// (ADR-0021). Records never contain object bodies, credentials or tokens.
package audit

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// Outcomes of an audited action.
const (
	Success = "success"
	// Refused: Forge sent no write.
	Refused = "refused"
	// Failed: the API server refused the write, or a dry run did not succeed.
	Failed = "failed"
	// Unknown: no clear answer; the write may have taken effect.
	Unknown = "unknown"
)

// Field limits, in bytes. Names come from the request.
const (
	maxField = 256
	// MaxDetail is the most a record's detail holds.
	MaxDetail = 1024
	// maxFullDetail keeps a record below the 16 kB at which container
	// runtimes split log lines.
	maxFullDetail = 12 * 1024
)

// Logger writes audit records. A nil Logger writes none.
type Logger struct {
	log *slog.Logger
}

// New returns an audit logger that writes JSON lines to w. It has no level:
// the gateway's log level must not be able to silence it. Records that cannot
// be written are reported to log.
func New(w io.Writer, log *slog.Logger) *Logger {
	return &Logger{log: slog.New(slog.NewJSONHandler(reporting{w, log}, nil)).With("audit", true)}
}

// reporting logs a failed write, which slog drops.
type reporting struct {
	w   io.Writer
	log *slog.Logger
}

func (r reporting) Write(b []byte) (int, error) {
	n, err := r.w.Write(b)
	if err != nil {
		r.log.Error("an audit record was not written", "error", err)
	}
	return n, err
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
	// Full allows a detail of maxFullDetail: a cut one could hide what matters.
	Full bool
}

// scope is what the records of one request share.
type scope struct {
	id string

	mu      sync.Mutex
	target  Record
	written bool
	// sent: a write went to the API server since the last record of one.
	// doubtful: one of its attempts got no clear answer.
	sent, doubtful bool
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

// Transport sends the request ID as Audit-ID, which the API server uses for
// its own audit events, so the two logs can be matched. It also notes the
// writes it sends and whether each was answered, so that a record cannot say
// that nothing was sent, or that a write failed, when that is not known.
func Transport(next http.RoundTripper) http.RoundTripper { return transport{next} }

type transport struct{ next http.RoundTripper }

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) {
	s := scopeFrom(r.Context())
	if s == nil {
		return t.next.RoundTrip(r)
	}
	r = r.Clone(r.Context())
	r.Header.Set("Audit-ID", s.id)
	s.mu.Lock()
	// The target says so for a request that is a dry run as a whole: a
	// delete has its dry run option in the body, not in the URL.
	write := changes(r) && !s.target.DryRun
	s.sent = s.sent || write
	s.mu.Unlock()
	if !write {
		return t.next.RoundTrip(r)
	}
	res, err := t.next.RoundTrip(r)
	// The client may try again after this; that answer does not tell what
	// this attempt did.
	if err != nil || res.StatusCode >= 500 || res.StatusCode == http.StatusRequestTimeout {
		s.mu.Lock()
		s.doubtful = true
		s.mu.Unlock()
	}
	return res, err
}

// changes reports whether r can change something: not a read, a dry run by
// its URL or an access check, which is a create in form only.
func changes(r *http.Request) bool {
	return r.Method != http.MethodGet && r.Method != http.MethodHead &&
		!slices.Contains(r.URL.Query()["dryRun"], "All") &&
		!strings.HasPrefix(r.URL.Path, "/apis/authorization.k8s.io/")
}

// Name returns a Kubernetes name from a request for a record, or "(invalid)"
// for text that is no name and so could be anything, a password included.
func Name(s string) string {
	if s != "" && len(validation.IsDNS1123Subdomain(s)) > 0 {
		return "(invalid)"
	}
	return s
}

// Target names what the request acts on. Records written later in the
// request use it unless they name a kind themselves. Its Detail goes into
// records that have none.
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

// settle corrects the outcome of a write by what the transport saw.
func (s *scope) settle(r *Record) {
	if r.DryRun {
		return
	}
	switch {
	case !s.sent && (r.Outcome == Failed || r.Outcome == Unknown):
		r.Outcome = Refused
	case s.doubtful && r.Outcome == Failed:
		r.Outcome = Unknown
	}
	s.sent, s.doubtful = false, false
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
		if r.Action == "" {
			r.Action = t.Action
		}
		if r.Kind == "" {
			r.Group, r.Kind, r.Namespace, r.Name, r.UID, r.DryRun = t.Group, t.Kind, t.Namespace, t.Name, t.UID, t.DryRun
			r.Detail = cmp.Or(r.Detail, t.Detail)
		}
		s.settle(&r)
		s.mu.Unlock()
	}
	if l == nil {
		return
	}
	limit := MaxDetail
	if r.Full {
		limit = maxFullDetail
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
		slog.String("detail", short(r.Detail, limit)),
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
		slog.String("detail", short(e.Reason, MaxDetail)),
		slog.Any("groups", e.Groups),
		slog.String("client", short(e.Client, 2*maxField)),
	)
}

var wordStart = regexp.MustCompile(`([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])`)

// action derives "force-release-host" from "/pkg.Service/ForceReleaseHost".
func action(procedure string) string {
	name := procedure[strings.LastIndexByte(procedure, '/')+1:]
	return strings.ToLower(wordStart.ReplaceAllString(name, "$1$3-$2$4"))
}

// Interceptor gives every call that can change something a request ID, and
// writes a record for it when its handler wrote none: a request that was
// refused before a write, or one that had nothing to change. A write that
// was sent but not recorded, because the handler panicked or lacks the code,
// is recorded as unknown. Calls count as changing unless the API declares
// them free of side effects, so a new one is covered without being listed
// here.
//
// messages says whether a refusal's message is recorded. It must be false for
// services whose messages can quote credentials or cloud-config.
func (l *Logger) Interceptor(messages bool) connect.Interceptor {
	return connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			if req.Spec().IdempotencyLevel == connect.IdempotencyNoSideEffects {
				return next(ctx, req)
			}
			var err error
			id := make([]byte, 16)
			if _, err := rand.Read(id); err != nil {
				return nil, connect.NewError(connect.CodeInternal, errors.New("no randomness for the request ID"))
			}
			s := &scope{id: hex.EncodeToString(id), target: Record{Action: action(req.Spec().Procedure)}}
			ctx = context.WithValue(ctx, scopeKey{}, s)
			var res connect.AnyResponse
			returned := false
			defer func() { l.finish(ctx, s, returned, err, messages) }() // after a panic, too
			res, err = next(ctx, req)
			returned = true
			return res, err
		}
	})
}

// finish records what the handler of the request did not.
func (l *Logger) finish(ctx context.Context, s *scope, returned bool, err error, messages bool) {
	s.mu.Lock()
	written, sent := s.written, s.sent
	s.mu.Unlock()
	if written && !sent {
		return
	}
	r := Record{Outcome: Success, Detail: "nothing to change"}
	switch {
	case !returned:
		r = Record{Outcome: Refused, Code: connect.CodeInternal.String(), Detail: "the gateway failed while handling the request"}
	case err != nil:
		r = Record{Outcome: Refused, Code: connect.CodeOf(err).String()}
		var ce *connect.Error
		if messages && errors.As(err, &ce) {
			r.Detail = ce.Message()
		}
	}
	if sent {
		r.Outcome = Unknown
		r.Detail = "a write was sent, but its result was not recorded"
	}
	l.Write(ctx, r)
}
