// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package auth

import (
	"testing"

	"golang.org/x/oauth2"
)

func TestTokenAuthStyle(t *testing.T) {
	for _, tc := range []struct {
		in   []string
		want oauth2.AuthStyle
	}{
		{nil, oauth2.AuthStyleInHeader},
		{[]string{"client_secret_post"}, oauth2.AuthStyleInParams},
		{[]string{"client_secret_post", "client_secret_basic"}, oauth2.AuthStyleInHeader},
		{[]string{"private_key_jwt", "client_secret_basic"}, oauth2.AuthStyleInHeader},
	} {
		if got := tokenAuthStyle(tc.in); got != tc.want {
			t.Fatalf("tokenAuthStyle(%v) = %v, want %v", tc.in, got, tc.want)
		}
	}
}
