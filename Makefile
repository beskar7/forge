# Beskar7 Forge

SHELL := /bin/bash
BIN := $(CURDIR)/bin
# The version without the tag's leading v, as the install guide passes it to image builds.
VERSION ?= $(patsubst v%,%,$(shell git describe --tags --always --dirty 2>/dev/null || echo dev))
COMMIT ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
GOLANGCI_LINT_VERSION := v2.14.0
GOVULNCHECK_VERSION := v1.11.0
GO_LICENSES_VERSION := v2.0.1
# Licenses the gateway binary may contain (ADR-0010).
GO_ALLOWED_LICENSES := Apache-2.0,BSD-2-Clause,BSD-3-Clause,MIT,ISC
SETUP_ENVTEST_VERSION := v0.25.3
ENVTEST_K8S_VERSION := 1.35.0
LDFLAGS := -s -w -X github.com/beskar7/forge/gateway/internal/version.Version=$(VERSION) -X github.com/beskar7/forge/gateway/internal/version.Commit=$(COMMIT)

.PHONY: help
help: ## Show targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "%-22s %s\n", $$1, $$2}'

## Tools

$(BIN)/buf: tools/go.mod
	cd tools && go build -o $(BIN)/buf github.com/bufbuild/buf/cmd/buf

$(BIN)/protoc-gen-go: gateway/go.mod
	cd gateway && go build -o $(BIN)/protoc-gen-go google.golang.org/protobuf/cmd/protoc-gen-go

$(BIN)/protoc-gen-connect-go: gateway/go.mod
	cd gateway && go build -o $(BIN)/protoc-gen-connect-go connectrpc.com/connect/cmd/protoc-gen-connect-go

$(BIN)/go-licenses-$(GO_LICENSES_VERSION):
	GOTOOLCHAIN=go1.27.5 GOBIN=$(BIN) go install github.com/google/go-licenses/v2@$(GO_LICENSES_VERSION)
	mv $(BIN)/go-licenses $@

$(BIN)/golangci-lint:
	GOTOOLCHAIN=go1.27.5 GOBIN=$(BIN) go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_LINT_VERSION)

SETUP_ENVTEST := $(BIN)/setup-envtest-$(SETUP_ENVTEST_VERSION)
$(SETUP_ENVTEST):
	GOTOOLCHAIN=go1.27.5 GOBIN=$(BIN) go install sigs.k8s.io/controller-runtime/tools/setup-envtest@$(SETUP_ENVTEST_VERSION)
	mv $(BIN)/setup-envtest $@

frontend/node_modules: frontend/package-lock.json
	cd frontend && npm ci --ignore-scripts
	@touch $@

## Contract

.PHONY: proto-lint
proto-lint: $(BIN)/buf ## Lint protobuf
	$(BIN)/buf lint

.PHONY: proto-breaking
proto-breaking: $(BIN)/buf ## Check protobuf compatibility against origin/main
	$(BIN)/buf breaking --against '.git#branch=origin/main'

.PHONY: generate
generate: $(BIN)/buf $(BIN)/protoc-gen-go $(BIN)/protoc-gen-connect-go frontend/node_modules ## Regenerate code from proto
	$(BIN)/buf generate

.PHONY: verify-generated
verify-generated: generate ## Fail if generated code is stale
	@git diff --exit-code -- gateway/gen frontend/src/app/gen || (echo "generated code is stale: run make generate"; exit 1)
	@test -z "$$(git status --porcelain -- gateway/gen frontend/src/app/gen)" || (echo "untracked generated files"; exit 1)

.PHONY: reproducible-check
reproducible-check: ## Build the committed tree twice, compare the binary, bundle and images (needs Docker)
	./scripts/check-reproducible.sh --images

## Gateway

.PHONY: gateway-build
gateway-build: ## Build the gateway binary
	cd gateway && CGO_ENABLED=0 go build -trimpath -ldflags '$(LDFLAGS)' -o $(BIN)/forge-gateway ./cmd/forge-gateway

.PHONY: gateway-test
gateway-test: ## Run gateway tests with the race detector
	cd gateway && go test -race -coverprofile=cover.out ./...
	@# The settings tests read files outside the module, which the test cache ignores.
	cd gateway && go test -count=1 -run '^TestSettingsDoc' ./cmd/forge-gateway

.PHONY: promql-test
promql-test: ## Run the metrics queries against scripted series (needs Docker)
	./scripts/check-promql.sh

