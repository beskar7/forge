// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package controllerlog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// logOf serves a log of n lines as Kubernetes does: the newest ones asked
// for, beginning with the oldest of them.
func logOf(n int, line func(i int) string) (*[]int, func(context.Context, int) (io.ReadCloser, error)) {
	asked := &[]int{}
	return asked, func(_ context.Context, lines int) (io.ReadCloser, error) {
		*asked = append(*asked, lines)
		r, w := io.Pipe()
		go func() {
			for i := max(0, n-lines); i < n; i++ {
				if _, err := io.WriteString(w, stamp+line(i)+"\n"); err != nil {
					return
				}
			}
			_ = w.Close()
		}()
		return r, nil
	}
}

func last(r *Result) string { return r.Lines[len(r.Lines)-1].Message }

func TestReadNewestLines(t *testing.T) {
	asked, open := logOf(3000, func(i int) string { return fmt.Sprintf(`{"msg":"line %d"}`, i) })
	r, err := Read(t.Context(), 500, open)
	if err != nil || len(r.Lines) != 500 || last(r) != "line 2999" || r.Asked != 500 || r.OlderLeftOut || !slices.Equal(*asked, []int{500}) {
		t.Fatalf("%v, %v", r, err)
	}
	// An empty log is not an error.
	_, open = logOf(0, nil)
	if r, err := Read(t.Context(), 500, open); err != nil || len(r.Lines) != 0 {
		t.Fatalf("%v, %v", r, err)
	}
}

func TestReadKeepsTheNewestOfALargeAnswer(t *testing.T) {
	_, open := logOf(2000, func(i int) string { return fmt.Sprintf(`{"msg":"line %d","x":"%s"}`, i, strings.Repeat("a b ", 1000)) })
	r, err := Read(t.Context(), 2000, open)
	if err != nil || last(r) != "line 1999" || !r.OlderLeftOut {
		t.Fatalf("%v", err)
	}
	total := 0
	for _, l := range r.Lines {
		total += size(l)
	}
	if total > maxAnswer || total < maxAnswer/2 {
		t.Errorf("%d bytes", total)
	}
}

// A read that ends before the newest line must not look like the current
// state.
func TestReadAsksAgainForFewer(t *testing.T) {
	asked, open := logOf(3000, func(i int) string { return fmt.Sprintf(`{"msg":"line %d","x":"%s"}`, i, strings.Repeat("ab", 8<<10)) })
	r, err := Read(t.Context(), 2000, open)
	if err != nil || last(r) != "line 2999" || r.Asked != 200 || !slices.Equal(*asked, []int{2000, 200}) {
		t.Fatalf("asked %v, %v", *asked, err)
	}
	asked, open = logOf(3000, func(i int) string { return strings.Repeat("ab", 100<<10) })
	if r, err := Read(t.Context(), 2000, open); !errors.Is(err, ErrNewest) || r != nil || len(*asked) != 2 {
		t.Fatalf("asked %v, %v", *asked, err)
	}
}

func TestReadTimeLimits(t *testing.T) {
	defer func(a, b time.Duration) { readTime, firstReadTime = a, b }(readTime, firstReadTime)
	readTime, firstReadTime = 300*time.Millisecond, 100*time.Millisecond
	var tries []int
	slow := func(answers int) func(context.Context, int) (io.ReadCloser, error) {
		tries = nil
		return func(ctx context.Context, lines int) (io.ReadCloser, error) {
			tries = append(tries, lines)
			if len(tries) == answers {
				return io.NopCloser(strings.NewReader(stamp + `{"msg":"new"}` + "\n")), nil
			}
			r, w := io.Pipe()
			go func() {
				_, _ = io.WriteString(w, stamp+`{"msg":"old"}`+"\n")
				<-ctx.Done()
				_ = w.CloseWithError(ctx.Err())
			}()
			return r, nil
		}
	}
	if r, err := Read(t.Context(), 500, slow(2)); err != nil || last(r) != "new" || !slices.Equal(tries, []int{500, 50}) {
		t.Errorf("tries %v, %v", tries, err)
	}
	start := time.Now()
	if _, err := Read(t.Context(), 500, slow(0)); !errors.Is(err, ErrNewest) || time.Since(start) > 2*time.Second {
		t.Errorf("after %v: %v", time.Since(start), err)
	}
}

func TestReadPassesErrorsOn(t *testing.T) {
	want := errors.New("forbidden")
	n := 0
	_, err := Read(t.Context(), 500, func(context.Context, int) (io.ReadCloser, error) { n++; return nil, want })
	if !errors.Is(err, want) || n != 1 {
		t.Errorf("%d tries, %v", n, err)
	}
}

func TestReadEndlessLine(t *testing.T) {
	body := stamp + `{"msg":"a"}` + "\n" + stamp + strings.Repeat("word ", 1<<20) + "hunter2\n" + stamp + `{"msg":"b"}` + "\n"
	r, err := Read(t.Context(), 500, func(context.Context, int) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(body)), nil })
	if err != nil || len(r.Lines) != 3 || !r.Lines[1].Shortened || len(r.Lines[1].Message) > maxShown+10 || last(r) != "b" {
		t.Fatalf("%v", err)
	}
	// Without a line break at the end, as a line that is just being written.
	r, err = Read(t.Context(), 500, func(context.Context, int) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader(stamp + `{"msg":"a"}`)), nil
	})
	if err != nil || len(r.Lines) != 1 || r.Lines[0].Kind != forgev1.LogLine_KIND_LINE {
		t.Fatalf("%v, %v", r, err)
	}
}

// The runtime stores a long line in pieces: half a secret has no form.
func TestReadLineStillBeingWritten(t *testing.T) {
	for _, end := range []string{"dial https://root:hunter2", "join abcdef.hunter2", `{"msg":"x","password":"hunter2`} {
		body := stamp + `{"msg":"a"}` + "\n" + stamp + end
		r, err := Read(t.Context(), 500, func(context.Context, int) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(body)), nil })
		if err != nil || len(r.Lines) != 2 || !r.Lines[1].Shortened || strings.Contains(all(r.Lines[1]), "hunter2") {
			t.Errorf("%q: %v, %v", end, r, err)
		}
	}
}

// A connection that breaks leaves old lines, not the newest.
func TestReadBrokenConnection(t *testing.T) {
	_, err := Read(t.Context(), 500, func(context.Context, int) (io.ReadCloser, error) {
		return io.NopCloser(io.MultiReader(strings.NewReader(stamp+`{"msg":"old"}`+"\n"), iotest.ErrReader(errors.New("reset")))), nil
	})
	if !errors.Is(err, ErrNewest) {
		t.Errorf("got %v", err)
	}
}

// A full first try of ordinary lines must fit into its time by far.
func BenchmarkRead(b *testing.B) {
	line := `{"level":"info","ts":"2026-12-30T10:11:12Z","logger":"controller.physicalhost","msg":"Reconciling PhysicalHost","controller":"physicalhost",` +
		`"PhysicalHost":{"name":"worker-01","namespace":"metal"},"reconcileID":"0a1b2c3d-0000-4000-8000-000000000000","address":"https://bmc-01.example.test/redfish/v1"}`
	_, open := logOf(2000, func(int) string { return line })
	b.SetBytes(int64(2000 * len(line)))
	for b.Loop() {
		if _, err := Read(b.Context(), 2000, open); err != nil {
			b.Fatal(err)
		}
	}
}
