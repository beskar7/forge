// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package users

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"connectrpc.com/connect"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	// GrantLabel marks the bindings of a grant Forge made; its value is the
	// grant ID. Only bindings with it are revoked.
	GrantLabel   = "forge.beskar7.io/grant"
	profileLabel = "forge.beskar7.io/profile"
	partOfLabel  = "app.kubernetes.io/part-of"
	partOf       = "beskar7-forge"
	maxSubject   = 253
)

var grantIDRE = regexp.MustCompile(`^[0-9a-f]{12}$`)

// profile is a Forge RBAC profile and how it is bound.
type profile struct {
	name, description string
	// role is "ClusterRole" or "Role".
	role string
	// namespaced: may be granted in one namespace too.
	namespaced bool
	// fixed: always bound in these namespaces with RoleBindings.
	fixed []string
	// chartOnly: given in the chart's values, never by Forge (ADR-0027).
	chartOnly bool
}

func (s *Service) profiles() []profile {
	out := []profile{
		{name: "viewer", description: "Read Beskar7 and Cluster API objects and events", role: "ClusterRole", namespaced: true},
		{name: "operator", description: "Viewer, plus change machines, templates and clusters", role: "ClusterRole", namespaced: true},
		{name: "provisioner", description: "Guided provisioning: claim hosts and create clusters and machines", role: "ClusterRole", namespaced: true},
		{name: "metrics", description: "Metrics tab: read /metrics", role: "ClusterRole"},
		{name: "configuration", description: "Configuration page: read the Beskar7 manager Deployment", role: "Role", fixed: []string{s.cfg.Beskar7Namespace}},
		{name: "components", description: "Component health: read controller Deployments and Pods", role: "ClusterRole",
			fixed: uniqueGroups(append([]string{s.cfg.Beskar7Namespace}, s.cfg.ComponentNamespaces...))},
		{name: "logs", description: "Read the logs of the controllers, which name objects of all namespaces", role: "Role", chartOnly: true,
			fixed: uniqueGroups(append([]string{s.cfg.Beskar7Namespace}, s.cfg.ComponentNamespaces...))},
		{name: "access", description: "Users page, Access: grant and revoke Forge profiles", role: "ClusterRole"},
	}
	if s.accountsConfigured() {
		out = append(out, profile{name: "accounts", description: "Users page, Accounts: manage local accounts", role: "Role", fixed: []string{s.cfg.AccountsNamespace}})
	}
	return out
}

func (s *Service) roleName(p profile) string { return s.cfg.ProfilePrefix + "-" + p.name }

func (s *Service) accessConfigured() error {
	if s.cfg.ProfilePrefix == "" {
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("the chart's RBAC profiles are not installed (rbacProfiles.create); manage RBAC with kubectl"))
	}
	return nil
}

func (s *Service) protoProfile(p profile) *forgev1.AccessProfile {
	return &forgev1.AccessProfile{Name: p.name, Description: p.description, Namespaced: p.namespaced, FixedNamespaces: slices.Clone(p.fixed), ChartOnly: p.chartOnly}
}

// match finds the profile a binding refers to. namespace is "" for a
// ClusterRoleBinding.
func (s *Service) match(ref rbacv1.RoleRef) (profile, bool) {
	for _, p := range s.profiles() {
		if ref.Name == s.roleName(p) && ref.Kind == p.role {
			return p, true
		}
	}
	return profile{}, false
}

// inScope reports whether a binding in namespace ("" for a ClusterRoleBinding)
// has the scope Forge grants the profile in now.
func (p profile) inScope(namespace string) bool {
	switch {
	case p.fixed != nil:
		return slices.Contains(p.fixed, namespace)
	case namespace == "":
		return p.role == "ClusterRole"
	default:
		return p.namespaced
	}
}

// grantID derives a grant's ID from what it grants. ns is "" for a grant in
// all namespaces or in the profile's fixed namespaces.
func grantID(profile, kind, name, ns string) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{profile, kind, name, ns}, "\x00")))
	return hex.EncodeToString(sum[:6])
}

