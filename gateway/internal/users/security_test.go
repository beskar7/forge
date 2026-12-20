// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package users

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/gen/forge/v1alpha1/forgev1alpha1connect"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/localaccounts"
)

// Findings of the security review before 0.1.0: the service with its audit
// interceptor against a stand-in for the API server, called as forge:admin.

type oneCluster struct{ c *kube.Cluster }

func (o oneCluster) Resolve(*forgev1.ClusterRef) (*kube.Cluster, error) { return o.c, nil }

func js(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func status(code int, reason, msg string) metav1.Status {
	return metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure",
		Code: int32(code), Reason: metav1.StatusReason(reason), Message: msg} //nolint:gosec // an HTTP status
}

func stack(t *testing.T, api http.HandlerFunc, mod func(*Config)) (forgev1alpha1connect.UserManagementServiceClient, *bytes.Buffer) {
	t.Helper()
	a := httptest.NewServer(api)
	t.Cleanup(a.Close)
	c, err := kube.New("x", "x", &rest.Config{Host: a.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := testService(true).cfg
	cfg.AccountMatches = func(id *auth.Identity, a *localaccounts.Account) bool {
		return !a.Disabled && id.Credential == a.Fingerprint()
	}
	if mod != nil {
		mod(&cfg)
	}
	buf := &bytes.Buffer{}
	al := audit.New(buf, slog.New(slog.DiscardHandler))
	_, h := forgev1alpha1connect.NewUserManagementServiceHandler(NewService(oneCluster{c}, al, cfg), connect.WithInterceptors(al.Interceptor(false)))
	id := &auth.Identity{Username: "forge:admin", Credential: (&localaccounts.Account{PasswordHash: testHash()}).Fingerprint()}
	g := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), id)))
	}))
	t.Cleanup(g.Close)
	return forgev1alpha1connect.NewUserManagementServiceClient(g.Client(), g.URL), buf
}

var testHash = sync.OnceValue(func() string {
	h, err := localaccounts.HashPassword("password-of-twelve")
	if err != nil {
		panic(err)
	}
	return h
})

// accountsAPI serves the account Secret at version 1 and takes updates.
// answer may answer an update itself.
func accountsAPI(t *testing.T, accounts []localaccounts.Account, answer func(http.ResponseWriter, *corev1.Secret) bool) http.HandlerFunc {
	t.Helper()
	data, err := localaccounts.Marshal(accounts)
	if err != nil {
		t.Fatal(err)
	}
	return func(w http.ResponseWriter, r *http.Request) {
		sec := corev1.Secret{TypeMeta: metav1.TypeMeta{Kind: "Secret", APIVersion: "v1"},
			ObjectMeta: metav1.ObjectMeta{Name: "forge-accounts", Namespace: "forge", ResourceVersion: "1"},
			Data:       map[string][]byte{"accounts.yaml": data}}
		if r.Method == http.MethodPut {
			sec = corev1.Secret{}
			_ = json.NewDecoder(r.Body).Decode(&sec)
			if answer != nil && answer(w, &sec) {
				return
			}
			sec.ResourceVersion = "2"
		}
		js(w, http.StatusOK, sec)
	}
}

func adminAndBob() []localaccounts.Account {
	return []localaccounts.Account{
		{Username: "admin", PasswordHash: testHash(), Groups: []string{"admins"}},
		{Username: "bob", PasswordHash: testHash(), Groups: []string{"viewers"}, Email: "b@example.com"},
	}
}

func lastRecord(t *testing.T, buf *bytes.Buffer) map[string]any {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	var rec map[string]any
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &rec); err != nil {
		t.Fatal(err)
	}
	return rec
}

