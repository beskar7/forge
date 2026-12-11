# Getting started

## Requirements

| Tool | Version |
|---|---|
| Go | 1.27.5 (the toolchain directive downloads it automatically) |
| Node | 24 LTS (`frontend/.nvmrc`) |
| make, git, docker | current |
| A Kubernetes cluster | with Beskar7 and Cluster API CRDs installed |

## Build and test

```bash
make generate      # buf generate: Go and TypeScript clients from proto/
make test          # gateway (race detector) and frontend (Vitest) unit tests
make lint          # buf lint, gofmt, go vet, golangci-lint, prettier, eslint
make verify        # what CI runs
```

## Run locally

The gateway runs in development auth mode, which logs every browser in as a fixed identity and refuses to start unless it listens on a loopback address. It impersonates that identity (prefixed `forge:`), so your kubeconfig user needs `impersonate` rights and the dev identity needs RBAC on the cluster.

```bash
make dev-gateway FORGE_KUBE_CONTEXT=<context> FORGE_DEV_USER=dev@example.com FORGE_DEV_GROUPS=forge-dev
make dev-frontend
```

Open http://localhost:4200 and choose Sign in.

## Repository rules

- Never edit generated code (`gateway/gen`, `frontend/src/app/gen`) or the vendored design system.
- Commits are signed off (`git commit --signoff`).