// grantOf returns the ID of the Forge grant a binding belongs to. The label
// alone is not trusted: the binding must have the one subject, the name and
// the ID that Forge derives for it, so that a binding labelled by hand can
// neither hide in a grant's row nor be revoked with it.
func (s *Service) grantOf(m metav1.ObjectMeta, ref rbacv1.RoleRef, subjects []rbacv1.Subject) (string, bool) {
	p, ok := s.match(ref)
	id := m.Labels[GrantLabel]
	// The fixed namespaces are settings and may have been others when the
	// grant was made: its binding there must not be lost sight of.
	if fixed := p.fixed != nil && m.Namespace != ""; !fixed && !p.inScope(m.Namespace) {
		return "", false
	}
	if !ok || !grantIDRE.MatchString(id) || len(subjects) != 1 {
		return "", false
	}
	sub := subjects[0]
	if sub.Kind != rbacv1.UserKind && sub.Kind != rbacv1.GroupKind {
		return "", false
	}
	ns := m.Namespace
	if p.fixed != nil {
		ns = ""
	}
	if id != grantID(p.name, sub.Kind, sub.Name, ns) || m.Name != s.roleName(p)+"-"+id {
		return "", false
	}
	return id, true
}

func managedBy(m metav1.ObjectMeta, forge bool) string {
	switch {
	case forge:
		return "forge"
	case m.Labels["app.kubernetes.io/managed-by"] == "Helm":
		return "helm"
	}
	return "other"
}

func (s *Service) subject(sub rbacv1.Subject) (*forgev1.AccessSubject, bool) {
	switch sub.Kind {
	case rbacv1.UserKind:
		return &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_USER, Name: strings.TrimPrefix(sub.Name, s.cfg.UsernamePrefix), KubernetesName: sub.Name}, true
	case rbacv1.GroupKind:
		return &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_GROUP, Name: strings.TrimPrefix(sub.Name, s.cfg.GroupsPrefix), KubernetesName: sub.Name}, true
	case rbacv1.ServiceAccountKind:
		n := "system:serviceaccount:" + sub.Namespace + ":" + sub.Name
		return &forgev1.AccessSubject{Kind: forgev1.AccessSubject_KIND_SERVICE_ACCOUNT, Name: n, KubernetesName: n}, true
	}
	return nil, false
}

