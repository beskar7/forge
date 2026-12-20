// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package users manages local accounts and access to Forge's RBAC profiles
// (ADR-0024). Every call reads and writes as the signed-in user: the gateway
// has no rights of its own on the account Secret or on RBAC bindings.
package users

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/auth"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/localaccounts"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	maxPassword = 1024
	maxText     = 256
	// callTimeout bounds one call, its API requests included.
	callTimeout = 30 * time.Second
)

// Clusters resolves the cluster the gateway runs in (a nil reference).
type Clusters interface {
	Resolve(ref *forgev1.ClusterRef) (*kube.Cluster, error)
}

// Config says what the gateway is configured for.
type Config struct {
	// LocalAccounts is set when the gateway signs users in with local
	// accounts; AccountsNamespace, AccountsSecret and AccountsKey name the
	// Secret that holds the account file.
	LocalAccounts     bool
	AccountsNamespace string
	AccountsSecret    string
	AccountsKey       string
	// AccountMatches reports whether an account still is what an identity
	// signed in with. Required with local accounts.
	AccountMatches func(*auth.Identity, *localaccounts.Account) bool
	// Apply is told the account file before and after each change, so that it
	// need not wait for the mounted file. Applied is called after that, to end
	// the sessions the change concerns.
	Apply   func(before, after []byte)
	Applied func()
	// ProfilePrefix is the name prefix of the chart's RBAC profiles, such as
	// "forge"; empty when the chart does not install them.
	ProfilePrefix       string
	Beskar7Namespace    string
	ComponentNamespaces []string
	UsernamePrefix      string
	GroupsPrefix        string
}

// Service implements forgev1alpha1connect.UserManagementServiceHandler.
type Service struct {
	clusters Clusters
	audit    *audit.Logger
	cfg      Config
	// changing holds one account change at a time: they share one file, and
	// each may hash a password, which takes 64 MiB.
	changing chan struct{}
}

// NewService returns the user management service.
func NewService(c Clusters, a *audit.Logger, cfg Config) *Service {
	return &Service{clusters: c, audit: a, cfg: cfg, changing: make(chan struct{}, 1)}
}

func (s *Service) client(ctx context.Context) (kubernetes.Interface, error) {
	c, err := s.clusters.Resolve(nil)
	if err != nil {
		return nil, err
	}
	return c.Typed(ctx)
}

func (s *Service) accountsConfigured() bool {
	return s.cfg.LocalAccounts && s.cfg.AccountsNamespace != "" && s.cfg.AccountsSecret != "" && s.cfg.AccountsKey != ""
}

// GetUserManagementStatus reports which parts the gateway supports and the
// user may use, by access reviews as the user.
func (s *Service) GetUserManagementStatus(ctx context.Context, _ *connect.Request[forgev1.GetUserManagementStatusRequest]) (*connect.Response[forgev1.GetUserManagementStatusResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	cs, err := s.client(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	out := &forgev1.GetUserManagementStatusResponse{
		Accounts: &forgev1.UserManagementPart{},
		Access:   &forgev1.UserManagementPart{},
	}
	if !s.accountsConfigured() {
		out.Accounts.Reason = "Forge signs users in through an identity provider; manage accounts there."
	} else {
		out.Accounts.Available = true
		ok, err := allowed(ctx, cs, &authorizationv1.ResourceAttributes{
			Verb: "update", Resource: "secrets", Namespace: s.cfg.AccountsNamespace, Name: s.cfg.AccountsSecret,
		})
		if err != nil {
			return nil, resources.ToConnect(err)
		}
		out.Accounts.Allowed = ok
		if !ok {
			out.Accounts.Reason = fmt.Sprintf("Managing accounts needs update on the Secret %s/%s (Forge profile \"accounts\").", s.cfg.AccountsNamespace, s.cfg.AccountsSecret)
		}
	}
	if s.cfg.ProfilePrefix == "" {
		out.Access.Reason = "The chart's RBAC profiles are not installed (rbacProfiles.create); manage RBAC with kubectl."
	} else {
		out.Access.Available = true
		ok, err := allowed(ctx, cs, &authorizationv1.ResourceAttributes{
			Verb: "list", Group: "rbac.authorization.k8s.io", Resource: "clusterrolebindings",
		})
		if err != nil {
			return nil, resources.ToConnect(err)
		}
		out.Access.Allowed = ok
		if !ok {
			out.Access.Reason = "Managing access needs the Forge profile \"access\"."
		}
	}
	return connect.NewResponse(out), nil
}

func allowed(ctx context.Context, cs kubernetes.Interface, attrs *authorizationv1.ResourceAttributes) (bool, error) {
	r, err := cs.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: attrs},
	}, metav1.CreateOptions{})
	if err != nil {
		return false, err
	}
	return r.Status.Allowed, nil
}

