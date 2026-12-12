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
	"net/netip"
	"strings"
	"unicode"

	"connectrpc.com/connect"
	"golang.org/x/net/publicsuffix"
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

// validAddress applies the rules Beskar7 uses to parse a bmc-addresses entry
// (controllers/bmc_access.go, parseBMCAllowList). Beskar7 rejects the whole
// list if any entry fails, so Forge refuses it before writing anything.
func validAddress(entry string) error {
	if entry == "" || len(entry) > 253 {
		return errors.New("is empty or too long")
	}
	if strings.Contains(entry, "/") {
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			return errors.New("is not a valid CIDR")
		}
		if prefix.Addr().Is4In6() {
			return errors.New("is an IPv4-mapped IPv6 CIDR; list the IPv4 CIDR instead")
		}
		limit := 32
		if prefix.Addr().Is4() {
			limit = 8
		}
		if prefix.Bits() < limit {
			return fmt.Errorf("is wider than /%d", limit)
		}
		return nil
	}
	if addr, err := netip.ParseAddr(entry); err == nil {
		if addr.Zone() != "" {
			return errors.New("is an IPv6 address with a zone, which is not supported")
		}
		return nil
	}
	name := strings.ToLower(entry)
	if suffix, ok := strings.CutPrefix(name, "*."); ok {
		if len(validation.IsDNS1123Subdomain(suffix)) > 0 {
			return errors.New("is not a valid *.suffix wildcard")
		}
		if ps, _ := publicsuffix.PublicSuffix(suffix); ps == suffix {
			return errors.New("is a wildcard over a public suffix")
		}
		return nil
	}
	if len(validation.IsDNS1123Subdomain(name)) > 0 {
		return errors.New("is not an IP address, CIDR, hostname or *.suffix wildcard")
	}
	return nil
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
	audit.Target(ctx, audit.Record{Kind: "Secret", Namespace: audit.Name(m.Namespace), Name: audit.Name(m.Name), DryRun: m.DryRun})
	if err := validName(m.Namespace, m.Name); err != nil {
		return nil, err
	}
	if err := validCredentials(m.Credentials); err != nil {
		return nil, err
	}
	if len(m.BmcAddresses) == 0 || len(m.BmcAddresses) > maxAddresses {
		return nil, invalid("between 1 and %d BMC addresses are required", maxAddresses)
	}
	for i, a := range m.BmcAddresses {
		if err := validAddress(a); err != nil {
			return nil, invalid("BMC address %d %v", i+1, err)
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
	s.write(ctx, m.DryRun, err)
	if err != nil {
		return nil, toConnect(err, m.Credentials)
	}
	return connect.NewResponse(&forgev1.CreateBMCCredentialsResponse{Ref: ref, DryRun: m.DryRun}), nil
}

// RotateBMCCredentials replaces the username and password of a Secret Forge
// created. The JSON Patch tests the label first, so the patch applies to no
// other Secret and needs no read.
func (s *Service) RotateBMCCredentials(ctx context.Context, req *connect.Request[forgev1.RotateBMCCredentialsRequest]) (*connect.Response[forgev1.RotateBMCCredentialsResponse], error) {
	m := req.Msg
	audit.Target(ctx, audit.Record{Kind: "Secret", Namespace: audit.Name(m.Namespace), Name: audit.Name(m.Name), DryRun: m.DryRun})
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
	s.write(ctx, m.DryRun, err)
	if err != nil {
		if isTestFailed(err) {
			return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf(
				"secret %s is not labelled %s=%s, or holds no data; only Secrets Forge created can be rotated here", m.Name, CredentialsLabel, credentialsValue))
		}
		return nil, toConnect(err, m.Credentials)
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
		// Under the metadata-only Accept header client-go cannot decode the
		// Status, so read it from the body for the real message and causes.
		var st metav1.Status
		if json.Unmarshal(raw, &st) == nil && st.Kind == "Status" && st.Status == metav1.StatusFailure {
			return nil, &apierrors.StatusError{ErrStatus: st}
		}
		return nil, err
	}
	var pom metav1.PartialObjectMetadata
	if jerr := json.Unmarshal(raw, &pom); jerr != nil || pom.Kind != "PartialObjectMetadata" {
		return nil, errNotMetadata
	}
	return &forgev1.ObjectRef{
		Kind:      &forgev1.KindRef{Group: "", Kind: "Secret"},
		Namespace: pom.Namespace,
		Name:      pom.Name,
		Uid:       string(pom.UID),
	}, nil
}

// errNotMetadata means the write was answered with something other than
// object metadata. The write itself may have succeeded.
var errNotMetadata = errors.New("the API server did not return metadata only")

// labelTestPath is the JSON Pointer of the label the rotate patch tests.
var labelTestPath = "/metadata/labels/" + strings.ReplaceAll(CredentialsLabel, "/", "~1")

// genericPatchRejection is the message the API server gives for a JSON Patch
// it could not apply; it withholds the detail, including a failed test.
const genericPatchRejection = "the server rejected our request due to an error in our request"

// isTestFailed reports that the rotate patch's label test failed. Depending
// on the version the API server names the test path, or answers with the
// bare generic rejection and no causes. Other 400 and 422 answers, such as
// an immutable Secret, carry their own message and causes and are not this.
func isTestFailed(err error) bool {
	if !apierrors.IsBadRequest(err) && !apierrors.IsInvalid(err) {
		return false
	}
	var se apierrors.APIStatus
	if !errors.As(err, &se) {
		return false
	}
	st := se.Status()
	if strings.Contains(st.Message, "testing value "+labelTestPath+" failed") {
		return true
	}
	return st.Message == genericPatchRejection && (st.Details == nil || len(st.Details.Causes) == 0)
}

// toConnect maps a write error for the browser. Admission webhooks and
// policies can quote the request in their messages, so every form in which
// the credentials were sent is removed from the text first.
func toConnect(err error, c *forgev1.BMCCredentials) error {
	if errors.Is(err, errNotMetadata) {
		return connect.NewError(connect.CodeInternal, errors.New(
			"the API server did not answer with metadata only; the Secret may have been written, check before retrying"))
	}
	ce := new(connect.Error)
	if !errors.As(resources.ToConnect(err), &ce) {
		return connect.NewError(connect.CodeUnknown, errors.New("the write failed"))
	}
	return connect.NewError(ce.Code(), errors.New(redact(ce.Message(), c)))
}

// redact removes the username and password, plain, JSON-escaped and
// base64-encoded, from text.
func redact(text string, c *forgev1.BMCCredentials) string {
	if c == nil {
		return text
	}
	var forms []string
	for _, v := range []string{c.Password, c.Username} {
		if v == "" {
			continue
		}
		j, _ := json.Marshal(v)
		forms = append(forms, v, strings.Trim(string(j), `"`),
			base64.StdEncoding.EncodeToString([]byte(v)),
			base64.RawStdEncoding.EncodeToString([]byte(v)))
	}
	for _, f := range forms {
		text = strings.ReplaceAll(text, f, "[redacted]")
	}
	return text
}

// write records the answer to a write, without any message: one could quote
// the credentials. errNotMetadata maps to an internal error, so to "unknown".
func (s *Service) write(ctx context.Context, dryRun bool, err error) {
	var mapped error
	if err != nil {
		mapped = toConnect(err, nil)
	}
	out, code := audit.Result(err, mapped, dryRun)
	s.audit.Write(ctx, audit.Record{Outcome: out, Code: code})
}
