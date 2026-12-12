// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package metrics reads what the Beskar7 controllers recorded from a
// Prometheus server the administrator configured. Queries are fixed: nothing
// a user sends reaches PromQL (ADR-0018).
package metrics

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	queryTimeout = 10 * time.Second
	maxResponse  = 1 << 20
	maxSamples   = 100
)

// Config describes the Prometheus server.
type Config struct {
	// URL is the base URL, with a path prefix if the server has one.
	URL string
	// Selector holds label matchers that pick this management cluster on a
	// server that collects several, such as cluster="prod".
	Selector string
	// Token is sent as a bearer token; it needs an https URL.
	Token string
	// CAFile adds trusted CAs for this server only.
	CAFile string
}

// Client queries one Prometheus server.
type Client struct {
	endpoint string
	selector string
	token    string
	http     *http.Client
}

// Label matchers without a comma or brace outside of quotes, so that the
// selector cannot end the braces it is placed in.
var selectorRE = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*(=|!=|=~|!~)"([^"\\\n]|\\.)*"(,[a-zA-Z_][a-zA-Z0-9_]*(=|!=|=~|!~)"([^"\\\n]|\\.)*")*$`)

// New returns a client, or nil when no URL is configured.
func New(cfg Config) (*Client, error) {
	if cfg.URL == "" {
		if cfg.Selector != "" || cfg.Token != "" || cfg.CAFile != "" {
			return nil, errors.New("a Prometheus selector, token or CA file is set without a URL")
		}
		return nil, nil
	}
	// The messages do not repeat the URL: it may hold credentials.
	u, err := url.Parse(cfg.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("the Prometheus URL must be an absolute http or https URL")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("the Prometheus URL must not contain credentials, a query or a fragment")
	}
	if cfg.Token != "" && u.Scheme != "https" {
		return nil, errors.New("a Prometheus token needs an https URL")
	}
	if cfg.Selector != "" && !selectorRE.MatchString(cfg.Selector) {
		return nil, errors.New(`the Prometheus selector must be label matchers such as cluster="prod"`)
	}
	tr, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, errors.New("unexpected default transport")
	}
	tr = tr.Clone()
	if cfg.CAFile != "" {
		pem, err := os.ReadFile(cfg.CAFile)
		if err != nil {
			return nil, fmt.Errorf("read the Prometheus CA file: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("the Prometheus CA file %s contains no PEM certificates", cfg.CAFile)
		}
		tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &Client{
		endpoint: u.JoinPath("api/v1/query").String(),
		selector: cfg.Selector,
		token:    cfg.Token,
		http: &http.Client{
			Transport: tr,
			Timeout:   queryTimeout,
			// A redirect could carry the token elsewhere.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

type query struct {
	metric forgev1.MetricSample_Metric
	// group and outcome are the labels reported; either may be empty.
	group, outcome string
	expr           string
}

// beskar7Controllers are the names controller-runtime gives the controllers
// of Beskar7; other providers export the same metric.
const beskar7Controllers = `controller=~"physicalhost|physicalhostpool|beskar7machine|beskar7machine-nodeproviderid|beskar7cluster"`

// series builds a selector from a metric name and matchers.
func (c *Client) series(name, matchers string) string {
	m := []string{}
	for _, s := range []string{matchers, c.selector} {
		if s != "" {
			m = append(m, s)
		}
	}
	return name + "{" + strings.Join(m, ",") + "}"
}

// count is how much a counter grew in the window, for each series.
//
// increase() ignores the value a series starts with. Beskar7 creates most
// series with their first event, and its events are rare, so that value is
// added when the series began in the window. It did when the target was
// already scraped at the start of the window without it, or when every process
// seen in the window also started in it. Otherwise Prometheus may only have
// begun to look, and the value may be old.
//
// A process that restarts under the same labels can reach the old value
// before increase() sees a drop. That cannot be repaired here: see restarted.
func (c *Client) count(name, matchers, window string) string {
	s := c.series(name, matchers)
	start := c.series("process_start_time_seconds", "")
	grown := fmt.Sprintf("increase(%s[%s])", s, window)
	began := fmt.Sprintf("(min_over_time(%s[%s]) unless %s offset %s)", s, window, s, window)
	seen := fmt.Sprintf("(%s offset %s or min_over_time(%s[%s]) > time() - %s)",
		start, window, start, window, strconv.Itoa(int(windowSeconds[window])))
	return fmt.Sprintf("(%s + (%s and on (job, instance) %s or %s * 0))", grown, began, seen, grown)
}

// collecting has a result while Prometheus receives the metrics.
func (c *Client) collecting() string {
	return "count(" + c.series("controller_runtime_reconcile_total", beskar7Controllers) + ")"
}

// since is when the first metrics in the window were seen, to the step.
func (c *Client) since(window string) string {
	return fmt.Sprintf("min(min_over_time(timestamp(%s)[%s:%ds]))",
		c.series("controller_runtime_reconcile_total", beskar7Controllers), window, int(step(window)))
}

func step(window string) float64 { return windowSeconds[window] / 240 }

// restarted has a result when a Beskar7 process changed its start time under
// the same labels.
func (c *Client) restarted(window string) string {
	return fmt.Sprintf("count((changes(%s[%s]) > 0) and on (job, instance) count_over_time(%s[%s]))",
		c.series("process_start_time_seconds", ""), window,
		c.series("controller_runtime_reconcile_total", beskar7Controllers), window)
}

var windowSeconds = map[string]float64{"1h": 3600, "1d": 86400, "7d": 604800}

func (c *Client) queries(window string) []query {
	const (
		p    = "beskar7_controller_"
		prov = p + "beskar7machine_provisioning_duration_seconds"
	)
	sum := func(by, name, matchers string) string {
		return "sum by (" + by + ") (" + c.count(name, matchers, window) + ")"
	}
	ok := `outcome="success"`
	return []query{
		// Not beskar7_controller_reconciliation_total: Beskar7
		// (seen up to v0.15.1) records it for clusters only.
		{forgev1.MetricSample_METRIC_RECONCILES, "controller", "", sum("controller", "controller_runtime_reconcile_total", beskar7Controllers)},
		{forgev1.MetricSample_METRIC_RECONCILE_ERRORS, "controller", "", sum("controller", "controller_runtime_reconcile_total", beskar7Controllers+`,result="error"`)},
		{forgev1.MetricSample_METRIC_BMC_CONNECTIONS, "outcome", "", sum("outcome", p+"physicalhost_redfish_connections_total", "")},
		{forgev1.MetricSample_METRIC_POWER_OPERATIONS, "operation", "outcome", sum("operation, outcome", p+"physicalhost_power_operations_total", "")},
		{forgev1.MetricSample_METRIC_PROVISIONINGS, "outcome", "", sum("outcome", prov+"_count", "")},
		{forgev1.MetricSample_METRIC_PROVISIONING_SECONDS_MEAN, "", "", "sum(" + c.count(prov+"_sum", ok, window) + ") / (sum(" + c.count(prov+"_count", ok, window) + ") > 0)"},
		// Without success: Beskar7 also counts one for each look at a host
		// that the machine already holds.
		{forgev1.MetricSample_METRIC_UNMET_CLAIMS, "outcome", "", sum("outcome", "beskar7_host_claim_attempts_total", `outcome!="success"`)},
		{forgev1.MetricSample_METRIC_CLEANINGS, "outcome", "", sum("outcome", p+"physicalhost_cleaning_total", "")},
		{forgev1.MetricSample_METRIC_DIGEST_FAILURES, "outcome", "", sum("outcome", p+"target_image_digest_resolutions_total", `outcome!~"success|canceled"`)},
	}
}

func windowOf(w forgev1.GetMetricsRequest_Window) string {
	switch w {
	case forgev1.GetMetricsRequest_WINDOW_HOUR:
		return "1h"
	case forgev1.GetMetricsRequest_WINDOW_WEEK:
		return "7d"
	default:
		return "1d"
	}
}

// Read runs all queries. One failure fails the whole read, so that a missing
// number never looks like "nothing happened".
func (c *Client) Read(ctx context.Context, w forgev1.GetMetricsRequest_Window) (*forgev1.GetMetricsResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	window := windowOf(w)
	queries := c.queries(window)
	results := make([]result, len(queries))
	var collecting, since, restarted result
	var (
		wg    sync.WaitGroup
		once  sync.Once
		first error
	)
	run := func(out *result, expr string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var err error
			if *out, err = c.query(ctx, expr); err != nil {
				once.Do(func() {
					first = err
					cancel()
				})
			}
		}()
	}
	run(&collecting, c.collecting())
	run(&since, c.since(window))
	run(&restarted, c.restarted(window))
	for i, q := range queries {
		run(&results[i], q.expr)
	}
	wg.Wait()
	if first != nil {
		return nil, first
	}
	out := &forgev1.GetMetricsResponse{
		Configured: true,
		Collecting: len(collecting.samples) > 0,
		Restarted:  len(restarted.samples) > 0,
		Partial:    collecting.partial || since.partial || restarted.partial,
	}
	// Two steps and a scrape interval late is no late start.
	if len(since.samples) > 0 {
		if t := since.samples[0].value; t > float64(time.Now().Unix())-windowSeconds[window]+2*step(window)+120 {
			out.CollectedSince = int64(t)
		}
	}
	for i, r := range results {
		out.Partial = out.Partial || r.partial
		for _, s := range r.samples {
			out.Samples = append(out.Samples, &forgev1.MetricSample{
				Metric: queries[i].metric, Group: s.labels[queries[i].group], Outcome: s.labels[queries[i].outcome], Value: s.value,
			})
		}
	}
	return out, nil
}

type sample struct {
	labels map[string]string
	value  float64
}

type result struct {
	samples []sample
	partial bool
}

// query runs an instant query that returns a vector. Errors name the kind of
// failure only; the server's text is for the log of the caller.
func (c *Client) query(ctx context.Context, expr string) (result, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, strings.NewReader(url.Values{"query": {expr}}.Encode()))
	if err != nil {
		return result{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return result{}, fmt.Errorf("query Prometheus: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		return result{}, fmt.Errorf("read the Prometheus answer: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return result{}, &StatusError{Code: resp.StatusCode}
	}
	if len(body) > maxResponse {
		return result{}, errors.New("the Prometheus answer is too large")
	}
	var r struct {
		Status   string   `json:"status"`
		Warnings []string `json:"warnings"`
		Data     struct {
			ResultType string `json:"resultType"`
			Result     []struct {
				Metric map[string]string `json:"metric"`
				Value  [2]any            `json:"value"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &r); err != nil || r.Status != "success" || r.Data.ResultType != "vector" {
		return result{}, errors.New("the server did not answer like Prometheus")
	}
	out := result{partial: len(r.Warnings) > 0}
	for _, s := range r.Data.Result {
		text, _ := s.Value[1].(string)
		v, err := strconv.ParseFloat(text, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			out.partial = true
			continue
		}
		if len(out.samples) == maxSamples {
			out.partial = true
			break
		}
		out.samples = append(out.samples, sample{s.Metric, v})
	}
	return out, nil
}

// StatusError is an HTTP status other than 200.
type StatusError struct{ Code int }

func (e *StatusError) Error() string { return fmt.Sprintf("Prometheus answered with HTTP %d", e.Code) }
