# Beskar7 Forge

Web console for [Beskar7](https://github.com/beskar7/beskar7), the Cluster API infrastructure provider for bare-metal hosts.

Forge shows and edits Beskar7 and Cluster API resources on a management cluster: physical hosts, host pools, machines, templates and clusters, with live status, conditions and events. Kubernetes stays the source of truth and Beskar7 controllers stay in charge of provisioning. Forge acts as the signed-in user through Kubernetes RBAC and never talks to BMCs.

> Status: 0.1.0, the first final release. See [CHANGELOG.md](CHANGELOG.md) for what it contains, [docs/release-readiness.md](docs/release-readiness.md) for its known limitations, and [docs/roadmap.md](docs/roadmap.md) and [docs/feature-coverage.md](docs/feature-coverage.md) for what works today.

## Components

| Path | Component |
|---|---|
| `frontend/` | Angular 22 application using the Beskar7 design system |
| `gateway/` | Go gateway: OIDC sessions, impersonated Kubernetes access, Connect RPC API |
| `proto/` | API contract `forge.v1alpha1` |
| `charts/forge/` | Helm chart |
| `docs/` | Architecture, decisions, security, operations |

## Development

Requirements: Go 1.27, Node 24, make, access to a Kubernetes cluster with Beskar7 CRDs.

```bash
make generate      # regenerate protobuf code
make test          # gateway and frontend unit tests
make dev-gateway   # gateway in dev auth mode on 127.0.0.1:8081
make dev-frontend  # Angular dev server, proxying to that gateway
```

See [docs/development/getting-started.md](docs/development/getting-started.md).

## Versioning

Releases follow Semantic Versioning, and changes are recorded in [CHANGELOG.md](CHANGELOG.md). Each release publishes the images and the Helm chart to `ghcr.io/beskar7`, with plain manifests, a kustomize base and a bundle for installs without internet access ([install guide](docs/operations/install.md), [settings reference](docs/operations/settings.md), [ADR-0023](docs/adr/0023-release-distribution.md)). What a version promises, for installs and for the `forge.v1alpha1` API, is in [ADR-0022](docs/adr/0022-versioning.md).

## Security

Report vulnerabilities as described in [SECURITY.md](SECURITY.md). The threat model is in [docs/security/threat-model.md](docs/security/threat-model.md).

## License

Apache-2.0, see [LICENSE](LICENSE) and [ADR-0010](docs/adr/0010-license.md). The Beskar7 design system assets in `frontend/src/styles/vendor/beskar7-design/` are Apache-2.0; its fonts are SIL OFL 1.1.