// An admin who was just disabled, removed or given another password cannot
// undo that with the session that is still open.
func TestChangedCallerIsRefused(t *testing.T) {
	ctx := context.Background()
	other, err := localaccounts.HashPassword("another long password")
	if err != nil {
		t.Fatal(err)
	}
	boss := localaccounts.Account{Username: "boss", PasswordHash: testHash()}
	for name, l := range map[string][]localaccounts.Account{
		"disabled":     {boss, {Username: "admin", PasswordHash: testHash(), Disabled: true}},
		"removed":      {boss},
		"new password": {boss, {Username: "admin", PasswordHash: other}},
	} {
		c, _ := stack(t, accountsAPI(t, l, func(http.ResponseWriter, *corev1.Secret) bool {
			t.Errorf("%s: the Secret was written", name)
			return false
		}), nil)
		for what, call := range map[string]func() error{
			"create": func() error {
				_, err := c.CreateLocalAccount(ctx, connect.NewRequest(&forgev1.CreateLocalAccountRequest{
					Account: &forgev1.LocalAccount{Username: "backdoor"}, Password: "a long enough one", ResourceVersion: "1"}))
				return err
			},
			"update": func() error {
				_, err := c.UpdateLocalAccount(ctx, connect.NewRequest(&forgev1.UpdateLocalAccountRequest{
					Account: &forgev1.LocalAccount{Username: "admin"}, ResourceVersion: "1"}))
				return err
			},
			"password": func() error {
				_, err := c.SetLocalAccountPassword(ctx, connect.NewRequest(&forgev1.SetLocalAccountPasswordRequest{
					Username: "boss", Password: "a long enough one", ResourceVersion: "1"}))
				return err
			},
			"grant": func() error {
				_, err := c.GrantAccess(ctx, connect.NewRequest(&forgev1.GrantAccessRequest{Profile: "viewer",
					Subject: &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_USER, Name: "backdoor"}}))
				return err
			},
			"revoke": func() error {
				_, err := c.RevokeAccess(ctx, connect.NewRequest(&forgev1.RevokeAccessRequest{Id: grantID("viewer", rbacv1.UserKind, "forge:boss", "")}))
				return err
			},
			"delete": func() error {
				_, err := c.DeleteLocalAccount(ctx, connect.NewRequest(&forgev1.DeleteLocalAccountRequest{Username: "boss", ResourceVersion: "1"}))
				return err
			},
		} {
			if err := call(); connect.CodeOf(err) != connect.CodePermissionDenied {
				t.Errorf("%s, %s: %v", name, what, err)
			}
		}
	}
}

func TestChangeIsAppliedAtOnce(t *testing.T) {
	ctx := context.Background()
	applied := make(chan string, 4)
	mod := func(c *Config) {
		c.Apply = func(before, after []byte) {
			b, _ := localaccounts.Parse(before)
			a, _ := localaccounts.Parse(after)
			if len(b) == 0 || len(a) == 0 {
				t.Error("not the account file")
			}
			applied <- "file"
		}
		c.Applied = func() { applied <- "sessions" }
	}
	c, _ := stack(t, accountsAPI(t, adminAndBob(), nil), mod)
	// The caller's own session ends only after the answer, but does end.
	for _, user := range []string{"bob", "admin"} {
		if _, err := c.UpdateLocalAccount(ctx, connect.NewRequest(&forgev1.UpdateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: user}, ResourceVersion: "1"})); err != nil {
			t.Fatal(err)
		}
		if a, b := <-applied, <-applied; a != "file" || b != "sessions" {
			t.Fatalf("%s: %s, then %s", user, a, b)
		}
	}
	// What the API server refused is not applied.
	c, _ = stack(t, accountsAPI(t, adminAndBob(), func(w http.ResponseWriter, _ *corev1.Secret) bool {
		js(w, http.StatusConflict, status(http.StatusConflict, "Conflict", "no"))
		return true
	}), mod)
	if _, err := c.DeleteLocalAccount(ctx, connect.NewRequest(&forgev1.DeleteLocalAccountRequest{Username: "bob", ResourceVersion: "1"})); connect.CodeOf(err) != connect.CodeAborted {
		t.Fatal(err)
	}
	if len(applied) != 0 {
		t.Fatal("a refused change was applied")
	}
}