// ListAccess lists the profiles and who has them, read as the user.
func (s *Service) ListAccess(ctx context.Context, _ *connect.Request[forgev1.ListAccessRequest]) (*connect.Response[forgev1.ListAccessResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	if err := s.accessConfigured(); err != nil {
		return nil, err
	}
	cs, err := s.client(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	crbs, err := cs.RbacV1().ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	rbs, err := cs.RbacV1().RoleBindings(metav1.NamespaceAll).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	out := &forgev1.ListAccessResponse{UsernamePrefix: s.cfg.UsernamePrefix, GroupsPrefix: s.cfg.GroupsPrefix}
	for _, p := range s.profiles() {
		out.Profiles = append(out.Profiles, s.protoProfile(p))
	}
	byID := map[string]*forgev1.AccessGrant{}
	add := func(m metav1.ObjectMeta, kind string, ref rbacv1.RoleRef, subjects []rbacv1.Subject) {
		p, ok := s.match(ref)
		if !ok {
			return
		}
		id, forge := s.grantOf(m, ref, subjects)
		outside := !forge && !p.inScope(m.Namespace)
		if outside && p.role == "Role" {
			return // Another Role of that name, in another namespace.
		}
		by := managedBy(m, forge)
		obj := &forgev1.ObjectRef{Kind: &forgev1.KindRef{Group: rbacv1.GroupName, Kind: kind}, Namespace: m.Namespace, Name: m.Name, Uid: string(m.UID)}
		ns := ""
		if p.fixed == nil || outside {
			ns = m.Namespace
		}
		for _, sub := range subjects {
			subj, ok := s.subject(sub)
			if !ok {
				continue
			}
			if id != "" {
				if g := byID[id]; g != nil {
					g.Bindings = append(g.Bindings, obj)
					continue
				}
			}
			g := &forgev1.AccessGrant{Id: id, Profile: p.name, Subject: subj, Namespace: ns, ManagedBy: by, OutsideProfile: outside, Bindings: []*forgev1.ObjectRef{obj}}
			if id != "" {
				byID[id] = g
			}
			out.Grants = append(out.Grants, g)
		}
	}
	for i := range crbs.Items {
		b := &crbs.Items[i]
		add(b.ObjectMeta, "ClusterRoleBinding", b.RoleRef, b.Subjects)
	}
	for i := range rbs.Items {
		b := &rbs.Items[i]
		add(b.ObjectMeta, "RoleBinding", b.RoleRef, b.Subjects)
	}
	slices.SortStableFunc(out.Grants, func(a, b *forgev1.AccessGrant) int {
		return cmp.Or(cmp.Compare(a.Profile, b.Profile), cmp.Compare(a.Subject.KubernetesName, b.Subject.KubernetesName), cmp.Compare(a.Namespace, b.Namespace))
	})
	return connect.NewResponse(out), nil
}

func validSubjectName(n string) error {
	if n == "" || len(n) > maxSubject {
		return invalid("name must be 1 to %d characters", maxSubject)
	}
	for _, r := range n {
		if unicode.IsSpace(r) || !unicode.IsPrint(r) {
			return invalid("name must not contain spaces or control characters")
		}
	}
	return nil
}

// GrantAccess binds a profile to a user or group, as the user. The API
// server refuses it unless the user may bind that role.
func (s *Service) GrantAccess(ctx context.Context, req *connect.Request[forgev1.GrantAccessRequest]) (*connect.Response[forgev1.GrantAccessResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	m := req.Msg
	if err := s.accessConfigured(); err != nil {
		return nil, err
	}
	i := slices.IndexFunc(s.profiles(), func(p profile) bool { return p.name == m.Profile })
	if i < 0 {
		return nil, invalid("unknown profile %q", m.Profile)
	}
	p := s.profiles()[i]
	if p.chartOnly {
		return nil, invalid("profile %q is given in the values of the chart (rbacProfiles.bindings.%s), not here", p.name, p.name)
	}
	if m.Subject == nil {
		return nil, invalid("subject is required")
	}
	if err := validSubjectName(m.Subject.Name); err != nil {
		return nil, err
	}
	var sub rbacv1.Subject
	switch m.Subject.Kind {
	case forgev1.AccessSubject_KIND_USER:
		sub = rbacv1.Subject{APIGroup: rbacv1.GroupName, Kind: rbacv1.UserKind, Name: s.cfg.UsernamePrefix + m.Subject.Name}
	case forgev1.AccessSubject_KIND_GROUP:
		sub = rbacv1.Subject{APIGroup: rbacv1.GroupName, Kind: rbacv1.GroupKind, Name: s.cfg.GroupsPrefix + m.Subject.Name}
	default:
		return nil, invalid("subject kind must be user or group")
	}
	if m.Namespace != "" {
		if !p.namespaced {
			return nil, invalid("profile %q is not granted per namespace", p.name)
		}
		if errs := validation.IsDNS1123Label(m.Namespace); len(errs) > 0 {
			return nil, invalid("namespace is not valid")
		}
	}
	id := grantID(p.name, sub.Kind, sub.Name, m.Namespace)
	name := s.roleName(p) + "-" + id
	meta := func(ns string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: name, Namespace: ns, Labels: map[string]string{GrantLabel: id, profileLabel: p.name, partOfLabel: partOf}}
	}
	ref := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: p.role, Name: s.roleName(p)}
	audit.Target(ctx, audit.Record{Group: rbacv1.GroupName, Kind: "ForgeGrant", Namespace: m.Namespace, Name: name, DryRun: m.DryRun,
		Detail: fmt.Sprintf("profile %s to %s %s", p.name, strings.ToLower(sub.Kind), sub.Name)})
	cs, err := s.client(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	if err := s.callerStillValid(ctx, cs); err != nil {
		return nil, err
	}
	opts := metav1.CreateOptions{FieldManager: "beskar7-forge"}
	if m.DryRun {
		opts.DryRun = []string{metav1.DryRunAll}
	}
	grant := &forgev1.AccessGrant{Id: id, Profile: p.name, Subject: &forgev1.AccessSubject{Kind: m.Subject.Kind, Name: m.Subject.Name, KubernetesName: sub.Name}, Namespace: m.Namespace, ManagedBy: "forge"}
	var werr error
	switch {
	case p.fixed != nil:
		var made []*rbacv1.RoleBinding
		for _, ns := range p.fixed {
			b, err := cs.RbacV1().RoleBindings(ns).Create(ctx, &rbacv1.RoleBinding{ObjectMeta: meta(ns), RoleRef: ref, Subjects: []rbacv1.Subject{sub}}, opts)
			if err != nil {
				werr = err
				break
			}
			made = append(made, b)
		}
		if werr != nil && !m.DryRun && len(made) > 0 {
			if !s.undo(ctx, cs, made) {
				mapped := resources.ToConnect(werr)
				s.audit.Write(ctx, audit.Record{Outcome: audit.Unknown, Code: connect.CodeOf(mapped).String(),
					Detail: "the grant failed part way and could not be undone; revoke grant " + id})
				return nil, connect.NewError(connect.CodeUnknown, fmt.Errorf("the grant failed part way and could not be undone: revoke grant %s", id))
			}
		}
		for _, b := range made {
			grant.Bindings = append(grant.Bindings, &forgev1.ObjectRef{Kind: &forgev1.KindRef{Group: rbacv1.GroupName, Kind: "RoleBinding"}, Namespace: b.Namespace, Name: b.Name, Uid: string(b.UID)})
		}
	case m.Namespace != "":
		b, err := cs.RbacV1().RoleBindings(m.Namespace).Create(ctx, &rbacv1.RoleBinding{ObjectMeta: meta(m.Namespace), RoleRef: ref, Subjects: []rbacv1.Subject{sub}}, opts)
		werr = err
		if err == nil {
			grant.Bindings = []*forgev1.ObjectRef{{Kind: &forgev1.KindRef{Group: rbacv1.GroupName, Kind: "RoleBinding"}, Namespace: b.Namespace, Name: b.Name, Uid: string(b.UID)}}
		}
	default:
		b, err := cs.RbacV1().ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{ObjectMeta: meta(""), RoleRef: ref, Subjects: []rbacv1.Subject{sub}}, opts)
		werr = err
		if err == nil {
			grant.Bindings = []*forgev1.ObjectRef{{Kind: &forgev1.KindRef{Group: rbacv1.GroupName, Kind: "ClusterRoleBinding"}, Name: b.Name, Uid: string(b.UID)}}
		}
	}
	mapped := resources.ToConnect(werr)
	o, code := audit.Result(werr, mapped, m.DryRun)
	s.audit.Write(ctx, audit.Record{Outcome: o, Code: code})
	if werr != nil {
		return nil, mapped
	}
	return connect.NewResponse(&forgev1.GrantAccessResponse{Grant: grant}), nil
}

// undo deletes the bindings of a grant that failed part way, even when the
// request was cancelled. It reports whether all of them are gone.
func (s *Service) undo(ctx context.Context, cs kubernetes.Interface, made []*rbacv1.RoleBinding) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	ok := true
	for _, b := range made {
		uid := b.UID
		err := cs.RbacV1().RoleBindings(b.Namespace).Delete(ctx, b.Name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}})
		if err != nil && !apierrors.IsNotFound(err) {
			ok = false
		}
	}
	return ok
}

