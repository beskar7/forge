# 0001: Monorepo layout and component boundaries

- Status: Accepted
- Date: 2026-12-11

## Context

Forge consists of a browser application, a gateway, an API contract, a Helm chart and CI. Splitting them across repositories invites contract drift: the KubeSwift UI reference copies its protobuf files between repositories by hand and they have already diverged.

## Decision

One repository, `beskar7/forge`:

| Path | Content |
|---|---|
| `proto/` | The single authoritative protobuf contract (`forge.v1alpha1`) |
| `gateway/` | Go module `github.com/beskar7/forge/gateway`; generated Go code in `gateway/gen/` |
| `frontend/` | Angular application; generated TypeScript in `frontend/src/app/gen/` |
| `charts/forge/` | Helm chart |
| `tools/` | Separate Go module pinning build tools (buf) so they do not enter the gateway's dependency graph |
| `tests/` | Cross-component integration and end-to-end tests |
| `docs/` | Architecture, ADRs, security, operations, development |

Generated code is committed and CI fails when regeneration produces a diff.

## Consequences

- One pull request can change the contract, the gateway and the frontend together.
- Code generation is reproducible from pinned tool versions (`make generate`).
