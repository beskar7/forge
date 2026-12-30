// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package controllerlog

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"time"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	// DefaultLines and MaxLines bound the lines of one answer.
	DefaultLines = 500
	MaxLines     = 2000
	// maxAnswer bounds an answer, in bytes.
	maxAnswer = 1 << 20
	// What is read from the API server for one answer, and by the first try.
	maxRead, firstRead = 16 << 20, 12 << 20
)

// How long the tries may take, all together and the first. Variables for
// tests.
var (
	readTime      = 20 * time.Second
	firstReadTime = 12 * time.Second
)

// ErrNewest is returned when the end of the log could not be reached: what
// was read would be old lines that look like the current ones.
var ErrNewest = errors.New("the newest lines could not be read: the log is too large, or the node too slow")

// Result is one answer.
type Result struct {
	Lines []*forgev1.LogLine // oldest first
	// Asked is how many lines the last try asked for.
	Asked        int
	OlderLeftOut bool
	Failed       int32
}

// Read returns the newest lines of a log. open asks Kubernetes for that many
// lines, with timestamps, which it sends beginning with the oldest. If a
// limit is reached before the end, Read asks once more for far fewer. An
// error of open is returned as it is.
func Read(ctx context.Context, lines int, open func(ctx context.Context, lines int) (io.ReadCloser, error)) (*Result, error) {
	ctx, cancel := context.WithTimeout(ctx, readTime)
	defer cancel()
	res, err := try(ctx, lines, firstRead, firstReadTime, open)
	if err == nil || ctx.Err() != nil || !errors.Is(err, ErrNewest) {
		return res, err
	}
	// The runtime stores at most 16 KiB of a line in one piece, so these fit.
	return try(ctx, min(max(lines/10, 10), 200), maxRead-firstRead, readTime, open)
}

func try(ctx context.Context, lines int, limit int64, timeout time.Duration, open func(context.Context, int) (io.ReadCloser, error)) (*Result, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, err := open(ctx, lines)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ErrNewest
		}
		return nil, err
	}
	defer func() { _ = body.Close() }()
	// One more byte tells a log that just fits from one that was cut.
	lr := &io.LimitedReader{R: body, N: limit + 1}
	r := bufio.NewReaderSize(lr, maxRaw)
	res := &Result{Asked: lines}
	c := &cleaner{}
	total := 0
	for {
		raw, err := r.ReadSlice('\n')
		cut := errors.Is(err, bufio.ErrBufferFull)
		var l *forgev1.LogLine
		if len(raw) > 0 {
			if !cut && err == nil {
				raw = raw[:len(raw)-1]
			}
			if !cut && err != nil {
				// The rest of this line is not written yet, unless it is
				// a whole object.
				_, text, _ := bytes.Cut(raw, []byte(" "))
				cut = !json.Valid(text)
			}
			l = c.line(raw, cut)
		}
		for errors.Is(err, bufio.ErrBufferFull) { // Skip the rest of it.
			_, err = r.ReadSlice('\n')
		}
		if lr.N <= 0 || ctx.Err() != nil {
			return nil, ErrNewest
		}
		if l != nil {
			res.Lines = append(res.Lines, l)
			total += size(l)
			for total > maxAnswer {
				total -= size(res.Lines[0])
				res.Lines[0] = nil
				res.Lines = res.Lines[1:]
				res.OlderLeftOut = true
			}
		}
		if err == nil {
			continue
		}
		if !errors.Is(err, io.EOF) {
			return nil, ErrNewest
		}
		res.Failed = c.failed
		return res, nil
	}
}
