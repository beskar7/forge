# Architecture Decision Records

| ADR | Title | Status |
|---|---|---|
| [0001](0001-repository-layout.md) | Monorepo layout and component boundaries | Accepted |
| [0002](0002-frontend-stack.md) | Frontend stack: Angular 22, Node 24, Vitest | Accepted |
| [0003](0003-api-contract.md) | Connect RPC contract and generic allowlisted resource service | Accepted |
| [0004](0004-kubernetes-authorization.md) | Kubernetes authorization through constrained impersonation | Accepted |
| [0005](0005-sessions.md) | Backend-for-frontend OIDC sessions held in gateway memory | Accepted |
| [0006](0006-mutation-semantics.md) | Mutations: diff-based JSON Patch with resourceVersion test | Accepted |
| [0007](0007-design-system.md) | Vendoring the Beskar7 design system at a pinned commit | Accepted |
| [0008](0008-console.md) | No interactive console until Beskar7 provides a backend | Accepted |
| [0009](0009-no-database.md) | No database, broker or shared privileged cache | Accepted |
| [0010](0010-license.md) | License: Apache-2.0 | Accepted |
| [0011](0011-local-accounts.md) | Local accounts for installs without an identity provider | Accepted |
| [0012](0012-write-only-bmc-credentials.md) | Write-only BMC credentials for host registration | Accepted |
| [0013](0013-guided-provisioning.md) | Guided provisioning of a single Kairos k3s node | Accepted |
| [0014](0014-yaml-workspace.md) | YAML workspace: multi-document review and apply through the existing mutations | Accepted |
| [0015](0015-schema-forms.md) | Schema-derived forms for editing spec | Accepted |
| [0016](0016-component-configuration.md) | Beskar7 component configuration: read the Deployment, export Helm values | Accepted |
| [0017](0017-component-health.md) | Component health: read as the user, warn everyone when no controller runs | Accepted |
| [0018](0018-metrics.md) | Metrics: fixed queries to an existing Prometheus | Accepted |
| [0019](0019-host-operations.md) | Host operations: explain the state, block deleting a claimed host | Accepted |
| [0020](0020-cluster-operations.md) | Cluster operations: scale, delete a Machine, pause | Accepted |
| [0021](0021-audit.md) | Audit: one record per change, matched to the API server's log | Accepted |
| [0022](0022-versioning.md) | Versioning of Forge releases and of the forge API | Accepted |
| [0023](0023-release-distribution.md) | Release workflow: images and chart on GHCR, manifests, kustomize and a bundle without internet access | Accepted |
| [0024](0024-user-management.md) | User management in the console: local accounts and access to Forge's profiles, as the signed-in user | Accepted |
| [0025](0025-inspect-before-a-claim.md) | Inspect a host before a claim, as a confirmed host operation | Accepted |
| [0026](0026-diagnostic-export.md) | Diagnostic export: built in the browser, from a list of what may leave | Accepted |
| [0027](0027-controller-logs.md) | Controller logs: read as the user, cleaned line by line, for a small group | Proposed |

New ADRs use the next number and the template in [template.md](template.md).