// RevokeAccess deletes the bindings of a grant Forge made, as the user.
func (s *Service) RevokeAccess(ctx context.Context, req *connect.Request[forgev1.RevokeAccessRequest]) (*connect.Response[forgev1.RevokeAccessResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	m := req.Msg
	if err := s.accessConfigured(); err != nil {
		return nil, err
	}
	if !grantIDRE.MatchString(m.Id) {
		return nil, invalid("grant ID is not valid")
	}
	audit.Target(ctx, audit.Record{Group: rbacv1.GroupName, Kind: "ForgeGrant", Name: m.Id, DryRun: m.DryRun})
	cs, err := s.client(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	if err := s.callerStillValid(ctx, cs); err != nil {
		return nil, err
	}
	sel := metav1.ListOptions{LabelSelector: GrantLabel + "=" + m.Id}
	crbs, err := cs.RbacV1().ClusterRoleBindings().List(ctx, sel)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	rbs, err := cs.RbacV1().RoleBindings(metav1.NamespaceAll).List(ctx, sel)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	if len(crbs.Items)+len(rbs.Items) == 0 {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("no grant with this ID; it may have been revoked already"))
	}
	opts := func(uid types.UID) metav1.DeleteOptions {
		u := metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}}
		if m.DryRun {
			u.DryRun = []string{metav1.DryRunAll}
		}
		return u
	}
	// Only bindings that really are this grant's: a label is easy to copy.
	var crbNames []*rbacv1.ClusterRoleBinding
	for i := range crbs.Items {
		b := &crbs.Items[i]
		if id, ok := s.grantOf(b.ObjectMeta, b.RoleRef, b.Subjects); ok && id == m.Id {
			crbNames = append(crbNames, b)
		}
	}
	var rbNames []*rbacv1.RoleBinding
	for i := range rbs.Items {
		b := &rbs.Items[i]
		if id, ok := s.grantOf(b.ObjectMeta, b.RoleRef, b.Subjects); ok && id == m.Id {
			rbNames = append(rbNames, b)
		}
	}
	if len(crbNames)+len(rbNames) == 0 {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("no binding of this grant refers to a Forge profile; remove the labelled bindings with kubectl"))
	}
	// Delete as many as possible: what is left still gives access.
	var werr error
	total, gone := len(crbNames)+len(rbNames), 0
	note := func(err error) {
		if err == nil || apierrors.IsNotFound(err) {
			gone++
		} else if werr == nil {
			werr = err
		}
	}
	var role rbacv1.RoleRef
	var sub rbacv1.Subject
	ns := ""
	for _, b := range crbNames {
		role, sub = b.RoleRef, b.Subjects[0]
		note(cs.RbacV1().ClusterRoleBindings().Delete(ctx, b.Name, opts(b.UID)))
	}
	for _, b := range rbNames {
		role, sub = b.RoleRef, b.Subjects[0]
		if p, _ := s.match(role); p.fixed == nil {
			ns = b.Namespace
		}
		note(cs.RbacV1().RoleBindings(b.Namespace).Delete(ctx, b.Name, opts(b.UID)))
	}
	mapped := resources.ToConnect(werr)
	o, code := audit.Result(werr, mapped, m.DryRun)
	s.audit.Write(ctx, audit.Record{Group: rbacv1.GroupName, Kind: "ForgeGrant", Namespace: ns, Name: role.Name + "-" + m.Id, DryRun: m.DryRun,
		Outcome: o, Code: code, Detail: fmt.Sprintf("profile %s from %s %s; %d of %d bindings deleted",
			strings.TrimPrefix(role.Name, s.cfg.ProfilePrefix+"-"), strings.ToLower(sub.Kind), sub.Name, gone, total)})
	if werr != nil {
		if gone > 0 && !m.DryRun {
			return nil, connect.NewError(connect.CodeOf(mapped), fmt.Errorf("only %d of %d bindings were deleted, so the access remains in part: %w", gone, total, mapped))
		}
		return nil, mapped
	}
	return connect.NewResponse(&forgev1.RevokeAccessResponse{}), nil
}
