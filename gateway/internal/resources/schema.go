// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package resources

import (
	"encoding/json"
	"fmt"

	"k8s.io/apimachinery/pkg/runtime/schema"
)

// extractSchema returns the component schema for gvk from an OpenAPI v3
// group-version document. CRD schemas are self-contained apart from
// references to ObjectMeta, which the frontend renders with its own metadata
// editor.
func extractSchema(doc []byte, gvk schema.GroupVersionKind) ([]byte, error) {
	var d struct {
		Components struct {
			Schemas map[string]json.RawMessage `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(doc, &d); err != nil {
		return nil, fmt.Errorf("parse openapi document: %w", err)
	}
	for _, raw := range d.Components.Schemas {
		var probe struct {
			GVK []struct {
				Group   string `json:"group"`
				Version string `json:"version"`
				Kind    string `json:"kind"`
			} `json:"x-kubernetes-group-version-kind"`
		}
		if err := json.Unmarshal(raw, &probe); err != nil {
			continue
		}
		for _, g := range probe.GVK {
			if g.Group == gvk.Group && g.Version == gvk.Version && g.Kind == gvk.Kind {
				return raw, nil
			}
		}
	}
	return nil, fmt.Errorf("no schema published for %s", gvk.String())
}