// accountFile is the account Secret as read for one change.
type accountFile struct {
	secret   *corev1.Secret
	accounts []localaccounts.Account
}

func (s *Service) readAccounts(ctx context.Context, cs kubernetes.Interface) (*accountFile, error) {
	if !s.accountsConfigured() {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("this install signs users in through an identity provider; manage accounts there"))
	}
	sec, err := cs.CoreV1().Secrets(s.cfg.AccountsNamespace).Get(ctx, s.cfg.AccountsSecret, metav1.GetOptions{})
	if err != nil {
		return nil, secretError(err)
	}
	data, ok := sec.Data[s.cfg.AccountsKey]
	if !ok {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("the Secret %s/%s has no key %q", s.cfg.AccountsNamespace, s.cfg.AccountsSecret, s.cfg.AccountsKey))
	}
	list, err := localaccounts.ParseList(data)
	if err != nil {
		// The parser's message holds positions and valid names, never hashes.
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("the account file is not valid: %w", err))
	}
	return &accountFile{secret: sec, accounts: list}, nil
}

// secretError maps an API error about the account Secret. Messages of the
// API server are never passed on: they could repeat the file.
func secretError(err error) error {
	switch {
	case apierrors.IsForbidden(err):
		return connect.NewError(connect.CodePermissionDenied, errors.New("your Kubernetes permissions do not allow this on the account Secret"))
	case apierrors.IsNotFound(err):
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("the account Secret does not exist"))
	case apierrors.IsConflict(err):
		return connect.NewError(connect.CodeAborted, errors.New("the accounts changed meanwhile; load them again"))
	case apierrors.IsInvalid(err), apierrors.IsBadRequest(err):
		return connect.NewError(connect.CodeInvalidArgument, errors.New("the API server refused the account Secret"))
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		return err
	}
	mapped := resources.ToConnect(err)
	var status apierrors.APIStatus
	if errors.As(err, &status) {
		return connect.NewError(connect.CodeOf(mapped), errors.New("the API server did not answer the request for the account Secret as expected"))
	}
	return mapped
}

func (s *Service) self(ctx context.Context) string {
	id := auth.IdentityFrom(ctx)
	if id == nil || !strings.HasPrefix(id.Username, s.cfg.UsernamePrefix) {
		return ""
	}
	return strings.TrimPrefix(id.Username, s.cfg.UsernamePrefix)
}

func toProto(a *localaccounts.Account) *forgev1.LocalAccount {
	return &forgev1.LocalAccount{
		Username:    a.Username,
		DisplayName: a.DisplayName,
		Email:       a.Email,
		Groups:      slices.Clone(a.Groups),
		Disabled:    a.Disabled,
	}
}

