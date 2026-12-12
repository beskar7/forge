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

The `configuration` profile is a Role in the Beskar7 namespace that lists Deployments, for the Configuration page (ADR-0016). `GetComponentConfiguration` runs as the user; the gateway's own right to list those Deployments serves version and capability reporting only.

The `components` profile lists Deployments and Pods in the Beskar7 namespace and `gateway.componentNamespaces`, for component health (ADR-0017). `GetComponentHealth` runs as the user too. With its own right the gateway tells every signed-in user only whether a Beskar7 manager is available.

The `metrics` profile grants get on the non-resource URL `/metrics`, for the Metrics tab (ADR-0018). Prometheus does not know the user, so the gateway first asks Kubernetes with a SelfSubjectAccessReview as the user, and queries Prometheus with its own configuration only when that is allowed.

The chart's `rbacProfiles` also define a `provisioner` ClusterRole for guided provisioning (ADR-0013): get, list and patch on PhysicalHosts; get, list, create and delete on Beskar7Clusters, Beskar7Machines, Clusters and Machines. Like the other profiles it grants nothing on Secrets; the flow also needs create and delete on Secrets, which an administrator adds with a namespaced Role. These verbs apply to every object of those kinds in the bound namespace, not only the flow's own: a holder can also patch any host field (including its claim) and delete any Cluster or Machine there (and, with the Secret Role, any Secret), directly with kubectl. Bind it with a RoleBinding only in the namespaces where hosts may be provisioned, and only to people trusted with that; a cluster-wide binding grants all of it in every namespace. ADR-0013 sketches an admission policy that narrows it.
