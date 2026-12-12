// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package resources implements ResourceService: allowlisted, schema-aware
// access to Kubernetes resources executed with the caller's identity.
package resources

import (
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Verb is an operation the gateway may permit on a kind.
type Verb string

const (
	VerbGet    Verb = "get"
	VerbList   Verb = "list"
	VerbWatch  Verb = "watch"
	VerbCreate Verb = "create"
	VerbUpdate Verb = "update"
	VerbDelete Verb = "delete"
)

var (
	readVerbs  = []Verb{VerbGet, VerbList, VerbWatch}
	writeVerbs = []Verb{VerbGet, VerbList, VerbWatch, VerbCreate, VerbUpdate, VerbDelete}
)

// KindPolicy describes what the gateway permits for one kind. The caller's
// Kubernetes RBAC is applied on top of it by the API server.
type KindPolicy struct {
	GroupKind schema.GroupKind
	Verbs     []Verb
	// ProtectedPaths are JSON pointer prefixes (beyond the global set) that
	// ordinary edits may not change.
	ProtectedPaths []string
	// MetadataRoots are JSON pointers to embedded object metadata (a
	// template's spec.template.metadata) whose annotations and labels are
	// copied onto created objects, so the protected labels apply there too.
	// Protected annotations are refused in any embedded metadata.
	MetadataRoots []string
}

// Allows reports whether v is permitted.
func (p KindPolicy) Allows(v Verb) bool {
	for _, x := range p.Verbs {
		if x == v {
			return true
		}
	}
	return false
}

const (
	infraGroup = "infrastructure.cluster.x-k8s.io"
	capiGroup  = "cluster.x-k8s.io"
)

// DefaultPolicies is the allowlist. Secrets are deliberately absent: they are
// never readable through Forge, and credential writes use a dedicated
// write-only workflow.
func DefaultPolicies() []KindPolicy {
	return []KindPolicy{
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "PhysicalHost"}, Verbs: writeVerbs,
			// consumerRef and consumerPool record claims made by the machine
			// controller; editing them would bypass claim safety.
			ProtectedPaths: []string{"/spec/consumerRef", "/spec/consumerPool"}},
		// PhysicalHostPool is served from Beskar7 v0.14.0 behind --enable-host-pools.
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "PhysicalHostPool"}, Verbs: writeVerbs},
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "Beskar7Machine"}, Verbs: writeVerbs,
			// providerID is set by the controller when the host is ready.
			ProtectedPaths: []string{"/spec/providerID"}},
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "Beskar7MachineTemplate"}, Verbs: writeVerbs,
			ProtectedPaths: []string{"/spec/template/spec/providerID"},
			// Cluster API copies spec.template.metadata onto every machine.
			MetadataRoots: []string{"/spec/template/metadata"}},
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "Beskar7Cluster"}, Verbs: writeVerbs},
		{GroupKind: schema.GroupKind{Group: infraGroup, Kind: "Beskar7ClusterTemplate"}, Verbs: writeVerbs,
			MetadataRoots: []string{"/spec/template/metadata"}},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "Cluster"}, Verbs: writeVerbs},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "Machine"},
			// Deleting a Machine is how its host is released. Creating one is
			// left to guided provisioning (ADR-0013).
			Verbs: append([]Verb{VerbDelete}, readVerbs...)},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "MachineSet"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "MachineDeployment"}, Verbs: writeVerbs},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "MachineHealthCheck"}, Verbs: writeVerbs},
		{GroupKind: schema.GroupKind{Group: capiGroup, Kind: "ClusterClass"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "controlplane.cluster.x-k8s.io", Kind: "KubeadmControlPlane"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "bootstrap.cluster.x-k8s.io", Kind: "KubeadmConfig"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "bootstrap.cluster.x-k8s.io", Kind: "KubeadmConfigTemplate"}, Verbs: readVerbs},
		// cluster-api-provider-kairos control plane, read-only. Its
		// kairosConfigTemplate is only a reference. KairosConfig and
		// KairosConfigTemplate are deliberately absent: they can hold join
		// tokens and the default user's password inline.
		{GroupKind: schema.GroupKind{Group: "controlplane.cluster.x-k8s.io", Kind: "KairosControlPlane"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "", Kind: "Event"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "events.k8s.io", Kind: "Event"}, Verbs: readVerbs},
		{GroupKind: schema.GroupKind{Group: "", Kind: "Namespace"}, Verbs: []Verb{VerbGet, VerbList}},
	}
}