// ListLocalAccounts lists the accounts without their hashes.
func (s *Service) ListLocalAccounts(ctx context.Context, _ *connect.Request[forgev1.ListLocalAccountsRequest]) (*connect.Response[forgev1.ListLocalAccountsResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	cs, err := s.client(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	f, err := s.readAccounts(ctx, cs)
	if err != nil {
		return nil, err
	}
	out := &forgev1.ListLocalAccountsResponse{
		ResourceVersion: f.secret.ResourceVersion,
		Secret: &forgev1.ObjectRef{
			Kind:      &forgev1.KindRef{Kind: "Secret"},
			Namespace: f.secret.Namespace,
			Name:      f.secret.Name,
			Uid:       string(f.secret.UID),
		},
		UsernamePrefix: s.cfg.UsernamePrefix,
		GroupsPrefix:   s.cfg.GroupsPrefix,
	}
	for i := range f.accounts {
		out.Accounts = append(out.Accounts, toProto(&f.accounts[i]))
	}
	return connect.NewResponse(out), nil
}

func invalid(format string, args ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
}

func validText(field, v string) error {
	if len(v) > maxText {
		return invalid("%s is longer than %d characters", field, maxText)
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return invalid("%s contains control characters", field)
		}
	}
	return nil
}

func validAccount(a *forgev1.LocalAccount) error {
	if a == nil {
		return invalid("account is required")
	}
	if !localaccounts.ValidName(a.Username) {
		return invalid("username must be 1 to 64 characters: lowercase letters, digits and . _ @ -, starting with a letter or digit")
	}
	for _, g := range a.Groups {
		if !localaccounts.ValidName(g) {
			return invalid("group %q is not valid: lowercase letters, digits and . _ @ -, starting with a letter or digit", g)
		}
	}
	if len(a.Groups) > 64 {
		return invalid("an account can have at most 64 groups")
	}
	if err := validText("display name", a.DisplayName); err != nil {
		return err
	}
	return validText("email", a.Email)
}

func validPassword(p string) error {
	if utf8.RuneCountInString(p) < localaccounts.MinPasswordLen {
		return invalid("password must be at least %d characters", localaccounts.MinPasswordLen)
	}
	if len(p) > maxPassword {
		return invalid("password is longer than %d bytes", maxPassword)
	}
	return nil
}

func uniqueGroups(groups []string) []string {
	out := slices.Clone(groups)
	slices.Sort(out)
	return slices.Compact(out)
}

// target names the account in the audit record, also of a refused request.
func (s *Service) target(ctx context.Context, username string) {
	// Account names are not DNS names (they may hold _ and @), but checked
	// ones are safe to record as they are.
	name := "(invalid)"
	if localaccounts.ValidName(username) {
		name = username
	}
	audit.Target(ctx, audit.Record{Kind: "LocalAccount", Namespace: s.cfg.AccountsNamespace, Name: name})
}

// groupsDetail lists valid group names for an audit record. It is
// recorded whole (audit.Record.Full): with 64 groups added and 64 removed, the
// most the page allows, it takes about 8 kB.
func groupsDetail(sign string, groups []string) string {
	return fmt.Sprintf("%s%d (%s)", sign, len(groups), strings.Join(groups, " "))
}

// updateDetail says what an update changes. Display name and email are named,
// not repeated.
func updateDetail(before, after *localaccounts.Account) string {
	var out []string
	if before.Disabled != after.Disabled {
		out = append(out, fmt.Sprintf("disabled %t to %t", before.Disabled, after.Disabled))
	}
	without := func(a, b []string) []string {
		return slices.DeleteFunc(uniqueGroups(a), func(g string) bool { return slices.Contains(b, g) })
	}
	if g := without(after.Groups, before.Groups); len(g) > 0 {
		out = append(out, "groups "+groupsDetail("+", g))
	}
	if g := without(before.Groups, after.Groups); len(g) > 0 {
		out = append(out, "groups "+groupsDetail("-", g))
	}
	if before.DisplayName != after.DisplayName {
		out = append(out, "display name")
	}
	if before.Email != after.Email {
		out = append(out, "email")
	}
	if len(out) == 0 {
		return "nothing changed"
	}
	return strings.Join(out, "; ")
}

// callerValid refuses a caller whose own account was disabled, removed or
// changed in the Secret. The session may not know yet when the change was
// made with kubectl, and must not be able to undo it.
func (s *Service) callerValid(ctx context.Context, f *accountFile) error {
	id, name := auth.IdentityFrom(ctx), s.self(ctx)
	i := slices.IndexFunc(f.accounts, func(a localaccounts.Account) bool { return name != "" && a.Username == name })
	if i < 0 || s.cfg.AccountMatches == nil || !s.cfg.AccountMatches(id, &f.accounts[i]) {
		return connect.NewError(connect.CodePermissionDenied, errors.New("your own account was changed, disabled or removed since you signed in; sign in again"))
	}
	return nil
}

// callerStillValid is callerValid for changes of access. Callers who may not
// read the account Secret pass: their open session is all there is to go by.
func (s *Service) callerStillValid(ctx context.Context, cs kubernetes.Interface) error {
	if !s.accountsConfigured() {
		return nil
	}
	f, err := s.readAccounts(ctx, cs)
	switch connect.CodeOf(err) {
	case connect.CodePermissionDenied, connect.CodeFailedPrecondition:
		// Nor may a missing or broken account file prevent a revoke.
		return nil
	}
	if err != nil {
		return err
	}
	return s.callerValid(ctx, f)
}

// change applies edit to the account file read at resourceVersion rv and
// writes it back, as the user, with one audit record that holds the detail
// edit returns. The change is in force when it returns.
func (s *Service) change(ctx context.Context, username, rv string, edit func(*accountFile) (string, error)) (string, error) {
	if rv == "" {
		return "", invalid("resource_version is required")
	}
	request := ctx
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	select {
	case s.changing <- struct{}{}:
		defer func() { <-s.changing }()
	case <-ctx.Done():
		return "", resources.ToConnect(ctx.Err())
	}
	cs, err := s.client(ctx)
	if err != nil {
		return "", resources.ToConnect(err)
	}
	f, err := s.readAccounts(ctx, cs)
	if err != nil {
		return "", err
	}
	if f.secret.ResourceVersion != rv {
		return "", connect.NewError(connect.CodeAborted, errors.New("the accounts changed meanwhile; load them again"))
	}
	if err := s.callerValid(ctx, f); err != nil {
		return "", err
	}
	detail, err := edit(f)
	if err != nil {
		return "", err
	}
	data, err := localaccounts.Marshal(f.accounts)
	if err != nil {
		return "", connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("the change would make the account file invalid: %w", err))
	}
	sec := f.secret.DeepCopy()
	sec.Data[s.cfg.AccountsKey] = data
	out, werr := cs.CoreV1().Secrets(sec.Namespace).Update(ctx, sec, metav1.UpdateOptions{FieldManager: "beskar7-forge"})
	mapped := secretError(werr)
	if werr == nil {
		mapped = nil
	}
	o, code := audit.Result(werr, mapped, false)
	s.audit.Write(ctx, audit.Record{Outcome: o, Code: code, Detail: detail, Full: true})
	if werr != nil {
		return "", mapped
	}
	if s.cfg.Apply != nil {
		s.cfg.Apply(f.secret.Data[s.cfg.AccountsKey], data)
	}
	if s.cfg.Applied != nil {
		if username == s.self(ctx) {
			// This ends the caller's own session, with the requests it has
			// open: not before this one is answered.
			context.AfterFunc(request, s.cfg.Applied)
		} else {
			s.cfg.Applied()
		}
	}
	return out.ResourceVersion, nil
}

