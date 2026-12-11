// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"

	"github.com/beskar7/forge/gateway/internal/localaccounts"
)

// hashPasswordCommand prints an Argon2id hash for a local account
// (ADR-0011). In a terminal it reads the password twice without echo;
// otherwise it reads one line from stdin, so it can be scripted without the
// password appearing in process arguments.
func hashPasswordCommand(in io.Reader, out, prompt io.Writer) error {
	var pw string
	if f, ok := in.(*os.File); ok && term.IsTerminal(int(f.Fd())) {
		first, err := readHidden(f, prompt, "Password: ")
		if err != nil {
			return err
		}
		second, err := readHidden(f, prompt, "Repeat password: ")
		if err != nil {
			return err
		}
		if first != second {
			return errors.New("passwords do not match")
		}
		pw = first
	} else {
		line, err := bufio.NewReader(in).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		pw = strings.TrimRight(line, "\r\n")
	}
	h, err := localaccounts.HashPassword(pw)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, h)
	return err
}

func readHidden(f *os.File, prompt io.Writer, label string) (string, error) {
	_, _ = fmt.Fprint(prompt, label)
	b, err := term.ReadPassword(int(f.Fd()))
	_, _ = fmt.Fprintln(prompt)
	return string(b), err
}
