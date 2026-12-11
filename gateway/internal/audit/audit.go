// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package audit records security-relevant gateway actions as structured log
// records on a dedicated logger. Records never contain object bodies,
// credentials or tokens.
package audit

import (
	"context"
	"log/slog"

	"github.com/beskar7/forge/gateway/internal/auth"
)

// Logger writes audit records.
type Logger struct {
	log *slog.Logger
}

// New returns an audit logger writing through log.
func New(log *slog.Logger) *Logger {
	return &Logger{log: log.With("audit", true)}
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
	Detail    string
}

// Write logs r with the identity in ctx.
func (l *Logger) Write(ctx context.Context, r Record) {
	if l == nil {
		return
	}
	user, subject := "", ""
	if id := auth.IdentityFrom(ctx); id != nil {
		user, subject = id.Username, id.Subject
	}
	l.log.LogAttrs(ctx, slog.LevelInfo, "audit",
		slog.String("user", user),
		slog.String("subject", subject),
		slog.String("action", r.Action),
		slog.String("group", r.Group),
		slog.String("kind", r.Kind),
		slog.String("namespace", r.Namespace),
		slog.String("name", r.Name),
		slog.String("uid", r.UID),
		slog.Bool("dryRun", r.DryRun),
		slog.String("outcome", r.Outcome),
		slog.String("detail", r.Detail),
	)
}
