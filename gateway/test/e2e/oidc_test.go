//go:build e2e

// Package e2e drives a deployed Forge (Helm chart, both images) through a
// real OIDC login against a dedicated Keycloak. It is started by
// scripts/e2e-oidc.sh, which creates a disposable kind cluster, generates the
// test CA and per-run credentials, and passes their location in
// FORGE_E2E_DIR.
package e2e

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/tools/clientcmd"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
)

const (
	forgeURL    = "https://forge.forge.test:28443"
	keycloakURL = "https://keycloak.forge.test:28443"
	edgeAddr    = "127.0.0.1:28443"
	hostsNS     = "forge-e2e-hosts"
	bindingVal  = "hmac-sha256:e2e-not-a-real-binding"
	// accessTokenLifespan in the realm is 45 s; the gateway refreshes 30 s
	// before expiry. Waiting longer than the lifespan forces a refresh.
	pastTokenExpiry = 50 * time.Second
)

var (
	hostKind     = &forgev1.KindRef{Group: "infrastructure.cluster.x-k8s.io", Kind: "PhysicalHost"}
	templateKind = &forgev1.KindRef{Group: "infrastructure.cluster.x-k8s.io", Kind: "Beskar7MachineTemplate"}
	hostGVR      = schema.GroupVersionResource{Group: "infrastructure.cluster.x-k8s.io", Version: "v1beta2", Resource: "physicalhosts"}
	templateGVR  = schema.GroupVersionResource{Group: "infrastructure.cluster.x-k8s.io", Version: "v1beta2", Resource: "beskar7machinetemplates"}
)

type credentials struct {
	Users map[string]string `json:"users"`
	Admin struct {
		Username string `json:"username"`
		Password string `json:"password"`
	} `json:"admin"`
}

type env struct {
	creds credentials
	roots *x509.CertPool
	admin dynamic.Interface
}

func load(t *testing.T) *env {
	t.Helper()
	dir := os.Getenv("FORGE_E2E_DIR")
	if dir == "" {
		t.Fatal("FORGE_E2E_DIR is not set; run scripts/e2e-oidc.sh")
	}
	e := &env{roots: x509.NewCertPool()}
	pem, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	if !e.roots.AppendCertsFromPEM(pem) {
		t.Fatal("no test CA certificate")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "credentials.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &e.creds); err != nil {
		t.Fatal(err)
	}
	cfg, err := clientcmd.BuildConfigFromFlags("", filepath.Join(dir, "kubeconfig"))
	if err != nil {
		t.Fatal(err)
	}
	e.admin = dynamic.NewForConfigOrDie(cfg)
	return e
}

// browser is a cookie-keeping HTTP client that reaches *.forge.test through
// the edge, trusting only the test CA.
type browser struct {
	t      *testing.T
	client *http.Client
	csrf   string
}

func (e *env) browser(t *testing.T) *browser {
	jar, _ := cookiejar.New(nil)
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: e.roots, MinVersion: tls.VersionTLS12},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || !strings.HasSuffix(host, ".forge.test") {
				return nil, fmt.Errorf("e2e browser refuses to dial %s", addr)
			}
			return dialer.DialContext(ctx, network, edgeAddr)
		},
		ForceAttemptHTTP2: true,
	}
	return &browser{t: t, client: &http.Client{Jar: jar, Transport: tr, Timeout: 30 * time.Second}}
}

// loginError reports where a login that did not succeed ended.
type loginError struct {
	final  *url.URL
	status int
}

func (e *loginError) Error() string {
	return fmt.Sprintf("login ended at %s with status %d", e.final, e.status)
}

var jwtLike = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.`)

var formAction = regexp.MustCompile(`<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"`)