func TestAuditNamesPrivilegeChanges(t *testing.T) {
	ctx := context.Background()
	c, buf := stack(t, accountsAPI(t, adminAndBob(), nil), nil)
	update := func(a *forgev1.LocalAccount) string {
		t.Helper()
		if _, err := c.UpdateLocalAccount(ctx, connect.NewRequest(&forgev1.UpdateLocalAccountRequest{Account: a, ResourceVersion: "1"})); err != nil {
			t.Fatal(err)
		}
		return lastRecord(t, buf)["detail"].(string)
	}
	if d := update(&forgev1.LocalAccount{Username: "bob", Groups: []string{"viewers"}, Email: "new@example.com"}); d != "email" {
		t.Errorf("email: %q", d)
	}
	if d := update(&forgev1.LocalAccount{Username: "bob", Groups: []string{"platform-admins"}, Email: "b@example.com", Disabled: true}); d != "disabled false to true; groups +1 (platform-admins); groups -1 (viewers)" {
		t.Errorf("groups: %q", d)
	}
	create := func(password string) {
		_, _ = c.CreateLocalAccount(ctx, connect.NewRequest(&forgev1.CreateLocalAccountRequest{
			Account: &forgev1.LocalAccount{Username: "eve", Groups: []string{"platform-admins"}}, Password: password, ResourceVersion: "1"}))
	}
	// As many groups as an account may have, replaced by as many others.
	var many, others []string
	for i := range 64 {
		many = append(many, fmt.Sprintf("a%02d%s", i, strings.Repeat("x", 61)))
		others = append(others, fmt.Sprintf("b%02d%s", i, strings.Repeat("x", 61)))
	}
	full := adminAndBob()
	full[1].Groups = many
	c2, buf2 := stack(t, accountsAPI(t, full, nil), nil)
	if _, err := c2.UpdateLocalAccount(ctx, connect.NewRequest(&forgev1.UpdateLocalAccountRequest{
		Account: &forgev1.LocalAccount{Username: "bob", Groups: others, Email: "b@example.com"}, ResourceVersion: "1"})); err != nil {
		t.Fatal(err)
	}
	for _, g := range append(many, others...) {
		if !strings.Contains(lastRecord(t, buf2)["detail"].(string), g) {
			t.Fatalf("group %s is not in the record", g)
		}
	}
	create("a long enough one")
	if r := lastRecord(t, buf); r["name"] != "eve" || r["detail"] != "disabled false; groups 1 (platform-admins)" {
		t.Errorf("create: %v", r)
	}
	create("short")
	if r := lastRecord(t, buf); r["name"] != "eve" || r["outcome"] != audit.Refused {
		t.Errorf("refused create: %v", r)
	}
	if s := buf.String(); strings.Contains(s, "example.com") || strings.Contains(s, "long enough") || strings.Contains(s, "argon2") {
		t.Errorf("a value in the records: %s", s)
	}
}

// An admission webhook, for one, may quote the object in its refusal.
func TestSecretErrorsNeverQuoteTheFile(t *testing.T) {
	for _, code := range []int{400, 403, 409, 413, 418, 422, 429, 500, 503, 504} {
		c, buf := stack(t, accountsAPI(t, adminAndBob(), func(w http.ResponseWriter, s *corev1.Secret) bool {
			js(w, code, status(code, "", "denied: "+string(s.Data["accounts.yaml"])))
			return true
		}), nil)
		_, err := c.DeleteLocalAccount(context.Background(), connect.NewRequest(&forgev1.DeleteLocalAccountRequest{Username: "bob", ResourceVersion: "1"}))
		if err == nil || strings.Contains(err.Error()+buf.String(), "argon2") {
			t.Errorf("%d: %v", code, err)
		}
	}
}

func TestPasswordLengthCountsCharacters(t *testing.T) {
	if validPassword("\U0001F600\U0001F600\U0001F600") == nil {
		t.Error("three characters accepted")
	}
	if err := validPassword(strings.Repeat("\u00e4", 12)); err != nil {
		t.Error(err)
	}
}

type rbacAPI struct {
	mu  sync.Mutex
	crb []rbacv1.ClusterRoleBinding
	rb  []rbacv1.RoleBinding
	del func(ns, name string) int
}

