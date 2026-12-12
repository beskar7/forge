// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"context"
	"errors"
	"strings"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/beskar7/forge/gateway/internal/kube"
)

// ToConnect maps Kubernetes and gateway errors to Connect errors with
// sanitized messages. API server validation messages are passed through
// (sanitized) because operators need them to correct their input; transport
// and internal errors are replaced with a generic message.
func ToConnect(err error) error {
	if err == nil {
		return nil
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		return err
	}
	var pe *ProtectedChangeError
	if errors.As(err, &pe) {
		return connect.NewError(connect.CodeInvalidArgument, pe)
	}
	if errors.Is(err, kube.ErrNoIdentity) {
		return connect.NewError(connect.CodeUnauthenticated, errors.New("no authenticated identity"))
	}
	if errors.Is(err, context.Canceled) {
		return connect.NewError(connect.CodeCanceled, errors.New("request canceled"))
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return connect.NewError(connect.CodeDeadlineExceeded, errors.New("request timed out"))
	}
	var se apierrors.APIStatus
	if errors.As(err, &se) {
		msg := errors.New(errorText(se.Status().Message))
		switch {
		case apierrors.IsNotFound(err):
			return connect.NewError(connect.CodeNotFound, msg)
		case apierrors.IsForbidden(err):
			return connect.NewError(connect.CodePermissionDenied, msg)
		case apierrors.IsUnauthorized(err):
			// The gateway's own credentials were rejected: a deployment fault,
			// not the caller's.
			return connect.NewError(connect.CodeUnavailable, errors.New("the gateway could not authenticate to the management cluster"))
		case apierrors.IsConflict(err):
			return connect.NewError(connect.CodeAborted, msg)
		case apierrors.IsAlreadyExists(err):
			return connect.NewError(connect.CodeAlreadyExists, msg)
		case apierrors.IsInvalid(err), apierrors.IsBadRequest(err):
			return connect.NewError(connect.CodeInvalidArgument, msg)
		case apierrors.IsGone(err), apierrors.IsResourceExpired(err):
			return connect.NewError(connect.CodeOutOfRange, msg)
		case apierrors.IsTooManyRequests(err):
			return connect.NewError(connect.CodeResourceExhausted, msg)
		case apierrors.IsTimeout(err), apierrors.IsServerTimeout(err):
			return connect.NewError(connect.CodeDeadlineExceeded, msg)
		case apierrors.IsMethodNotSupported(err):
			return connect.NewError(connect.CodeUnimplemented, msg)
		case apierrors.IsServiceUnavailable(err), apierrors.IsInternalError(err):
			return connect.NewError(connect.CodeUnavailable, errors.New("the management cluster API is unavailable"))
		}
		return connect.NewError(connect.CodeUnknown, msg)
	}
	return connect.NewError(connect.CodeUnavailable, errors.New("the management cluster API is unavailable"))
}

// maxErrorText is more than any useful message has.
const maxErrorText = 8 << 10

// errorText is an API server message fit to show. Some repeat the whole
// object, so it is cut, with a margin first so that the cut does not hide
// from SanitizeText what a credential looks like.
func errorText(s string) string {
	const margin = 1 << 10
	long := len(s) > maxErrorText
	if len(s) > maxErrorText+margin {
		s = s[:maxErrorText+margin]
	}
	s = SanitizeText(s)
	if long {
		s = strings.ToValidUTF8(s[:min(len(s), maxErrorText)], "") + "… (shortened)"
	}
	return s
}