// globalProtected are JSON pointer prefixes no ordinary edit may change.
var globalProtected = []string{
	"/apiVersion",
	"/kind",
	"/status",
	"/metadata/name",
	"/metadata/namespace",
	"/metadata/uid",
	"/metadata/resourceVersion",
	"/metadata/generation",
	"/metadata/creationTimestamp",
	"/metadata/deletionTimestamp",
	"/metadata/deletionGracePeriodSeconds",
	"/metadata/managedFields",
	"/metadata/selfLink",
	"/metadata/finalizers",
	"/metadata/ownerReferences",
	"/metadata/generateName",
}

// protectedAnnotations may not be added, changed or removed through ordinary
// editing. They are either controller-owned state or signed signals whose
// HMAC binding only the Beskar7 callback handlers can produce, or they are
// high-impact actions that require the dedicated confirmation workflow.
var protectedAnnotations = []string{
	"infrastructure.cluster.x-k8s.io/inspection-request",
	"infrastructure.cluster.x-k8s.io/inspection-result-ref",
	"infrastructure.cluster.x-k8s.io/provisioned-request",
	"infrastructure.cluster.x-k8s.io/provision-failed-request",
	"infrastructure.cluster.x-k8s.io/cleaned-request",
	"infrastructure.cluster.x-k8s.io/clean-failed-request",
	"infrastructure.cluster.x-k8s.io/bootstrap-url",
	"infrastructure.cluster.x-k8s.io/bootstrap-token",
	"infrastructure.cluster.x-k8s.io/boot-nonce",
	"infrastructure.cluster.x-k8s.io/release-power-off-requested-at",
	"infrastructure.cluster.x-k8s.io/force-release",
	"kubectl.kubernetes.io/last-applied-configuration",
	// Mirrored by the Beskar7Cluster controller from spec.setNodeProviderID.
	"beskar7.infrastructure.cluster.x-k8s.io/set-node-provider-id",
}

// protectedAnnotationPrefixes protect whole annotation families.
var protectedAnnotationPrefixes = []string{
	"clusterctl.cluster.x-k8s.io/",
}

// protectedLabels are owned by Cluster API.
var protectedLabels = []string{
	"cluster.x-k8s.io/cluster-name",
	"cluster.x-k8s.io/control-plane",
	"cluster.x-k8s.io/set-name",
	"cluster.x-k8s.io/deployment-name",
	"cluster.x-k8s.io/machine-name",
}

func protectedAnnotation(key string) bool {
	if strings.HasSuffix(key, "-binding") && strings.HasPrefix(key, "infrastructure.cluster.x-k8s.io/") {
		return true
	}
	for _, k := range protectedAnnotations {
		if key == k {
			return true
		}
	}
	for _, p := range protectedAnnotationPrefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

func protectedLabel(key string) bool {
	for _, k := range protectedLabels {
		if key == k {
			return true
		}
	}
	return false
}

// pathProtected reports whether a JSON pointer (leaf) path is protected.
func pathProtected(p string, extra []string, metaRoots ...string) bool {
	for _, set := range [][]string{globalProtected, extra} {
		for _, pre := range set {
			if p == pre || strings.HasPrefix(p, pre+"/") {
				return true
			}
		}
	}
	return protectedMetaKey(p, append([]string{"/metadata"}, metaRoots...))
}

// embeddedAnnotations is the path of annotations in metadata embedded in an
// object: a machine template, or a machine deployment of a cluster topology.
const embeddedAnnotations = "/metadata/annotations/"

// protectedMetaKey reports whether p is a protected annotation or label
// under one of the metadata roots, or a protected annotation in metadata
// embedded anywhere else. Cluster API copies those annotations onto existing
// machines in place, so force-release on a MachineDeployment would reach
// machines that are running. Labels are checked under the roots only: a
// machine template rightly names its cluster.
func protectedMetaKey(p string, roots []string) bool {
	for at, rest := 0, p; ; {
		i := strings.Index(rest, embeddedAnnotations)
		if i < 0 {
			break
		}
		at += i
		if at > 0 && protectedAnnotation(unescapePointer(firstSegment(rest[i+len(embeddedAnnotations):]))) {
			return true
		}
		// Keep the last "/": the next match may begin with it.
		at += len(embeddedAnnotations) - 1
		rest = p[at:]
	}
	for _, root := range roots {
		if k, ok := strings.CutPrefix(p, root+"/annotations/"); ok {
			if protectedAnnotation(unescapePointer(firstSegment(k))) {
				return true
			}
		}
		if k, ok := strings.CutPrefix(p, root+"/labels/"); ok {
			if protectedLabel(unescapePointer(firstSegment(k))) {
				return true
			}
		}
	}
	return false
}

func firstSegment(s string) string {
	if i := strings.IndexByte(s, '/'); i >= 0 {
		return s[:i]
	}
	return s
}

func escapePointer(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1")
}

func unescapePointer(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~1", "/"), "~0", "~")
}
