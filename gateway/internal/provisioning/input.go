// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package provisioning

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strings"

	"connectrpc.com/connect"
	"golang.org/x/crypto/ssh"
	"k8s.io/apimachinery/pkg/util/validation"
	"sigs.k8s.io/yaml"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const (
	maxURL         = 2048
	maxKeys        = 16
	maxKeyBytes    = 8192
	maxHardware    = 1 << 20
	defaultPodCIDR = "10.42.0.0/16"
	defaultSvcCIDR = "10.43.0.0/16"
	apiServerPort  = 6443
)

var (
	digestRE  = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	versionRE = regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$`)
	diskRE    = regexp.MustCompile(`^/dev/[A-Za-z0-9._-]+$`)
	// The links inspector v0.9.0 and later resolve; the partition links among them fail the run.
	diskLinkRE = regexp.MustCompile(`^/dev/disk/by-(id|path)/[A-Za-z0-9._:+-]+$`)
	partLinkRE = regexp.MustCompile(`-part[0-9]+$`)
)

// input is a validated ProvisionNodeRequest with defaults applied.
type input struct {
	namespace, clusterName, machineName, hostName string
	nodeIP                                        netip.Addr
	inspectionURL, targetURL                      string
	digest, digestURL, disk                       string
	hardware                                      map[string]any
	version                                       string
	keys                                          []string
	imageSetsProviderID                           bool
	podCIDR, serviceCIDR                          string
}

func invalid(format string, args ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
}

func dnsLabel(what, v string) error {
	if errs := validation.IsDNS1123Label(v); len(errs) > 0 {
		return invalid("invalid %s %q: %s", what, v, strings.Join(errs, "; "))
	}
	return nil
}

// imageURL accepts an http(s) URL without credentials or whitespace.
// Beskar7 renders it on the host's kernel command line and in status, so a
// user:password in it would be exposed there.
func imageURL(what, v string, httpsOnly bool) (string, error) {
	if v == "" || len(v) > maxURL || strings.ContainsAny(v, " \t\r\n") {
		return "", invalid("%s is required, at most %d characters, without spaces", what, maxURL)
	}
	u, err := url.Parse(v)
	if err != nil || u.Host == "" || (u.Scheme != "https" && (httpsOnly || u.Scheme != "http")) {
		if httpsOnly {
			return "", invalid("%s must be an https:// URL", what)
		}
		return "", invalid("%s must be an http:// or https:// URL", what)
	}
	if u.User != nil {
		return "", invalid("%s must not carry credentials", what)
	}
	return v, nil
}

func validate(m *forgev1.ProvisionNodeRequest) (*input, error) {
	in := &input{
		namespace:           m.Namespace,
		clusterName:         m.ClusterName,
		machineName:         m.MachineName,
		hostName:            m.HostName,
		version:             m.KubernetesVersion,
		imageSetsProviderID: m.ImageSetsProviderId,
		disk:                m.TargetDisk,
	}
	if err := dnsLabel("namespace", m.Namespace); err != nil {
		return nil, err
	}
	if err := dnsLabel("cluster name", m.ClusterName); err != nil {
		return nil, err
	}
	// The machine name is also the node's hostname.
	if err := dnsLabel("machine name", m.MachineName); err != nil {
		return nil, err
	}
	if errs := validation.IsDNS1123Subdomain(m.HostName); len(errs) > 0 {
		return nil, invalid("invalid host name %q: %s", m.HostName, strings.Join(errs, "; "))
	}
	ip, err := netip.ParseAddr(m.NodeIp)
	if err != nil || ip.Zone() != "" || ip.IsUnspecified() {
		return nil, invalid("node IP %q is not an IP address", m.NodeIp)
	}
	in.nodeIP = ip
	if in.inspectionURL, err = imageURL("inspection image URL", m.InspectionImageUrl, false); err != nil {
		return nil, err
	}
	if in.targetURL, err = imageURL("target image URL", m.TargetImageUrl, false); err != nil {
		return nil, err
	}
	switch {
	case (m.TargetImageDigest == "") == (m.TargetImageDigestUrl == ""):
		return nil, invalid("set exactly one of the image digest and the digest URL")
	case m.TargetImageDigest != "":
		if !digestRE.MatchString(m.TargetImageDigest) {
			return nil, invalid("the image digest must be sha256: followed by 64 lowercase hex characters")
		}
		in.digest = m.TargetImageDigest
	default:
		if in.digestURL, err = imageURL("digest URL", m.TargetImageDigestUrl, true); err != nil {
			return nil, err
		}
	}
	if m.TargetDisk != "" {
		link := diskLinkRE.MatchString(m.TargetDisk) && !partLinkRE.MatchString(m.TargetDisk)
		if !link && !diskRE.MatchString(m.TargetDisk) {
			return nil, invalid("target disk must be a device such as /dev/sda, or the /dev/disk/by-id or /dev/disk/by-path link of a whole disk")
		}
	}
	if h := m.Hardware; h != nil {
		hw := map[string]any{}
		for _, f := range []struct {
			key string
			v   int32
		}{{"minCPUCores", h.MinCpuCores}, {"minMemoryGB", h.MinMemoryGb}, {"minDiskGB", h.MinDiskGb}} {
			if f.v < 0 || f.v > maxHardware {
				return nil, invalid("hardware minimum %s is out of range", f.key)
			}
			if f.v > 0 {
				hw[f.key] = f.v
			}
		}
		if len(hw) > 0 {
			in.hardware = hw
		}
	}
	if !versionRE.MatchString(m.KubernetesVersion) {
		return nil, invalid("Kubernetes version must look like v1.31.0")
	}
	if len(m.SshAuthorizedKeys) == 0 || len(m.SshAuthorizedKeys) > maxKeys {
		return nil, invalid("between 1 and %d SSH public keys are required", maxKeys)
	}
	for i, k := range m.SshAuthorizedKeys {
		k = strings.TrimSpace(k)
		if len(k) > maxKeyBytes || strings.ContainsAny(k, "\r\n") {
			return nil, invalid("SSH key %d must be one line of at most %d bytes", i+1, maxKeyBytes)
		}
		if _, _, opts, _, err := ssh.ParseAuthorizedKey([]byte(k)); err != nil || len(opts) > 0 {
			return nil, invalid("SSH key %d is not a public key in authorized_keys format (without options)", i+1)
		}
		in.keys = append(in.keys, k)
	}
	if in.podCIDR, err = cidr("pod", m.PodCidr, defaultPodCIDR); err != nil {
		return nil, err
	}
	if in.serviceCIDR, err = cidr("service", m.ServiceCidr, defaultSvcCIDR); err != nil {
		return nil, err
	}
	return in, nil
}

func cidr(what, v, def string) (string, error) {
	if v == "" {
		return def, nil
	}
	p, err := netip.ParsePrefix(v)
	if err != nil || p.Masked() != p {
		return "", invalid("%s CIDR %q is not a network prefix", what, v)
	}
	return p.String(), nil
}

// providerID is the ID Beskar7 stamps on the machine: b7://<ns>/<host>.
func (in *input) providerID() string {
	return "b7://" + in.namespace + "/" + in.hostName
}

// cloudConfig renders the bootstrap Secret's value: the Kairos
// #cloud-config of examples/kairos-k3s-node.yaml, with SSH keys in place of
// the example's fixed password. It is encoded as YAML from data, never by
// string templating, so no input can add keys.
func (in *input) cloudConfig() (string, error) {
	args := []string{
		"--tls-san=" + in.nodeIP.String(),
		"--node-ip=" + in.nodeIP.String(),
	}
	if !in.imageSetsProviderID {
		// CAPI binds the Machine to the Node by this ID; it must be set before
		// k3s first starts. With the image-side stage it must not be set here.
		args = append(args, "--kubelet-arg=provider-id="+in.providerID())
	}
	doc := map[string]any{
		"hostname": in.machineName,
		"users": []any{map[string]any{
			"name":                "kairos",
			"groups":              []string{"admin"},
			"ssh_authorized_keys": in.keys,
		}},
		"k3s": map[string]any{"enabled": true, "args": args},
	}
	b, err := yaml.Marshal(doc)
	if err != nil {
		return "", errors.New("rendering the cloud-config failed")
	}
	return "#cloud-config\n" + string(b), nil
}