// login performs the authorization code flow through Keycloak's login form.
func (b *browser) login(user, password string) error {
	resp, err := b.client.Get(forgeURL + "/auth/login?redirect=" + url.QueryEscape("/hosts"))
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.HasPrefix(resp.Request.URL.String(), keycloakURL+"/realms/forge/") {
		return fmt.Errorf("login did not reach Keycloak: %s", resp.Request.URL)
	}
	m := formAction.FindSubmatch(body)
	if m == nil {
		return errors.New("no Keycloak login form")
	}
	action := html.UnescapeString(string(m[1]))
	resp, err = b.client.PostForm(action, url.Values{"username": {user}, "password": {password}, "credentialId": {""}})
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	final := resp.Request.URL
	if resp.StatusCode != http.StatusOK || final.Host != "forge.forge.test:28443" || final.Path != "/hosts" {
		return &loginError{final: final, status: resp.StatusCode}
	}
	return nil
}

type sessionInfo struct {
	Authenticated bool     `json:"authenticated"`
	Username      string   `json:"username"`
	Groups        []string `json:"groups"`
	Email         string   `json:"email"`
	CSRFToken     string   `json:"csrfToken"`
}

func (b *browser) session() (int, sessionInfo) {
	b.t.Helper()
	resp, err := b.client.Get(forgeURL + "/auth/session")
	if err != nil {
		b.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var s sessionInfo
	_ = json.NewDecoder(resp.Body).Decode(&s)
	if s.CSRFToken != "" {
		b.csrf = s.CSRFToken
	}
	return resp.StatusCode, s
}

// api returns a Connect client sending what the Forge frontend sends: the
// page origin and the session's CSRF token.
func (b *browser) api() forgev1alpha1connect.ResourceServiceClient {
	return forgev1alpha1connect.NewResourceServiceClient(b.client, forgeURL, connect.WithInterceptors(connect.UnaryInterceptorFunc(
		func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				req.Header().Set("Origin", forgeURL)
				if b.csrf != "" {
					req.Header().Set("X-Forge-CSRF", b.csrf)
				}
				return next(ctx, req)
			}
		}), headerStream{b}))
}

// headerStream adds the same headers to streaming calls.
type headerStream struct{ b *browser }

func (h headerStream) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc { return next }
func (h headerStream) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return func(ctx context.Context, spec connect.Spec) connect.StreamingClientConn {
		conn := next(ctx, spec)
		conn.RequestHeader().Set("Origin", forgeURL)
		if h.b.csrf != "" {
			conn.RequestHeader().Set("X-Forge-CSRF", h.b.csrf)
		}
		return conn
	}
}
func (h headerStream) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return next
}

func wantCode(t *testing.T, err error, code connect.Code) {
	t.Helper()
	if err == nil {
		t.Fatalf("want %v, got success", code)
	}
	if got := connect.CodeOf(err); got != code {
		t.Fatalf("want %v, got %v: %v", code, got, err)
	}
}