func (a *rbacAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	sel := strings.TrimPrefix(r.URL.Query().Get("labelSelector"), GrantLabel+"=")
	ok := func(m metav1.ObjectMeta) bool { return sel == "" || m.Labels[GrantLabel] == sel }
	p := strings.Split(strings.TrimPrefix(r.URL.Path, "/apis/rbac.authorization.k8s.io/v1/"), "/")
	switch {
	case r.Method == "GET" && p[0] == "clusterrolebindings":
		l := rbacv1.ClusterRoleBindingList{TypeMeta: metav1.TypeMeta{Kind: "ClusterRoleBindingList", APIVersion: "rbac.authorization.k8s.io/v1"}}
		for _, b := range a.crb {
			if ok(b.ObjectMeta) {
				l.Items = append(l.Items, b)
			}
		}
		js(w, 200, l)
	case r.Method == "GET":
		l := rbacv1.RoleBindingList{TypeMeta: metav1.TypeMeta{Kind: "RoleBindingList", APIVersion: "rbac.authorization.k8s.io/v1"}}
		for _, b := range a.rb {
			if ok(b.ObjectMeta) {
				l.Items = append(l.Items, b)
			}
		}
		js(w, 200, l)
	case r.Method == "POST":
		var b rbacv1.RoleBinding
		_ = json.NewDecoder(r.Body).Decode(&b)
		b.Namespace, b.UID = p[1], "u"
		a.rb = append(a.rb, b)
		js(w, 201, b)
	case r.Method == "DELETE":
		ns, name := p[1], p[len(p)-1]
		if a.del != nil {
			if c := a.del(ns, name); c != 0 {
				reason := map[int]string{403: "Forbidden", 404: "NotFound"}[c]
				js(w, c, status(c, reason, "no"))
				return
			}
		}
		for i, b := range a.rb {
			if b.Namespace == ns && b.Name == name {
				a.rb = append(a.rb[:i], a.rb[i+1:]...)
				break
			}
		}
		js(w, 200, metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Success"})
	}
}

func grantComponents(t *testing.T, c forgev1alpha1connect.UserManagementServiceClient) string {
	t.Helper()
	g, err := c.GrantAccess(context.Background(), connect.NewRequest(&forgev1.GrantAccessRequest{
		Profile: "components", Subject: &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_USER, Name: "bob"}}))
	if err != nil {
		t.Fatal(err)
	}
	return g.Msg.Grant.Id
}

// A Helm upgrade can drop a namespace from the profile. The binding there
// still gives access, so it is listed and revoked with the rest.
func TestRevokeReachesFormerNamespaces(t *testing.T) {
	ctx := context.Background()
	api := &rbacAPI{}
	c, _ := stack(t, api.ServeHTTP, nil)
	id := grantComponents(t, c)
	c, buf := stack(t, api.ServeHTTP, func(c *Config) { c.ComponentNamespaces = nil })
	l, err := c.ListAccess(ctx, connect.NewRequest(&forgev1.ListAccessRequest{}))
	if err != nil || len(l.Msg.Grants) != 1 || len(l.Msg.Grants[0].Bindings) != 2 {
		t.Fatalf("list: %v %v", l, err)
	}
	if _, err := c.RevokeAccess(ctx, connect.NewRequest(&forgev1.RevokeAccessRequest{Id: id})); err != nil {
		t.Fatal(err)
	}
	if len(api.rb) != 0 {
		t.Fatalf("left behind: %v", api.rb)
	}
	if d := lastRecord(t, buf)["detail"]; d != "profile components from user forge:bob; 2 of 2 bindings deleted" {
		t.Errorf("audit: %v", d)
	}
}

