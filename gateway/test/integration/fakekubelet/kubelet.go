// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Package fakekubelet stands in for the part of a kubelet that serves
// container logs, so that the API server of envtest, which has no nodes, can
// answer pods/log. For tests only; it listens on loopback.
package fakekubelet

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// Request is a request for a log.
type Request struct {
	*http.Request
	Namespace, Pod, Container string
	Previous, Timestamps      bool
	// Tail is the number of lines asked for, or -1.
	Tail int
}

// Start creates the node and serves the logs of its Pods until ctx ends.
func Start(ctx context.Context, cs kubernetes.Interface, node string, serve func(http.ResponseWriter, Request)) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	ln, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	srv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
			if len(parts) != 4 || parts[0] != "containerLogs" {
				http.NotFound(w, r)
				return
			}
			q := r.URL.Query()
			tail, err := strconv.Atoi(q.Get("tailLines"))
			if err != nil {
				tail = -1
			}
			serve(w, Request{Request: r, Namespace: parts[1], Pod: parts[2], Container: parts[3],
				Previous: q.Get("previous") == "true", Timestamps: q.Get("timestamps") == "true", Tail: tail})
		}),
	}
	go func() { _ = srv.ServeTLS(ln, "", "") }()
	go func() { <-ctx.Done(); _ = srv.Close() }()
	n, err := cs.CoreV1().Nodes().Create(ctx, &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: node}}, metav1.CreateOptions{})
	if err != nil {
		return err
	}
	n.Status.Addresses = []corev1.NodeAddress{{Type: corev1.NodeInternalIP, Address: "127.0.0.1"}}
	n.Status.DaemonEndpoints.KubeletEndpoint.Port = int32(ln.Addr().(*net.TCPAddr).Port) //nolint:gosec,errcheck // a TCP port
	_, err = cs.CoreV1().Nodes().UpdateStatus(ctx, n, metav1.UpdateOptions{})
	return err
}

// Lines sends the newest lines that were asked for, as a kubelet does, one
// second apart up to now.
func Lines(w http.ResponseWriter, r Request, lines []string) {
	from := 0
	if r.Tail >= 0 {
		from = max(0, len(lines)-r.Tail)
	}
	for i, l := range lines[from:] {
		if r.Timestamps {
			l = time.Now().Add(-time.Duration(len(lines)-from-i)*time.Second).UTC().Format(time.RFC3339Nano) + " " + l
		}
		if _, err := io.WriteString(w, l+"\n"); err != nil {
			return
		}
	}
}
