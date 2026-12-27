// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package provisioning

import (
	"strings"
	"testing"

	"connectrpc.com/connect"
	"sigs.k8s.io/yaml"

	forgev1 "github.com/beskar7/forge/gateway/gen/forge/v1alpha1"
)

const testKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb8ZJfT2RbnM0yBH5yQ0bJcVZbW3Ml6j0Fv8cZq9qXy forge@test"

func request() *forgev1.ProvisionNodeRequest {
	return &forgev1.ProvisionNodeRequest{
		Namespace:          "lab",
		ClusterName:        "edge",
		MachineName:        "edge-cp-0",
		HostName:           "node-1",
		NodeIp:             "192.168.10.21",
		InspectionImageUrl: "https://boot.example.invalid/inspector",
		TargetImageUrl:     "http://images.example.invalid/kairos-k3s.raw",
		TargetImageDigest:  "sha256:" + strings.Repeat("a", 64),
		KubernetesVersion:  "v1.31.0+k3s1",
		SshAuthorizedKeys:  []string{testKey},
		Hardware:           &forgev1.HardwareMinimums{MinCpuCores: 2, MinMemoryGb: 4},
	}
}

func TestValidateAccepts(t *testing.T) {
	in, err := validate(request())
	if err != nil {
		t.Fatal(err)
	}
	if in.podCIDR != defaultPodCIDR || in.serviceCIDR != defaultSvcCIDR {
		t.Fatalf("CIDR defaults %s %s", in.podCIDR, in.serviceCIDR)
	}
	if len(in.hardware) != 2 || in.hardware["minDiskGB"] != nil {
		t.Fatalf("hardware %v: zero minimums are left out", in.hardware)
	}
	if in.providerID() != "b7://lab/node-1" {
		t.Fatal(in.providerID())
	}
}

func TestValidateTargetDisk(t *testing.T) {
	for _, disk := range []string{"", "/dev/nvme0n1", "/dev/disk/by-id/wwn-0x5", "/dev/disk/by-path/pci-0000:00:1f.2-ata-1"} {
		r := request()
		r.TargetDisk = disk
		in, err := validate(r)
		if err != nil || in.disk != disk {
			t.Errorf("%q: %v", disk, err)
		}
	}
}

func TestValidateRefuses(t *testing.T) {
	cases := map[string]func(r *forgev1.ProvisionNodeRequest){
		"machine name not a hostname": func(r *forgev1.ProvisionNodeRequest) { r.MachineName = "Edge.CP" },
		"cluster name":                func(r *forgev1.ProvisionNodeRequest) { r.ClusterName = "" },
		"host name":                   func(r *forgev1.ProvisionNodeRequest) { r.HostName = "Node_1" },
		"node IP":                     func(r *forgev1.ProvisionNodeRequest) { r.NodeIp = "node-1" },
		"unspecified IP":              func(r *forgev1.ProvisionNodeRequest) { r.NodeIp = "0.0.0.0" },
		"credentials in a URL":        func(r *forgev1.ProvisionNodeRequest) { r.TargetImageUrl = "http://u:p@images.example.invalid/x.raw" },
		"ftp URL":                     func(r *forgev1.ProvisionNodeRequest) { r.InspectionImageUrl = "ftp://boot/x" },
		"URL with spaces":             func(r *forgev1.ProvisionNodeRequest) { r.TargetImageUrl = "http://a/b c" },
		"both digests":                func(r *forgev1.ProvisionNodeRequest) { r.TargetImageDigestUrl = "https://images/x.sha256" },
		"no digest": func(r *forgev1.ProvisionNodeRequest) {
			r.TargetImageDigest = ""
		},
		"upper-case digest": func(r *forgev1.ProvisionNodeRequest) { r.TargetImageDigest = "sha256:" + strings.Repeat("A", 64) },
		"plain-http digest URL": func(r *forgev1.ProvisionNodeRequest) {
			r.TargetImageDigest, r.TargetImageDigestUrl = "", "http://images/x.sha256"
		},
		"by-uuid disk":     func(r *forgev1.ProvisionNodeRequest) { r.TargetDisk = "/dev/disk/by-uuid/1234" },
		"partition link":   func(r *forgev1.ProvisionNodeRequest) { r.TargetDisk = "/dev/disk/by-id/wwn-0x5-part1" },
		"link traversal":   func(r *forgev1.ProvisionNodeRequest) { r.TargetDisk = "/dev/disk/by-id/../sda" },
		"negative minimum": func(r *forgev1.ProvisionNodeRequest) { r.Hardware.MinDiskGb = -1 },
		"version":          func(r *forgev1.ProvisionNodeRequest) { r.KubernetesVersion = "1.31" },
		"no SSH key":       func(r *forgev1.ProvisionNodeRequest) { r.SshAuthorizedKeys = nil },
		"not a key":        func(r *forgev1.ProvisionNodeRequest) { r.SshAuthorizedKeys = []string{"hunter2"} },
		"key with options": func(r *forgev1.ProvisionNodeRequest) {
			r.SshAuthorizedKeys = []string{`command="/bin/sh" ` + testKey}
		},
		"key spanning lines": func(r *forgev1.ProvisionNodeRequest) {
			r.SshAuthorizedKeys = []string{testKey + "\nk3s: {enabled: false}"}
		},
		"pod CIDR with host bits": func(r *forgev1.ProvisionNodeRequest) { r.PodCidr = "10.42.0.1/16" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := request()
			mutate(r)
			_, err := validate(r)
			if connect.CodeOf(err) != connect.CodeInvalidArgument {
				t.Fatalf("want InvalidArgument, got %v", err)
			}
		})
	}
}

func TestCloudConfig(t *testing.T) {
	in, err := validate(request())
	if err != nil {
		t.Fatal(err)
	}
	out, err := in.cloudConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out, "#cloud-config\n") {
		t.Fatalf("missing header:\n%s", out)
	}
	var doc struct {
		Hostname string `json:"hostname"`
		Users    []struct {
			Name   string   `json:"name"`
			Passwd *string  `json:"passwd"`
			Groups []string `json:"groups"`
			Keys   []string `json:"ssh_authorized_keys"`
		} `json:"users"`
		K3s struct {
			Enabled bool     `json:"enabled"`
			Args    []string `json:"args"`
		} `json:"k3s"`
	}
	if err := yaml.UnmarshalStrict([]byte(out), &doc); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if doc.Hostname != "edge-cp-0" || len(doc.Users) != 1 || doc.Users[0].Name != "kairos" ||
		doc.Users[0].Passwd != nil || len(doc.Users[0].Keys) != 1 || doc.Users[0].Keys[0] != testKey {
		t.Fatalf("users or hostname wrong:\n%s", out)
	}
	want := []string{"--tls-san=192.168.10.21", "--node-ip=192.168.10.21", "--kubelet-arg=provider-id=b7://lab/node-1"}
	if !doc.K3s.Enabled || strings.Join(doc.K3s.Args, " ") != strings.Join(want, " ") {
		t.Fatalf("k3s args %v", doc.K3s.Args)
	}

	// With the image-side stage the provider ID must not be set twice.
	in.imageSetsProviderID = true
	out, _ = in.cloudConfig()
	if strings.Contains(out, "provider-id") {
		t.Fatalf("provider ID set with the image-side stage:\n%s", out)
	}
}