func find(f *accountFile, username string) (int, error) {
	i := slices.IndexFunc(f.accounts, func(a localaccounts.Account) bool { return a.Username == username })
	if i < 0 {
		return -1, connect.NewError(connect.CodeNotFound, fmt.Errorf("no account %q", username))
	}
	return i, nil
}

// CreateLocalAccount adds an account.
func (s *Service) CreateLocalAccount(ctx context.Context, req *connect.Request[forgev1.CreateLocalAccountRequest]) (*connect.Response[forgev1.CreateLocalAccountResponse], error) {
	m := req.Msg
	s.target(ctx, m.GetAccount().GetUsername())
	if err := validAccount(m.Account); err != nil {
		return nil, err
	}
	if err := validPassword(m.Password); err != nil {
		return nil, err
	}
	rv, err := s.change(ctx, m.Account.Username, m.ResourceVersion, func(f *accountFile) (string, error) {
		if slices.ContainsFunc(f.accounts, func(a localaccounts.Account) bool { return a.Username == m.Account.Username }) {
			return "", connect.NewError(connect.CodeAlreadyExists, fmt.Errorf("an account %q exists", m.Account.Username))
		}
		hash, err := localaccounts.HashPassword(m.Password)
		if err != nil {
			return "", connect.NewError(connect.CodeInternal, errors.New("the password could not be hashed"))
		}
		f.accounts = append(f.accounts, localaccounts.Account{
			Username:     m.Account.Username,
			PasswordHash: hash,
			Groups:       uniqueGroups(m.Account.Groups),
			DisplayName:  m.Account.DisplayName,
			Email:        m.Account.Email,
			Disabled:     m.Account.Disabled,
		})
		return fmt.Sprintf("disabled %t; groups ", m.Account.Disabled) + groupsDetail("", uniqueGroups(m.Account.Groups)), nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.CreateLocalAccountResponse{ResourceVersion: rv}), nil
}

// UpdateLocalAccount replaces groups, display name, email and disabled.
func (s *Service) UpdateLocalAccount(ctx context.Context, req *connect.Request[forgev1.UpdateLocalAccountRequest]) (*connect.Response[forgev1.UpdateLocalAccountResponse], error) {
	m := req.Msg
	s.target(ctx, m.GetAccount().GetUsername())
	if err := validAccount(m.Account); err != nil {
		return nil, err
	}
	rv, err := s.change(ctx, m.Account.Username, m.ResourceVersion, func(f *accountFile) (string, error) {
		i, err := find(f, m.Account.Username)
		if err != nil {
			return "", err
		}
		if m.Account.Disabled && !f.accounts[i].Disabled && m.Account.Username == s.self(ctx) {
			return "", connect.NewError(connect.CodeFailedPrecondition, errors.New("you cannot disable the account you are signed in with"))
		}
		a := &f.accounts[i]
		before := *a
		a.Groups = uniqueGroups(m.Account.Groups)
		a.DisplayName = m.Account.DisplayName
		a.Email = m.Account.Email
		a.Disabled = m.Account.Disabled
		return updateDetail(&before, a), nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.UpdateLocalAccountResponse{ResourceVersion: rv}), nil
}

// SetLocalAccountPassword replaces an account's password.
func (s *Service) SetLocalAccountPassword(ctx context.Context, req *connect.Request[forgev1.SetLocalAccountPasswordRequest]) (*connect.Response[forgev1.SetLocalAccountPasswordResponse], error) {
	m := req.Msg
	s.target(ctx, m.Username)
	if !localaccounts.ValidName(m.Username) {
		return nil, invalid("username is not valid")
	}
	if err := validPassword(m.Password); err != nil {
		return nil, err
	}
	rv, err := s.change(ctx, m.Username, m.ResourceVersion, func(f *accountFile) (string, error) {
		i, err := find(f, m.Username)
		if err != nil {
			return "", err
		}
		hash, err := localaccounts.HashPassword(m.Password)
		if err != nil {
			return "", connect.NewError(connect.CodeInternal, errors.New("the password could not be hashed"))
		}
		f.accounts[i].PasswordHash = hash
		return "password", nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.SetLocalAccountPasswordResponse{ResourceVersion: rv}), nil
}

// DeleteLocalAccount removes an account.
func (s *Service) DeleteLocalAccount(ctx context.Context, req *connect.Request[forgev1.DeleteLocalAccountRequest]) (*connect.Response[forgev1.DeleteLocalAccountResponse], error) {
	m := req.Msg
	s.target(ctx, m.Username)
	if !localaccounts.ValidName(m.Username) {
		return nil, invalid("username is not valid")
	}
	rv, err := s.change(ctx, m.Username, m.ResourceVersion, func(f *accountFile) (string, error) {
		i, err := find(f, m.Username)
		if err != nil {
			return "", err
		}
		if m.Username == s.self(ctx) {
			return "", connect.NewError(connect.CodeFailedPrecondition, errors.New("you cannot delete the account you are signed in with"))
		}
		had := groupsDetail("", uniqueGroups(f.accounts[i].Groups))
		f.accounts = slices.Delete(f.accounts, i, i+1)
		return "it had groups " + had, nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&forgev1.DeleteLocalAccountResponse{ResourceVersion: rv}), nil
}
