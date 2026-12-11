// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package credentials writes BMC credential Secrets without ever reading
// them (ADR-0012).
package credentials

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
	"unicode"

	"connectrpc.com/connect"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/rest"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
	"github.com/beskar7/forge/gateway/internal/audit"
	"github.com/beskar7/forge/gateway/internal/kube"
	"github.com/beskar7/forge/gateway/internal/resources"
)

const (
	annotationPrefix     = "beskar7.infrastructure.cluster.x-k8s.io/"
	annBMCAddresses      = annotationPrefix + "bmc-addresses"
	annInsecureTransport = annotationPrefix + "bmc-insecure-transport"
	annCASecret          = annotationPrefix + "bmc-ca-secret"

	// CredentialsLabel marks Secrets Forge created; only these are rotated.
	CredentialsLabel = "forge.beskar7.io/credentials" //nolint:gosec // G101: a label key, not a credential
	credentialsValue = "bmc"

	// metadataOnly asks the API server to answer with object metadata only,
	// so stored values never reach the gateway.
	metadataOnly = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1"

	maxAddresses   = 64
	maxUsername    = 256
	maxPassword    = 1024
	fieldManager   = "beskar7-forge"
	secretResource = "secrets"
)

type restInterface = rest.Interface

// Clusters resolves the target cluster of a request.
type Clusters interface {
	Resolve(ref *forgev1.ClusterRef) (*kube.Cluster, error)
}

// Service implements forgev1alpha1connect.CredentialsServiceHandler.
type Service struct {
	clusters Clusters
	audit    *audit.Logger
}

// NewService returns a credentials service.
func NewService(c Clusters, a *audit.Logger) *Service {
	return &Service{clusters: c, audit: a}
}

var hostnameRE = regexp.MustCompile(`^(\*\.)?([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$`)

// validAddress accepts the bmc-addresses entry forms Beskar7 understands:
// an IP address, a CIDR, a hostname, or a *.suffix wildcard.
func validAddress(s string) bool {
	if s == "" || len(s) > 253 {
		return false
	}
	if net.ParseIP(s) != nil {
		return true
	}
	if _, _, err := net.ParseCIDR(s); err == nil {
		return true
	}
	if strings.HasPrefix(s, "*.") && !strings.Contains(s[2:], ".") {
		return false // a wildcard over a top-level domain authorizes too much
	}
	return hostnameRE.MatchString(s)
}

func invalid(format string, args ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
}

func validName(ns, name string) error {
	if errs := validation.IsDNS1123Label(ns); len(errs) > 0 {
		return invalid("invalid namespace: %s", strings.Join(errs, "; "))
	}
	if errs := validation.IsDNS1123Subdomain(name); len(errs) > 0 {
		return invalid("invalid Secret name: %s", strings.Join(errs, "; "))
	}
	return nil
}

func validCredentials(c *forgev1.BMCCredentials) error {
	if c == nil || c.Username == "" || c.Password == "" {
		return invalid("username and password are required")
	}
	if len(c.Username) > maxUsername || len(c.Password) > maxPassword {
		return invalid("username or password is too long")
	}
	if strings.IndexFunc(c.Username, unicode.IsControl) >= 0 {
		return invalid("the username contains control characters")
	}
	return nil
}

// CreateBMCCredentials creates a credentials Secret. It never overwrites.
func (s *Service) CreateBMCCredentials(ctx context.Context, req *connect.Request[forgev1.CreateBMCCredentialsRequest]) (*connect.Response[forgev1.CreateBMCCredentialsResponse], error) {
	m := req.Msg
	if err := validName(m.Namespace, m.Name); err != nil {
		return nil, err
	}
	if err := validCredentials(m.Credentials); err != nil {
		return nil, err
	}
	if len(m.BmcAddresses) == 0 || len(m.BmcAddresses) > maxAddresses {
		return nil, invalid("between 1 and %d BMC addresses are required", maxAddresses)
	}
	for _, a := range m.BmcAddresses {
		if !validAddress(a) {
			return nil, invalid("invalid BMC address %q: use an IP address, CIDR, hostname or *.domain wildcard", resources.SanitizeText(a))
		}
	}
	ann := map[string]string{annBMCAddresses: strings.Join(m.BmcAddresses, ",")}
	if m.InsecureTransport {
		ann[annInsecureTransport] = "true"
	}
	if m.CaSecretName != "" {
		if errs := validation.IsDNS1123Subdomain(m.CaSecretName); len(errs) > 0 {
			return nil, invalid("invalid CA Secret name: %s", strings.Join(errs, "; "))
		}
		ann[annCASecret] = m.CaSecretName
	}
	secret := map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"type":       "Opaque",
		"metadata": map[string]any{
			"name":      m.Name,
			"namespace": m.Namespace,
			"labels": map[string]string{
				CredentialsLabel:                   credentialsValue,
				"app.kubernetes.io/managed-by":     fieldManager,
				"clusterctl.cluster.x-k8s.io/move": "",
			},
			"annotations": ann,
		},
		"data": map[string]string{
			"username": base64.StdEncoding.EncodeToString([]byte(m.Credentials.Username)),
			"password": base64.StdEncoding.EncodeToString([]byte(m.Credentials.Password)),
		},
	}
	body, err := json.Marshal(secret)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("encoding failed"))
	}
	rc, err := s.rest(ctx, m.Cluster)
	if err != nil {
		return nil, err
	}
	r := rc.Post().Namespace(m.Namespace).Resource(secretResource).
		Param("fieldManager", fieldManager).
		SetHeader("Content-Type", "application/json").
		SetHeader("Accept", metadataOnly).
		Body(body)
	if m.DryRun {
		r = r.Param("dryRun", metav1.DryRunAll)
	}
	ref, err := metadataRef(r.Do(ctx).Raw())
	clear(body)
	s.write(ctx, "create-bmc-credentials", m.Namespace, m.Name, m.DryRun, err)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	return connect.NewResponse(&forgev1.CreateBMCCredentialsResponse{Ref: ref, DryRun: m.DryRun}), nil
}

