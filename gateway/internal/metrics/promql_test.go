// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package metrics

import (
	"encoding/json"
	"os"
	"testing"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// TestPromQL writes the queries with scripted series to the file named in
// FORGE_PROMQL_OUT; scripts/check-promql.sh runs it through promtool. Series
// have one sample a minute and the window is the last hour of three.
func TestPromQL(t *testing.T) {
	out := os.Getenv("FORGE_PROMQL_OUT")
	if out == "" {
		t.Skip("run by scripts/check-promql.sh")
	}
	c, err := New(Config{URL: "http://prometheus"})
	if err != nil {
		t.Fatal(err)
	}
	const (
		power  = `beskar7_controller_physicalhost_power_operations_total{operation="power_on",outcome="success",job="b7",instance=`
		start  = `process_start_time_seconds{job="b7",instance=`
		loop   = `controller_runtime_reconcile_total{controller="physicalhost",result="success",job="b7",instance=`
		prov   = `beskar7_controller_beskar7machine_provisioning_duration_seconds`
		labels = `{operation="power_on",outcome="success"}`
	)
	type sample struct {
		Labels string  `json:"labels"`
		Value  float64 `json:"value"`
	}
	type check struct {
		Expr     string   `json:"expr"`
		EvalTime string   `json:"eval_time"`
		Samples  []sample `json:"exp_samples"`
	}
	type series struct {
		Series string `json:"series"`
		Values string `json:"values"`
	}
	type test struct {
		Name     string   `json:"name"`
		Interval string   `json:"interval"`
		Series   []series `json:"input_series"`
		Checks   []check  `json:"promql_expr_test"`
	}
	exprs := map[forgev1.MetricSample_Metric]string{}
	for _, q := range c.queries("1h") {
		exprs[q.metric] = q.expr
	}
	// Prometheus extrapolates; compare whole numbers, as the console shows them.
	expect := func(expr string, s ...sample) check {
		return check{Expr: "round(" + expr + ")", EvalTime: "3h", Samples: append([]sample{}, s...)}
	}
	count := func(v float64) check {
		return expect(exprs[forgev1.MetricSample_METRIC_POWER_OPERATIONS], sample{labels, v})
	}
	restarted := expect(c.restarted("1h"), sample{"{}", 1})
	notRestarted := expect(c.restarted("1h"))

	tests := []test{
		{Name: "first event of a long-running process", Series: []series{
			{start + `"a"}`, "0x180"}, {loop + `"a"}`, "1x180"}, {power + `"a"}`, "_x150 1x30"},
		}, Checks: []check{count(1), notRestarted, expect(c.since("1h"), sample{"{}", 7200}), expect(c.collecting(), sample{"{}", 1})}},
		{Name: "old counter", Series: []series{
			{start + `"a"}`, "0x180"}, {power + `"a"}`, "5x180"},
		}, Checks: []check{count(0)}},
		{Name: "new Pod", Series: []series{
			{start + `"a"}`, "0x150"}, {loop + `"a"}`, "9x150"}, {power + `"a"}`, "7x150"},
			{start + `"b"}`, "_x150 9000x30"}, {loop + `"b"}`, "_x150 1x30"}, {power + `"b"}`, "_x150 2x30"},
		}, Checks: []check{count(2), notRestarted}},
		{Name: "collection began in the window", Series: []series{
			{start + `"a"}`, "_x150 1x30"}, {loop + `"a"}`, "_x150 500x30"}, {power + `"a"}`, "_x150 500x30"},
		}, Checks: []check{count(0), expect("("+c.since("1h")+" > bool 9000 - 60) * ("+c.since("1h")+" < bool 9000 + 120)", sample{"{}", 1})}},
		{Name: "collection began in the window, then a restart in place", Series: []series{
			{start + `"a"}`, "_x130 1x20 9060x30"}, {loop + `"a"}`, "_x130 500x20 1x30"}, {power + `"a"}`, "_x130 50x20"},
		}, Checks: []check{count(0), restarted}},
		{Name: "reset in place to a lower value", Series: []series{
			{start + `"a"}`, "0x150 9060x30"}, {loop + `"a"}`, "9x150 1x30"}, {power + `"a"}`, "7x150 3x30"},
		}, Checks: []check{count(3), restarted}},
		// The known limit: the event is lost, and the restart is reported.
		{Name: "reset in place to the same value", Series: []series{
			{start + `"a"}`, "0x150 9060x30"}, {loop + `"a"}`, "9x150 1x30"}, {power + `"a"}`, "1x150 _x5 1x25"},
		}, Checks: []check{count(0), restarted}},
		{Name: "a restart of something else", Series: []series{
			{start + `"a"}`, "0x180"}, {loop + `"a"}`, "1x180"}, {`process_start_time_seconds{job="other",instance="a"}`, "0x150 9060x30"},
		}, Checks: []check{notRestarted}},
		{Name: "mean leaves failures out", Series: []series{
			{start + `"a"}`, "0x180"},
			{prov + `_count{outcome="success",job="b7",instance="a"}`, "_x150 1x30"},
			{prov + `_sum{outcome="success",job="b7",instance="a"}`, "_x150 300x30"},
			{prov + `_count{outcome="failed",job="b7",instance="a"}`, "_x150 1x30"},
		}, Checks: []check{
			expect(exprs[forgev1.MetricSample_METRIC_PROVISIONING_SECONDS_MEAN], sample{"{}", 300}),
			expect(exprs[forgev1.MetricSample_METRIC_PROVISIONINGS], sample{`{outcome="success"}`, 1}, sample{`{outcome="failed"}`, 1}),
		}},
		{Name: "nothing recorded", Series: []series{{start + `"a"}`, "0x180"}}, Checks: []check{
			expect(exprs[forgev1.MetricSample_METRIC_PROVISIONINGS]),
			expect(exprs[forgev1.MetricSample_METRIC_PROVISIONING_SECONDS_MEAN]),
			expect(c.collecting()), expect(c.since("1h")),
		}},
	}
	for i := range tests {
		tests[i].Interval = "1m"
	}
	b, err := json.MarshalIndent(map[string]any{"evaluation_interval": "1m", "tests": tests}, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(out, b, 0o644); err != nil { //nolint:gosec // test data, read by a container
		t.Fatal(err)
	}
}
