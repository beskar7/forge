// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package metrics

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const empty = `{"status":"success","data":{"resultType":"vector","result":[]}}`

// server answers each query with the first reply whose key the query contains.
func server(t *testing.T, replies map[string]string) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/prom/api/v1/query" {
			t.Errorf("%s %s", r.Method, r.URL.Path)
		}
		q := r.FormValue("query")
		mu.Lock()
		seen = append(seen, q)
		mu.Unlock()
		for k, v := range replies {
			if strings.Contains(q, k) {
				_, _ = w.Write([]byte(v))
				return
			}
		}
		_, _ = w.Write([]byte(empty))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string { mu.Lock(); defer mu.Unlock(); return seen }
}

func TestRead(t *testing.T) {
	srv, seen := server(t, map[string]string{
		"count(": `{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1,"5"]}]}}`,
		"power_operations": `{"status":"success","data":{"resultType":"vector","result":[
			{"metric":{"operation":"power_on","outcome":"failed"},"value":[1,"2.03"]}]}}`,
		"_sum": `{"status":"success","warnings":["w"],"data":{"resultType":"vector","result":[{"metric":{},"value":[1,"NaN"]}]}}`,
	})
	c, err := New(Config{URL: srv.URL + "/prom/", Selector: `cluster="prod"`})
	if err != nil {
		t.Fatal(err)
	}
	got, err := c.Read(context.Background(), forgev1.GetMetricsRequest_WINDOW_WEEK)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Configured || !got.Collecting || !got.Partial || len(got.Samples) != 1 {
		t.Fatalf("got %v", got)
	}
	if s := got.Samples[0]; s.Metric != forgev1.MetricSample_METRIC_POWER_OPERATIONS || s.Group != "power_on" || s.Outcome != "failed" || s.Value != 2.03 {
		t.Errorf("sample %v", s)
	}
	for _, q := range seen() {
		if strings.Count(q, "{") != strings.Count(q, `cluster="prod"}`) {
			t.Errorf("a series lacks the selector: %s", q)
		}
		if strings.Contains(q, "increase") && !strings.Contains(q, "[7d]") {
			t.Errorf("wrong window: %s", q)
		}
	}
}

// A number that could not be read must not look like "nothing happened".
func TestReadFails(t *testing.T) {
	for name, h := range map[string]http.HandlerFunc{
		"status": func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "secret detail", http.StatusForbidden) },
		// The target would answer properly: only not going there is an error.
		"redirect": func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/elsewhere" {
				_, _ = w.Write([]byte(empty))
				return
			}
			http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
		},
		"html":  func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) },
		"large": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(make([]byte, maxResponse+10)) },
		"one query": func(w http.ResponseWriter, r *http.Request) {
			if strings.Contains(r.FormValue("query"), "cleaning") {
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			_, _ = w.Write([]byte(empty))
		},
	} {
		srv := httptest.NewServer(h)
		c, err := New(Config{URL: srv.URL})
		if err != nil {
			t.Fatal(err)
		}
		got, err := c.Read(context.Background(), forgev1.GetMetricsRequest_WINDOW_DAY)
		if err == nil {
			t.Errorf("%s: got %v", name, got)
		} else if strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: the error repeats the answer: %v", name, err)
		}
		srv.Close()
	}
}

func TestNew(t *testing.T) {
	if c, err := New(Config{}); c != nil || err != nil {
		t.Errorf("no URL: %v, %v", c, err)
	}
	for name, cfg := range map[string]Config{
		"token over http":   {URL: "http://prom", Token: "t"},
		"credentials":       {URL: "https://u:hunter2@prom"},
		"query":             {URL: "https://prom/?a=b"},
		"scheme":            {URL: "file:///etc/passwd"},
		"no URL":            {Selector: `a="b"`},
		"open selector":     {URL: "https://prom", Selector: `a="b"} or up{a="b"`},
		"unquoted selector": {URL: "https://prom", Selector: `a=b`},
		"missing CA file":   {URL: "https://prom", CAFile: "/does/not/exist"},
	} {
		c, err := New(cfg)
		if err == nil {
			t.Errorf("%s: accepted %v", name, c)
		} else if strings.Contains(err.Error(), "hunter2") {
			t.Errorf("%s: the error repeats the credentials", name)
		}
	}
	if _, err := New(Config{URL: "https://prom", Selector: `cluster="a}b",env=~"x|y"`}); err != nil {
		t.Error(err)
	}
}