// RotateBMCCredentials replaces the username and password of a Secret Forge
// created. The JSON Patch tests the label first, so the patch applies to no
// other Secret and needs no read.
func (s *Service) RotateBMCCredentials(ctx context.Context, req *connect.Request[forgev1.RotateBMCCredentialsRequest]) (*connect.Response[forgev1.RotateBMCCredentialsResponse], error) {
	m := req.Msg
	if err := validName(m.Namespace, m.Name); err != nil {
		return nil, err
	}
	if err := validCredentials(m.Credentials); err != nil {
		return nil, err
	}
	patch, err := json.Marshal([]map[string]string{
		{"op": "test", "path": "/metadata/labels/" + strings.ReplaceAll(CredentialsLabel, "/", "~1"), "value": credentialsValue},
		{"op": "add", "path": "/data/username", "value": base64.StdEncoding.EncodeToString([]byte(m.Credentials.Username))},
		{"op": "add", "path": "/data/password", "value": base64.StdEncoding.EncodeToString([]byte(m.Credentials.Password))},
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("encoding failed"))
	}
	rc, err := s.rest(ctx, m.Cluster)
	if err != nil {
		return nil, err
	}
	r := rc.Patch(types.JSONPatchType).Namespace(m.Namespace).Resource(secretResource).Name(m.Name).
		Param("fieldManager", fieldManager).
		SetHeader("Accept", metadataOnly).
		Body(patch)
	if m.DryRun {
		r = r.Param("dryRun", metav1.DryRunAll)
	}
	ref, err := metadataRef(r.Do(ctx).Raw())
	clear(patch)
	s.write(ctx, "rotate-bmc-credentials", m.Namespace, m.Name, m.DryRun, err)
	if err != nil {
		if isTestFailed(err) {
			return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf(
				"secret %s was not created by Forge; label it %s=%s to manage it here", m.Name, CredentialsLabel, credentialsValue))
		}
		return nil, resources.ToConnect(err)
	}
	return connect.NewResponse(&forgev1.RotateBMCCredentialsResponse{Ref: ref, DryRun: m.DryRun}), nil
}

func (s *Service) rest(ctx context.Context, ref *forgev1.ClusterRef) (restInterface, error) {
	c, err := s.clusters.Resolve(ref)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	cs, err := c.Typed(ctx)
	if err != nil {
		return nil, resources.ToConnect(err)
	}
	return cs.CoreV1().RESTClient(), nil
}

// metadataRef reads only the object reference from a metadata-only
// response. Anything other than PartialObjectMetadata is refused unread, so
// a server that ignored the Accept header cannot make Forge handle values.
func metadataRef(raw []byte, err error) (*forgev1.ObjectRef, error) {
	defer clear(raw)
	if err != nil {
		return nil, err
	}
	var pom metav1.PartialObjectMetadata
	if jerr := json.Unmarshal(raw, &pom); jerr != nil || pom.Kind != "PartialObjectMetadata" {
		return nil, errors.New("the API server did not return metadata only")
	}
	return &forgev1.ObjectRef{
		Kind:      &forgev1.KindRef{Group: "", Kind: "Secret"},
		Namespace: pom.Namespace,
		Name:      pom.Name,
		Uid:       string(pom.UID),
	}, nil
}

// isTestFailed reports a failed JSON Patch "test" operation. The API server
// answers it with a bare 400 or 422; the patch Forge sends is otherwise always
// well-formed, so either here means the label test failed.
func isTestFailed(err error) bool {
	return apierrors.IsBadRequest(err) || apierrors.IsInvalid(err)
}

func (s *Service) write(ctx context.Context, action, ns, name string, dryRun bool, err error) {
	out := "succeeded"
	if err != nil {
		out = "failed"
	}
	s.audit.Write(ctx, audit.Record{Action: action, Kind: "Secret", Namespace: ns, Name: name, DryRun: dryRun, Outcome: out})
}
