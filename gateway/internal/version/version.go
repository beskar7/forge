// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package version holds build metadata set through -ldflags.
package version

var (
	// Version is the gateway release version.
	Version = "dev"
	// Commit is the git commit the binary was built from.
	Commit = "unknown"
)

// APIVersion is the Forge RPC API version.
const APIVersion = "forge.v1alpha1"