.PHONY: gateway-integration
gateway-integration: $(SETUP_ENVTEST) ## Run gateway integration tests against a real API server (envtest)
	cd gateway/test/integration && KUBEBUILDER_ASSETS="$$($(SETUP_ENVTEST) use $(ENVTEST_K8S_VERSION) -p path --bin-dir $(BIN)/envtest)" \
		go test -race -tags integration -count=1 ./...

test/browser/node_modules: test/browser/package-lock.json
	cd test/browser && npm ci --ignore-scripts
	@touch $@

.PHONY: browser-test
browser-test: gateway-build $(SETUP_ENVTEST) test/browser/node_modules ## Browser tests in Chromium, Firefox and WebKit (needs Docker); ARGS go to Playwright
	KUBEBUILDER_ASSETS="$$($(SETUP_ENVTEST) use $(ENVTEST_K8S_VERSION) -p path --bin-dir $(BIN)/envtest)" \
		GATEWAY=$(BIN)/forge-gateway ./scripts/browser-tests.sh $(ARGS)

.PHONY: performance-test
performance-test: ## Measure the console with 1,000 hosts, 100 pools and 100 clusters (needs Docker)
	FORGE_PERFORMANCE=1 $(MAKE) browser-test

.PHONY: browser-test-lint
browser-test-lint: test/browser/node_modules ## Type-check the browser tests
	cd test/browser && npx tsc -p .

.PHONY: e2e-oidc
e2e-oidc: ## OIDC end-to-end test on a disposable kind cluster with Keycloak
	./scripts/e2e-oidc.sh

.PHONY: e2e-install
e2e-install: ## Install, upgrade, rollback and uninstall on a disposable kind cluster without internet access
	./scripts/e2e-install.sh

.PHONY: gateway-lint
gateway-lint: $(BIN)/golangci-lint ## Lint the gateway
	@test -z "$$(gofmt -l gateway)" || (gofmt -l gateway; exit 1)
	cd gateway && go vet ./... && $(BIN)/golangci-lint run --timeout=5m
	cd gateway/test/integration && go vet -tags integration ./... && $(BIN)/golangci-lint run --timeout=5m --config ../../.golangci.yml
	cd gateway && go vet -tags e2e ./test/e2e/...

.PHONY: gateway-licenses
gateway-licenses: $(BIN)/go-licenses-$(GO_LICENSES_VERSION) ## Check the licenses of the Go modules in the gateway binary
	cd gateway && $(BIN)/go-licenses-$(GO_LICENSES_VERSION) check ./cmd/... --ignore github.com/beskar7/forge \
		--allowed_licenses=$(GO_ALLOWED_LICENSES) 2> >(grep -v -e 'contains non-Go code' -e '\.s$$' >&2)

.PHONY: gateway-vuln
gateway-vuln: ## Scan gateway dependencies for known vulnerabilities
	cd gateway && go run golang.org/x/vuln/cmd/govulncheck@$(GOVULNCHECK_VERSION) ./...

## Frontend

.PHONY: frontend-build
frontend-build: frontend/node_modules ## Production build of the frontend
	cd frontend && npx ng build --configuration production
	./scripts/check-csp-index.sh frontend/dist/frontend/browser/index.html

.PHONY: frontend-test
frontend-test: frontend/node_modules ## Frontend unit tests
	cd frontend && npx ng test --watch=false

.PHONY: frontend-lint
frontend-lint: frontend/node_modules ## Frontend formatting and lint
	cd frontend && npx prettier --check "src/**/*.{ts,html,scss}" && npx ng lint

## Aggregate

.PHONY: test
test: gateway-test frontend-test ## All unit tests

.PHONY: lint
lint: proto-lint gateway-lint frontend-lint ## All linters

.PHONY: verify
verify: lint verify-generated test ## Everything CI checks locally

## Development

FORGE_DEV_USER ?= developer@example.com
FORGE_DEV_GROUPS ?= forge-dev
FORGE_KUBE_CONTEXT ?=
FORGE_KUBECONFIG ?= $(HOME)/.kube/config

.PHONY: dev-gateway
dev-gateway: ## Gateway in dev auth mode on 127.0.0.1:8081 (loopback only)
	cd gateway && go run ./cmd/forge-gateway --listen=127.0.0.1:8081 --auth-mode=dev \
		--dev-user=$(FORGE_DEV_USER) --dev-groups=$(FORGE_DEV_GROUPS) \
		--dev-insecure-cookies --allowed-origins=http://localhost:4200 \
		--kubeconfig=$(FORGE_KUBECONFIG) --kube-context=$(FORGE_KUBE_CONTEXT)

.PHONY: dev-frontend
dev-frontend: frontend/node_modules ## Angular dev server proxying to the dev gateway
	cd frontend && npx ng serve --proxy-config proxy.conf.json
