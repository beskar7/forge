// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

// Command browser-stack serves what the browser tests (test/browser) drive: a
// real API server (envtest: no controllers) with the Beskar7 CRDs and the
// chart's RBAC, the gateway binary with local accounts, and a TLS edge in
// front of the frontend container. Everything listens on loopback only.
//
// It also serves the API with admin rights on loopback, so that tests can act
// as a controller or as somebody else editing an object. Run it through
// scripts/browser-tests.sh, never anywhere that matters.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	authv1 "k8s.io/api/authentication/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"sigs.k8s.io/controller-runtime/pkg/envtest"

	"github.com/beskar7/forge/gateway/test/integration/fakekubelet"
)

// Account usernames and their groups. The groups are bound in the rendered
// chart (viewers, operators) and in the seed (the others).
var accounts = map[string][]string{
	"vera":  {"viewers"},
	"oscar": {"operators", "infra-admins"},
	"tessa": {"team-a"}, // Sees one namespace and may not list namespaces.
	"ada":   {"admins"}, // Manages local accounts and access (Users page).
}

type options struct {
	gateway, crds, rbac, seed, out                       string
	edgeAddr, frontend, gatewayAddr, apiAddr, healthAddr string
	large                                                bool
}

func main() {
	var o options
	flag.StringVar(&o.gateway, "gateway", "", "forge-gateway binary")
	flag.StringVar(&o.crds, "crds", "", "comma-separated CRD directories")
	flag.StringVar(&o.rbac, "rbac", "", "rendered chart; only its RBAC objects are applied")
	flag.StringVar(&o.seed, "seed", "", "directory of objects to create, in file order")
	flag.StringVar(&o.out, "out", "", "directory for accounts and kubeconfig; ready.json appears there last")
	flag.StringVar(&o.edgeAddr, "edge", "127.0.0.1:28453", "TLS address the browser opens")
	flag.StringVar(&o.frontend, "frontend", "127.0.0.1:28454", "frontend container")
	flag.StringVar(&o.gatewayAddr, "gateway-listen", "127.0.0.1:28455", "gateway address")
	flag.StringVar(&o.healthAddr, "health-listen", "127.0.0.1:28457", "health endpoints of the gateway")
	flag.StringVar(&o.apiAddr, "api", "127.0.0.1:28456", "admin API address, for tests")
	flag.BoolVar(&o.large, "large", false, "add the large inventory of the performance tests")
	flag.Parse()
	if err := run(o); err != nil {
		log.Fatal("browser-stack: ", err)
	}
}

