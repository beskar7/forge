# 0012: Write-only BMC credentials for host registration

- Status: Accepted
- Date: 2026-12-11

## Context

Registering a host with Beskar7 takes two objects: a Secret holding the BMC username and password, annotated with the BMC addresses the credentials may be sent to, and a PhysicalHost naming that Secret. Forge never reads Secrets (ADR-0004, threat model): its resource service refuses the Secret kind outright, even for users who may read them. Asking operators to create the Secret with kubectl first makes registration from the console half a workflow, and pushes them to paste passwords into shells and files.

## Decision

A separate `CredentialsService` writes BMC credential Secrets and never reads them.

- **Two operations.** `CreateBMCCredentials` creates a Secret of type `Opaque` with the keys `username` and `password`, the `beskar7.infrastructure.cluster.x-k8s.io/bmc-addresses` annotation (required, built from a validated list of IP addresses, CIDRs, hostnames and `*.suffix` wildcards), and optionally `bmc-insecure-transport: "true"` and `bmc-ca-secret`. `RotateBMCCredentials` replaces the username and password of an existing Secret. Both support dry run.
- **As the user.** Both run under impersonation like every other write, so the user needs `create` or `patch` on Secrets in that namespace. Forge's RBAC profiles do not grant it; administrators who want console registration add it to a role deliberately.
- **Nothing comes back.** Requests ask the API server for `PartialObjectMetadata`, so responses carry metadata only: the gateway never receives the stored values, not even the ones it just wrote. Responses to the browser carry only the object reference. Values are never logged or audited.
- **Only Forge's own Secrets are rotated.** Created Secrets carry the label `forge.beskar7.io/credentials: bmc` (plus `app.kubernetes.io/managed-by: beskar7-forge` and the `clusterctl.cluster.x-k8s.io/move` label). Rotation is a JSON Patch whose first operation tests that label, so it cannot overwrite an arbitrary Secret (a bootstrap token, a service account token) and needs no read. A Secret created elsewhere can be adopted by labelling it.
- **Create never overwrites.** Creating an existing name fails with AlreadyExists.
- **Registration order.** The console validates the PhysicalHost with a dry run first, then creates the Secret, then the PhysicalHost. If the last step fails, it names the leftover Secret so the operator can retry with "use existing Secret" or delete it.

## Consequences

- Operators can register hosts from the console without exposing credentials to Forge's read path. The gateway still handles the plaintext in transit, once, which any write path must.
- Forge cannot show, verify or compare stored credentials; whether they work shows in the PhysicalHost's `RedfishConnectionReady` condition.
- Annotations on existing Secrets (addresses, transport, CA) are not edited through Forge in this version; editing them would need a read or a broader patch. Rotation covers the common change.
- There is no delete through Forge; a leftover Secret is removed with kubectl.
- The password fields use `autocomplete="new-password"`, so a browser may offer to save a BMC password in the user's password manager under the Forge origin. Browsers ignore `autocomplete="off"` on password fields, so Forge does not try to prevent this; whether to accept the offer is the user's choice. Forge itself never stores the password in browser storage.
- API server error messages reach the user with the credentials removed (plain, JSON-escaped and base64 forms), since admission webhooks and policies can quote the request. A quote in another form, such as inside a larger encoded object, would not be caught; that is a residual risk.
- Forge applies Beskar7's bmc-addresses rules (CIDR width, IPv4-mapped prefixes, wildcards over public suffixes) before writing, so it never stores a list Beskar7 would reject as a whole.
