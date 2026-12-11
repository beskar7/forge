// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

//go:build e2e

package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

// localPhase reports whether the script deployed Forge with local accounts.
func localPhase() bool { return os.Getenv("FORGE_E2E_PHASE") == "local" }

type localCredentials struct {
	Users map[string]string `json:"users"`
	// Hashes of the accounts, so the test can rewrite the account file.
	Hashes map[string]string `json:"hashes"`
}

func (b *browser) localLogin(user, password string, mod func(*http.Request)) int {
	b.t.Helper()
	body, _ := json.Marshal(map[string]string{"username": user, "password": password})
	req, err := http.NewRequest(http.MethodPost, forgeURL+"/auth/local/login", strings.NewReader(string(body)))
	if err != nil {
		b.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", forgeURL)
	req.Header.Set("X-Forge-Login", "1")
	if mod != nil {
		mod(req)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		b.t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

// writeAccounts replaces the account Secret, as an administrator would.
func writeAccounts(t *testing.T, dir, yaml string) {
	t.Helper()
	cmd := exec.Command("kubectl", "--kubeconfig", filepath.Join(dir, "kubeconfig"), "-n", "forge-e2e",
		"create", "secret", "generic", "forge-local-accounts", "--from-file=accounts.yaml=/dev/stdin",
		"--dry-run=client", "-o", "yaml")
	cmd.Stdin = strings.NewReader(yaml)
	manifest, err := cmd.Output()
	if err != nil {
		t.Fatalf("render secret: %v", err)
	}
	apply := exec.Command("kubectl", "--kubeconfig", filepath.Join(dir, "kubeconfig"), "apply", "-f", "-")
	apply.Stdin = strings.NewReader(string(manifest))
	if out, err := apply.CombinedOutput(); err != nil {
		t.Fatalf("apply secret: %v: %s", err, out)
	}
}

func TestLocalAccounts(t *testing.T) {
	if !localPhase() {
		t.Skip("local accounts phase not deployed (FORGE_E2E_PHASE=local)")
	}
	e := load(t)
	dir := os.Getenv("FORGE_E2E_DIR")
	raw, err := os.ReadFile(filepath.Join(dir, "local-credentials.json"))
	if err != nil {
		t.Fatal(err)
	}
	var lc localCredentials
	if err := json.Unmarshal(raw, &lc); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	listHosts := func(b *browser) error {
		_, err := b.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		return err
	}

	t.Run("identity provider routes are absent", func(t *testing.T) {
		b := e.browser(t)
		// Proxies may still route a request or two to the old pod just
		// after the rollout; give that a few seconds to settle.
		var last string
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(time.Second) {
			rctx, cancel := context.WithTimeout(ctx, 8*time.Second)
			req, err := http.NewRequestWithContext(rctx, http.MethodGet, forgeURL+"/auth/login", nil)
			if err != nil {
				cancel()
				t.Fatal(err)
			}
			resp, err := b.client.Do(req)
			cancel()
			if err != nil {
				last = err.Error()
				continue
			}
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusNotFound {
				return
			}
			last = fmt.Sprintf("status %d", resp.StatusCode)
		}
		t.Fatalf("/auth/login never returned 404: last %s", last)
	})

	t.Run("login CSRF and refusals", func(t *testing.T) {
		b := e.browser(t)
		if c := b.localLogin("lena", lc.Users["lena"], func(r *http.Request) { r.Header.Del("X-Forge-Login") }); c != http.StatusForbidden {
			t.Fatalf("without login header: %d", c)
		}
		if c := b.localLogin("lena", lc.Users["lena"], func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); c != http.StatusForbidden {
			t.Fatalf("foreign origin: %d", c)
		}
		if c := b.localLogin("lena", "not-the-password", nil); c != http.StatusUnauthorized {
			t.Fatalf("wrong password: %d", c)
		}
		if c := b.localLogin("nobody", "not-the-password", nil); c != http.StatusUnauthorized {
			t.Fatalf("unknown user: %d", c)
		}
		if code, _ := b.session(); code != http.StatusUnauthorized {
			t.Fatalf("session after refusals: %d", code)
		}
	})

	lena := e.browser(t)
	oscar := e.browser(t)
	for name, b := range map[string]*browser{"lena": lena, "oscar": oscar} {
		if c := b.localLogin(name, lc.Users[name], nil); c != http.StatusNoContent {
			t.Fatalf("login %s: %d", name, c)
		}
	}

	t.Run("identity mapping and RBAC", func(t *testing.T) {
		code, s := lena.session()
		if code != http.StatusOK || s.Username != "forge:lena" || strings.Join(s.Groups, ",") != "forge:viewers" {
			t.Fatalf("lena session = %d %+v", code, s)
		}
		if err := listHosts(lena); err != nil {
			t.Fatalf("viewer list: %v", err)
		}
		got, err := lena.api().Get(ctx, connect.NewRequest(&forgev1.GetRequest{Ref: &forgev1.ObjectRef{Kind: templateKind, Namespace: hostsNS, Name: "e2e-template"}}))
		if err != nil {
			t.Fatal(err)
		}
		_, err = lena.api().Update(ctx, connect.NewRequest(&forgev1.UpdateRequest{Object: &forgev1.Object{Json: setLabel(t, object(t, got.Msg.Object), "owner", "lena")}}))
		wantCode(t, err, connect.CodePermissionDenied)

		if _, s := oscar.session(); s.Username != "forge:oscar" || strings.Join(s.Groups, ",") != "forge:operators" {
			t.Fatalf("oscar session %+v", s)
		}
	})

	t.Run("lockout after repeated failures", func(t *testing.T) {
		b := e.browser(t)
		for i := 0; i < 5; i++ {
			b.localLogin("lockme", "wrong-password-"+string(rune('a'+i)), nil)
		}
		if c := b.localLogin("lockme", lc.Users["lockme"], nil); c != http.StatusUnauthorized {
			t.Fatalf("locked account signed in: %d", c)
		}
	})

	t.Run("disabling an account in the Secret ends its sessions", func(t *testing.T) {
		writeAccounts(t, dir, `accounts:
  - username: lena
    passwordHash: "`+lc.Hashes["lena"]+`"
    groups: [viewers]
    disabled: true
  - username: oscar
    passwordHash: "`+lc.Hashes["oscar"]+`"
    groups: [operators]
`)
		start := time.Now()
		// The kubelet syncs Secret volumes within about a minute; the
		// gateway rereads the file every 10 s.
		deadline := start.Add(150 * time.Second)
		for {
			err := listHosts(lena)
			if connect.CodeOf(err) == connect.CodeUnauthenticated {
				break
			}
			if err != nil {
				t.Fatalf("unexpected error while waiting: %v", err)
			}
			if time.Now().After(deadline) {
				t.Fatal("lena's session survived disabling her account")
			}
			time.Sleep(3 * time.Second)
		}
		t.Logf("session ended %s after the Secret update", time.Since(start).Round(time.Second))
		if c := lena.localLogin("lena", lc.Users["lena"], nil); c != http.StatusUnauthorized {
			t.Fatalf("disabled account signed in: %d", c)
		}
		if err := listHosts(oscar); err != nil {
			t.Fatalf("unchanged account lost its session: %v", err)
		}
	})
}