func run(o options) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Set explicitly: unset, envtest follows USE_EXISTING_CLUSTER to whatever
	// cluster the user's kubeconfig names.
	existing := false
	env := &envtest.Environment{
		CRDDirectoryPaths:     strings.Split(o.crds, ","),
		ErrorIfCRDPathMissing: true,
		UseExistingCluster:    &existing,
	}
	admin, err := env.Start()
	if err != nil {
		return fmt.Errorf("start API server: %w", err)
	}
	defer func() { _ = env.Stop() }()
	admin.QPS, admin.Burst = 1000, 1000

	s, err := newSeeder(admin)
	if err != nil {
		return err
	}
	for _, ns := range []string{"forge", "capb7-system", "capi-system"} {
		if _, err := s.kube.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}, metav1.CreateOptions{}); err != nil {
			return err
		}
	}
	isRBAC := func(u *unstructured.Unstructured) bool {
		return u.GetKind() == "ServiceAccount" || u.GroupVersionKind().Group == "rbac.authorization.k8s.io"
	}
	if err := s.applyFile(ctx, o.rbac, isRBAC); err != nil {
		return fmt.Errorf("chart RBAC: %w", err)
	}
	if err := fakekubelet.Start(ctx, s.kube, "node-1", controllerLog); err != nil {
		return fmt.Errorf("node: %w", err)
	}
	files, err := filepath.Glob(filepath.Join(o.seed, "*.yaml"))
	if err != nil {
		return err
	}
	sort.Strings(files)
	for _, f := range files {
		if err := s.applyFile(ctx, f, nil); err != nil {
			return fmt.Errorf("seed %s: %w", f, err)
		}
	}

	if o.large {
		for i := range 15 {
			accounts[fmt.Sprintf("crowd-%02d", i)] = []string{"viewers"}
		}
		if err := s.scale(ctx); err != nil {
			return fmt.Errorf("large inventory: %w", err)
		}
	}

	kubeconfig := filepath.Join(o.out, "gateway.kubeconfig")
	if err := gatewayKubeconfig(ctx, s.kube, admin, kubeconfig); err != nil {
		return err
	}
	accountsFile := filepath.Join(o.out, "accounts.yaml")
	passwords, err := writeAccounts(ctx, o.gateway, accountsFile)
	if err != nil {
		return err
	}
	// The Users page edits the Secret. No kubelet copies it into the file, so
	// changes made there do not reach sign-in here.
	file, err := os.ReadFile(accountsFile) //nolint:gosec // written just above
	if err != nil {
		return err
	}
	if _, err := s.kube.CoreV1().Secrets("forge").Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "accounts"},
		Data:       map[string][]byte{"accounts.yaml": file},
	}, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("account Secret: %w", err)
	}

	gwLog, err := os.Create(filepath.Join(o.out, "gateway.log"))
	if err != nil {
		return err
	}
	defer func() { _ = gwLog.Close() }()
	gw := exec.CommandContext(ctx, o.gateway, //nolint:gosec // paths come from the runner script
		"--listen="+o.gatewayAddr, "--health-listen="+o.healthAddr, "--auth-mode=local", "--local-accounts-file="+accountsFile,
		"--local-accounts-secret=forge/accounts", "--rbac-profile-prefix=forge",
		"--allowed-origins=https://"+o.edgeAddr, "--kubeconfig="+kubeconfig, "--log-level=debug",
		"--cluster-name=browser-tests", "--cluster-display-name=Browser tests",
		"--component-namespaces=capi-system")
	gw.Stdout, gw.Stderr = gwLog, gwLog
	gw.Cancel = func() error { return gw.Process.Signal(syscall.SIGTERM) }
	gw.WaitDelay = 20 * time.Second
	if err := gw.Start(); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(o.out, "gateway.pid"), []byte(strconv.Itoa(gw.Process.Pid)), 0o600); err != nil {
		return err
	}
	failed := make(chan error, 3)
	go func() {
		failed <- fmt.Errorf("gateway ended: %w", errors.Join(gw.Wait(), errors.New("see gateway.log")))
	}()

	if err := serveEdge(ctx, o.edgeAddr, o.frontend, failed); err != nil {
		return err
	}
	if err := serveAPI(ctx, o.apiAddr, admin, failed); err != nil {
		return err
	}
	// Both listeners, and both answers the probes need.
	for _, u := range []string{o.gatewayAddr + "/healthz", o.healthAddr + "/healthz", o.healthAddr + "/readyz"} {
		if err := waitFor(ctx, "http://"+u, failed); err != nil {
			return err
		}
	}

	ready, err := json.Marshal(map[string]any{
		"url": "https://" + o.edgeAddr, "api": "http://" + o.apiAddr, "passwords": passwords,
	})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(o.out, "ready.json.tmp"), ready, 0o600); err != nil {
		return err
	}
	if err := os.Rename(filepath.Join(o.out, "ready.json.tmp"), filepath.Join(o.out, "ready.json")); err != nil {
		return err
	}
	log.Print("ready on https://", o.edgeAddr)
	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
}

// controllerLog is what the Beskar7 controller of the seed logged, with a
// password as a BMC may repeat it in an answer.
func controllerLog(w http.ResponseWriter, r fakekubelet.Request) {
	if r.Previous {
		fakekubelet.Lines(w, r, []string{`{"level":"info","msg":"starting manager"}`, "panic: runtime error: invalid memory address", "goroutine 1 [running]:"})
		return
	}
	var lines []string
	for i := range 700 {
		lines = append(lines, fmt.Sprintf(`{"level":"info","logger":"physicalhost","msg":"Reconciling PhysicalHost","PhysicalHost":{"name":"worker-%02d","namespace":"metal"},"attempt":%d}`, i%5+1, i))
	}
	fakekubelet.Lines(w, r, append(lines,
		`{"level":"error","logger":"physicalhost","msg":"Reconciler error","PhysicalHost":{"name":"broken-01","namespace":"metal"},"error":"connect to https://root:planted-secret@broken-01.bmc.example.test/redfish/v1: 401 {\"Password\":\"planted-secret\"}"}`))
}

type seeder struct {
	kube   kubernetes.Interface
	dyn    dynamic.Interface
	mapper meta.RESTMapper
}

