// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"testing"

	"golang.org/x/oauth2"
)

func TestTokenAuthStyle(t *testing.T) {
	for _, tc := range []struct {
		method, secret string
		supported      []string
		want           oauth2.AuthStyle
		wantErr        bool
	}{
		{"auto", "s", nil, oauth2.AuthStyleInHeader, false},
		{"", "s", []string{"client_secret_post"}, oauth2.AuthStyleInParams, false},
		{"auto", "s", []string{"client_secret_post", "client_secret_basic"}, oauth2.AuthStyleInHeader, false},
		{"auto", "s", []string{"private_key_jwt", "client_secret_basic"}, oauth2.AuthStyleInHeader, false},
		// Public clients never send an Authorization header.
		{"auto", "", []string{"none"}, oauth2.AuthStyleInParams, false},
		{"auto", "", []string{"private_key_jwt"}, oauth2.AuthStyleInParams, false},
		{"auto", "", []string{"client_secret_basic"}, oauth2.AuthStyleInParams, false},
		{"post", "", nil, oauth2.AuthStyleInParams, false},
		// Explicit methods override discovery.
		{"post", "s", []string{"client_secret_basic"}, oauth2.AuthStyleInParams, false},
		{"basic", "s", []string{"client_secret_post"}, oauth2.AuthStyleInHeader, false},
		{"basic", "", nil, 0, true},
		{"jwt", "s", nil, 0, true},
	} {
		got, err := tokenAuthStyle(tc.method, tc.secret, tc.supported)
		if (err != nil) != tc.wantErr || (!tc.wantErr && got != tc.want) {
			t.Fatalf("tokenAuthStyle(%q, secret=%t, %v) = %v, %v", tc.method, tc.secret != "", tc.supported, got, err)
		}
	}
}
