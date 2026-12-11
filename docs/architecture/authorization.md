# Authorization

See ADR-0004 for the decision and [threat model](../security/threat-model.md) T-04 and T-05.

## Identity mapping

| Setting | Default | Effect |
|---|---|---|
| `--oidc-username-claim` | `email` | Claim used for the Kubernetes username. With `email`, `email_verified` must be true. |
| `--oidc-username-prefix` | `forge:` | Prepended to the username. |
| `--oidc-groups-claim` | `groups` | Claim used for groups. |
| `--oidc-groups-prefix` | `forge:` | Prepended to each group. |
| `--oidc-allowed-groups` | empty | If set, only these IdP groups pass through. |

Resulting names beginning with `system:` are rejected.

## Enforcement layers

1. Gateway kind allowlist and verb policy (Forge-wide; independent of the user).
2. Gateway protected-path policy for updates and creates.
3. Kubernetes RBAC and admission for the impersonated user (authoritative).

UI visibility of buttons uses `CheckAccess` and is a convenience only.

## Example RBAC profiles

Example ClusterRoles and bindings are provided in `charts/forge/examples/rbac/` (M2): observer, infrastructure operator, provisioning operator, namespace operator, console operator (reserved; no console exists), Forge administrator. None of them grants Secret reads. A Forge administrator is not a Kubernetes administrator.

The chart's `rbacProfiles` also define a `provisioner` ClusterRole for guided provisioning (ADR-0013): get, list and patch on PhysicalHosts; get, list, create and delete on Beskar7Clusters, Beskar7Machines, Clusters and Machines; create and delete on Secrets. It grants no Secret read. Bind it with a RoleBinding in the namespaces where hosts may be provisioned: a cluster-wide binding grants Secret create in every namespace.