func newSeeder(cfg *rest.Config) (*seeder, error) {
	k, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	d, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	dc, err := discovery.NewDiscoveryClientForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return &seeder{kube: k, dyn: d, mapper: restmapper.NewDeferredDiscoveryRESTMapper(memory.NewMemCacheClient(dc))}, nil
}

func (s *seeder) resource(u *unstructured.Unstructured) (dynamic.ResourceInterface, error) {
	k := u.GroupVersionKind()
	m, err := s.mapper.RESTMapping(k.GroupKind(), k.Version)
	if err != nil {
		return nil, err
	}
	if m.Scope.Name() == meta.RESTScopeNameRoot {
		return s.dyn.Resource(m.Resource), nil
	}
	if u.GetNamespace() == "" {
		u.SetNamespace("forge") // As helm does with the release namespace.
	}
	return s.dyn.Resource(m.Resource).Namespace(u.GetNamespace()), nil
}

// Placeholders in seed files: the uid of an object created before, and a time
// relative to now, so that ages read the same on every run.
var (
	uidRef  = regexp.MustCompile(`\$uid\(([^/)]+)/([^/)]+)/([^/)]+)/([^/)]+)\)`)
	timeRef = regexp.MustCompile(`\$ago\(([^)]+)\)`)
)

func (s *seeder) applyFile(ctx context.Context, path string, keep func(*unstructured.Unstructured) bool) error {
	f, err := os.ReadFile(path) //nolint:gosec // path comes from the runner script
	if err != nil {
		return err
	}
	dec := yaml.NewYAMLReader(bufio.NewReader(bytes.NewReader(f)))
	for {
		doc, err := dec.Read()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		text, err := s.expand(ctx, string(doc))
		if err != nil {
			return err
		}
		u := &unstructured.Unstructured{}
		if err := yaml.Unmarshal([]byte(text), &u.Object); err != nil {
			return err
		}
		if len(u.Object) == 0 || (keep != nil && !keep(u)) {
			continue
		}
		if err := s.create(ctx, u); err != nil {
			return fmt.Errorf("%s %s/%s: %w", u.GetKind(), u.GetNamespace(), u.GetName(), err)
		}
	}
}

func (s *seeder) expand(ctx context.Context, text string) (string, error) {
	var failed error
	text = timeRef.ReplaceAllStringFunc(text, func(m string) string {
		d, err := time.ParseDuration(timeRef.FindStringSubmatch(m)[1])
		if err != nil {
			failed = err
		}
		return time.Now().Add(-d).UTC().Format(time.RFC3339)
	})
	text = uidRef.ReplaceAllStringFunc(text, func(m string) string {
		p := uidRef.FindStringSubmatch(m)
		u := &unstructured.Unstructured{}
		u.SetAPIVersion(map[string]string{
			"capi": "cluster.x-k8s.io/v1beta2", "b7": "infrastructure.cluster.x-k8s.io/v1beta2",
		}[p[1]])
		u.SetKind(p[2])
		u.SetNamespace(p[3])
		r, err := s.resource(u)
		if err != nil {
			failed = err
			return ""
		}
		got, err := r.Get(ctx, p[4], metav1.GetOptions{})
		if err != nil {
			failed = err
			return ""
		}
		return string(got.GetUID())
	})
	return text, failed
}

func (s *seeder) create(ctx context.Context, u *unstructured.Unstructured) error {
	r, err := s.resource(u)
	if err != nil {
		return err
	}
	status, hasStatus := u.Object["status"]
	made, err := r.Create(ctx, u, metav1.CreateOptions{FieldValidation: metav1.FieldValidationStrict})
	if apierrors.IsAlreadyExists(err) && u.GetKind() == "Namespace" {
		return nil
	}
	if err != nil || !hasStatus {
		return err
	}
	made.Object["status"] = status
	_, err = r.UpdateStatus(ctx, made, metav1.UpdateOptions{FieldValidation: metav1.FieldValidationStrict})
	return err
}