func object(t *testing.T, o *forgev1.Object) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(o.Json, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func setLabel(t *testing.T, obj map[string]any, key, value string) []byte {
	t.Helper()
	md := obj["metadata"].(map[string]any)
	labels, _ := md["labels"].(map[string]any)
	if labels == nil {
		labels = map[string]any{}
		md["labels"] = labels
	}
	labels[key] = value
	b, err := json.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestOIDC(t *testing.T) {
	if localPhase() {
		t.Skip("Forge is deployed with local accounts in this phase")
	}
	e := load(t)
	ctx := context.Background()

	t.Run("unauthenticated", func(t *testing.T) {
		b := e.browser(t)
		if code, _ := b.session(); code != http.StatusUnauthorized {
			t.Fatalf("session status = %d", code)
		}
		_, err := b.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		wantCode(t, err, connect.CodeUnauthenticated)
	})

	t.Run("unverified email refused", func(t *testing.T) {
		// Keycloak authenticates uma; Forge's callback must refuse her.
		b := e.browser(t)
		err := b.login("uma", e.creds.Users["uma"])
		var le *loginError
		if !errors.As(err, &le) || le.final.Host != "forge.forge.test:28443" || le.final.Path != "/auth/callback" ||
			le.status != http.StatusUnauthorized {
			t.Fatalf("want Forge's callback to refuse with 401, got %v", err)
		}
		if code, _ := b.session(); code != http.StatusUnauthorized {
			t.Fatalf("session status = %d", code)
		}
	})

	alice := e.browser(t)
	olivia := e.browser(t)
	eve := e.browser(t)
	for name, b := range map[string]*browser{"alice": alice, "olivia": olivia, "eve": eve} {
		if err := b.login(name, e.creds.Users[name]); err != nil {
			t.Fatalf("login %s: %v", name, err)
		}
	}

	t.Run("identity mapping", func(t *testing.T) {
		for _, tc := range []struct {
			b      *browser
			user   string
			groups []string
		}{
			{alice, "forge:alice@forge.test", []string{"forge:viewers"}},
			{olivia, "forge:olivia@forge.test", []string{"forge:operators"}},
			// eve's only group is not in allowedGroups.
			{eve, "forge:eve@forge.test", nil},
		} {
			code, s := tc.b.session()
			if code != http.StatusOK || !s.Authenticated || s.Username != tc.user {
				t.Fatalf("session = %d %+v, want user %s", code, s, tc.user)
			}
			if strings.Join(s.Groups, ",") != strings.Join(tc.groups, ",") {
				t.Fatalf("%s groups = %v, want %v", tc.user, s.Groups, tc.groups)
			}
			if s.CSRFToken == "" {
				t.Fatalf("%s has no CSRF token", tc.user)
			}
		}
		for name, b := range map[string]*browser{"alice": alice, "olivia": olivia, "eve": eve} {
			cookies := b.client.Jar.Cookies(&url.URL{Scheme: "https", Host: "forge.forge.test:28443", Path: "/"})
			if len(cookies) == 0 {
				t.Fatalf("%s has no session cookie", name)
			}
			for _, c := range cookies {
				if jwtLike.MatchString(c.Value) || len(c.Value) > 256 {
					t.Fatalf("%s cookie %s looks like a token; tokens must stay in the gateway", name, c.Name)
				}
			}
		}
	})

	t.Run("viewer reads, redacted, cannot edit", func(t *testing.T) {
		api := alice.api()
		list, err := api.List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		if len(list.Msg.Items) != 1 {
			t.Fatalf("want 1 host, got %d", len(list.Msg.Items))
		}
		if strings.Contains(string(list.Msg.Items[0].Json), bindingVal) {
			t.Fatal("binding annotation value reached the browser")
		}
		got, err := api.Get(ctx, connect.NewRequest(&forgev1.GetRequest{Ref: &forgev1.ObjectRef{Kind: templateKind, Namespace: hostsNS, Name: "e2e-template"}}))
		if err != nil {
			t.Fatal(err)
		}
		body := setLabel(t, object(t, got.Msg.Object), "owner", "alice")
		_, err = api.Update(ctx, connect.NewRequest(&forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
		wantCode(t, err, connect.CodePermissionDenied)
	})

	t.Run("operator edits machine templates, not hosts", func(t *testing.T) {
		api := olivia.api()
		got, err := api.Get(ctx, connect.NewRequest(&forgev1.GetRequest{Ref: &forgev1.ObjectRef{Kind: templateKind, Namespace: hostsNS, Name: "e2e-template"}}))
		if err != nil {
			t.Fatal(err)
		}
		body := setLabel(t, object(t, got.Msg.Object), "owner", "olivia")
		if _, err := api.Update(ctx, connect.NewRequest(&forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}})); err != nil {
			t.Fatalf("operator update: %v", err)
		}
		live, err := e.admin.Resource(templateGVR).Namespace(hostsNS).Get(ctx, "e2e-template", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if live.GetLabels()["owner"] != "olivia" {
			t.Fatalf("labels = %v", live.GetLabels())
		}
		if mf := live.GetManagedFields(); len(mf) == 0 || mf[len(mf)-1].Manager != "beskar7-forge" {
			t.Logf("field managers: %+v", mf)
		}

		host, err := api.Get(ctx, connect.NewRequest(&forgev1.GetRequest{Ref: &forgev1.ObjectRef{Kind: hostKind, Namespace: hostsNS, Name: "e2e-host-1"}}))
		if err != nil {
			t.Fatal(err)
		}
		body = setLabel(t, object(t, host.Msg.Object), "owner", "olivia")
		_, err = api.Update(ctx, connect.NewRequest(&forgev1.UpdateRequest{Object: &forgev1.Object{Json: body}}))
		wantCode(t, err, connect.CodePermissionDenied)
	})

	t.Run("filtered group grants nothing", func(t *testing.T) {
		_, err := eve.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		wantCode(t, err, connect.CodePermissionDenied)
	})

	t.Run("csrf and origin", func(t *testing.T) {
		post := func(headers map[string]string) int {
			req, _ := http.NewRequest(http.MethodPost, forgeURL+"/forge.v1alpha1.ResourceService/List",
				strings.NewReader(`{"kind":{"group":"infrastructure.cluster.x-k8s.io","kind":"PhysicalHost"},"namespace":"`+hostsNS+`"}`))
			req.Header.Set("Content-Type", "application/json")
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			resp, err := alice.client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			return resp.StatusCode
		}
		if got := post(map[string]string{"Origin": forgeURL, "X-Forge-CSRF": alice.csrf}); got != http.StatusOK {
			t.Fatalf("valid request = %d", got)
		}
		if got := post(map[string]string{"Origin": forgeURL}); got != http.StatusForbidden {
			t.Fatalf("missing CSRF = %d", got)
		}
		if got := post(map[string]string{"Origin": forgeURL, "X-Forge-CSRF": olivia.csrf}); got != http.StatusForbidden {
			t.Fatalf("another session's CSRF token = %d", got)
		}
		if got := post(map[string]string{"Origin": "https://evil.forge.test:28443", "X-Forge-CSRF": alice.csrf}); got != http.StatusForbidden {
			t.Fatalf("foreign origin = %d", got)
		}
	})

	t.Run("watch through both proxies", func(t *testing.T) {
		wctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		api := alice.api()
		list, err := api.List(wctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		if err != nil {
			t.Fatal(err)
		}
		stream, err := api.Watch(wctx, connect.NewRequest(&forgev1.WatchRequest{Kind: hostKind, Namespace: hostsNS, ResourceVersion: list.Msg.ResourceVersion}))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = stream.Close() }()
		live, err := e.admin.Resource(hostGVR).Namespace(hostsNS).Get(wctx, "e2e-host-1", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		labels := live.GetLabels()
		labels["watched"] = "yes"
		live.SetLabels(labels)
		if _, err := e.admin.Resource(hostGVR).Namespace(hostsNS).Update(wctx, live, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		for stream.Receive() {
			ev := stream.Msg()
			if ev.Type != forgev1.WatchResponse_TYPE_MODIFIED {
				continue
			}
			if strings.Contains(string(ev.Object.Json), bindingVal) {
				t.Fatal("watch event carried the binding annotation value")
			}
			if object(t, ev.Object)["metadata"].(map[string]any)["labels"].(map[string]any)["watched"] == "yes" {
				return
			}
		}
		t.Fatalf("no MODIFIED event: %v", stream.Err())
	})

	t.Run("refresh and revocation", func(t *testing.T) {
		// The documented revocation procedure is disabling the user at the
		// IdP: Keycloak then refuses every refresh, offline tokens included.
		// eve only gets the admin sign-out, which does not reliably revoke
		// offline tokens; her result is recorded, not relied on. Olivia is
		// untouched and proves that refresh works.
		kc := keycloakAdmin(t, e)
		kc.disable(t, kc.userID(t, "alice"))
		kc.post(t, "/admin/realms/forge/users/"+kc.userID(t, "eve")+"/logout")

		t.Logf("waiting %s for access tokens to expire", pastTokenExpiry)
		time.Sleep(pastTokenExpiry)

		if _, err := olivia.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS})); err != nil {
			t.Fatalf("olivia after token expiry (refresh): %v", err)
		}
		_, err := alice.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		wantCode(t, err, connect.CodeUnauthenticated)
		if code, _ := alice.session(); code != http.StatusUnauthorized {
			t.Fatalf("revoked session status = %d", code)
		}
		_, err = eve.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		t.Logf("eve after admin sign-out only (not relied on): code %v", connect.CodeOf(err))
	})

	t.Run("logout", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodPost, forgeURL+"/auth/logout", nil)
		req.Header.Set("Origin", forgeURL)
		req.Header.Set("X-Forge-CSRF", olivia.csrf)
		noFollow := *olivia.client
		noFollow.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		resp, err := noFollow.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode >= 300 && resp.StatusCode < 400 || resp.StatusCode >= 400 {
			t.Fatalf("logout status %d: %s", resp.StatusCode, body)
		}
		t.Logf("logout response: %d %s", resp.StatusCode, strings.TrimSpace(string(body)))
		if code, _ := olivia.session(); code != http.StatusUnauthorized {
			t.Fatalf("session after logout = %d", code)
		}
		_, err = olivia.api().List(ctx, connect.NewRequest(&forgev1.ListRequest{Kind: hostKind, Namespace: hostsNS}))
		wantCode(t, err, connect.CodeUnauthenticated)
	})
}

