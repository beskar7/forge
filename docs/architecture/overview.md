# Architecture overview

Forge is a web console for Beskar7 management clusters. Kubernetes is the source of truth; Beskar7 controllers own reconciliation. Forge reads and edits Kubernetes resources as the signed-in user and never talks to BMCs or hosts.

```mermaid
flowchart TB
  subgraph Browser
    UI[Angular app<br/>signals, Material 3, Beskar7 tokens]
  end
  subgraph Forge namespace
    NG[nginx unprivileged<br/>static files, CSP, proxy]
    GW[forge-gateway<br/>Connect RPC, sessions, audit]
    ACC[(Account file<br/>Secret, local mode)]
  end
  IDP[OIDC provider<br/>oidc mode]
  API[Kubernetes API server]
  PROM[Prometheus<br/>optional]
  LOGS[Log pipeline]
  UI -->|HTTPS same origin| NG
  NG -->|/forge.v1alpha1.*, /auth/*| GW
  GW -->|impersonated| API
  GW --> IDP
  ACC -.->|mounted, reloaded| GW
  GW -->|fixed queries, after an access check| PROM
  GW -->|audit records on stdout| LOGS
```

| Component | Responsibility | Docs |
|---|---|---|
| Frontend | Operator workflows, forms, YAML workspace, live views | [frontend.md](frontend.md) |
| Gateway | Sessions, authorization mapping, allowlisted resource access, redaction, audit, limits | [gateway.md](gateway.md) |
| Contract | `proto/forge/v1alpha1`: `ResourceService`, `HostOperationsService`, `SystemService`, `CredentialsService`, `ProvisioningService` | [ADR-0003](../adr/0003-api-contract.md) |
| Authorization | Impersonation, chart RBAC profiles | [authorization.md](authorization.md) |
| Helm chart | `charts/forge`: frontend, one gateway replica, gateway RBAC, optional RBAC profiles, network policy, ingress | [install](../operations/install.md) |
| Console | Not provided; design for a future backend | [console.md](console.md) |

## Sign-in modes

The gateway runs in exactly one mode (`--auth-mode`).

| Mode | Identity source | Endpoints | ADR |
|---|---|---|---|
| `oidc` (default) | Verified ID token from the IdP, code flow with PKCE | `GET /auth/login`, `GET /auth/callback` | [ADR-0005](../adr/0005-sessions.md) |
| `local` | Account file with Argon2id hashes, mounted from a Secret | `POST /auth/local/login` | [ADR-0011](../adr/0011-local-accounts.md) |
| `dev` | Fixed identity; refused unless the gateway listens on loopback | `GET /auth/login` | [ADR-0005](../adr/0005-sessions.md) |

All modes create the same in-memory session and apply the same username and groups prefixes. `POST /auth/logout` and `GET /auth/session` exist in every mode.

## Workflows

Each workflow runs as the signed-in user. Forge adds no right of its own.

### YAML workspace

`/workspace` takes multi-document YAML (pasted, from a local file, or loaded from the cluster). Each document is reviewed live: a dry-run create if the object does not exist, a dry-run update against the live object if it does. Apply runs the documents one at a time in file order with the reviewed resourceVersions, and stops at the first failure. There is no undo and no new RPC. See [ADR-0014](../adr/0014-yaml-workspace.md).

### Schema forms

Object pages of kinds Forge updates in place have a Form tab next to YAML. The form is built from the kind's OpenAPI v3 schema (`GetSchema`) and edits `spec` only; fields it cannot render stay as they are. Labels, help, warnings and read-only paths come from `core/form-policy.ts`. Review and apply go through the same update dry run as YAML. See [ADR-0015](../adr/0015-schema-forms.md).

### Host operations

The host page offers delete, inspect (Beskar7 v0.16, [ADR-0025](../adr/0025-inspect-before-a-claim.md)), automatic inspection on or off (v0.17), retry cleaning, skip cleaning, pause and resume, each only in the states where it works. The gateway's generic delete refuses a claimed PhysicalHost; deleting one all the same is `HostOperationsService.DeleteClaimedHost`. Either delete is pinned to the checked uid and resourceVersion. Inspect, retry, skip, pause and resume are ordinary updates. On the machine page, force release calls `HostOperationsService.ForceReleaseHost`, which sets the `force-release` annotation only on a Beskar7Machine that is being deleted. See [ADR-0019](../adr/0019-host-operations.md).

### Cluster operations

The cluster page scales MachineDeployments (`spec.replicas` only), deletes single Machines and pauses or resumes clusters (`spec.paused`). The gateway refuses to delete a Machine owned by a control plane. See [ADR-0020](../adr/0020-cluster-operations.md).

### Host registration and BMC credentials

`CredentialsService` creates and rotates BMC credential Secrets. Responses carry metadata only, so the gateway never receives stored values. Rotation tests Forge's label first, so it cannot overwrite other Secrets. See [ADR-0012](../adr/0012-write-only-bmc-credentials.md).

### Guided provisioning

`ProvisioningService.ProvisionNode` builds the six objects of Beskar7's single-node Kairos k3s example on the gateway from structured input. It pins the chosen host with a label, runs every write as a dry run first, and undoes completed steps newest first if a real write fails. The UI is `/clusters/provision`. See [ADR-0013](../adr/0013-guided-provisioning.md).

### Beskar7 configuration

`/configuration` shows the running Beskar7 manager's flags, read as the user through `GetComponentConfiguration`, and exports Helm values for proposed changes. Forge writes nothing to the cluster here. See [ADR-0016](../adr/0016-component-configuration.md).

### Diagnostics

`/diagnostics` has Problems, Events, Components and Metrics tabs. `/diagnostics/logs`, opened from the Components tab, shows the log of a controller. Component health, controller logs and metrics are described in [gateway.md](gateway.md#component-health).

## Invariants

- No independent provisioning state machine, inventory database or Redfish client.
- No modification of status, finalizers, owner references or Beskar7 signed annotations.
- Missing upstream capability is shown as unavailable, never simulated.
- All assets served locally; no telemetry; works disconnected.