// gatewayKubeconfig logs the gateway in as the chart's ServiceAccount, so it
// holds exactly the rights an install gives it.
func gatewayKubeconfig(ctx context.Context, k kubernetes.Interface, admin *rest.Config, path string) error {
	seconds := int64((8 * time.Hour).Seconds())
	tok, err := k.CoreV1().ServiceAccounts("forge").CreateToken(ctx, "forge-gateway",
		&authv1.TokenRequest{Spec: authv1.TokenRequestSpec{ExpirationSeconds: &seconds}}, metav1.CreateOptions{})
	if err != nil {
		return fmt.Errorf("gateway token: %w", err)
	}
	c := clientcmdapi.NewConfig()
	c.Clusters["test"] = &clientcmdapi.Cluster{Server: admin.Host, CertificateAuthorityData: admin.CAData}
	c.AuthInfos["gateway"] = &clientcmdapi.AuthInfo{Token: tok.Status.Token}
	c.Contexts["test"] = &clientcmdapi.Context{Cluster: "test", AuthInfo: "gateway"}
	c.CurrentContext = "test"
	return clientcmd.WriteToFile(*c, path)
}

// writeAccounts gives every account a random password, hashed by the gateway
// itself.
func writeAccounts(ctx context.Context, gateway, path string) (map[string]string, error) {
	passwords := map[string]string{}
	var b strings.Builder
	b.WriteString("accounts:\n")
	for name, groups := range accounts {
		raw := make([]byte, 18)
		if _, err := rand.Read(raw); err != nil {
			return nil, err
		}
		passwords[name] = base64.RawURLEncoding.EncodeToString(raw)
		cmd := exec.CommandContext(ctx, gateway, "hash-password") //nolint:gosec // path comes from the runner script
		cmd.Stdin = strings.NewReader(passwords[name] + "\n")
		hash, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("hash-password: %w", err)
		}
		fmt.Fprintf(&b, "  - username: %s\n    passwordHash: %q\n    groups: [%s]\n", name, strings.TrimSpace(string(hash)), strings.Join(groups, ", "))
	}
	return passwords, os.WriteFile(path, []byte(b.String()), 0o600)
}

// serveEdge terminates TLS with a throwaway certificate, as an ingress would.
func serveEdge(ctx context.Context, addr, upstream string, failed chan<- error) error {
	cert, err := selfSigned()
	if err != nil {
		return err
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(&url.URL{Scheme: "http", Host: upstream})
			r.Out.Host = r.In.Host
			r.SetXForwarded()
		},
		FlushInterval: -1, // Watches stream.
		// A kept connection may be one that nginx is just closing, and a
		// POST on it then fails instead of being sent again.
		Transport: &http.Transport{DisableKeepAlives: true},
		ErrorLog:  log.New(os.Stderr, "edge: ", 0),
	}
	return serve(ctx, addr, proxy, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}, failed)
}

func serveAPI(ctx context.Context, addr string, admin *rest.Config, failed chan<- error) error {
	tr, err := rest.TransportFor(admin)
	if err != nil {
		return err
	}
	u, err := url.Parse(admin.Host)
	if err != nil {
		return err
	}
	if u.Scheme == "" {
		u = &url.URL{Scheme: "https", Host: admin.Host}
	}
	proxy := &httputil.ReverseProxy{
		Rewrite:   func(r *httputil.ProxyRequest) { r.SetURL(u) },
		Transport: tr,
	}
	// A page must not be able to use it: browsers always send Origin or
	// Sec-Fetch-Site, the tests never do.
	return serve(ctx, addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.Host != addr {
			http.Error(w, "not for browsers", http.StatusForbidden)
			return
		}
		proxy.ServeHTTP(w, r)
	}), nil, failed)
}

func serve(ctx context.Context, addr string, h http.Handler, tc *tls.Config, failed chan<- error) error {
	ln, err := (&net.ListenConfig{}).Listen(ctx, "tcp", addr)
	if err != nil {
		return err
	}
	srv := &http.Server{Handler: h, TLSConfig: tc, ReadHeaderTimeout: 10 * time.Second, ErrorLog: log.New(io.Discard, "", 0)} // Browsers reject the certificate before accepting it.
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	go func() {
		if tc != nil {
			failed <- srv.ServeTLS(ln, "", "")
			return
		}
		failed <- srv.Serve(ln)
	}()
	return nil
}

func waitFor(ctx context.Context, u string, failed <-chan error) error {
	for range 100 {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return err
		}
		if res, err := http.DefaultClient.Do(req); err == nil {
			_ = res.Body.Close()
			if res.StatusCode == http.StatusOK {
				return nil
			}
		}
		select {
		case err := <-failed:
			return err
		case <-time.After(200 * time.Millisecond):
		}
	}
	return errors.New("the gateway did not become ready")
}

func selfSigned() (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Forge browser tests"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}