func TestRevokeDeletesWhatItCan(t *testing.T) {
	for _, tc := range []struct {
		ns   string
		code int
		ok   bool
		left int
	}{
		{"capb7-system", http.StatusForbidden, false, 1},
		// Somebody else deleted it a moment ago. (The stand-in keeps it.)
		{"capb7-system", http.StatusNotFound, true, 1},
	} {
		api := &rbacAPI{del: func(ns, _ string) int {
			if ns == tc.ns {
				return tc.code
			}
			return 0
		}}
		c, buf := stack(t, api.ServeHTTP, nil)
		id := grantComponents(t, c)
		_, err := c.RevokeAccess(context.Background(), connect.NewRequest(&forgev1.RevokeAccessRequest{Id: id}))
		if (err == nil) != tc.ok || len(api.rb) != tc.left {
			t.Errorf("%d: %v, %d left", tc.code, err, len(api.rb))
		}
		d, _ := lastRecord(t, buf)["detail"].(string)
		if !tc.ok && (!strings.Contains(d, "1 of 2") || !strings.Contains(err.Error(), "1 of 2")) {
			t.Errorf("%d: audit %q, error %v", tc.code, d, err)
		}
	}
}

// Bindings made with kubectl in scopes Forge does not grant, and those of
// ServiceAccounts, give access too.
func TestListShowsEveryHolder(t *testing.T) {
	role := func(kind, n string) rbacv1.RoleRef {
		return rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: kind, Name: n}
	}
	user := []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "forge:mallory"}}
	api := &rbacAPI{
		crb: []rbacv1.ClusterRoleBinding{
			{ObjectMeta: metav1.ObjectMeta{Name: "a"}, RoleRef: role("ClusterRole", "forge-components"), Subjects: user},
			{ObjectMeta: metav1.ObjectMeta{Name: "b"}, RoleRef: role("ClusterRole", "forge-viewer"),
				Subjects: []rbacv1.Subject{{Kind: rbacv1.ServiceAccountKind, Namespace: "x", Name: "y"}}},
		},
		rb: []rbacv1.RoleBinding{
			{ObjectMeta: metav1.ObjectMeta{Name: "c", Namespace: "kube-system"}, RoleRef: role("ClusterRole", "forge-access"), Subjects: user},
			// A Role is only the one of its namespace: not Forge's.
			{ObjectMeta: metav1.ObjectMeta{Name: "d", Namespace: "team-a"}, RoleRef: role("Role", "forge-configuration"), Subjects: user},
		},
	}
	c, _ := stack(t, api.ServeHTTP, nil)
	l, err := c.ListAccess(context.Background(), connect.NewRequest(&forgev1.ListAccessRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, g := range l.Msg.Grants {
		s := g.Profile + " " + g.Subject.KubernetesName + " in " + g.Namespace
		if g.OutsideProfile {
			s += ", outside"
		}
		got = append(got, s)
	}
	want := []string{
		"access forge:mallory in kube-system, outside",
		"components forge:mallory in , outside",
		"viewer system:serviceaccount:x:y in ",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q", got)
	}
}

// Access changes need no right to read the accounts, but a read that failed
// for another reason does not count as a pass.
func TestAccessChangeWhenAccountsAreUnreadable(t *testing.T) {
	for code, want := range map[int]connect.Code{
		http.StatusForbidden:           0,
		http.StatusNotFound:            0,
		http.StatusServiceUnavailable:  connect.CodeUnavailable,
		http.StatusInternalServerError: connect.CodeUnavailable,
	} {
		api := &rbacAPI{}
		reason := map[int]string{403: "Forbidden", 404: "NotFound", 503: "ServiceUnavailable", 500: "InternalError"}[code]
		c, _ := stack(t, func(w http.ResponseWriter, r *http.Request) {
			if strings.Contains(r.URL.Path, "/secrets/") {
				js(w, code, status(code, reason, "no"))
				return
			}
			api.ServeHTTP(w, r)
		}, nil)
		_, err := c.GrantAccess(context.Background(), connect.NewRequest(&forgev1.GrantAccessRequest{Profile: "components",
			Subject: &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_USER, Name: "bob"}}))
		if want == 0 && err != nil || want != 0 && (connect.CodeOf(err) != want || len(api.rb) != 0) {
			t.Errorf("%d: %v, %d bindings", code, err, len(api.rb))
		}
	}
}