// keycloakAdmin is a minimal client for the Keycloak admin REST API.
type kcAdmin struct {
	b     *browser
	token string
}

func keycloakAdmin(t *testing.T, e *env) *kcAdmin {
	t.Helper()
	b := e.browser(t)
	resp, err := b.client.PostForm(keycloakURL+"/realms/master/protocol/openid-connect/token", url.Values{
		"grant_type": {"password"}, "client_id": {"admin-cli"},
		"username": {e.creds.Admin.Username}, "password": {e.creds.Admin.Password},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var tok struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tok); err != nil || tok.AccessToken == "" {
		t.Fatalf("keycloak admin token: status %d %v", resp.StatusCode, err)
	}
	return &kcAdmin{b: b, token: tok.AccessToken}
}

func (k *kcAdmin) do(t *testing.T, method, path string, payload ...string) []byte {
	t.Helper()
	var rd io.Reader
	if len(payload) > 0 {
		rd = strings.NewReader(payload[0])
	}
	req, _ := http.NewRequest(method, keycloakURL+path, rd)
	req.Header.Set("Authorization", "Bearer "+k.token)
	if rd != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := k.b.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		t.Fatalf("%s %s: %d %s", method, path, resp.StatusCode, body)
	}
	return body
}

func (k *kcAdmin) post(t *testing.T, path string)      { k.do(t, http.MethodPost, path) }
func (k *kcAdmin) put(t *testing.T, path, body string) { k.do(t, http.MethodPut, path, body) }

func (k *kcAdmin) userID(t *testing.T, username string) string {
	t.Helper()
	var users []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(k.do(t, http.MethodGet, "/admin/realms/forge/users?exact=true&username="+url.QueryEscape(username)), &users); err != nil || len(users) != 1 {
		t.Fatalf("user %s: %v", username, err)
	}
	return users[0].ID
}

// disable sets enabled=false on the full user representation (read, modify,
// write), which Keycloak's user profile validation accepts.
func (k *kcAdmin) disable(t *testing.T, id string) {
	t.Helper()
	var user map[string]any
	if err := json.Unmarshal(k.do(t, http.MethodGet, "/admin/realms/forge/users/"+id), &user); err != nil {
		t.Fatal(err)
	}
	user["enabled"] = false
	body, err := json.Marshal(user)
	if err != nil {
		t.Fatal(err)
	}
	k.put(t, "/admin/realms/forge/users/"+id, string(body))
}
