// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"flag"
	"io"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"sigs.k8s.io/yaml"
)

// These tests keep docs/operations/settings.md complete. They read files
// outside the Go module, whose changes the test cache does not notice, so
// "make gateway-test" runs them with -count=1.
const (
	settingsDoc    = "../../../docs/operations/settings.md"
	chartValues    = "../../../charts/forge/values.yaml"
	frontendDocker = "../../../frontend/Dockerfile"
)

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path) //nolint:gosec // constant paths in this repository
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// docTables returns the rows of all tables whose first column has the given
// heading, each cell trimmed.
func docTables(t *testing.T, heading string) [][]string {
	t.Helper()
	var rows [][]string
	in := false
	columns := 0
	for _, line := range strings.Split(readFile(t, settingsDoc), "\n") {
		if !strings.HasPrefix(line, "|") {
			in = false
			continue
		}
		cells := strings.Split(strings.Trim(line, "|"), "|")
		for i := range cells {
			cells[i] = strings.TrimSpace(cells[i])
		}
		switch {
		case cells[0] == heading:
			in, columns = true, len(cells)
		case !in || strings.HasPrefix(cells[0], "--"):
		case len(cells) != columns:
			t.Errorf("%d cells instead of %d: %s", len(cells), columns, line)
		default:
			rows = append(rows, cells)
		}
	}
	if len(rows) == 0 {
		t.Fatalf("no table with the heading %q", heading)
	}
	return rows
}

// code returns the content of a cell that is one code span.
func code(t *testing.T, cell string) string {
	t.Helper()
	s := strings.TrimSuffix(strings.TrimPrefix(cell, "`"), "`")
	if len(s) != len(cell)-2 || strings.Contains(s, "`") {
		t.Errorf("%q is not one code span", cell)
	}
	return s
}

// lookup returns the value at a dotted path.
func lookup(values any, path string) (any, bool) {
	for _, key := range strings.Split(path, ".") {
		m, ok := values.(map[string]any)
		if !ok {
			return nil, false
		}
		if values, ok = m[key]; !ok {
			return nil, false
		}
	}
	return values, true
}

func parseYAML(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := yaml.Unmarshal([]byte(s), &v); err != nil {
		t.Fatalf("%q: %v", s, err)
	}
	return v
}

func TestSettingsDocHasEveryChartValue(t *testing.T) {
	values := parseYAML(t, readFile(t, chartValues))
	documented := map[string]bool{}
	for _, row := range docTables(t, "Value") {
		path := code(t, row[0])
		if documented[path] {
			t.Errorf("%s is documented twice", path)
		}
		documented[path] = true
		got, ok := lookup(values, path)
		if !ok {
			t.Errorf("%s is documented but not in the chart", path)
			continue
		}
		if want := parseYAML(t, code(t, row[1])); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: documented default %v, the chart has %v", path, want, got)
		}
	}
	// A row covers everything below its path.
	var walk func(path string, v any)
	walk = func(path string, v any) {
		if documented[path] {
			return
		}
		m, ok := v.(map[string]any)
		if !ok || len(m) == 0 {
			t.Errorf("chart value %s is not documented", path)
			return
		}
		for key, child := range m {
			walk(strings.TrimPrefix(path+"."+key, "."), child)
		}
	}
	walk("", values)
}

func gatewayFlags() map[string]*flag.Flag {
	fs := flag.NewFlagSet("forge-gateway", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	registerFlags(fs, &options{})
	flags := map[string]*flag.Flag{}
	fs.VisitAll(func(f *flag.Flag) { flags[f.Name] = f })
	return flags
}

var envName = regexp.MustCompile(`"(FORGE_[A-Z0-9_]+|KUBECONFIG|GOMEMLIMIT)"`)

func TestSettingsDocHasEveryFlagAndVariable(t *testing.T) {
	// The names of all variables the program reads, which must not be set
	// here: they would change the defaults.
	read := map[string]bool{}
	for _, m := range envName.FindAllStringSubmatch(readFile(t, "main.go"), -1) {
		read[m[1]] = true
	}
	for name := range read {
		t.Setenv(name, "") // restores the variable after the test
		if err := os.Unsetenv(name); err != nil {
			t.Fatal(err)
		}
	}

	values := parseYAML(t, readFile(t, chartValues))
	chartValue := func(name, cell string) {
		if cell == "none" || strings.HasPrefix(cell, "fixed: ") {
			return
		}
		if path := code(t, strings.TrimPrefix(cell, "set with ")); path != "" {
			if _, ok := lookup(values, path); !ok {
				t.Errorf("%s: the chart has no value %s", name, path)
			}
		}
	}

	flags := gatewayFlags()
	documentedVars := map[string]bool{}
	documentedFlags := map[string]bool{}
	for _, row := range docTables(t, "Flag") {
		name := strings.TrimPrefix(code(t, row[0]), "--")
		f, ok := flags[name]
		if !ok {
			t.Errorf("--%s is documented but does not exist", name)
			continue
		}
		if documentedFlags[name] {
			t.Errorf("--%s is documented twice", name)
		}
		documentedFlags[name] = true

		want := code(t, row[2])
		if want == `""` {
			want = ""
		}
		if d, err := time.ParseDuration(want); err == nil && want != "0" && strings.Trim(want, "0123456789") != "" {
			want = d.String()
		}
		if f.DefValue != want {
			t.Errorf("--%s: documented default %q, the gateway has %q", name, want, f.DefValue)
		}
		chartValue("--"+name, row[4])

		if row[1] == "none" {
			guess := "FORGE_" + strings.ToUpper(strings.ReplaceAll(name, "-", "_"))
			if read[guess] {
				t.Errorf("--%s has the variable %s", name, guess)
			}
			continue
		}
		variable := code(t, row[1])
		documentedVars[variable] = true
		t.Run(variable, func(t *testing.T) {
			t.Setenv(variable, "from-the-environment")
			if got := gatewayFlags()[name].DefValue; got != "from-the-environment" {
				t.Errorf("%s does not set --%s", variable, name)
			}
		})
	}
	for name := range flags {
		if !documentedFlags[name] {
			t.Errorf("--%s is not documented", name)
		}
	}

	for _, row := range docTables(t, "Variable") {
		name := code(t, row[0])
		if len(row) == 3 && strings.HasPrefix(row[1], "`") {
			// The frontend's table has a default instead of a chart value.
			if want := name + "=" + code(t, row[1]); !strings.Contains(readFile(t, frontendDocker), want) {
				t.Errorf("the frontend image does not set %s", want)
			}
			continue
		}
		if !read[name] {
			t.Errorf("%s is documented but the gateway does not read it", name)
		}
		documentedVars[name] = true
		chartValue(name, row[2])
	}
	for name := range read {
		if !documentedVars[name] {
			t.Errorf("the variable %s is not documented", name)
		}
	}
}
