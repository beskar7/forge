# Architecture overview

Forge is a web console for Beskar7 management clusters. Kubernetes is the source of truth; Beskar7 controllers own reconciliation. Forge reads and edits Kubernetes resources as the signed-in user and never talks to BMCs or hosts.

```mermaid
flowchart TB
  subgraph Browser
    UI[Angular app<br/>signals, Material 3, Beskar7 tokens]
  end
  subgraph Forge namespace
    NG[nginx unprivileged<br/>static files, CSP, proxy]
    GW[forge-gateway<br/>Connect RPC, OIDC BFF]
  end
  IDP[OIDC provider]
  API[Kubernetes API server]
  UI -->|HTTPS same origin| NG
  NG -->|/forge.v1alpha1.*, /auth/*| GW
  GW -->|impersonated| API
  GW --> IDP
```

| Component | Responsibility | Docs |
|---|---|---|
| Frontend | Operator workflows, forms, YAML workspace, live views | [frontend.md](frontend.md) |
| Gateway | Sessions, authorization mapping, allowlisted resource access, redaction, audit | [gateway.md](gateway.md) |
| Contract | `proto/forge/v1alpha1` | ADR-0003 |
| Authorization | Impersonation, RBAC profiles | [authorization.md](authorization.md) |
| Console | Not provided; design for future backend | [console.md](console.md) |

## Invariants

- No independent provisioning state machine, inventory database or Redfish client.
- No modification of status, finalizers, owner references or Beskar7 signed annotations.
- Missing upstream capability is shown as unavailable, never simulated.
- All assets served locally; no telemetry; works disconnected.
