# 0004: Kubernetes authorization through constrained impersonation

- Status: Accepted, amended 2026-12-13
- Date: 2026-12-11

## Context

Kubernetes RBAC must remain the authority for every resource operation. Two options exist:

1. Forward the user's OIDC token to the API server. Requires the API server to trust the same issuer, which many management clusters (k0s, managed offerings, the lab) are not configured for.
2. Impersonate the user from the gateway's service account.

## Decision

Impersonation, constrained as follows:

- The identity is derived only from a verified ID token (issuer, audience, signature, expiry, nonce) through an explicit mapping: configurable username and groups claims, mandatory prefixes (default `forge:`; the gateway refuses to start when either is empty), optional group allowlist. Names starting with `system:` are rejected; prefixes may not start with `system:`.
- The gateway builds every outbound request itself and sets impersonation headers through client-go's impersonating round tripper. Inbound `Impersonate-*`, `X-Remote-*`, `X-Forwarded-User/Groups/Email` and `Authorization` headers are stripped before routing and are never read.
- All tenant data is read with the impersonated identity. The gateway's own credentials are used only for discovery, OpenAPI schemas, `/readyz`, and listing the Beskar7 controller Deployment. From that Deployment every signed-in user is told the controller's image tag, whether it is available and whether host pools are on (ADR-0016, ADR-0017), whatever their own rights in its namespace.
- The gateway's ClusterRole grants `impersonate` on `users` and `groups` and nothing else cluster-wide. It does not hold cluster-admin. Kubernetes cannot restrict impersonation by prefix, and the chart offers no `resourceNames` list (R-01).
- `CheckAccess` (SelfSubjectAccessReview) feeds UI hints only. The API server authorizes the actual request.

## Consequences

- The gateway's service account can impersonate any non-system user; it is a high-value credential (threat model T-04). Its token must not be mounted anywhere else and the Deployment runs with a dedicated service account.
- RBAC is written against `forge:`-prefixed subjects. The chart's optional `rbacProfiles` (viewer, operator, provisioner, configuration, components, metrics) are the example roles.
- A token-passthrough mode for clusters that trust the issuer can be added later without contract changes.
